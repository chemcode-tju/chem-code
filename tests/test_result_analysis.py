"""Synthetic local retrievals. No remote scheduler, account, or user files."""

from __future__ import annotations

import csv
import io
import json
from concurrent.futures import ThreadPoolExecutor

import pytest
from PIL import Image

from chemistry_agent.analysis import result_analysis as analysis
from chemistry_agent.analysis.result_analysis import Analysis, analyze_files
from chemistry_agent.analysis.result_fetch import FetchedFile, FetchResult
from chemistry_agent.analysis.result_materials import analyze, first_metric


def rows(result: Analysis) -> list[dict[str, str]]:
    table = dict(result.artifacts)["analysis-metrics.csv"]
    return list(csv.DictReader(io.StringIO(table.decode())))


@pytest.fixture
def no_plot(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(analysis, "chart", lambda _: None)


def test_csv_tsv_axes_split_units_and_real_png() -> None:
    files = [
        (
            "train.csv",
            b"epoch,train_loss,val_loss,rmse_e_per_atom [meV/atom]\n"
            b"0,1.2,2,42.03\n1,0.4,0.5,22.0\n2,0.2,0.55,25.0",
        ),
        ("results/force.tsv", "step\tforce_rmse (eV/Å)\n20\t0.032\n30\t0.021\n".encode()),
    ]
    with ThreadPoolExecutor(max_workers=2) as executor:
        first, second = executor.map(analyze_files, (files, files))
    assert first == second
    assert [name for name, _ in first.artifacts] == ["analysis-metrics.csv", "analysis-trends.png"]
    image = Image.open(io.BytesIO(dict(first.artifacts)["analysis-trends.png"]))
    assert image.format == "PNG" and min(image.size) >= 900
    assert image.info["dpi"] == pytest.approx((300, 300), abs=0.01)
    image.verify()
    table = rows(first)
    assert len(table) == 11
    assert [item["value"] for item in table if item["split"] == "train"] == ["1.2", "0.4", "0.2"]
    assert [r["x"] for r in table if r["unit"] == "eV/Å"] == ["20", "30"]
    assert "meV/atom" in first.summary and "0.5 @ 1" in first.summary
    evidence = json.loads(first.evidence)
    val = next(item for item in evidence["series"] if item.get("split") == "validation")
    assert val["last"] == [2, 0.55, 4] and val["minimum"] == [1, 0.5, 3]
    assert evidence["scientifically_validated"] is False


def test_mace_jsonl_eval_opt_nested_metrics_and_raw_log(no_plot: None) -> None:
    result = analyze_files(
        [
            (
                "metrics.jsonl",
                b'{"epoch":0,"mode":"opt","loss":0.18}\n'
                b'{"epoch":0,"mode":"eval","loss":0.2,"rmse_e_per_atom":0.003,"rmse_f":0.021}\n'
                b'{"epoch":1,"train":{"loss":0.034},"val":{"loss":0.041}}\n'
                b'{"step":22,"metrics":{"rmse_f":0.02},"units":{"rmse_f":"eV/A"}}\n'
                b'{"epoch":2,',
            ),
            (
                "mace.log",
                "INFO: Epoch 1: head: Default, loss= 0.0098, "
                "RMSE_E_per_atom= 6.2 meV, RMSE_F= 59.00 meV / A\n"
                "INFO: Epoch 2: head: Default, loss= 3.411D-3, "
                "RMSE_E_per_atom= 5.3 meV, RMSE_F= 49.01 meV / Å\n".encode(),
            ),
            (
                "train.log",
                b"Epoch 2/50 Train Loss: 0.021 Val Loss: 0.032\n"
                b"Step=101 loss=0.020 force_rmse=0.008 eV/Angstrom\n",
            ),
        ]
    )
    table = rows(result)
    assert len([item for item in table if item["split"] == "train"]) == 3
    assert len([item for item in table if item["split"] == "validation"]) == 2
    forces = [r for r in table if r["metric"] == "rmse_f"]
    assert [(r["value"], r["unit"]) for r in forces] == [
        ("0.021", ""),
        ("0.02", "eV/Å"),
        ("59.0", "meV/Å"),
        ("49.01", "meV/Å"),
        ("0.008", "eV/Å"),
    ]
    assert "0.003411" in result.summary


def test_restart_segments_keep_original_rows_and_respect_held_out_split(no_plot: None) -> None:
    result = analyze_files(
        [
            (
                "lcurve.out",
                b"# step rmse_e_trn rmse_e_val\n100 .03 .033\n200 .02 .031\n0 .8 .91\n100 .3 .42\n",
            )
        ]
    )
    table = rows(result)
    assert [r["segment"] for r in table if r["split"] == "validation"] == ["1", "1", "2", "2"]
    facts = json.loads(result.evidence)
    assert facts["restarts"] and "回退" in result.summary
    assert facts["series"][1]["minimum"] == [100, 0.42, 5]
    assert "0.031" not in result.summary


def test_vasp_separates_energies_and_marks_raw_force(no_plot: None) -> None:
    trial = analyze_files(
        [
            (
                "OSZICAR",
                b" 1 F= -23.45 E0= -23.46 d E = -0.10\n"
                b" 2 T= 300 E= -22 F= -23.50 E0= -23.51 EK= 1.5\n",
            ),
            (
                "OUTCAR",
                b" Iteration 1(1)\n"
                b" aborting loop because EDIFF is reached\n"
                b" POSITION  TOTAL-FORCE (eV/Angst)\n"
                b" -----------\n0 0 0 0.03 0.04 0\n-----------\n"
                b" FREE ENERGIE OF THE ION-ELECTRON SYSTEM (eV)\n-----------\n"
                b" free  energy   TOTEN  = -23.45 eV\n"
                b" energy without entropy= -23.50 energy(sigma->0) = -23.46\n"
                b" reached required accuracy - stopping structural energy minimisation\n",
            ),
        ]
    )
    table = rows(trial)
    assert [r["value"] for r in table if r["metric"] == "E"] == ["-22.0"]
    assert [r["value"] for r in table if r["metric"] == "E0"] == ["-23.46", "-23.51"]
    assert {r["metric"] for r in table} >= {"F", "TOTEN", "T", "EK", "sigma0"}
    fmax = next(r for r in table if r["metric"] == "raw_fmax")
    assert (fmax["x"], fmax["value"], fmax["unit"]) == ("1", "0.05", "eV/Å")
    assert "固定原子" in trial.summary and "EDIFF" in trial.summary
    assert "科学收敛" in trial.summary and "结构优化达标标记" in trial.summary


def test_cp2k_orca_explicit_markers_and_temperature(no_plot: None) -> None:
    result = analyze_files(
        [
            (
                "cp2k.out",
                b" SCF run converged in 8 steps\n"
                b" ENERGY| Total FORCE_EVAL ( QS ) energy [a.u.]: -97.18888889001\n"
                b" ENERGY| Total FORCE_EVAL ( QS ) energy [a.u.]: -9.7123D+01\n"
                b" *** SCF run NOT converged ***\n",
            ),
            (
                "proj-1.ener",
                b"# Step Nr. Time[fs] Kin.[a.u.] Temp[K] Pot.[a.u.] Cons Qty[a.u.]\n"
                b"0 0.0 0.25 300.55 -123.804 -123.554\n",
            ),
            (
                "orca.out",
                b" FINAL SINGLE POINT ENERGY   -123.91335177777\n"
                b" ****ORCA TERMINATED NORMALLY****\n",
            ),
        ]
    )
    table = rows(result)
    assert [(r["value"], r["unit"]) for r in table if r["metric"] == "FORCE_EVAL"] == [
        ("-97.18888889001", "a.u."),
        ("-97.123", "a.u."),
    ]
    assert any(row["value"] == "-123.91335177777" and row["unit"] == "Hartree" for row in table)
    assert any(row["unit"] == "K" and row["value"] == "300.55" for row in table)
    assert "SCF 未收敛" in result.summary and "ORCA 正常结束标记" in result.summary
    assert not json.loads(result.evidence)["scientifically_validated"]


def test_lammps_separates_units_minimization_and_unknown_styles(no_plot: None) -> None:
    result = analyze_files(
        [
            (
                "log.lammps",
                b"LAMMPS\nunits metal\nthermo_modify norm yes\n"
                b"compute mobile mobile temp\nrun 200\nStep c_mobile PotEng TotEng Press\n"
                b"0 301 -10 -9 1\n100 302 -10.5 -9.5 -2\nLoop time\n"
                b"minimize 0 0.1 200 2000\nStep Temp PotEng\n0 0 -12\n",
            ),
            ("run/log.lammps", b"units real\nStep Temp PotEng Press\n100 300 -20 1.01\n"),
            ("unknown.log", b"Step Temp PotEng\n500 302 -51\n"),
        ]
    )
    table = rows(result)
    assert {r["unit"] for r in table if r["source"] == "1"} == {"eV/atom", "K", "bar"}
    assert {r["unit"] for r in table if r["source"] == "2"} == {"kcal/mol", "K", "atm"}
    assert {r["unit"] for r in table if r["source"] == "3"} == {""}
    assert {r["split"] for r in table if r["source"] == "1"} == {"MD", "minimize"}


def test_no_execution_or_untrusted_strings_in_report_evidence_or_csv() -> None:
    secret = "INJECT_MUST_NEVER_APPEAR"
    invalid_name = ["/passwd", "archive/foo.log", ".cache/train.log", "../bad.log", "bad\\a.log"]
    result = analyze_files(
        [
            *((name, b"Epoch 1 loss=9999\n") for name in invalid_name),
            ("data.bin", b"Epoch 1 loss=9999\n"),
            ("chart.svg", b"<svg>Epoch 1 loss=9999</svg>"),
            ("image.png", b"\x00Epoch 1 loss=9999"),
            (f"={secret}.csv", f"step,loss,={secret}\n3,0.4,9\n4,=SUM(1:2),3\n".encode()),
            (
                "metrics.jsonl",
                json.dumps(
                    {
                        "mode": secret,
                        "head": secret,
                        "train": {"loss": "nan"},
                        "other": secret,
                        "epoch": 2,
                    }
                ).encode(),
            ),
            (
                "slurm.err",
                f"CUDA out of memory. {secret}\nTraceback (most recent call last)".encode(),
            ),
        ]
    )
    assert len(rows(result)) == 1
    assert secret not in result.evidence + result.summary + result.artifacts[0][1].decode()
    assert "内存或显存不足" in result.summary and "非有限值" in result.summary
    assert "Python 异常" in result.summary and "9999" not in result.summary


def test_missing_malformed_and_nonfinite_values() -> None:
    malformed = b"{" + b"\x22k\x22:{" * 1300 + b"0\n"
    result = analyze_files(
        [
            ("metrics.jsonl", malformed + b'{"loss":NaN}\n{"epoch":false,"loss":true}\n'),
            ("train.log", b"Epoch 2 loss=inf\nEpoch 3 loss=5.0e900\nEpoch 4 loss=9e-400\n"),
            ("run.log", b"Segmentation fault\nslurmstepd: CANCELLED DUE TO TIME LIMIT\n"),
        ]
    )
    assert not result.artifacts and not json.loads(result.evidence)["series"]
    assert "超时" in result.summary and "段错误" in result.summary and "未提取到" in result.summary
    assert not analyze_files([]).artifacts


def test_large_data_keep_recent_points_and_line_numbers(
    no_plot: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(analysis, "MAX_FILE_BYTES", 83)
    content = "epoch,loss\n" + "".join(f"{i},{i}.08\n" for i in range(100))
    result = analyze_files([("train.csv", content.encode())])
    assert json.loads(result.evidence)["partial"] and "上限" in result.summary
    assert rows(result)[-1]["source_line"] == "101"
    assert rows(result)[-1]["x"] == "99"
    assert rows(result)[-1]["value"] == "99.08"
    monkeypatch.setattr(analysis, "MAX_FILE_BYTES", 8192)
    monkeypatch.setattr(analysis, "MAX_LINES", 7)
    result = analyze_files([("train.csv", content.encode())] * 64)
    assert len(result.evidence) <= analysis.MAX_EVIDENCE
    assert rows(result)[-1]["source_line"] == "101"
    assert rows(result)[-1]["value"] == "99.08"


def test_missing_graphics_dependency_preserves_evidence(monkeypatch: pytest.MonkeyPatch) -> None:
    def missing(*args: object) -> None:
        raise ImportError("matplotlib")

    monkeypatch.setattr(analysis, "chart", missing)
    result = analyze_files([("train.csv", b"epoch,loss\n0,1\n1,0.1\n")])
    assert len(result.artifacts) == 1 and len(rows(result)) == 2
    assert "png" not in result.summary


def test_multiline_json_and_multiple_training_heads_keep_sources_separate(no_plot: None) -> None:
    result = analyze_files(
        [
            ("summary.json", b'{\n "epoch": 5,\n "train_loss": 0.13\n}'),
            ("metrics.json", b'[\n  {"step":12,"loss":0.12},\n {"step":15,"loss":0.11}\n]'),
            (
                "train.log",
                b"Epoch 1: head: alpha, RMSE_F=3 meV/A\nEpoch 1: head: beta, RMSE_F=7 meV/A\n",
            ),
            ("log.lammps", b"Unit style    : real\nStep Temp PotEng\n100 300 -21.0\n"),
        ]
    )
    table = rows(result)
    assert [r["source_line"] for r in table if r["source"] == "2"] == ["2", "3"]
    assert {r["split"] for r in table if r["source"] == "3"} == {"head1", "head2"}
    assert "alpha" not in result.evidence and "beta" not in result.evidence
    assert "kcal/mol" in result.summary


def test_missing_tsv_values_and_reported_energy_unit(no_plot: None) -> None:
    result = analyze_files(
        [
            ("results.tsv", b"step\ttrain_loss\tval_loss\n1\t0.3\t\n2\t\t0.21\n"),
            ("converted.out", b"FINAL SINGLE POINT ENERGY    -54.42 eV\n"),
            ("log.lammps", b"Stopping criterion = max iterations\n"),
        ]
    )
    assert [(row["x"], row["split"]) for row in rows(result)[:2]] == [
        ("1", "train"),
        ("2", "validation"),
    ]
    assert rows(result)[-1]["unit"] == "eV"
    assert "最大迭代次数" in result.summary


def test_collection_does_not_publish_an_scf_iterate_as_an_ionic_energy(no_plot: None) -> None:
    raw = (
        b" Iteration 1(2)\n free energy TOTEN = -13.02 eV\n"
        b" FREE ENERGIE OF THE ION-ELECTRON SYSTEM (eV)\n ------\n"
        b" free energy TOTEN = -12.75 eV\n"
    )
    result = analyze(FetchResult(files=(FetchedFile("OUTCAR", raw, len(raw)),)))
    assert first_metric(result.evidence) == "TOTEN 末值 -12.75 eV"
    assert "-13.02" not in result.evidence and "-13.02" not in result.summary
    raw += b" Iteration 2(1)\n free energy TOTEN = -12.99 eV\n"
    partial = analyze(FetchResult(files=(FetchedFile("OUTCAR", raw, len(raw)),)))
    assert not first_metric(partial.evidence)
    assert "缺少完整离子步" in partial.summary and "-12.99" not in partial.evidence
    assert [(r["metric"], r["value"]) for r in rows(partial)] == [
        ("TOTEN", "-12.75"),
        ("unverified_TOTEN", "-13.02"),
        ("unverified_TOTEN", "-12.99"),
    ]


def test_collection_preserves_finite_history_without_hiding_final_nan(no_plot: None) -> None:
    raw = b"epoch,train_loss,val_loss\n0,0.51,0.72\n1,0.34,0.39\n2,nan,inf\n"
    result = analyze(FetchResult(files=(FetchedFile("train.csv", raw, len(raw)),)))
    assert not first_metric(result.evidence) and "非有限值" in result.summary
    assert len(rows(result)) == 4 and "0.34" not in result.evidence
    raw += b"3,0.28,0.33\n"
    recovered = analyze(FetchResult(files=(FetchedFile("train.csv", raw, len(raw)),)))
    assert "0.28" in first_metric(recovered.evidence)


def test_restart_does_not_inherit_old_validation_results(no_plot: None) -> None:
    raw = b"epoch,train_loss,val_loss\n0,0.51,0.71\n1,0.21,0.31\n0,1.3,\n1,1.0,\n"
    result = analyze(FetchResult(files=(FetchedFile("train.csv", raw, len(raw)),)))
    assert "validation" not in result.evidence and "0.31" not in result.summary
    assert "回退" in result.summary
    assert [row["segment"] for row in rows(result) if row["split"] == "validation"] == ["1", "1"]


def test_fetched_tail_rejects_both_partial_edges_of_ionic_log(no_plot: None) -> None:
    raw = b" 8 F= -18 E0= -18.5\n 9 F= -19 E0= -19.5\n 10 F= -20 E0= -2"
    result = analyze(FetchResult(files=(FetchedFile("OSZICAR", raw, len(raw) + 100, True),)))
    assert first_metric(result.evidence) == "E0 末值 -19.5 eV"
    assert {row["source_line"] for row in rows(result)} == {"2"}
    facts = json.loads(result.evidence)
    assert facts["partial"] and facts["tail_sources"] == [1]
