"""Check package paths, including precompiled wheels built on GitHub-hosted machines."""

import base64
import hashlib
import importlib.metadata
import os
from collections.abc import Iterator
from pathlib import Path

RUNNER_HOMES = {"/Users/runner", "C:/Users/runneradmin"}


def _runtime_files(directory: Path) -> Iterator[Path]:
    """Only inspect shipped sources and assets, never local caches or build output."""
    for folder, dirs, files in os.walk(directory):
        dirs[:] = [
            name for name in dirs if not name.startswith(".")
            and name.casefold() not in {"__pycache__", "archive", "node_modules"}
        ]
        for name in files:
            if not name.startswith(".") and not name.endswith((".pyc", ".pyo")):
                yield Path(folder) / name


def audit_workspace(root: Path, site: Path) -> int:
    """Verify the installed wheel against all source roots, including lazy imports."""
    package = site / "chemistry_agent"
    sources = {
        root / "src/chemistry_agent": Path(),
        root / "backend": Path(),
        root / "frontend": Path("frontend"),
        root / "apps/monitor/windows_monitor": Path("windows_monitor"),
    }
    expected: set[Path] = set()
    for source, prefix in sources.items():
        if not source.is_dir():
            raise RuntimeError(f"Missing source directory {source.relative_to(root)}")
        for file in _runtime_files(source):
            relative = prefix / file.relative_to(source)
            installed = package / relative
            if relative in expected:
                raise RuntimeError(f"Duplicate package path {relative}")
            expected.add(relative)
            if not installed.is_file() or installed.is_symlink():
                raise RuntimeError(f"Missing package file {relative}")
            if file.is_symlink() or installed.read_bytes() != file.read_bytes():
                raise RuntimeError(f"Package differs from source {relative}")
    for installed in _runtime_files(package):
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
