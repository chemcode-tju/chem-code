import asyncio
import json
import os
import sysconfig
from pathlib import Path, PurePosixPath

import pytest

from chemistry_agent.agents.adapters.executables import resolve_codex_executable
from chemistry_agent.agents.adapters.mcp_bridge import PlatformMCPBridge
from chemistry_agent.compute.hosts.registry import validate_directory
from chemistry_agent.core.errors import AgentError
from chemistry_agent.desktop import workspace_settings
from chemistry_agent.projects.locations import clean_directory
from chemistry_agent.storage.file_browser import LocalFilesystem

pytestmark = pytest.mark.skipif(os.name != "nt", reason="uses the native Windows filesystem")


def test_desktop_data_stays_inside_local_app_data(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    appdata = tmp_path.resolve() / "Local AppData"
    monkeypatch.setenv("LOCALAPPDATA", str(appdata))
    settings = workspace_settings(appdata / "Chem Code" / "Workspace", 17895)
    assert settings.database_path.is_relative_to(appdata)
    assert not settings.auth_enabled
    assert settings.monitor_folder == settings.database_path.parent / "monitor-assistant"
    outside = tmp_path / "other"
    with pytest.raises(ValueError, match="Local AppData"):
        workspace_settings(outside, 17895)
    assert not outside.exists()


def test_windows_and_ssh_project_paths_remain_distinct() -> None:
    assert clean_directory(r"C:\研究 数据\Run 1") == "C:/研究 数据/Run 1"
    assert clean_directory("/scratch/Run 1") == "/scratch/Run 1"
    assert clean_directory("~/research") == "~/research"
    for value in ("C:/", "/", r"C:\data\..\other", r"\\server\share\folder"):
        with pytest.raises(ValueError):
            clean_directory(value)


def test_codex_npm_layout_matches_native_platform(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("APPDATA", str(tmp_path))
    arm = sysconfig.get_platform() == "win-arm64"
    package = "arm64" if arm else "x64"
    machine = "aarch64" if arm else "x86_64"
    binary = (
        tmp_path / "npm/node_modules/@openai/codex/node_modules"
        / f"@openai/codex-win32-{package}/vendor/{machine}-pc-windows-msvc/bin/codex.exe"
    )
    binary.parent.mkdir(parents=True)
    binary.touch()
    assert resolve_codex_executable("codex", path_env="", home=tmp_path) == str(binary)


async def test_windows_browser_handles_native_paths_and_binary_files(tmp_path: Path) -> None:
    backend = LocalFilesystem()
    root = await backend.root(validate_directory(str(tmp_path)))
    await backend.mkdir(root, "结构")
    nested = root / "结构"
    payload = b"frame\x1a\r\nnext\x00"
    (nested / "sample.xyz").write_bytes(payload)
    directories = await backend.entries(root, PurePosixPath(), directories_only=True)
    assert directories == [{"name": "结构", "kind": "directory", "size": None}]
    size, data = await backend.read(root, PurePosixPath("结构/sample.xyz"), 128, full=True)
    assert (size, data) == (len(payload), payload)
    with pytest.raises(AgentError, match="无法访问此路径"):
        await backend.read(root, PurePosixPath("结构/sample.xyz:stream"), 128, full=True)


async def test_windows_bridge_requires_its_turn_token() -> None:
    async def execute(_: str, __: dict) -> dict:
        pytest.fail("Ping must never call tools.")

    async with PlatformMCPBridge([], execute) as bridge:
        for token, allowed in (("invalid", False), (bridge.token, True)):
            reader, writer = await asyncio.open_connection("127.0.0.1", bridge.port)
            try:
                message = {"jsonrpc": "2.0", "id": 1, "method": "ping"}
                writer.write((json.dumps({"token": token, "message": message}) + "\n").encode())
                await writer.drain()
                data = await reader.readline()
                assert bool(data) is allowed
            finally:
                writer.close()
                await writer.wait_closed()
