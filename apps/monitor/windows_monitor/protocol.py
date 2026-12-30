"""Select complete, current Slurm facts eligible for a desktop verification request."""

from __future__ import annotations

import re
from collections import Counter, defaultdict
from pathlib import Path
from uuid import UUID

from chemistry_agent.compute.slurm.slurm_observation import TERMINAL_STATES
from chemistry_agent.monitoring.continuation_snapshot import (
    HOST,
    JOB,
    clean,
    epoch,
    matches,
    read_object,
    rows,
)

STAMP = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d")
EXIT = re.compile(r"\d+:\d+")
GROUP_FIELDS = ("batch_id", "batch_size", "batch_attempt", "report_after")


def valid_id(value: object) -> bool:
    try:
        return isinstance(value, str) and str(UUID(value)) == value
    except ValueError:
        return False


def valid_entry(item: dict) -> bool:
    if not valid_id(item.get("key")) or item.get("source") not in ("follow", "plan", "batch"):
        return False
    for field in ("host", "alias", "job_id", "submitted", "name", "user"):
        if not isinstance(item.get(field), str):
            return False
    if not HOST.fullmatch(item["host"]) or not HOST.fullmatch(item["alias"]):
        return False
    if not JOB.fullmatch(item["job_id"]) or type(item.get("on_failure")) is not bool:
        return False
    for field in ("resume_at", "report_after", "batch_attempt"):
        value = item.get(field, 0)
        if type(value) is not int or not 0 <= value <= 253402300799:
            return False
    if item["source"] == "batch":
        size = item.get("batch_size")
        if not valid_id(item.get("batch_id")) or type(size) is not int or not 1 <= size <= 4096:
            return False
        if item["name"] or not item["submitted"]:
            return False
    elif any(field in item for field in GROUP_FIELDS):
        return False
    if item["submitted"]:
        return bool(item["user"] and STAMP.fullmatch(item["submitted"]))
    return (
        item["source"] == "plan" and item["name"].startswith("chem-") and valid_id(item["name"][5:])
    )


def manifest(folder: Path, now: float) -> tuple[list[dict], str]:
    """Conflicting keys invalidate every affected group, never just the bad member."""
    data = read_object(folder, "manifest.json")
    entries = data.get("entries")
    if (
        data.get("version") != 1
        or not isinstance(entries, list)
        or len(entries) > 4096
        or not 0 < epoch(data.get("updated")) <= now + 60
    ):
        exists = (folder / "manifest.json").exists()
        return [], "清单不可用，请打开 Chem Code 更新" if exists else ""
    keys = Counter(
        item["key"] for item in entries if isinstance(item, dict) and valid_id(item.get("key"))
    )
    groups = defaultdict(list)
    invalid = set()
    accepted = []
    for item in entries:
        if not isinstance(item, dict) or not valid_entry(item) or keys[item["key"]] != 1:
            if isinstance(item, dict) and valid_id(item.get("batch_id")):
                invalid.add(item["batch_id"])
        elif item["source"] == "batch":
            groups[item["batch_id"]].append(item)
        else:
            accepted.append(item)
    for identifier, members in groups.items():
        first = members[0]
        common = ("host", "alias", "user", "batch_size", "batch_attempt", "report_after")
        if (
            identifier not in invalid
            and len(members) == first["batch_size"]
            and len({item["job_id"] for item in members}) == len(members)
            and all(item.get(k) == first.get(k) for k in common for item in members)
        ):
            accepted.extend(members)
    return accepted, "部分接续记录不一致，已跳过" if len(accepted) != len(entries) else ""


def valid_rows(items: object, *, finished: bool = False) -> bool:
    return (
        isinstance(items, list)
        and len(rows(items)) == len(items)
        and all(
            all(isinstance(value, str) for value in job.values())
            and STAMP.fullmatch(job["submitted"])
            and (
                not finished
                or (
                    job["state"] in TERMINAL_STATES
                    and STAMP.fullmatch(job.get("ended", ""))
                    and EXIT.fullmatch(job.get("exitCode", ""))
                )
            )
            for job in items
        )
    )


def observed(previous: dict, alias: str, sample: dict, now: float) -> dict:
    """Only this poll's accounting can confirm a completion. A missing job must wait."""
    if previous.get("alias") != alias:
        previous = {}
    account = clean(sample.get("account"))
    jobs = sample.get("jobs")
    if not account or not valid_rows(jobs):
        error = sample.get("error")
        if error not in ("queue", "timeout"):
            error = "connection"
        return {**previous, "alias": alias, "error": error, "attempt": now, "confirmed": []}
    if account != previous.get("account"):
        previous = {}
    recent = sample.get("recent")
    accounting = valid_rows(recent, finished=True) and not sample.get("accountingUnavailable")
    ended = recent if accounting else []
    missing = {
        (job["id"], job["submitted"]): job
        for key in ("unconfirmed", "jobs")
        for job in rows(previous.get(key))
    }
    for job in [*jobs, *ended]:
        missing.pop((job["id"], job["submitted"]), None)
    return {
        "account": account,
        "alias": alias,
        "checked": now,
        "attempt": now,
        "jobs": jobs,
        "running": sum(job["state"] == "RUNNING" for job in jobs),
        "pending": sum(job["state"] == "PENDING" for job in jobs),
        "accounting": accounting,
        "accounted": now if accounting else previous.get("accounted", 0),
        "lookup_error": bool(sample.get("lookupUnavailable")),
        "cache_hit": bool(sample.get("cache_hit")),
        "recent": ended[:200],
        "confirmed": ended[200:],
        "unconfirmed": list(missing.values())[-200:],
    }


def confirmed(entries: list[dict], records: dict[str, dict], now: float) -> list[dict]:
    """Do not merge evidence across refreshes, accounts or attempts of a batch."""
    ready = []
    batches = defaultdict(list)
    for item in entries:
        record = records.get(item["host"], {})
        if (
            not record.get("accounting")
            or record.get("error")
            or not -5 <= now - epoch(record.get("checked")) <= 55
            or max(item.get("resume_at", 0), item.get("report_after", 0)) > now
            or (record.get("lookup_error") and item["source"] == "batch")
        ):
            continue
        if any(
            row["id"] == item["job_id"]
            or not item["submitted"]
            and row["id"].startswith(item["job_id"] + "_")
            for row in record["jobs"]
        ):
            continue
        facts = [
            row for row in record["recent"] + record["confirmed"] if matches(item, record, row)
        ]
        if not facts:
            continue
        if item["source"] == "batch":
            batch = batches[item["batch_id"]]
            batch.append(item)
            if len(batch) == item["batch_size"]:
                ready.extend(batch)
        elif item["on_failure"] or all(
            row["state"] == "COMPLETED" and row["exitCode"] == "0:0" for row in facts
        ):
            ready.append(item)
    return ready
