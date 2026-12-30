"""Crash-safe, bounded launch retries. Only a desktop receipt acknowledges a wake."""

from __future__ import annotations

from pathlib import Path
from uuid import uuid4

from chemistry_agent.monitoring.continuation_snapshot import (
    BATCH_REQUEST_SECONDS,
    REQUEST_SECONDS,
    epoch,
    read_object,
    write_object,
)
from chemistry_agent.windows_monitor.protocol import valid_id


def valid_group(key: str, group: dict) -> bool:
    if not valid_id(key) or not isinstance(group, dict):
        return False
    members = group.get("keys")
    return bool(
        type(group.get("attempt")) is int
        and group["attempt"] >= 0
        and isinstance(members, list)
        and members
        and all(map(valid_id, members))
        and len(set(members)) == len(members)
        and (group.get("batch") is True or members == [key])
    )


def valid_state(data: dict) -> bool:
    receipts = data.get("receipts")
    if data.get("version") != 1 or not isinstance(receipts, dict):
        return False
    for key, value in receipts.items():
        if not (
            valid_id(key)
            and isinstance(value, dict)
            and type(value.get("accepted")) is bool
            and epoch(value.get("at"))
            and type(value.get("tries")) is int
            and 1 <= value["tries"] <= 3
            and type(value.get("attempt")) is int
            and value["attempt"] >= 0
        ):
            return False
    if "pending" not in data:
        return True
    pending = data["pending"]
    return bool(
        isinstance(pending, dict)
        and valid_id(pending.get("nonce"))
        and epoch(pending.get("created"))
        and isinstance(pending.get("groups"), dict)
        and pending["groups"]
        and all(valid_group(key, group) for key, group in pending["groups"].items())
    )


class WakeLedger:
    def __init__(self, folder: Path) -> None:
        self.folder = folder
        self.data = read_object(folder, "wake-state.json")
        self.problem = ""
        if not valid_state(self.data):
            if (folder / "wake-state.json").exists():
                self.problem = "接续记录损坏，已暂停唤醒"
            self.data = {"version": 1, "receipts": {}}

    @property
    def pending(self) -> bool:
        return "pending" in self.data

    @property
    def failed(self) -> bool:
        return any(not item["accepted"] for item in self.data["receipts"].values())

    def save(self) -> None:
        if self.problem:
            return
        try:
            write_object(self.folder, "wake-state.json", self.data)
        except OSError:
            self.problem = "无法保存接续记录，请检查工作区后重启助手"
            raise

    def permitted(self, key: str, attempt: int, now: float) -> bool:
        last = self.data["receipts"].get(key)
        if not last or attempt > last["attempt"]:
            return True
        if attempt != last["attempt"] or last["accepted"] or last["tries"] >= 3:
            return False
        return now - last["at"] >= (60 if last["tries"] == 1 else 180)

    def begin(self, ready: list[dict], now: float) -> bool:
        """Persist groups before requesting a launch, including after manual restarts."""
        if self.pending or self.problem:
            return False
        groups: dict[str, dict] = {}
        for item in ready:
            key = item.get("batch_id", item["key"])
            attempt = item.get("batch_attempt", 0)
            if self.permitted(key, attempt, now):
                group = groups.setdefault(
                    key, {"keys": [], "attempt": attempt, "batch": item["source"] == "batch"}
                )
                group["keys"].append(item["key"])
        if not groups:
            return False
        nonce = str(uuid4())
        self.data["pending"] = {"groups": groups, "created": now, "nonce": nonce}
        self.save()
        keys = [key for group in groups.values() for key in group["keys"]]
        try:
            write_object(
                self.folder,
                "wake-request.json",
                {"version": 1, "nonce": nonce, "keys": keys, "created": now},
            )
        except OSError:
            self.finish(set(), now)
            raise
        return True

    def finish(self, received: set[str], now: float) -> None:
        pending = self.data.pop("pending")
        receipts = self.data["receipts"]
        for key, group in pending["groups"].items():
            last = receipts.get(key, {})
            attempt = group["attempt"]
            tries = last["tries"] if last.get("attempt") == attempt else 0
            accepted = set(group["keys"]) <= received
            if accepted:
                self.data["last_wake"] = now
            receipts[key] = {
                "attempt": attempt,
                "at": now,
                "tries": tries + 1,
                "accepted": accepted,
            }
        self.data["receipts"] = {
            key: item for key, item in receipts.items() if now - item["at"] <= 90 * 86400
        }
        self.save()

    def check(self, now: float) -> bool:
        if not self.pending or self.problem:
            return False
        pending = self.data["pending"]
        created, nonce = pending["created"], pending["nonce"]
        ack = read_object(self.folder, "wake-ack.json")
        if (
            ack.get("version") == 1
            and nonce == ack.get("nonce")
            and created - 5 <= epoch(ack.get("received")) <= now + 5
            and isinstance(ack.get("keys"), list)
            and all(map(valid_id, ack["keys"]))
        ):
            self.finish(set(ack["keys"]), now)
            return True
        age = now - created
        if -5 <= age < REQUEST_SECONDS:
            return False
        if REQUEST_SECONDS <= age < BATCH_REQUEST_SECONDS and any(
            g["batch"] for g in pending["groups"].values()
        ):
            busy = read_object(self.folder, "wake-busy.json")
            updated = epoch(busy.get("updated"))
            if (
                busy.get("version") == 1
                and busy.get("nonce") == nonce
                and created <= updated
                and -5 <= now - updated <= 45
            ):
                return False
        self.finish(set(), now)
        return True

    def retry(self) -> None:
        if not self.pending and not self.problem:
            self.data["receipts"] = {
                key: item for key, item in self.data["receipts"].items() if item["accepted"]
            }
            self.save()
