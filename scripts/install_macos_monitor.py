"""Install the optional Chem Code monitor from source or a signed desktop package."""

import base64
import json
import os
import platform
import plistlib
import runpy
import shutil
import stat
import subprocess
import tempfile
import time
from pathlib import Path
from zipfile import ZIP_DEFLATED, BadZipFile, ZipFile

# Configuration
initial_servers = ""
initial_interval_seconds = 60
login_at_install = True

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "apps/monitor/macos"
LABEL = "org.chemcode.monitor"
NAME = "Chem Code Monitor.app"
PROGRAM = "Contents/MacOS/ChemCodeMonitor"
PAYLOAD = "ChemCodeMonitor.zip"
INSTALLER = "install_macos_monitor.py"
IDENTITY = {
    "CFBundleIdentifier": LABEL,
    "CFBundleVersion": "4",
    "CFBundleShortVersionString": "1.3",
    "CFBundleExecutable": Path(PROGRAM).name,
    "ChemCodeWakeProtocol": 1,
    "LSUIElement": True,
}
REQUIRED = {
    PROGRAM,
    "Contents/Info.plist",
    "Contents/Resources/queue_probe.json",
    "Contents/_CodeSignature/CodeResources",
}
ICON = "Contents/Resources/ChemCode.icns"


def verify_monitor(app: Path) -> None:
    """Require the exact release and an intact signature before touching the login item."""
    info = plistlib.loads((app / "Contents/Info.plist").read_bytes())
    if not isinstance(info, dict) or any(info.get(k) != v for k, v in IDENTITY.items()):
        raise ValueError("监控助手标识或版本不匹配，请重新安装 Chem Code。")
    subprocess.run(["/usr/bin/codesign", "--verify", "--deep", "--strict", app], check=True)


def build(app: Path, *, icon: Path | None = None) -> None:
    """The helper needs only AppKit and SSH on the Mac, and Python 3 on the scheduler."""
    contents = app / "Contents"
    resources = contents / "Resources"
    resources.mkdir(parents=True)
    (contents / "MacOS").mkdir()
    subprocess.run(
        [
            "xcrun",
            "clang",
            "-fobjc-arc",
            "-fmodules",
            "-O2",
            "-Wall",
            "-Werror",
            "-arch",
            platform.machine(),
            "-mmacosx-version-min=14.0",
            "-framework",
            "AppKit",
            SOURCE / "ChemCodeMonitor.m",
            SOURCE / "MonitorState.m",
            "-o",
            app / PROGRAM,
        ],
        check=True,
    )
    # A signed copy of the same wire program used by Windows. The installed
    # native helper needs neither a local Python interpreter nor source paths.
    cache = runpy.run_path(str(ROOT / "src/chemistry_agent/automation/ssh_cache.py"))
    probe = cache["program"]((SOURCE.parent / "queue_probe.py").read_text(encoding="utf-8"))
    (resources / "queue_probe.json").write_text(json.dumps({
        "command": probe.command,
        "loader": base64.b64encode(probe.loader).decode(),
        "script": base64.b64encode(probe.script).decode(),
    }), encoding="utf-8")
    info = {
        **IDENTITY,
        "CFBundleName": "Chem Code Monitor",
        "CFBundleDisplayName": "Chem Code 监控助手",
        "CFBundlePackageType": "APPL",
        "LSMinimumSystemVersion": "14.0",
    }
    if icon is None:
        icon = Path("/Applications/Chem Code.app") / ICON
    if icon.is_file():
        shutil.copyfile(icon, resources / icon.name)
        info["CFBundleIconFile"] = icon.name
    (contents / "Info.plist").write_bytes(plistlib.dumps(info))
    subprocess.run(["/usr/bin/codesign", "--force", "--sign", "-", app], check=True)
    verify_monitor(app)


def unpack_monitor(payload: Path, app: Path) -> None:
    """Extract only the fixed files of this standalone helper, never links or arbitrary paths."""
    if payload.is_symlink() or not payload.is_file():
        raise ValueError("未找到内置监控助手，请重新安装 Chem Code。")
    if app.exists() or app.is_symlink():
        raise ValueError("监控助手的临时安装位置必须为空。")
    allowed = {f"{NAME}/{member}": member for member in REQUIRED | {ICON}}
    with ZipFile(payload) as bundle:
        entries = bundle.infolist()
        names = {member.filename for member in entries}
        if (
            len(names) != len(entries)
            or not names.issubset(allowed)
            or not REQUIRED.issubset(allowed[name] for name in names)
            or any(not stat.S_ISREG(member.external_attr >> 16) for member in entries)
            or sum(member.file_size for member in entries) > 16 * 1024 * 1024
        ):
            raise ValueError("内置监控助手文件不完整或格式不受支持。")
        for member in entries:
            destination = app / allowed[member.filename]
            destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            with bundle.open(member) as source, destination.open("xb") as target:
                shutil.copyfileobj(source, target)
    (app / PROGRAM).chmod(0o700)
    verify_monitor(app)


def stage_monitor(resources: Path) -> None:
    """Build and round-trip the helper before the surrounding desktop application is signed."""
    resources.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="chem-code-monitor-") as temporary:
        root = Path(temporary)
        app = root / NAME
        build(app, icon=resources / "ChemCode.icns")
        payload = root / PAYLOAD
        with ZipFile(payload, "w", compression=ZIP_DEFLATED) as bundle:
            for member in sorted(REQUIRED | {ICON}):
                path = app / member
                if member != ICON or path.is_file():
                    bundle.write(path, f"{NAME}/{member}")
        unpack_monitor(payload, root / "verify" / NAME)
        shutil.copyfile(payload, resources / PAYLOAD)
        shutil.copyfile(Path(__file__), resources / INSTALLER)


def workspace() -> Path:
    read = subprocess.run(
        ["/usr/bin/defaults", "read", "org.chemcode.desktop", "WorkspaceLocation"],
        capture_output=True,
        text=True,
    )
    root = (
        Path(read.stdout.strip())
        if not read.returncode
        else Path.home() / "Library/Application Support/Chem Code"
    )
    if not root.is_absolute() or "archive" in (part.casefold() for part in root.parts):
        raise ValueError("请选择有效的 Chem Code 工作区。")
    folder = root / "monitor-assistant"
    if not root.is_dir() or root.is_symlink() or folder.is_symlink():
        raise ValueError("请先打开 Chem Code，检查工作区位置。")
    folder.mkdir(mode=0o700, exist_ok=True)
    for path in (root, folder):
        if path.stat().st_uid != os.getuid() or path.stat().st_mode & 0o077:
            raise ValueError("监控助手需要当前用户的专用工作区。")
    return root


def first_preferences(root: Path, servers: str) -> bytes:
    registry = root / "platform/environments/registry.json"
    choices = json.loads(registry.read_bytes())["environments"] if registry.exists() else []
    enabled = {
        row["id"]: row.get("ssh_alias") or row["id"]
        for row in choices
        if row.get("enabled") and not row.get("removed") and row.get("transport") == "ssh"
    }
    hosts = {}
    for host in (name.strip() for name in servers.split(",") if name.strip()):
        if host not in enabled:
            raise ValueError(f"请先在 Chem Code 中启用 SSH 主机 {host}。")
        hosts[host] = enabled[host]
    return json.dumps(
        {
            "hosts": hosts,
            "interval": initial_interval_seconds,
            "paused": False,
            "wake_enabled": True,
        }
    ).encode()


def login_item(app: Path) -> bytes:
    return plistlib.dumps(
        {
            "Label": LABEL,
            "ProgramArguments": [str(app / PROGRAM)],
            "LimitLoadToSessionType": "Aqua",
            "RunAtLoad": True,
            "KeepAlive": {"SuccessfulExit": False},
            "ThrottleInterval": 30,
            "Umask": 0o077,
            "ProcessType": "Background",
        }
    )


def worker_active(profile: Path) -> bool:
    """The menu app owns this lock until exit, including a manual Finder launch."""
    import fcntl

    lock = profile / "worker.lock"
    if lock.is_symlink():
        raise ValueError("请检查监控助手的工作区。")
    if not lock.exists():
        return False
    with lock.open("rb") as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        return False


def wait_for_worker(profile: Path, active: bool) -> None:
    """Avoid swapping a running bundle or reporting success on a failed launch."""
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        if worker_active(profile) == active:
            return
        time.sleep(0.1)
    raise RuntimeError("监控助手启动失败。" if active else "请先从菜单栏退出监控助手。")


def install(servers: str, *, payload: Path | None = None) -> None:
    """Preserve the user's selection and login preference when upgrading this helper."""
    if platform.system() != "Darwin" or platform.machine() not in {"arm64", "x86_64"}:
        raise SystemExit("监控助手需要 Apple Silicon 或 Intel Mac。")
    os.umask(0o077)
    root = workspace()
    profile = root / "monitor-assistant"
    prefs = profile / "preferences.json"
    first = None if prefs.exists() else first_preferences(root, servers)
    app = Path.home() / "Applications" / NAME
    plist = Path.home() / "Library/LaunchAgents" / f"{LABEL}.plist"
    disabled = profile / "login.plist.disabled"
    app.parent.mkdir(exist_ok=True)
    plist.parent.mkdir(parents=True, exist_ok=True)
    if any(item.is_symlink() for item in (plist, app, prefs, disabled)):
        raise ValueError("安装路径包含符号链接，请核对。")
    if plist.exists() and disabled.exists():
        raise ValueError("监控助手的登录项存在冲突，请核对。")
    if (
        app.exists()
        and plistlib.loads((app / "Contents/Info.plist").read_bytes()).get("CFBundleIdentifier")
        != LABEL
    ):
        raise ValueError("此位置已有其他应用。")
    enabled = plist.exists() or (not disabled.exists() and login_at_install)
    destination = plist if enabled else disabled
    old = destination.read_bytes() if destination.exists() else None
    if old is not None and (
        plistlib.loads(old).get("ProgramArguments") != [str(app / PROGRAM)]
        or plistlib.loads(old).get("Label") != LABEL
    ):
        raise ValueError("请先检查已有的监控助手登录项。")
    domain = f"gui/{os.getuid()}"
    target = f"{domain}/{LABEL}"

    def service(action: str, *args: str | Path) -> bool:
        return (
            subprocess.run(
                ["/bin/launchctl", action, *args], capture_output=True, timeout=30
            ).returncode
            == 0
        )

    with tempfile.TemporaryDirectory(dir=app.parent) as temporary:
        stage = Path(temporary) / NAME
        backup = Path(temporary) / "previous.app"
        if payload is None:
            build(stage)
        else:
            unpack_monitor(payload, stage)
        loaded = service("print", target)
        if loaded:
            if not old or not service("bootout", target):
                raise RuntimeError("旧监控助手仍在运行。")
        staged = started = created_prefs = False
        try:
            wait_for_worker(profile, False)
            if app.exists():
                app.rename(backup)
            stage.rename(app)
            staged = True
            if first is not None:
                with prefs.open("xb") as stream:
                    created_prefs = True
                    stream.write(first)
            destination.write_bytes(login_item(app))
            if enabled:
                started = service("bootstrap", domain, plist)
                if not started:
                    raise RuntimeError("无法加载监控助手登录项。")
                wait_for_worker(profile, True)
        except BaseException:
            if started:
                service("bootout", target)
            if staged:
                app.rename(stage)
            if backup.exists():
                backup.rename(app)
            if created_prefs:
                prefs.unlink(missing_ok=True)
            if old is None:
                destination.unlink(missing_ok=True)
            else:
                destination.write_bytes(old)
            if loaded and plist.exists():
                service("bootstrap", domain, plist)
            raise
    print(f"已安装 {app}")
    print(f"登录启动配置 {destination}")


def main() -> None:
    folder = Path(__file__).resolve().parent
    # A packaged installer must fail closed on a missing/invalid payload and
    # never try to invoke a compiler on an end user's Mac.
    bundled = folder.name != "scripts"
    try:
        install(initial_servers, payload=folder / PAYLOAD if bundled else None)
    except (BadZipFile, plistlib.InvalidFileException, subprocess.SubprocessError) as exc:
        if not bundled:
            raise
        raise SystemExit("内置监控助手校验或安装失败，请检查 Chem Code 安装包。") from exc
    except (OSError, RuntimeError, ValueError) as exc:
        raise SystemExit(str(exc)) from exc


if __name__ == "__main__":
    main()
