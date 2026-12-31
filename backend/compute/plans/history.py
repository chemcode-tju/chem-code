"""Read preserved platform records without handing them to the current executor."""

from collections.abc import Iterator


def prior_attempts(state: dict) -> Iterator[dict]:
    """Read saved receipts without mixing their identities with the current attempt."""
    for entry in state.get("attempts", []):
        if isinstance(entry, dict) and isinstance(entry.get("state"), dict):
            yield entry["state"]


def is_read_only(plan: dict) -> bool:
    """A historical engine node or receipt makes the whole dependency graph read-only.

    Generic Slurm records also contain a job snapshot. Its ID belongs to the current
    executor when the same attempt carries a generic_job_id. Do not parse old IDs
    as UUIDs just to decide whether a record can be displayed.
    """
    if plan.get("imported") or any(node.get("kind") == "vasp" for node in plan.get("nodes", [])):
        return True
    for state in plan.get("runtime", {}).values():
        for attempt in [state, *prior_attempts(state)]:
            if attempt.get("generic_job_id"):
                continue
            job = attempt.get("job")
            if attempt.get("job_id") or (isinstance(job, dict) and job.get("id")):
                return True
    return False
