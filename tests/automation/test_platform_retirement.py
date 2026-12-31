"""Retiring the old engine must not discard data or revive execution paths."""

import asyncio
import json
from pathlib import Path
from uuid import uuid4

import httpx
import pytest

from chemistry_agent.agents.tools import ToolContext
from chemistry_agent.api import create_app
from chemistry_agent.compute.plans.authority import repair_target
from chemistry_agent.compute.plans.models import NodeRepair, PlanFigure
from chemistry_agent.compute.plans.repair import eligible
from chemistry_agent.compute.plans.step_edit import StepEdit, edit_policy, edit_step
from chemistry_agent.compute.plans.task_files import relative_path
from chemistry_agent.compute.service import AutomationService
from chemistry_agent.conversations.calculations import CalculationChat
from chemistry_agent.core.config import Settings
from chemistry_agent.core.errors import AgentError


def test_platform_path_preserves_legacy_environment_and_new_precedence(tmp_path, monkeypatch):
    old = tmp_path / "old-records"
    new = tmp_path / "platform"
    monkeypatch.setenv("CHEMISTRY_AIIDA_PATH", str(old))
    monkeypatch.delenv("CHEMISTRY_PLATFORM_PATH", raising=False)
    assert Settings(_env_file=None).platform_path == old
    monkeypatch.setenv("CHEMISTRY_PLATFORM_PATH", str(new))
    assert Settings(_env_file=None).platform_path == new
    assert not old.exists() and not new.exists()


async def test_removed_worker_is_unreachable_and_structure_validation_still_works(
    settings_factory, monkeypatch
):
    async def forbidden(*args, **kwargs):
        pytest.fail("retired worker was started")

    monkeypatch.setattr("asyncio.create_subprocess_exec", forbidden)
    service = AutomationService(settings_factory())
    for action in ["submit", "preview", "settings_initialize", "stop_plan_jobs"]:
        with pytest.raises(AgentError) as error:
            await service.call(action, {})
        assert error.value.status_code == 410
    result = await service.call(
        "validate_structure",
        {"content": "Cu\n1\n3 0 0\n0 3 0\n0 0 3\nCu\n1\nDirect\n0 0 0\n", "format": "vasp"},
    )
    assert "extxyz" in result


async def test_historical_plan_stays_readable_and_unchanged(settings_factory):
    chat = CalculationChat(AutomationService(settings_factory()))
    session, identifier = str(uuid4()), str(uuid4())
    plan = {
        "id": identifier,
        "status": "draft",
        "revision": 1,
        "nodes": [{"id": "old", "kind": "vasp", "title": "Historical result", "depends_on": []}],
        "runtime": {"old": {"status": "completed", "outputs": {"energy": -12.3}}},
    }
    chat.save(session, "plans", identifier, plan)
    path = chat.directory(session, "plans") / f"{identifier}.json"
    before = path.read_bytes()
    assert chat.plans.records(session)[0]["read_only"]
    for action in ["pause", "resume", "rediagnose"]:
        with pytest.raises(AgentError):
            await chat.plans.control(session, identifier, action)
    with pytest.raises(AgentError):
        await chat.plans.confirm(session, identifier, 1)
    await chat.plans.tick_plan(session, identifier)
    assert path.read_bytes() == before
    assert json.loads(before)["runtime"]["old"]["outputs"]["energy"] == -12.3


def historical_record(identifier: str) -> dict:
    return {
        "id": identifier,
        "status": "draft",
        "revision": 3,
        "history": [],
        "nodes": [
            {"id": "old", "kind": "vasp", "title": "Cu", "depends_on": []},
            {"id": "graph", "kind": "analysis", "title": "Trend", "depends_on": ["old"]},
        ],
        "snapshots": {"old": {"protocol": {"incar": {"NSW": 3}}}},
        "runtime": {
            "old": {"status": "completed", "outputs": {"energy": -12.3}},
            "graph": {"status": "pending"},
        },
    }


async def test_history_cannot_be_reopened_from_plot_or_step_editor(settings_factory) -> None:
    chat = CalculationChat(AutomationService(settings_factory()))
    context = ToolContext(str(uuid4()), str(uuid4()))
    session, identifier = context.session_id, str(uuid4())
    plan = historical_record(identifier)
    chat.save(session, "plans", identifier, plan)
    path = chat.directory(session, "plans") / f"{identifier}.json"
    before = path.read_bytes()
    figure = PlanFigure(plan_id=identifier, source_node="old", title="Plot", code="pass")
    with pytest.raises(AgentError) as exc:
        await chat.plans.add_figure(figure, context)
    assert exc.value.status_code == 410
    assert edit_policy(plan, plan["nodes"][1])["purpose"] is False
    change = StepEdit(expected_revision=3, field="purpose", content="Revised")
    with pytest.raises(AgentError):
        await edit_step(chat.plans, session, identifier, "graph", change)
    assert path.read_bytes() == before
    assert not list(chat.directory(session, "plan_versions").glob("*.json"))


async def test_history_cannot_be_reopened_from_repair_or_polling(settings_factory) -> None:
    chat = CalculationChat(AutomationService(settings_factory()))
    context = ToolContext(str(uuid4()), str(uuid4()))
    session, identifier = context.session_id, str(uuid4())
    plan = historical_record(identifier)
    plan.update(status="failed", auto_queue="test")
    plan["runtime"]["old"]["status"] = "failed"
    chat.save(session, "plans", identifier, plan)
    path = chat.directory(session, "plans") / f"{identifier}.json"
    before = path.read_bytes()
    assert not eligible(plan)
    token = repair_target.set((session, identifier))
    try:
        with pytest.raises(AgentError) as exc:
            await chat.plans.repair_node(
                NodeRepair(plan_id=identifier, node_id="old", reason="retry"), context
            )
        assert exc.value.status_code == 410
    finally:
        repair_target.reset(token)
    await chat.plans.tick_plan(session, identifier)
    assert path.read_bytes() == before


def test_typed_legacy_receipt_is_read_only_but_a_current_slurm_job_is_not(settings_factory) -> None:
    chat = CalculationChat(AutomationService(settings_factory()))
    plan = historical_record(str(uuid4()))
    plan["nodes"][0]["kind"] = "job"
    state = plan["runtime"]["old"]
    state["job"] = {"id": str(uuid4())}
    assert chat.plans.public(plan)["read_only"]
    state["generic_job_id"] = state["job"]["id"]
    assert not chat.plans.public(plan)["read_only"]
    state["attempts"] = [{"state": {"job_id": "retired-id"}}]
    assert chat.plans.public(plan)["read_only"]


async def test_old_configuration_and_submission_endpoints_are_removed(settings_factory):
    app = create_app(settings_factory(automation_enabled=True))
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
    ) as client:
        for url in ["settings/initialize", "submissions", "previews", "codes"]:
            assert (await client.post(f"/api/automation/{url}", json={})).status_code == 404
    schemas = CalculationChat(app.state.automation).tools()
    assert not {t.name for t in schemas} & {
        "calculation_initialize",
        "calculation_preview",
        "calculation_jobs",
    }


@pytest.mark.parametrize(
    "name", ["/etc/passwd", "../input", "nested/../../input", "archive/job", "x\x00y"]
)
def test_relative_path_keeps_file_safety_without_old_backend(name):
    with pytest.raises(AgentError):
        relative_path(name)
    assert relative_path("results/energy.dat") == "results/energy.dat"


def test_package_no_longer_registers_workflow_engine_plugins():
    import tomllib

    project = tomllib.loads(Path("pyproject.toml").read_text())["project"]
    assert not any(k.startswith("aiida.") for k in project.get("entry-points", {}))
    assert "aiida" not in project["optional-dependencies"]


def test_plan_schema_advertises_only_current_execution_kinds():
    from chemistry_agent.compute.plans.models import PlanNode

    kinds = PlanNode.model_json_schema()["properties"]["kind"]["enum"]
    assert set(kinds) == {"task", "job", "model", "analysis"}
    assert "calculation" not in PlanNode.model_json_schema()["properties"]
    properties = NodeRepair.model_json_schema()["properties"]
    assert {"rerun_upstream", "restart_from_last_structure"}.isdisjoint(properties)
    saved = NodeRepair(
        plan_id=uuid4(),
        node_id="old",
        reason="historical",
        restart_from_last_structure=True,
        rerun_upstream=[{"node_id": "relax"}],
    )
    assert saved.restart_from_last_structure and saved.rerun_upstream[0].node_id == "relax"
    historical = PlanNode(
        id="old",
        title="Cu",
        kind="vasp",
        inputs={"structure": {"structure_id": uuid4()}},
        calculation={"protocol_id": "old", "incar": {"NSW": 3}},
    )
    assert historical.stored_record()["calculation"]["incar"] == {"NSW": 3}


async def test_idle_history_reader_exits_without_claiming_a_write_lock(
    settings_factory, monkeypatch
) -> None:
    chat = CalculationChat(AutomationService(settings_factory()))

    def unexpected_claim() -> None:
        pytest.fail("empty legacy queue should not request a write lock")

    monkeypatch.setattr(chat.progress, "claim_summary", unexpected_claim)
    await asyncio.wait_for(chat.plans.watch_summaries(), timeout=2)
