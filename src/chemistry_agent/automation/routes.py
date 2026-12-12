from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import RedirectResponse

from chemistry_agent.automation import notifications as notices
from chemistry_agent.automation.configuration import (
    CalculationConfiguration,
)
from chemistry_agent.automation.service import AutomationService
from chemistry_agent.errors import AgentError

router = APIRouter(tags=["automation"])
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}


def local_service(request: Request) -> AutomationService:
    """Protect local SSH and calculation state from shared or remote clients."""
    if request.app.state.settings.auth_enabled:
        raise AgentError("automation_local_only", "此版本自动化仅用于本地单用户部署。", 403)
    if (
        request.url.hostname not in LOCAL_HOSTS
        or not request.client
        or request.client.host not in LOCAL_HOSTS
    ):
        raise AgentError("automation_local_only", "自动化接口仅允许本机访问。", 403)
    origin = request.headers.get("origin")
    if origin and origin != f"{request.url.scheme}://{request.url.netloc}":
        raise AgentError("origin_rejected", "请求来源不被允许。", 403)
    return request.app.state.automation


@router.get("/api/automation/configuration")
async def configuration(service: Annotated[AutomationService, Depends(local_service)]) -> dict:
    return CalculationConfiguration(service.settings.platform_path).read()


@router.get("/automation", include_in_schema=False)
async def automation_page() -> RedirectResponse:
    return RedirectResponse("/settings#automation", status_code=307)


@router.get("/api/automation/notifications")
async def notifications(
    request: Request,
    limit: int = Query(40, ge=1, le=10000),
    unread_only: bool = False,
    summary: bool = False,
) -> dict:
    local_service(request)
    state = request.app.state
    if monitor := getattr(state, "task_monitor", None):
        return monitor.events.notification_inbox(limit)
    return await notices.progress_query(state, notices.inbox, limit, unread_only, summary)


@router.post("/api/automation/notifications/read-all")
async def read_all_notifications(
    request: Request, through: int | None = Query(None, ge=0, le=2**63 - 1)
) -> dict:
    local_service(request)
    state = request.app.state
    if monitor := getattr(state, "task_monitor", None):
        monitor.events.mark_read()
    else:
        await notices.progress_query(state, notices.mark_read, None, through)
    return {"read": True}


@router.post("/api/automation/notifications/{event_id}/read")
async def read_notification(event_id: str, request: Request) -> dict:
    local_service(request)
    state = request.app.state
    if monitor := getattr(state, "task_monitor", None):
        try:
            monitor.events.mark_read(str(UUID(event_id)))
        except ValueError as exc:
            raise AgentError("notice_invalid", "通知编号无效。", 422) from exc
    else:
        prefix, _, number = event_id.partition("-")
        if prefix != "progress" or len(number) > 18 or not number.isdecimal():
            raise AgentError("notice_invalid", "通知编号无效。", 422)
        if not await notices.progress_query(state, notices.mark_read, int(number), None):
            raise AgentError("notice_missing", "该通知已不存在。", 404)
    return {"read": True}


SettingsService = Annotated[AutomationService, Depends(local_service)]
