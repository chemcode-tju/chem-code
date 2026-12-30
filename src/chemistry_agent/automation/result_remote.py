"""Read-only result selection. This standard-library module also runs inside the SSH helper."""

import base64
import errno
import fnmatch
import hashlib
import json
import math
import os
import re
import stat
import subprocess
from collections import deque
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import datetime, timedelta
from pathlib import PurePosixPath

if os.name != "nt":
    import pwd

RESULT_COUNT = 16
FRAME_COUNT = 48
FRAME_BYTES = 512 * 1024
RESULT_ARRAY = 1024
RESULT_FILE = 4 * 1024 * 1024
RESULT_BYTES = 12 * 1024 * 1024
LOG_TAIL = 256 * 1024
RESULT_ID = re.compile(r"[0-9]{1,32}(?:_[0-9]{1,32})?")
RESULT_TIME = "%Y-%m-%dT%H:%M:%S"
RESULT_FORMAT = (
    "--format=JobID%100,Cluster%128,User%128,Submit,Start,End,State%50,ExitCode,"
    "WorkDir%4096,JobName%256"
)
_RESULT_PRIVATE = re.compile(
    r"secret|password|passwd|token|credential|apikey|api[-_ ]key|private[-_ ]key|keychain|"
    r"(?:^|[_. -])(?:archive|auth|oauth|cookies?|keys?|private|settings|config|login|env|"
    r"id_rsa|id_ed25519|ssh|known_hosts|authorized_keys|license|inputs?|file_inputs|"
    r"potcar|pseudopotentials?|node_modules|site-packages|venv|backup|cache)(?:$|[_. -])",
    re.I,
)
_RESULT_FORMATS = set(
    ".csv .tsv .json .jsonl .ndjson .txt .dat .data .log .out .err .stdout .stderr .ener .xvg "
    ".png .jpg .jpeg .webp .tif .tiff .pdf .md .markdown .xlsx .npy .npz .h5 .hdf5 .parquet "
    ".xyz .extxyz .cif .pdb .gro .vasp .poscar .contcar .mol .mol2 .sdf .res .cell .traj "
    ".xsf .dump .lammpstrj".split()
)
_RESULT_LOGS = set("outcar oszicar log.lammps stdout stderr".split())
_RESULT_NAMES = _RESULT_LOGS | {"contcar", "doscar", "eigenval", "vasprun.xml"}
_RESULT_FOLDERS = re.compile(
    r"(?:outputs?|results?|reports?|figures?|plots?|metrics?|logs?|analysis|training|"
    r"train|validation|eval|structures?|paths?|step|run)(?:[._ -]\w+)?|[0-9]{1,4}",
    re.I,
)
_SCHEDULER_LOG = re.compile(
    r"(?:slurm|job)[_.-]([0-9]+(?:_[0-9]+)?)\.(?:log|out|err|stdout|stderr|txt)", re.I
)


def _result_component(value: str, pattern: bool = False) -> bool:
    return bool(
        value
        and value == value.strip()
        and not value.startswith((".", "~", "_dependency", "_job_inputs", "__"))
        and not _RESULT_PRIVATE.search(value)
        and not value.casefold().endswith((".pem", ".key", ".p12", ".env", ".db", ".sqlite"))
        and re.fullmatch(r"[\w.()+ ?*-]+" if pattern else r"[\w.()+ -]+", value)
        and (
            not value.casefold().startswith("_chem_")
            or re.fullmatch(r"_chem_std(?:out|err)[0-9_*?]*\.txt", value)
        )
    )


def validate_patterns(patterns: list[str] | tuple[str, ...]) -> tuple[str, ...]:
    """A wildcard may select a basename, never a directory or a hidden/internal file."""
    if not isinstance(patterns, (list, tuple)) or len(patterns) > 16:
        raise ValueError("最多指定 16 个结果文件模式。")
    for pattern in patterns:
        if not isinstance(pattern, str) or not 1 <= len(pattern) <= 240 or "**" in pattern:
            raise ValueError("结果文件模式须为 1 到 240 个字符，不支持递归通配符。")
        parts = pattern.split("/")
        if (
            len(parts) > 4
            or not all(_result_component(name) for name in parts[:-1])
            or not _result_component(parts[-1], True)
        ):
            raise ValueError("请使用作业内的安全相对路径，仅文件名可含 * 和 ?。")
    return tuple(dict.fromkeys(patterns))


def _result_rank(name: str, patterns: tuple | list) -> int:
    parent, _, leaf = name.rpartition("/")
    for index, pattern in enumerate(patterns):
        folder, _, basename = pattern.rpartition("/")
        if folder == parent and fnmatch.fnmatchcase(leaf, basename):
            return index
    return len(patterns)


def _scoped_log(path: str, number: str) -> bool:
    """A custom output must end in the entire allocation ID, including the array index."""
    parts = path.split("/")
    return bool(
        len(path) <= 240
        and len(parts) <= 4
        and all(_result_component(part) for part in parts)
        and RESULT_ID.fullmatch(number)
        and re.search(
            r"(?:^|[.-]|(?<!\d)_)" + re.escape(number) + r"\.(?:out|err|log|stdout|stderr)$",
            parts[-1],
            re.I,
        )
    )


def _allocation_log(root: str, number: str, name: str, value: str) -> str:
    """Allow a literal absolute path or a job-specific Slurm basename template."""
    prefix = root.rstrip("/") + "/"
    if not isinstance(value, str) or not value.startswith(prefix):
        return ""
    folder, slash, leaf = value[len(prefix) :].rpartition("/")
    if "%x" in leaf:
        if not isinstance(name, str) or not _result_component(name):
            return ""
        leaf = leaf.replace("%x", name)
    path = folder + slash + leaf.replace("%A_%a" if "_" in number else "%j", number)
    return path if _scoped_log(path, number) else ""


def follow_logs(observed: dict) -> list[str]:
    """Pin only a controller observation or an exact, own-account accounting record."""
    identity = observed.get("identity") or {}
    root = identity.get("remote_directory")
    number = identity.get("scheduler_job_id")
    if (
        not isinstance(root, str)
        or PurePosixPath(root).anchor != "/"
        or any(p == ".." or p.casefold() == "archive" for p in PurePosixPath(root).parts)
        or not isinstance(number, str)
        or not RESULT_ID.fullmatch(number)
    ):
        return []
    if observed.get("source") != "scontrol" and not (
        observed.get("source") == "sacct"
        and observed.get("known")
        and observed.get("verified_user")
        and observed["verified_user"] == identity.get("user")
        and all(observed.get(key) == value for key, value in identity.items())
    ):
        return []
    logs = []
    for channel in ("stdout", "stderr"):
        path = _allocation_log(root, number, observed.get("name", ""), observed.get(channel, ""))
        if path and path not in logs:
            logs.append(path)
    return logs


def _pinned_log(name: str, job: dict) -> bool:
    return (
        "follow_success" in job
        and name in job.get("scheduler_logs", ())
        and _scoped_log(name, job["id"])
    )


def result_allowed(name: str, patterns: tuple, job: dict, shared: bool) -> bool:
    """Use the same immutable selection rules before opening and after transfer."""
    if not isinstance(name, str) or len(name) > 240:
        return False
    parts = name.split("/")
    if len(parts) > 4 or not all(_result_component(part) for part in parts):
        return False
    leaf = parts[-1].casefold()
    if leaf not in _RESULT_NAMES and PurePosixPath(leaf).suffix not in _RESULT_FORMATS:
        return False
    desired = patterns or job.get("preferred", ())
    if _pinned_log(name, job):
        return not patterns or _result_rank(name, patterns) < len(patterns)
    if _result_rank(name, desired) == len(desired):
        if patterns or not all(_RESULT_FOLDERS.fullmatch(p) for p in parts[:-1]):
            return False
    identifiers = {job["id"], *job.get("tasks", {})}
    if shared:
        match = re.fullmatch(r"slurm-([0-9]+(?:_[0-9]+)?)\.(?:out|err)", name)
        return bool(match and match[1] in identifiers)
    if re.match(r"^(?:slurm|job)[_.-]?\d", leaf):
        match = _SCHEDULER_LOG.fullmatch(leaf)
        return bool(match and match[1] in identifiers)
    if leaf.startswith("_chem_"):
        if not job.get("attempt") or len(parts) != 1:
            return False
        match = re.fullmatch(r"_chem_std(?:out|err)(_[0-9]+)?\.txt", leaf)
        return bool(match and (not match[1] or job["id"] + match[1] in identifiers))
    return True


def result_log(name: str) -> bool:
    return PurePosixPath(name).name.casefold() in _RESULT_LOGS or bool(
        re.search(
            r"\.(?:out|err|log|stdout|stderr|jsonl|ndjson|ener)$|(?:std(?:out|err)|log|train|error)[_0-9]*\.txt$",
            name,
            re.I,
        )
    )


class _ResultIssue(Exception):
    """A stable public reason code; never expose scheduler output or paths."""


def _result_stamp(value: str) -> datetime:
    try:
        return datetime.strptime(value, RESULT_TIME)
    except ValueError as exc:
        raise _ResultIssue("accounting") from exc


def _result_root(job: dict, home: str) -> PurePosixPath:
    value = job["directory"]
    if not isinstance(value, str) or not value.isprintable() or "|" in value or "\\" in value:
        raise _ResultIssue("directory")
    own = PurePosixPath(home)
    root = PurePosixPath(value)
    attempt = job.get("attempt")
    if attempt and not root.is_absolute():
        # Native submissions use expanduser().resolve() relative to the SSH process.
        # Keep '..' and links visible to the checks below. The scheduler's absolute
        # WorkDir and the matching UUID receipt must still independently agree.
        if value.startswith("~/"):
            root = own.joinpath(*root.parts[1:])
        elif not value.startswith("~"):
            root = PurePosixPath(os.getcwd()) / root
    if (
        root.anchor != "/"
        or len(root.parts) < 4
        or root == own
        or root in own.parents
        or root.name.casefold() == job["user"].casefold()
        or any(
            _RESULT_PRIVATE.search(p)
            for p in (root.relative_to(own).parts if own in root.parents else (root.name,))
        )
        or root.parent == own
        and root.name.casefold() in {"documents", "desktop", "downloads"}
        or root.parts[1].casefold() in {"etc", "dev", "sys", "proc", "run", "system", "usr", "bin"}
        or any(part.casefold() == "archive" or part == ".." for part in root.parts)
    ):
        raise _ResultIssue("directory")
    hidden = any(part.startswith(".") for part in root.parts)
    if hidden and not (attempt and root == own / ".chem-agent" / "jobs" / attempt):
        raise _ResultIssue("directory")
    if attempt and (
        not re.fullmatch(r"[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}", attempt)
        or root.name != attempt
    ):
        raise _ResultIssue("identity")
    return root


def _result_rows(process: subprocess.CompletedProcess, pinned: dict | None = None) -> list:
    if process.returncode or len(process.stdout) > 4 * 1024 * 1024:
        raise _ResultIssue("accounting")
    records = []
    for line in process.stdout.splitlines():
        if not line.strip():
            continue
        parts = line.split("|", -1 if pinned else 9)
        if pinned:
            if len(parts) != 12:
                raise _ResultIssue("accounting")
            if parts[0].strip() == pinned["id"]:
                logs = {_allocation_log(parts[8], parts[0], parts[9], path) for path in parts[10:]}
                if logs - {""} != set(pinned["scheduler_logs"]):
                    raise _ResultIssue("identity")
            parts = parts[:10]
        parts = [part.strip() for part in parts]
        if len(parts) != 10:
            raise _ResultIssue("accounting")
        parts[-1] = parts[-1].removesuffix("|")
        records.append(tuple(parts))
    return records


def _result_active(job: dict, root: PurePosixPath, run: Callable, terminal: set) -> bool:
    """A cached terminal state cannot win against a still-active allocation or reused ID."""
    query = run(
        [
            "squeue",
            "--local",
            "-ahr",
            "-u",
            job["user"],
            "-t",
            "all",
            "-o",
            "\x1f".join(("%i", "%u", "%T", "%Z")),
        ]
    )
    if query.returncode or len(query.stdout) > 4 * 1024 * 1024:
        raise _ResultIssue("active")
    shared = False
    for line in query.stdout.splitlines():
        fields = line.strip().split("\x1f", 3)
        if len(fields) != 4:
            raise _ResultIssue("active")
        number, user, state, directory = fields
        if user != job["user"] or state in terminal:
            continue
        parent = job["id"].split("_", 1)[0]
        if number in {parent, job["id"]} or number.startswith((job["id"] + "_", parent + "_[")):
            raise _ResultIssue("active")
        peer = PurePosixPath(directory)
        if not peer.is_absolute() or peer == root or root in peer.parents:
            shared = True
    return shared


def _result_window(
    job: dict, root: PurePosixPath, run: Callable, account: Callable, terminal: set
) -> tuple:
    profile = pwd.getpwuid(os.getuid())
    if (
        not RESULT_ID.fullmatch(job["id"])
        or job["user"] != profile.pw_name
        or job["state"] not in terminal
    ):
        raise _ResultIssue("identity")
    config = run(["scontrol", "show", "config"])
    cluster = re.search(r"(?m)^[ \t]*ClusterName[ \t]*=[ \t]*(\S+)", config.stdout)
    if config.returncode or not cluster:
        raise _ResultIssue("accounting")
    native = bool(job.get("attempt"))
    if not native:
        if job["cluster"] != cluster[1] or job.get("tasks"):
            raise _ResultIssue("identity")
        _result_stamp(job["submitted"])
    shared = _result_active(job, root, run, terminal)
    command = ["sacct", "-X", "-D", "--local", "-u", job["user"], "-n", "-P", RESULT_FORMAT]
    allocation = command.copy()
    pinned = job if job.get("history") and job.get("scheduler_logs") else None
    if pinned:
        allocation[-1] += ",StdOut%4096,StdErr%4096"
    allocation.extend(["-j", job["id"]])
    if not native:
        allocation.extend(["-S", job["submitted"]])
    records = set(_result_rows(account(allocation), pinned))
    if not records:
        raise _ResultIssue("accounting")
    tasks = job.get("tasks", {})
    if len(tasks) > RESULT_ARRAY:
        raise _ResultIssue("array")
    expected = set(tasks) or {job["id"]}
    states, starts, ends, seen = set(), [], [], set()
    selected = set()
    for row in records:
        number, site, user, submitted, start, end, state, code, directory, name = row
        if number not in expected and not number.startswith(job["id"] + "_"):
            peer = PurePosixPath(directory)
            if not peer.is_absolute() or peer == root or root in peer.parents:
                shared = True
            continue
        if (
            number not in expected
            or number in seen
            or (number != job["id"] and not re.fullmatch(job["id"] + r"_[0-9]+", number))
            or site != cluster[1]
            or user != profile.pw_name
            or PurePosixPath(directory) != root
            or (native and name != "chem-" + job["attempt"])
            or (not native and submitted != job["submitted"])
        ):
            raise _ResultIssue("identity")
        match = re.fullmatch(r"([A-Z_]+)\+?(?: by \d+)?", state)
        if not match or match[1] not in terminal or not re.fullmatch(r"\d+:\d+", code):
            raise _ResultIssue("accounting")
        if tasks and tasks[number] != [match[1], code]:
            raise _ResultIssue("identity")
        if "exit_code" in job and job["exit_code"] != code:
            raise _ResultIssue("identity")
        if "follow_success" in job and job["follow_success"] != (
            match[1] == "COMPLETED" and code == "0:0"
        ):
            raise _ResultIssue("identity")
        start, end = _result_stamp(start), _result_stamp(end)
        if not _result_stamp(submitted) <= start <= end:
            raise _ResultIssue("accounting")
        seen.add(number)
        selected.add(row)
        states.add(match[1])
        starts.append(start)
        ends.append(end)
    if seen != expected:
        raise _ResultIssue("accounting")
    if job["state"] not in states:
        raise _ResultIssue("identity")
    start, end = min(starts), max(ends) + timedelta(seconds=1)
    scope = "shared" if shared else ""
    if not shared:
        # Include the target itself as a positive control. Unknown or overlapping
        # workdirs restrict collection to job-specific Slurm logs and their receipts.
        try:
            peers = _result_rows(
                account(
                    command + ["-S", start.strftime(RESULT_TIME), "-E", end.strftime(RESULT_TIME)]
                )
            )
        except (_ResultIssue, OSError, subprocess.SubprocessError):
            scope = "accounting"
        else:
            if not selected.issubset(set(peers)):
                scope = "accounting"
            for peer in peers:
                if peer in selected:
                    continue
                if peer[0] in expected:
                    raise _ResultIssue("identity")
                folder = PurePosixPath(peer[8])
                if not folder.is_absolute() or folder == root or root in folder.parents:
                    scope = "shared"
    return int(start.timestamp() * 1e9), int(end.timestamp() * 1e9), scope


@contextmanager
def _result_folder(parent: int, parts: tuple) -> Iterator[int]:
    """Each lookup is relative to a pinned directory. No symlink is followed."""
    descriptor = os.dup(parent)
    try:
        for name in parts:
            if name.casefold() == "archive" or name in {"..", "."}:
                raise _ResultIssue("directory")
            child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=descriptor)
            os.close(descriptor)
            descriptor = child
        yield descriptor
    finally:
        os.close(descriptor)


def _result_version(info: os.stat_result) -> tuple:
    return info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns, info.st_size


def _result_read(directory: int, leaf: str, expected: os.stat_result, count: int) -> bytes:
    def check(current: os.stat_result) -> None:
        if (
            not stat.S_ISREG(current.st_mode)
            or current.st_nlink != 1
            or current.st_uid != os.getuid()
            or _result_version(current) != _result_version(expected)
        ):
            raise _ResultIssue("changed")

    check(os.stat(leaf, dir_fd=directory, follow_symlinks=False))
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(leaf, flags, dir_fd=directory), "rb") as reader:
        check(os.fstat(reader.fileno()))
        reader.seek(expected.st_size - count)
        data = reader.read(count)
        check(os.fstat(reader.fileno()))
    check(os.stat(leaf, dir_fd=directory, follow_symlinks=False))
    if len(data) != count:
        raise _ResultIssue("changed")
    return data


def _result_receipt(descriptor: int, job: dict) -> None:
    if not job.get("attempt"):
        return
    try:
        name = "_chem_receipt.json"
        info = os.stat(name, dir_fd=descriptor, follow_symlinks=False)
        if not 0 < info.st_size <= 65536:
            raise ValueError
        receipt = json.loads(_result_read(descriptor, name, info, info.st_size))
        if (
            receipt["name"] != "chem-" + job["attempt"]
            or receipt["scheduler_job_id"] != job["id"]
            or receipt["user"] != job["user"]
            or receipt["status"] != "submitted"
            or not re.fullmatch("[0-9a-f]{64}", job["digest"])
            or receipt["digest"] != job["digest"]
        ):
            raise ValueError
    except (KeyError, TypeError, ValueError, OSError, RecursionError, _ResultIssue) as exc:
        raise _ResultIssue("receipt") from exc


def _result_candidates(
    descriptor: int, job: dict, patterns: tuple, window: tuple, notes: set
) -> list:
    start, end, scope = window
    shared = bool(scope)
    root = os.fstat(descriptor)
    if root.st_uid != os.getuid():
        raise _ResultIssue("directory")
    preferred = patterns or job.get("preferred", ())
    folders = {tuple(pattern.split("/")[:-1]) for pattern in preferred}
    # Only traverse the exact parents of controller-pinned, job-specific log files.
    pinned = {
        tuple(path.split("/")[:-1])
        for path in job.get("scheduler_logs", ())
        if _pinned_log(path, job) and result_allowed(path, patterns, job, shared)
    }
    pending = deque([()])
    remaining, directories = 2048, 1
    candidates = []
    while pending and remaining:
        parent = pending.popleft()
        with _result_folder(descriptor, parent) as folder, os.scandir(folder) as children:
            for child in children:
                if not remaining:
                    notes.add("limited")
                    break
                remaining -= 1
                if not _result_component(child.name):
                    continue
                parts = (*parent, child.name)
                name = "/".join(parts)
                if len(name) > 240:
                    continue
                try:
                    info = child.stat(follow_symlinks=False)
                except OSError:
                    continue
                if info.st_uid != root.st_uid or info.st_dev != root.st_dev:
                    continue
                if stat.S_ISDIR(info.st_mode):
                    confirmed = any(path[: len(parts)] == parts for path in pinned)
                    if shared and not confirmed:
                        continue
                    requested = confirmed or any(path[: len(parts)] == parts for path in folders)
                    allowed = requested or (
                        not patterns and all(_RESULT_FOLDERS.fullmatch(p) for p in parts)
                    )
                    if allowed and len(parts) <= 3 and directories < 48:
                        if requested:
                            pending.appendleft(parts)
                        else:
                            pending.append(parts)
                        directories += 1
                    elif allowed:
                        notes.add("limited")
                    continue
                if (
                    not stat.S_ISREG(info.st_mode)
                    or info.st_nlink != 1
                    or not info.st_size
                    or not start <= info.st_mtime_ns < end
                    or not start <= info.st_ctime_ns < end
                    or not result_allowed(name, patterns, job, shared)
                ):
                    continue
                count = min(info.st_size, LOG_TAIL) if result_log(name) else info.st_size
                if count > RESULT_FILE:
                    notes.add("large")
                    continue
                priority = (
                    0
                    if _pinned_log(name, job)
                    or _SCHEDULER_LOG.fullmatch(child.name)
                    or child.name.startswith("_chem_")
                    else 1
                )
                if child.name.casefold() in {
                    "outcar",
                    "oszicar",
                    "contcar",
                    "log.lammps",
                    "metrics.csv",
                    "metrics.json",
                    "train.log",
                    "summary.json",
                }:
                    priority = 0
                rank = _result_rank(name, preferred)
                candidates.append(((rank, priority), -info.st_mtime_ns, name, info, count))
    if pending:
        notes.add("limited")
    return sorted(candidates)


def frame_targets(job: dict, name: str, data: bytes, truncated: bool) -> dict:
    """Recognize finished frame attempts named by this array element's own log.

    Never use arbitrary paths printed by a worker. Construct fixed receipt paths from
    numeric frame IDs and require the matching start and completion in that order.
    """
    if "_" not in job["id"] or not _pinned_log(name, job):
        return {}
    prefix = "starting " + job["directory"].rstrip("/") + "/"
    starts, targets = {}, {}
    if truncated:
        data = data.partition(b"\n")[2]
    for line in data.decode("utf-8", errors="replace").splitlines():
        if line.startswith(prefix):
            parts = re.fullmatch(
                r"((?:production/)?frames/([0-9]{1,8}))/([a-zA-Z0-9_-]{1,40})", line[len(prefix) :]
            )
            if parts and _result_component(parts[3]):
                starts[parts[2]] = (parts[1], parts[3])
        elif event := re.fullmatch(r"([0-9]{1,8}) (completed\s*|failed(?: .*)?)", line):
            if target := starts.pop(event[1], None):
                folder, tag = target
                suffix = (
                    "accepted.json" if event[2].startswith("completed") else f"{tag}/result.json"
                )
                targets[f"{folder}/{suffix}"] = tag
    return targets


def frame_matches(job: dict, path: str, tag: str, data: bytes) -> bool:
    """Recheck the embedded allocation and frame identity on both ends of the transfer."""
    if not 0 < len(data) <= FRAME_BYTES:
        return False
    # This specific sibling is added to the target set only after the associated
    # failed result.json passed its allocation checks. Require a complete, short log.
    if path.endswith("/stderr"):
        return len(data) <= LOG_TAIL and b"\0" not in data
    try:
        record = json.loads(data)
        parent, task = job["id"].split("_")
        failed = path.endswith("/result.json")
        frame = PurePosixPath(path).parents[int(failed)].name
        if not (
            isinstance(record, dict)
            and record.get("array_job") == parent
            and record.get("task") == task
            and record.get("tag") == tag
            and type(record.get("index")) is int
            and record["index"] == int(frame)
            and type(record.get("exit_code")) is int
        ):
            return False
        if failed:
            return record.get("status") == "failed" and abs(record["exit_code"]) <= 65535
        return bool(
            record.get("status") == "completed"
            and record["exit_code"] == 0
            and type(record.get("review")) is bool
            and type(record.get("scf_steps")) is int
            and 0 < record["scf_steps"] < 10**7
            and type(record.get("REF_energy")) in (int, float)
            and math.isfinite(record["REF_energy"])
            and isinstance(record.get("REF_forces"), list)
            and 0 < len(record["REF_forces"]) < 20000
            and all(
                isinstance(vector, list)
                and len(vector) == 3
                and all(
                    type(f) in (int, float) and math.isfinite(f) and abs(f) < 1e100 for f in vector
                )
                for vector in record["REF_forces"]
            )
        )
    except (ValueError, RecursionError, OverflowError):
        return False


def _frame_data(descriptor: int, name: str, window: tuple) -> bytes:
    """Open one bounded, allocation-scoped frame file without following links."""
    start, end, _ = window
    path = PurePosixPath(name)
    with _result_folder(descriptor, path.parent.parts) as parent:
        info = os.stat(path.name, dir_fd=parent, follow_symlinks=False)
        if (
            info.st_size > FRAME_BYTES
            or (not info.st_size and path.name != "stderr")
            or not start <= info.st_mtime_ns < end
            or not start <= info.st_ctime_ns < end
            or info.st_dev != os.fstat(descriptor).st_dev
        ):
            raise _ResultIssue("changed")
        return _result_read(parent, path.name, info, info.st_size)


def _result_sensitive(data: bytes) -> bool:
    return bool(
        re.search(
            rb"-----BEGIN [ A-Z]*PRIVATE KEY-----|(?:api[_-]?key|password|passwd|token|"
            rb"secret(?:_access)?(?:_key)?|authorization|aws_access_key_id)[\x22'\t ]*[:=][\t ]*\S",
            data,
            re.I,
        )
    )


def _result_file(name: str, size: int, data: bytes) -> dict:
    return {
        "path": name,
        "size": size,
        "truncated": len(data) < size,
        "data": base64.b64encode(data).decode("ascii"),
        "sha256": hashlib.sha256(data).hexdigest(),
    }


def _result_collect(descriptor: int, job: dict, patterns: tuple, window: tuple) -> dict:
    _result_receipt(descriptor, job)
    notes = {"shared"} if window[2] else set()
    files, budget = [], RESULT_BYTES
    targets = {}
    candidates = _result_candidates(descriptor, job, patterns, window, notes)
    for _, _, name, info, count in candidates:
        if len(files) >= RESULT_COUNT:
            notes.add("limited")
            break
        if count > budget:
            notes.add("limited")
            continue
        path = PurePosixPath(name)
        try:
            with _result_folder(descriptor, path.parent.parts) as parent:
                data = _result_read(parent, path.name, info, count)
        except (OSError, _ResultIssue):
            notes.add("changed")
            continue
        budget -= len(data)
        if _result_sensitive(data):
            notes.add("sensitive")
            continue
        truncated = count < info.st_size
        if truncated:
            notes.add("tail")
        files.append(_result_file(name, info.st_size, data))
        if not patterns:
            targets.update(frame_targets(job, name, data, truncated))
    pending_frames = deque(targets.items())
    for _ in range(FRAME_COUNT):
        if not pending_frames:
            break
        name, tag = pending_frames.popleft()
        if budget <= 0:
            notes.add("limited")
            break
        issue = "stderr" if name.endswith("/stderr") else "frame"
        try:
            data = _frame_data(descriptor, name, window)
        except (OSError, _ResultIssue):
            notes.add(issue)
            continue
        if not data:
            continue
        if len(data) > budget:
            notes.add("limited")
            continue
        budget -= len(data)
        if not frame_matches(job, name, tag, data):
            notes.add(issue)
            continue
        if _result_sensitive(data):
            notes.add("sensitive")
            continue
        entry = _result_file(name, len(data), data)
        if name.endswith(("/accepted.json", "/result.json")):
            # The verified log and receipt agree on the exact attempt. Do not
            # search another tag or send any structure bytes to the client.
            folder = PurePosixPath(name).parents[int(name.endswith("/result.json"))]
            try:
                raw = _frame_data(descriptor, f"{folder}/{tag}/POSCAR", window)
            except (OSError, _ResultIssue):
                pass
            else:
                if raw and not _result_sensitive(raw):
                    entry["structure_sha256"] = hashlib.sha256(raw).hexdigest()
        files.append(entry)
        if name.endswith("/result.json"):
            pending_frames.append((name.removesuffix("result.json") + "stderr", tag))
    if pending_frames:
        notes.add("limited")
    if not files:
        if window[2] == "accounting":
            return {"status": "accounting"}
        status = next(
            (issue for issue in ("changed", "shared", "large", "sensitive") if issue in notes),
            "empty",
        )
        return {"status": status}
    return {"status": "ok", "job": job, "files": files, "notes": sorted(notes)}


def remote_results(request: dict, run: Callable, account: Callable, terminal: set) -> dict:
    """One self-contained operation. The scheduler, not a file-browser request, defines scope."""
    try:
        if request.get("root") != "." or set(request) - {
            "action",
            "alias",
            "root",
            "patterns",
            "job",
        }:
            raise _ResultIssue("directory")
        job = request["job"]
        patterns = validate_patterns(request["patterns"])
        validate_patterns(job.get("preferred", ()))
        root = _result_root(job, pwd.getpwuid(os.getuid()).pw_dir)
        window = _result_window(job, root, run, account, terminal)
        start = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
        try:
            with _result_folder(start, root.parts[1:]) as descriptor:
                initial = os.fstat(descriptor)
                result = _result_collect(descriptor, job, patterns, window)
                with _result_folder(start, root.parts[1:]) as current:
                    if not os.path.samestat(os.fstat(current), initial):
                        raise _ResultIssue("changed")
                return result
        except OSError as exc:
            # NFS can lag accounting. Only a verified workdir gets the queue's
            # bounded retries. Permission, link and receipt failures stay closed.
            if exc.errno in {errno.ENOENT, errno.ESTALE, errno.ETIMEDOUT, errno.EIO, errno.EAGAIN}:
                raise _ResultIssue("filesystem") from exc
            raise
        finally:
            os.close(start)
    except _ResultIssue as exc:
        return {"status": str(exc)}
    except subprocess.SubprocessError:
        return {"status": "accounting"}
    except OSError:
        return {"status": "directory"}
    except (AttributeError, KeyError, TypeError, ValueError, OverflowError):
        return {"status": "invalid"}
