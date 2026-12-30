"""Read-only Slurm sampling over the current Windows account's OpenSSH aliases."""

import json
import os
import subprocess
import sys
import time
from functools import cache
from pathlib import Path
from threading import Lock, Timer

from chemistry_agent.compute.ssh.ssh_cache import Program, program, send_request
from chemistry_agent.monitoring.continuation_snapshot import HOST, JOB, epoch

_active: set[subprocess.Popen] = set()
_guard = Lock()


@cache
def helper() -> Program:
    source = Path(sys.executable).resolve().parents[1] / "queue_probe.py"
    return program(source.read_text(encoding="utf-8"))


def cancel() -> None:
    """Stop only SSH processes owned by this tray when paused, reconfigured or quit."""
    with _guard:
        for process in _active:
            if process.poll() is None:
                process.kill()


def query(alias: str, previous: dict, entries: list[dict]) -> dict:
    """Send exactly the same isolated Python probe as the Mac helper, without a shell."""
    if not HOST.fullmatch(alias):
        return {"error": "connection"}
    last = epoch(previous.get("accounted"))
    minutes = min(10080, max(30, int((time.time() - last) / 60) + 10)) if last else 1440
    if previous.get("unconfirmed"):
        minutes = max(1440, minutes)
    watched, batches = set(), set()
    for entry in entries:
        if entry["alias"] == alias and JOB.fullmatch(entry["job_id"]):
            (batches if entry["source"] == "batch" else watched).add(entry["job_id"])
    payload = {
        "CHEM_LOOKBACK": minutes,
        "CHEM_WATCH_IDS": ",".join(sorted(watched)),
        "CHEM_BATCH_IDS": ",".join(sorted(batches)),
    }
    try:
        client = helper()
        ssh = Path(os.environ["SystemRoot"]) / "System32/OpenSSH/ssh.exe"
        with subprocess.Popen(
            [
                ssh,
                "-T",
                "-oBatchMode=yes",
                "-oStrictHostKeyChecking=yes",
                "-oConnectTimeout=8",
                "-oForwardAgent=no",
                "-oForwardX11=no",
                "-oClearAllForwardings=yes",
                "-oPermitLocalCommand=no",
                "-oServerAliveInterval=10",
                "-oServerAliveCountMax=2",
                "--",
                alias,
                client.command,
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NO_WINDOW,
        ) as process:
            with _guard:
                _active.add(process)
            timer = Timer(50, process.kill)
            timer.daemon = True
            timer.start()
            try:
                hit = send_request(process.stdout, process.stdin, client, payload)
                body = process.stdout.read(8 * 1024 * 1024 + 1)
                if len(body) > 8 * 1024 * 1024 or process.wait() != 0:
                    return {"error": "timeout" if not timer.is_alive() else "connection"}
                sample = json.loads(body)
                if isinstance(sample, dict):
                    return {**sample, "cache_hit": hit}
            finally:
                timer.cancel()
                with _guard:
                    _active.discard(process)
                if process.poll() is None:
                    process.kill()
    except (KeyError, ValueError, OSError, subprocess.SubprocessError, RecursionError):
        pass
    return {"error": "connection"}
