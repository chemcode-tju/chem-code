"""Only temporary local folders, isolated project records and in-process HTTP requests."""

import asyncio
import os
import re
import threading
from collections.abc import AsyncIterator, Callable
from contextlib import nullcontext
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import pytest
from test_project_lead import create, reply, workspace
from test_project_wakeup import isolate_workbench as isolate_workbench

from chemistry_agent.projects import space_directory as directory


@pytest.fixture
async def folder(settings_factory: Callable, tmp_path: Path) -> AsyncIterator[SimpleNamespace]:
    root = await asyncio.to_thread(tmp_path.resolve) / "研究 数据"
    root.mkdir()
    async with workspace(settings_factory(), lambda _: reply("unused")) as (app, client):
        project = await create(client, directory=str(root))
        yield SimpleNamespace(
            state=app.state,
            client=client,
            root=root,
            project=project,
            url=f"/api/projects/{project['id']}/space/directory",
        )


async def bind(folder: SimpleNamespace, path: str, host: str = "local") -> None:
    store = folder.state.store
    async with store.transaction():
        await store.db.execute(
            "UPDATE project_leads SET directory=?,host_id=? WHERE project_id=?",
            (path, host, folder.project["id"]),
        )


async def test_latest_files_preview_download_and_pin(folder: SimpleNamespace) -> None:
    client = folder.client
    nested = folder.root / "训练 1"
    nested.mkdir()
    originals = {
        "总结.md": ("report", "桥位吸附 ΔE\n".encode()),
        "图.png": ("image", b"\x89PNG\r\n\x1a\n"),
        "表.csv": ("data", b"step,energy\n1,-1.23\n"),
        "POSCAR": ("structure", b"Cu\n"),
        "CONTCAR": ("structure", b"Cu\n"),
        "说明.txt": ("document", b"details"),
    }
    for n, (name, (_, content)) in enumerate(originals.items()):
        file = nested / name
        file.write_bytes(content)
        os.utime(file, (1700000000 + n,) * 2)
    result = await client.get(folder.url)
    assert result.status_code == 200 and str(folder.root) not in result.text
    page = result.json()
    assert page["available"] and not page["truncated"]
    assert [row["name"] for row in page["items"]] == list(reversed(originals))
    for item in page["items"]:
        name = item["name"]
        kind, data = originals[name]
        assert item["kind"] == kind and item["source"] == "directory"
        assert item["path"] == f"训练 1/{name}" and item["title"] == name
        assert re.fullmatch("folder:[0-9a-f]{32}", item["id"])
        assert datetime.fromisoformat(item["at"]).tzinfo
        assert item["session_id"] == folder.project["lead_id"]
        assert item["size"] == len(data) and name not in item["url"]
        preview = await client.get(item["url"])
        assert preview.status_code == 200 and preview.content == data
        assert preview.headers["content-type"].split(";")[0] == item["mime"]
        assert "no-store" in preview.headers["cache-control"]
        assert preview.headers["x-content-type-options"] == "nosniff"
        assert preview.headers["content-disposition"].startswith("inline")
        download = await client.get(item["download_url"])
        assert download.status_code == 200 and download.content == data
        assert download.headers["content-disposition"].startswith("attachment")
    pin = await client.put(
        folder.url.removesuffix("/directory") + "/pin",
        json={"item_id": item["id"], "pinned": True},
    )
    assert pin.status_code == 200 and item["id"] in pin.json()["pins"]


async def test_excluded_names_links_pipes_and_active_files(folder: SimpleNamespace) -> None:
    root, client = folder.root, folder.client
    outside = root.parent / "other"
    outside.mkdir()
    (outside / "private.csv").write_text("unrelated")
    (root / "linked.csv").symlink_to(outside / "private.csv")
    (root / "hard.csv").hardlink_to(outside / "private.csv")
    (root / "through").symlink_to(outside, target_is_directory=True)
    os.mkfifo(root / "pipe.txt")
    for name in (
        "creDentials.json",
        "auth.json",
        "token.csv",
        "private_key.txt",
        "keys.json",
        "id_ed25519.txt",
        "config.json",
        "passwords.csv",
        "platform-history.json",
        ".hidden.md",
        "page.html",
        "report.js",
        "run.sh",
        "script.py",
        "db.sqlite",
    ):
        (root / name).write_text("<script>1</script>")
    for name in (".git", ".chem-code", "node_modules", "monitor-assistant", "App.app"):
        (root / name).mkdir()
        (root / name / "notes.md").write_text("internal")
    (root / "chart.svg").write_text("<svg><script>1</script></svg>")
    items = (await client.get(folder.url)).json()["items"]
    assert [item["name"] for item in items] == ["chart.svg"]
    preview = await client.get(items[0]["url"])
    assert preview.headers["content-type"] == "application/octet-stream"
    assert preview.headers["content-disposition"].startswith("attachment")
    assert "sandbox" in preview.headers["content-security-policy"]


def test_excluded_entries_skip_metadata(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # Synthetic DirEntry objects make the exclusion test independent of real folders.
    excluded = [Mock() for _ in range(4)]
    for child, name in zip(
        excluded, ["ArChIvE", ".git", "credentials.json", "auth.txt"], strict=True
    ):
        child.name = name
        child.stat.side_effect = AssertionError("excluded entries must not be inspected")
    monkeypatch.setattr(directory.os, "scandir", lambda fd: nullcontext(iter(excluded)))
    assert directory._scan(directory._Location("id", "lead", tmp_path.resolve())) == ([], False)


async def test_local_project_and_binding_are_required(
    folder: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    client, url = folder.client, folder.url
    monkeypatch.setattr(directory, "_scan", Mock(side_effect=AssertionError("unexpected scan")))
    for path, host in (
        ("", "local"),
        ("~/", "local"),
        ("/", "local"),
        ("~/Desktop", "local"),
        ("~/Documents", "local"),
        ("~/.hidden", "local"),
        ("~/ArChIvE", "local"),
        ("~/../research", "local"),
        (str(folder.root), "nd2"),
    ):
        await bind(folder, path, host)
        page = (await client.get(url)).json()
        assert not page["available"] and not page["items"] and page["reason"]
        assert not page["truncated"]
    await bind(folder, str(folder.root))
    assert (
        await client.get(url, headers={"Origin": "https://unrelated.invalid"})
    ).status_code == 403
    assert (await client.get("http://elsewhere.invalid" + url)).status_code == 403
    assert (await client.get(url.replace(folder.project["id"], str(uuid4())))).status_code == 404
    store = folder.state.store
    async with store.transaction():
        await store.db.execute(
            "INSERT INTO users(id,username,password_hash,created_at) VALUES('other','other','',0)"
        )
        await store.db.execute(
            "UPDATE projects SET owner_id='other' WHERE id=?", (folder.project["id"],)
        )
    assert (await client.get(url)).status_code == 404


async def test_file_version_scope_rebinding_and_link_swaps(folder: SimpleNamespace) -> None:
    root, client = folder.root, folder.client
    sample = root / "sample.xyz"
    sample.write_bytes(b"Cu\n")
    before = (await client.get(folder.url)).json()["items"][0]
    original = before["url"]
    folder.state.project_space_paths.clear()
    assert (await client.get(original)).content == b"Cu\n"
    assert (await client.get(original.split("?")[0])).status_code == 422
    assert (await client.get(original + "&path=../file")).status_code == 400
    other = await create(client, directory=str(root))
    assert (
        await client.get(original.replace(folder.project["id"], other["id"]))
    ).status_code == 404
    replacement = root / "other"
    replacement.write_bytes(b"Au\n")
    replacement.replace(sample)
    assert (await client.get(original)).status_code == 409
    after = (await client.get(folder.url)).json()["items"][0]
    assert before["id"] == after["id"] and original != after["url"]
    assert (await client.get(after["url"])).content == b"Au\n"
    real = root.parent / "moved"
    root.rename(real)
    root.symlink_to(real, target_is_directory=True)
    assert (await client.get(after["download_url"])).status_code == 409
    assert not (await client.get(folder.url)).json()["available"]
    await bind(folder, str(real))
    assert (await client.get(after["download_url"])).status_code == 404
    fresh = (await client.get(folder.url)).json()["items"][0]
    assert fresh["id"] != after["id"]
    await bind(folder, str(real), "nd3")
    assert (await client.get(fresh["download_url"])).status_code == 409


async def test_rebind_during_read_does_not_serve_old_file(
    folder: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    (folder.root / "results.csv").write_text("old results")
    item = (await folder.client.get(folder.url)).json()["items"][0]
    ready, resume = threading.Event(), threading.Event()
    original = directory._read

    def pause(*args: object) -> object:
        result = original(*args)
        ready.set()
        assert resume.wait(5)
        return result

    monkeypatch.setattr(directory, "_read", pause)
    pending = asyncio.create_task(folder.client.get(item["url"]))
    try:
        assert await asyncio.to_thread(ready.wait, 5)
        await bind(folder, "~/new")
    finally:
        resume.set()
    response = await pending
    assert response.status_code == 409 and "old results" not in response.text


async def test_preview_and_scan_budgets(
    folder: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = folder.root
    large = b"x" * (directory.PREVIEW_BYTES - 1) + "水\n".encode()
    (root / "training.log").write_bytes(large)
    with (root / "oversize.dat").open("wb") as file:
        file.truncate(directory.MAX_BYTES + 1)
    with (root / "big.png").open("wb") as file:
        file.truncate(directory.MAX_PREVIEW + 1)
    child = root.joinpath(*["folder"] * (directory.MAX_DEPTH + 1))
    child.mkdir(parents=True)
    (child / "beyond.csv").write_text("very deep")
    page = (await folder.client.get(folder.url)).json()
    assert page["truncated"]
    items = {row["name"]: row for row in page["items"]}
    assert set(items) == {"training.log", "big.png"}
    text = items["training.log"]
    assert text["preview_truncated"]
    preview = await folder.client.get(text["url"])
    assert preview.headers["x-preview-truncated"] == "1"
    assert preview.content == large[:-4]
    assert (await folder.client.get(text["download_url"])).content == large
    assert (await folder.client.get(items["big.png"]["url"])).status_code == 413
    monkeypatch.setattr(directory, "MAX_ITEMS", 1)
    assert len((await folder.client.get(folder.url)).json()["items"]) == 1
    monkeypatch.setattr(directory, "MAX_ENTRIES", 1)
    assert (await folder.client.get(folder.url)).json()["truncated"]


async def test_slow_access_is_bounded_coalesced_and_readable_after_grant(
    folder: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    release, finished = threading.Event(), threading.Event()
    original = directory._scan
    scans = []

    def waiting(location: directory._Location) -> tuple[list[dict], bool]:
        scans.append(location)
        try:
            assert release.wait(5)
            return original(location)
        finally:
            finished.set()

    monkeypatch.setattr(directory, "_scan", waiting)
    monkeypatch.setattr(directory, "SCAN_TIMEOUT", 0.08)
    try:
        clients = [folder.client.get(folder.url) for _ in range(3)]
        for response in await asyncio.gather(*clients):
            page = response.raise_for_status().json()
            assert not page["available"] and not page["items"]
            assert page["access"] == "waiting" and "系统" in page["reason"]
        assert len(scans) == 1
        assert (await folder.client.get(folder.url.removesuffix("/directory"))).status_code == 200
    finally:
        release.set()
        assert await asyncio.to_thread(finished.wait, 5)
    monkeypatch.setattr(directory, "SCAN_TIMEOUT", 3)
    (folder.root / "new.csv").write_text("data")
    await asyncio.sleep(0)
    response = await folder.client.get(folder.url)
    assert response.json()["items"][0]["name"] == "new.csv"
    monkeypatch.setattr(directory, "_scan", Mock(side_effect=PermissionError))
    assert (await folder.client.get(folder.url)).json()["access"] == "denied"


def test_native_directory_open_requests_only_the_selected_folder(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    if not hasattr(os, "O_NOFOLLOW_ANY"):
        pytest.skip("Requires macOS O_NOFOLLOW_ANY")
    root = tmp_path.resolve() / "project"
    root.mkdir()
    opened = Mock(wraps=os.open)
    monkeypatch.setattr(directory.os, "open", opened)
    with directory._open_folder(root) as descriptor:
        assert os.fstat(descriptor).st_ino == root.stat().st_ino
    assert opened.call_count == 1
    assert opened.call_args.args[0] == root and opened.call_args.args[1] & os.O_NOFOLLOW_ANY
    through = root.parent / "through"
    through.symlink_to(root.parent, target_is_directory=True)
    with pytest.raises(OSError):
        with directory._open_folder(through / "project"):
            pytest.fail("followed symlink in ancestor")
