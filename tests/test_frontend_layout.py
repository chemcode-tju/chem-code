"""The source tree and the installed wheel must serve exactly the same module graph."""

import os
import re
from pathlib import Path

from chemistry_agent.api import create_app
from fastapi.testclient import TestClient

from chemistry_agent import WEB_DIRECTORY

REFERENCES = re.compile(
    r"""(?:\bfrom\s+|\bimport\s*\(?\s*|(?:src|href)=|@import\s+|url\(\s*)"""
    r"""["']((?:\.{1,2}/|/assets/)[a-zA-Z0-9_.-][a-zA-Z0-9_./-]*)(?=[?#"'])"""
)


def test_frontend_modules_are_self_contained() -> None:
    """Check HTML entries, styles, static and lazy JS imports without evaluating vendor code."""
    missing = []
    count = 0
    for directory, folders, files in os.walk(WEB_DIRECTORY):
        folders[:] = [folder for folder in folders if folder.casefold() not in {"archive", "vendor"}]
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
        assert client.get("/assets/structure/parser.js").content == (
            WEB_DIRECTORY / "viewers/structure/parser.js"
        ).read_bytes()
        assert client.get("/assets/automation/index.html", follow_redirects=False).headers[
            "location"
        ] == "/settings#automation"
        assert client.get("/assets/%2e%2e/pyproject.toml").status_code == 404
        assert client.post("/assets/theme.css").status_code == 405
