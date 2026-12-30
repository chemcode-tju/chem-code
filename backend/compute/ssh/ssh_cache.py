"""Negotiate verified code over the original SSH stream, then send only request JSON."""

from __future__ import annotations

import hashlib
import io
import json
import shlex
import zlib
from functools import cache
from pathlib import Path
from typing import Any, NamedTuple

# The bootstrap pins the remote loader itself. It must not import from the login
# directory or execute a cached path after checking different bytes.
BOOTSTRAP = """import hashlib,os,sys,zlib
d={loader_id!r}
try:
 p=os.path.expanduser("~/.cache/chem-code/"+d+".py")
 if os.path.realpath(p)!=p:raise OSError()
 f=os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
 try:b=os.read(f,65536)
 finally:os.close(f)
except OSError:
 b=b""
if hashlib.sha256(b).hexdigest()!=d:
 print("L",end="",flush=True)
 b=zlib.decompress(sys.stdin.buffer.read({loader_size}))
 if hashlib.sha256(b).hexdigest()!=d:sys.exit(65)
exec(b)
s=load_program(b,{digest!r},{size})
{run}
"""


class Program(NamedTuple):
    command: str
    loader: bytes
    script: bytes
    digest: str


@cache
def program(source: str, *, warm: bool = False) -> Program:
    """Normalize checkout newlines so native clients share the same cache keys."""
    loader = Path(__file__).with_name("cache_remote.py").read_text(encoding="utf-8").encode()
    script = source.replace("\r\n", "\n").encode()
    digest = hashlib.sha256(script).hexdigest()
    packed, code = zlib.compress(loader, 4), zlib.compress(script, 4)
    bootstrap = BOOTSTRAP.format(
        loader_id=hashlib.sha256(loader).hexdigest(), loader_size=len(packed),
        digest=digest, size=len(code), run="" if warm else "exec(s,{'__name__':'__main__'})",
    )
    return Program("python3 -I -S -B -c " + shlex.quote(bootstrap), packed, code, digest)


def arguments(payload: dict | list) -> bytes:
    return json.dumps(payload, separators=(",", ":")).encode()


def send_request(
    reader: io.BufferedReader, writer: io.BufferedWriter, helper: Program, payload: dict | list
) -> bool:
    """Synchronous counterpart for the tray. Return whether no code was sent."""
    marker = reader.read(1)
    hit = marker == b"H"
    if marker == b"L":
        writer.write(helper.loader)
        writer.flush()
        marker = reader.read(1)
    if marker == b"M":
        writer.write(helper.script)
    elif marker != b"H":
        raise ValueError("Unexpected SSH helper response")
    writer.write(arguments(payload))
    writer.close()
    return hit


async def negotiate(reader: Any, writer: Any, helper: Program, payload: dict | list) -> bytes:
    """No second connection or command replay, even on an empty or read-only home."""
    marker = await reader.readexactly(1)
    if marker == b"L":
        writer.write(helper.loader)
        await writer.drain()
        marker = await reader.readexactly(1)
    if marker not in (b"M", b"H"):
        raise ValueError("Unexpected SSH helper response")
    return (helper.script if marker == b"M" else b"") + arguments(payload)


async def managed_request(
    connection: Any, helper: Program, payload: dict | list
) -> tuple[bytes, bytes, int]:
    """Use the same protocol on a binary channel of an existing AsyncSSH connection."""
    async with connection.create_process(helper.command, encoding=None) as remote:
        encoded = await negotiate(remote.stdout, remote.stdin, helper, payload)
        stdout, stderr = await remote.communicate(encoded)
        return stdout, stderr, remote.exit_status
