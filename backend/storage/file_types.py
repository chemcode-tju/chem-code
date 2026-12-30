"""Shared limits and file classifications for workspace and project files."""

import re

OUTPUT_SUFFIXES = {
    ".vasp",
    ".poscar",
    ".contcar",
    ".xdatcar",
    ".data",
    ".lmp",
    ".cell",
    ".xtc",
    ".trr",
    ".top",
    ".itp",
    ".xyz",
    ".extxyz",
    ".cif",
    ".pdb",
    ".gro",
    ".traj",
    ".dump",
    ".lammpstrj",
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
    ".pdf",
    ".zip",
    ".csv",
    ".tsv",
    ".json",
    ".txt",
    ".md",
    ".py",
    ".sh",
    ".inp",
    ".in",
    ".out",
    ".log",
}
INTERNAL_FILES = {"platform-history.json", "credentials.json", "auth.json", "config.json"}
MAX_FILE_BYTES = 128 * 1024 * 1024
PREVIEW_BYTES = 256 * 1024
TRAJECTORY_BLOCK = 8 * 1024 * 1024
TRAJECTORY_EXTENSIONS = {
    ".xyz",
    ".extxyz",
    ".traj",
    ".gro",
    ".xtc",
    ".trr",
    ".pdb",
    ".cif",
    ".mmcif",
    ".chgcar",
    ".chg",
    ".chgdiff",
    ".parchg",
    ".locpot",
    ".elfcar",
    ".lammpstrj",
    ".dump",
    ".xdatcar",
    ".vasp",
    ".poscar",
    ".contcar",
}
TRAJECTORY_NAME = re.compile(
    r"^(?:xdatcar|poscar|contcar|dump|chgcar|chg|chgdiff|aeccar[012]|parchg|locpot|elfcar)(?:$|[._-])",
    re.IGNORECASE,
)
GZIP_TRAJECTORY = re.compile(r"\.(?:xyz|extxyz|dump|lammpstrj)\.gz$", re.IGNORECASE)

MEDIA_TYPES = {
    ".pdf": "application/pdf",
    ".avif": "image/avif",
    ".bmp": "image/bmp",
    ".gif": "image/gif",
    ".ico": "image/x-icon",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".flac": "audio/flac",
    ".oga": "audio/ogg",
    ".ogg": "audio/ogg",
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".ogv": "video/ogg",
}
XDATCAR_NAME = re.compile(r"^(?:xdatcar)(?:$|[._-])|\.xdatcar$", re.IGNORECASE)
