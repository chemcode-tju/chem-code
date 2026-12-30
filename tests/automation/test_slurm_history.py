"""Read-only history lookup against local, synthetic Slurm programs and job directories."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import pwd
import shlex
import subprocess
import sys
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from test_result_fetch import Scheduler, _log_frame, _write_label
from test_result_fetch import scheduler as scheduler

from chemistry_agent.analysis.result_fetch import fetch_results, observe_history
from chemistry_agent.analysis.result_materials import analyze
from chemistry_agent.compute.slurm import result_remote, slurm_jobs, slurm_observation, slurm_remote
from chemistry_agent.core.errors import AgentError

NUMBER = "32001_2"
TITLE = "label_set"
TEMPLATE = "production/jobs/logs/%x-%A_%a.log"
LOG = "production/jobs/logs/label_set-32001_2.log"


@pytest.mark.parametrize(
    ("days", "status", "code"),
    [(0, "COMPLETED", "0:0"), (3, "CANCELLED by 0", "0:15"), (7, "FAILED", "1:0")],
)
async def test_real_read_only_helpers_history_to_own_array_receipts(
    scheduler: Scheduler, monkeypatch: pytest.MonkeyPatch, days: int, status: str, code: str
) -> None:
    """Execute the exact two SSH Python commands locally with fake scheduler executables."""
    fake = scheduler
    fake.number, fake.name, fake.status = NUMBER, TITLE, status
    fake.submitted = (datetime.now() - timedelta(days=days, minutes=3)).strftime(
        result_remote.RESULT_TIME
    )
    owner = pwd.getpwuid(os.getuid()).pw_name
    folder = fake.folder
    output = folder / LOG
    output.parent.mkdir(parents=True)
    output.write_text(_log_frame(folder, 5))
    receipt = _write_label(folder, 5, array_job="32001", task="2")
    poscar = receipt.parent / "primary" / "POSCAR"
    poscar.parent.mkdir()
    poscar.write_bytes(b"Cu\n1\n2 0 0\n0 2 0\n0 0 2\nCu\n1\nDirect\n0 0 0\n")
    for index in range(10):
        if index == 2:
            continue
        (output.parent / f"label_set-32001_{index}.log").write_text("wrong")
    (folder / "metrics.csv").write_text("belongs to another worker")
    tools = fake.home / "bin"
    tools.mkdir()
    environment = {
        "HOME": str(fake.home),
        "PATH": str(tools),
        "OWNER": owner,
        "ID": NUMBER,
        "OBSERVE": "|".join(
            [
                NUMBER,
                "nd2",
                owner,
                fake.submitted,
                str(folder),
                status,
                code,
                "batch",
                "chem",
                TITLE,
                str(folder / TEMPLATE),
                "",
            ]
        ),
        "SELECTED": fake.row(user=owner, code=code) + "|" + str(folder / TEMPLATE) + "|",
        "PEERS": "\n".join(fake.row(number=f"32001_{i}", user=owner, code=code) for i in range(10)),
    }
    for name, code_text in (
        ("scontrol", 'if [ "$2" = config ]; then echo "ClusterName = nd2"; else exit 1; fi'),
        ("squeue", "exit 0"),
        (
            "sacct",
            """
case " $* " in *" --array "*" --local "* | *" --array -X -D --local "*) ;; *) exit 3;; esac
case " $* " in *" -u $OWNER "*) ;; *) exit 4;; esac
case " $* " in *"1970-01-01"*) exit 5;; esac
case " $* " in
  *" -j $ID "*"Partition"*"StdOut"*"StdErr"*) echo "$OBSERVE";;
  *"StdOut"*"StdErr"*" -j $ID -S "*) echo "$SELECTED";;
  *" -S "*" -E "*) echo "$PEERS";;
  *) exit 6;;
esac
""",
        ),
    ):
        tool = tools / name
        tool.write_text("#!/bin/sh\n" + code_text + "\n")
        tool.chmod(0o700)
    transport = slurm_jobs.SlurmJobs.__new__(slurm_jobs.SlurmJobs)
    transport.root = fake.state.settings.platform_path
    monkeypatch.setattr(transport, "hosts", lambda: ["nd2"])
    fake.state.calculation_chat.plans.slurm = transport
    calls = []

    async def ssh(*argv: str, **options: object) -> asyncio.subprocess.Process:
        assert argv[0] == "ssh" and argv[-3:-1] == ("--", "node-test")
        command = shlex.split(argv[-1])
        from chemistry_agent.compute.slurm.ssh_helpers import helper_source, packed_helper

        action = "fetch_results" if calls else "observe_external"
        helper = helper_source(action, own_only=not calls)
        assert argv[-1] == packed_helper(action, own_only=not calls)[0]
        assert command[:5] == ["python3", "-I", "-S", "-B", "-c"]
        assert len(argv[-1].encode()) < 32768
        assert not any(word in helper for word in ("scancel", "sbatch", "from chemistry_agent."))
        calls.append(command)
        return await fake.local_process(sys.executable, *command[1:], env=environment, **options)

    monkeypatch.setattr(asyncio, "create_subprocess_exec", ssh)
    item = await observe_history(
        fake.state, "nd2", NUMBER, submitted_at=fake.submitted if days else ""
    )
    assert item["history"] and item["status"] == "observed" and item["user"] == owner
    assert item["state"] == status.split()[0] and item["exit_code"] == code
    assert item["success"] is (status == "COMPLETED")
    assert item["scheduler_logs"] == [LOG]
    result = await fetch_results(fake.state, item)
    assert [f.path for f in result.files] == [LOG, "production/frames/0005/accepted.json"], result
    assert result.files[-1].label_frame and len(calls) == 2
    assert result.files[-1].structure_sha256 == hashlib.sha256(poscar.read_bytes()).hexdigest()
    assert json.loads(analyze(result, successful=item["success"]).evidence)["partial"] is (
        status != "COMPLETED"
    )


def observe_local(
    fake: Scheduler,
    monkeypatch: pytest.MonkeyPatch,
    *,
    active: bool = False,
    changes: dict | None = None,
) -> None:
    """Keep all scheduler communication in-process for malformed-record tests."""
    fake.number, fake.name = NUMBER, TITLE
    monkeypatch.setattr(slurm_observation, "pwd", fake.profile)

    def run(argv: list[str]) -> subprocess.CompletedProcess:
        fake.commands.append(argv)
        if argv[:3] == ["scontrol", "show", "config"]:
            text = "ClusterName = nd2"
        elif argv[0] == "scontrol":
            if not active:
                return subprocess.CompletedProcess(argv, 1, "", "Expired")
            text = (
                f"JobId=71211 ArrayJobId=32001 ArrayTaskId=2 UserId=alice({os.getuid()}) "
                f"JobName={TITLE} SubmitTime={fake.submitted} WorkDir={fake.folder} "
                f"JobState=RUNNING ExitCode=0:0 Partition=gpu StdOut={fake.folder / LOG}"
            )
        elif argv[0] == "squeue":
            text = ""
        else:
            assert argv[0] == "sacct" and argv[argv.index("-u") + 1] == "alice"
            fields = next(field for field in argv if field.startswith("--format="))
            if "Partition" in fields:
                row = dict(
                    number=NUMBER,
                    cluster="nd2",
                    user="alice",
                    submitted=fake.submitted,
                    directory=str(fake.folder),
                    state=fake.status,
                    code="0:0",
                    partition="gpu",
                    account="lab",
                    name=TITLE,
                    out=str(fake.folder / TEMPLATE),
                    err="",
                )
                text = "|".join((row | (changes or {})).values())
            elif "StdOut" in fields:
                text = fake.row() + "|" + str(fake.folder / TEMPLATE) + "|"
            else:
                text = fake.row() + "\n" + fake.row(number="32001_3")
        return subprocess.CompletedProcess(argv, 0, text, "")

    async def dispatch(host: str, payload: dict) -> dict:
        assert host == "nd2" and payload["alias"] == "node-test"
        assert payload["action"] in {"observe_external", "fetch_results"}
        fake.calls.append(payload)
        return slurm_remote.dispatch(payload)

    monkeypatch.setattr(slurm_remote, "run", run)
    monkeypatch.setattr(fake, "request", dispatch)


async def test_allow_active_only_registers_current_account(
    scheduler: Scheduler, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = scheduler
    observe_local(fake, monkeypatch, active=True)
    with pytest.raises(AgentError) as error:
        await observe_history(fake.state, "nd2", NUMBER)
    assert error.value.code == "history_job_active"
    item = await observe_history(fake.state, "nd2", NUMBER, allow_active=True, user="alice")
    assert item["status"] == "watching" and item["success"] is None and item["exit_code"] == ""
    assert item["scheduler_logs"] == [LOG]
    assert not (await fetch_results(fake.state, item)).files
    with pytest.raises(AgentError):
        await observe_history(fake.state, "nd2", NUMBER, allow_active=True, user="someone")
    assert all(argv[0] == "scontrol" for argv in fake.commands)


@pytest.mark.parametrize(
    "changes",
    [
        {"number": "32001_3"},
        {"number": "32001_2.batch"},
        {"user": "other"},
        {"cluster": "nd3"},
        {"directory": "../bad"},
        {"submitted": "2020-01-01T10:00:00"},
        {"directory": "/data/ARCHIVE/other"},
        {"directory": "/data/user/../another"},
        {"name": "wrong|delimiter"},
        {"code": ""},
    ],
)
async def test_wrong_allocation_or_ambiguous_columns_are_never_returned(
    scheduler: Scheduler, monkeypatch: pytest.MonkeyPatch, changes: dict
) -> None:
    observe_local(scheduler, monkeypatch, changes=changes)
    with pytest.raises(AgentError):
        await observe_history(scheduler.state, "nd2", NUMBER, submitted_at=scheduler.submitted)
    assert len(scheduler.calls) == 1


@pytest.mark.parametrize(
    "template",
    [
        "logs/%x-%A.log",
        "logs/%x-%a.log",
        "logs/%x-%j.log",
        "logs/%x-%A_%a.sh",
        "logs/../%x-%A_%a.log",
        "logs/%x-32001_3.log",
        "logs/%x-%A_%a.log.bak",
        "logs/.secret/%x-%A_%a.log",
        "archive/%x-%A_%a.log",
        "logs/%x-%A_%a-%N.log",
        "logs/%x-%A_%a.log|invalid",
        "logs/other-132001_2.log",
        "/etc/%x-%A_%a.log",
    ],
)
def test_unsafe_or_partial_templates_cannot_grant_access(tmp_path: Path, template: str) -> None:
    assert not result_remote._allocation_log(str(tmp_path), NUMBER, TITLE, str(tmp_path / template))
    assert not result_remote._allocation_log(
        str(tmp_path), NUMBER, "../untrusted", str(tmp_path / TEMPLATE)
    )


@pytest.mark.parametrize("change", ["name", "path", "exit", "submission"])
async def test_fetch_revalidates_task_and_both_log_fields(
    scheduler: Scheduler, monkeypatch: pytest.MonkeyPatch, change: str
) -> None:
    fake = scheduler
    observe_local(fake, monkeypatch)
    item = await observe_history(fake.state, "nd2", NUMBER)
    assert item["scheduler_logs"] == [LOG]
    if change == "name":
        fake.name = "different"
    elif change == "path":
        item["scheduler_logs"] = ["production/jobs/logs/other-32001_2.log"]
    elif change == "exit":
        item["exit_code"] = "0:9"
    else:
        fake.submitted = "2009-03-01T12:34:56"
    reader = AsyncMock(side_effect=AssertionError("must not read any file"))
    monkeypatch.setattr(result_remote, "_result_read", reader)
    result = await fetch_results(fake.state, item)
    assert not result.files and result.reason and not result.retryable
    assert not reader.called


@pytest.mark.parametrize("diagnostic", ["empty", "absent", "symlink"])
async def test_nonconverged_zero_exit_optional_stderr_is_separate_from_missing_receipts(
    scheduler: Scheduler,
    monkeypatch: pytest.MonkeyPatch,
    diagnostic: str,
) -> None:
    fake = scheduler
    fake.status = "FAILED"
    observe_local(fake, monkeypatch)
    item = await observe_history(fake.state, "nd2", NUMBER)
    log = fake.folder / LOG
    log.parent.mkdir(parents=True)
    folder = fake.folder / "production/frames/0079/primary"
    folder.mkdir(parents=True)
    log.write_text(f"starting {folder}\n0079 failed nonconverged\n")
    receipt = folder / "result.json"
    receipt.write_text(
        json.dumps(
            {
                "array_job": "32001",
                "task": "2",
                "tag": "primary",
                "index": 79,
                "status": "failed",
                "failure": "nonconverged",
                "exit_code": 0,
            }
        )
    )
    if diagnostic == "empty":
        (folder / "stderr").write_bytes(b"")
    elif diagnostic == "symlink":
        (folder / "stderr").symlink_to(receipt)
    result = await fetch_results(fake.state, item)
    assert [entry.path for entry in result.files] == [
        LOG,
        "production/frames/0079/primary/result.json",
    ]
    assert not any("部分帧的结果" in note for note in result.notes)
    assert any("stderr" in note for note in result.notes) == (diagnostic != "empty")
    facts = json.loads(analyze(result, successful=False).evidence)
    assert facts["partial"] and facts["labeling"]["failed_frames"] == [79]
    receipt.unlink()
    missing = await fetch_results(fake.state, item)
    assert any("部分帧的结果" in note for note in missing.notes)


async def test_exact_stderr_and_alias_validation_before_lookup(
    scheduler: Scheduler, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = scheduler
    observe_local(fake, monkeypatch, changes={"err": str(fake.folder / "logs/%x-%A_%a.err")})
    for kwargs in (
        {"alias": "changed"},
        {"submitted_at": "today"},
        {"submitted_at": "2026-02-30T12:01:00"},
    ):
        with pytest.raises(AgentError):
            await observe_history(fake.state, "nd2", NUMBER, **kwargs)
    for job_id in ("32001_[0-9]", "32001_2.batch", "32001,32002", "32001_2+3"):
        with pytest.raises(AgentError):
            await observe_history(fake.state, "nd2", job_id)
    assert not fake.calls
    item = await observe_history(fake.state, "nd2", NUMBER)
    assert item["scheduler_logs"] == [LOG, "logs/label_set-32001_2.err"]
    assert (
        result_remote._allocation_log(
            str(fake.folder), "32001", TITLE, str(fake.folder / "logs/%x-%j.log")
        )
        == "logs/label_set-32001.log"
    )
    assert not result_remote._allocation_log(
        str(fake.folder), NUMBER, TITLE, str(fake.folder / "logs/%x-%j.log")
    )
    assert not result_remote._allocation_log(
        str(fake.folder), "32001", TITLE, str(fake.folder / "logs/%x-%A_%a.log")
    )
