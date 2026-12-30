"""Exercise the Mac collector without SSH, credentials, models or a live job."""

import importlib.util
import json
import os
import plistlib
import shlex
import shutil
import stat
import subprocess
import sys
from pathlib import Path
from types import ModuleType
from unittest.mock import Mock
from zipfile import ZipFile, ZipInfo

import pytest

ROOT = Path(__file__).resolve().parents[1]


def load(path: str) -> ModuleType:
    spec = importlib.util.spec_from_file_location("monitor_fixture", ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


probe = load("desktop/macos/monitor/queue_probe.py")
installer = load("scripts/install_macos_monitor.py")


def queue(job: str, state: str, user: str = "researcher") -> str:
    return "\x1f".join([job, user, state, "2026-12-27T08:36:20", "1:23", "gpu", "None", "test"])


def history(job: str, state: str, user: str = "researcher") -> str:
    return f"{job}|{user}|{state}|2026-12-27T08:36:20|2026-12-27T08:41:35|0:0|5:15|gpu|a|b"


def test_owner_filter_and_terminal_ledger(monkeypatch: pytest.MonkeyPatch) -> None:
    read = Mock(
        side_effect=[
            "\n".join(
                [
                    queue("23_1", "RUNNING"),
                    queue("23_2", "PENDING"),
                    queue("1", "COMPLETED"),
                    queue("2", "RUNNING", "other"),
                    queue("74+2", "SUSPENDED"),
                ]
            ),
            "\n".join(
                [
                    history("174", "CANCELLED by 200"),
                    history("74", "RUNNING"),
                    history("32", "COMPLETED", "other"),
                    history("23_2.batch", "COMPLETED"),
                    history("29", "FAILED+"),
                    history("29", "FAILED+"),
                ]
            ),
        ]
    )
    monkeypatch.setattr(probe, "query", read)
    assert [job["id"] for job in probe.active_jobs("researcher")] == ["23_1", "23_2", "74+2"]
    jobs = probe.recent_jobs("researcher")
    assert [(job["id"], job["state"]) for job in jobs] == [("174", "CANCELLED"), ("29", "FAILED")]
    assert jobs[0]["name"] == "a|b"
    assert [call.args[0][0] for call in read.call_args_list] == ["squeue", "sacct"]
    for call in read.call_args_list:
        args = call.args[0]
        assert "--local" in args and args[args.index("-u") + 1] == "researcher"


def test_missing_accounting_does_not_lose_live_queue(monkeypatch: pytest.MonkeyPatch) -> None:
    timeout = subprocess.TimeoutExpired(["sacct"], 15)
    monkeypatch.setattr(
        probe,
        "query",
        Mock(
            side_effect=[
                queue("37", "RUNNING", probe.pwd.getpwuid(probe.os.getuid()).pw_name),
                timeout,
            ]
        ),
    )
    sample = probe.sample()
    assert sample["jobs"][0]["id"] == "37"
    assert sample["accountingUnavailable"] and "recent" not in sample


@pytest.mark.parametrize("error", ["broken row", queue("333[1-15]", "PENDING"), OSError()])
def test_malformed_or_unavailable_queue_is_not_empty(
    error, monkeypatch: pytest.MonkeyPatch
) -> None:
    if isinstance(error, str):
        error = error.replace("researcher", probe.pwd.getpwuid(probe.os.getuid()).pw_name)
    monkeypatch.setattr(probe, "query", Mock(side_effect=[error]))
    assert probe.sample() == {"error": "queue"}


def test_legacy_array_and_bounded_lookback(monkeypatch: pytest.MonkeyPatch) -> None:
    error = subprocess.CalledProcessError(1, ["sacct"], stderr="unrecognized option '--array'")
    read = Mock(side_effect=[error, history("10_3", "COMPLETED")])
    monkeypatch.setattr(probe, "query", read)
    monkeypatch.setenv("CHEM_LOOKBACK", "50000")
    assert probe.recent_jobs("researcher")[0]["id"] == "10_3"
    assert "--array" not in read.call_args.args[0]
    assert "now-10080minutes" in read.call_args.args[0]


def test_find_watched_allocations_beyond_history_without_unbounded_queries(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner = probe.pwd.getpwuid(probe.os.getuid()).pw_name
    read = Mock(
        side_effect=[
            queue("41_2", "RUNNING", owner),
            "\n".join(history(str(1000 + index), "COMPLETED", owner) for index in range(201)),
            "\n".join(
                [
                    history("42", "COMPLETED", owner),
                    history("44_2", "FAILED", owner),
                    history("42.batch", "COMPLETED", owner),
                    history("45", "COMPLETED", owner),
                    history("46", "COMPLETED", "other"),
                ]
            ),
        ]
    )
    monkeypatch.setattr(probe, "query", read)
    monkeypatch.setenv("CHEM_WATCH_IDS", "41,42,42,44,46,1001,7;echo bad,-a,42.batch,3,4")
    result = probe.sample()
    assert [item["id"] for item in result["recent"][200:]] == ["42", "44_2"]
    query = read.call_args.args[0]
    assert query[0] == "sacct" and query[query.index("-u") + 1] == owner
    assert query[query.index("--jobs") + 1] == "3,4,42,44,46" and "-S" not in query


def test_targeted_lookup_failure_never_synthesizes_a_completion(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner = probe.pwd.getpwuid(probe.os.getuid()).pw_name
    read = Mock(side_effect=["", history("11", "COMPLETED", owner), OSError()])
    monkeypatch.setattr(probe, "query", read)
    monkeypatch.setenv("CHEM_WATCH_IDS", "7")
    result = probe.sample()
    assert result["lookupUnavailable"] and [row["id"] for row in result["recent"]] == ["11"]
    monkeypatch.delenv("CHEM_WATCH_IDS")
    assert probe.watched_jobs(owner, [], []) == []
    assert read.call_count == 3


def test_batch_rechecks_older_allocation_and_cancelled_array_without_scontrol(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner = probe.pwd.getpwuid(probe.os.getuid()).pw_name
    newer = history("42", "COMPLETED", owner).replace("2026-12-27", "2026-12-28")
    prior = history("42", "CANCELLED by 0", owner).replace("|0:0|", "|0:15|")
    legacy = subprocess.CalledProcessError(1, ["sacct"], stderr="invalid option '--array'")
    read = Mock(
        side_effect=[
            queue("50", "RUNNING", owner),
            legacy,
            newer + "\n" + history("55", "COMPLETED", owner),
            legacy,
            "\n".join(
                [
                    newer,
                    prior,
                    history("43_4", "FAILED", owner),
                    history("43_4.batch", "COMPLETED", owner),
                    history("43_5", "COMPLETED", owner),
                    history("44", "COMPLETED", "other"),
                    history("50", "COMPLETED", owner),
                ]
            ),
        ]
    )
    monkeypatch.setattr(probe, "query", read)
    monkeypatch.setenv("CHEM_WATCH_IDS", "55")
    monkeypatch.setenv("CHEM_BATCH_IDS", "42,42,43_4,44,50,-a,5;exit")
    result = probe.sample()
    lookup = read.call_args.args[0]
    assert "--array" not in lookup and "-S" not in lookup and "--duplicates" in lookup
    assert lookup[lookup.index("--jobs") + 1] == "42,43_4,44"
    assert [call.args[0][0] for call in read.call_args_list] == ["squeue"] + ["sacct"] * 4
    assert [job["id"] for job in result["jobs"]] == ["50"]
    assert [(job["id"], job["state"]) for job in result["recent"]] == [
        ("55", "COMPLETED"),
        ("42", "COMPLETED"),
        ("42", "CANCELLED"),
        ("43_4", "FAILED"),
    ]
    cancelled = result["recent"][2]
    assert cancelled["exitCode"] == "0:15" and cancelled["submitted"] == "2026-12-27T08:36:20"


@pytest.mark.parametrize(
    "other",
    [
        "RUNNING",
        "COMPLETED",
        "CANCELLED by anyone",
        "FAILED twice",
    ],
)
def test_conflicting_live_or_terminal_rows_cannot_complete_a_batch(
    monkeypatch: pytest.MonkeyPatch, other: str
) -> None:
    owner = probe.pwd.getpwuid(probe.os.getuid()).pw_name
    good = history("12", "COMPLETED", owner)
    bad = history("13", "FAILED", owner)
    read = Mock(
        side_effect=[
            "",
            good + "\n" + bad,
            "\n".join(
                [
                    good,
                    good,
                    bad,
                    history("13", other, owner),
                    history("14", "TIMEOUT", owner).replace("|0:0|", "|Unknown|"),
                    history("15", "COMPLETED", owner).replace("2026-12-27T08:41:35", "Unknown"),
                ]
            ),
        ]
    )
    monkeypatch.setattr(probe, "query", read)
    monkeypatch.setenv("CHEM_BATCH_IDS", "12,13,14,15")
    assert [row["id"] for row in probe.sample()["recent"]] == ["12"]


def test_unavailable_batch_lookup_keeps_independent_job(monkeypatch: pytest.MonkeyPatch) -> None:
    owner = probe.pwd.getpwuid(probe.os.getuid()).pw_name
    latest = "\n".join(history(number, "COMPLETED", owner) for number in ("77", "78"))
    monkeypatch.setattr(probe, "query", Mock(side_effect=["", latest, OSError()]))
    monkeypatch.setenv("CHEM_BATCH_IDS", "77")
    actual = probe.sample()
    assert actual["lookupUnavailable"] and [job["id"] for job in actual["recent"]] == ["78"]


def test_batch_probe_uses_only_isolated_queue_and_accounting_tools(tmp_path: Path) -> None:
    """Run the exact stdin program with temporary Slurm commands and no SSH or network."""
    owner = probe.pwd.getpwuid(probe.os.getuid()).pw_name
    (tmp_path / "active").write_text(queue("77", "RUNNING", owner))
    (tmp_path / "summary").write_text(
        "\n".join(history(str(200 + i), "COMPLETED", owner) for i in range(205))
    )
    (tmp_path / "looked_up").write_text(
        "\n".join(
            [
                history("32", "CANCELLED by 0", owner),
                history("33_7", "FAILED", owner),
                history("34", "COMPLETED", owner),
            ]
        )
    )
    scripts = {
        "squeue": 'case "$*" in *%i*%u*%T*%V*%M*%P*%r*%j*) /bin/cat active;; *) exit 5;; esac',
        "sacct": """
case "$*" in
    *"--jobs 32,33_7,34 -E now"*) /bin/cat looked_up;;
    *"-S now-30minutes -E now"*) /bin/cat summary;;
    *) exit 6;;
esac""",
    }
    for name, body in scripts.items():
        script = tmp_path / name
        script.write_text(
            '#!/bin/sh\n[ "$LC_ALL" = C ] && [ "$SLURM_TIME_FORMAT" = standard ] || exit 7\n' + body
        )
        script.chmod(0o700)
    from chemistry_agent.automation.ssh_cache import program

    helper = program(Path(probe.__file__).read_text())
    result = subprocess.run(
        [sys.executable, *shlex.split(helper.command)[1:]],
        env={
            "PATH": str(tmp_path),
            "HOME": str(tmp_path),
            "SLURM_TIME_FORMAT": "relative",
        },
        cwd=tmp_path,
        input=helper.loader + helper.script + b'{"CHEM_BATCH_IDS":"34,33_7,32,77"}',
        capture_output=True,
        check=True,
        timeout=15,
    )
    assert result.stdout[:2] == b"LM"
    sample = json.loads(result.stdout[2:])
    assert sample["account"] == owner and sample["jobs"][0]["id"] == "77"
    assert len(sample["recent"]) == 203
    assert [entry["state"] for entry in sample["recent"][200:]] == [
        "CANCELLED",
        "FAILED",
        "COMPLETED",
    ]


def test_installer_opt_in_and_single_purpose(tmp_path: Path) -> None:
    path = tmp_path / "platform/environments/registry.json"
    path.parent.mkdir(parents=True)
    path.write_text(
        json.dumps(
            {
                "environments": [
                    {"id": "node", "ssh_alias": "nd2", "transport": "ssh", "enabled": True},
                    {"id": "old", "transport": "ssh", "enabled": True, "removed": True},
                    {"id": "other", "transport": "runner", "enabled": True},
                    {"id": "nd3", "transport": "ssh", "enabled": True},
                ]
            }
        )
    )
    assert json.loads(installer.first_preferences(tmp_path, ""))["hosts"] == {}
    assert json.loads(installer.first_preferences(tmp_path, "node,nd3"))["hosts"] == {
        "node": "nd2",
        "nd3": "nd3",
    }
    for host in ("old", "other", "unknown"):
        with pytest.raises(ValueError):
            installer.first_preferences(tmp_path, host)
    plist = plistlib.loads(installer.login_item(tmp_path))
    assert plist["RunAtLoad"] and plist["KeepAlive"] == {"SuccessfulExit": False}
    assert plist["ProgramArguments"] == [str(tmp_path / "Contents/MacOS/ChemCodeMonitor")]
    assert "EnvironmentVariables" not in plist


@pytest.mark.parametrize("bundled", [False, True])
def test_reinstall_preserves_preferences_and_can_roll_back(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, bundled: bool
) -> None:
    """Use a fake launchd, temporary HOME and a trivial bundle for all install steps."""
    monkeypatch.setattr(installer.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(installer.platform, "machine", lambda: "arm64")
    monkeypatch.setattr(installer.os, "umask", lambda value: 0)
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    root = tmp_path / "workspace"
    profile = root / "monitor-assistant"
    profile.mkdir(parents=True)
    monkeypatch.setattr(installer, "workspace", lambda: root)
    target = tmp_path / "Applications" / installer.NAME
    plist = tmp_path / "Library/LaunchAgents" / f"{installer.LABEL}.plist"
    prefs = profile / "preferences.json"
    marker = "first"
    loaded = False
    fail_bootstrap = False
    payload = tmp_path / installer.PAYLOAD if bundled else None

    def stage(path: Path) -> None:
        info = path / "Contents/Info.plist"
        info.parent.mkdir(parents=True)
        info.write_bytes(plistlib.dumps({"CFBundleIdentifier": installer.LABEL}))
        (path / "marker").write_text(marker)

    def build(path: Path) -> None:
        assert not bundled
        stage(path)

    def unpack(package: Path, path: Path) -> None:
        assert bundled and package == payload
        stage(path)

    def launch(command: list, **kwargs: object) -> subprocess.CompletedProcess:
        nonlocal loaded
        assert command[0] == "/bin/launchctl"
        if command[1] == "print":
            return subprocess.CompletedProcess(command, int(not loaded))
        if command[1] == "bootout":
            assert command[-1].endswith("/org.chemcode.monitor")
            loaded = False
        elif command[1] == "bootstrap":
            assert command[-1] == plist
            if fail_bootstrap and (target / "marker").read_text() == "broken":
                return subprocess.CompletedProcess(command, 1)
            loaded = True
        else:
            raise AssertionError(command)
        return subprocess.CompletedProcess(command, 0)

    monkeypatch.setattr(installer, "build", build)
    monkeypatch.setattr(installer, "unpack_monitor", unpack)
    monkeypatch.setattr(installer.subprocess, "run", launch)
    monkeypatch.setattr(installer, "worker_active", lambda profile: loaded)
    installer.install("", payload=payload)
    assert loaded and prefs.exists()
    current = b'{"hosts":{"nd2":"nd2"},"interval":120,"paused":true,"wake_enabled":false}'
    prefs.write_bytes(current)
    marker = "upgraded"
    installer.install("nd3", payload=payload)
    assert loaded and prefs.read_bytes() == current
    marker = "broken"
    fail_bootstrap = True
    with pytest.raises(RuntimeError, match="登录项"):
        installer.install("", payload=payload)
    assert loaded and (target / "marker").read_text() == "upgraded"
    assert prefs.read_bytes() == current and plist.read_bytes() == installer.login_item(target)
    plist.rename(profile / "login.plist.disabled")
    marker = "off"
    installer.install("", payload=payload)
    assert not loaded and not plist.exists() and (profile / "login.plist.disabled").is_file()
    assert prefs.read_bytes() == current and (target / "marker").read_text() == "off"


@pytest.mark.parametrize("case", ["id", "version", "missing", "path", "link"])
def test_rejects_invalid_monitor_before_starting_services(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    payload = tmp_path / installer.PAYLOAD
    info = installer.IDENTITY.copy()
    if case == "id":
        info["CFBundleIdentifier"] = "org.chemcode.desktop"
    if case == "version":
        info["CFBundleVersion"] = "0"
    with ZipFile(payload, "w") as bundle:
        for name in installer.REQUIRED:
            if case == "missing" and name == installer.PROGRAM:
                continue
            member = ZipInfo(f"{installer.NAME}/{name}")
            link = case == "link" and name == installer.PROGRAM
            member.external_attr = (stat.S_IFLNK if link else stat.S_IFREG) << 16
            data = plistlib.dumps(info) if name == "Contents/Info.plist" else b"fixture"
            bundle.writestr(member, data)
        if case == "path":
            bundle.writestr("../outside", b"fixture")
    monkeypatch.setattr(installer.subprocess, "run", Mock(side_effect=AssertionError))
    with pytest.raises(ValueError, match="标识或版本" if case in {"id", "version"} else "格式"):
        installer.unpack_monitor(payload, tmp_path / installer.NAME)
    assert not (tmp_path / "outside").exists()


def test_missing_embedded_package_never_falls_back_to_compilation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    resources = tmp_path / "Contents/Resources"
    resources.mkdir(parents=True)
    script = resources / installer.INSTALLER
    shutil.copyfile(installer.__file__, script)
    release = load(str(script))
    monkeypatch.setattr(release.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(release.platform, "machine", lambda: "arm64")
    monkeypatch.setattr(release.os, "umask", lambda value: 0)
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setattr(release, "workspace", lambda: tmp_path)
    monkeypatch.setattr(release.subprocess, "run", Mock(side_effect=AssertionError))
    with pytest.raises(SystemExit, match="未找到内置监控助手"):
        release.main()
    assert not (tmp_path / "Applications" / installer.NAME).exists()
    assert not (tmp_path / "monitor-assistant/preferences.json").exists()


@pytest.mark.skipif(
    sys.platform != "darwin" or not shutil.which("xcrun"),
    reason="requires macOS AppKit and the developer tools",
)
def test_signed_package_uses_staged_icon_and_standalone_installer(tmp_path: Path) -> None:
    """Use real compilation and signature checks only in the temporary build tree."""
    resources = tmp_path / "Chem Code.app/Contents/Resources"
    resources.mkdir(parents=True)
    icon = b"icon from this build"
    (resources / "ChemCode.icns").write_bytes(icon)
    # External release tooling imports the packager by filename without editing sys.path.
    load("scripts/package_macos.py").stage_monitor(resources)
    script = resources / installer.INSTALLER
    assert script.read_bytes() == Path(installer.__file__).read_bytes()
    payload = resources / installer.PAYLOAD
    with ZipFile(payload) as signed, ZipFile(tmp_path / "damaged.zip", "w") as damaged:
        assert signed.read(f"{installer.NAME}/{installer.ICON}") == icon
        for member in signed.infolist():
            data = signed.read(member)
            if member.filename.endswith("/queue_probe.json"):
                data += b"\n# changed after signing\n"
            damaged.writestr(member, data)
    with pytest.raises(subprocess.CalledProcessError):
        installer.unpack_monitor(tmp_path / "damaged.zip", tmp_path / "damaged" / installer.NAME)

    # -S also excludes site packages. Keep both the filesystem and the login item simulated.
    workspace = tmp_path / "workspace"
    workspace.mkdir(mode=0o700)
    subprocess.run(
        [
            sys.executable,
            "-I",
            "-B",
            "-S",
            "-c",
            """
import fcntl, runpy, subprocess
from pathlib import Path
from unittest.mock import patch

root = Path.cwd()
work = root / "workspace"
run = subprocess.run
calls = []

def isolated(command, **options):
    if command[0] == "/usr/bin/defaults":
        return subprocess.CompletedProcess(command, 0, str(work))
    if command[0] == "/usr/bin/codesign":
        assert command[1:4] == ["--verify", "--deep", "--strict"]
        assert Path(command[-1]).resolve().is_relative_to(root)
        return run(command, **options)
    assert command[0] == "/bin/launchctl", command
    calls.append(command[1])
    if command[1] == "bootstrap":
        fcntl.flock(lock, fcntl.LOCK_EX)
    return subprocess.CompletedProcess(command, int(command[1] == "print"))

(work / "monitor-assistant").mkdir(mode=0o700)
with (
    (work / "monitor-assistant/worker.lock").open("wb") as lock,
    patch.object(Path, "home", return_value=root),
    patch("platform.machine", return_value="arm64"),
    patch.object(subprocess, "run", isolated),
):
    runpy.run_path("Chem Code.app/Contents/Resources/install_macos_monitor.py", run_name="__main__")
assert calls == ["print", "bootstrap"]
""",
        ],
        env={"HOME": str(tmp_path), "PATH": "/usr/bin:/bin"},
        cwd=tmp_path,
        check=True,
        timeout=20,
    )
    target = tmp_path / "Applications" / installer.NAME
    assert (target / installer.ICON).read_bytes() == icon
    assert os.access(target / installer.PROGRAM, os.X_OK)
    assert (workspace / "monitor-assistant/preferences.json").is_file()
    assert not (resources / "__pycache__").exists()


def test_worker_lock_does_not_change_running_instance(tmp_path: Path) -> None:
    fcntl = pytest.importorskip("fcntl")
    assert not installer.worker_active(tmp_path)
    with (tmp_path / "worker.lock").open("w") as stream:
        fcntl.flock(stream, fcntl.LOCK_EX)
        assert installer.worker_active(tmp_path)
        assert installer.worker_active(tmp_path)
    assert not installer.worker_active(tmp_path)


@pytest.mark.skipif(
    sys.platform != "darwin" or not shutil.which("xcrun"),
    reason="requires macOS AppKit and the developer tools",
)
def test_menu_to_desktop_contract(tmp_path: Path) -> None:
    """Exercise real AppKit serializers and the desktop reader with no app or SSH launch."""
    import fcntl

    from chemistry_agent.automation.continuation_snapshot import AssistantSnapshot, write_object

    binary = tmp_path / "monitor-test"
    subprocess.run(
        [
            "xcrun",
            "clang",
            "-fobjc-arc",
            "-fmodules",
            f"-fmodules-cache-path={tmp_path / 'modules'}",
            "-mmacosx-version-min=14.0",
            "-Wall",
            "-Werror",
            "-O2",
            "-framework",
            "AppKit",
            ROOT / "desktop/macos/monitor/MonitorState.m",
            ROOT / "tests/macos/monitor.m",
            "-o",
            binary,
        ],
        check=True,
    )
    result = subprocess.run(
        [binary],
        env=dict(os.environ, CHEM_CODE_MONITOR_CAPTURE_FIXTURE="1"),
        check=True,
        stdout=subprocess.PIPE,
        timeout=30,
    )
    fixture = json.loads(result.stdout.splitlines()[0])
    batch_fixture = json.loads(result.stdout.splitlines()[1])
    assert type(fixture["snapshot.json"]["batch_protocol"]) is int
    assert batch_fixture["snapshot.json"]["batch_protocol"] == 1
    for name in ("preferences.json", "snapshot.json"):
        settings = fixture[name]
        assert settings["paused"] is False and settings["wake_enabled"] is True
        assert settings["interval"] == 60
    assert all(row["project"] == "研究方案" for row in fixture["manifest.json"]["entries"])
    folder = tmp_path / "monitor-assistant"
    for name, data in fixture.items():
        write_object(folder, name, data)
    registry = tmp_path / "platform/environments"
    registry.mkdir(parents=True)
    entries = [
        {"id": name, "name": name, "enabled": True, "transport": "ssh", "ssh_alias": name}
        for name in ("nd2", "nd3")
    ]
    (registry / "registry.json").write_text(json.dumps({"environments": entries}))
    with (folder / "worker.lock").open("wb") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        assistant = AssistantSnapshot(folder, tmp_path / "platform")
        request = assistant.request()
        assert request["nonce"] == fixture["wake-request.json"]["nonce"]
        assert len(request["keys"]) == 2
        assert set(request["keys"]) == set(fixture["wake-request.json"]["keys"])
        for name, data in batch_fixture.items():
            write_object(folder, name, data)
        batch_snapshot = AssistantSnapshot(folder, tmp_path / "platform")
        grouped = batch_snapshot.request()
        registered = batch_fixture["manifest.json"]["entries"]
        assert set(grouped["keys"]) == {item["key"] for item in registered}
        assert len(grouped["keys"]) == 3
        assert {batch_snapshot.confirmation(item)["state"] for item in registered} == {
            "COMPLETED",
            "FAILED",
            "CANCELLED",
        }
