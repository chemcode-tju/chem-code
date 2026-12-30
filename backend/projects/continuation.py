"""Relay verified Slurm outcomes through the existing project inbox and chat queue.

Only the desktop calls this after checking the scheduler and project ownership.
The menu helper cannot create a conversation, run a model or supply an instruction.
"""

from __future__ import annotations

import json
import time
from typing import TYPE_CHECKING, Any
from uuid import NAMESPACE_URL, uuid5

from chemistry_agent.agents.model_runtime import ModelScope, current_model_scope
from chemistry_agent.compute.slurm.slurm_remote import TERMINAL_STATES
from chemistry_agent.core.errors import AgentError
from chemistry_agent.monitoring import continuation_index as ledger
from chemistry_agent.monitoring.continuation_snapshot import HOST, JOB
from chemistry_agent.monitoring.wait_models import WaitRegister
from chemistry_agent.projects.dispatch import queue_turn
from chemistry_agent.projects.reports import append_event

if TYPE_CHECKING:
    from chemistry_agent.storage.store import Store

PREFIX = "continuation:"
BATCH_SIZE = 24


def _status(status: str, detail: str, request_id: str | None = None) -> dict:
    return {"status": status, "detail": detail, "request_id": request_id}


def _receipt(request_id: str, phase: str | None) -> dict:
    status, detail = {
        "queued": ("queued", "已排入主对话"),
        "running": ("running", "主对话正在处理"),
        "completed": ("delivered", "主对话已处理"),
        "withdrawn": ("skipped", "已撤回本次接续"),
        "uncertain": ("failed", "操作结果不明，请在主对话核对"),
    }.get(phase, ("failed", "接续回合未完成，请在主对话查看原请求"))
    return _status(status, detail, request_id)


async def _current(store: Store, project: str, lead: str, keys: list[str]) -> dict[str, dict]:
    """User removal or a late cancellation must win over an older scan."""
    rows = await ledger.fetch(
        store,
        "SELECT i.*,q.status AS receipt FROM continuation_items i "
        "JOIN project_message_members m ON m.project_id=i.project_id AND m.id=i.session_id "
        "LEFT JOIN project_dispatches d ON d.request_id=i.request_id AND d.project_id=i.project_id "
        "LEFT JOIN chat_requests q ON q.id=d.request_id AND q.session_id=m.lead_id "
        "WHERE i.project_id=? AND m.lead_id=? AND m.owner_id IS NULL "
        "AND i.key IN (SELECT value FROM json_each(?))",
        (project, lead, json.dumps(keys)),
    )
    return {row["key"]: {**json.loads(row["data"]), **row} for row in rows}


async def _waiting(store: Store, session: str) -> dict | None:
    """Do not cut in front of a user correction or answer an approval on their behalf."""
    if await store._one(
        "SELECT 1 FROM agent_approvals WHERE session_id=? AND state='pending' LIMIT 1",
        (session,),
    ):
        return _status("blocked", "等待用户批准")
    if await store._one("SELECT 1 FROM pending_chat_questions WHERE session_id=?", (session,)):
        return _status("blocked", "等待用户回答")
    if await store._one(
        "SELECT 1 FROM sessions WHERE id=? AND (active_run_id IS NOT NULL OR EXISTS "
        "(SELECT 1 FROM chat_requests WHERE session_id=? AND status IN ('queued','running')))",
        (session, session),
    ):
        return _status("observed", "等待当前对话处理完已有消息")
    return None


async def _unmatched(store: Store, item: dict) -> dict:
    """A replacement wait can intentionally suppress the per-job wake."""
    async with store.db.execute(
        "SELECT spec,status FROM agent_waits WHERE session_id=? AND plan_id=?",
        (item["session_id"], item["plan_id"]),
    ) as rows:
        covered = False
        async for row in rows:
            spec = WaitRegister.model_validate_json(row["spec"])
            if spec.replace_default and item["node_id"] in spec.condition.nodes():
                if row["status"] == "waiting":
                    return _status("observed", "等待方案中其余条件满足")
                covered = True
    if covered:
        return _status("skipped", "本步骤由原等待条件处理")
    return _status("observed", "等待方案核对结果并登记事件")


async def _plan_event(store: Store, lead: str, item: dict) -> dict | None:
    """Return None only when a new lead turn is needed after an existing worker turn."""
    origin = item["session_id"]
    # A receipt is tied to the exact attempt. Slurm can reuse allocation numbers.
    # Bundled children share their parent's dispatch lease and final result.
    event = await store._one(
        "SELECT e.id, e.status, e.run_id, r.session_id AS target, r.status AS run_status "
        "FROM agent_events e LEFT JOIN runs r ON r.id=e.run_id "
        "WHERE e.session_id=? AND e.plan_id=? AND e.batch_parent IS NULL "
        "AND e.status!='superseded' AND EXISTS ("
        "SELECT 1 FROM json_each(e.payload,'$.events') entry "
        "WHERE json_extract(entry.value,'$.node_id')=? "
        "AND json_extract(entry.value,'$.attempt')=? "
        "AND json_extract(entry.value,'$.outcome') IN ('completed','failed') "
        "AND cast(json_extract(entry.value,'$.state.scheduler_job_id') AS TEXT)=?) "
        "ORDER BY e.status='completed' DESC, e.rowid LIMIT 1",
        (origin, item["plan_id"], item["node_id"], item["generic_job_id"], item["job_id"]),
    )
    if not event:
        return await _unmatched(store, item)
    if event["status"] == "cancelled":
        return _status("skipped", "原任务已停止接续")
    if event["status"] in {"uncertain", "blocked"}:
        return _status("blocked", "原任务接续遇阻，请在原对话核对")
    if event["status"] != "completed":
        if event["status"] == "running":
            if await store._one(
                "SELECT 1 FROM agent_approvals WHERE run_id=? AND state='pending' LIMIT 1",
                (event["run_id"],),
            ):
                return _status("blocked", "原任务等待用户批准")
            return _status("running", "原对话正在核对结果")
        if event["status"] == "retry_wait":
            return _status("observed", "原对话暂时不可用，等待平台重试")
        return _status("observed", "等待原对话处理完成事件")
    target = event["target"]
    if event["run_status"] != "completed" or not target:
        return _status("blocked", "原任务缺少已完成回执")
    if origin != target and not await store._one(
        "SELECT 1 FROM task_agent_sessions t JOIN sessions s ON s.id=t.session_id "
        "WHERE t.parent_id=? AND t.session_id=? AND t.plan_id=? AND s.owner_id IS NULL",
        (origin, target, item["plan_id"]),
    ):
        return _status("skipped", "作业处理线程已变更")
    if target == lead:
        return _status("delivered", "主对话已通过原方案接续")
    # A worker can explicitly wake its lead while handling the same event.
    explicit = await store._one(
        "SELECT q.id,q.status FROM project_messages m JOIN chat_requests q ON q.id=m.wake_request "
        "WHERE m.project_id=? AND m.from_session_id=? AND m.to_thread_id=? AND q.session_id=? "
        "AND m.turn_key IN (?,?) ORDER BY m.rowid DESC LIMIT 1",
        (item["project_id"], origin, lead, lead, event["id"], event["run_id"]),
    )
    if explicit:
        return _receipt(explicit["id"], explicit["status"])
    return await _waiting(store, target)


def _valid(item: dict, lead: str) -> bool:
    if (
        item["state"] not in TERMINAL_STATES
        or item["success"] not in (0, 1)
        or not HOST.fullmatch(item["host"])
        or not JOB.fullmatch(item["job_id"])
    ):
        return False
    if item["source"] == "follow":
        return item["session_id"] == lead and not item.get("plan_id")
    return item["source"] == "plan" and bool(
        item.get("plan_id") and item.get("node_id") and item.get("generic_job_id")
    )


def _notice(batch: list[dict], instruction: str) -> tuple[str, str]:
    """Only technical IDs and typed measurements, never remote names, output or shell text."""
    records, lines = [], []
    for item in batch:
        record = {k: item[k] for k in ("source", "host", "job_id", "state")}
        record["success"] = bool(item["success"])
        if item["source"] == "plan":
            record.update({k: item[k] for k in ("session_id", "plan_id", "node_id")})
        if item.get("collection"):
            record["collection"] = item["collection"]
        records.append(record)
        origin = "关注" if item["source"] == "follow" else "方案"
        warning = " · 结果需核对" if not item["success"] and item["state"] == "COMPLETED" else ""
        lines.append(f"- {origin} · {item['host']} #{item['job_id']} · {item['state']}{warning}")
        if item.get("collection"):
            result = item["collection"]
            lines.append(
                f"  - 资料空间已保存 {result['files']} 个结果文件和报告"
                if result["files"] else "  - 未取得可核对的结果文件，请查看整理记录"
            )
    note = "**监控接续** · Slurm 终态\n\n" + "\n".join(lines)
    materials = ""
    if any(item.get("collection") for item in batch):
        materials = (
            "point 为横轴、观测值、来源行号。library_prefix 标识 project_library 中的副本。"
            "若有 labeling，按 columns 解读参考标注数据，不能推断模型精度。\n"
        )
    if all(item["source"] == "follow" for item in batch):
        task = (
            "这是外部作业只读接续。请仅根据本次通知给出简短结论、证据局限和待复核项。"
            "不要执行命令、调用工具、修改文件或作业、分派工作或触发后续计算。"
            "调度成功不等于科学收敛。\n"
        )
    else:
        task = (
            "核对退出码、实际输出与科学判据，继续用户已授权的目标。"
            "子任务请查原线程回报，外部关注仅作只读核对。勿重复提交，需新权限时询问用户。\n"
        )
    prompt = task + materials + json.dumps(
        {"instruction": instruction, "events": records},
        ensure_ascii=False,
        separators=(",", ":"),
    )
    return note, prompt


async def measurements(store: Store, batch: list[dict], *, notify: bool = True) -> None:
    """A bounded numeric handoff is enough to continue without loading a full training log."""
    if not batch:
        return
    per_item = max(600, 7200 // len(batch))
    for item in batch:
        row = await store._one(
            "SELECT r.files,r.derived,r.status,r.evidence FROM result_collections r "
            "JOIN continuation_items i ON i.key=r.key JOIN result_policies p USING(project_id) "
            "WHERE r.key=? AND i.project_id=? AND json_extract(p.options,'$.enabled')=1 "
            "AND (r.status IN ('ready','failed','partial') OR r.files>0)",
            (item["key"], item["project_id"]),
        )
        if not row:
            continue
        result = {field: row[field] for field in ("files", "derived", "status")}
        if row["files"]:
            result["library_prefix"] = f"{item['host']}-{item['job_id']}-{item['key'][:8]}-"
            facts = json.loads(row["evidence"])
            while len(json.dumps(facts, ensure_ascii=False)) > per_item:
                labels = facts.get("labeling", {})
                values = (facts.get("series") or facts.get("signals")
                          or labels.get("rows") or labels.get("failures"))
                if not values:
                    break
                values.pop()
                facts["partial"] = True
            result["measurements"] = facts
        item["collection"] = result
        if notify:
            await store.db.execute(
                "UPDATE result_collections SET notified=1 WHERE key=?", (item["key"],)
            )


async def _queue(state: Any, project: str, lead: str, batch: list[dict], instruction: str) -> dict:
    """An attributed task notice and its generated receipt commit together."""
    keys = sorted(item["key"] for item in batch)
    request_id = str(uuid5(NAMESPACE_URL, f"{project}:{lead}:{PREFIX}{json.dumps(keys)}"))
    payload = f"{PREFIX}{request_id}"
    await measurements(state.store, batch)
    note, prompt = _notice(batch, instruction)
    token = current_model_scope.set(ModelScope(None))
    try:
        await queue_turn(state, project, None, True, lead, request_id, prompt, None, payload)
        await append_event(state.store, lead, payload, note)
        receipt = _status("queued", "已排入主对话", request_id)
        for item in batch:
            await ledger.transition(state.store, item, **receipt)
    finally:
        current_model_scope.reset(token)
    return receipt


async def reconcile(
    state: Any,
    project_id: str,
    lead_id: str,
    items: list[dict],
    *,
    instruction: str = "",
    on_failure: bool = True,
    policy_revision: int | None = None,
) -> dict[str, dict]:
    """Reconcile a scan of verified outcomes; the caller retains non-final items."""
    pending = list(dict.fromkeys(item["key"] for item in items))
    if not pending:
        return {}
    store, settings = state.store, state.settings
    scope = current_model_scope.get()
    if (
        settings.auth_enabled
        or not settings.automation_enabled
        or not settings.platform_agent_enabled
        or (scope and scope.user_id is not None)
    ):
        return {key: _status("blocked", "仅限启用 Agent 的本地工作台") for key in pending}
    results = {}
    batch = []
    try:
        async with store.transaction():
            policy = await store._one(
                "SELECT c.* FROM continuation_policies c JOIN project_message_members m "
                "ON m.project_id=c.project_id AND m.id=c.lead_id "
                "WHERE c.project_id=? AND c.lead_id=? AND m.lead_id=m.id AND m.owner_id IS NULL",
                (project_id, lead_id),
            )
            if not policy:
                return {key: _status("skipped", "主对话或自动接续设置已移除") for key in pending}
            if (
                not policy["enabled"]
                or (policy["paused_until"] or 0) > time.time()
                or (policy_revision is not None and policy["revision"] != policy_revision)
                or (instruction and instruction != policy["instruction"])
            ):
                return {key: _status("blocked", "自动接续已暂停或更改") for key in pending}
            indexed = await _current(store, project_id, lead_id, pending)
            for key in pending:
                item = indexed.get(key)
                if not item:
                    results[key] = _status("skipped", "作业已移除或项目归属已变更")
                    continue
                if item["status"] in ledger.FINAL:
                    results[key] = _status(item["status"], item["detail"], item["request_id"])
                    continue
                if item["status"] == "watching":
                    results[key] = _status("blocked", "等待 Slurm 核对作业结果")
                    continue
                if item["request_id"]:
                    results[key] = _receipt(item["request_id"], item["receipt"])
                    continue
                if not _valid(item, lead_id):
                    results[key] = _status("skipped", "作业身份或项目归属不匹配")
                    continue
                if item["source"] == "plan":
                    original = await _plan_event(store, lead_id, item)
                    if original:
                        results[key] = original
                        continue
                if not item["success"] and not (on_failure and policy["on_failure"]):
                    results[key] = _status("skipped", "已关闭异常时额外唤醒")
                elif len(batch) < BATCH_SIZE and (
                    not batch or batch[0]["source"] == item["source"]
                ):
                    batch.append(item)
                else:
                    results[key] = _status("observed", "等待下一批接续")
            if not batch:
                return results
            hold = await _waiting(store, lead_id)
            if not hold:
                # Use only the policy stored in this transaction. An older scan
                # must not bring back a deleted instruction.
                hold = await _queue(state, project_id, lead_id, batch, policy["instruction"])
    except AgentError as exc:
        hold = _status("blocked", exc.message)
        for key in pending:
            results.setdefault(key, hold)
        return results
    if hold["status"] == "queued":
        state.project_service.wake.set()
    results.update({item["key"]: hold for item in batch})
    return results
