"""Switch a launchd-owned workspace to a replacement Mac bundle without a second writer."""

import json
import os
import plistlib
import sqlite3
import subprocess
import sys
from contextlib import closing
from pathlib import Path
from xml.parsers.expat import ExpatError

# Configuration
service_label = "com.chem-code.local-web"
retry_later = 75

# The same check works on the pre-main-chat database, before any migrations.
# A completed run or an already submitted remote job is not a local operation.
BUSY_SQL = """
    SELECT 1 FROM sessions WHERE active_run_id IS NOT NULL
    UNION ALL SELECT 1 FROM chat_requests WHERE status IN ('queued', 'running')
    UNION ALL SELECT 1 FROM runs WHERE status='running'
    UNION ALL SELECT 1 FROM agent_events WHERE status='running'
    UNION ALL SELECT 1 FROM agent_approvals WHERE state='pending'
    UNION ALL SELECT 1 FROM side_answers WHERE answer IS NULL AND error IS NULL
    LIMIT 1
"""


def installed_build(contents: Path) -> str:
    """Use the on-disk plist, not NSBundle's cache or the public version number."""
    try:
        info = plistlib.loads((contents / "Info.plist").read_bytes())
    except (OSError, ValueError, plistlib.InvalidFileException, ExpatError):
        return ""
    if not isinstance(info, dict) or info.get("CFBundleIdentifier") != "org.chemcode.desktop":
        return ""
    build = info.get("ChemCodeBuildID")
    return build if isinstance(build, str) else ""


def complete_bundle(contents: Path) -> bool:
    """Do not exit partway through a Finder copy or with an incomplete replacement."""
    try:
        result = subprocess.run(
            ["/usr/bin/codesign", "--verify", "--strict", str(contents.parent)],
            capture_output=True,
            timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return result.returncode == 0


def restart_legacy(root: Path, identity: str, job: dict) -> int:
    """One-time bridge for a service too old to notice its own replacement."""
    arguments = job.get("ProgramArguments", [])
    if (
        job.get("Label") != service_label
        or job.get("KeepAlive") is not True
        or job.get("EnvironmentVariables", {}).get("CHEM_CODE_DESKTOP_DATA") != str(root)
        or arguments != [sys.executable, "-I", "-B", "-m", "chemistry_agent.shared_desktop"]
    ):
        return 1
    ready = root.parent / "Chem Code Shared" / "ready.json"
    info = json.loads(ready.read_text())
    if info.get("identity") != identity or info.get("build"):
        return 0  # A different service already took over. Redo the native handshake.
    if info.get("root") != str(root) or type(info.get("pid")) is not int:
        return 1
    target = f"gui/{os.getuid()}/{service_label}"
    status = subprocess.run(
        ["/bin/launchctl", "print", target], capture_output=True, text=True, timeout=5, check=True
    )
    if f"pid = {info['pid']}" not in {line.strip() for line in status.stdout.splitlines()}:
        return 1
    database = root / "agent.sqlite3"
    with closing(sqlite3.connect(f"{database.as_uri()}?mode=ro", timeout=1, uri=True)) as db:
        if db.execute(BUSY_SQL).fetchone():
            return retry_later
    if json.loads(ready.read_text()) == info:
        # Signal the verified per-user job, never an arbitrary PID from a file.
        subprocess.run(["/bin/launchctl", "kill", "SIGTERM", target], check=True, timeout=5)
    return 0


def main() -> None:
    root = Path(os.environ["CHEM_CODE_DESKTOP_DATA"])
    identity = os.environ["CHEM_CODE_UPGRADE_IDENTITY"]
    contents = Path(sys.executable).parents[3]
    if not installed_build(contents) or not complete_bundle(contents):
        raise SystemExit(1)
    path = Path.home() / "Library/LaunchAgents" / f"{service_label}.plist"
    raise SystemExit(restart_legacy(root, identity, plistlib.loads(path.read_bytes())))


if __name__ == "__main__":
    main()
