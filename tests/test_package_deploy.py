"""The optional service ZIP and desktop audit share the same source layout."""

import importlib
import tomllib
from pathlib import Path
from zipfile import ZipFile

import pytest

ROOT = Path(__file__).resolve().parents[1]


def test_source_bundle_contains_runtime_modules_only(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.syspath_prepend(str(ROOT / "scripts"))
    deploy = importlib.import_module("package_deploy")
    checkout = tmp_path / "checkout"
    monkeypatch.setattr(deploy, "ROOT", checkout)
    expected = set(deploy.FILES) | {
        "src/chemistry_agent/__main__.py",
        "backend/monitoring/desktop_wake.py",
        "frontend/projects/project-space.mjs",
        "frontend/viewers/structure/locales.json",
        "frontend/vendor/tool/LICENSE",
        "frontend/vendor/tool/ORIGIN.md",
        "frontend/vendor/tool/read.wasm",
        "apps/monitor/windows_monitor/__main__.py",
    }
    local = {
        "src/unused.py",
        "backend/monitoring/agent.sqlite3-wal",
        "backend/compute/connection.json",
        "backend/compute/config.pem",
        "backend/.scratch/diagnostic.py",
        "backend/__pycache__/config.pyc",
        "frontend/test.log",
        "frontend/.env.local",
        "frontend/node_modules/other/main.js",
        "frontend/settings/account.json",
        "apps/monitor/windows_monitor/preferences.json",
    }
    for name in expected | local:
        path = checkout / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(name.encode())
    output = tmp_path / "server.zip"
    deploy.package(output)
    with ZipFile(output) as bundle:
        assert set(bundle.namelist()) == expected
        assert all(bundle.read(name) == name.encode() for name in expected)
    entry = checkout / "frontend/projects/project-space.mjs"
    entry.unlink()
    try:
        entry.symlink_to(checkout / "frontend/test.log")
    except OSError:
        pytest.skip("Cannot create symbolic links on this host")
    with pytest.raises((ValueError, RuntimeError), match="symlink"):
        deploy.package(output)


def test_release_checks_cover_every_wheel_source(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.syspath_prepend(str(ROOT / "scripts"))
    audit = importlib.import_module("package_audit")
    wheel = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["tool"]["hatch"][
        "build"
    ]["targets"]["wheel"]
    assert set(wheel["only-include"]) == set(wheel["sources"])
    assert wheel["sources"] == {
        source: (Path("chemistry_agent") / prefix).as_posix()
        for source, prefix in audit.WORKSPACE_ROOTS.items()
    }
