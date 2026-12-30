"""Aggregate private copies once. Only fixed fields and numeric evidence can reach a lead."""

from __future__ import annotations

import csv
import hashlib
import json
from collections import Counter
from dataclasses import replace
from io import StringIO

from chemistry_agent.analysis import batch_frames
from chemistry_agent.analysis.label_analysis import _label, analyze_labels
from chemistry_agent.analysis.result_analysis import Analysis
from chemistry_agent.analysis.result_fetch import FetchedFile, FetchResult
from chemistry_agent.analysis.result_materials import analyze

MAX_FILES = 400
MAX_BYTES = 64 * 1024 * 1024
MAX_EVIDENCE = 13_500


def _csv(header: list[str], rows: list[list]) -> bytes:
    stream = StringIO(newline="")
    writer = csv.writer(stream, lineterminator="\n")
    writer.writerow(header)
    writer.writerows(rows)
    return stream.getvalue().encode()


def material(group: dict, members: list[dict]) -> dict:
    states = {row["state"] for row in members}
    return {
        "key": group["id"],
        "project_id": group["project_id"],
        "session_id": group["session_id"],
        "host": group["host"],
        "job_id": group["title"][:60],
        "state": next(iter(states)) if len(states) == 1 else "MIXED",
        "success": all(row["success"] for row in members),
    }


def _label_summary(files: list[FetchedFile], partial: bool) -> tuple[Analysis, dict]:
    """Keep each source linked to its attempt. Report repeated frame IDs explicitly."""
    labels = [(n, f.path, f.data) for n, f in enumerate(files, 1) if f.label_frame]
    analysis = analyze_labels(labels, partial=partial, batch=True)
    facts = json.loads(analysis.evidence)
    data = facts["labeling"]
    accepted = [_label(n, raw) for n, path, raw in labels if path.endswith("/accepted.json")]
    ids = [
        json.loads(raw)["index"]
        for _, path, raw in labels
        if path.endswith(("/result.json", "/accepted.json"))
    ]
    repeats = sorted(n for n, count in Counter(ids).items() if count > 1)
    data.update(
        distinct_frame_ids=len(set(ids)),
        repeated_ids=repeats[:50],
        accepted_records=len(accepted),
        review_count=sum(label.review for label in accepted),
        failed_records=len(ids) - len(accepted),
    )
    if accepted:
        data["largest_force"] = max(accepted, key=lambda label: label.max_force_eV_per_angstrom)
        data["most_steps"] = max(accepted, key=lambda label: label.scf_steps)
    if repeats:
        facts["partial"] = True
        analysis = replace(
            analysis,
            summary="帧号存在重复。表中各行按作业来源区分，不能直接当作独立构型计数。\n\n"
            + analysis.summary,
        )
    return analysis, facts


def _encode(facts: dict) -> str:
    """All workers and counts survive even when the individual observations are large."""
    labels = facts.get("labeling", {})
    for fields, field in (
        (labels, "rows"),
        (labels, "flagged_for_review"),
        (labels, "failures"),
        (labels, "failed_frames"),
        (facts, "series"),
        (facts, "signals"),
        (labels.get("latest_by_input", {}), "retries"),
    ):
        values = fields.get(field, [])
        while (
            values
            and len(json.dumps(facts, ensure_ascii=False, separators=(",", ":"), allow_nan=False))
            > MAX_EVIDENCE
        ):
            values.pop()
            facts["partial"] = True
    return json.dumps(facts, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def combine(
    group: dict, members: list[dict], results: list[FetchResult], *, enabled: bool
) -> tuple[FetchResult, Analysis]:
    """One job table, provenance map and cross-job analysis, never one interpretation per worker."""
    files: list[FetchedFile] = []
    jobs, job_rows, sources = [], [], []
    partial = False
    states = Counter(row["state"] for row in members)
    lines = [
        "## 作业核对",
        "",
        f"{group['host']} · {len(members)} 个作业，均已结束。"
        "调度状态、帧级验收与模型精度分开判断。",
        "",
        "| 作业 | Slurm | 退出码 | 文件 | 接收记录 | 失败记录 |",
        "|---|---|---|---:|---:|---:|",
    ]
    notes = []
    for item, result in zip(members, results, strict=True):
        job = item["job_id"]
        start = len(files) + 1
        accepted = failed = 0
        for file in result.files:
            files.append(replace(file, path=f"{job}/{file.path}"))
            if file.label_frame:
                accepted += file.path.endswith("/accepted.json")
                failed += file.path.endswith("/result.json")
            sources.append(
                [
                    len(files),
                    job,
                    file.path,
                    file.size,
                    len(file.data),
                    file.truncated,
                    hashlib.sha256(file.data).hexdigest(),
                    file.structure_sha256,
                ]
            )
        code = item.get("exit_code") or ""
        count = len(result.files)
        jobs.append([job, item["state"], code, count, accepted, failed, start if count else None])
        job_rows.append(
            [
                group["host"],
                job,
                item["submitted"],
                item["state"],
                code,
                count,
                accepted,
                failed,
                result.reason,
            ]
        )
        lines.append(
            f"| {job} | {item['state']} | {code or '—'} | {count} | "
            f"{accepted if accepted or failed else '—'} | {failed if accepted or failed else '—'} |"
        )
        partial |= bool(result.reason or result.partial or not item["success"])
        if result.reason:
            notes.append(f"- {job} · {result.reason}")
        if result.partial:
            notes.extend(f"- {job} · {note}" for note in result.notes)
    artifacts = [
        (
            "batch-jobs.csv",
            _csv(
                [
                    "host",
                    "job_id",
                    "submitted_at",
                    "state",
                    "exit_code",
                    "files",
                    "accepted_records",
                    "failed_records",
                    "retrieval_detail",
                ],
                job_rows,
            ),
        )
    ]
    if sources:
        artifacts.append(
            (
                "batch-sources.csv",
                _csv(
                    [
                        "source",
                        "job_id",
                        "relative_path",
                        "original_bytes",
                        "saved_bytes",
                        "tail",
                        "sha256",
                        "structure_sha256",
                    ],
                    sources,
                ),
            )
        )
    if notes:
        lines.extend(["", "### 取回范围", "", *notes])
    bundle = FetchResult(tuple(files))
    facts = {}
    if files:
        if any(file.label_frame for file in files):
            analysis, facts = _label_summary(files, partial)
            analysis = batch_frames.reconcile(files, members, analysis, facts)
            # Mask label receipts in place, preserving the source index of other runs.
            # A mixed collection may include training metrics as well as reference labels.
            other = tuple(
                replace(file, path="ignored", data=b"", label_frame=False)
                if file.label_frame
                else file
                for file in files
            )
            metrics = analyze(FetchResult(other), successful=not partial)
            measured = json.loads(metrics.evidence)
            if measured.get("tail_sources"):
                facts["tail_sources"] = measured["tail_sources"]
            facts["partial"] |= bool(measured["partial"])
            if measured.get("series") or measured.get("signals"):
                facts.update(
                    scope="separate_reference_labels_and_observations",
                    series=measured["series"],
                    signals=measured["signals"],
                    partial=bool(facts["partial"] or measured["partial"]),
                )
                analysis = replace(
                    analysis,
                    summary=f"{analysis.summary}\n\n{metrics.summary}",
                    artifacts=analysis.artifacts + metrics.artifacts,
                )
        else:
            analysis = analyze(bundle, successful=not partial)
            facts = json.loads(analysis.evidence)
        lines.extend(
            [
                "",
                "来源编号与 batch-sources.csv 一致，可按作业、路径和文件摘要回查。",
                "",
                analysis.summary,
            ]
        )
        artifacts.extend(analysis.artifacts)
    else:
        lines.extend(
            [
                "",
                "未取得可核对的输出，仅汇报调度记录。"
                if enabled
                else "自动取回已关闭，仅汇报调度记录。",
            ]
        )
    facts.update(
        host=group["host"],
        states=states,
        collection_enabled=enabled,
        partial=bool(partial or facts.get("partial") or not files),
        scientifically_validated=False,
        job_columns=["job", "state", "exit_code", "files", "accepted", "failed", "first_source"],
        jobs=jobs,
    )
    return bundle, Analysis("\n".join(lines)[:40000], _encode(facts), artifacts)


def progress(evidence: str) -> str:
    data = json.loads(evidence)
    counts = data["states"]
    parts = [f"已结束 {len(data['jobs'])} 个作业"]
    parts.extend(f"{key} {value}" for key, value in sorted(counts.items()))
    labels = data.get("labeling", {})
    if final := labels.get("latest_by_input"):
        parts.extend(
            [
                f"最后一次接收 {final['accepted']} 帧",
                f"其中补算恢复 {final['recovered']} 帧",
                f"待复核 {final['accepted_review']} 帧",
                f"仍失败 {final['failed']} 帧",
            ]
        )
        if final["ambiguous_excluded"]:
            parts.append(f"另有 {final['ambiguous_excluded']} 个重复编号待确认")
    elif labels:
        parts.extend(
            [
                f"接收 {labels['accepted_records']} 条标签",
                f"其中 {labels['review_count']} 条待复核",
                f"失败 {labels['failed_records']} 条",
            ]
        )
    return " · ".join(parts)
