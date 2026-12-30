"""Write a submission receipt before invoking Slurm. Recovery never submits."""

import json
import os
from collections.abc import Callable
from pathlib import Path

if os.name != "nt":
    import pwd


def write_json(path: Path, value: dict) -> None:
    temporary = path.with_suffix(".tmp")
    with temporary.open("w") as stream:
        json.dump(value, stream)
        stream.flush()
        os.fsync(stream.fileno())
    temporary.replace(path)


def recover(root: Path, receipt: dict, run: Callable) -> dict:
    name = receipt["name"]
    ids = set()
    listing = run(["squeue", "-h", "-u", receipt["user"], "-n", name, "-o", "%i|%j"])
    if listing.returncode:
        return receipt
    for line in listing.stdout.splitlines():
        parts = line.strip().split("|")
        if (
            len(parts) == 2
            and parts[1] == name
            and parts[0].split("_", 1)[0].isdigit()
            and "." not in parts[0]
        ):
            ids.add(parts[0].split("_", 1)[0])
    accounting = run(
        [
            "sacct",
            "-n",
            "-P",
            "-S",
            receipt["since"],
            "--name",
            name,
            "-u",
            receipt["user"],
            "--format=JobID%100,JobName%80",
        ]
    )
    if accounting.returncode:
        return receipt
    for line in accounting.stdout.splitlines():
        parts = line.strip().split("|")
        if (
            len(parts) >= 2
            and parts[1] == name
            and parts[0].split("_", 1)[0].isdigit()
            and "." not in parts[0]
        ):
            ids.add(parts[0].split("_", 1)[0])
    if len(ids) == 1:
        receipt.update(status="submitted", scheduler_job_id=ids.pop())
        write_json(root / "_chem_receipt.json", receipt)
    return receipt


def submit(root: Path, request: dict, run: Callable) -> dict:
    import fcntl

    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (root / "_chem_submit.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        path = root / "_chem_receipt.json"
        if path.exists():
            receipt = json.loads(path.read_text())
            if receipt["digest"] != request["digest"]:
                raise ValueError("同一任务编号的输入已变化，不能重复提交。")
            if receipt.get("scheduler_job_id"):
                return receipt
            if receipt["status"] == "uncertain":
                return recover(root, receipt, run)
            # Quota retry requires a persisted completion-event release token.
            release = request.get("release")
            if not release or release in receipt.get("releases", []):
                return receipt
            if receipt["status"] != "quota_wait":
                return receipt
            receipt.setdefault("releases", []).append(release)
        else:
            from datetime import datetime, timedelta

            receipt = {
                "digest": request["digest"],
                "name": "chem-" + request["id"],
                "user": pwd.getpwuid(os.getuid()).pw_name,
                "since": (datetime.now() - timedelta(days=1)).strftime("%Y-%m-%d"),
                "releases": [],
            }
        receipt["status"] = "uncertain"
        write_json(path, receipt)
        result = run(["sbatch", "--parsable", "--chdir", str(root), str(root / "_chem_submit.sh")])
        job_id = result.stdout.strip().split(";")[0]
        if result.returncode == 0 and job_id.isdigit():
            receipt.update(status="submitted", scheduler_job_id=job_id)
        elif result.returncode != 0:
            error = (result.stderr or result.stdout)[-8000:]
            quota = any(
                word in error.lower()
                for word in ("qosmaxsubmit", "assocmaxsubmit", "job violates accounting/qos policy")
            )
            receipt.update(status="quota_wait" if quota else "rejected", error=error)
        write_json(path, receipt)
        return receipt
