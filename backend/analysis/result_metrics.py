"""Extract allow-listed numeric series from text, never running a job's parser or code."""

from __future__ import annotations

import csv
import json
import math
import re
from collections import deque
from dataclasses import dataclass, field
from typing import NamedTuple

from chemistry_agent.compute.slurm.slurm_remote import lammps_md, vasp_convergence

MAX_SERIES = 64
MAX_POINTS = 4096
MAX_LINE = 16_384
NUMBER = r"[+-]?(?:\d{1,30}(?:\.\d{0,30})?|\.\d{1,30})(?:[dDeE][+-]?\d{1,3})?"
_NUMBER = re.compile(NUMBER)
_NONFINITE = re.compile(r"[-+]?(?:nan|inf(?:inity)?)", re.I)


class Series(NamedTuple):
    source: int
    engine: str
    split: str
    axis: str
    metric: str
    unit: str

    @property
    def timeline(self) -> tuple[int, str, str]:
        return self.source, self.engine, self.axis


class Point(NamedTuple):
    x: int
    value: float
    line: int


@dataclass
class Metrics:
    series: dict[Series, deque[Point]] = field(default_factory=dict)
    signals: dict[tuple[int, str], int] = field(default_factory=dict)
    rollbacks: dict[tuple[int, str, str], list[int]] = field(default_factory=dict)
    invalid_last: set[Series] = field(default_factory=set)
    limited: bool = False

    def signal(self, source: int, label: str, line: int) -> None:
        """Keep the last occurrence of each fixed signal, not arbitrary log text."""
        if len(self.signals) < 80 or (source, label) in self.signals:
            self.signals[source, label] = line
        else:
            self.limited = True

    def add(self, series: Series, x: int, value: object, line: int) -> None:
        if not isinstance(value, (int, float, str)):
            return
        text = str(value).strip()
        previous = self.series.get(series)
        if previous and x < previous[-1].x:
            # A restart also invalidates less frequently sampled validation
            # columns. Don't count their first new observation as a second reset.
            breaks = self.rollbacks.setdefault(series.timeline, [])
            if not breaks or breaks[-1] <= previous[-1].line:
                breaks.append(line)
        if not _NUMBER.fullmatch(text):
            if _NONFINITE.fullmatch(text):
                self.signal(series.source, "指标出现非有限值", line)
                if previous:
                    self.invalid_last.add(series)
            return
        literal = text.lower().replace("d", "e")
        number = float(literal)
        underflow = number == 0 and any(c in "123456789" for c in literal.partition("e")[0])
        if underflow or not math.isfinite(number) or abs(number) > 1e100:
            self.signal(series.source, "指标超出可表示范围", line)
            if previous:
                self.invalid_last.add(series)
            return
        self.invalid_last.discard(series)
        if series not in self.series:
            if len(self.series) >= MAX_SERIES:
                self.limited = True
                return
            self.series[series] = deque(maxlen=MAX_POINTS)
        points = self.series[series]
        self.limited |= len(points) >= MAX_POINTS
        points.append(Point(x, number, line))


_UNITS = {
    "ev": "eV",
    "mev": "meV",
    "ha": "Hartree",
    "eh": "Hartree",
    "hartree": "Hartree",
    "a.u.": "a.u.",
    "au": "a.u.",
    "kcal/mol": "kcal/mol",
    "kj/mol": "kJ/mol",
    "k": "K",
    "fs": "fs",
    "ps": "ps",
    "gpa": "GPa",
    "bar": "bar",
    "atm": "atm",
}
for _base in ("ev", "mev", "ha", "hartree", "kcal/mol", "kj/mol"):
    for _suffix in ("atom", "a", "bohr"):
        _UNITS[f"{_base}/{_suffix}"] = f"{_UNITS[_base]}/{'Å' if _suffix == 'a' else _suffix}"
_UNIT_SUFFIX = re.compile(
    r"(?:^|[\s_\[(])((?:mev|ev|ha|eh|hartree|a\.u\.|au|kcal/mol|kj/mol|k|fs|ps|gpa|bar|atm)"
    r"(?:(?:\s*/\s*|_per_|_)(?:atom|angstrom|[aå]|bohr))?)\s*[\])]?$",
    re.I,
)
_SPLITS = {
    "train": "train",
    "training": "train",
    "trn": "train",
    "opt": "train",
    "val": "validation",
    "valid": "validation",
    "validation": "validation",
    "eval": "eval",
    "test": "test",
    "tst": "test",
}
_AXES = {
    "epoch": "epoch",
    "epochs": "epoch",
    "step": "step",
    "global_step": "step",
    "iteration": "step",
    "iter": "step",
}
_KNOWN = {
    "loss",
    "total_loss",
    "energy",
    "energy_per_atom",
    "force",
    "forces",
    "fmax",
    "temperature",
    "pressure",
    "potential_energy",
    "total_energy",
    "time",
    "lr",
    "learning_rate",
}
_ERROR = re.compile(
    r"(?:(rmse|mse|mae|loss|r2)_?(e_per_atom|energy_per_atom|energy|forces?|stress|virials?|e|f|s)?"
    r"|(e_per_atom|energy_per_atom|energy|forces?|stress|virials?|e|f|s)_(rmse|mse|mae|loss|r2))"
)


def _unit(value: object) -> str:
    if not isinstance(value, str) or len(value) > 32:
        return ""
    normalized = value.casefold().replace("angstrom", "a").replace("å", "a").replace(" ", "")
    return _UNITS.get(normalized.replace("_per_", "/").replace("_", "/"), "")


def _field(name: str) -> tuple[str, str, str] | None:
    """Only recognized column names and explicit units cross the evidence boundary."""
    if not isinstance(name, str) or len(name) > 100:
        return None
    name = name.strip().casefold()
    unit = ""
    if match := _UNIT_SUFFIX.search(name):
        unit = _unit(match[1])
        name = name[: match.start()]
    key = re.sub(r"[\s_./-]+", "_", name).strip("_")
    split = ""
    if key.partition("_")[0] in _SPLITS:
        first, _, key = key.partition("_")
        split = _SPLITS[first]
    elif key.rpartition("_")[2] in _SPLITS:
        key, _, last = key.rpartition("_")
        split = _SPLITS[last]
    if key in _AXES:
        return "", _AXES[key], ""
    if key in _KNOWN:
        return split, key, unit
    if match := _ERROR.fullmatch(key):
        stat, quantity = match[1] or match[4], match[2] or match[3]
        quantity = {
            "energy": "e",
            "energy_per_atom": "e_per_atom",
            "forces": "f",
            "force": "f",
            "stress": "s",
        }.get(quantity, quantity)
        return split, f"{stat}_{quantity}" if quantity else stat, unit
    return None


def _index(value: object) -> int | None:
    if not isinstance(value, (int, float, str)):
        return None
    text = str(value).strip()
    return int(text.partition(".")[0]) if re.fullmatch(r"\d{1,15}(?:\.0+)?", text) else None


def _row(
    data: Metrics,
    source: int,
    line: int,
    fields: list[tuple[tuple[str, str, str], object]],
    default: str = "",
) -> None:
    axes = {name: _index(v) for (_, name, _), v in fields if name in ("epoch", "step")}
    axis = next((key for key in ("step", "epoch") if axes.get(key) is not None), "line")
    x = axes.get(axis, line)
    if x is None or (axes and axis == "line"):
        return
    for (split, name, unit), value in fields:
        if name not in ("step", "epoch"):
            data.add(Series(source, "Metrics", split or default, axis, name, unit), x, value, line)


def _head(heads: dict[str, int], head: object) -> str | None:
    """Give untrusted model head names local ordinals, keeping series distinct."""
    if not isinstance(head, str) or not head:
        return ""
    if len(heads) >= MAX_SERIES and head not in heads:
        return None
    return f"head{heads.setdefault(head, len(heads) + 1)}"


def _json_row(data: Metrics, source: int, line: int, obj: dict, heads: dict[str, int]) -> None:
    mode = obj.get("mode") or obj.get("split")
    split = _SPLITS.get(mode.casefold(), "") if isinstance(mode, str) else ""
    units = obj["units"] if isinstance(obj.get("units"), dict) else {}
    suffix = _head(heads, obj.get("head"))
    if suffix is None:
        data.limited = True
        return

    fields = []
    for key, value in list(obj.items())[:80]:
        if isinstance(value, dict) and key in {*_SPLITS, "metrics"}:
            part = _SPLITS.get(key, split)
            for nested, numeric in list(value.items())[:40]:
                if spec := _field(nested):
                    unit = spec[2] or _unit(units.get(nested))
                    fields.append(((spec[0] or part, spec[1], unit), numeric))
        elif (spec := _field(key)) and not isinstance(value, (dict, list)):
            fields.append(((*spec[:2], spec[2] or _unit(units.get(key))), value))
    if suffix:
        fields = [
            ((" ".join(filter(None, [s or split, suffix])), n, u), v) for (s, n, u), v in fields
        ]
    _row(data, source, line, fields, split)


def parse_json(data: Metrics, source: int, text: str) -> bool:
    """Read multiline objects or arrays while retaining each record's starting line."""
    decoder = json.JSONDecoder(parse_int=str, parse_float=str)
    heads: dict[str, int] = {}
    start, line = 0, 1
    array = text.lstrip().startswith("[")
    if array:
        start = text.index("[") + 1
        line += text.count("\n", 0, start)
    while start < len(text):
        record = re.compile(r"\s*,?\s*").match(text, start).end()
        line += text.count("\n", start, record)
        if record == len(text) or text[record] == "]":
            break
        try:
            obj, end = decoder.raw_decode(text, record)
        except (ValueError, RecursionError):
            return start > 0
        if isinstance(obj, dict):
            _json_row(data, source, line, obj, heads)
        line += text.count("\n", record, end)
        start = end
    return True


_AXIS_LOG = re.compile(r"\b(epoch|step|iteration)\b[\s:=#\[]*(\d{1,15})(?![\d.])", re.I)
_HEAD_LOG = re.compile(r"\bhead\s*[:=]\s*([^,\s]{1,64})", re.I)
_LOG = re.compile(
    r"(?<![\w.])((?:(?:train(?:ing)?|valid(?:ation)?|val|test|eval)[ /_.-])?"
    r"(?:(?:force|energy|forces|total)[ _])?(?:loss|rmse|mae|mse|energy|forces?|fmax|lr)"
    r"(?:[_./ -](?:e_per_atom|energy_per_atom|forces?|energy|atom|stress|e|f))?)"
    r"\s*[:=]\s*(" + NUMBER + r"|[-+]?(?:nan|inf))(?![\w.])"
    r"(?:\s*\[?((?:mev|ev|ha|hartree|kcal/mol|kj/mol)(?:\s*/\s*(?:atom|angstrom|[aå]|bohr))?)\b)?",
    re.I,
)


def _training_log(data: Metrics, source: int, line: int, text: str, heads: dict[str, int]) -> None:
    axis = _AXIS_LOG.search(text)
    if not axis:
        return
    fields = [(("", _AXES[axis[1].lower()], ""), axis[2])]
    head = _HEAD_LOG.search(text)
    suffix = _head(heads, head[1]) if head else ""
    if suffix is None:
        data.limited = True
        return
    for match in _LOG.finditer(text):
        if key := _field(f"{match[1]} {match[3] or ''}"):
            fields.append((((key[0] + " " + suffix).strip(), *key[1:]), match[2]))
    _row(data, source, line, fields)


# Log indicators are observations in the parsed window. A normal exit is not
# evidence that a chemistry objective was met.
_SIGNALS = [
    (r"out[ _]of[ _]memory|oom[-_ ]kill|memory allocation failed", "内存或显存不足"),
    (r"time limit exceeded|due to time limit|DUE TO TIME_LIMIT", "作业超时"),
    (r"segmentation fault|sigsegv", "进程段错误"),
    (r"traceback \(most recent call last\)|^RuntimeError:", "Python 异常"),
    (r"^\s*ERROR:.*(?:lost atoms|non-numeric)", "LAMMPS 原子丢失或数值异常"),
    (r"\b(?:ZBRENT: fatal error|BRMIX: very serious problems|ZHEGV failed)", "VASP 数值错误"),
    (
        r"\bSCF (?:run )?(?:NOT converged|failed to converge|did not converge)|"
        r"maximum number of SCF iterations reached",
        "SCF 未收敛标记",
    ),
    (r"\bSCF (?:run )?converged (?:in|after)", "SCF 收敛标记"),
    (r"reached required accuracy\s*[-–]\s*stopping structural", "VASP 结构优化达标标记"),
    (r"aborting loop because EDIFF is reached", "VASP 电子步 EDIFF 达标标记"),
    (
        r"geometry optimization (?:completed|has converged)|the optimization has converged",
        "几何优化达标标记",
    ),
    (
        r"maximum number of (?:geometry )?optimization (?:steps|cycles) reached|"
        r"optimization (?:has )?not converged",
        "几何优化未达标标记",
    ),
    (r"ORCA TERMINATED NORMALLY", "ORCA 正常结束标记"),
    (r"ORCA finished by error termination|ORCA TERMINATED ABNORMALLY", "ORCA 异常结束标记"),
    (r"Stopping criterion\s*=\s*energy tolerance", "LAMMPS 能量阈值停止标记"),
    (r"Stopping criterion\s*=\s*force tolerance", "LAMMPS 力阈值停止标记"),
    (r"Stopping criterion\s*=\s*max iterations", "LAMMPS 达到最大迭代次数"),
]
_SIGNALS = [(re.compile(pattern, re.I), label) for pattern, label in _SIGNALS]
_VASP_STEP = re.compile(r"^\s*(\d{1,15})\s+(?:T|F)\s*=")
_VASP_PAIR = re.compile(r"\b(E0|EK|T|E|F)\s*=\s*(\S+)")
_ENERGY = re.compile(
    rf"^\s*ENERGY\|\s*Total FORCE_EVAL[^\n]*?energy\s*\[([^\]]+)\]\s*:\s*({NUMBER})(?:\s|$)", re.I
)
_ORCA = re.compile(rf"^\s*FINAL SINGLE POINT ENERGY\s+({NUMBER})(?:\s+(\S+))?\s*$", re.I)
_TOTEN = re.compile(rf"^\s*free\s+energy\s+TOTEN\s*=\s*({NUMBER})\s+eV\b", re.I)
_SIGMA = re.compile(rf"energy\(sigma->0\)\s*=\s*({NUMBER})(?:\s|$)", re.I)


def _chemistry(data: Metrics, source: int, line: int, text: str, ionic: bool) -> bool:
    if match := _VASP_STEP.match(text):
        # The relaxation footer's "d E" is an energy change, not the MD total E.
        fields = dict(_VASP_PAIR.findall(re.split(r"\s+d\s*E\s*=", text, maxsplit=1)[0]))
        if "E0" in fields and "F" in fields:
            for key, value in fields.items():
                unit = "K" if key == "T" else "eV"
                data.add(Series(source, "VASP", "", "step", key, unit), int(match[1]), value, line)
    elif match := _TOTEN.match(text):
        name = "TOTEN" if ionic else "unverified_TOTEN"
        data.add(Series(source, "VASP", "", "line", name, "eV"), line, match[1], line)
    elif match := _SIGMA.search(text):
        name = "sigma0" if ionic else "unverified_sigma0"
        data.add(Series(source, "VASP", "", "line", name, "eV"), line, match[1], line)
    elif match := _ENERGY.match(text):
        unit = _UNITS.get(match[1].lower(), "")
        data.add(Series(source, "CP2K", "", "line", "FORCE_EVAL", unit), line, match[2], line)
    elif match := _ORCA.match(text):
        unit = _unit(match[2].strip("[]()")) if match[2] else "Hartree"
        data.add(Series(source, "ORCA", "", "line", "single_point", unit), line, match[1], line)
    else:
        return False
    return True


def _table_header(text: str) -> tuple[str, dict[int, tuple[str, str, str]], int] | None:
    for sep in ("\t", ",", ";", " "):
        if sep not in text:
            continue
        names = _cells(text.lstrip("# "), sep)
        if not 2 <= len(names) <= 128:
            continue
        fields = {i: key for i, name in enumerate(names) if (key := _field(name))}
        if sep == " " and not any(spec[1] in {"step", "epoch"} for spec in fields.values()):
            return None
        if any(spec[1] not in {"step", "epoch"} for spec in fields.values()):
            return sep, fields, len(names)
        if sep != " ":
            break
    return None


def _cells(text: str, sep: str) -> list[str]:
    if sep == " ":
        return text.split()
    try:
        return next(csv.reader([text], delimiter=sep, strict=True))
    except (csv.Error, StopIteration):
        return []


@dataclass
class Thermo:
    """Track unit changes and restarts without inferring a timestep or missing units."""

    style: str = ""
    norm: str = ""
    compute: str = ""
    stage: str = ""
    fields: dict[int, tuple[str, str]] = field(default_factory=dict)
    width: int = 0

    def read(self, data: Metrics, source: int, line: int, text: str) -> bool:
        cells = text.split()
        command = cells[0]
        if cells[:3] == ["Unit", "style", ":"] and len(cells) >= 4:
            command = "units"
            cells = [command, cells[3]]
        if command in {"LAMMPS", "run", "minimize", "Loop", "units", "thermo_modify", "compute"}:
            self.fields.clear()
            if command == "units" and len(cells) > 1:
                known = cells[1] in {
                    "metal",
                    "real",
                    "lj",
                    "electron",
                    "si",
                    "cgs",
                    "micro",
                    "nano",
                }
                self.style = f"units {cells[1]}\n" if known else ""
            elif command == "thermo_modify" and "norm" in cells:
                self.norm = text + "\n"
            elif command == "compute" and len(cells) > 3 and cells[3] == "temp":
                self.compute = f"c_{cells[1]}"
            elif command in {"run", "minimize"}:
                self.stage = "MD" if command == "run" else "minimize"
            elif command == "LAMMPS":
                self.style = self.norm = self.compute = self.stage = ""
            return False
        if command == "Step" and len(cells) <= 128:
            # Match the existing monitor's units even when no temperature column is present.
            units = lammps_md(self.style + self.norm)
            names = {
                "Temp": units["temperature_unit"],
                "Press": units["pressure_unit"],
                **{
                    name: units["energy_unit"]
                    for name in ("PotEng", "TotEng", "KinEng", "E_pair", "E_mol", "Enthalpy")
                },
            }
            if self.compute:
                names[self.compute] = units["temperature_unit"]
            self.fields = {
                i: (
                    "Temp_compute" if name == self.compute else name,
                    "" if names[name].startswith("原生单位") else names[name],
                )
                for i, name in enumerate(cells)
                if name in names
            }
            self.width = len(cells)
            return bool(self.fields)
        if self.fields and len(cells) == self.width and (step := _index(command)) is not None:
            for i, (name, unit) in self.fields.items():
                data.add(
                    Series(source, "LAMMPS", self.stage, "step", name, unit), step, cells[i], line
                )
            return True
        return False


def parse(data: Metrics, source: int, text: str, offset: int = 0, header: str = "") -> None:
    """Parse complete records independently, so malformed lines cannot suppress later data."""
    table = _table_header(header) if header else None
    heads: dict[str, int] = {}
    thermo = Thermo()
    cp2k_table = False
    iterations: dict[int, int] = {}
    forces = "TOTAL-FORCE (eV/Angst)" in text
    outcar = forces or "TOTEN" in text
    ionic_until, pending_ionic = 0, 0
    for line, raw in enumerate(text.splitlines(keepends=True), start=offset + 1):
        if len(raw) > MAX_LINE:
            data.limited = True
            continue
        row = raw.strip()
        if not row:
            continue
        if not raw.endswith(("\n", "\r")) and _VASP_STEP.match(row):
            data.signal(source, "未换行的 VASP 离子步记录，已跳过", line)
            continue
        if row.startswith("{"):
            try:
                obj = json.loads(row, parse_int=str, parse_float=str)
            except (ValueError, RecursionError):
                continue
            if isinstance(obj, dict):
                _json_row(data, source, line, obj, heads)
            continue
        if table:
            sep, fields, width = table
            # A trailing tab can be an intentionally empty validation column.
            cells = _cells(raw.rstrip("\r\n"), sep)
            if len(cells) == width and any(_NUMBER.fullmatch(v.strip()) for v in cells[:128]):
                _row(data, source, line, [(spec, cells[i]) for i, spec in fields.items()])
                continue
        if row.startswith("#") and "Step" in row and "Kin.[a.u.]" in row:
            cp2k_table = "Temp[K]" in row and "Pot.[a.u.]" in row and "Time[fs]" in row
            if cp2k_table:
                table = None
                continue
        if cp2k_table and row[0].isdigit():
            cells = row.split()
            if len(cells) >= 5 and (step := _index(cells[0])) is not None:
                for i, name, unit in (
                    (1, "time", "fs"),
                    (2, "kinetic", "a.u."),
                    (3, "temperature", "K"),
                    (4, "potential", "a.u."),
                ):
                    data.add(Series(source, "CP2K", "", "step", name, unit), step, cells[i], line)
                continue
        if thermo.read(data, source, line, row):
            table = None
            continue
        # OUTCAR repeats TOTEN inside the electronic solver. Only the explicit
        # ionic summary is comparable with another completed ionic step.
        if outcar and "Iteration" in row:
            if match := re.search(r"\bIteration\s+(\d{1,15})\s*\(", row):
                pending_ionic, ionic_until = line, 0
                if forces:
                    iterations[int(match[1])] = line
        if row.startswith("FREE ENERGIE OF THE ION-ELECTRON SYSTEM"):
            ionic_until = line + 5
        if "TOTEN" in row and _TOTEN.match(row):
            pending_ionic = 0 if line <= ionic_until else line
        if _chemistry(data, source, line, row, line <= ionic_until):
            continue
        if row[0] in "+-.0123456789" and not any(c.isalpha() for c in row):
            continue
        for pattern, label in _SIGNALS:
            if pattern.search(row):
                data.signal(source, label, line)
        if _AXIS_LOG.search(row):
            _training_log(data, source, line, row, heads)
        elif table is None or row.startswith(("#", "epoch", "step")):
            table = _table_header(row) or table
    if pending_ionic:
        data.signal(source, "VASP 最新一轮缺少完整离子步能量汇总", pending_ionic)
        data.invalid_last.update(
            key for key in data.series if key.source == source and key.engine == "VASP"
        )
    if forces and iterations:
        try:
            # No input geometry is required. This is the raw maximum over all
            # atoms, not a force projected onto unconstrained or NEB coordinates.
            values = vasp_convergence(text, "", "")["force_points"]
        except (ValueError, OverflowError):
            return
        for step, value in values:
            if step in iterations:
                data.add(
                    Series(source, "VASP", "", "step", "raw_fmax", "eV/Å"),
                    step,
                    value,
                    iterations[step],
                )
