"""Build and audit the self-contained native Windows x64 or ARM64 portable package."""

import hashlib
import importlib.metadata
import json
import os
import platform
import re
import shutil
import struct
import subprocess
import tempfile
import tomllib
from pathlib import Path
from urllib.request import urlopen
from zipfile import ZIP_DEFLATED, ZipFile

# Configuration
output = Path(__file__).resolve().parents[1] / "output" / "windows"
download_cache = output / "downloads"
electron_version = "45.8.3"
python_version = "3.13.17"
architecture = os.getenv("CHEM_CODE_WINDOWS_ARCH", platform.machine()).lower()
if architecture in {"amd64", "x86_64"}:
    architecture = "x64"
if architecture not in {"x64", "arm64"}:
    raise SystemExit("Choose x64 or arm64 for CHEM_CODE_WINDOWS_ARCH.")

if architecture == "arm64":
    target_platform = "aarch64-pc-windows-msvc"
    embed_arch = "arm64"
    pe_machine = 0xAA64
    python_sha256 = "7b58787a047b400edbfcb539aa3cdb4e2ed77bf0f22cae42b7c01cedd7dd6614"
    electron_sha256 = "e247a247a9fb8751a72dedffa3fee00017a5b734f0a33afd83c76916e087753f"
else:
    target_platform = "x86_64-pc-windows-msvc"
    embed_arch = "amd64"
    pe_machine = 0x8664
    python_sha256 = "9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38"
    electron_sha256 = "ecd177071a451c969516cc945187ea1c9dcd5c95804c852081e8d36a994c7600"

ROOT = Path(__file__).resolve().parents[1]


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def download(url: str, checksum: str) -> Path:
    download_cache.mkdir(parents=True, exist_ok=True)
    target = download_cache / url.rsplit("/", 1)[-1]
    if target.is_file() and digest(target) == checksum:
        return target
    pending = target.with_suffix(".partial")
    try:
        with urlopen(url, timeout=90) as source, pending.open("wb") as destination:
            shutil.copyfileobj(source, destination)
        if digest(pending) != checksum:
            raise ValueError(f"SHA-256 mismatch for {target.name}")
        pending.replace(target)
    finally:
        pending.unlink(missing_ok=True)
    return target


def extract(archive: Path, target: Path) -> None:
    with ZipFile(archive) as source:
        source.extractall(target)


def install_python(resources: Path, build: Path) -> None:
    url = f"https://www.python.org/ftp/python/{python_version}/python-{python_version}-embed-{embed_arch}.zip"
    runtime = resources / "Python"
    extract(download(url, python_sha256), runtime)
    if architecture == "arm64":
        # CPython 3.13.17 also ships the AMD64/Arm64EC compatibility runtime.
        # Native ARM64 extensions use vcruntime140.dll.
        (runtime / "vcruntime140_1.dll").unlink()
    search_path = next(runtime.glob("python*._pth"))
    stdlib = search_path.stem + ".zip"
    search_path.write_text(f"{stdlib}\n.\nLib/site-packages\nimport site\n", encoding="ascii")
    site = runtime / "Lib/site-packages"
    subprocess.run(
        [
            "uv", "--no-config", "pip", "install", "--no-compile-bytecode",
            "--target", site, "--python-version", python_version,
            "--python-platform", target_platform,
            "--only-binary", ":all:", "--link-mode", "copy",
            "-r", "pyproject.toml", "--extra", "automation",
        ],
        cwd=ROOT,
        check=True,
    )
    wheel_dir = build / "wheel"
    subprocess.run(["uv", "build", "--wheel", "--out-dir", wheel_dir], cwd=ROOT, check=True)
    extract(next(wheel_dir.glob("*.whl")), site)
    # Generated host scripts have machine-local shebangs and are unused by the package.
    for name in ("bin", "Scripts"):
        scripts = site / name
        if scripts.is_dir():
            shutil.rmtree(scripts)
    for cache in site.rglob("__pycache__"):
        shutil.rmtree(cache)
    from package_bytecode import cache_startup

    print(f"Source-checked desktop modules: {cache_startup(site, python_version)}")
    shutil.copy2(runtime / "LICENSE.txt", resources / "LICENSE-Python.txt")
    versions = sorted(
        f"{item.metadata['Name']}=={item.version}"
        for item in importlib.metadata.distributions(path=[str(site)])
    )
    (resources / "Bundled Packages.txt").write_text("\n".join(versions) + "\n", encoding="utf-8")


def audit(app: Path, build: Path) -> int:
    """Reject incompatible binaries, installation data and paths tied to this build."""
    from package_audit import PathAudit, audit_workspace

    site = app / "resources/Python/Lib/site-packages"
    print(f"Verified {audit_workspace(ROOT, site)} application files against source.")
    paths = PathAudit(ROOT, build, site)
    private_names = {".env", ".git", "auth.json", "agent.sqlite3", "knowledge-mcp.token"}
    private_key = re.compile(rb"-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----")
    binaries = 0
    for path in app.rglob("*"):
        relative = path.relative_to(app)
        if path.is_symlink() or path.name in private_names or "archive" in relative.parts:
            raise RuntimeError(f"Unexpected installation data in {relative}")
        if not path.is_file():
            continue
        data = path.read_bytes()
        paths.check(path, data)
        if path.suffix.lower() in {".exe", ".pyd", ".dll"}:
            offset = struct.unpack_from("<I", data, 60)[0] if data[:2] == b"MZ" else 0
            if data[offset:offset + 6] != b"PE\0\0" + struct.pack("<H", pe_machine):
                raise RuntimeError(f"Expected Windows {architecture} PE executable in {relative}")
            binaries += 1
        if "chemistry_agent" in relative.parts and private_key.search(data):
            raise RuntimeError(f"Potential private key in {relative}")
    return binaries


def build_bundle(destination: Path, build: Path, version: str) -> None:
    app = build / "Chem Code"
    electron = f"electron-v{electron_version}-win32-{architecture}.zip"
    url = f"https://github.com/electron/electron/releases/download/v{electron_version}/{electron}"
    extract(download(url, electron_sha256), app)
    (app / "electron.exe").rename(app / "Chem Code.exe")
    resources = app / "resources"
    (resources / "default_app.asar").unlink()
    shell = resources / "app"
    shell.mkdir()
    shell_source = ROOT / "apps/windows"
    shutil.copy2(shell_source / "main.cjs", shell)
    manifest = json.loads((shell_source / "package.json").read_text(encoding="utf-8"))
    manifest["version"] = version
    (shell / "package.json").write_text(json.dumps(manifest) + "\n", encoding="utf-8")
    shutil.copy2(ROOT / "LICENSE", resources / "LICENSE-ChemCode.txt")
    shutil.copy2(shell_source / "README.md", app / "使用说明 README.md")

    install_python(resources, build)
    shutil.copy2(ROOT / "apps/monitor/queue_probe.py", resources)
    runtime = resources / "Python"
    shutil.copy2(runtime / "pythonw.exe", runtime / "Chem Code Monitor.exe")
    executables = audit(app, build)
    if os.name == "nt":
        subprocess.run(
            [
                resources / "Python/python.exe", "-I", "-B", "-X", "utf8", "-c",
                "from chemistry_agent.api import WEB_DIRECTORY; "
                "from chemistry_agent.windows_monitor import tray; "
                "import ase, asyncssh, matplotlib, numpy, scipy, websockets, sysconfig; "
                f"assert sysconfig.get_platform() == 'win-{embed_arch}'; "
                "assert (WEB_DIRECTORY / 'index.html').is_file()",
            ],
            cwd=build,
            check=True,
        )
        subprocess.run(
            [
                resources / "Python/python.exe", "-I", "-B", "-X", "utf8",
                ROOT / "scripts/smoke_desktop.py",
            ],
            cwd=build,
            check=True,
            timeout=240,
        )

    with ZipFile(destination, "w", compression=ZIP_DEFLATED, compresslevel=6) as archive:
        for file in sorted(app.rglob("*")):
            if file.is_file():
                archive.write(file, file.relative_to(build).as_posix())
    with ZipFile(destination) as archive:
        if corrupt := archive.testzip():
            raise RuntimeError(f"ZIP CRC verification failed for {corrupt}")
    print(f"Verified {executables} {architecture} PE files and all ZIP entries.")


def main() -> None:
    project = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    version = project["version"]
    output.mkdir(parents=True, exist_ok=True)
    print(f"Building Windows {architecture} from {target_platform} wheels.", flush=True)
    target = output / f"Chem-Code-{version}-Windows-{architecture}.zip"
    with tempfile.TemporaryDirectory(prefix="chem-code-windows-", dir=output) as temporary:
        build = Path(temporary)
        artifact = build / target.name
        build_bundle(artifact, build, version)
        artifact.replace(target)
    target.with_suffix(".zip.sha256").write_text(
        f"{digest(target)}  {target.name}\n", encoding="ascii"
    )
    print(target)


if __name__ == "__main__":
    main()
