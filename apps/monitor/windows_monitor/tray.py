"""Windows notification area, with an independent message loop and native menus."""

from __future__ import annotations

import ctypes as c
import time
from collections.abc import Callable
from ctypes import wintypes as w
from functools import partial

from chemistry_agent.monitoring.continuation_snapshot import aliases, clean, epoch, rows
from chemistry_agent.windows_monitor import login
from chemistry_agent.windows_monitor import native as win
from chemistry_agent.windows_monitor.service import INTERVALS, Monitor, launch_desktop

CHINESE = win.language() & 0x3FF == 4
TITLE = "Chem Code 监控助手" if CHINESE else "Chem Code Monitor"


def tr(zh: str, en: str) -> str:
    return zh if CHINESE else en


def clock(value: object) -> str:
    return time.strftime("%H:%M:%S", time.localtime(epoch(value))) if epoch(value) else "—"


class Menu:
    """A popup owns its submenus and shares command IDs with them."""

    def __init__(self, actions: list[Callable] | None = None) -> None:
        self.handle = win.require(win.new_menu())
        self.actions = actions if actions is not None else []

    def row(self, title: str, action: Callable | None = None, *, checked: bool = False) -> None:
        if action:
            self.actions.append(action)
        flags = (8 if checked else 0) | (0 if action else 3)
        win.append(self.handle, flags, len(self.actions) if action else 0, title.replace("&", "&&"))

    def separator(self) -> None:
        win.append(self.handle, 0x800, 0, None)

    def submenu(self, title: str) -> Menu:
        menu = Menu(self.actions)
        win.append(self.handle, 0x10, menu.handle, title.replace("&", "&&"))
        return menu

    def choose(self, hwnd: int) -> Callable | None:
        location = w.POINT()
        win.cursor(c.byref(location))
        win.foreground(hwnd)
        choice = win.popup(self.handle, 0x182, location.x, location.y, 0, hwnd, None)
        win.post(hwnd, 0, 0, 0)
        return self.actions[choice - 1] if 0 < choice <= len(self.actions) else None


def host_title(host: str, state: Monitor) -> str:
    result = state.records.get(host, {})
    if state.targets[host] != state.available.get(host):
        status = tr("连接已更改", "Connection changed")
    elif state.paused:
        status = tr("已暂停", "Paused")
    elif not result or result.get("error") == "waiting":
        status = tr("正在查询", "Checking")
    elif result.get("error"):
        status = tr("查询失败", "Unavailable")
    else:
        active, pending = result["running"], result["pending"]
        status = tr(f"{active} 运行 · {pending} 排队", f"{active} running · {pending} pending")
        if not result.get("accounting") or result.get("lookup_error"):
            status += tr(" · 待核验", " · Unverified")
    return f"{host}    {status}"


def job_menu(menu: Menu, record: dict) -> None:
    menu.row(tr("上次采样  ", "Last checked  ") + clock(record.get("checked")))
    if record.get("error") and record["error"] != "waiting":
        menu.row(tr("请检查 OpenSSH 连接和 Slurm", "Check OpenSSH and Slurm"))
        return
    labels = (
        ("jobs", tr("当前作业", "Active jobs")),
        ("recent", tr("最近结束", "Recently finished")),
        ("unconfirmed", tr("等待记账", "Awaiting accounting")),
    )
    for key, label in labels:
        jobs = rows(record.get(key))
        if not jobs:
            continue
        menu.separator()
        menu.row(f"{label}  {len(jobs)}")
        for start in range(0, len(jobs), 15):
            end = min(len(jobs), start + 15)
            group = menu if len(jobs) <= 15 else menu.submenu(f"{start + 1} – {end}")
            for job in jobs[start:end]:
                name = clean(job.get("name"), 36)
                group.row(f"#{job['id']}    {name}    {job['state']}")


class Tray:
    def __init__(self, state: Monitor, name: str) -> None:
        self.state = state
        self.callback = win.WindowProc(self.event)
        wc = win.WindowClass(proc=self.callback, instance=win.instance, name=name)
        win.require(win.register(c.byref(wc)))
        self.open = False
        self.error = ""
        self.hwnd = win.require(
            win.create(0, name, TITLE, 0, 0, 0, 0, 0, None, None, win.instance, None)
        )
        self.icon = win.TrayIcon(
            size=c.sizeof(win.TrayIcon),
            window=self.hwnd,
            identifier=1,
            flags=7,
            message=win.WM_ICON,
            icon=win.pulse_icon(),
        )
        self.visible = False

    def update(self) -> None:
        title = [TITLE, *(host_title(host, self.state) for host in sorted(self.state.targets))]
        tip = "\n".join(title)[:126]
        if self.visible and tip == self.icon.tip:
            return
        self.icon.tip = tip
        # NIM_ADD can fail while Explorer is restarting. Retry on the next tick.
        self.visible = bool(win.notify(1 if self.visible else 0, c.byref(self.icon)))

    def controls(self, main: Menu) -> None:
        state = self.state
        state.available = aliases(state.platform)
        main.row(tr("打开 Chem Code", "Open Chem Code"), partial(launch_desktop, wake=False))
        main.separator()
        if self.error or state.error or state.issue or state.ledger.problem:
            main.row(self.error or state.ledger.problem or state.error or state.issue)
        if not state.targets:
            main.row(tr("请选择要监控的服务器", "Choose servers to monitor"))
        for host in sorted(state.targets):
            job_menu(main.submenu(host_title(host, state)), state.records.get(host, {}))
        if state.ledger.pending:
            main.row(tr("等待主对话确认", "Waiting for the desktop"))
        elif state.ledger.data.get("last_wake"):
            main.row(tr("最近接续  ", "Last wake  ") + clock(state.ledger.data["last_wake"]))
        if state.entries:
            watched = main.submenu(
                tr("项目接续", "Project follow-ups") + f"    {len(state.entries)}"
            )
            for item in state.entries[:25]:
                label = f"{clean(item.get('project'), 30)}  ·  {item['host']}  #{item['job_id']}"
                if item.get("batch_id"):
                    label += tr("  ·  整批汇报", "  ·  Batch")
                watched.row(label)
        main.separator()
        main.row(
            tr("正在刷新…", "Refreshing…") if state.queries else tr("立即刷新", "Refresh now"),
            None if state.paused or state.queries else state.refresh,
        )
        main.row(
            tr("继续监控", "Resume") if state.paused else tr("暂停监控", "Pause"),
            partial(state.configure, "pause"),
        )
        hosts = main.submenu(tr("监控服务器", "Servers"))
        if not state.available:
            hosts.row(tr("先在 Chem Code 中启用 SSH 别名", "Enable SSH aliases in Chem Code"))
        for host in sorted(state.available.keys() | state.targets.keys()):
            alias = state.available.get(host, "")
            title = host if host == alias else f"{host}    {alias or '—'}"
            hosts.row(title, partial(state.configure, "host", host), checked=host in state.targets)
        intervals = main.submenu(tr("刷新间隔", "Refresh interval"))
        for seconds in INTERVALS:
            minutes = seconds // 60
            intervals.row(
                tr(f"{minutes} 分钟", f"{minutes} min"),
                partial(state.configure, "interval", seconds),
                checked=seconds == state.interval,
            )
        main.row(
            tr("作业结束后唤醒主对话", "Wake the project lead on completion"),
            partial(state.configure, "wake"),
            checked=state.wake,
        )
        if state.ledger.failed and not state.ledger.pending:
            main.row(
                tr("重试未确认的接续", "Retry unconfirmed wakes"), partial(state.configure, "retry")
            )
        enabled = login.current() == login.command()
        main.row(
            tr("登录时启动", "Start at sign-in"),
            partial(login.set_login, not enabled),
            checked=enabled,
        )
        main.separator()
        main.row(
            tr("退出监控助手", "Quit monitor"), lambda: win.post(self.hwnd, win.WM_CLOSE, 0, 0)
        )

    def show(self) -> None:
        if self.open:
            return
        self.open = True
        menu = Menu()
        try:
            self.controls(menu)
            selected = menu.choose(self.hwnd)
        finally:
            win.drop_menu(menu.handle)
            self.open = False
        if selected:
            selected()
            self.update()

    def event(self, hwnd: int, message: int, param: int, detail: int) -> int:
        try:
            if message == 2:  # WM_DESTROY
                win.stop(0)
                return 0
            if message == win.taskbar_created and message:
                self.visible = False
                self.update()
            elif message == win.WM_TIMER:
                self.state.tick()
                self.error = ""
                self.update()
            elif message == win.WM_SHOW or (
                message == win.WM_ICON and detail in (0x202, 0x205, 0x7B, 0x400, 0x401)
            ):
                self.show()
            elif message == 0x218 and param in (7, 18):  # WM_POWERBROADCAST resume
                self.state.refresh()
                return 1
            elif message == win.WM_CLOSE or message == 0x16 and param:
                win.destroy(hwnd)
            else:
                return win.default(hwnd, message, param, detail)
        except (OSError, ValueError, RuntimeError) as error:
            self.error = tr(
                "请检查监控设置或工作区权限", "Check monitor settings and workspace access"
            )
            if message in (win.WM_SHOW, win.WM_ICON):
                win.alert(hwnd, str(error), TITLE, 0x30)
        return 0

    def run(self, show: bool) -> None:
        try:
            win.require(win.set_timer(self.hwnd, 1, 1000, None))
            self.state.tick()
            self.update()
            if show:
                win.post(self.hwnd, win.WM_SHOW, 0, 0)
            message = w.MSG()
            while win.get(c.byref(message), None, 0, 0) > 0:
                win.translate(c.byref(message))
                win.dispatch(c.byref(message))
        finally:
            win.kill_timer(self.hwnd, 1)
            win.notify(2, c.byref(self.icon))
            win.drop_icon(self.icon.icon)
