"""Serve the bundled frontend, preserving bookmarked links from the flat v0.2 layout."""

import hashlib
import os
from pathlib import Path

from fastapi.responses import FileResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import Headers
from starlette.staticfiles import NotModifiedResponse
from starlette.types import Scope

_COMPONENTS = (
    "chat",
    "components",
    "design",
    "projects",
    "settings",
    "viewers",
    "workspace",
    "workspace/compute",
    "workspace/files",
    "workspace/terminal",
)


def _content_tag(path: Path) -> str:
    with path.open("rb") as source:
        digest = hashlib.file_digest(source, "sha256")
    return f'"{digest.hexdigest()}"'


class WorkspaceAssets(StaticFiles):
    """Point older clients at canonical URLs so relative module imports resolve correctly."""

    def __init__(self, directory: Path) -> None:
        super().__init__(directory=directory)
        # A shared worker may still own a complete copy of the previous release.
        self.modular = (directory / "viewers" / "structure" / "index.html").is_file()
        self.viewer = directory / ("viewers" if self.modular else "") / "structure" / "index.html"
        self.redirects = {
            item.name: f"/assets/{component}/{item.name}"
            for component in _COMPONENTS
            for item in (directory / component).glob("*")
            if item.suffix in {".mjs", ".css", ".js", ".svg"} and item.is_file()
        }

    def file_response(
        self,
        full_path: str | os.PathLike[str],
        stat_result: os.stat_result,
        scope: Scope,
        status_code: int = 200,
    ) -> FileResponse:
        # Defer validation until get_response can hash the resolved file off the event loop.
        # A new wheel may have the same timestamps and file sizes as the previous one.
        return FileResponse(full_path, status_code=status_code, stat_result=stat_result)

    async def get_response(self, path: str, scope: Scope) -> Response:
        # Keep StaticFiles' method and path checks for everything outside the old URL set.
        if scope["method"] in {"GET", "HEAD"}:
            normalized = path.replace("\\", "/")
            if normalized == "automation/index.html":
                return RedirectResponse("/settings#automation")
            if normalized in self.redirects:
                return RedirectResponse(self.redirects[normalized])
            if (
                self.modular
                and normalized.startswith("structure/")
                and ".." not in normalized.split("/")
            ):
                path = f"viewers/{normalized}"
        response = await super().get_response(path, scope)
        if isinstance(response, FileResponse):
            response.headers["etag"] = await run_in_threadpool(_content_tag, Path(response.path))
            # A date alone cannot distinguish a same-second update. Keep HEAD, ranges,
            # redirects and Starlette's method and directory checks unchanged.
            match = Headers(scope=scope).get("if-none-match")
            if match and self.is_not_modified(response.headers, Headers({"if-none-match": match})):
                return NotModifiedResponse(response.headers)
        return response
