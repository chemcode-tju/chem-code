"""Convert uploaded structures to viewer extxyz, without persisting user files."""

import asyncio
from io import StringIO
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Query, Request
from fastapi.responses import PlainTextResponse

from chemistry_agent.core.errors import AgentError

MAX_UPLOAD_BYTES = 32 * 1024 * 1024
MAX_OUTPUT_BYTES = 64 * 1024 * 1024
MAX_TOTAL_ATOMS = 1_000_000
MAX_FRAMES = 10_000
FORMATS = {
    "cif",
    "extxyz",
    "vasp",
    "vasp-xdatcar",
    "lammps-dump-text",
    "lammps-data",
    "gromacs",
    "proteindatabank",
}
router = APIRouter(prefix="/structures", tags=["structures"])


def detect_format(filename: str, text: str) -> str:
    """Use explicit formats only; never let ASE resolve a user-supplied path."""
    name = Path(filename).name.lower()
    suffix = Path(name).suffix
    if text.lstrip().startswith("ITEM: TIMESTEP"):
        return "lammps-dump-text"
    if name.startswith("xdatcar") or suffix == ".xdatcar":
        return "vasp-xdatcar"
    if name.startswith(("poscar", "contcar")) or suffix in {".vasp", ".poscar", ".contcar"}:
        return "vasp"
    formats = {
        ".cif": "cif",
        ".xyz": "extxyz",
        ".extxyz": "extxyz",
        ".gro": "gromacs",
        ".pdb": "proteindatabank",
        ".data": "lammps-data",
        ".lmp": "lammps-data",
        ".lammpstrj": "lammps-dump-text",
        ".dump": "lammps-dump-text",
    }
    if suffix not in formats:
        raise ValueError("无法识别转换格式。XTC/TRR 请在查看器中和 GRO 或单模型 PDB 一起打开。")
    return formats[suffix]


def convert_structure(
    content: bytes,
    filename: str,
    file_format: str = "auto",
    type_map: str = "",
    units: str = "metal",
    atom_style: str = "auto",
) -> tuple[str, int, str]:
    """Return extxyz, frame count and resolved format, rejecting partial conversions."""
    from ase.io import iread

    from chemistry_agent.compute.structure_frames import (
        data_frame,
        dump_frames,
        frame_text,
        gro_frames,
        parse_elements,
    )

    try:
        text = content.decode("utf-8-sig")
        selected = detect_format(filename, text) if file_format == "auto" else file_format
        if selected not in FORMATS:
            raise ValueError("不支持此文件格式。")
        elements = parse_elements(type_map)
        if selected == "lammps-dump-text":
            frames = dump_frames(text, elements, units)
        elif selected == "lammps-data":
            frames = iter([data_frame(text, elements, units, atom_style)])
        elif selected == "gromacs":
            frames = gro_frames(text)
        else:
            frames = iread(StringIO(text), format=selected, index=":")
        output = StringIO()
        total_atoms = frame_count = 0
        for frame_count, atoms in enumerate(frames, start=1):
            total_atoms += len(atoms)
            if frame_count > MAX_FRAMES or total_atoms > MAX_TOTAL_ATOMS:
                raise ValueError("结构转换超出帧数或总原子数限制，请先拆分轨迹。")
            output.write(frame_text(atoms))
            if output.tell() > MAX_OUTPUT_BYTES:
                raise ValueError("转换结果超过 64 MiB，请先拆分轨迹。")
        if frame_count == 0:
            raise ValueError("文件中没有有效结构帧。")
        return output.getvalue(), frame_count, selected
    except (
        ValueError,
        TypeError,
        KeyError,
        IndexError,
        RuntimeError,
        OSError,
        AssertionError,
    ) as exc:
        raise AgentError("invalid_structure", f"结构读取失败：{exc}", 422) from exc


def extxyz_to_poscar(text: str) -> str:
    """Restore fractional and Cartesian constraints when exporting a saved geometry."""
    from ase.io import read

    from chemistry_agent.compute.constraints import poscar_text, restore_constraints

    atoms = read(StringIO(text), format="extxyz")
    restore_constraints(atoms)
    return poscar_text(atoms)


@router.post("/convert", response_class=PlainTextResponse)
async def convert_upload(
    request: Request,
    filename: str = Query(min_length=1, max_length=255),
    file_format: str = Query(default="auto", alias="format", max_length=32),
    type_map: str = Query(default="", max_length=1000),
    units: Literal["metal", "real"] = "metal",
    atom_style: Literal["auto", "atomic", "full", "charge", "molecular"] = "auto",
) -> PlainTextResponse:
    chunks = bytearray()
    async for chunk in request.stream():
        if len(chunks) + len(chunk) > MAX_UPLOAD_BYTES:
            raise AgentError("structure_too_large", "转换上传上限为 32 MiB。", 413)
        chunks.extend(chunk)
    converted, count, selected = await asyncio.to_thread(
        convert_structure,
        bytes(chunks),
        filename,
        file_format,
        type_map,
        units,
        atom_style,
    )
    return PlainTextResponse(
        converted, headers={"X-Structure-Frames": str(count), "X-Structure-Format": selected}
    )
