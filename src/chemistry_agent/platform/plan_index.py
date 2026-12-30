"""One compact, read-only projection for the log, workflow monitors and user attention."""

import json
import math
from functools import lru_cache
from itertools import product
from pathlib import Path
from stat import S_ISREG


def finite(value: object) -> float | int | None:
    if type(value) is int and value.bit_length() <= 53:
        return value
    if type(value) is float and math.isfinite(value):
        return value
    return None


def evidence(job: dict) -> dict:
    """Never derive convergence from scheduler success or compare unlike force definitions."""
    science = job.get("science") or {}
    results = job.get("results") if isinstance(job.get("results"), dict) else {}
    run = results.get("run_status") or {}
    summary = job.get("summary") if isinstance(job.get("summary"), dict) else {}
    values = {
        "energy_ev": finite((results.get("total_energies") or {}).get("energy_extrapolated")),
        "free_force": finite(summary.get("max_free_force_ev_per_angstrom")),
        "electronic": run.get("electronic_converged"),
        "ionic": run.get("ionic_converged") if (finite(run.get("nsw")) or 0) > 0 else None,
    }
    for key in ("electronic", "ionic"):
        if not isinstance(values[key], bool):
            values[key] = None
    if science.get("kind") == "neb":
        values.update(
            neb_status=science.get("status"),
            neb_force=finite(science.get("force")),
            neb_target=finite(science.get("target")),
        )
    return {key: value for key, value in values.items() if value is not None}


def step_observation(job: dict | None) -> dict:
    """Expose only the selected execution's provenance and measured values."""
    if not isinstance(job, dict):
        return {}
    values = evidence(job)
    science = job.get("science") or {}
    if science.get("kind") == "neb" and finite(science.get("step")) is not None:
        values["neb_step"] = science["step"]
    return {
        "job_id": job.get("id"),
        "host": job.get("host"),
        "scheduler_id": job.get("scheduler_job_id"),
        "scheduler": job.get("scheduler_state"),
        "evidence": values,
    }


_JOB_FIELDS = (
    "id",
    "host",
    "scheduler_job_id",
    "scheduler_state",
    "origin",
    "identity",
    "user",
    "terminal",
    "finished_ok",
    "completed_at",
    "remote_directory",
    "name",
    "checked_at",
    "paused",
    "status",
    "science",
)


@lru_cache(maxsize=1024)
def indexed_plan(path: Path, signature: tuple[int, int, int, int]) -> dict:
    """Drop scripts, file contents, histories and snapshots before retaining a revision."""
    plan = json.loads(path.read_text())
    nodes, runtime = [], {}
    for node in plan["nodes"]:
        key = node["id"]
        state = (plan.get("runtime") or {}).get(key, {})
        job = state.get("job") or {}
        outputs = state.get("outputs")
        files = outputs.get("files") if isinstance(outputs, dict) else None
        published = ()
        if node.get("kind") == "analysis" and isinstance(files, list):
            published = tuple(name for name in files[:512] if isinstance(name, str))
        nodes.append(
            {
                "id": key,
                "title": node.get("title") or key,
                "parent_task": node.get("parent_task"),
                "kind": node.get("kind"),
                "host": job.get("host")
                or (node.get("job") or {}).get("host")
                or node.get("execution_host"),
            }
        )
        runtime[key] = {
            "status": state.get("status"),
            "generic_job_id": state.get("generic_job_id"),
            "published": published,
            "finished_at": state.get("completed_at"),
            "monitor_host": (job.get("monitor") or {}).get("host"),
            "polled_at": state.get("polled_at"),
            "accepted_jobs": state.get("accepted_jobs") or [],
            "job": {name: job[name] for name in _JOB_FIELDS if name in job},
            "evidence": evidence(job),
        }
    return {
        "id": plan["id"],
        "title": plan.get("title") or plan["id"],
        "revision": plan.get("revision"),
        "status": plan["status"],
        "updated_at": plan.get("updated_at") or plan.get("created_at") or "",
        "nodes": nodes,
        "runtime": runtime,
        "task_agents": frozenset(plan.get("task_agents") or {}),
    }


def load_indexed_plan(path: Path) -> dict | None:
    stat = path.lstat()
    if not S_ISREG(stat.st_mode) or path.parent.is_symlink() or path.parent.parent.is_symlink():
        return None
    return indexed_plan(path, (stat.st_ino, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_size))


def plan_view_path(root: Path, session: str, identifier: str) -> Path:
    """Resolve a GET only. Executors and edits must continue to use plans exclusively."""
    live = root / session / "plans" / f"{identifier}.json"
    snapshot = root / session / "history_plans" / live.name
    if (
        not live.exists()
        and not snapshot.parent.parent.is_symlink()
        and not snapshot.parent.is_symlink()
        and not snapshot.is_symlink()
        and snapshot.is_file()
    ):
        return snapshot
    return live


def read_plans(
    root: Path,
    sessions: dict[str, str],
    *,
    include_history: bool = False,
) -> tuple[list[dict], int]:
    records = []
    unreadable = 0
    kinds = ("plans", "history_plans") if include_history else ("plans",)
    for (session, title), kind in product(sessions.items(), kinds):
        directory = root / session / kind
        if not directory.is_dir() or directory.is_symlink() or directory.parent.is_symlink():
            continue
        for path in directory.glob("*.json"):
            try:
                if kind == "history_plans" and (directory.parent / "plans" / path.name).exists():
                    continue
                plan = load_indexed_plan(path)
                if not plan:
                    continue
            except FileNotFoundError:
                continue
            except (OSError, ValueError, KeyError, TypeError, AttributeError):
                unreadable += 1
                continue
            records.append(
                {
                    **plan,
                    **({"imported": True} if kind == "history_plans" else {}),
                    "session_id": session,
                    "session_title": title,
                }
            )
    return sorted(records, key=lambda p: str(p.get("updated_at") or ""), reverse=True), unreadable
