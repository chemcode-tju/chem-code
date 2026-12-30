"""Upstream wheels can contain public CI prefixes. Local paths must still fail closed."""

import base64
import hashlib
import importlib.util
from pathlib import Path

import pytest

spec = importlib.util.spec_from_file_location(
    "package_audit", Path(__file__).resolve().parents[1] / "scripts/package_audit.py"
)
audit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(audit)


@pytest.mark.parametrize("encoding", ["utf-8", "utf-16-le"])
def test_build_paths_may_mix_separators(tmp_path: Path, encoding: str) -> None:
    root = tmp_path / "source"
    build = tmp_path / "out"
    check = audit.PathAudit(root, build, build / "site").check
    for prefix in (root, build):
        windows = prefix.as_posix().replace("/", "\\")
        for location in (f"{windows}/debug", f"{windows}\\debug", f"{prefix.as_posix()}\\debug"):
            with pytest.raises(RuntimeError, match="Build path"):
                check(build / "binary", location.encode(encoding))


@pytest.mark.parametrize("name", ["upstream", "zotero_chemistry_agent"])
def test_runner_prefix_requires_an_unchanged_vendor_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    home = tmp_path / "runner"
    source = home / "project"
    site = source / "build" / "site-packages"
    dist = site / f"{name}-1.dist-info"
    dist.mkdir(parents=True)
    binary = site / "compiled.pyd"
    data = f"{home}/.cargo/dependency".encode()
    binary.write_bytes(data)
    checksum = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).decode().rstrip("=")
    (dist / "METADATA").write_text(f"Name: {name}\nVersion: 1\n")
    (dist / "RECORD").write_text(f"{binary.name},sha256={checksum},{len(data)}\n")
    monkeypatch.setattr(Path, "home", lambda: home)
    monkeypatch.setattr(audit, "RUNNER_HOMES", {home.as_posix()})
    monkeypatch.setenv("GITHUB_ACTIONS", "false")
    with pytest.raises(RuntimeError):
        audit.PathAudit(source, site.parent, site).check(binary, data)
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    check = audit.PathAudit(source, site.parent, site).check
    if name == "upstream":
        check(binary, data)
    else:
        with pytest.raises(RuntimeError):
            check(binary, data)
    for modified in (data + b"!", f"{source}/secret".encode("utf-16-le")):
        with pytest.raises(RuntimeError):
            check(binary, modified)
