"""Bounded job file operations shared by the runner and per-action SSH helpers."""

import base64
from pathlib import Path


def checked_root(request: dict) -> Path:
    root = Path(request["root"]).expanduser().resolve()
    if "archive" in root.parts:
        raise ValueError("不能在 archive 目录操作。")
    return root


def safe_file(root: Path, value: str) -> Path:
    path = Path(value)
    if path.is_absolute() or ".." in path.parts or "archive" in path.parts:
        raise ValueError("文件须位于任务目录内。")
    target = root / path
    if not target.resolve().is_relative_to(root.resolve()):
        raise ValueError("文件链接越过任务目录。")
    return target


def job_copy(request: dict) -> dict:
    root = checked_root(request)
    import hashlib
    import shutil

    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    if (root / "_chem_receipt.json").exists():
        return {"sealed": True}
    source_root = Path(request["source_root"]).expanduser().resolve()
    if "archive" in source_root.parts:
        raise ValueError("不能读取 archive。")
    source = safe_file(source_root, request["source"])
    target = safe_file(root, request["path"])
    target.parent.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    with source.open("rb") as input_stream, target.open("wb") as output_stream:
        shutil.copyfileobj(input_stream, output_stream, length=1048576)
    with target.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1048576), b""):
            digest.update(chunk)
    return {"size": target.stat().st_size, "sha256": digest.hexdigest()}


def job_fingerprint(request: dict) -> dict:
    root = checked_root(request)
    import hashlib

    source = safe_file(root, request["path"])
    before = source.stat()
    hasher = hashlib.sha256()
    with source.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1048576), b""):
            hasher.update(chunk)
    digest = hasher.hexdigest()
    after = source.stat()
    if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
        raise ValueError("File changed while hashing; wait for a stable output")
    return {"size": after.st_size, "sha256": digest}


def job_upload(request: dict) -> dict:
    root = checked_root(request)
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    target = safe_file(root, request["path"])
    # Upload only before the remote submission reservation, never alter live inputs.
    if (root / "_chem_receipt.json").exists():
        return {"sealed": True}
    target.parent.mkdir(parents=True, exist_ok=True)
    with target.open("wb" if request["offset"] == 0 else "r+b") as stream:
        stream.seek(request["offset"])
        stream.write(base64.b64decode(request["data"], validate=True))
    return {"written": True}


def job_read(request: dict) -> dict:
    root = checked_root(request)
    path = safe_file(root, request["path"])
    with path.open("rb") as stream:
        stream.seek(request.get("offset", 0))
        data = stream.read(min(request.get("length", 65536), 1048576))
    return {"data": base64.b64encode(data).decode(), "size": path.stat().st_size}


def job_files(request: dict) -> dict:
    root = checked_root(request)
    entries = []
    # Walk explicitly so archive is never traversed; resolve each file before returning.
    import fnmatch

    pending = [root]
    while pending:
        for path in pending.pop().iterdir():
            if path.name == "archive" or path.is_symlink():
                continue
            if path.is_dir():
                pending.append(path)
            elif path.is_file():
                relative = str(path.relative_to(root))
                if any(
                    fnmatch.fnmatchcase(relative, pattern) for pattern in request["patterns"]
                ):
                    entries.append({"path": relative, "size": path.stat().st_size})
    return {"files": entries}
