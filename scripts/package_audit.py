"""Check package paths, including precompiled wheels built on GitHub-hosted machines."""

import base64
import hashlib
import importlib.metadata
import os
from collections.abc import Iterator
from pathlib import Path

RUNNER_HOMES = {"/Users/runner", "C:/Users/runneradmin"}


WORKSPACE_ROOTS = {
    "src/chemistry_agent": Path(),
    "backend": Path(),
    "frontend": Path("frontend"),
    "apps/monitor/windows_monitor": Path("windows_monitor"),
}
WEB_TYPES = {
    ".bcmap",
    ".css",
    ".glsl",
    ".html",
    ".icc",
    ".js",
    ".mjs",
    ".pfb",
    ".svg",
    ".ttf",
    ".wasm",
    ".woff",
    ".woff2",
}
WEB_METADATA = {
    "design/antigravity-source.txt",
    "vendor/file-preview-sources.md",
    "vendor/harness/Montserrat-OFL.txt",
    "vendor/markdown-it-LICENSE.txt",
    "viewers/structure/locales.json",
}


def _runtime_files(directory: Path, *, installed: bool = False) -> Iterator[Path]:
    """Do not follow linked trees, developer caches or local scratch directories."""
    if directory.is_symlink() or not directory.is_dir():
        raise RuntimeError(f"Missing source directory or symlink {directory.name}")
    for folder, dirs, files in os.walk(directory):
        dirs[:] = [
            name
            for name in dirs
            if name.casefold() not in {"__pycache__", "archive"}
            and (installed or (not name.startswith(".") and name != "node_modules"))
        ]
        for name in dirs:
            if (Path(folder) / name).is_symlink():
                raise RuntimeError(f"Unexpected symlink directory {name}")
        for name in files:
            if name.endswith((".pyc", ".pyo")) or (not installed and name.startswith(".")):
                continue
            path = Path(folder) / name
            if path.is_symlink():
                raise RuntimeError(f"Unexpected symlink {name}")
            if path.is_file():
                yield path


def _web_asset(path: Path) -> bool:
    """Ship UI code, viewer resources and bundled third-party attribution."""
    return (
        path.suffix in WEB_TYPES
        or path.as_posix() in WEB_METADATA
        or path.match("vendor/*/icons.json")
        or path.name in {"LICENSE", "license.txt", "LICENSE.txt", "ORIGIN.md"}
        or path.name.startswith("LICENSE_")
        or path.match("LICENSE-*.txt")
    )


def workspace_sources(root: Path) -> Iterator[tuple[Path, Path]]:
    """Map each source to its wheel path for desktop and optional service packages."""
    seen: set[Path] = set()
    for source_name, prefix in WORKSPACE_ROOTS.items():
        source = root / source_name
        for file in _runtime_files(source):
            local = file.relative_to(source)
            include = _web_asset(local) if source_name == "frontend" else file.suffix == ".py"
            if not include:
                continue
            relative = prefix / local
            if relative in seen:
                raise RuntimeError(f"Duplicate package path {relative}")
            seen.add(relative)
            yield file, relative


def audit_workspace(root: Path, site: Path) -> int:
    """Verify the installed wheel against all source roots, including lazy imports."""
    package = site / "chemistry_agent"
    expected: set[Path] = set()
    for file, relative in workspace_sources(root):
        installed = package / relative
        expected.add(relative)
        if not installed.is_file() or installed.is_symlink():
            raise RuntimeError(f"Missing package file {relative}")
        if installed.read_bytes() != file.read_bytes():
            raise RuntimeError(f"Package differs from source {relative}")
    for installed in _runtime_files(package, installed=True):
        relative = installed.relative_to(package)
        if relative not in expected:
            raise RuntimeError(f"Unexpected package file {relative}")
    return len(expected)


def prefixes(*roots: Path) -> set[bytes]:
    """Match host paths written by both native tools and POSIX-style build tools."""
    return {
        (root.as_posix() + "/").encode(encoding)
        for root in roots
        if root.parent != root
        for encoding in ("utf-8", "utf-16-le")
    }


def third_party_records(site: Path) -> dict[Path, str]:
    """Use wheel RECORD hashes to distinguish vendor bytes from our build output."""
    records = {}
    for package in importlib.metadata.distributions(path=[str(site)]):
        if package.metadata["Name"].replace("_", "-").lower() == "zotero-chemistry-agent":
            continue
        for entry in package.files or ():
            if entry.hash and entry.hash.mode == "sha256":
                records[Path(entry.locate())] = entry.hash.value
    return records


class PathAudit:
    def __init__(self, root: Path, build: Path, site: Path) -> None:
        home = Path.home()
        self.build = prefixes(root, build)
        self.home = prefixes(home)
        hosted = os.getenv("GITHUB_ACTIONS") == "true" and home.as_posix() in RUNNER_HOMES
        self.records = third_party_records(site) if hosted else {}

    def check(self, path: Path, content: bytes) -> None:
        # Windows tools also append POSIX suffixes to native paths. Normalise
        # only for lookup, keeping the original bytes for the wheel hash.
        searchable = content.replace(b"\\", b"/")
        if any(value in searchable for value in self.build):
            raise RuntimeError(f"Build path in {path.name}")
        if not any(value in searchable for value in self.home):
            return
        checksum = base64.urlsafe_b64encode(hashlib.sha256(content).digest()).decode().rstrip("=")
        if self.records.get(path) != checksum:
            raise RuntimeError(f"Local home directory in {path.name}")
