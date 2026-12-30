"""Local summaries of confirmed VASP reference labels, distinct from optimizer histories."""

from __future__ import annotations

import csv
import json
import math
import re
from io import StringIO
from typing import NamedTuple

from chemistry_agent.analysis.result_analysis import MAX_EVIDENCE, Analysis
from chemistry_agent.analysis.result_charts import label_chart


class Label(NamedTuple):
    frame: int
    source: int
    atoms: int
    scf_steps: int
    review: bool
    REF_energy_eV: float
    max_force_eV_per_angstrom: float
    max_force_atom_1based: int


class FailedLabel(NamedTuple):
    frame: int
    source: int
    exit_code: int
    error: str
    stderr_source: int | None
    stderr_line: int | None
    errno: int | None


def _failure(source: int, raw: bytes, stderr: tuple[int, bytes] | None) -> FailedLabel:
    """Keep fixed failure categories and source positions, never model-visible log text."""
    record = json.loads(raw)
    category = record.get("failure")
    if category not in ("oom", "suspected_kill", "launch_or_vasp", "nonconverged", "validation"):
        category = "unknown"
    log_source = line = number = None
    if stderr:
        log_source, text = stderr
        prior = b""
        for position, message in enumerate(text.splitlines(), 1):
            match = re.search(
                rb"filename\s*=\s*['\"]vaspout\.h5['\"].{0,128}errno\s*=\s*(\d{1,5})\b", message
            )
            if match and b"write failed" in (prior + message).lower():
                category = "vaspout.h5_write"
                number, line = int(match[1]), position
                break
            prior = message
    return FailedLabel(
        record["index"], source, record["exit_code"], category, log_source, line, number
    )


def _diagnostics(failures: list[FailedLabel], *, batch: bool = False) -> list[str]:
    lines = ["## 未通过标注检查的尝试" if batch else "## 未生成标签的帧", ""]
    for failure in failures:
        reason = {
            "oom": "程序记录了内存不足",
            "suspected_kill": "程序记录了疑似被终止的信号",
            "launch_or_vasp": "VASP 或 MPI 执行失败，原因待核实",
            "nonconverged": "电子自洽未通过检查",
            "validation": "输出未通过标注程序检查",
            "unknown": "失败原因待核实",
        }.get(failure.error)
        if failure.error == "vaspout.h5_write":
            reason = (
                f"写入 vaspout.h5 失败，errno {failure.errno}，"
                f"见来源 #{failure.stderr_source} 第 {failure.stderr_line} 行"
            )
        lines.append(
            f"- 第 {failure.frame} 帧（来源 #{failure.source}）"
            f"退出码 {failure.exit_code}，{reason}。"
        )
    lines.extend(
        [
            "",
            "失败尝试不纳入参考标签和统计图，补算通过的记录单独计入。"
            if batch
            else "失败帧已排除，未混入参考标签或统计图。",
        ]
    )
    return lines


def _csv(rows: list[Label] | list[FailedLabel]) -> bytes:
    table = StringIO(newline="")
    writer = csv.writer(table, lineterminator="\n")
    writer.writerow(rows[0]._fields)
    writer.writerows(rows)
    return table.getvalue().encode()


def _label(source: int, raw: bytes) -> Label:
    """Input has already passed the allocation and numeric checks on both hosts."""
    record = json.loads(raw)
    norms = [math.hypot(*vector) for vector in record["REF_forces"]]
    largest = max(norms)
    return Label(
        record["index"],
        source,
        len(norms),
        record["scf_steps"],
        record["review"],
        record["REF_energy"],
        largest,
        norms.index(largest) + 1,
    )


def _evidence(labels: list[Label], failures: list[FailedLabel], partial: bool) -> str:
    """Only fixed labels and numeric observations leave this process for interpretation."""
    highest = max(labels, key=lambda label: label.max_force_eV_per_angstrom, default=None)
    longest = max(labels, key=lambda label: label.scf_steps, default=None)
    facts = {
        "scope": "VASP_DFT_reference_labels_not_model_training",
        "scientifically_validated": False,
        "partial": partial or bool(failures),
        "labeling": {
            "accepted_frames": len(labels),
            "flagged_for_review": [row.frame for row in labels if row.review],
            "max_scf_frame": longest.frame if longest else None,
            "max_force_frame": highest.frame if highest else None,
            "failed_frames": [row.frame for row in failures],
            "failure_columns": FailedLabel._fields,
            "failures": list(failures),
            "columns": Label._fields,
            "rows": list(labels),
        },
    }
    while len(encoded := json.dumps(facts, separators=(",", ":"), allow_nan=False)) > MAX_EVIDENCE:
        label_data = facts["labeling"]
        values = (
            label_data["rows"]
            or label_data["failures"]
            or label_data["flagged_for_review"]
            or label_data["failed_frames"]
        )
        if not values:
            break
        values.pop()
        facts["partial"] = True
    return encoded


def analyze_labels(
    files: list[tuple[int, str, bytes]], *, partial: bool, batch: bool = False
) -> Analysis:
    """Report per-frame quantities without treating frame numbers as a time series."""
    logs = {name: (index, raw) for index, name, raw in files if name.endswith("/stderr")}
    failures = sorted(
        _failure(source, raw, logs.get(path.removesuffix("result.json") + "stderr"))
        for source, path, raw in files
        if path.endswith("/result.json")
    )
    rows = sorted(
        _label(source, raw) for source, path, raw in files if path.endswith("/accepted.json")
    )
    evidence = _evidence(rows, failures, partial)
    artifacts = []
    if failures:
        artifacts.append(("reference-failures.csv", _csv(failures)))
    if not rows:
        return Analysis("\n".join(_diagnostics(failures, batch=batch)), evidence, artifacts)
    artifacts.append(("reference-labels.csv", _csv(rows)))
    try:
        image = label_chart(rows)
    except (ImportError, OSError, RuntimeError, ValueError, ArithmeticError):
        image = None
    if image:
        artifacts.append(("reference-labels.png", image))
    reviews = [str(row.frame) for row in rows if row.review]
    highest = max(rows, key=lambda row: row.max_force_eV_per_angstrom)
    longest = max(rows, key=lambda row: row.scf_steps)
    lines = [
        "## VASP 参考标签",
        "",
        f"本次取回 {len(rows)} 帧，其中 {len(reviews)} 帧带有复核标记。"
        f"第 {longest.frame} 帧的 SCF 步数最多，共 {longest.scf_steps} 步。"
        f"最大原子力为 {highest.max_force_eV_per_angstrom:.6g} eV/Å，"
        f"位于第 {highest.frame} 帧的第 {highest.max_force_atom_1based} 个原子。",
        "",
        ("这里只统计本批能核对的标注记录。" if batch else "这里只统计当前子任务能核对的标注记录。")
        + "帧号表示构型编号，"
        "没有时间顺序含义。不同构型的原子数和组成可能不同，总能量不宜直接排名。",
        "",
        "| 来源 | 帧号 | 原子数 | SCF 步数 | 参考能量 / eV | 最大原子力 / (eV/Å) | 复核标记 |",
        "|---|---:|---:|---:|---:|---:|---|",
    ]
    for row in rows:
        mark = "需复核" if row.review else "无"
        lines.append(
            f"| #{row.source} | {row.frame} | {row.atoms} | {row.scf_steps} | "
            f"{row.REF_energy_eV} | {row.max_force_eV_per_angstrom:.6g} | {mark} |"
        )
    lines.extend(
        [
            "",
            "参考能量取自 REF_energy。最大原子力取各原子 REF_forces 三维向量的模长最大值，"
            "原子编号从 1 开始。复核标记沿用标注程序的 review 字段。",
            "这些记录用于准备训练数据。作业结束和标注程序接收某帧，均不足以证明科学收敛或模型精度。",
        ]
    )
    if partial or failures:
        lines.append("本次只有部分结果，统计仅覆盖表中所列帧。")
    if failures:
        lines.extend(["", *_diagnostics(failures, batch=batch)])
    return Analysis("\n".join(lines), evidence, artifacts)
