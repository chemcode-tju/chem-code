"""Single-owner tray coordinator. No model or database connection lives in this process."""

from __future__ import annotations

import os
import subprocess
import sys
import time
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path

from chemistry_agent.automation.continuation_snapshot import (
    HOST,
    aliases,
    epoch,
    read_object,
    windows_lease,
    write_object,
)
from chemistry_agent.windows_monitor import probe
from chemistry_agent.windows_monitor.ledger import WakeLedger
from chemistry_agent.windows_monitor.protocol import confirmed, manifest, observed

INTERVALS = (60, 120, 300, 900)


def launch_desktop(*, wake: bool) -> None:
    """Only a sibling desktop can be launched. Never accept paths from the monitor data."""
    app = Path(sys.executable).resolve().parents[2] / "Chem Code.exe"
    env = dict(os.environ)
    for key in ("ELECTRON_RUN_AS_NODE", "CHEM_CODE_MONITOR_WAKE", "CHEM_CODE_TRAY_OPEN"):
        env.pop(key, None)
    if wake:
        env["CHEM_CODE_MONITOR_WAKE"] = "1"
    subprocess.Popen(
        [app],
        cwd=app.parent,
        env=env,
        close_fds=True,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


class Monitor:
    """The window thread owns all mutable state. Worker threads only return SSH samples."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.folder = root / "monitor-assistant"
        self.platform = root / "platform"
        self.ledger = WakeLedger(self.folder)
        self.available = aliases(self.platform)
        prefs = read_object(self.folder, "preferences.json")
        saved = prefs.get("hosts")
        self.targets = {
            host: alias
            for host, alias in (saved.items() if isinstance(saved, dict) else ())
            if HOST.fullmatch(host) and isinstance(alias, str) and HOST.fullmatch(alias)
        }
        self.paused = bool(prefs.get("paused"))
        self.wake = prefs.get("wake_enabled", True) is True
        self.interval = prefs.get("interval")
        if self.interval not in INTERVALS:
            self.interval = 60
        self.records: dict[str, dict] = {}
        old = read_object(self.folder, "snapshot.json").get("hosts")
        for host, alias in self.targets.items():
            row = old.get(host) if isinstance(old, dict) else None
            if isinstance(row, dict) and row.get("alias") == alias:
                # Never turn a pre-restart sample into fresh evidence.
                self.records[host] = {**row, "error": "waiting", "confirmed": []}
        self.entries, self.issue = manifest(self.folder, time.time())
        self.error = ""
        self.pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="queue")
        self.queries: dict[str, Future] = {}
        self.started = self.due = self.published = 0.0
        self.stopped = False
        self.save_preferences()
        self.publish()

    def save_preferences(self) -> None:
        write_object(
            self.folder,
            "preferences.json",
            {
                "version": 1,
                "hosts": self.targets,
                "paused": self.paused,
                "wake_enabled": self.wake,
                "interval": self.interval,
                "executable": str(Path(sys.executable).resolve()),
            },
        )

    def publish(self) -> None:
        now = time.time()
        write_object(
            self.folder,
            "snapshot.json",
            {
                "version": 1,
                "batch_protocol": 1,
                "running": not self.stopped,
                "updated": now,
                "interval": self.interval,
                "paused": self.paused,
                "wake_enabled": self.wake,
                "last_wake": epoch(self.ledger.data.get("last_wake")),
                "wake_error": self.ledger.problem or self.error or self.issue,
                "wake_waiting_ack": self.ledger.pending,
                "wake_pending": len(self.entries),
                "selected": sorted(self.targets),
                "hosts": self.records,
            },
        )
        self.published = now

    def cancel(self) -> None:
        for future in self.queries.values():
            future.cancel()
        self.queries.clear()
        probe.cancel()

    def configure(self, option: str, value: str | int = "") -> None:
        self.available = aliases(self.platform)
        old = self.targets.copy(), self.paused, self.wake, self.interval
        if option == "host":
            host = str(value)
            if host in self.targets:
                self.targets.pop(host)
            elif host in self.available:
                self.targets[host] = self.available[host]
        elif option == "pause":
            self.paused = not self.paused
        elif option == "wake":
            self.wake = not self.wake
        elif option == "interval" and value in INTERVALS:
            self.interval = int(value)
        elif option == "retry":
            self.ledger.retry()
        try:
            self.save_preferences()
        except OSError:
            self.targets, self.paused, self.wake, self.interval = old
            raise
        self.records = {
            host: value
            for host, value in self.records.items()
            if self.targets.get(host) == value.get("alias")
        }
        self.refresh()

    def refresh(self) -> None:
        self.cancel()
        self.available = aliases(self.platform)
        now = time.time()
        self.entries, self.issue = manifest(self.folder, now)
        self.error = ""
        self.started = now
        self.due = now + self.interval
        if not self.paused:
            for host, alias in self.targets.items():
                if self.available.get(host) != alias:
                    self.records.pop(host, None)
                    continue
                watched = [
                    item
                    for item in self.entries
                    if self.wake
                    and item["host"] == host
                    and item["alias"] == alias
                    and max(item.get("resume_at", 0), item.get("report_after", 0)) <= now
                ]
                previous = self.records.get(host, {})
                self.queries[host] = self.pool.submit(probe.query, alias, previous, watched)
        self.publish()

    def complete(self, now: float) -> None:
        self.available = aliases(self.platform)
        entries, self.issue = manifest(self.folder, now)
        fresh = {}
        for host, future in self.queries.items():
            alias = self.targets[host]
            if self.available.get(host) != alias:
                self.records.pop(host, None)
                continue
            sample = future.result() if not future.exception() else {"error": "connection"}
            row = observed(self.records.get(host, {}), alias, sample, now)
            self.records[host] = fresh[host] = row
        self.queries.clear()
        self.due = now + self.interval
        original = {item["key"]: item for item in self.entries}
        self.entries = entries
        self.publish()
        if self.wake and not self.paused and not self.ledger.pending and not self.ledger.problem:
            # Never act on a newly added, changed or paused member during an SSH round trip.
            unchanged = [item for item in entries if original.get(item["key"]) == item]
            ready = confirmed(unchanged, fresh, now)
            if ready:
                self.try_wake(ready, now)

    def try_wake(self, ready: list[dict], now: float) -> None:
        with windows_lease(self.root / "desktop.lock") as free:
            if not free or not self.ledger.begin(ready, now):
                return
        try:
            self.publish()
            launch_desktop(wake=True)
        except OSError:
            self.ledger.finish(set(), time.time())
            self.error = "无法启动 Chem Code，请检查安装目录"
            self.publish()

    def tick(self) -> None:
        now = time.time()
        if self.stopped:
            return
        if self.ledger.check(now):
            self.error = "部分接续未获确认，请检查后重试" if self.ledger.failed else ""
            self.publish()
        if self.queries:
            if not -5 <= now - self.started <= 55:
                self.refresh()
            elif all(future.done() for future in self.queries.values()):
                self.complete(now)
        elif now >= self.due or now < self.published - 5:
            self.refresh()
        elif now - self.published >= self.interval:
            self.publish()

    def close(self) -> None:
        self.stopped = True
        self.cancel()
        self.pool.shutdown(wait=False, cancel_futures=True)
        self.publish()
