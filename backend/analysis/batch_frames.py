"""Reconcile retries using Slurm submission time and matching per-attempt POSCAR bytes."""

from __future__ import annotations

import csv
import json
from collections import defaultdict
from dataclasses import dataclass, replace
from io import StringIO

from chemistry_agent.analysis.result_analysis import Analysis
from chemistry_agent.analysis.result_fetch import FetchedFile


@dataclass(frozen=True)
class Attempt:
    frame: int
    digest: str
    job: str
    submitted: str
    source: int
    accepted: bool
    review: bool

    @property
    def status(self) -> str:
        return "accepted" if self.accepted else "failed"


def _records(files: list[FetchedFile], submissions: dict[str, str]) -> dict[int, list[Attempt]]:
    attempts: dict[int, list[Attempt]] = defaultdict(list)
    for source, file in enumerate(files, 1):
        if not file.label_frame or not file.path.endswith(("/accepted.json", "/result.json")):
            continue
        job = file.path.partition("/")[0]
        record = json.loads(file.data)
        index = record["index"]
        attempts[index].append(
            Attempt(
                index,
                file.structure_sha256,
                job,
                submissions[job],
                source,
                file.path.endswith("/accepted.json"),
                bool(record.get("review")),
            )
        )
    return attempts


def _comparable(attempts: list[Attempt]) -> bool:
    """Frame numbers can repeat in unrelated datasets or in a shared work queue."""
    return len(attempts) == 1 or (
        bool(attempts[0].digest)
        and len({row.digest for row in attempts}) == 1
        and len({row.submitted for row in attempts}) == len(attempts)
    )


def _table_row(attempts: list[Attempt], outcome: str) -> list:
    first, last = attempts[0], attempts[-1]
    return [
        first.frame,
        last.digest,
        len(attempts),
        outcome,
        first.job,
        first.status,
        first.submitted,
        last.job,
        last.status,
        last.submitted,
        last.review if last.accepted else "",
        " ".join(str(row.source) for row in attempts),
    ]


def reconcile(
    files: list[FetchedFile], members: list[dict], analysis: Analysis, facts: dict
) -> Analysis:
    """Keep raw failures and all accepted observations. Only the rollup counts latest attempts."""
    records = _records(files, {row["job_id"]: row["submitted"] for row in members})
    if not any(len(group) > 1 for group in records.values()):
        return analysis
    table = StringIO(newline="")
    writer = csv.writer(table, lineterminator="\n")
    writer.writerow(
        [
            "frame",
            "structure_sha256",
            "attempts",
            "resolution",
            "first_job",
            "first_state",
            "first_submitted",
            "latest_job",
            "latest_state",
            "latest_submitted",
            "latest_review",
            "source_numbers",
        ]
    )
    recovered, remaining, ambiguous, retry_rows = [], [], [], []
    accepted = review = verified = 0
    for index, values in sorted(records.items()):
        attempts = sorted(values, key=lambda row: (row.submitted, row.source))
        if not _comparable(attempts):
            ambiguous.append(index)
            for row in attempts:
                writer.writerow(_table_row([row], "separate"))
            continue
        last = attempts[-1]
        accepted += last.accepted
        review += last.accepted and last.review
        if not last.accepted:
            remaining.append(index)
        outcome = last.status
        if len(attempts) > 1:
            verified += 1
            if last.accepted and any(not row.accepted for row in attempts[:-1]):
                recovered.append(index)
                outcome = "recovered"
            retry_rows.append(
                [
                    index,
                    attempts[0].source,
                    last.source,
                    attempts[0].status,
                    last.status,
                    last.review if last.accepted else None,
                ]
            )
        writer.writerow(_table_row(attempts, outcome))
    facts["labeling"]["latest_by_input"] = {
        "order": "scheduler_submission_time",
        "match": "same_frame_id_and_identical_POSCAR_sha256_for_repeated_ids",
        "resolved_frame_count": len(records) - len(ambiguous),
        "accepted": accepted,
        "accepted_review": review,
        "failed": len(remaining),
        "failed_ids": remaining[:50],
        "recovered": len(recovered),
        "recovered_ids": recovered[:50],
        "ambiguous_excluded": len(ambiguous),
        "ambiguous_ids": ambiguous[:50],
        "retry_columns": ["frame", "first_source", "last_source", "first", "latest", "review"],
        "retries": retry_rows[:50],
    }
    lines = [
        "## 补算核对",
        "",
        f"按提交时间区分各次尝试。{verified} 个重复帧号的 POSCAR 字节一致。"
        f"可判定的 {len(records) - len(ambiguous)} 个帧号中，最近一次接收 {accepted} 帧"
        f"（其中 {review} 帧待复核），失败 {len(remaining)} 帧。",
    ]
    if recovered:
        lines.append("补算后接收的帧号为 " + "、".join(map(str, recovered)) + "。")
    if remaining:
        lines.append("最后一次仍失败的帧号为 " + "、".join(map(str, remaining)) + "。")
    if ambiguous:
        lines.append(
            f"{len(ambiguous)} 个重复编号缺少一致的结构或明确的提交先后关系，"
            "已逐条保留，未纳入以上统计。"
        )
    lines.extend(
        [
            "逐帧对照见 batch-frames.csv。下方原始记录保留每次尝试。"
            "结构相同不能证明计算参数一致，合并训练数据前仍需核对标注设置。",
            "",
        ]
    )
    return replace(
        analysis,
        summary="\n".join(lines) + "\n" + analysis.summary,
        artifacts=[("batch-frames.csv", table.getvalue().encode()), *analysis.artifacts],
    )
