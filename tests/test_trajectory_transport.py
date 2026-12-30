"""Exercise remote indexing using isolated local processes and synthetic SFTP records."""

import asyncio
import json
import os
import shlex
import subprocess
import sys
from pathlib import Path, PurePosixPath
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from chemistry_agent.compute.ssh.ssh_cache import send_request
from chemistry_agent.core.errors import AgentError
from chemistry_agent.storage.filesystems import remote


@pytest.mark.skipif(os.name == "nt", reason="the helper runs on the POSIX host")
def test_indexer_reuses_verified_helper_for_different_files(tmp_path: Path) -> None:
    helper = remote.remote_indexer()
    directory = tmp_path / ".cache" / "chem-code"
    for index, name in enumerate(("轨迹 'A'.xyz", "B.xyz")):
        target = tmp_path.resolve() / name
        data = f"1\nframe {index}\nCu {index} 0 0\n".encode()
        target.write_bytes(data)
        assert name not in helper.command
        with subprocess.Popen(
            [sys.executable, *shlex.split(helper.command)[1:]],
            env={"HOME": str(tmp_path)},
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
        ) as process:
            params = [str(target), 0, 1024, len(data), True, False, 0]
            hit = send_request(process.stdout, process.stdin, helper, params)
            batch = json.load(process.stdout)
            assert process.wait(timeout=10) == 0
        assert hit is bool(index)
        assert batch["spans"] == [[0, len(data)]]
        assert batch["text"] == data.decode()
        assert target.read_bytes() == data
        assert all(str(target).encode() not in path.read_bytes() for path in directory.iterdir())


class ShellDisabled(Exception):
    """Equivalent to an account with SFTP but no command execution."""


async def request(monkeypatch: pytest.MonkeyPatch, result: bytes | Exception) -> dict | None:
    root = PurePosixPath("/lab")
    target = root / "frames.xyz"
    attrs = SimpleNamespace(type=1, size=512, crtime=2, crtime_ns=0, mtime=3, mtime_ns=0)
    sftp = SimpleNamespace(
        realpath=AsyncMock(return_value=str(target)), lstat=AsyncMock(return_value=attrs)
    )
    ssh = SimpleNamespace(FILEXFER_TYPE_REGULAR=1, ChannelOpenError=ShellDisabled)
    connection = object()
    backend = remote.RemoteFilesystem(connection, sftp, ssh, SimpleNamespace())
    channel = AsyncMock()
    if isinstance(result, Exception):
        channel.side_effect = result
    else:
        channel.return_value = (result, b"", 0)
    monkeypatch.setattr(remote, "managed_request", channel)
    batch = await backend.frame_index(
        root, target.relative_to(root), 0, 1024, None, False, vasp=False, header_offset=0
    )
    channel.assert_awaited_once_with(
        connection, remote.remote_indexer(), [str(target), 0, 1024, 512, False, False, 0]
    )
    return batch


@pytest.mark.parametrize(
    "result",
    [
        ShellDisabled(),
        asyncio.IncompleteReadError(b"", 1),
        OSError(),
        ValueError(),
        b"invalid",
        b"null",
        b"{}",
        b'{"spans":[],"nextOffset":1025}',
    ],
)
async def test_unavailable_indexer_retains_sftp_access(
    result: bytes | Exception, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert await request(monkeypatch, result) is None


async def test_remote_change_is_never_hidden_by_the_sftp_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with pytest.raises(AgentError) as error:
        await request(monkeypatch, b'{"changed":true}')
    assert error.value.status_code == 409
    valid = await request(monkeypatch, b'{"spans":[[0,512]],"nextOffset":512}')
    assert valid and valid["size"] == 512 and valid["snapshot"].startswith("512:")
