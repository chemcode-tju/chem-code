"""No real SSH, scheduler, login registry or production desktop during these tests."""

from __future__ import annotations

import os
from contextlib import nullcontext
from pathlib import Path
from uuid import uuid4

import pytest

from chemistry_agent.compute.ssh.ssh_profiles import write_private
from chemistry_agent.monitoring.continuation_snapshot import (
    read_object,
    windows_lease,
    worker_locked,
    write_object,
)
from chemistry_agent.windows_monitor import probe, service
from chemistry_agent.windows_monitor.ledger import WakeLedger
from chemistry_agent.windows_monitor.protocol import confirmed, manifest, observed

NOW = 1780000000
STAMP = "2026-05-28T07:06:00"


@pytest.fixture
def folder(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    local = tmp_path.resolve()
    monkeypatch.setenv("LOCALAPPDATA", str(local))
    path = local / "Chem Code/Workspace/monitor-assistant"
    path.mkdir(parents=True, mode=0o700)
    return path


def batch() -> list[dict]:
    group = str(uuid4())
    return [
        {
            "host": "nd3",
            "alias": "cluster",
            "user": "alice",
            "submitted": STAMP,
            "key": str(uuid4()),
            "job_id": job,
            "name": "",
            "project": "研究",
            "source": "batch",
            "batch_id": group,
            "batch_attempt": 0,
            "batch_size": 2,
            "on_failure": True,
            "resume_at": 0,
            "report_after": NOW,
        }
        for job in ("42_1", "42_2")
    ]


def job(number: str, state: str = "COMPLETED") -> dict:
    return {
        "id": number,
        "submitted": STAMP,
        "state": state,
        "ended": "2026-05-28T07:42:00",
        "exitCode": "0:0" if state == "COMPLETED" else "1:0",
    }


def sample(jobs: list[dict], recent: list[dict]) -> dict:
    return {"account": "alice", "jobs": jobs, "recent": recent}


def publish(folder: Path, entries: list[dict]) -> None:
    write_object(folder, "manifest.json", {"version": 1, "updated": NOW, "entries": entries})


def test_groups_never_combine_stale_or_live_evidence(folder: Path) -> None:
    entries = batch()
    publish(folder, entries)
    assert manifest(folder, NOW) == (entries, "")
    first, second = job("42_1"), job("42_2", "FAILED")
    active = job("42_2", "RUNNING")
    row = observed({}, "cluster", sample([active], [first, second]), NOW)
    assert not confirmed(entries, {"nd3": row}, NOW)
    row = observed(row, "cluster", sample([], [second]), NOW)
    assert not confirmed(entries, {"nd3": row}, NOW)
    complete = observed(row, "cluster", sample([], [first, second]), NOW)
    assert confirmed(entries, {"nd3": complete}, NOW) == entries
    assert not confirmed(entries, {"nd3": complete}, NOW - 1)
    assert not confirmed(entries, {"nd3": complete}, NOW + 60)
    for change in (
        {"alias": "other"},
        {"account": "bob"},
        {"accounting": False},
        {"lookup_error": True},
    ):
        assert not confirmed(entries, {"nd3": complete | change}, NOW)
    offline = observed(complete, "cluster", {"error": "timeout"}, NOW + 1)
    assert not confirmed(entries, {"nd3": offline}, NOW + 1)
    for update in (
        {"submitted": "2026-05-28T07:06:01"},
        {"ended": "Unknown"},
        {"exitCode": ""},
    ):
        record = observed(row, "cluster", sample([], [first | update, second]), NOW)
        assert not confirmed(entries, {"nd3": record}, NOW)


def test_missing_job_is_not_an_exit_and_follow_requires_failure_opt_in() -> None:
    entry = batch()[0]
    entry.update(source="follow", on_failure=False)
    record = observed({}, "cluster", sample([job("42_1", "RUNNING")], []), NOW)
    record = observed(record, "cluster", sample([], []), NOW + 1)
    assert len(record["unconfirmed"]) == 1 and not confirmed([entry], {"nd3": record}, NOW + 1)
    record = observed(record, "cluster", sample([], [job("42_1", "TIMEOUT")]), NOW + 2)
    assert not record["unconfirmed"] and not confirmed([entry], {"nd3": record}, NOW + 2)
    entry["on_failure"] = True
    assert confirmed([entry], {"nd3": record}, NOW + 2) == [entry]


def test_native_array_needs_matching_attempt_and_all_children() -> None:
    entry = batch()[0]
    entry.update(source="plan", name=f"chem-{uuid4()}", submitted="", job_id="42")
    completed = job("42_1") | {"name": entry["name"]}
    record = observed({}, "cluster", sample([job("42_2", "PENDING")], [completed]), NOW)
    assert not confirmed([entry], {"nd3": record}, NOW)
    record = observed(record, "cluster", sample([], [completed]), NOW)
    assert confirmed([entry], {"nd3": record}, NOW) == [entry]
    entry["name"] = f"chem-{uuid4()}"
    assert not confirmed([entry], {"nd3": record}, NOW)


def test_invalid_manifest_cannot_shrink_a_batch(folder: Path) -> None:
    first, second = batch()
    for change in (
        {"key": first["key"]},
        {"host": "nd2"},
        {"alias": "other"},
        {"user": "bob"},
        {"report_after": NOW + 1},
        {"batch_size": True},
        {"batch_attempt": 2},
        {"job_id": "42_1"},
        {"job_id": "42;echo"},
        {"submitted": ""},
    ):
        publish(folder, [first, second | change])
        assert not manifest(folder, NOW)[0]
    publish(folder, [first])
    assert not manifest(folder, NOW)[0]


def test_lease_partial_ack_backoff_heartbeat_restart_and_retry(folder: Path) -> None:
    entries = batch()
    ledger = WakeLedger(folder)
    assert ledger.begin(entries, NOW)
    ledger = WakeLedger(folder)
    assert not ledger.begin(entries, NOW + 1)
    request = read_object(folder, "wake-request.json")
    ack = {
        "version": 1,
        "received": NOW + 2,
        "keys": request["keys"][:1],
        "nonce": request["nonce"],
    }
    write_object(folder, "wake-ack.json", ack | {"nonce": str(uuid4())})
    assert not ledger.check(NOW + 2)
    write_object(folder, "wake-ack.json", ack)
    assert ledger.check(NOW + 3) and ledger.failed
    assert not ledger.begin(entries, NOW + 50)
    assert ledger.begin(entries, NOW + 65)
    request = read_object(folder, "wake-request.json")
    write_object(
        folder,
        "wake-busy.json",
        {
            "version": 1,
            "nonce": request["nonce"],
            "updated": NOW + 150,
        },
    )
    assert not ledger.check(NOW + 161)
    assert ledger.check(NOW + 200)
    assert ledger.begin(entries, NOW + 400)
    assert ledger.check(NOW + 500)
    assert not ledger.begin(entries, NOW + 1000)
    ledger.retry()
    assert ledger.begin(entries, NOW + 1000)
    request = read_object(folder, "wake-request.json")
    write_object(
        folder,
        "wake-ack.json",
        {
            "version": 1,
            "nonce": request["nonce"],
            "keys": request["keys"],
            "received": NOW + 1010,
        },
    )
    assert ledger.check(NOW + 1011)
    ledger = WakeLedger(folder)
    ledger.retry()
    assert not ledger.begin(entries, NOW + 5000)
    assert ledger.begin([e | {"batch_attempt": 1} for e in entries], NOW + 5000)


def test_broken_state_does_not_wake(folder: Path) -> None:
    write_object(folder, "wake-state.json", {"bad": 1})
    ledger = WakeLedger(folder)
    assert ledger.problem and not ledger.begin(batch(), NOW)
    assert not (folder / "wake-request.json").exists()


@pytest.mark.parametrize(
    "constraint", ["desktop", "pause", "disabled", "remapped", "removed", "active"]
)
def test_service_rechecks_after_sampling(
    folder: Path,
    monkeypatch: pytest.MonkeyPatch,
    constraint: str,
) -> None:
    root = folder.parent
    launched = []
    configs = root / "platform/environments/registry.json"
    server = {"id": "nd3", "transport": "ssh", "ssh_alias": "cluster", "name": "server"}
    write_private(configs, {"environments": [server]})
    entries = batch()
    publish(folder, entries)
    monkeypatch.setattr(service, "windows_lease", lambda _: nullcontext(constraint != "desktop"))
    monkeypatch.setattr(service, "launch_desktop", lambda **kwargs: launched.append(kwargs))
    monkeypatch.setattr(probe, "query", lambda *_: sample([], [job("42_1"), job("42_2")]))
    monitor = service.Monitor(root)
    try:
        monitor.configure("host", "nd3")
        if constraint == "pause":
            monitor.configure("pause")
        if constraint == "disabled":
            monitor.configure("wake")
        if constraint == "remapped":
            write_private(configs, {"environments": [server | {"ssh_alias": "other"}]})
        if constraint == "removed":
            publish(folder, [])
        for future in monitor.queries.values():
            future.result(timeout=4)
        monitor.tick()
        assert launched == ([{"wake": True}] if constraint == "active" else [])
        if launched:
            monitor.refresh()
            for future in monitor.queries.values():
                future.result(timeout=4)
            monitor.tick()
            assert len(launched) == 1
    finally:
        monitor.close()
    assert not read_object(folder, "snapshot.json")["running"]


@pytest.mark.skipif(os.name != "nt", reason="native Windows file locking and DACL")
def test_native_lock_and_private_files(folder: Path, tmp_path: Path) -> None:
    lock = folder / "worker.lock"
    assert not worker_locked(folder)
    with windows_lease(lock) as first:
        assert first and worker_locked(folder)
        with windows_lease(lock) as second:
            assert not second
    assert not worker_locked(folder)
    write_object(folder, "snapshot.json", {"中文": True})
    assert read_object(folder, "snapshot.json") == {"中文": True}
    other = tmp_path / "other"
    os.link(folder / "snapshot.json", other)
    assert not read_object(folder, "snapshot.json")
    assert other.exists()


@pytest.mark.skipif(os.name != "nt", reason="isolated per-user Windows test registry")
def test_login_in_temporary_key(monkeypatch: pytest.MonkeyPatch) -> None:
    import winreg

    from chemistry_agent.windows_monitor import login

    key = rf"Software\ChemCode-Test-{uuid4()}"
    monkeypatch.setattr(login, "RUN_KEY", key)
    try:
        assert not login.current()
        login.set_login(True)
        assert (
            login.current() == login.command()
            and "chemistry_agent.windows_monitor" in login.current()
        )
        login.set_login(False)
        assert not login.current()
    finally:
        winreg.DeleteKey(winreg.HKEY_CURRENT_USER, key)
