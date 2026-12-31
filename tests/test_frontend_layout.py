"""The source tree and the installed wheel must serve exactly the same module graph."""

import os
import re
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from chemistry_agent import WEB_DIRECTORY
from chemistry_agent.api import create_app
from chemistry_agent.api.assets import WorkspaceAssets

REFERENCES = re.compile(
    r"""(?:\bfrom\s+|\bimport\s*\(?\s*|(?:src|href)=|@import\s+|url\(\s*)"""
    r"""["']((?:\.{1,2}/|/assets/)[a-zA-Z0-9_.-][a-zA-Z0-9_./-]*)(?=[?#"'])"""
)


def test_frontend_modules_are_self_contained() -> None:
    """Check HTML entries, styles, static and lazy JS imports without evaluating vendor code."""
    missing = []
    count = 0
    for directory, folders, files in os.walk(WEB_DIRECTORY):
        folders[:] = [
            folder for folder in folders if folder.casefold() not in {"archive", "vendor"}
        ]
        for name in files:
            page = Path(directory) / name
            if page.suffix not in {".css", ".html", ".js", ".mjs"}:
                continue
            for match in REFERENCES.finditer(page.read_text(encoding="utf-8")):
                path = match[1]
                assert "archive" not in path.casefold().split("/")
                target = (
                    WEB_DIRECTORY / path.removeprefix("/assets/")
                    if path.startswith("/assets/")
                    else page.parent / path
                ).resolve()
                if not target.is_relative_to(WEB_DIRECTORY.resolve()) or not target.is_file():
                    missing.append((page.relative_to(WEB_DIRECTORY), path))
                count += 1
    assert not missing
    assert count > 100


def test_bookmarked_assets_resolve_without_mixing_import_roots(settings_factory) -> None:
    with TestClient(create_app(settings_factory())) as client:
        for old, new in (
            ("project-dialog.mjs", "projects/project-dialog.mjs"),
            ("theme.css", "design/theme.css"),
            ("ui-icons.svg", "design/ui-icons.svg"),
            ("file-preview-pdf.mjs", "viewers/file-preview-pdf.mjs"),
        ):
            reply = client.get(f"/assets/{old}")
            assert reply.status_code == 200 and reply.url.path == f"/assets/{new}"
            assert reply.content == (WEB_DIRECTORY / new).read_bytes()
        assert (
            client.get("/assets/structure/parser.js").content
            == (WEB_DIRECTORY / "viewers/structure/parser.js").read_bytes()
        )
        assert (
            client.get("/assets/automation/index.html", follow_redirects=False).headers["location"]
            == "/settings#automation"
        )
        assert client.get("/assets/%2e%2e/pyproject.toml").status_code == 404
        assert client.post("/assets/theme.css").status_code == 405


def test_real_flat_files_take_priority_over_compatibility_redirects(tmp_path: Path) -> None:
    """A running old UI or a newer module with the same basename must keep its import graph."""
    for name in ("projects", "settings", "automation", "structure"):
        (tmp_path / name).mkdir()
    (tmp_path / "structure/parser.js").write_bytes(b"original parser")
    (tmp_path / "app.mjs").write_bytes(b"root")
    (tmp_path / "settings/app.mjs").write_bytes(b"child")
    (tmp_path / "settings/common.css").write_bytes(b"settings")
    (tmp_path / "projects/common.css").write_bytes(b"projects")
    (tmp_path / "projects/frame.mjs").write_bytes(b"moved")
    (tmp_path / "automation/index.html").write_bytes(b"old entry")
    for modular in (False, True):
        if modular:
            viewer = tmp_path / "viewers/structure/index.html"
            viewer.parent.mkdir(parents=True)
            viewer.touch()
        app = FastAPI()
        app.mount("/assets", WorkspaceAssets(tmp_path))
        with TestClient(app, follow_redirects=False) as client:
            assert client.get("/assets/app.mjs").content == b"root"
            assert client.get("/assets/structure/parser.js").content == b"original parser"
            assert client.get("/assets/settings/app.mjs").content == b"child"
            assert client.get("/assets/common.css").status_code == 404
            assert client.get("/assets/automation/index.html").content == b"old entry"
            moved = client.head("/assets/frame.mjs")
            if modular:
                assert moved.headers["location"] == "/assets/projects/frame.mjs"
            else:
                assert moved.status_code == 404


def test_replaced_asset_never_reuses_metadata_only_cache(tmp_path: Path) -> None:
    source = tmp_path / "app.mjs"
    source.write_bytes(b"export const version = 1")
    recorded = source.stat()
    app = FastAPI()
    app.mount("/", WorkspaceAssets(tmp_path))
    with TestClient(app) as client:
        first = client.get("/app.mjs?v=harness-ui")
        assert first.status_code == 200
        etag = first.headers["etag"]
        conditional = {
            "If-None-Match": f'W/{etag}, "other"',
            "If-Modified-Since": first.headers["last-modified"],
        }
        assert client.get("/app.mjs", headers=conditional).status_code == 304
        assert client.head("/app.mjs").headers["etag"] == etag
        source.write_bytes(b"export const version = 2")
        os.utime(source, ns=(recorded.st_atime_ns, recorded.st_mtime_ns))
        assert source.stat().st_size == recorded.st_size
        updated = client.get("/app.mjs", headers=conditional)
        assert updated.status_code == 200
        assert updated.headers["etag"] != etag
        assert updated.content == source.read_bytes()
        assert (
            client.get(
                "/app.mjs", headers={"If-Modified-Since": first.headers["last-modified"]}
            ).status_code
            == 200
        )
        partial = client.get("/app.mjs", headers={"Range": "bytes=0-5"})
        assert partial.status_code == 206 and partial.content == b"export"
        assert client.get("/app.mjs", headers={"If-None-Match": "*"}).status_code == 304
