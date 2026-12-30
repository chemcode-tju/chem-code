"""Fetch bounded, authenticated result bytes. No publication, state changes or model calls."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import re
import stat
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path, PurePosixPath
from typing import Any
from uuid import UUID

from chemistry_agent.compute.slurm.result_remote import (
    FRAME_COUNT,
    LOG_TAIL,
    RESULT_ARRAY,
    RESULT_BYTES,
    RESULT_COUNT,
    RESULT_FILE,
    RESULT_ID,
    RESULT_TIME,
    _result_folder,
    follow_logs,
    frame_matches,
    frame_targets,
    result_allowed,
    result_log,
    validate_patterns,
)
from chemistry_agent.compute.slurm.slurm_remote import TERMINAL_STATES
from chemistry_agent.core.errors import AgentError
from chemistry_agent.monitoring.continuation_snapshot import HOST, aliases


@dataclass(frozen=True)
class FetchedFile:
    path: str
    data: bytes
    size: int
    truncated: bool = False
    label_frame: bool = False
    structure_sha256: str = ""


@dataclass(frozen=True)
class FetchResult:
    files: tuple[FetchedFile, ...] = ()
    reason: str = ""
    notes: tuple[str, ...] = ()
    retryable: bool = False

    @property
    def partial(self) -> bool:
        return any(note != _NOTES["shared"] for note in self.notes)


_REASONS = {
    "alias": "原 SSH 服务器别名已变化或停用，请核对服务器设置。",
    "identity": "作业身份、账号或终态与登记记录不符，未取回文件。",
    "attempt": "原方案步骤或作业尝试已变更，无法确认对应结果。",
    "accounting": "Slurm 记账尚不完整，等待核实作业起止时间和终态。",
    "active": "作业仍在队列或队列不可用，稍后重新核对。",
    "directory": "无法安全确认本作业的工作目录，请核对目录范围和权限。",
    "filesystem": "Slurm 已核实作业目录，但远端文件系统暂时不可用。",
    "shared": "该目录可能由多个作业共用，未找到能确定归属的专属日志。",
    "empty": "尚未找到本次作业生成且符合筛选条件的结果文件。",
    "changed": "文件正在变化，稍后重新读取。",
    "receipt": "无法核对原提交回执，已停止读取此目录。",
    "transport": "SSH 读取未完成，请检查服务器连接。",
    "invalid": "取回结果未通过完整性检查，已放弃该批文件。",
    "large": "符合条件的文件超过自动取回上限，请单独查看原件。",
    "sensitive": "结果含敏感凭据特征，已跳过自动取回。",
    "array": f"数组作业超过 {RESULT_ARRAY} 个任务，无法自动核对全部结果。",
}
_NOTES = {
    "shared": "同目录有其他作业或归属不明确，仅取回本作业专属日志和可核实归属的结果。",
    "limited": "已达到目录、文件数量或总大小上限，部分结果未取回。",
    "large": "超出单文件大小限制的结果已跳过。",
    "tail": "较长日志仅保留末尾最多 256 KiB。",
    "changed": "跳过了读取期间发生变化的文件。",
    "sensitive": "已跳过含敏感凭据特征的文件。",
    "frame": "部分帧的结果不可用或与日志中的作业和帧编号不符，已跳过。",
    "stderr": "已取回失败帧的结果记录，部分附加 stderr 日志缺失或无法核实。",
}


def _failure(code: str) -> FetchResult:
    return FetchResult(
        reason=_REASONS.get(code, _REASONS["invalid"]),
        retryable=code in {"accounting", "active", "empty", "changed", "transport", "filesystem"},
    )


def _record(root: Path, session: str, section: str, identifier: str) -> dict:
    """Open only the live UUID-named plan or job, never a historical or linked record."""
    if str(UUID(session)) != session or str(UUID(identifier)) != identifier:
        raise ValueError
    if any(part.casefold() == "archive" for part in root.parts):
        raise ValueError
    if os.name == "nt":
        from chemistry_agent.storage.local_files import child_path, open_child
        from chemistry_agent.storage.windows_files import pinned_directory

        with pinned_directory(child_path(root / session, section)) as directory:
            descriptor = open_child(directory, f"{identifier}.json")
    else:
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        base = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            with _result_folder(base, (session, section)) as directory:
                descriptor = os.open(f"{identifier}.json", flags, dir_fd=directory)
        finally:
            os.close(base)
    with os.fdopen(descriptor, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or (
            os.name != "nt" and info.st_uid != os.getuid()
        ):
            raise ValueError
        result = json.load(stream)
        if not isinstance(result, dict) or result["id"] != identifier:
            raise ValueError
        return result


def _external(job: dict, item: dict, identity: dict) -> dict:
    root = PurePosixPath(identity["remote_directory"])
    if (
        not identity.get("cluster")
        or identity.get("scheduler_job_id") != job["id"]
        or identity.get("user") != job["user"]
        or identity.get("submitted_at") != item["submitted"]
        or not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d", item["submitted"])
        or root.anchor != "/"
        or len(root.parts) < 4
        or any(p.startswith(".") or p.casefold() == "archive" for p in root.parts)
    ):
        raise ValueError
    return dict(
        job,
        cluster=identity["cluster"],
        submitted=item["submitted"],
        directory=identity["remote_directory"],
    )


def _preferred(settings: dict) -> list[str]:
    """Honor the signed-off plan's outputs without widening automatic file access."""
    paths: list[str] = []
    for field in ("required_outputs", "retrieve"):
        for value in settings.get(field, []):
            try:
                validate_patterns([value])
            except ValueError:
                continue
            if value not in paths:
                paths.append(value)
                if len(paths) == RESULT_COUNT:
                    return paths
    return paths


class _ArrayLimit(ValueError):
    """The receipt cannot fit in the bounded transport."""


def _target(state: Any, item: dict, automatic: bool) -> dict:
    if (
        not RESULT_ID.fullmatch(item["job_id"])
        or not re.fullmatch(r"[\w.-]{1,128}", item["user"])
        or item["state"] not in TERMINAL_STATES
        or item.get("status") in {"watching", "skipped"}
        or item.get("submission", item["submitted"]) != item["submitted"]
    ):
        raise ValueError
    job = {"id": item["job_id"], "user": item["user"], "state": item["state"]}
    if item["source"] == "follow":
        # A direct follow records Slurm's success flag. A plan may instead have
        # failed its own postconditions after a scheduler exit of 0:0.
        if item.get("success") not in (0, 1):
            raise ValueError
        job["follow_success"] = bool(item["success"])
        if item.get("history"):
            job["history"] = True
            if item.get("exit_code"):
                if not re.fullmatch(r"[0-9]{1,10}:[0-9]{1,10}", item["exit_code"]):
                    raise ValueError
                job["exit_code"] = item["exit_code"]
        if item.get("scheduler_logs"):
            logs = item["scheduler_logs"]
            if (
                not isinstance(logs, list)
                or len(logs) > 2
                or not all(isinstance(log, str) for log in logs)
            ):
                raise ValueError
            job["scheduler_logs"] = logs
        return _external(job, item, item["identity"])
    if item["source"] != "plan":
        raise ValueError
    root = state.calculation_chat.root
    session, attempt = item["session_id"], item["generic_job_id"]
    plan = _record(root, session, "plans", item["plan_id"])
    node = item["node_id"]
    runtime = plan["runtime"][node]
    snapshot = runtime["job"]
    receipt = _record(root, session, "slurm_jobs", attempt)
    if (
        plan.get("status") in {"draft", "stopped", "stopping", "paused"}
        or plan.get("session_id", session) != session
        or not any(n["id"] == node and n["kind"] == "job" for n in plan["nodes"])
        or runtime["generic_job_id"] != attempt
        or runtime["status"] not in {"completed", "failed"}
        or receipt.get("plan_id", item["plan_id"]) != item["plan_id"]
        or receipt.get("node_id", node) != node
    ):
        raise ValueError
    for evidence in (receipt, snapshot):
        if (
            evidence["id"] != attempt
            or evidence["session_id"] != session
            or evidence["host"] != item["host"]
            or evidence["user"] != job["user"]
            or evidence["scheduler_job_id"] != job["id"]
            or not evidence["terminal"]
            or evidence["scheduler_state"].upper() != job["state"]
            or evidence["remote_directory"] != receipt["remote_directory"]
            or evidence.get("origin") != receipt.get("origin")
        ):
            raise ValueError
    if snapshot.get("settings") != receipt.get("settings"):
        raise ValueError
    # Native array entries carry their own codes. Their representative code
    # cannot be applied to every element in the allocation.
    if not receipt.get("tasks") and receipt.get("exit_code") is not None:
        code = receipt["exit_code"]
        if snapshot.get("exit_code") != code or not re.fullmatch(r"[0-9]{1,10}:[0-9]{1,10}", code):
            raise ValueError
        job["exit_code"] = code
    if automatic:
        job["preferred"] = _preferred(receipt.get("settings") or {})
    if receipt.get("origin") == "adopted":
        identity = receipt["identity"]
        if (
            snapshot["identity"] != identity
            or identity["remote_directory"] != receipt["remote_directory"]
            or item.get("identity")
            and item["identity"] != identity
        ):
            raise ValueError
        return _external(job, item, identity)
    if (
        item["submitted"]
        or item["name"] != f"chem-{attempt}"
        or receipt["name"] != item["name"]
        or snapshot["name"] != item["name"]
        or receipt["digest"] != snapshot["digest"]
        or not re.fullmatch("[a-f0-9]{64}", receipt["digest"])
        or receipt["remote_directory"] != receipt["settings"]["workdir"].rstrip("/") + "/" + attempt
    ):
        raise ValueError
    rows = receipt.get("tasks", [])
    if len(rows) > RESULT_ARRAY:
        raise _ArrayLimit
    tasks = {row["id"]: [row["state"], row["exit_code"]] for row in rows}
    if (
        snapshot.get("tasks", []) != rows
        or len(tasks) != len(rows)
        or any(
            not RESULT_ID.fullmatch(number)
            or number != job["id"]
            and not number.startswith(job["id"] + "_")
            or status not in TERMINAL_STATES
            or not re.fullmatch(r"[0-9]{1,10}:[0-9]{1,10}", code)
            for number, (status, code) in tasks.items()
        )
    ):
        raise ValueError
    return dict(
        job,
        attempt=attempt,
        directory=receipt["remote_directory"],
        digest=receipt["digest"],
        tasks=tasks,
    )


def _decode(reply: dict, job: dict, patterns: tuple[str, ...]) -> FetchResult:
    if reply.get("status") != "ok":
        return _failure(reply.get("status", "invalid"))
    rows, notes = reply["files"], reply["notes"]
    if (
        reply["job"] != job
        or not isinstance(rows, list)
        or not 1 <= len(rows) <= RESULT_COUNT + FRAME_COUNT
        or not isinstance(notes, list)
        or len(notes) > len(_NOTES)
    ):
        raise ValueError
    files, names, total = [], set(), 0
    targets, frames = {}, 0
    for row in rows:
        path, size, tail = row["path"], row["size"], row["truncated"]
        frame = path in targets
        if (
            (not frame and not result_allowed(path, patterns, job, "shared" in notes))
            or path in names
            or type(size) is not int
            or size <= 0
            or type(tail) is not bool
            or tail != (result_log(path) and size > LOG_TAIL)
            or not tail
            and size > RESULT_FILE
            or len(row["data"]) > 4 * ((RESULT_FILE + 2) // 3)
        ):
            raise ValueError
        data = base64.b64decode(row["data"], validate=True)
        total += len(data)
        if (
            total > RESULT_BYTES
            or not data
            or len(data) != (LOG_TAIL if tail else size)
            or hashlib.sha256(data).hexdigest() != row["sha256"]
        ):
            raise ValueError
        structure_sha256 = ""
        if frame:
            frames += 1
            if frames > FRAME_COUNT or tail or not frame_matches(job, path, targets[path], data):
                raise ValueError
            digest = row.get("structure_sha256")
            if (
                path.endswith(("/accepted.json", "/result.json"))
                and isinstance(digest, str)
                and re.fullmatch("[0-9a-f]{64}", digest)
            ):
                structure_sha256 = digest
            if path.endswith("/result.json"):
                targets[path.removesuffix("result.json") + "stderr"] = targets[path]
        elif len(files) - frames >= RESULT_COUNT:
            raise ValueError
        elif not patterns:
            targets.update(frame_targets(job, path, data, tail))
        names.add(path)
        files.append(FetchedFile(path, data, size, tail, frame, structure_sha256))
    return FetchResult(tuple(files), notes=tuple(_NOTES[note] for note in notes))


async def observe_history(
    state: Any,
    host: str,
    job_id: str,
    *,
    submitted_at: str = "",
    alias: str = "",
    user: str = "",
    allow_active: bool = False,
) -> dict:
    """Look up one allocation for the SSH login. Never create a watch, plan or chat."""
    if (
        not isinstance(host, str)
        or not HOST.fullmatch(host)
        or not isinstance(job_id, str)
        or not RESULT_ID.fullmatch(job_id)
    ):
        raise AgentError("history_job_id", "请指定已登记的主机和准确作业号或数组元素号。", 422)
    if submitted_at:
        try:
            if datetime.strptime(submitted_at, RESULT_TIME).strftime(RESULT_TIME) != submitted_at:
                raise ValueError
        except (TypeError, ValueError) as exc:
            raise AgentError("history_job_time", "作业提交时间格式不正确。", 422) from exc
    platform = state.settings.platform_path
    pinned = (await asyncio.to_thread(aliases, platform)).get(host, "")
    if (
        getattr(state.settings, "auth_enabled", False)
        or not HOST.fullmatch(pinned)
        or alias
        and alias != pinned
    ):
        raise AgentError("job_alias_changed", _REASONS["alias"], 409)
    request = {
        "action": "observe_external",
        "root": ".",
        "alias": pinned,
        "scheduler_job_id": job_id,
        "own_only": True,
    }
    if submitted_at:
        request["submitted_at"] = submitted_at
    result = await state.calculation_chat.plans.slurm.request(host, request)
    if (await asyncio.to_thread(aliases, platform)).get(host) != pinned:
        raise AgentError("job_alias_changed", _REASONS["alias"], 409)
    if not isinstance(result, dict) or not result.get("known"):
        raise AgentError(
            "history_job_unknown", "未核实本账号的唯一作业，请核对编号或补充准确提交时间。", 409
        )
    identity = result.get("identity")
    owner = result.get("verified_user")
    status = result.get("scheduler_state")
    terminal = status in TERMINAL_STATES if isinstance(status, str) else False
    code = result.get("exit_code")
    submitted = result.get("submitted_at")
    try:
        if (
            not isinstance(identity, dict)
            or set(identity)
            != {"scheduler_job_id", "cluster", "user", "submitted_at", "remote_directory"}
            or any(result.get(key) != value for key, value in identity.items())
            or result["source"] not in {"scontrol", "sacct"}
            or not re.fullmatch(r"[\w.-]{1,128}", owner)
            or user
            and owner != user
            or submitted_at
            and submitted_at != submitted
            or datetime.strptime(submitted, RESULT_TIME).strftime(RESULT_TIME) != submitted
            or result.get("terminal") is not terminal
            or not re.fullmatch(r"[A-Z_]{1,40}", status)
            or status == "UNKNOWN"
            or terminal
            and not re.fullmatch(r"[0-9]{1,10}:[0-9]{1,10}", code)
            or result.get("finished_ok") is not (status == "COMPLETED" and code == "0:0")
        ):
            raise ValueError
        _external({"id": job_id, "user": owner}, {"submitted": submitted}, identity)
    except (KeyError, TypeError, ValueError) as exc:
        raise AgentError("history_job_mismatch", _REASONS["identity"], 409) from exc
    if not terminal and not allow_active:
        raise AgentError("history_job_active", "作业尚未结束，请先关注或等作业结束后再取回。", 409)
    name = "".join(c for c in str(result.get("name") or "")[:120] if c.isprintable()).strip()
    return {
        "source": "follow",
        "history": True,
        "status": "observed" if terminal else "watching",
        "host": host,
        "alias": pinned,
        "user": owner,
        "job_id": job_id,
        "submitted": submitted,
        "identity": identity,
        "scheduler_logs": follow_logs(result),
        "name": name,
        "title": name or f"Slurm #{job_id}",
        "state": status,
        "success": result["finished_ok"] if terminal else None,
        "exit_code": code if terminal else "",
    }


async def fetch_results(state: Any, item: dict, *, patterns: tuple[str, ...] = ()) -> FetchResult:
    """Retrieve only the pinned ledger allocation; never accept a caller-selected root."""
    try:
        checked = validate_patterns(patterns)
    except ValueError as exc:
        return FetchResult(reason=str(exc))
    try:
        host, alias = item["host"], item["alias"]
        platform = state.settings.platform_path
        if (
            getattr(state.settings, "auth_enabled", False)
            or not HOST.fullmatch(host)
            or not HOST.fullmatch(alias)
            or (await asyncio.to_thread(aliases, platform)).get(host) != alias
        ):
            return _failure("alias")
        job = await asyncio.to_thread(_target, state, item, not checked)
    except _ArrayLimit:
        return _failure("array")
    except (KeyError, TypeError, ValueError, AttributeError, OSError, RecursionError):
        return _failure("attempt" if item.get("source") == "plan" else "identity")
    try:
        reply = await state.calculation_chat.plans.slurm.request(
            host,
            {
                "action": "fetch_results",
                "root": ".",
                "alias": alias,
                "job": job,
                "patterns": list(checked),
            },
        )
    except AgentError as exc:
        if exc.code == "job_result_too_large":
            return _failure("invalid")
        return _failure(
            "alias" if exc.code in {"job_host_unknown", "job_alias_changed"} else "transport"
        )
    except (OSError, TimeoutError):
        return _failure("transport")
    try:
        if (await asyncio.to_thread(aliases, platform)).get(host) != alias:
            return _failure("alias")
        if await asyncio.to_thread(_target, state, item, not checked) != job:
            return _failure("attempt")
    except (KeyError, TypeError, ValueError, AttributeError, OSError, RecursionError):
        return _failure("attempt" if item.get("source") == "plan" else "identity")
    try:
        return await asyncio.to_thread(_decode, reply, job, checked)
    except (KeyError, TypeError, ValueError, AttributeError, OSError, RecursionError):
        return _failure("invalid")
