"""Build a standalone stdlib script for one approved SSH operation.

The runner calls the same handlers directly. Only repository sources are inspected,
never request fields, user files or modules from the remote system.
"""

from __future__ import annotations

import ast
import symtable
from functools import cache
from pathlib import Path
from types import ModuleType

from chemistry_agent.compute.slurm import (
    queue_remote,
    result_reader,
    result_remote,
    slurm_files,
    slurm_observation,
    slurm_remote,
    slurm_submission,
)
from chemistry_agent.compute.ssh.ssh_cache import Program, program

MODULES = (
    slurm_observation, slurm_submission, slurm_files, result_reader, result_remote, slurm_remote,
)


@cache
def definitions(module: ModuleType) -> dict[str, str]:
    """Index individual top-level definitions, including decorators and original syntax."""
    text = Path(module.__file__).read_text(encoding="utf-8")
    lines = text.splitlines(keepends=True)
    parts = {}
    for node in ast.parse(text).body:
        start = node.lineno
        if isinstance(node, (ast.FunctionDef, ast.ClassDef)):
            name = node.name
            if node.decorator_list:
                start = node.decorator_list[0].lineno
        elif isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name):
            name = node.targets[0].id
        elif isinstance(node, ast.Import):
            for alias in node.names:
                parts[alias.name] = f"import {alias.name}"
            continue
        elif isinstance(node, ast.ImportFrom) and not node.module.startswith("chemistry_agent"):
            for alias in node.names:
                parts[alias.name] = f"from {node.module} import {alias.name}"
            continue
        else:
            continue
        parts[name] = "".join(lines[start - 1:node.end_lineno]).rstrip()
    return parts


def references(table: symtable.SymbolTable) -> set[str]:
    """Local variables named 'status' or 'submit' must never pull in sibling handlers."""
    names = {s.get_name() for s in table.get_symbols() if s.is_referenced() and s.is_global()}
    for child in table.get_children():
        names.update(references(child))
    return names


@cache
def helper_source(action: str, own_only: bool = False) -> str:
    """Bind the operation before reading stdin, so a read cannot dispatch a write."""
    modules = (queue_remote,) if action in queue_remote.QUEUE_HANDLERS else MODULES
    handlers = {**queue_remote.QUEUE_HANDLERS, **slurm_remote.SLURM_HANDLERS}
    if own_only:
        handlers["observe_external"] = slurm_remote.observe_own
    # A delegated monitor has one shared reader for both kinds of active job.
    actions = ("status", "observe_external") if action == "monitor" else (action,)
    if any(key not in handlers for key in actions):
        raise ValueError("Unknown remote operation")
    calls = {key: handlers[key].__name__ for key in actions}
    parts = {"pwd": "import pwd"}  # Conditional on the local OS, always present on Slurm.
    for module in modules:
        parts.update(definitions(module))
    script = ["from __future__ import annotations"]
    seen = set()

    def include(name: str) -> None:
        if name in seen or name not in parts:
            return
        seen.add(name)
        source = parts[name]
        for dependency in sorted(references(symtable.symtable(source, "<helper>", "exec"))):
            include(dependency)
        script.append(source)

    for name in ("json", "sys", *calls.values()):
        include(name)
    mapping = ", ".join(f"{key!r}: {name}" for key, name in calls.items())
    script.extend((
        "try:",
        "    request = json.load(sys.stdin)",
        f"    result = {{{mapping}}}[request['action']](request)",
        "except Exception as exc:",
        "    result = {'error': f'{type(exc).__name__}: {exc}'}",
        "print(json.dumps(result))",
    ))
    return "\n".join(script) + "\n"


@cache
def packed_helper(action: str, own_only: bool = False) -> Program:
    return program(helper_source(action, own_only))


def ssh_request(payload: dict) -> Program:
    action = payload["action"]
    if action == "monitor":
        raise ValueError("Delegated readers are not standalone requests")
    return packed_helper(action, payload.get("own_only") is True and action == "observe_external")
