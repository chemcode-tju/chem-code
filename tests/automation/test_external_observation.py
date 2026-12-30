"""Exercise the actual SSH helper against simulated controller and accounting output."""

import os
import subprocess
from pathlib import Path
from unittest.mock import Mock

import pytest

from chemistry_agent.compute.slurm import slurm_remote

SUBMIT = "2026-12-27T08:36:20"


def result(output: str = "", error: str = "") -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess([], int(bool(error)), output, error)


def controller(directory: Path, state: str = "RUNNING") -> str:
    return (
        "JobId=777 ArrayJobId=42 ArrayTaskId=3 JobName=test UserId=alice(1000) "
        f"JobState={state} ExitCode=0:0 SubmitTime={SUBMIT} "
        "Partition=gpu AllocNode:Sid=node:1 Account=lab "
        f"WorkDir={directory} StdOut={directory}/slurm.out"
    )


def allocation(
    folder: Path,
    *,
    job: str = "42_3",
    submit: str = SUBMIT,
    state: str = "COMPLETED",
    code: str = "0:0",
    owner: str = "alice",
    title: str = "",
) -> str:
    return f"{job}|cluster|{owner}|{submit}|{folder}|{state}|{code}|gpu|lab|{title}"


@pytest.mark.parametrize("legacy", [False, True])
def test_array_element_survives_controller_expiry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, legacy: bool
) -> None:
    directory = tmp_path / "势函数 run=2 T=300"
    config = result("   ClusterName = cluster\n")
    responses = [
        config,
        result(controller(directory)),
        config,
        result(error="Invalid job id"),
    ]
    if legacy:
        responses.append(result(error="sacct: unrecognized option '--array'"))
    responses.append(
        result(
            "\n".join(
                [
                    allocation(directory, job="42_2"),
                    allocation(directory, job="42_3.batch"),
                    allocation(directory, submit="2026-11-26T00:00:00"),
                    allocation(directory, owner="other"),
                    allocation(directory, title="" if legacy else "step|3"),
                ]
            )
        )
    )
    run = Mock(side_effect=responses)
    monkeypatch.setenv("SLURM_TIME_FORMAT", "relative")
    monkeypatch.setattr(slurm_remote.subprocess, "run", run)
    request = {"scheduler_job_id": "42_3"}
    before = slurm_remote.external_job(request)
    assert before["known"] and not before["terminal"]
    assert before["remote_directory"] == str(directory.resolve()) and before["queue"] == "gpu"
    after = slurm_remote.external_job({**request, "identity": before["identity"]})
    assert after["source"] == "sacct" and after["terminal"] and after["finished_ok"]
    assert after["identity"] == before["identity"]
    assert after["name"] == ("" if legacy else "step|3")
    accounting = []
    for call in run.call_args_list:
        argv = call.args[0]
        assert argv[0] in {"scontrol", "sacct"}
        assert call.kwargs["env"]["SLURM_TIME_FORMAT"] == "standard"
        assert call.kwargs["env"]["LC_ALL"] == "C"
        if argv[0] == "sacct":
            accounting.append("--array" in argv)
            assert argv[argv.index("-j") + 1] == "42_3" and "--local" in argv
            assert argv[argv.index("-S") + 1] == SUBMIT and "-D" in argv
    assert accounting == ([True, False] if legacy else [True])
    assert os.environ["SLURM_TIME_FORMAT"] == "relative" and not list(tmp_path.iterdir())


@pytest.mark.parametrize(
    "output",
    [
        result(),
        result(error="slurmdbd connection failed"),
        result("42_3|incomplete"),
        result(allocation(Path("/work"), job="42_3.batch")),
        result(allocation(Path("/work"), code="")),
        result(allocation(Path("/work"), state="")),
        result(allocation(Path("/work"), submit="today")),
        result(allocation(Path("/work")) + "\n" + allocation(Path("/other"))),
        subprocess.TimeoutExpired(["sacct"], 25),
    ],
)
def test_missing_or_ambiguous_evidence_is_not_a_terminal_result(
    monkeypatch: pytest.MonkeyPatch, output: object
) -> None:
    run = Mock(side_effect=[result("ClusterName = cluster"), result(error="expired"), output])
    monkeypatch.setattr(slurm_remote, "run", run)
    observed = slurm_remote.external_job({"scheduler_job_id": "42_3"})
    assert not observed["known"] and not observed["terminal"] and observed["sync_error"]
    assert not observed.get("finished_ok") and run.call_count == 3


def test_array_parent_never_infers_success_from_one_task(monkeypatch: pytest.MonkeyPatch) -> None:
    rows = allocation(Path("/work"), job="42") + "\n" + allocation(Path("/work"), state="RUNNING")
    run = Mock(side_effect=[result("ClusterName = cluster"), result(error="expired"), result(rows)])
    monkeypatch.setattr(slurm_remote, "run", run)
    observed = slurm_remote.external_job({"scheduler_job_id": "42"})
    assert not observed["known"] and not observed["terminal"]


def test_current_grouped_array_cannot_be_replaced_by_old_accounting(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    grouped = controller(tmp_path, "PENDING").replace("ArrayTaskId=3", "ArrayTaskId=0-31")
    run = Mock(side_effect=[result("ClusterName = cluster"), result(grouped)])
    monkeypatch.setattr(slurm_remote, "run", run)
    observed = slurm_remote.external_job({"scheduler_job_id": "42_3"})
    assert not observed["known"] and not observed["terminal"] and run.call_count == 2


@pytest.mark.parametrize(
    "state,code", [("CANCELLED by 1000", "0:0"), ("FAILED+", "1:0"), ("COMPLETED", "1:0")]
)
def test_terminal_is_not_success(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, state: str, code: str
) -> None:
    rows = allocation(tmp_path, state=state, code=code)
    run = Mock(side_effect=[result("ClusterName = cluster"), result(error="expired"), result(rows)])
    monkeypatch.setattr(slurm_remote, "run", run)
    observed = slurm_remote.external_job({"scheduler_job_id": "42_3"})
    assert observed["known"] and observed["terminal"] and not observed["finished_ok"]


def test_reused_number_or_conflicting_controller_state_cannot_be_cancelled(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    original = controller(tmp_path)
    config = result("ClusterName = cluster")
    run = Mock(
        side_effect=[
            config,
            result(original),
            config,
            result(original.replace(SUBMIT, "2026-12-28T01:00:00")),
            config,
            result(original + " JobState=COMPLETED"),
        ]
    )
    monkeypatch.setattr(slurm_remote, "run", run)
    request = {"scheduler_job_id": "42_3", "root": str(tmp_path)}
    first = slurm_remote.external_job(request)
    request.update(identity=first["identity"], action="cancel_external")
    assert not slurm_remote.dispatch(request)["cancel_requested"]
    assert not slurm_remote.dispatch(request)["cancel_requested"]
    assert {call.args[0][0] for call in run.call_args_list} == {"scontrol"}


@pytest.mark.parametrize("legacy", [True, False])
def test_builtin_job_rechecks_accounting_only_on_old_flag_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, legacy: bool
) -> None:
    (tmp_path / "_chem_receipt.json").write_text('{"status":"submitted","scheduler_job_id":"400"}')
    (tmp_path / "_chem_exit_code").write_text("0")
    reason = "sacct: unknown option '--array'" if legacy else "accounting unavailable"
    run = Mock(side_effect=[result(), result(error=reason), result("400|COMPLETED|0:0|")])
    monkeypatch.setattr(slurm_remote, "run", run)
    observed = slurm_remote.status(tmp_path)
    assert observed["terminal"] is legacy
    assert run.call_count == (3 if legacy else 2)
    if legacy:
        assert observed["finished_ok"] and "--array" not in run.call_args.args[0]
