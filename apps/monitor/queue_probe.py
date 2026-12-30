"""Read the current account's Slurm records over SSH, with no remote installation."""

from __future__ import annotations

import json
import os
import pwd
import re
import subprocess
import sys

# Configuration
history_minutes = 30
timeout_seconds = 15
max_recent = 200

JOB_ID = re.compile(r"[0-9]{1,32}(?:[_+][0-9]{1,32})?")
STAMP = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}")
TERMINAL = frozenset(
    "COMPLETED CANCELLED FAILED TIMEOUT OUT_OF_MEMORY NODE_FAIL BOOT_FAIL DEADLINE "
    "PREEMPTED REVOKED".split()
)


def query(command: list[str]) -> str:
    """Keep timestamps independent of the login shell's Slurm display preferences."""
    return subprocess.run(
        command,
        env=dict(os.environ, LC_ALL="C", SLURM_TIME_FORMAT="standard"),
        capture_output=True,
        check=True,
        timeout=timeout_seconds,
        encoding="utf-8",
        errors="replace",
    ).stdout


def active_jobs(owner: str) -> list[dict[str, str]]:
    fields = ("id", "user", "state", "submitted", "elapsed", "partition", "reason", "name")
    output = query(
        [
            "squeue",
            "--local",
            "-ahr",
            "-u",
            owner,
            "-t",
            "all",
            "-o",
            "\x1f".join(("%i", "%u", "%T", "%V", "%M", "%P", "%r", "%j")),
        ]
    )
    jobs = []
    for line in output.split("\n"):
        if not line.strip():
            continue
        parts = [part.strip() for part in line.split("\x1f", len(fields) - 1)]
        if len(parts) != len(fields):
            raise ValueError("incomplete queue response")
        row = dict(zip(fields, parts))  # noqa: B905 - already checked, supports remote Python 3.9
        if row.pop("user") != owner:
            continue
        if not JOB_ID.fullmatch(row["id"]) or not row["state"] or not row["submitted"]:
            raise ValueError("unrecognized allocation")
        if row["state"] not in TERMINAL:
            jobs.append(row)
    return jobs


def accounting_rows(owner: str, query_range: list[str]) -> list[dict[str, str]]:
    """Return confirmed allocations, scoped to the logged-in user on this cluster."""
    command = [
        "sacct",
        "-X",
        "-n",
        "-P",
        "--local",
        "--duplicates",
        "-u",
        owner,
        *query_range,
        "-E",
        "now",
        "--format=JobID%100,User%128,State%50,Submit,End,ExitCode,Elapsed,Partition%128,JobName%160",
    ]
    try:
        output = query(["sacct", "--array", *command[1:]])
    except subprocess.CalledProcessError as exc:
        if not re.search(r"(unrecognized|unknown|invalid) option[^\n]*--array", exc.stderr or ""):
            raise
        output = query(command)
    fields = (
        "id",
        "user",
        "state",
        "submitted",
        "ended",
        "exitCode",
        "elapsed",
        "partition",
        "name",
    )
    jobs = {}
    ambiguous = set()
    for line in output.split("\n"):
        if not line.strip():
            continue
        parts = [part.strip() for part in line.split("|", len(fields) - 1)]
        if len(parts) != len(fields):
            raise ValueError("incomplete accounting response")
        row = dict(zip(fields, parts))  # noqa: B905
        if row.pop("user") != owner or not JOB_ID.fullmatch(row["id"]):
            continue
        key = row["id"], row["submitted"]
        state = re.fullmatch(r"([A-Z_]+)\+?(?: by [0-9]+)?", row["state"])
        if (
            not state
            or state[1] not in TERMINAL
            or not STAMP.fullmatch(row["submitted"])
            or not STAMP.fullmatch(row["ended"])
            or not re.fullmatch(r"[0-9]+:[0-9]+", row["exitCode"])
        ):
            ambiguous.add(key)
            continue
        row["state"] = state[1]
        if key in jobs and jobs[key] != row:
            ambiguous.add(key)
        jobs[key] = row
    for key in ambiguous:
        jobs.pop(key, None)
    return sorted(jobs.values(), key=lambda job: job["ended"], reverse=True)


def recent_jobs(owner: str) -> list[dict[str, str]]:
    """Account for short allocations between queue samples and preserve array members."""
    minutes = min(7 * 1440, max(history_minutes, int(os.getenv("CHEM_LOOKBACK", "30"))))
    return accounting_rows(owner, ["-S", f"now-{minutes}minutes"])[:max_recent]


def contains_id(rows: list[dict[str, str]], job_id: str) -> bool:
    return any(row["id"] == job_id or row["id"].startswith(f"{job_id}_") for row in rows)


def watched_jobs(
    owner: str, active: list[dict[str, str]], recent: list[dict[str, str]]
) -> list[dict[str, str]]:
    """A busy cluster or long sleep can hide a registered job outside the summary window."""
    # Even a fresh 200-job summary can contain only the *newer* allocation
    # for a reused ID. Recheck exact batch IDs in one --jobs call per host.
    batch = set(os.getenv("CHEM_BATCH_IDS", "").split(","))
    requested = set(os.getenv("CHEM_WATCH_IDS", "").split(",")) | batch
    missing = {
        job_id
        for job_id in requested
        if JOB_ID.fullmatch(job_id)
        and not contains_id(active, job_id)
        and (job_id in batch or not contains_id(recent, job_id))
    }
    if not missing:
        return []
    # Selecting job IDs explicitly lets sacct look up older records. No paths,
    # titles, instructions, or other local project metadata are sent over SSH.
    rows = accounting_rows(owner, ["--jobs", ",".join(sorted(missing))])
    return [row for row in rows if row["id"] in missing or row["id"].split("_", 1)[0] in missing]


def sample() -> dict:
    owner = pwd.getpwuid(os.getuid()).pw_name
    try:
        jobs = active_jobs(owner)
    except (OSError, ValueError, subprocess.SubprocessError):
        return {"error": "queue"}
    result = {"account": owner, "jobs": jobs}
    try:
        result["recent"] = recent_jobs(owner)
    except (OSError, ValueError, subprocess.SubprocessError):
        result["accountingUnavailable"] = True
    else:
        batch = set(os.getenv("CHEM_BATCH_IDS", "").split(","))
        # A batch never falls back to the summary if its explicit lookup is
        # unavailable, incomplete or disagrees with an active allocation.
        result["recent"] = [row for row in result["recent"] if row["id"] not in batch]
        try:
            result["recent"].extend(watched_jobs(owner, jobs, result["recent"]))
        except (OSError, ValueError, subprocess.SubprocessError):
            result["lookupUnavailable"] = True
    return result


if __name__ == "__main__":
    # Both tray clients use the same cached script. Only IDs and a time range vary.
    options = json.load(sys.stdin)
    for key in ("CHEM_LOOKBACK", "CHEM_WATCH_IDS", "CHEM_BATCH_IDS"):
        if key in options:
            os.environ[key] = str(options[key])
    print(json.dumps(sample()))
