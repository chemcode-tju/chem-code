"""Read-only controller and accounting identity checks for existing allocations."""

import json
import os
import re
import subprocess
from collections.abc import Callable
from pathlib import Path

if os.name != "nt":
    import pwd

EXTERNAL_JOB_FORMAT = (
    "--format=JobID%100,Cluster%128,User%128,Submit,WorkDir%4096,"
    "State%50,ExitCode,Partition%128,Account%128,JobName%256"
)

TERMINAL_STATES = {
    "COMPLETED",
    "FAILED",
    "CANCELLED",
    "TIMEOUT",
    "OUT_OF_MEMORY",
    "NODE_FAIL",
    "PREEMPTED",
    "BOOT_FAIL",
    "DEADLINE",
    "REVOKED",
}


def _unconfirmed(reason: str) -> dict:
    return {"known": False, "terminal": False, "sync_error": reason}


def observe_allocation(request: dict, run: Callable, array_accounting: Callable) -> dict:
    """Observe a specific existing allocation without creating files or submitting jobs."""
    try:
        return _external_job(request, run, array_accounting)
    except (OSError, UnicodeError, subprocess.SubprocessError):
        return _unconfirmed("Slurm 查询未完成，作业状态待确认。")


def _external_job(request: dict, run: Callable, array_accounting: Callable) -> dict:
    job_id = request["scheduler_job_id"]
    if not re.fullmatch(r"[0-9]{1,32}(?:_[0-9]{1,32})?", job_id):
        raise ValueError("使用实际作业号或具体数组元素编号，不使用数组范围或 job step。")
    owner = pwd.getpwuid(os.getuid()).pw_name if request.get("own_only") else ""
    expected = request.get("identity", {})
    submitted = expected.get("submitted_at") or request.get("submitted_at")
    if submitted and not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d", submitted):
        return _unconfirmed("无法核实作业提交时间，待确认。")
    config = run(["scontrol", "show", "config"])
    cluster = re.search(r"(?m)^[ \t]*ClusterName[ \t]*=[ \t]*(\S+)", config.stdout)
    if config.returncode or not cluster:
        return _unconfirmed("无法核实 Slurm 集群身份。")
    current = run(["scontrol", "-o", "show", "job", job_id])
    records = []
    for line in current.stdout.splitlines() if current.returncode == 0 else []:
        # Keep spaced path components such as "run=2 T=300" intact and
        # recognize Slurm fields with punctuation, including AllocNode:Sid.
        pairs = re.findall(
            r"(?:^|\s)([A-Z][\w:/]{2,})=(.*?)(?=\s+[A-Z][\w:/]{2,}=|$)", line.strip()
        )
        fields = {}
        for field, value in pairs:
            if field in fields and field in {
                "JobId",
                "JobName",
                "ArrayJobId",
                "ArrayTaskId",
                "UserId",
                "WorkDir",
                "SubmitTime",
                "JobState",
                "ExitCode",
                "StdOut",
                "StdErr",
            }:
                return _unconfirmed("作业记录有歧义，待确认。")
            fields[field] = value
        if "ArrayJobId" in fields and "_" not in job_id:
            raise ValueError("数组父任务请按具体元素编号分别登记，不能把部分元素当整个数组。")
        if fields.get("HetJobId"):
            raise ValueError("异构作业尚未支持接管，请分别核对组件。")
        identity = (
            f"{fields['ArrayJobId']}_{fields.get('ArrayTaskId')}"
            if "ArrayJobId" in fields
            else fields.get("JobId")
        )
        if identity != job_id:
            continue
        if owner and fields.get("UserId") != f"{owner}({os.getuid()})":
            return _unconfirmed("无法核实本账号的作业。")
        records.append(
            {
                "cluster": cluster[1],
                "scheduler_job_id": job_id,
                "submitted_at": fields.get("SubmitTime"),
                "user": fields.get("UserId", "").split("(")[0],
                "remote_directory": fields.get("WorkDir"),
                "scheduler_state": fields.get("JobState", "UNKNOWN"),
                "exit_code": fields.get("ExitCode"),
                "queue": fields.get("Partition"),
                "account": fields.get("Account"),
                "name": fields.get("JobName"),
                "source": "scontrol",
                "stdout": fields.get("StdOut"),
                "stderr": fields.get("StdErr"),
            }
        )
    if not records:
        if not current.returncode and "JobId=" in current.stdout:
            # A grouped array or a different current allocation cannot be
            # replaced by a historical record for the same numeric ID.
            return _unconfirmed("当前作业或数组元素编号不匹配，待确认。")
        # -j without -s already searches from the epoch. Passing a literal
        # 1970-01-01 instead can be rejected by a controller's date parser.
        command = [
            "sacct",
            "-X",
            "-D",
            "--local",
            "-n",
            "-P",
            "-j",
            job_id,
        ]
        if owner:
            command.extend(["-u", owner])
        if submitted:
            command.extend(["-S", submitted])
        log_fields = bool(owner)
        fields = EXTERNAL_JOB_FORMAT + (",StdOut%4096,StdErr%4096" if log_fields else "")
        accounting = array_accounting([*command, fields])
        if (
            log_fields
            and accounting.returncode
            and re.search(
                r"(?:invalid|unknown|unsupported) field[^\n]*std(?:out|err)",
                accounting.stderr or "",
                re.I,
            )
        ):
            log_fields = False
            accounting = array_accounting([*command, EXTERNAL_JOB_FORMAT])
        if accounting.returncode or len(accounting.stdout) > 4 * 1024 * 1024:
            return _unconfirmed("Slurm 记账不可用，作业状态待确认。")
        for line in accounting.stdout.splitlines():
            # The legacy format ends in the job name, which may contain pipes.
            # For paths we must reject ambiguous field boundaries outright.
            values = line.split("|") if log_fields else line.split("|", 9)
            allocation = values[0].strip()
            if "_" not in job_id and allocation.startswith(job_id + "_"):
                return _unconfirmed("数组作业需核对具体元素编号。")
            if allocation != job_id:
                continue
            if len(values) != (12 if log_fields else 10):
                return _unconfirmed("作业记账字段不完整，待确认。")
            if not log_fields:
                values[-1] = values[-1].removesuffix("|")
            keys = (
                "scheduler_job_id",
                "cluster",
                "user",
                "submitted_at",
                "remote_directory",
                "scheduler_state",
                "exit_code",
                "queue",
                "account",
                "name",
            )
            if log_fields:
                keys += ("stdout", "stderr")
            if owner and (values[2] != owner or any(v.strip() != v for v in values)):
                return _unconfirmed("无法核实本账号的作业。")
            row = dict(zip(keys, (v.strip() for v in values)))  # noqa: B905 - remote Python 3.9
            if request.get("submitted_at") and row["submitted_at"] != request["submitted_at"]:
                continue
            if expected and any(
                row.get(k) != expected.get(k) for k in ("cluster", "submitted_at", "user")
            ):
                continue
            row["source"] = "sacct"
            records.append(row)
    unique = {json.dumps(row, sort_keys=True): row for row in records}
    if len(unique) != 1:
        return _unconfirmed("作业记录缺失或存在多个实例，请提供提交时间，暂不推断结束。")
    row = next(iter(unique.values()))
    if request.get("submitted_at") and row["submitted_at"] != request["submitted_at"]:
        return _unconfirmed("提交时间不匹配。")
    if not all(
        row.get(k) and row[k] not in {"Unknown", "N/A", "(null)"}
        for k in ("submitted_at", "remote_directory", "user", "queue")
    ):
        return _unconfirmed("作业身份或目录不完整。")
    if not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d", row["submitted_at"]):
        return _unconfirmed("无法核实作业提交时间，待确认。")
    directory = Path(row["remote_directory"])
    if not directory.is_absolute():
        return _unconfirmed("Slurm WorkDir 不是绝对路径。")
    if any(p.casefold() == "archive" for p in directory.parts):
        return _unconfirmed("作业目录不可用。")
    if owner:
        # Never resolve an old WorkDir through symlinks before a read-only
        # fetch can verify each directory descriptor.
        if ".." in directory.parts or directory.anchor != "/" or row["user"] != owner:
            return _unconfirmed("无法核实本账号的作业目录。")
        row["verified_user"] = owner
    else:
        row["remote_directory"] = str(directory.resolve())
    identity = {
        key: row[key]
        for key in ("cluster", "scheduler_job_id", "submitted_at", "user", "remote_directory")
    }
    if identity["cluster"] != cluster[1] or (
        request.get("identity") and request["identity"] != identity
    ):
        return _unconfirmed("作业身份已变化，停止匹配旧作业。")
    state = re.fullmatch(r"([A-Z_]+)\+?(?: by \d+)?", row["scheduler_state"])
    if not state or state[1] == "UNKNOWN":
        return _unconfirmed("Slurm 作业状态缺失，待确认。")
    row["scheduler_state"] = state[1]
    terminal = row["scheduler_state"] in TERMINAL_STATES
    if terminal and not re.fullmatch(r"\d+:\d+", row.get("exit_code") or ""):
        return _unconfirmed("Slurm 退出码缺失，待确认。")
    return {
        **row,
        "known": True,
        "identity": identity,
        "status": "submitted",
        "terminal": terminal,
        "finished_ok": terminal
        and row["scheduler_state"] == "COMPLETED"
        and row.get("exit_code") == "0:0",
    }
