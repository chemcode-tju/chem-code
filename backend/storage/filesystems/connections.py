"""Reuse authenticated connections with per-host expiry and credential invalidation."""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

from chemistry_agent.compute.ssh.ssh_profiles import load_profile, profile_path
from chemistry_agent.storage.filesystems.remote import BrowserConnection, RemoteFilesystem


class BrowserConnections:
    """Share one authenticated SFTP channel per host among concurrent reads."""

    def __init__(self, platform_path: Path) -> None:
        self.platform_path = platform_path
        self.connections: dict[tuple, BrowserConnection] = {}

    def connection_key(self, host: str, profile: str | None) -> tuple:
        files = [Path.home() / ".ssh/config", Path.home() / ".ssh/known_hosts"]
        if profile:
            files.append(profile_path(self.platform_path, profile))
        revisions = []
        for path in files:
            try:
                metadata = path.stat()
                revisions.append((metadata.st_ino, metadata.st_mtime_ns, metadata.st_size))
            except FileNotFoundError:
                revisions.append(None)
        return (host, profile, *revisions)

    async def connect(self, ssh, host: str, profile: str | None) -> tuple:
        from chemistry_agent.compute.models import ServerCreate
        from chemistry_agent.compute.ssh.ssh_connection import connect, resolve

        async with asyncio.timeout(25):
            if profile:
                record = await asyncio.to_thread(load_profile, self.platform_path, profile)
                connection = await connect(self.platform_path, record)
            else:
                server = ServerCreate(label=host, hostname=host, workdir="/tmp")
                target = await asyncio.to_thread(resolve, server)
                known_hosts = [str(path) for path in target.files if path.is_file()]
                connection = await ssh.connect(
                    host,
                    config=(),
                    port=target.port,
                    username=target.username,
                    known_hosts=known_hosts or b"",
                    host_key_alias=target.lookup,
                    agent_forwarding=False,
                    password_auth=False,
                    kbdint_auth=False,
                    connect_timeout=12,
                    login_timeout=15,
                )
            try:
                return connection, await connection.start_sftp_client()
            except BaseException:
                connection.close()
                raise

    def retire(self, key: tuple, entry: BrowserConnection) -> None:
        if self.connections.get(key) is entry:
            self.connections.pop(key)
        if entry.expiry:
            entry.expiry.cancel()
        if not entry.task.done():
            entry.task.cancel()
        elif not entry.task.cancelled() and entry.task.exception() is None:
            connection, _ = entry.task.result()
            connection.close()

    @asynccontextmanager
    async def use(self, ssh, host: str, profile: str | None) -> AsyncIterator[RemoteFilesystem]:
        key = await asyncio.to_thread(self.connection_key, host, profile)
        entry = self.connections.get(key)
        if (
            entry
            and entry.task.done()
            and (
                entry.task.cancelled()
                or entry.task.exception() is not None
                or entry.task.result()[0].is_closed()
            )
        ):
            self.retire(key, entry)
            entry = None
        if entry is None:
            entry = BrowserConnection(asyncio.create_task(self.connect(ssh, host, profile)))
            self.connections[key] = entry
        if entry.expiry:
            entry.expiry.cancel()
        entry.users += 1
        try:
            connection, sftp = await asyncio.shield(entry.task)
            yield RemoteFilesystem(connection, sftp, ssh, entry)
        except (ssh.ConnectionLost, ssh.SFTPConnectionLost, ssh.SFTPNoConnection):
            self.retire(key, entry)
            raise
        finally:
            entry.users -= 1
            if not entry.users and self.connections.get(key) is entry:
                if not entry.task.done() or entry.task.cancelled() or entry.task.exception():
                    self.retire(key, entry)
                else:
                    entry.expiry = asyncio.get_running_loop().call_later(
                        90, self.retire, key, entry
                    )

    async def close(self) -> None:
        entries = list(self.connections.items())
        for key, entry in entries:
            self.retire(key, entry)
        results = await asyncio.gather(
            *(entry.task for _, entry in entries), return_exceptions=True
        )
        await asyncio.gather(
            *(result[0].wait_closed() for result in results if isinstance(result, tuple))
        )
