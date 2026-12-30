"""Batch report numbers and file provenance, with only synthetic in-memory inputs."""

from __future__ import annotations

import csv
import hashlib
import io
import json
from dataclasses import replace

import pytest
from PIL import Image

from chemistry_agent import label_analysis
from chemistry_agent.automation import batch_summary
from chemistry_agent.automation.result_fetch import FetchedFile, FetchResult
from chemistry_agent.result_analysis import Analysis

GROUP = {
    "id": "example",
    "project_id": "project",
    "session_id": "lead",
    "host": "nd2",
    "title": "参考标签",
}


def _job(number: int, state: str = "COMPLETED", code: str = "0:0") -> dict:
    return {
        "job_id": f"70000_{number}",
        "state": state,
        "submitted": "2026-01-01T00:00:00",
        "exit_code": code,
        "success": state == "COMPLETED" and code == "0:0",
    }


def _receipt(frame: int, failure: str = "", *, review: bool = False) -> FetchedFile:
    directory = f"production/frames/{frame:04d}"
    if failure:
        path = f"{directory}/primary/result.json"
        record = {"failure": failure, "exit_code": 0 if failure == "nonconverged" else 1}
    else:
        path = f"{directory}/accepted.json"
        record = {
            "REF_energy": -100.125 - frame,
            "REF_forces": [[-1, 2, -2], [0, -3 * frame, 4 * frame]],
            "review": review,
            "scf_steps": 12 + frame % 31,
        }
    raw = json.dumps({"index": frame, "comment": "private-log-text", **record}).encode()
    return FetchedFile(path, raw, len(raw), label_frame=True)


def _rows(analysis: Analysis, name: str) -> list[dict[str, str]]:
    return list(csv.DictReader(io.StringIO(dict(analysis.artifacts)[name].decode())))


def test_repeated_frames_keep_job_qualified_diagnostics_and_independent_outcomes() -> None:
    """Neither a failed allocation nor exit code zero determines frame acceptance."""
    members = [_job(1), _job(2, "FAILED", "1:0"), _job(3, "CANCELLED", "0:15")]
    stderr = b"file write failed\nfilename = 'vaspout.h5', errno = 5, private-log-text\n"
    results = [
        FetchResult((_receipt(2, review=True), _receipt(79, "nonconverged"))),
        FetchResult(
            (
                _receipt(1),
                _receipt(79, "launch_or_vasp"),
                FetchedFile(
                    "production/frames/0079/primary/stderr", stderr, len(stderr), label_frame=True
                ),
            )
        ),
        FetchResult(reason="没有可核对的文件。"),
    ]
    bundle, analysis = batch_summary.combine(GROUP, members, results, enabled=True)
    facts = json.loads(analysis.evidence)
    assert facts["jobs"] == [
        ["70000_1", "COMPLETED", "0:0", 2, 1, 1, 1],
        ["70000_2", "FAILED", "1:0", 3, 1, 1, 3],
        ["70000_3", "CANCELLED", "0:15", 0, 0, 0, None],
    ]
    assert facts["states"] == {"COMPLETED": 1, "FAILED": 1, "CANCELLED": 1}
    assert facts["partial"] and facts["scientifically_validated"] is False
    labels = facts["labeling"]
    assert labels["repeated_ids"] == [79] and labels["distinct_frame_ids"] == 3
    assert labels["accepted_records"] == labels["failed_records"] == 2
    assert labels["review_count"] == 1
    assert labels["rows"] == [
        [1, 3, 2, 13, False, -101.125, 5.0, 2],
        [2, 1, 2, 14, True, -102.125, 10.0, 2],
    ]
    assert labels["failures"] == [
        [79, 2, 0, "nonconverged", None, None, None],
        [79, 4, 1, "vaspout.h5_write", 5, 2, 5],
    ]
    assert "重复" in analysis.summary and "10 eV/Å" in analysis.summary
    assert "private-log-text" not in analysis.evidence + analysis.summary
    assert "待复核" in batch_summary.progress(analysis.evidence)
    assert batch_summary.material(GROUP, members)["state"] == "MIXED"
    assert not batch_summary.material(GROUP, members)["success"]
    jobs = _rows(analysis, "batch-jobs.csv")
    assert jobs[2]["retrieval_detail"] == results[2].reason
    assert [row["source"] for row in _rows(analysis, "reference-labels.csv")] == ["3", "1"]
    assert [row["errno"] for row in _rows(analysis, "reference-failures.csv")] == ["", "5"]
    sources = _rows(analysis, "batch-sources.csv")
    for number, (source, entry) in enumerate(zip(sources, bundle.files, strict=True), 1):
        assert source["source"] == str(number)
        assert f"{source['job_id']}/{source['relative_path']}" == entry.path
        assert source["sha256"] == hashlib.sha256(entry.data).hexdigest()
    image = Image.open(io.BytesIO(dict(analysis.artifacts)["reference-labels.png"]))
    assert image.format == "PNG"
    assert image.info["dpi"] == pytest.approx((300, 300), abs=0.01)
    image.verify()


@pytest.mark.parametrize("workers", [10, 25])
def test_evidence_budget_never_drops_whole_batch_counts_extrema_or_csv(
    workers: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(label_analysis, "label_chart", lambda _: None)
    failures = {3, 25, 52, 79, 88}
    total = workers * 10
    receipts = [
        _receipt(i, "nonconverged" if i in failures else "", review=i % 10 == 0)
        for i in range(1, total + 1)
    ]
    _, analysis = batch_summary.combine(
        GROUP,
        [_job(i) for i in range(workers)],
        [FetchResult(tuple(receipts[i : i + 10])) for i in range(0, total, 10)],
        enabled=True,
    )
    facts = json.loads(analysis.evidence)
    labels = facts["labeling"]
    assert len(analysis.evidence) <= batch_summary.MAX_EVIDENCE
    assert len(facts["jobs"]) == workers
    assert labels["accepted_records"] == total - 5
    assert labels["review_count"] == workers
    assert labels["failed_records"] == 5
    assert labels["largest_force"] == [
        total,
        total,
        2,
        12 + total % 31,
        True,
        -100.125 - total,
        5 * total,
        2,
    ]
    assert labels["most_steps"][3] == 42
    if workers == 25:
        assert len(labels["rows"]) < labels["accepted_records"]
    assert len(_rows(analysis, "batch-sources.csv")) == total
    assert len(_rows(analysis, "reference-labels.csv")) == total - 5
    assert {int(row["frame"]) for row in _rows(analysis, "reference-failures.csv")} == failures


def test_same_name_training_results_and_truncated_logs_preserve_original_source_lines() -> None:
    training = b"epoch,loss\n0,1.2\n1,0.45\n"
    other = b"epoch,loss\n0,0.95\n1,0.23\n"
    tail = b" 8 F= -18 E0= -18.5\n 9 F= -19 E0= -19.5\n 10 F= -20 E0= -2"
    results = [
        FetchResult((FetchedFile("train.csv", training, len(training)),)),
        FetchResult(
            (
                FetchedFile("train.csv", other, len(other)),
                FetchedFile("OSZICAR", tail, len(tail) + 100, truncated=True),
            ),
            notes=("仅保留日志末尾。",),
        ),
    ]
    bundle, analysis = batch_summary.combine(GROUP, [_job(0), _job(1)], results, enabled=True)
    assert bundle.files[-1].data == tail
    facts = json.loads(analysis.evidence)
    assert facts["tail_sources"] == [3] and facts["partial"]
    assert {(s["source"], s["metric"]): s["last"] for s in facts["series"]} == {
        (1, "loss"): [1, 0.45, 3],
        (2, "loss"): [1, 0.23, 3],
        (3, "E0"): [9, -19.5, 2],
        (3, "F"): [9, -19.0, 2],
    }
    source = _rows(analysis, "batch-sources.csv")[-1]
    assert source["tail"] == "True"
    assert int(source["original_bytes"]) == len(tail) + 100
    assert int(source["saved_bytes"]) == len(tail)
    rows = _rows(analysis, "analysis-metrics.csv")
    assert {row["source_line"] for row in rows if row["source"] == "3"} == {"2"}
    assert dict(analysis.artifacts)["analysis-trends.png"].startswith(b"\x89PNG")


def test_training_after_100_frames_in_three_jobs_keeps_original_source_numbers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(label_analysis, "label_chart", lambda _: None)
    training = b"epoch,val_loss\n1,0.43\n2,0.18\n"
    failed = {11, 26, 53, 79, 95}
    frames = tuple(_receipt(i, "nonconverged" if i in failed else "") for i in range(1, 101))
    results = [
        FetchResult(frames[:34]),
        FetchResult(frames[34:67]),
        FetchResult(frames[67:]),
        FetchResult((FetchedFile("train.csv", training, len(training)),)),
    ]
    members = [_job(i) for i in range(1, 5)]
    _, analysis = batch_summary.combine(GROUP, members, results, enabled=True)
    facts = json.loads(analysis.evidence)
    assert facts["scope"] != "VASP_DFT_reference_labels_not_model_training"
    assert [job[3:] for job in facts["jobs"]] == [
        [34, 32, 2, 1],
        [33, 32, 1, 35],
        [33, 31, 2, 68],
        [1, 0, 0, 101],
    ]
    assert facts["labeling"]["accepted_records"] == 95
    assert facts["labeling"]["failed_records"] == 5
    assert facts["partial"] and not facts["scientifically_validated"]
    assert len(facts["series"]) == 1
    validation = facts["series"][0]
    assert validation["source"] == 101 and validation["split"] == "validation"
    assert validation["last"] == [2, 0.18, 3]
    assert _rows(analysis, "batch-sources.csv")[100]["job_id"] == "70000_4"
    assert {int(row["source"]) for row in _rows(analysis, "reference-labels.csv")} == set(
        range(1, 101)
    ) - failed
    assert {int(row["source"]) for row in _rows(analysis, "reference-failures.csv")} == failed
    assert {row["source"] for row in _rows(analysis, "analysis-metrics.csv")} == {"101"}


@pytest.mark.parametrize("enabled", [False, True])
def test_no_files_reports_scheduler_evidence_only(enabled: bool) -> None:
    members = [_job(0), _job(1, "TIMEOUT", "0:15")]
    results = [FetchResult(reason="取回失败" if enabled else "") for _ in members]
    bundle, analysis = batch_summary.combine(GROUP, members, results, enabled=enabled)
    facts = json.loads(analysis.evidence)
    assert facts["collection_enabled"] is enabled and facts["partial"]
    assert not facts["scientifically_validated"]
    assert not bundle.files and not facts.get("labeling") and not facts.get("series")
    assert "仅汇报调度记录" in analysis.summary
    assert ("取回已关闭" in analysis.summary) is not enabled
    assert list(dict(analysis.artifacts)) == ["batch-jobs.csv"]
    assert [row["files"] for row in _rows(analysis, "batch-jobs.csv")] == ["0", "0"]
    assert "TIMEOUT 1" in batch_summary.progress(analysis.evidence)


def test_missing_receipt_cannot_shift_job_provenance() -> None:
    with pytest.raises(ValueError):
        batch_summary.combine(GROUP, [_job(1), _job(2)], [FetchResult()], enabled=True)


def test_recovery_counts_distinct_inputs_with_retry_before_original_in_list(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(label_analysis, "label_chart", lambda _: None)
    original = _job(1, "FAILED", "1:0")
    later = {**_job(2), "submitted": "2026-01-01T02:03:04"}
    inputs = [
        FetchResult(
            (
                replace(_receipt(11, review=True), structure_sha256="a" * 64),
                replace(_receipt(79, "nonconverged"), structure_sha256="b" * 64),
                replace(_receipt(22), structure_sha256="c" * 64),
            )
        ),
        FetchResult(
            (
                replace(_receipt(11, "launch_or_vasp"), structure_sha256="a" * 64),
                replace(_receipt(79, "nonconverged"), structure_sha256="b" * 64),
                replace(_receipt(22, "launch_or_vasp"), structure_sha256="d" * 64),
                _receipt(10),
            )
        ),
    ]
    _, analysis = batch_summary.combine(GROUP, [later, original], inputs, enabled=True)
    labels = json.loads(analysis.evidence)["labeling"]
    assert labels["failed_records"] == 4
    resolved = labels["latest_by_input"]
    assert resolved["accepted"] == 2 and resolved["accepted_review"] == 1
    assert resolved["recovered_ids"] == [11] and resolved["failed_ids"] == [79]
    assert resolved["ambiguous_ids"] == [22]
    assert "补算恢复 1 帧" in batch_summary.progress(analysis.evidence)
    rows = _rows(analysis, "batch-frames.csv")
    assert len(rows) == 5
    assert [row["resolution"] for row in rows] == [
        "accepted",
        "recovered",
        "separate",
        "separate",
        "failed",
    ]
    assert rows[1]["latest_job"] == later["job_id"]
    assert rows[1]["source_numbers"] == "4 1"
    assert "a" * 64 not in analysis.evidence
