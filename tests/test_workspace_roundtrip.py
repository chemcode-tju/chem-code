"""A synthetic workspace that can be opened independently by either release."""

from __future__ import annotations

import hashlib
import json
import sqlite3
from contextlib import closing
from pathlib import Path
from urllib.parse import quote

import httpx
import pytest
from fastapi.testclient import TestClient

from chemistry_agent.api import create_app
from chemistry_agent.desktop import workspace_settings

# Configuration
note_body = "Cu(111) · ΔE = −0.031 eV\n保留未收敛帧。"
continuation = "/api/job-monitor/continuation"
sample = b"frame,energy_eV\n1,-0.031\n"


def model(request: httpx.Request) -> httpx.Response:
    """Mock a text-only model. Reject every unplanned external action."""
    assert request.url.host == "demo.invalid"
    assert request.headers["authorization"] == "Bearer offline-credential"
    return httpx.Response(
        200,
        json={
            "choices": [
                {
                    "message": {"role": "assistant", "content": "离线样例已接收。"},
                    "finish_reason": "stop",
                }
            ]
        },
    )


def seed(client: TestClient, directory: Path) -> dict:
    """Mimic activation of the older two-conversation folder shown in the original issue."""
    saved = (
        client.put(
            "/api/model/settings",
            json={
                "provider": "openai-compatible",
                "model": "fixture-1",
                "base_url": "https://demo.invalid/v1",
                "api_key": "offline-credential",
            },
        )
        .raise_for_status()
        .json()
    )
    assert saved["has_api_key"]
    folder = client.post("/api/projects", json={"name": "势函数训练"}).raise_for_status().json()
    pid = folder["id"]
    attachment = (
        client.post("/api/files", headers={"X-File-Name": quote("原始数据.csv")}, content=sample)
        .raise_for_status()
        .json()
    )
    members = []
    for name in ("训练数据", "验证集"):
        sid = client.post("/sessions", json={"title": name}).raise_for_status().json()["id"]
        members.append(sid)
        client.put(f"/api/projects/sessions/{sid}", json={"project_id": pid}).raise_for_status()
        turn = client.post(
            "/chat",
            json={"session_id": sid, "message": "核对 " + name, "file_ids": [attachment["id"]]},
        )
        assert turn.status_code == 200, turn.text[:250]
    info = {
        "revision": 0,
        "name": folder["name"],
        "directory": str(directory),
        "memory": "保留所有力标注",
        "goal": "比较能量误差",
    }
    project = client.put(f"/api/projects/{pid}/overview", json=info).raise_for_status().json()
    url = f"/api/projects/{pid}/space"
    note = (
        client.post(
            url + "/notes",
            json={
                "title": "第一次汇报",
                "kind": "report",
                "body": note_body,
                "session_id": project["lead_id"],
            },
        )
        .raise_for_status()
        .json()
    )
    client.put(url + "/pin", json={"item_id": note["id"], "pinned": True}).raise_for_status()
    upload = (
        client.post(url + "/files", headers={"X-File-Name": quote("计算结果.csv")}, content=sample)
        .raise_for_status()
        .json()
    )
    policy = {
        "enabled": True,
        "on_failure": True,
        "paused_until": 0,
        "revision": 0,
        "instruction": "样例批次完成后再继续",
        "collection": {"enabled": True, "mode": "lead"},
    }
    client.put(f"{continuation}/projects/{pid}", json=policy).raise_for_status()
    return {
        "project": pid,
        "lead": project["lead_id"],
        "members": members,
        "attachment": attachment["id"],
        "note": note["id"],
        "upload": upload["file_id"],
    }


def verify_workspace(client: TestClient, ids: dict, directory: Path) -> None:
    pid = ids["project"]
    project = client.get(f"/api/projects/{pid}/overview").raise_for_status().json()
    assert project["lead_id"] == ids["lead"]
    assert project["memory"] == "保留所有力标注" and project["goal"] == "比较能量误差"
    assert {s["id"] for s in project["sessions"]} == {ids["lead"], *ids["members"]}
    assert Path(project["directory"]) == directory
    for sid in ids["members"]:
        detail = client.get(f"/sessions/{sid}").raise_for_status().json()
        assert [message["role"] for message in detail["messages"]] == ["user", "assistant"]
        assert detail["messages"][1]["content"] == "离线样例已接收。"
    assert client.get("/api/files/" + ids["attachment"]).content == sample
    space = client.get(f"/api/projects/{pid}/space").raise_for_status().json()
    assert space["pins"] == [ids["note"]]
    assert any(i["id"] == ids["note"] and i["body"] == note_body for i in space["items"])
    match = next(i for i in space["items"] if i.get("file_id") == ids["upload"])
    assert client.get(match["url"]).content == sample
    setting = client.get("/api/model/settings").raise_for_status().json()
    assert setting["model"] == "fixture-1" and setting["has_api_key"]
    assert "offline-credential" not in json.dumps(setting)
    config = client.get(continuation).raise_for_status().json()
    rule = next(p for p in config["projects"] if p["id"] == pid)
    assert rule["enabled"] and rule["collection"]["enabled"]
    assert rule["instruction"] == "样例批次完成后再继续"
    assert not config["jobs"] and not config["batches"]


def snapshot(database: Path) -> dict:
    """Compare full row values, not just the number of sessions."""
    tables = (
        "projects",
        "project_sessions",
        "project_leads",
        "sessions",
        "messages",
        "attachments",
        "project_space_notes",
        "project_space_files",
        "continuation_policies",
    )
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
        assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
        rows = {}
        for table in tables:
            records = db.execute(f'SELECT * FROM "{table}"').fetchall()
            rows[table] = [
                len(records),
                hashlib.sha256(repr(sorted(records, key=repr)).encode()).hexdigest(),
            ]
    return rows


def exercise(root: Path) -> dict:
    state = root / "ids.json"
    directory = root / "Desktop" / "test"
    directory.mkdir(exist_ok=True, parents=True)
    settings = workspace_settings(root / "Chem Code", 17895)
    registry = settings.platform_path / "environments/registry.json"
    if not state.exists():
        registry.parent.mkdir(parents=True, exist_ok=True)
        registry.write_text(
            json.dumps(
                {
                    "environments": [
                        {"id": host, "name": host, "transport": "ssh", "ssh_alias": host}
                        for host in ("fixture-nd2", "fixture-nd3")
                    ]
                }
            )
        )
        registry.chmod(0o600)
    app = create_app(settings, transport=httpx.MockTransport(model))
    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 5001)) as client:
        if not state.exists():
            state.write_text(json.dumps(seed(client, directory)))
        verify_workspace(client, json.loads(state.read_text()), directory)
    records = snapshot(settings.database_path)
    credentials = list(settings.database_path.parent.glob("model-credentials/*/settings.json"))
    assert len(credentials) == 1
    for file in (registry, *credentials):
        records[file.name] = [1, hashlib.sha256(file.read_bytes()).hexdigest()]
    return records


def test_existing_folder_into_lead_preserves_members_and_private_data(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for variable in ("HOME", "LOCALAPPDATA", "APPDATA", "USERPROFILE"):
        monkeypatch.setenv(variable, str(tmp_path))
    first = exercise(tmp_path)
    assert first["sessions"][0] == first["project_sessions"][0] == 3
    assert first["messages"][0] == 4
    assert first["attachments"][0] == 2
    assert first == exercise(tmp_path)
