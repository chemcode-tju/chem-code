"""Bounded local analysis of retrieved files. No input path is ever opened."""

from __future__ import annotations

import csv
import json
from bisect import bisect_right
from dataclasses import dataclass
from io import StringIO
from pathlib import PurePosixPath

from chemistry_agent.analysis.result_charts import chart
from chemistry_agent.analysis.result_metrics import (
    MAX_LINE,
    Metrics,
    Point,
    Series,
    parse,
    parse_json,
)

MAX_FILES = 64
MAX_FILE_BYTES = 2 * 1024 * 1024
MAX_TOTAL_BYTES = 8 * 1024 * 1024
MAX_LINES = 60_000
MAX_TOTAL_LINES = 120_000
MAX_ROWS = 32_768
MAX_EVIDENCE = 6_000

_TEXT = {
    ".csv",
    ".tsv",
    ".json",
    ".jsonl",
    ".ndjson",
    ".log",
    ".out",
    ".err",
    ".txt",
    ".dat",
    ".lammps",
    ".ener",
    ".output",
    ".stdout",
    ".stderr",
    ".metrics",
}
_NAMES = {"oszicar", "outcar", "stdout", "stderr", "log", "output", "train", "metrics"}


@dataclass(frozen=True)
class Analysis:
    summary: str
    evidence: str
    artifacts: list[tuple[str, bytes]]


def _supported(name: str) -> bool:
    if (
        len(name) > 512
        or "\\" in name
        or not name.isprintable()
        or any(not p or p.startswith(".") or p.casefold() == "archive" for p in name.split("/"))
    ):
        return False
    path = PurePosixPath(name.casefold())
    return path.suffix in _TEXT or path.name in _NAMES


def _extract(files: list[tuple[str, bytes]]) -> Metrics:
    """Read bounded tails, preserving true source line numbers and a table header."""
    data = Metrics()
    inspected = 0
    remaining = MAX_TOTAL_BYTES
    lines = MAX_TOTAL_LINES
    for source, (name, raw) in enumerate(files, start=1):
        if not _supported(name) or not raw or b"\x00" in raw[:4096]:
            continue
        # Masked frame receipts in a mixed batch keep their original source numbers
        # without consuming the text-analysis quota.
        if inspected == MAX_FILES:
            data.limited = True
            break
        inspected += 1
        quota = min(remaining, MAX_FILE_BYTES)
        if quota <= 0 or lines <= 0:
            data.limited = True
            break
        pos = max(0, len(raw) - quota)
        if pos:
            pos = raw.find(b"\n", pos - 1) + 1 or len(raw)
        remaining -= min(len(raw), quota)
        tail = raw[pos:]
        line_cap = min(lines, MAX_LINES)
        if tail.count(b"\n") > line_cap:
            pos += len(tail.rsplit(b"\n", line_cap)[0]) + 1
        header = ""
        if pos:
            data.limited = True
            first = raw[:MAX_LINE].split(b"\n", 1)[0]
            header = first.decode("utf-8-sig", errors="replace")
        text = raw[pos:].decode("utf-8-sig", errors="replace")
        lines -= text.count("\n") + 1
        if not pos and name.casefold().endswith(".json") and len(text) <= 512 * 1024:
            if parse_json(data, source, text):
                continue
        parse(data, source, text, raw.count(b"\n", 0, pos), header)
    return data


def _rank(key: Series) -> int:
    if key.metric in {
        "loss",
        "rmse_e_per_atom",
        "rmse_f",
        "E0",
        "TOTEN",
        "Temp",
        "temperature",
        "single_point",
        "FORCE_EVAL",
    }:
        return 0
    if key.metric in {"lr", "time", "learning_rate"}:
        return 2
    return 1


def _export(data: Metrics) -> tuple[bytes, dict[Series, list[Point]], bool]:
    """Preserve observed order and split restarts; never fit across a step rollback."""
    buffer = StringIO(newline="")
    writer = csv.writer(buffer, lineterminator="\n")
    writer.writerow(
        [
            "source",
            "source_line",
            "engine",
            "split",
            "segment",
            "axis",
            "x",
            "metric",
            "value",
            "unit",
        ]
    )
    latest: dict[Series, list[Point]] = {}
    cap = MAX_ROWS // len(data.series)
    for key in sorted(data.series, key=_rank):
        points = list(data.series[key])
        data.limited |= len(points) > cap
        breaks = data.rollbacks.get(key.timeline, [])
        values: list[Point] = []
        for point in points[-cap:]:
            segment = 1 + bisect_right(breaks, point.line)
            if segment > len(breaks):
                values.append(point)
            writer.writerow(
                (
                    key.source,
                    point.line,
                    key.engine,
                    key.split,
                    segment,
                    key.axis,
                    point.x,
                    key.metric,
                    point.value,
                    key.unit,
                )
            )
        if values and key not in data.invalid_last and not key.metric.startswith("unverified_"):
            latest[key] = values
    return buffer.getvalue().encode("utf-8"), latest, bool(data.rollbacks)


def _facts(key: Series, points: list[Point]) -> dict:
    item = {k: v for k, v in key._asdict().items() if v}
    item.update(n=len(points), last=points[-1])
    if len(points) > 1:
        item.update(
            first=points[0],
            minimum=min(points, key=lambda p: p.value),
            maximum=max(points, key=lambda p: p.value),
        )
    return item


def _evidence(data: Metrics, latest: dict[Series, list[Point]], restarted: bool) -> str:
    """Serialize only numbers and fixed vocabularies. Never expose arbitrary log content."""
    signals = [
        {"source": source, "line": line, "marker": name}
        for (source, name), line in data.signals.items()
    ]
    facts: list[dict] = []
    item = {
        "point": ["x", "value", "source_line"],
        "scope": "latest_observed_segment",
        "source_line": "record_start_in_retrieved_file",
        "scientifically_validated": False,
        "partial": data.limited or bool(data.invalid_last) or len(signals) > 12,
        "restarts": restarted,
        "signals": signals[:12],
        "series": facts,
    }
    for key, points in latest.items():
        facts.append(_facts(key, points))
        if len(json.dumps(item, ensure_ascii=False, separators=(",", ":"))) > MAX_EVIDENCE:
            facts.pop()
            item["partial"] = True
            break
    return json.dumps(item, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _summary(
    data: Metrics, latest: dict[Series, list[Point]], restarted: bool, plotted: bool
) -> str:
    rows = ["## 本地结果分析", ""]
    if latest:
        rows.extend(
            [
                "来源编号按本次取回顺序排列。下表列出最近一段的观测值，单位留空表示原文未明确。",
                "",
                "| 来源 | 指标 | 记录范围 | 点数 | 首值 → 末值 | 最小值及位置 | 单位 |",
                "|---|---|---|---:|---:|---:|---|",
            ]
        )
        for key, points in list(latest.items())[:16]:
            first, last = points[0], points[-1]
            minimum = min(points, key=lambda p: p.value)
            axis = {"line": "行", "epoch": "epoch", "step": "step"}[key.axis]
            span = f"{axis} {first.x}–{last.x}" if len(points) > 1 else f"{axis} {last.x}"
            values = f"{first.value} → {last.value}" if len(points) > 1 else str(last.value)
            low = f"{minimum.value} @ {minimum.x}" if len(points) > 1 else "—"
            label = f"{key.split} {key.metric}".strip()
            rows.append(
                f"| #{key.source} {key.engine} | {label} | {span} | {len(points)} | "
                f"{values} | {low} | {key.unit} |"
            )
        rows.extend(
            [
                "",
                "逐点数据见 `analysis-metrics.csv`，行号按取回文件中的记录起始位置计算。"
                + ("部分指标曲线见 `analysis-trends.png`。" if plotted else ""),
            ]
        )
        if restarted:
            rows.append("横轴出现回退，CSV 按段保留，摘要与曲线只显示各指标最近一段。")
        if any(key.metric == "raw_fmax" for key in latest):
            rows.append("raw_fmax 包含固定原子，未做约束或 NEB 投影。")
    elif not data.series:
        rows.append("未提取到可核对的数值指标。请查看原始结果或补充带列名的训练记录。")
    if data.invalid_last:
        rows.append("末条记录无效或缺少离子步汇总的指标，仅保留历史数据，不列为当前结果。")
    if any(key.metric.startswith("unverified_") for key in data.series):
        rows.append("CSV 中 unverified_ 开头的数值缺少离子步汇总标记，可能来自电子迭代。")
    if data.series and not latest:
        rows.append("保留的观测值见 `analysis-metrics.csv`。")
    if data.signals:
        rows.extend(["", "### 日志标记", ""])
        for (source, label), line in list(data.signals.items())[:12]:
            rows.append(f"- 文件 #{source} 第 {line} 行记录了{label}。")
    if data.limited or len(data.signals) > 12:
        rows.extend(["", "部分文件、行或指标超过本地分析上限，结果仅覆盖保留的记录。"])
    rows.extend(
        ["", "调度结束、正常退出、误差变化均不能单独证明科学收敛。日志标记仅对应所在记录。"]
    )
    return "\n".join(rows)


def analyze_files(files: list[tuple[str, bytes]]) -> Analysis:
    """Create a local Markdown summary, model-safe evidence and optional CSV/PNG derivatives."""
    data = _extract(files)
    latest: dict[Series, list[Point]] = {}
    artifacts: list[tuple[str, bytes]] = []
    restarted = False
    image = None
    if data.series:
        table, latest, restarted = _export(data)
        artifacts.append(("analysis-metrics.csv", table))
        try:
            image = chart(latest)
        except (ImportError, OSError, RuntimeError, ValueError, ArithmeticError):
            # A missing graphics dependency must not discard valid numeric evidence.
            image = None
        if image:
            artifacts.append(("analysis-trends.png", image))
    return Analysis(
        summary=_summary(data, latest, restarted, bool(image)),
        evidence=_evidence(data, latest, restarted),
        artifacts=artifacts,
    )
