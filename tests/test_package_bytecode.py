"""Desktop builds may cache imports, but a source update must always take precedence."""

import importlib.util
import marshal
import os
import sys
from pathlib import Path

import pytest

spec = importlib.util.spec_from_file_location(
    "package_bytecode", Path(__file__).resolve().parents[1] / "scripts/package_bytecode.py"
)
bytecode = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bytecode)
INTERPRETER = f"{sys.version_info.major}.{sys.version_info.minor}.0"


def _read_value(source: Path) -> str:
    spec = importlib.util.spec_from_file_location("sample", source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.value


def test_update_with_identical_size_and_timestamp(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "chemistry_agent" / "sample.py"
    source.parent.mkdir()
    source.write_text("value = 'old'\n", encoding="utf-8")
    timestamp = source.stat()
    with monkeypatch.context() as context:
        context.setattr(sys, "pycache_prefix", str(tmp_path / "other"))
        assert bytecode.cache_startup(tmp_path, INTERPRETER) == 1
    assert not (tmp_path / "other").exists()
    monkeypatch.setattr(sys, "pycache_prefix", None)
    cache = Path(importlib.util.cache_from_source(str(source)))
    data = cache.read_bytes()
    assert int.from_bytes(data[4:8], "little") == 3  # checked hash
    assert marshal.loads(data[16:]).co_filename == "chemistry_agent/sample.py"
    assert _read_value(source) == "old"
    source.write_text("value = 'new'\n", encoding="utf-8")
    os.utime(source, ns=(timestamp.st_atime_ns, timestamp.st_mtime_ns))
    assert source.stat().st_size == timestamp.st_size
    assert source.stat().st_mtime_ns == timestamp.st_mtime_ns
    assert _read_value(source) == "new"


def test_cross_build_and_large_or_unrelated_payloads(tmp_path: Path) -> None:
    for name in (
        "chemistry_agent/core/config.py",
        "typing_extensions.py",
        "scipy/slow.py",
        "chemistry_agent/frontend/tool.py",
        "pydantic/tests/test_model.py",
    ):
        source = tmp_path / name
        source.parent.mkdir(exist_ok=True, parents=True)
        source.write_text("value = 1\n", encoding="utf-8")
    assert bytecode.cache_startup(tmp_path, "0.0") == 0
    assert not list(tmp_path.rglob("*.pyc"))
    assert bytecode.cache_startup(tmp_path, INTERPRETER) == 2
    assert sorted(p.stem.split(".")[0] for p in tmp_path.rglob("*.pyc")) == [
        "config",
        "typing_extensions",
    ]


@pytest.mark.skipif(
    sys.platform == "win32", reason="Making symlinks requires Windows developer mode"
)
def test_build_never_follows_a_linked_cache_directory(tmp_path: Path) -> None:
    source = tmp_path / "chemistry_agent" / "sample.py"
    source.parent.mkdir()
    source.write_text("value = 1\n", encoding="utf-8")
    target = tmp_path / "outside"
    target.mkdir()
    (source.parent / "__pycache__").symlink_to(target, target_is_directory=True)
    with pytest.raises(ValueError, match="Unexpected bytecode directory"):
        bytecode.cache_startup(tmp_path, INTERPRETER)
    assert not list(target.iterdir())
