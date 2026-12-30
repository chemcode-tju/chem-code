"""Explicit, per-account start-at-login preference for the Windows tray only."""

import subprocess
import sys
from pathlib import Path

RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
NAME = "Chem Code Monitor"
OPTIONS = ("-I", "-B", "-X", "utf8", "-m", "chemistry_agent.windows_monitor")


def command() -> str:
    return subprocess.list2cmdline([str(Path(sys.executable).resolve()), *OPTIONS])


def current() -> str:
    import winreg

    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as key:
            value, kind = winreg.QueryValueEx(key, NAME)
        return value if kind == winreg.REG_SZ and isinstance(value, str) else ""
    except FileNotFoundError:
        return ""


def set_login(enabled: bool) -> None:
    import winreg

    value = command()
    if enabled and len(value) > 260:
        raise ValueError("请把 Chem Code 解压到较短的路径，再启用登录时启动。")
    with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_SET_VALUE) as key:
        if enabled:
            winreg.SetValueEx(key, NAME, 0, winreg.REG_SZ, value)
        elif current():
            winreg.DeleteValue(key, NAME)
