import assert from "node:assert/strict";
import {test} from "node:test";
import {launchShell} from "./windows-shell-fixture.mjs";

const origin = "http://127.0.0.1:17895";

test("local desktop keeps its profile and launch capability confined to its own origin", async () => {
  const s = await launchShell();
  const [worker] = s.workers, [win] = s.windows;
  assert.equal(s.appId, "org.chemcode.desktop");
  assert.equal(s.browser, "C:\\Local\\测试用户\\Chem Code\\Browser");
  assert.equal(worker.options.cwd, "C:\\Local\\测试用户\\Chem Code\\Workspace");
  assert.equal(worker.options.env.CHEM_CODE_DESKTOP_DATA, worker.options.cwd);
  assert.equal(worker.options.env.CHEM_CODE_MONITOR_WAKE, "0");
  assert.equal(s.profile.partition, "persist:workspace");
  assert.equal(s.profile.cookie.httpOnly, true);
  assert.equal(s.profile.cookie.value, worker.options.env.CHEM_CODE_DESKTOP_TOKEN);
  assert.equal(s.profile.proxy.mode, "direct");
  assert.equal(win.options.webPreferences.sandbox, true);
  assert.equal(win.options.webPreferences.nodeIntegration, false);
  assert.equal(win.options.webPreferences.contextIsolation, true);
  assert.equal(win.openHandler({url:origin + "/terminal"}).action, "allow");
  assert.equal(win.openHandler({url:"https://example.invalid/"}).action, "deny");
  assert.equal(win.openHandler({url:"file:///C:/sample.txt"}).action, "deny");
  assert.deepEqual(s.external, ["https://example.invalid/"]);
  assert.equal(s.helpers.length, 0);
  s.menu[0].submenu.find(item => item.id === "open-monitor").click();
  assert.equal(s.helpers[0].options.env.CHEM_CODE_TRAY_OPEN, "1");
  assert.equal(s.helpers[0].options.env.CHEM_CODE_DESKTOP_TOKEN, undefined);
  assert.ok(s.requests.every(call => call.options.headers["x-chem-code-launch"] === s.profile.cookie.value));
  assert.deepEqual(s.errors, []);
});

test("a portable move starts an upgrade helper only for a different saved installation", async () => {
  const moved = await launchShell({previousHelper:"C:\\previous\\Chem Code Monitor.exe"});
  assert.equal(moved.helpers.length, 1);
  assert.equal(moved.helpers[0].options.env.CHEM_CODE_TRAY_UPGRADE, "1");
  assert.equal(moved.helpers[0].options.env.CHEM_CODE_TRAY_OPEN, "0");
  const current = await launchShell({previousHelper:moved.helpers[0].file.toUpperCase()});
  assert.equal(current.helpers.length, 0);
});

test("only a local live terminal can prompt for a single window disconnect", async () => {
  const s = await launchShell();
  const [parent] = s.windows;
  for (const route of [origin + "/terminal-settings", origin + "/settings", "https://example.invalid/terminal"]) {
    assert.equal(parent.popup(route).closeRequested(), false);
  }
  assert.equal(s.prompts.length, 0);
  const terminal = parent.popup(origin + "/terminal/sample?host=nd2.invalid");
  assert.equal(terminal.closeRequested(), false);
  assert.equal(s.prompts[0].buttons[0], "取消");
  s.confirmed = true;
  assert.equal(terminal.closeRequested(), true);
  assert.equal(s.prompts.length, 2);
  assert.equal(s.workers[0].ends, undefined);
  assert.equal(s.finished, 0);
});

test("a pending SSH window can cancel application quit before worker shutdown", async () => {
  const s = await launchShell(), worker = s.workers[0];
  const main = s.windows[0], terminal = main.popup(origin + "/terminal?host=sample");
  terminal.connected = true;
  s.app.quit();
  assert.ok(!main.closed && !terminal.closed);
  assert.equal(worker.ends, undefined);
  assert.equal(s.prompts.length, 1);
  assert.equal(s.prompts[0].defaultId, 0);
  assert.equal(s.prompts[0].cancelId, 0);
  assert.equal(s.timers.size, 0);
  s.confirmed = true;
  s.app.quit();
  await s.tick();
  assert.ok(main.closed && terminal.closed);
  assert.equal(worker.ends, 1);
  assert.equal(s.finished, 0);
  s.app.quit();
  assert.equal(worker.ends, 1);
  assert.equal(s.finished, 0);
  s.second(false);
  s.second(false);
  assert.equal(s.relaunches.length, 1);
  worker.finish();
  assert.equal(s.finished, 1);
  assert.equal(s.timers.size, 0);
  assert.equal(s.lock, null);
  assert.deepEqual(s.errors, []);
});

test("closing only the opener leaves its terminal and worker running", async () => {
  const s = await launchShell(), main = s.windows[0];
  const terminal = main.popup(origin + "/terminal/id");
  const settings = main.popup(origin + "/settings");
  terminal.connected = true;
  main.close();
  assert.ok(main.closed && settings.closed && !terminal.closed);
  assert.equal(s.workers[0].ends, undefined);
  assert.equal(s.prompts.length, 0);
  s.second(false);
  await s.tick();
  assert.ok(s.windows.at(-1).visible);
  assert.equal(s.workers.length, 1);
});

test("a cancelled quit does not resume after a later individual disconnect", async () => {
  const s = await launchShell(), main = s.windows[0];
  const idle = main.popup(origin + "/terminal");
  const live = main.popup(origin + "/terminal?host=sample");
  live.connected = true;
  s.app.quit();
  await s.tick();
  assert.ok(idle.closed && !live.closed && !main.closed);
  assert.equal(s.prompts.length, 1);
  s.confirmed = true;
  live.close();
  await s.tick();
  assert.ok(live.closed && !main.closed);
  assert.equal(s.workers[0].ends, undefined);
});

test("multiple live terminals each decide before closing the workspace", async () => {
  const s = await launchShell(), main = s.windows[0];
  const first = main.popup(origin + "/terminal?host=first");
  const second = main.popup(origin + "/terminal/id?host=second");
  first.connected = second.connected = true;
  s.confirmed = true;
  s.app.quit();
  s.confirmed = false;
  await s.tick();
  assert.equal(s.prompts.length, 2);
  assert.ok(first.closed && !second.closed && !main.closed);
  assert.equal(s.workers[0].ends, undefined);
  s.confirmed = true;
  s.app.quit();
  await s.tick();
  assert.ok(second.closed && main.closed);
  assert.equal(s.workers[0].ends, 1);
});

test("hidden approval wakes stay quiet until the user opens them and never double-start", async () => {
  const s = await launchShell({wake:true, statuses:["approval","approval","idle"]});
  s.second(true);
  await s.resume();
  assert.equal(s.windows.length, 0);
  assert.equal(s.notifications.length, 1);
  s.notifications[0].emit("click");
  s.second(false);
  await s.resume();
  assert.equal(s.windows.length, 1);
  assert.equal(s.windows[0].url, origin + "/?session=fixture");
  assert.equal(s.notifications[0].visible, false);
  assert.equal(s.workers[0].ends, undefined);
  assert.equal(s.requests.filter(call => call.action === "start").length, 1);
});

test("idle background wake exits without creating a window or notification", async () => {
  const s = await launchShell({wake:true, statuses:["busy","idle"]});
  await s.resume();
  assert.equal(s.workers[0].ends, 1);
  s.workers[0].finish();
  assert.equal(s.windows.length + s.notifications.length, 0);
  assert.equal(s.finished, 1);
  assert.deepEqual(s.errors, []);
});

test("manual reopen during a rejected wake creates one ordinary worker", async () => {
  const s = await launchShell({wake:true, initiallyBound:false});
  s.second(false);
  s.workers[0].finish();
  s.bound = true;
  await s.resume();
  assert.equal(s.workers.length, 2);
  assert.equal(s.workers[1].options.env.CHEM_CODE_MONITOR_WAKE, "0");
  assert.equal(s.windows.length, 1);
  assert.deepEqual(s.errors, []);
});

test("a failing readiness response cannot open a workspace even when its body says ready", async () => {
  const s = await launchShell({readiness:[503,200]});
  assert.equal(s.windows.length, 0);
  await s.resume();
  assert.equal(s.windows.length, 1);
  assert.equal(s.requests.filter(call => call.action === "ready").length, 2);
});
