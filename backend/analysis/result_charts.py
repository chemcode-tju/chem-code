"""A single, bounded PNG of the latest contiguous segment of each selected series."""

from __future__ import annotations

import threading
from collections import defaultdict
from io import BytesIO
from typing import TYPE_CHECKING

from chemistry_agent.analysis.result_metrics import Point, Series

if TYPE_CHECKING:
    from chemistry_agent.analysis.label_analysis import Label

_PLOT_LOCK = threading.Lock()
_COLORS = ("#0B736F", "#B84E24", "#5351B7", "#9C3D69", "#4277A3", "#836B23")
_LABELS = {
    "loss": "Loss",
    "rmse_e": "Energy RMSE",
    "rmse_e_per_atom": "Energy RMSE per atom",
    "rmse_f": "Force RMSE",
    "mae_e_per_atom": "Energy MAE per atom",
    "mae_f": "Force MAE",
    "raw_fmax": "Raw max. force",
    "single_point": "Single-point energy",
    "FORCE_EVAL": "Total FORCE_EVAL energy",
    "Temp": "Temperature",
    "T": "Temperature",
    "E0": "E0",
    "F": "Free energy",
    "TOTEN": "Free energy (TOTEN)",
    "sigma0": "Energy (sigma=0)",
}


def label_chart(rows: list[Label]) -> bytes:
    """Use separate markers for independent structures. Never interpolate across frames."""
    with _PLOT_LOCK:
        from matplotlib.backends.backend_agg import FigureCanvasAgg
        from matplotlib.figure import Figure
        from matplotlib.ticker import MaxNLocator

        figure = Figure(figsize=(8.8, 3.7), dpi=300)
        canvas = FigureCanvasAgg(figure)
        # IDs are independent structures. Give adjacent and sparse IDs equal
        # categorical spacing so consecutive labels stay legible in a small panel.
        positions = {row.source: index for index, row in enumerate(rows)}
        digits = max(len(str(row.frame)) for row in rows)
        tick_limit = 4 if digits > 5 else 7
        count = min(len(rows), tick_limit)
        ticks = [round(i * (len(rows) - 1) / max(count - 1, 1)) for i in range(count)]
        for index, (field, title, unit) in enumerate(
            (
                ("scf_steps", "SCF iterations", "SCF steps"),
                ("max_force_eV_per_angstrom", "Maximum atomic force", "Max |F| [eV/Å]"),
            ),
            1,
        ):
            axis = figure.add_subplot(1, 2, index)
            axis.set_title(title, loc="left", fontsize=11, fontweight="bold", color="#1B344B")
            axis.set_xlabel("Frame ID")
            axis.set_ylabel(unit)
            axis.set_xticks(ticks, [str(rows[i].frame) for i in ticks])
            axis.set_xlim(-0.5, len(rows) - 0.5)
            if field == "scf_steps":
                axis.yaxis.set_major_locator(MaxNLocator(integer=True))
            axis.set_ylim(bottom=0, top=max(getattr(row, field) for row in rows) * 1.14 or 1)
            axis.grid(axis="y", color="#E1E8EE", linewidth=0.65)
            axis.set_axisbelow(True)
            axis.spines[["top", "right"]].set_visible(False)
            axis.tick_params(labelsize=8, colors="#40576C")
            for flagged, label in ((False, "Unflagged"), (True, "Review")):
                group = [row for row in rows if row.review == flagged]
                if group:
                    axis.scatter(
                        [positions[row.source] for row in group],
                        [getattr(row, field) for row in group],
                        s=34,
                        marker="D" if flagged else "o",
                        color=_COLORS[int(flagged)],
                        edgecolor="white",
                        linewidth=0.6,
                        label=label,
                    )
        figure.suptitle(
            f"VASP reference labels   ·   {len(rows)} frames",
            x=0.06,
            ha="left",
            fontsize=12,
            fontweight="bold",
            color="#1B344B",
        )
        handles, names = axis.get_legend_handles_labels()
        figure.legend(
            handles,
            names,
            loc="upper right",
            bbox_to_anchor=(0.98, 0.999),
            ncol=2,
            frameon=False,
            fontsize=9,
        )
        figure.tight_layout(pad=1.1, w_pad=2)
        output = BytesIO()
        canvas.print_png(output, metadata={"Software": "Chem Code"})
        figure.clear()
        return output.getvalue()


def chart(series: dict[Series, list[Point]]) -> bytes | None:
    """Plot only comparable units on a shared axis. No pyplot session or remote labels."""
    groups = defaultdict(list)
    for key, points in series.items():
        if len(points) < 2 or points[-1].x <= points[0].x:
            continue
        group = (key.source, key.engine, key.metric, key.axis, key.unit)
        if group in groups or len(groups) < 4:
            if len(groups[group]) < len(_COLORS):
                groups[group].append((key.split, points))
    if not groups:
        return None
    with _PLOT_LOCK:
        from matplotlib.backends.backend_agg import FigureCanvasAgg
        from matplotlib.figure import Figure
        from matplotlib.ticker import MaxNLocator

        cols = 1 if len(groups) == 1 else 2
        rows = (len(groups) + cols - 1) // cols
        figure = Figure(figsize=(6.2 if cols == 1 else 8.8, rows * 3.15), dpi=300)
        canvas = FigureCanvasAgg(figure)
        for index, ((source, engine, metric, axis, unit), entries) in enumerate(groups.items()):
            ax = figure.add_subplot(rows, cols, index + 1)
            label = _LABELS.get(metric, metric.replace("_", " "))
            ax.set_title(
                f"{engine}  /  {label}    ·    #{source}",
                fontsize=10,
                loc="left",
                fontweight="bold",
                color="#1B344B",
                pad=12,
            )
            ax.set_xlabel({"line": "Source line", "step": "Step", "epoch": "Epoch"}[axis])
            ax.set_ylabel(f"{metric} [{unit}]" if unit else metric)
            ax.tick_params(labelsize=8, colors="#40576C", length=3)
            ax.ticklabel_format(axis="both", useOffset=False, scilimits=(-4, 5))
            ax.xaxis.set_major_locator(MaxNLocator(nbins=6, integer=True))
            ax.grid(axis="y", color="#E1E8EE", linewidth=0.65)
            ax.set_axisbelow(True)
            ax.spines[["top", "right"]].set_visible(False)
            ax.spines[["left", "bottom"]].set_color("#A7B5C2")
            for n, (split, points) in enumerate(entries):
                color = _COLORS[n]
                ax.plot(
                    [p.x for p in points],
                    [p.value for p in points],
                    linewidth=1.35,
                    color=color,
                    label=split or "all",
                )
                ax.scatter(
                    points[-1].x,
                    points[-1].value,
                    color=color,
                    edgecolor="white",
                    linewidth=0.65,
                    s=23,
                    zorder=4,
                )
            if any(split for split, _ in entries):
                ax.legend(frameon=False, fontsize=8, ncol=2 if len(entries) > 3 else 1)
        figure.tight_layout(pad=1.3, w_pad=2.3, h_pad=1.8)
        image = BytesIO()
        canvas.print_png(image, metadata={"Software": "Chem Code"})
        figure.clear()
        return image.getvalue()
