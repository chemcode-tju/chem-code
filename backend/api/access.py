"""Apply identical identity and safe error handling to every HTTP entry point."""

from fastapi import FastAPI, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, SecretStr

from chemistry_agent.core.auth import COOKIE_NAME, AuthenticationMiddleware
from chemistry_agent.core.config import Settings
from chemistry_agent.core.errors import AgentError


class LoginRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    username: str = Field(min_length=1, max_length=64)
    password: SecretStr


def configure_access(app: FastAPI, settings: Settings) -> None:
    app.add_middleware(AuthenticationMiddleware, settings=settings)

    @app.exception_handler(RequestValidationError)
    async def validation_error_handler(request: Request, exc: RequestValidationError):
        # Pydantic's default error includes rejected input, potentially a plaintext key.
        return JSONResponse(
            status_code=422,
            content={
                "detail": [
                    {
                        "loc": error["loc"],
                        "type": error["type"],
                        "msg": "输入格式有误，请检查字段。",
                    }
                    for error in exc.errors()
                ]
            },
        )

    @app.get("/auth/status", tags=["accounts"])
    async def auth_status(request: Request):
        return {"enabled": settings.auth_enabled, "user": request.state.user}

    @app.post("/auth/login", tags=["accounts"])
    async def login(body: LoginRequest, request: Request, response: Response):
        if not settings.auth_enabled:
            raise AgentError("authentication_disabled", "当前为本地单用户模式。", 400)
        user, token = await request.app.state.auth.login(
            body.username,
            body.password.get_secret_value(),
            request.client.host if request.client else "unknown",
        )
        response.set_cookie(
            COOKIE_NAME,
            token,
            httponly=True,
            secure=settings.cookie_secure,
            samesite="lax",
            max_age=settings.session_ttl_seconds,
            path="/",
        )
        return {"user": user}

    @app.post("/auth/logout", tags=["accounts"], status_code=204)
    async def logout(request: Request):
        await request.app.state.auth.logout(request.cookies.get(COOKIE_NAME))
        response = Response(status_code=204)
        response.delete_cookie(
            COOKIE_NAME, httponly=True, secure=settings.cookie_secure, samesite="lax", path="/"
        )
        return response

    @app.exception_handler(AgentError)
    async def agent_error_handler(request: Request, exc: AgentError):
        detail = {"code": exc.code, "message": exc.message}
        for name in ("run_id", "session_id"):
            if value := getattr(request.state, name, None):
                detail[name] = value
        return JSONResponse(status_code=exc.status_code, content={"error": detail})
