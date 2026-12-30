"""Run generated ASE code in a deny-by-default macOS sandbox; never fall back to exec."""

import asyncio
import json
import os
import signal
import sys
import sysconfig
from pathlib import Path

from chemistry_agent.core.errors import AgentError


def sandbox_python() -> Path:
    """Launch the macOS framework runtime directly, without a second GUI launcher."""
    binary = Path(sys.base_prefix) / "Resources/Python.app/Contents/MacOS/Python"
    if (
        sys.prefix != sys.base_prefix
        and sysconfig.get_config_var("PYTHONFRAMEWORK")
        and binary.is_file()
    ):
        return binary.resolve()
    return Path(sys.executable).resolve()


def runtime_libraries(stdlib: Path) -> list[Path]:
    """Resolve only the framework and linked libraries used by Python's scientific I/O."""
    paths = []
    framework = Path(sys.base_prefix).resolve() / "Python"
    if framework.is_file():
        paths.append(framework)
    for module, name in (
        ("_CTYPES", "ffi"),
        ("_BZ2", "bz2"),
        ("_LZMA", "lzma"),
        ("_SQLITE3", "sqlite3"),
        ("_HASHLIB", "crypto"),
        ("ZLIB", "z"),
    ):
        flags = sysconfig.get_config_var(f"MODULE_{module}_LDFLAGS") or ""
        directories = [
            stdlib.parent,
            *(Path(arg[2:]) for arg in flags.split() if arg.startswith("-L/")),
        ]
        for directory in directories:
            # Homebrew linker flags can point to a keg removed by a formula update.
            if (
                not directory.exists()
                and len(directory.parents) >= 4
                and directory.parents[2].name == "Cellar"
            ):
                directory = directory.parents[3] / "opt" / directory.parents[1].name / "lib"
            library = (directory / f"lib{name}.dylib").resolve()
            if (
                library.is_file()
                and library.name.startswith(f"lib{name}.")
                and library.suffix == ".dylib"
            ):
                paths.append(library)
                break
    return paths


def sandbox_profile(directory: Path, interpreter: Path | None = None) -> str:
    """Only the job directory is writable; user files, network and IPC are unavailable."""
    interpreter = interpreter or sandbox_python()
    prefix = Path(sys.prefix).resolve()
    if prefix == Path.home() or prefix in Path.home().parents:
        raise AgentError("unsafe_python_prefix", "需要独立 Python 环境运行建模代码。", 503)
    readable = [
        str(prefix),
        str(directory.resolve()),
        "/System",
        "/usr/lib",
        "/usr/share",
        "/private/var/db/dyld",
        "/Library/Apple",
    ]
    rules = " ".join(f"(subpath {json.dumps(path)})" for path in readable)
    # A venv keeps site-packages inside its prefix, but shares the base interpreter's
    # standard library. Grant that library only, excluding unrelated installed packages.
    if sys.prefix != sys.base_prefix:
        stdlib = Path(sysconfig.get_path("stdlib")).resolve()
        if stdlib.name != f"python{sys.version_info.major}.{sys.version_info.minor}":
            raise AgentError("unsafe_python_prefix", "无法定位独立的 Python 标准库。", 503)
        rules += (
            f" (require-all (subpath {json.dumps(str(stdlib))})"
            f" (require-not (subpath {json.dumps(str(stdlib / 'site-packages'))}))"
            f" (require-not (subpath {json.dumps(str(stdlib / 'dist-packages'))})))"
            f" (literal {json.dumps(str(interpreter))})"
        )
        rules += "".join(f" (literal {json.dumps(str(lib))})" for lib in runtime_libraries(stdlib))
    return f"""(version 1)
(deny default)
(allow file-read* {rules} (literal "/dev/null") (literal "/dev/urandom")
 (literal "/dev/random") (literal "/private/etc/localtime")
 (literal "/") (literal "/usr") (literal "/etc") (literal "/private/etc/passwd"))
(allow file-read-metadata)
(allow file-write* (subpath {json.dumps(str(directory.resolve()))}) (literal "/dev/null"))
(allow process-exec (literal {json.dumps(str(interpreter))}))
(allow process-info*)
(allow sysctl-read)
"""


async def execute_model(directory: Path, code: str, *, output_format: str = "extxyz") -> str:
    """Bound runtime and outputs, strip credentials, and retain the exact source for review."""
    executable = Path("/usr/bin/sandbox-exec")
    (directory / "model.py").write_text(code)
    if sys.platform != "darwin" or not await asyncio.to_thread(executable.exists):
        raise AgentError(
            "modeling_sandbox_unavailable",
            "此环境没有受限建模执行器；代码已保留，可下载运行后上传结构。不会无隔离执行。",
            503,
        )
    interpreter = await asyncio.to_thread(sandbox_python)
    profile = await asyncio.to_thread(sandbox_profile, directory, interpreter)
    (directory / "sandbox.sb").write_text(profile)
    # The launcher lives outside the writable job directory and is read through the Python prefix
    # only via -c; model code cannot alter the limits applied before it runs.
    analysis = output_format == "json"
    cpu_limit = 300 if analysis else 20
    file_limit = 64 * 1024 * 1024 if analysis else 2097152
    launcher = (
        "import resource, runpy; "
        f"resource.setrlimit(resource.RLIMIT_CPU, ({cpu_limit}, {cpu_limit})); "
        f"resource.setrlimit(resource.RLIMIT_FSIZE, ({file_limit}, {file_limit})); "
        "resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64)); "
        "runpy.run_path('model.py', run_name='__main__')"
    )
    environment = {
        "PATH": str(Path(sys.executable).parent),
        "HOME": str(directory),
        "TMPDIR": str(directory),
        "MPLBACKEND": "Agg",
        "MPLCONFIGDIR": str(directory / ".mplconfig"),
        "OMP_NUM_THREADS": "1",
        "OPENBLAS_NUM_THREADS": "1",
        "MKL_NUM_THREADS": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
        "LC_ALL": "en_US.UTF-8",
    }
    if sys.prefix != sys.base_prefix:
        # Preserve pyvenv.cfg discovery when running the resolved executable.
        environment["__PYVENV_LAUNCHER__"] = sys.executable
    log_path = directory / "execution.log"
    with log_path.open("wb") as log:
        process = await asyncio.create_subprocess_exec(
            str(executable),
            "-f",
            str(directory / "sandbox.sb"),
            str(interpreter),
            "-I",
            "-B",
            "-c",
            launcher,
            cwd=directory,
            env=environment,
            stdout=log,
            stderr=log,
            start_new_session=True,
        )
        try:
            await asyncio.wait_for(process.wait(), timeout=600 if analysis else 30)
        except (TimeoutError, asyncio.CancelledError) as exc:
            if process.returncode is None:
                os.killpg(process.pid, signal.SIGKILL)
            await process.wait()
            if isinstance(exc, asyncio.CancelledError):
                raise
            raise AgentError(
                "modeling_timeout",
                f"代码执行超过 {600 if analysis else 30} 秒，已停止该进程。",
                422,
            ) from exc
    if log_path.is_symlink():
        raise AgentError("invalid_model_output", "建模输出不能是符号链接。", 422)
    with log_path.open("rb") as stream:
        log_text = stream.read(16000).decode(errors="replace")
    if process.returncode:
        raise AgentError("modeling_failed", f"建模执行失败：\n{log_text[-8000:]}", 422)
    output_names = {"vasp": "structure.vasp", "extxyz": "structure.extxyz", "json": "result.json"}
    output = directory / output_names[output_format]
    if output.is_symlink() or not output.is_file() or output.stat().st_size > file_limit:
        raise AgentError(
            "invalid_model_output",
            f"请生成不超过 {file_limit // 1024 // 1024} MB 的 {output.name}。",
            422,
        )
    return output.read_text()
