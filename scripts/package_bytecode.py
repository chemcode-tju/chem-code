"""Warm the private desktop interpreter without retaining build paths or stale system caches."""

import os
import py_compile
import sys
from collections.abc import Iterator
from pathlib import Path

# Package application code and frequent startup dependencies. Leave scientific
# libraries and browser resources out of the cache to limit installation size.
STARTUP_PACKAGES = (
    "chemistry_agent",
    "fastapi",
    "starlette",
    "pydantic",
    "pydantic_core",
    "pydantic_settings",
    "httpx",
    "uvicorn",
    "click",
    "typing_extensions.py",
)


def _sources(package: Path) -> Iterator[Path]:
    if package.is_symlink():
        return
    if package.is_file():
        yield package
        return
    for directory, folders, files in os.walk(package):
        folders[:] = [
            name
            for name in folders
            if name.casefold() not in {"archive", "__pycache__", "frontend", "tests"}
        ]
        for name in sorted(files):
            path = Path(directory) / name
            if path.suffix == ".py" and not path.is_symlink():
                yield path


def cache_startup(site: Path, python_version: str) -> int:
    """Build source-checked caches only for a matching CPython major/minor version."""
    target = tuple(map(int, python_version.split(".")[:2]))
    if sys.implementation.name != "cpython" or sys.version_info[:2] != target:
        # Cross-builds from a different interpreter remain fully usable from source.
        return 0
    count = 0
    for package in STARTUP_PACKAGES:
        for source in _sources(site / package):
            # Specify both paths. Even a developer-set PYTHONPYCACHEPREFIX must not
            # redirect cache output, and tracebacks must not reveal the builder's home.
            directory = source.parent / "__pycache__"
            if directory.is_symlink():
                raise ValueError(f"Unexpected bytecode directory for {source.name}")
            py_compile.compile(
                str(source),
                cfile=str(directory / f"{source.stem}.{sys.implementation.cache_tag}.pyc"),
                dfile=source.relative_to(site).as_posix(),
                doraise=True,
                optimize=0,
                invalidation_mode=py_compile.PycInvalidationMode.CHECKED_HASH,
            )
            count += 1
    return count
