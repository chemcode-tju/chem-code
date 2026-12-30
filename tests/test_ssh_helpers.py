"""Wire protocol tests use local subprocesses with isolated homes. No scheduler required."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import shlex
import stat
import subprocess
import sys
from pathlib import Path

import pytest

from chemistry_agent.compute.slurm import queue_remote, slurm_remote
from chemistry_agent.compute.slurm.ssh_helpers import helper_source, packed_helper, ssh_request
from chemistry_agent.compute.ssh.ssh_cache import (
    arguments,
    managed_request,
    negotiate,
    program,
    send_request,
)

LINUX_SHELL = pytest.mark.skipif(os.name == "nt", reason="remote side uses a POSIX home")
ECHO = 'import json,sys\nprint(json.dumps(json.load(sys.stdin)))\n'


@pytest.mark.parametrize("action", [*slurm_remote.SLURM_HANDLERS, *queue_remote.QUEUE_HANDLERS])
def test_every_handler_is_standalone_and_narrow(action: str) -> None:
    source = helper_source(action)
    compile(source, action, "exec")
    assert "from chemistry_agent" not in source
    assert ("sbatch" in source) == (action == "submit")
    assert ("scancel" in source) == (action in {"cancel", "cancel_external"})
    assert ("def job_upload" in source) == (action == "upload")
    assert ("def _external_job" in source) == (action in {"observe_external", "cancel_external"})
    assert ("def remote_results" in source) == (action == "fetch_results")
    assert ("def lammps_md" in source) == (action == "scientific_snapshot")
    helper = packed_helper(action)
    assert len(helper.command.encode()) < 1024
    assert helper.digest == hashlib.sha256(source.encode()).hexdigest()
    assert helper.digest == program(source.replace("\n", "\r\n")).digest


def test_readers_and_submission_share_no_dispatcher() -> None:
    own = ssh_request({"action": "observe_external", "own_only": True})
    assert own != packed_helper("observe_external")
    assert "def observe_own" in helper_source("observe_external", True)
    for action in ("observe_external", "monitor", "queue", "status"):
        source = helper_source(action)
        assert not any(key in source for key in ("sbatch", "scancel", "def submit(", "def upload"))
    assert len(packed_helper("observe_external").script) < 6000
    assert len(packed_helper("queue").script) < 2500
    assert len(packed_helper("submit").script) < 3000
    with pytest.raises(ValueError):
        ssh_request({"action": "monitor"})
    with pytest.raises(ValueError):
        ssh_request({"action": "not_an_action"})


def invoke(home: Path, source: str = ECHO) -> bool:
    helper = program(source)
    payload = {"name": "测试", "number": 17}
    with subprocess.Popen(
        [sys.executable, *shlex.split(helper.command)[1:]],
        env={"HOME": str(home)}, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
    ) as process:
        hit = send_request(process.stdout, process.stdin, helper, payload)
        assert json.load(process.stdout) == payload
        assert process.wait(timeout=10) == 0
    return hit


@LINUX_SHELL
def test_first_use_repeat_changed_code_corruption_and_unsafe_links(tmp_path: Path) -> None:
    directory = tmp_path / ".cache" / "chem-code"
    script = directory / f"{program(ECHO).digest}.py"
    assert not invoke(tmp_path)
    assert sorted(p.suffix for p in directory.iterdir()) == [".py", ".py"]
    assert stat.S_IMODE(directory.stat().st_mode) == 0o700
    assert stat.S_IMODE(script.stat().st_mode) == 0o600
    before = script.stat().st_mtime_ns
    assert invoke(tmp_path)
    assert script.stat().st_mtime_ns == before
    assert not invoke(tmp_path, ECHO + "# next\n")
    assert invoke(tmp_path)
    script.write_bytes(b"raise SystemExit(17)")
    assert not invoke(tmp_path)
    assert script.read_text() == ECHO
    script.unlink()
    other = tmp_path / "other"
    other.write_text("unchanged")
    script.symlink_to(other)
    assert not invoke(tmp_path)
    assert not script.is_symlink() and other.read_text() == "unchanged"
    loader = next(p for p in directory.glob("*.py") if b"def load_program" in p.read_bytes())
    loader.write_bytes(b"raise SystemExit(18)")
    assert not invoke(tmp_path)
    assert invoke(tmp_path)
    assert not list(directory.glob("*.tmp"))


@LINUX_SHELL
def test_uncacheable_home_falls_back_without_following_symlink(tmp_path: Path) -> None:
    target = tmp_path / "elsewhere"
    target.mkdir()
    (tmp_path / ".cache").symlink_to(target, target_is_directory=True)
    assert not invoke(tmp_path)
    assert not list(target.iterdir())
    (tmp_path / ".cache").unlink()
    (tmp_path / ".cache").write_text("no directory")
    assert not invoke(tmp_path)
    assert (tmp_path / ".cache").read_text() == "no directory"


@LINUX_SHELL
async def test_atomic_race_and_hit_payload_has_no_script(tmp_path: Path) -> None:
    helper = program(ECHO)
    payload = {"x": 42}

    async def call() -> bytes:
        process = await asyncio.create_subprocess_exec(
            sys.executable, *shlex.split(helper.command)[1:], env={"HOME": str(tmp_path)},
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        )
        data = await negotiate(process.stdout, process.stdin, helper, payload)
        out, _ = await process.communicate(data)
        assert not process.returncode and json.loads(out) == payload
        return data

    async with asyncio.timeout(25):
        await asyncio.gather(*(call() for _ in range(6)))
        assert await call() == arguments(payload)
    directory = tmp_path / ".cache" / "chem-code"
    assert len(list(directory.iterdir())) == 2
    for script in directory.iterdir():
        assert hashlib.sha256(script.read_bytes()).hexdigest() == script.stem


@LINUX_SHELL
def test_cached_read_cannot_dispatch_another_action(tmp_path: Path) -> None:
    helper = packed_helper("observe_external")
    result = subprocess.run(
        [sys.executable, *shlex.split(helper.command)[1:]], env={"HOME": str(tmp_path)},
        input=helper.loader + helper.script + b'{"action":"upload"}', capture_output=True,
        timeout=10, check=True,
    )
    assert result.stdout.startswith(b"LM")
    assert "KeyError" in json.loads(result.stdout[2:])["error"]


@LINUX_SHELL
def test_handoff_provisions_only_on_demand(tmp_path: Path) -> None:
    from chemistry_agent.monitoring.monitor import control_program

    spool = tmp_path / "spool"
    payload = {
        "directory": str(spool), "key": "task-8", "generation": 1,
        "request": {"action": "status", "root": str(tmp_path)},
    }

    def call(operation: str, hit: bool) -> None:
        helper = control_program(operation == "prepare")
        with subprocess.Popen(
            [sys.executable, *shlex.split(helper.command)[1:]],
            env={"HOME": str(tmp_path)}, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        ) as process:
            request = dict(payload, operation=operation)
            assert send_request(process.stdout, process.stdin, helper, request) is hit
            response = json.load(process.stdout)
            assert process.wait(timeout=10) == 0
            assert response["active"] is False
            assert response["result"]["status"] == "not_submitted"

    call("prepare", False)
    reader = spool / "slurm-reader.py"
    assert reader.read_text() == helper_source("monitor")
    modification = reader.stat().st_mtime_ns
    call("prepare", True)
    call("read", False)
    call("read", True)
    assert reader.stat().st_mtime_ns == modification
    assert not (spool / "worker.lock").exists()


async def test_managed_binary_channel_sends_only_missing_code() -> None:
    """Exercise real AsyncSSH framing against a loopback server that only echoes JSON."""
    ssh = pytest.importorskip("asyncssh")
    helper = program(ECHO)
    payload = {"query": "例子"}
    stages = [b"LM", b"M", b"H"]
    received = []

    class Loopback(ssh.SSHServer):
        def begin_auth(self, username: str) -> bool:
            return False

    async def echo(process) -> None:
        assert process.command == helper.command
        stage = stages.pop(0)
        if stage == b"LM":
            process.stdout.write(b"L")
            assert await process.stdin.readexactly(len(helper.loader)) == helper.loader
        process.stdout.write(stage[-1:])
        data = await process.stdin.read()
        received.append(data)
        process.stdout.write(data[len(helper.script):] if stage.endswith(b"M") else data)
        process.exit(0)

    key = ssh.generate_private_key("ssh-ed25519")
    async with asyncio.timeout(15), await ssh.create_server(
        Loopback, "127.0.0.1", 0, server_host_keys=[key], process_factory=echo, encoding=None
    ) as listener:
        async with ssh.connect(
            "127.0.0.1", port=listener.get_port(), config=None, agent_path=None,
            known_hosts=([key.convert_to_public()], [], []),
        ) as connection:
            for _ in range(3):
                assert await managed_request(connection, helper, payload) == (
                    arguments(payload), b"", 0
                )
    upload = helper.script + arguments(payload)
    assert received == [upload, upload, arguments(payload)]
