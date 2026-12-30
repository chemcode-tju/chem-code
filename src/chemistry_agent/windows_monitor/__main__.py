"""Start or reveal the helper for this Windows account's desktop workspace."""

import hashlib
import os
import sys
import time
from pathlib import Path

from chemistry_agent.automation.continuation_snapshot import (
    private_directory,
    read_object,
    windows_lease,
)
from chemistry_agent.windows_monitor import login
from chemistry_agent.windows_monitor import native as win
from chemistry_agent.windows_monitor.service import Monitor
from chemistry_agent.windows_monitor.tray import TITLE, Tray


def main() -> None:
    show = os.environ.pop("CHEM_CODE_TRAY_OPEN", "") == "1"
    upgrade = os.environ.pop("CHEM_CODE_TRAY_UPGRADE", "") == "1"
    base = Path(os.environ["LOCALAPPDATA"]).resolve()
    root = base / "Chem Code" / "Workspace"
    folder = root / "monitor-assistant"
    if any(part.casefold() == "archive" for part in base.parts):
        return
    for path in (root.parent, root, folder):
        path.mkdir(mode=0o700, exist_ok=True)
        if not private_directory(path):
            raise PermissionError("Invalid desktop workspace")
    name = "ChemCode.Monitor." + hashlib.sha256(str(root).casefold().encode()).hexdigest()[:20]
    prefs = read_object(folder, "preferences.json")
    old = prefs.get("executable")
    moved = isinstance(old, str) and bool(old) and Path(old) != Path(sys.executable).resolve()
    previous = win.find(name, None)
    login_enabled = bool(login.current())
    if upgrade and not (moved and (previous or login_enabled)):
        return
    if previous and moved and (show or upgrade):
        win.post(previous, win.WM_CLOSE, 0, 0)
        for _ in range(50):
            if not win.find(name, None):
                break
            time.sleep(0.1)
    elif previous:
        if show:
            win.post(previous, win.WM_SHOW, 0, 0)
        return
    for _ in range(30):
        with windows_lease(folder / "worker.lock") as owned:
            if owned:
                if moved and login_enabled:
                    login.set_login(True)
                state = Monitor(root)
                try:
                    Tray(state, name).run(show)
                finally:
                    state.close()
                return
        previous = win.find(name, None)
        if previous:
            if show:
                win.post(previous, win.WM_SHOW, 0, 0)
            return
        time.sleep(0.1)


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError) as error:
        win.alert(None, str(error), TITLE, 0x30)
