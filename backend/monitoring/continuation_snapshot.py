"""Local, read-only view of the menu helper. A snapshot is a hint, never a result."""

from __future__ import annotations

import json
import math
import os
import re
import stat
import time
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from pathlib import Path
from uuid import UUID

from chemistry_agent.compute.environments.registry import Environments
from chemistry_agent.compute.ssh.ssh_profiles import shell_profiles, write_private

HOST = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
JOB = re.compile(r"[0-9]{1,32}(?:[_+][0-9]{1,32})?")
STAMP = re.compile(r"[0-9:T-]{10,30}")
STATE = re.compile(r"[A-Z_]{1,40}")
STALE_GRACE = 55
MAX_BYTES = 16 * 1024 * 1024
# The native Mac ledger applies the same deadlines in checkAt:. Only a batch
# that renews its transfer heartbeat may outlive the initial handshake.
REQUEST_SECONDS = 90
BATCH_REQUEST_SECONDS = 30 * 60


def read_object(folder: Path | None, name: str) -> dict:
    """Never follow aliases, pipes or world-readable files out of the desktop profile."""
    if folder is None or not private_directory(folder):
        return {}
    try:
        if os.name == "nt":
            from chemistry_agent.storage.windows_files import open_regular_file, pinned_directory

            with pinned_directory(folder):
                fd = open_regular_file(folder / name)
        else:
            fd = os.open(folder / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_nlink != 1
                or os.name != "nt" and (info.st_uid != os.getuid() or info.st_mode & 0o077)
                or info.st_size > MAX_BYTES
            ):
                return {}
            value = json.loads(stream.read(MAX_BYTES + 1))
            return value if isinstance(value, dict) else {}
    except (ValueError, RecursionError, OSError):
        return {}


def private_directory(folder: Path) -> bool:
    try:
        info = folder.lstat()
        if os.name == "nt":
            local = os.environ.get("LOCALAPPDATA")
            return bool(
                local and stat.S_ISDIR(info.st_mode)
                and not info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT
                and folder.resolve() == folder
                and folder.parent.is_relative_to(Path(local).resolve())
            )
        return (
            stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077
        )
    except OSError:
        return False


def write_object(folder: Path, name: str, data: dict) -> None:
    folder.mkdir(mode=0o700, exist_ok=True)
    if not private_directory(folder):
        raise PermissionError("监控助手的目录不可用。")
    if os.name == "nt":
        from chemistry_agent.storage.windows_files import pinned_directory

        with pinned_directory(folder):
            write_private(folder / name, data)
    else:
        write_private(folder / name, data)


@contextmanager
def windows_lease(path: Path) -> Iterator[bool]:
    """Hold one byte until exit. Windows automatically releases it on a process crash."""
    import msvcrt

    from chemistry_agent.storage.windows_files import open_regular_file, pinned_directory

    if not private_directory(path.parent):
        raise PermissionError("Invalid desktop profile.")
    with pinned_directory(path.parent):
        fd = open_regular_file(path, lock=True)
    with os.fdopen(fd, "r+b"):
        try:
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
        except PermissionError:
            yield False
        else:
            try:
                yield True
            finally:
                msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)


def worker_locked(folder: Path | None) -> bool:
    if folder is None or not private_directory(folder):
        return False
    if os.name == "nt":
        try:
            with windows_lease(folder / "worker.lock") as acquired:
                return not acquired
        except OSError:
            return False
    import fcntl

    try:
        fd = os.open(folder / "worker.lock", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb"):
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                return False
            try:
                fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except BlockingIOError:
                return True
    except OSError:
        return False
    return False


def aliases(platform: Path) -> dict[str, str]:
    try:
        managed = shell_profiles(platform)
        return {
            env.id: env.ssh_alias or env.id
            for env in Environments(platform).records()
            if env.transport == "ssh"
            and env.enabled
            and not env.removed
            and (env.ssh_alias or env.id) not in managed
        }
    except (OSError, ValueError, TypeError, KeyError):
        return {}


def epoch(value: object) -> float:
    if isinstance(value, (int, float)) and 0 < value < 1e12 and math.isfinite(value):
        return float(value)
    return 0.0


def clean(text: object, limit: int = 120) -> str:
    if not isinstance(text, str):
        return ""
    return "".join(char for char in text[:limit] if char.isprintable()).strip()


def rows(value: object) -> list[dict]:
    if not isinstance(value, list):
        return []
    return [
        job
        for job in value
        if isinstance(job, dict)
        and all(isinstance(job.get(k), str) for k in ("id", "submitted", "state"))
        and JOB.fullmatch(job["id"])
        and STAMP.fullmatch(job["submitted"])
        and STATE.fullmatch(job["state"])
    ]


def matches(entry: dict, record: dict, job: dict) -> bool:
    """Adopted jobs require submission time and login. Our jobs carry an attempt UUID."""
    if entry["alias"] != record.get("alias") or not entry["alias"]:
        return False
    if entry["user"] and entry["user"] != record.get("account"):
        return False
    if entry["submitted"]:
        return bool(
            entry["user"]
            and job["id"] == entry["job_id"]
            and entry["submitted"] == job["submitted"]
        )
    name = entry["name"]
    return bool(
        name
        and name.startswith("chem-")
        and name == job.get("name")
        and (job["id"] == entry["job_id"] or job["id"].startswith(entry["job_id"] + "_"))
    )


class AssistantSnapshot:
    def __init__(self, folder: Path | None, platform: Path) -> None:
        self.folder = folder
        self.aliases = aliases(platform) if folder else {}
        raw = read_object(folder, "snapshot.json")
        if raw.get("version") != 1:
            raw = {}
        self.now = time.time()
        interval = raw.get("interval")
        interval = int(interval) if interval in (60, 120, 300, 900) else 60
        self.max_age = interval + STALE_GRACE
        self.paused = bool(raw.get("paused"))
        self.running = bool(
            raw.get("running")
            and -5 <= self.now - epoch(raw.get("updated")) <= self.max_age
            and worker_locked(folder)
        )
        self.wake_enabled = bool(raw.get("wake_enabled"))
        self.batch_protocol = raw.get("batch_protocol") == 1
        self.selected = [
            host
            for host in (raw.get("selected") if isinstance(raw.get("selected"), list) else [])
            if isinstance(host, str) and HOST.fullmatch(host)
        ]
        self.records: dict[str, dict] = {}
        data = raw.get("hosts")
        hosts = []
        for host in self.selected:
            record = data.get(host) if isinstance(data, dict) else None
            record = record if isinstance(record, dict) else {}
            alias = self.aliases.get(host)
            valid = bool(
                alias
                and alias == record.get("alias")
                and clean(record.get("account"))
                and isinstance(record.get("jobs"), list)
            )
            checked = epoch(record.get("checked")) if valid else 0
            stale = not (
                self.running
                and not self.paused
                and not record.get("error")
                and -5 <= self.now - checked <= self.max_age
            )
            jobs = rows(record.get("jobs")) if valid else []
            if not stale and len(jobs) == len(record["jobs"]):
                self.records[host] = record
            else:
                stale = True
            running = sum(job["state"] == "RUNNING" for job in jobs)
            pending = sum(job["state"] == "PENDING" for job in jobs)
            error = ""
            if not alias or (record.get("alias") and alias != record["alias"]):
                error = "服务器未启用或连接已更改"
            elif record.get("error"):
                error = {"queue": "队列读取失败", "timeout": "查询超时"}.get(
                    clean(record["error"]), "连接失败"
                )
            hosts.append(
                {
                    "id": host,
                    "checked": checked,
                    "running": running if checked else None,
                    "pending": pending if checked else None,
                    "other": len(jobs) - running - pending if checked else None,
                    "unconfirmed": len(rows(record.get("unconfirmed"))) if checked else None,
                    "stale": stale,
                    "accounting": bool(record.get("accounting")) and valid,
                    "error": error,
                }
            )
        self.info = {
            "installed": bool(
                folder and (os.name == "nt" or raw or read_object(folder, "preferences.json"))
            ),
            "running": self.running,
            "paused": self.paused,
            "interval": interval,
            "wake_enabled": self.wake_enabled,
            "last_wake": epoch(raw.get("last_wake")),
            "wake_error": clean(raw.get("wake_error"), 240),
            "hosts": hosts,
        }

    def available(self) -> list[dict]:
        return [
            {
                "host": host,
                "job_id": row["id"],
                "submitted": row["submitted"],
                "state": row["state"],
                "title": clean(row.get("name")) or f"#{row['id']}",
            }
            for host, record in self.records.items()
            for row in rows(record["jobs"])
        ]

    def confirmation(self, entry: dict) -> dict | None:
        record = self.records.get(entry["host"])
        if not record or not record.get("accounting"):
            return None
        if any(matches(entry, record, job) for job in rows(record.get("jobs"))):
            return None
        for job in rows(record.get("confirmed")) + rows(record.get("recent")):
            if matches(entry, record, job) and job.get("ended"):
                return job
        return None

    def request(self) -> dict:
        """A launch environment flag alone is insufficient to admit a background start."""
        if not self.running or self.paused or not self.wake_enabled:
            return {}
        request = read_object(self.folder, "wake-request.json")
        manifest = read_object(self.folder, "manifest.json")
        if (
            request.get("version") != 1
            or manifest.get("version") != 1
            or not -5 <= self.now - epoch(request.get("created")) <= REQUEST_SECONDS
            or not isinstance(request.get("keys"), list)
            or not isinstance(manifest.get("entries"), list)
        ):
            return {}
        nonce = request.get("nonce")
        if nonce == read_object(self.folder, "wake-ack.json").get("nonce"):
            return {}
        with suppress(ValueError, KeyError, TypeError, AttributeError):
            UUID(nonce)
            wanted = {str(UUID(key)) for key in request["keys"]}
            keys = [
                entry["key"]
                for entry in manifest["entries"]
                if entry["key"] in wanted
                and epoch(entry.get("resume_at")) <= self.now
                and self.confirmation(entry)
            ]
            if keys:
                return {"version": 1, "nonce": nonce, "keys": keys}
        return {}
