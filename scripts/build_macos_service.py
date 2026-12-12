"""Prepare the optional current-user launch agent without changing any running service."""

import os
import plistlib
from pathlib import Path

# Configuration
app = Path("/Applications/Chem Code.app")
workspace = Path.home() / "Library/Application Support/Chem Code"
output = Path(__file__).resolve().parents[1] / "output/macos"
label = "com.chem-code.local-web"


def main() -> None:
    os.umask(0o077)
    home = Path.home()
    paths = [
        home / ".local/bin",
        home / ".npm-global/bin",
        home / ".volta/bin",
        home / ".cargo/bin",
        "/opt/homebrew/bin",
        "/opt/homebrew/sbin",
        "/usr/local/bin",
        home / "Applications/Codex.app/Contents/Resources",
        "/Applications/Codex.app/Contents/Resources",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
    ]
    python = app / "Contents/Resources/Python/bin/python3.11"
    job = {
        "Label": label,
        "ProgramArguments": [str(python), "-I", "-B", "-m", "chemistry_agent.shared_desktop"],
        "WorkingDirectory": str(workspace),
        "EnvironmentVariables": {
            "CHEM_CODE_DESKTOP_DATA": str(workspace),
            "PATH": os.pathsep.join(map(str, paths)),
        },
        "Umask": 0o077,
        "RunAtLoad": True,
        "KeepAlive": True,
        "ThrottleInterval": 10,
        "ExitTimeOut": 30,
        "StandardOutPath": str(workspace / "service.log"),
        "StandardErrorPath": str(workspace / "service.log"),
    }
    output.mkdir(parents=True, exist_ok=True)
    (output / f"{label}.plist").write_bytes(plistlib.dumps(job))


if __name__ == "__main__":
    main()
