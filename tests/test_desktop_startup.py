"""Desktop startup should not require a model, a scientific reader, or a live scheduler."""

import asyncio
import os
import shutil
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path
from textwrap import dedent

import pytest

from chemistry_agent.api import create_app
from chemistry_agent.core.config import Settings

ROOT = Path(__file__).resolve().parents[1]


def test_fresh_service_does_not_load_compute_or_agent_stack(tmp_path: Path) -> None:
    """Use a clean interpreter because pytest collection itself imports scientific libraries."""
    probe = dedent("""
        import sys
        from pathlib import Path
        from fastapi.testclient import TestClient
        from chemistry_agent.desktop import create_app, workspace_settings

        settings = workspace_settings(Path.cwd() / "workspace", 17895)
        app = create_app(settings)
        with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 1001)) as client:
            assert client.get("/").status_code == 200
            assert client.get("/sessions").json() == []
            assert client.get("/api/projects").json() == []
            assert client.get("/structures").status_code == 200
            unexpected = set(sys.modules) & {"ase", "langgraph", "matplotlib", "scipy"}
            assert not unexpected, unexpected
    """)
    env = dict(
        os.environ,
        HOME=str(tmp_path),
        USERPROFILE=str(tmp_path),
        LOCALAPPDATA=str(tmp_path),
        PYTHONPATH=str(ROOT / "src"),
        CFFIXED_USER_HOME=str(tmp_path),
        PYTHONDONTWRITEBYTECODE="1",
    )
    subprocess.run([sys.executable, "-c", probe], cwd=tmp_path, env=env, check=True, timeout=60)


@pytest.mark.asyncio
async def test_concurrent_first_turns_share_one_agent_workflow(
    settings_factory: Callable[..., Settings],
) -> None:
    app = create_app(settings_factory(research_memory_enabled=False))
    async with app.router.lifespan_context(app):
        agent = app.state.agent
        assert agent.graph is None
        graphs = await asyncio.gather(*(agent._workflow() for _ in range(6)))
        assert graphs[0] is not None
        assert all(graph is graphs[0] for graph in graphs)


@pytest.mark.skipif(
    sys.platform != "darwin" or not shutil.which("xcrun"),
    reason="requires macOS AppKit and the developer tools",
)
def test_native_timeout_can_finish_worker_shutdown(tmp_path: Path) -> None:
    """A nested NSTerminateLater loop must not block the worker-exit callback."""
    program = tmp_path / "desktop-test"
    subprocess.run(
        [
            "xcrun",
            "clang",
            "-fobjc-arc",
            "-fmodules",
            f"-fmodules-cache-path={tmp_path / 'modules'}",
            "-mmacosx-version-min=14.0",
            "-framework",
            "AppKit",
            "-framework",
            "WebKit",
            ROOT / "tests/macos/desktop.m",
            *(file for file in sorted((ROOT / "apps/macos").glob("*.m")) if file.name != "main.m"),
            "-o",
            program,
        ],
        check=True,
    )
    result = subprocess.run(
        [program],
        cwd=tmp_path,
        env=dict(os.environ, HOME=str(tmp_path), CFFIXED_USER_HOME=str(tmp_path)),
        check=True,
        stdout=subprocess.PIPE,
        timeout=25,
    )
    assert b"startup-timeout:ok" in result.stdout
