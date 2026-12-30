"""Cross-session research, evidence provenance and incremental poll regressions."""

import json
import os
from pathlib import Path
from uuid import UUID, uuid4

import httpx
import pytest

from chemistry_agent.api import create_app
from chemistry_agent.compute.execution.plan_index import evidence, indexed_plan
from chemistry_agent.conversations.calculation_routes import workflow_snapshot
from chemistry_agent.conversations.workspace_chat import session_plans
from chemistry_agent.knowledge.research import local_evidence


@pytest.fixture
async def workspace(settings_factory):
    app = create_app(settings_factory(automation_enabled=True, platform_agent_enabled=False))
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as client,
    ):
        session = (await app.state.store.create_session("Cu(111)"))["id"]
        yield client, app.state, session


def plan_record() -> dict:
    return {
        "id": str(uuid4()),
        "title": "CO",
        "revision": 3,
        "status": "paused",
        "nodes": [
            {"id": "path", "title": "Path", "kind": "task", "depends_on": []},
            {"id": "old", "title": "First", "kind": "job", "parent_task": "path", "depends_on": []},
            {"id": "new", "title": "Retry", "kind": "job", "parent_task": "path", "depends_on": []},
            {"id": "relax", "title": "Geometry", "kind": "job", "depends_on": []},
        ],
        "runtime": {
            "path": {"status": "completed", "accepted_jobs": ["second"]},
            "old": {
                "status": "failed",
                "job": {
                    "id": "first",
                    "science": {
                        "kind": "neb",
                        "status": "unconverged",
                        "force": 0.07,
                        "target": 0.03,
                    },
                },
            },
            "new": {
                "status": "completed",
                "job": {
                    "id": "second",
                    "science": {"kind": "neb", "status": "passed", "force": 0, "target": 0.03},
                },
            },
            "relax": {
                "status": "completed",
                "generic_job_id": str(uuid4()),
                "job": {
                    "host": "nd2",
                    "scheduler_job_id": "83201",
                    "scheduler_state": "completed",
                    "results": {"run_status": {"nsw": 40, "ionic_converged": False}},
                    "settings": {"script": "PRIVATE-SCRIPT"},
                },
            },
        },
        "snapshots": {"raw": "PRIVATE-SNAPSHOT"},
    }


async def test_imported_plan_is_visible_but_never_executable(workspace, monkeypatch):
    client, state, session = workspace
    chat = state.calculation_chat
    plan = plan_record()
    plan["status"] = "running"
    step = plan["runtime"]["relax"]
    step["status"] = "running"
    key = step["generic_job_id"]
    chat.save(session, "history_slurm_jobs", key, {"id": key, "terminal": False})
    chat.save(session, "history_plans", plan["id"], plan)
    base = f"/api/automation/chat/{session}/workflows"
    snapshot = (await client.get(base)).raise_for_status().json()
    record, = snapshot["plans"]
    assert record["imported"] and record["read_only"]
    assert "snapshots" not in record and not session_plans(chat.root, {session: "Cu"})
    assert not chat.plans.records(session)
    page = (await client.get("/api/research")).raise_for_status().json()
    assert page["counts"]["active"] == page["counts"]["review"] == 0
    assert len(page["items"]) == 4 and all(item["imported"] for item in page["items"])

    async def no_remote(*args, **kwargs):
        pytest.fail("An imported snapshot cannot contact a scheduler")

    monkeypatch.setattr(chat.plans.slurm, "remote", no_remote)
    detail = f"{base}/{plan['id']}/steps/relax"
    info = (await client.get(detail + "/info")).raise_for_status().json()
    assert info["selected_job_id"] == key and not info["editing"]["files"]
    change = {"field": "purpose", "content": "changed", "expected_revision": 3}
    assert (await client.post(detail + "/edit", json=change)).status_code == 404
    assert chat.load(session, "history_plans", plan["id"]) == plan


async def test_current_steps_pagination_prior_attempt_and_evidence(workspace):
    client, state, session = workspace
    plan = plan_record()
    chat = state.calculation_chat
    chat.plans.save(session, plan)
    page = (await client.get("/api/research", params={"limit": 2})).raise_for_status().json()
    assert page["category"] == "steps" and page["more"]
    assert page["counts"] == {"all": 4, "completed": 3, "review": 1, "active": 0}
    assert page["items"][1]["historical"] and not page["items"][1]["accepted"]
    page = (await client.get("/api/research?offset=2&limit=2")).json()
    adopted, relax = page["items"]
    assert not page["more"] and adopted["accepted"]
    assert adopted["evidence"]["neb_force"] == 0
    assert relax["scheduler"] == relax["status"] == "completed"
    assert relax["evidence"] == {"ionic": False}
    assert "PRIVATE-" not in json.dumps(page)
    hits = indexed_plan.cache_info().hits
    assert "PRIVATE-" not in repr(session_plans(chat.root, {session: "Cu"}))
    assert indexed_plan.cache_info().hits == hits + 1
    result = await client.get("/api/research", params={"q": "#83201 ND2 cu", "state": "review"})
    assert result.json()["items"] == [relax]
    assert not (await client.get("/api/research", params={"session": str(uuid4())})).json()["items"]
    # Same-sized replacement with the old mtime must invalidate the compact projection.
    path = chat.root / session / "plans" / f"{plan['id']}.json"
    before = path.stat()
    plan["runtime"]["relax"]["job"]["host"] = "nd3"
    chat.save(session, "plans", plan["id"], plan)
    os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
    (path.parent / "broken.json").write_text("{")
    (path.parent / "alias.json").symlink_to(path)
    result = (await client.get("/api/research?q=nd3")).json()
    assert len(result["items"]) == 1 and result["unreadable"] == 1
    assert result["items"][0]["host"] == "nd3"
    assert len(session_plans(chat.root, {session: "Cu"})) == 1
    snapshot = workflow_snapshot(chat, session, [])
    assert len(snapshot["plans"]) == 1 and snapshot["unreadable"] == 1
    assert snapshot["version"] is None


async def test_sessions_and_output_versions_are_scoped(workspace):
    client, state, session = workspace
    db = state.store.db
    await db.execute("INSERT INTO users VALUES ('other','test','unused',1,0)")
    await db.execute("INSERT INTO projects VALUES ('p',NULL,'Catalysis')")
    await db.execute("INSERT INTO project_sessions VALUES (?, 'p')", (session,))
    await db.commit()
    other = (await state.store.create_session("Other", "other"))["id"]
    child = (await state.store.create_session("Child"))["id"]
    await db.execute(
        "INSERT INTO task_agent_sessions VALUES (?,?,?,?)", (child, session, str(uuid4()), "x")
    )
    await db.commit()
    service = state.workspace_files
    for sid in (session, child, other):
        folder = service.workspace(sid)
        folder.mkdir(exist_ok=True, parents=True)
        (folder / "OUTCAR.log").write_text("PRIVATE-CONTENTS")
        await service.publish(sid, ["OUTCAR.log"])
    (service.workspace(session) / "OUTCAR.log").write_text("PRIVATE-CONTENTS v2")
    await service.publish(session, ["OUTCAR.log"])
    records = (await client.get("/api/research?category=sessions")).json()["items"]
    assert [item["session"] for item in records] == [session]
    files = (await client.get("/api/research?category=files&q=outcar")).json()["items"]
    assert len(files) == 2 and files[0]["file_id"] != files[1]["file_id"]
    assert all(item["session"] == session for item in files)
    assert "PRIVATE-" not in json.dumps(files)
    await db.execute(
        "INSERT INTO workspace_output_exclusions VALUES (?, 'test')", (files[0]["file_id"],)
    )
    await db.commit()
    response = await client.get("/api/research?category=files&q=catalysis%20out&project=p")
    assert response.json()["items"] == files[1:]
    assert not (await client.get("/api/research?category=files&project=missing")).json()["items"]
    remote = {"Origin": "https://foreign.invalid"}
    assert (await client.get("/api/research?category=steps", headers=remote)).status_code == 403
    assert (await client.get("/api/research?limit=101")).status_code == 422


async def test_on_demand_summary_requires_exact_attempt(workspace):
    client, state, session = workspace
    plan = plan_record()
    job = plan["runtime"]["relax"]["generic_job_id"]
    chat = state.calculation_chat
    chat.plans.save(session, plan)
    params = {"session": session, "plan": plan["id"], "node": "relax", "job": job}
    url = "/api/research/evidence"
    assert (await client.get(url, params=params)).json() == {"evidence": {}}
    folder = chat.root / session / "plan_runs" / plan["id"] / "relax" / "attempts" / job
    folder.mkdir(parents=True)
    (folder / "OSZICAR").write_text(" 5 F= -3 E0= -3.8\n 1 F= -2 E0= -2.35\n 2 F= 0 E0= 0")
    (folder / "POSCAR").write_text(
        "Cu\n1\n1 0 0\n0 1 0\n0 0 1\nCu\n2\nSelective dynamics\nDirect\n0 0 0 F F F\n0 0 1 T T T\n"
    )
    (folder / "OUTCAR").write_text(
        "Iteration 1(1)\nTOTAL-FORCE (eV/Angst)\n----\n0 0 0 9 9 9\n0 0 1 0.03 0 0\n----\n"
    )
    result = (await client.get(url, params=params)).raise_for_status().json()
    assert result["evidence"] == {"ionic_step": 1, "energy_ev": -2.35, "free_force": 0.03}
    assert (await client.get(url, params=params | {"job": str(uuid4())})).status_code == 404
    assert (await client.get(url, params=params | {"node": ".."})).status_code == 422
    assert (
        await client.get(url, params=params, headers={"Origin": "https://foreign.invalid"})
    ).status_code == 403
    saved = folder.rename(folder.with_name("outside"))
    folder.symlink_to(saved, target_is_directory=True)
    assert (await client.get(url, params=params)).json() == {"evidence": {}}


def test_static_missing_values_and_md_units(tmp_path: Path):
    assert (
        evidence(
            {
                "results": {
                    "run_status": {"nsw": 0, "ionic_converged": False, "electronic_converged": 1}
                },
                "summary": {"max_free_force_ev_per_angstrom": float("nan")},
            }
        )
        == {}
    )
    (tmp_path / "INCAR").write_text("IBRION=0\nPOTIM=1.5\n")
    (tmp_path / "OSZICAR").write_text("  4 T= 300 E= -1.2 F= -2 E0= -1.9 EK= 0.7\n")
    assert local_evidence(tmp_path) == {
        "md_step": 4,
        "temperature_k": 300,
        "time_ps": 0.006,
        "energy_ev": -1.9,
    }


async def test_poll_versions_skip_unchanged_decoding_and_follow_replacements(
    workspace, monkeypatch
):
    client, state, session = workspace
    chat = state.calculation_chat
    plan = plan_record()
    chat.plans.save(session, plan)
    base = f"/api/automation/chat/{session}"
    data = (await client.get(base + "/artifacts")).raise_for_status().json()
    assert "snapshots" not in data["plans"][0]
    version = data["version"]
    with monkeypatch.context() as patch:
        patch.setattr(chat.plans, "public", lambda _: pytest.fail("unchanged plan was decoded"))
        res = await client.get(base + "/workflows", params={"since": version})
        assert res.json() == {"version": version, "unchanged": True}
    plan["revision"] += 1
    chat.plans.save(session, plan)
    changed = (await client.get(base + "/workflows", params={"since": version})).json()
    assert changed["version"] != version and changed["plans"][0]["revision"] == 4
    first = workflow_snapshot(chat, session, [])
    assert (
        workflow_snapshot(chat, session, [{"version": 2}], first["version"])["version"]
        != first["version"]
    )
    # A deep link to an older plan stays open beyond the default window.
    files = chat.records.record_files(session, "plans")
    other = plan | {"id": str(uuid4())}
    chat.plans.save(session, other)
    newer = next(
        item for item in chat.records.record_files(session, "plans") if item[0].stem == other["id"]
    )
    monkeypatch.setattr(chat.records, "record_files", lambda *_: [newer] * 100 + files)
    focused = workflow_snapshot(chat, session, [], focus=UUID(plan["id"]))
    assert len(focused["plans"]) == 101 and focused["plans"][-1]["id"] == plan["id"]
