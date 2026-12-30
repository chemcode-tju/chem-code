"""Desktop pages and the redirects retained for existing bookmarks."""

from urllib.parse import urlencode

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, RedirectResponse

from chemistry_agent.api.assets import WorkspaceAssets
from chemistry_agent.compute.routes import local_service


def register_pages(app: FastAPI, assets: WorkspaceAssets) -> None:
    web_directory = app.state.web_directory

    @app.get("/", include_in_schema=False)
    @app.get("/memory", include_in_schema=False)
    @app.get("/research", include_in_schema=False)
    async def index():
        return FileResponse(web_directory / "index.html")

    @app.get("/monitor", include_in_schema=False)
    @app.get("/monitor/tasks", include_in_schema=False)
    @app.get("/monitor/board", include_in_schema=False)
    async def job_monitor(request: Request):
        local_service(request)
        return FileResponse(web_directory / "index.html")

    @app.get("/structures", include_in_schema=False)
    async def structure_viewer():
        return FileResponse(assets.viewer)

    @app.get("/agents", include_in_schema=False)
    async def agent_settings_page(request: Request):
        parameters = urlencode(
            [
                (key, request.query_params[key])
                for key in ("session", "host", "project_window")
                if key in request.query_params
            ]
        )
        return RedirectResponse(f"/settings{'?' + parameters if parameters else ''}#agent")
