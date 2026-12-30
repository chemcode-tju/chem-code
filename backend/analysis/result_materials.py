"""Publish one job's immutable inputs, derived CSV/PNG and versioned project records."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import TYPE_CHECKING
from uuid import UUID, uuid4, uuid5

from chemistry_agent.analysis import result_store
from chemistry_agent.analysis.label_analysis import analyze_labels
from chemistry_agent.analysis.result_analysis import Analysis, analyze_files
from chemistry_agent.analysis.result_fetch import FetchedFile, FetchResult
from chemistry_agent.projects.library import _directory, _safe_file
from chemistry_agent.storage.attachments import text_preview
from chemistry_agent.storage.local_files import create_child, remove_child
from chemistry_agent.storage.store import Store, utc_now

if TYPE_CHECKING:
    from chemistry_agent.analysis.result_policy import CollectionPolicy


@dataclass(frozen=True)
class Snapshot:
    key: str
    name: str
    path: str
    size: int
    original: int
    truncated: bool
    derived: bool
    digest: str
    excerpt: str | None


@dataclass(frozen=True)
class Publication:
    snapshots: list[Snapshot]
    summary: str
    evidence: str
    files: int
    derived: int


def source(item: dict) -> str:
    return f"{item['host']} #{item['job_id']}"


def analyze(result: FetchResult, *, successful: bool = True) -> Analysis:
    receipts = [(i, f.path, f.data) for i, f in enumerate(result.files, 1) if f.label_frame]
    if receipts:
        return analyze_labels(receipts, partial=result.partial or not successful)
    # Keep the exact fetched tail as an attachment. An incomplete first line is
    # not a measurement; replace it by a blank line to preserve excerpt line numbers.
    files = []
    for entry in result.files:
        raw = entry.data
        if entry.truncated:
            raw = b"\n" + raw.partition(b"\n")[2]
        files.append((entry.path, raw))
    analysis = analyze_files(files)
    if not any(file.truncated for file in result.files):
        if not successful:
            facts = json.loads(analysis.evidence)
            facts["partial"] = True
            return Analysis(
                analysis.summary, json.dumps(facts, ensure_ascii=False), analysis.artifacts
            )
        return analysis
    facts = json.loads(analysis.evidence)
    facts.update(
        partial=True,
        tail_sources=[index for index, file in enumerate(result.files, 1) if file.truncated],
    )
    summary = analysis.summary
    summary += "\n\n标为日志末尾的文件，行号按保存的片段计算。"
    return Analysis(summary, json.dumps(facts, ensure_ascii=False), analysis.artifacts)


def _snapshot(
    directory: int | Path, file: FetchedFile, label: str, derived: bool, created: list[str]
) -> Snapshot:
    leaf = PurePosixPath(file.path).name
    if file.label_frame:
        frame = PurePosixPath(file.path).parents[int(leaf != "accepted.json")].name
        leaf = f"frame-{frame}-{leaf}" + (".txt" if leaf == "stderr" else "")
    if not _safe_file({"name": leaf, "size": len(file.data)}):
        raise ValueError("Unsupported result file")
    suffix = PurePosixPath(leaf).suffix[:20]
    if len((label + leaf).encode()) > 245:
        leaf = (
            leaf.encode()[: max(10, 240 - len((label + suffix).encode()))].decode(
                "utf-8", errors="ignore"
            )
            + suffix
        )
    name = label + leaf
    if not _safe_file({"name": name, "size": len(file.data)}):
        raise ValueError("Unsupported result file name")
    key = str(uuid4())
    descriptor = create_child(directory, key)
    created.append(key)
    with os.fdopen(descriptor, "wb") as target:
        target.write(file.data)
    return Snapshot(
        key,
        name,
        file.path,
        len(file.data),
        file.size,
        file.truncated,
        derived,
        hashlib.sha256(file.data).hexdigest(),
        text_preview(file.data[:80000]),
    )


def _stage(
    folder: Path, item: dict, result: FetchResult, created: list[str],
    batch: Analysis | None = None,
) -> Publication:
    analysis = batch or analyze(result, successful=bool(item["success"]))
    identifier = "batch" if batch else item["job_id"]
    prefix = f"{item['host']}-{identifier}-{item['key'][:8]}-"
    files = list(result.files)
    generated = [FetchedFile(path, raw, len(raw)) for path, raw in analysis.artifacts]
    with _directory(folder, create=True) as directory:
        snapshots = [
            _snapshot(directory, file, f"{prefix}{index:02}-", index > len(files), created)
            for index, file in enumerate(files + generated, 1)
        ]
    if batch:
        return Publication(
            snapshots, batch.summary, batch.evidence, len(files), len(generated)
        )
    lines = [f"**{source(item)}** · Slurm `{item['state']}`"]
    if not item["success"]:
        lines.append("本次执行未通过作业检查，下面可能只有部分结果。")
    lines.extend(["", analysis.summary, "", "## 来源文件", ""])
    for index, file in enumerate(files, 1):
        note = f"{file.size:,} 字节"
        if file.truncated:
            note = f"日志末尾 {len(file.data):,} 字节，原文件 {note}"
        label = file.path.replace("`", "ˋ")
        lines.append(f"{index}. `{label}` · {note}")
    lines.extend(["", *result.notes])
    return Publication(
        snapshots, "\n".join(lines).strip(), analysis.evidence, len(files), len(generated)
    )


@asynccontextmanager
async def staged(
    store: Store, item: dict, result: FetchResult, *, batch: Analysis | None = None
) -> AsyncIterator[Publication]:
    """Write private files off the event loop. Roll back only our own uncommitted bytes."""
    created: list[str] = []
    task = asyncio.create_task(
        asyncio.to_thread(_stage, store.attachment_dir, item, result, created, batch)
    )
    try:
        yield await asyncio.shield(task)
    except BaseException:
        await asyncio.gather(task, return_exceptions=True)
        if created:
            async with store.lock:
                committed = await store._one("SELECT 1 FROM attachments WHERE id=?", (created[0],))
            if not committed:
                with _directory(store.attachment_dir) as root:
                    for key in created:
                        try:
                            remove_child(root, key)
                        except FileNotFoundError:
                            pass
        raise


async def save_files(store: Store, item: dict, publication: Publication) -> None:
    """Attach to this project's materials, without inserting an upload into anyone's chat."""
    stamp = utc_now()
    for file in publication.snapshots:
        await store.db.execute(
            "INSERT INTO attachments(id,owner_id,name,size,content,on_disk,excerpt) "
            "VALUES(?,NULL,?,?,X'',1,?)",
            (file.key, file.name, file.size, file.excerpt),
        )
        await store.db.execute(
            "INSERT INTO project_space_files(project_id,file_id,name,sha256,created_at) "
            "VALUES(?,?,?,?,?)",
            (item["project_id"], file.key, file.name, file.digest, stamp),
        )
        await result_store.tag(
            store,
            item,
            file.key,
            path=file.path,
            derived=file.derived,
            truncated=file.truncated,
            size=file.original,
        )


async def record(store: Store, item: dict, kind: str, title: str, body: str) -> str:
    """Append a version to the machine record, never supersede a human edit."""
    project = item["project_id"]
    key = f"note:{uuid5(UUID(item['key']), kind)}"
    rows = await store._one(
        "SELECT n.id,n.revision,n.body,m.system_revision FROM project_space_notes n "
        "JOIN result_materials m ON m.project_id=n.project_id AND m.item_id=n.id "
        "WHERE n.project_id=? AND m.collection_key=? AND n.kind=? ORDER BY n.rowid DESC LIMIT 1",
        (project, item["key"], kind),
    )
    revision = 1
    if rows and rows["revision"] == rows["system_revision"]:
        if rows["body"] == body:
            return rows["id"]
        key = rows["id"]
        revision = rows["revision"] + 1
    elif rows:
        key = f"note:{uuid4()}"
        title += " · 补充"
    await store.db.execute(
        "INSERT INTO project_space_notes(project_id,id,revision,kind,title,body,updated_at,"
        "session_id,run_id) VALUES(?,?,?,?,?,?,?,?,NULL)",
        (project, key, revision, kind, title, body, utc_now(), item["session_id"]),
    )
    if revision == 1:
        await result_store.tag(store, item, key, derived=True, revision=1)
    else:
        await store.db.execute(
            "UPDATE result_materials SET system_revision=? WHERE project_id=? AND item_id=?",
            (revision, project, key),
        )
    return key


def first_metric(evidence: str) -> str:
    facts = json.loads(evidence) if evidence else {}
    if labels := facts.get("labeling"):
        flagged = len(labels["flagged_for_review"])
        failures = len(labels.get("failed_frames", []))
        issue = f" · 失败 {failures} 帧" if failures else ""
        return f"参考标签 {labels['accepted_frames']} 帧{issue} · 需复核 {flagged} 帧"
    first = next(iter(facts.get("series", [])), None)
    output = []
    if first:
        name = " ".join(str(first[key]) for key in ("split", "metric") if first.get(key))
        output.append(f"{name} 末值 {first['last'][1]} {first.get('unit', '')}".strip())
    latest_scf = {}
    for signal in facts.get("signals", []):
        if signal.get("marker") not in ("SCF 未收敛标记", "SCF 收敛标记"):
            continue
        source = signal["source"]
        if source not in latest_scf or latest_scf[source]["line"] < signal["line"]:
            latest_scf[source] = signal
    for source, signal in latest_scf.items():
        if signal["marker"] == "SCF 未收敛标记":
            output.append(f"来源 {source} 第 {signal['line']} 行有 SCF 未收敛标记")
            break
    return " · ".join(output)


async def progress(store: Store, item: dict, detail: str, evidence: str = "") -> None:
    sections = [f"Slurm {item['state']}", detail, first_metric(evidence)]
    if item["success"]:
        sections.append("科学收敛待核对")
    else:
        sections.append("本次执行未通过作业检查")
    await record(
        store,
        item,
        "progress",
        f"{source(item)} · 结果整理",
        " · ".join(part for part in sections if part),
    )


async def report(
    store: Store,
    item: dict,
    summary: str,
    rules: CollectionPolicy,
    *,
    answer: str = "",
    model: str = "",
) -> str:
    title = f"{source(item)} · " + ("结果分析" if item["success"] else "异常诊断")
    if answer:
        header = f"## 模型解读 · `{model.replace('`', 'ˋ')}`"
        if rules.focus:
            focus = " ".join(rules.focus.split()).replace("`", "ˋ")
            header += f"\n\n解读重点为 `{focus}`"
        summary = f"{header}\n\n{answer}\n\n{summary}"
    return await record(store, item, "report", title, summary)
