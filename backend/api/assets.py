"""Serve the bundled frontend, preserving bookmarked links from the flat v0.2 layout."""

from pathlib import Path

from fastapi.responses import RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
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
        return await super().get_response(path, scope)
