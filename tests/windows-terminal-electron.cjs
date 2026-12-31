// Opt-in smoke check against a local, unpacked Windows desktop application.
// Only the terminal target list, socket and native dialog choice are simulated.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const {setTimeout: delay} = require("node:timers/promises");

const executablePath = process.env.CHEM_CODE_TEST_EXECUTABLE;

async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const {port} = server.address();
  await new Promise(resolve => server.close(resolve));
  return String(port);
}

function desktopEnvironment(root, port) {
  const env = {...process.env};
  for (const name of Object.keys(env)) {
    if (/^(CHEM_CODE_|ELECTRON_|PYTHON|NODE_OPTIONS$)/i.test(name)) delete env[name];
  }
  const folders = {
    LOCALAPPDATA:"local", APPDATA:"roaming", USERPROFILE:"home", HOME:"home",
    TMP:"temp", TEMP:"temp", MPLCONFIGDIR:"fonts", CODEX_HOME:"codex",
  };
  for (const [name, relative] of Object.entries(folders)) {
    env[name] = path.join(root, relative);
    fs.mkdirSync(env[name], {recursive:true});
  }
  env.CHEM_CODE_DESKTOP_PORT = port;
  return env;
}

async function connectToFixture(workspace) {
  const context = workspace.context();
  const origin = new URL(workspace.url());
  assert.equal(origin.hostname, "127.0.0.1");
  const target = {host:"terminal.invalid", name:"Offline", directory:"~/", kind:"home"};
  const fixture = {writes:[], closed:false};
  await context.route("**/api/hosting/terminal/targets*", route =>
    route.fulfill({json:{targets:[target]}}));
  await context.routeWebSocket("**/*", socket => {
    const url = new URL(socket.url());
    if (url.host !== origin.host || url.pathname !== "/api/hosting/terminal" ||
        url.searchParams.get("host") !== target.host) return socket.close();
    fixture.socket = socket;
    socket.onClose(() => {fixture.closed = true;});
    socket.onMessage(data => fixture.writes.push(String(data)));
    socket.send(JSON.stringify({status:"connected"}));
    socket.send(Buffer.from("offline session\r\n"));
  });
  const popup = context.waitForEvent("page", {timeout:20000});
  await workspace.evaluate(() => document.getElementById("open-terminal").click());
  const terminal = await popup;
  terminal.setDefaultTimeout(25000);
  await terminal.locator("#terminal-hosts button").first().click();
  await terminal.locator("#terminal-connect").click();
  await terminal.locator("#connection[data-phase=connected]").waitFor();
  await terminal.locator(".xterm").first().click({position:{x:24, y:30}});
  assert.ok(fixture.socket);
  return {terminal, fixture};
}

async function checkQuit(application, workspace) {
  const {terminal, fixture} = await connectToFixture(workspace);
  await application.evaluate(({app, dialog}) => {
    globalThis.closePrompts = [];
    dialog.showMessageBoxSync = (owner, options) => {
      globalThis.closePrompts.push([
        new URL(owner.webContents.getURL()).pathname, options.defaultId, options.cancelId,
      ]);
      return 0;
    };
    setImmediate(() => app.quit());
  });
  try {
    const deadline = Date.now() + 12000;
    while (!await application.evaluate(() => globalThis.closePrompts.length)) {
      assert.ok(Date.now() < deadline, "No disconnect prompt");
      await delay(100);
    }
    // The opener can be destroyed asynchronously even after a successful veto.
    await delay(1500);
    assert.deepEqual(await application.evaluate(() => globalThis.closePrompts), [["/terminal",0,0]]);
    assert.ok(!workspace.isClosed() && !terminal.isClosed() && !fixture.closed);
    assert.equal(await terminal.evaluate(async () => (await fetch("/sessions")).status), 200);
    const offset = fixture.writes.length;
    await terminal.keyboard.type("still-alive");
    fixture.socket.send(Buffer.from("\r\nretained connection\r\n"));
    await terminal.waitForFunction(() => document.querySelector(".xterm-rows")
      ?.textContent.includes("retained connection"));
    assert.ok(fixture.writes.length > offset);
    await application.evaluate(({BrowserWindow}) => {
      BrowserWindow.getAllWindows().find(win => new URL(win.webContents.getURL()).pathname === "/").close();
    });
    if (!workspace.isClosed()) await workspace.waitForEvent("close", {timeout:8000});
    await delay(500);
    assert.ok(!terminal.isClosed() && !fixture.closed);
    assert.equal(await terminal.evaluate(async () => (await fetch("/sessions")).status), 200);
  } finally {
    await application.evaluate(({dialog}) => {dialog.showMessageBoxSync = () => 1;});
  }
}

async function run() {
  if (process.platform !== "win32") throw new Error("Run this check inside Windows.");
  assert.ok(executablePath && path.isAbsolute(executablePath) && fs.existsSync(executablePath),
    "Set CHEM_CODE_TEST_EXECUTABLE to an unpacked Chem Code.exe.");
  const {_electron: electron} = require("playwright-core");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chem-terminal-"));
  let application, child;
  try {
    application = await electron.launch({
      executablePath, cwd:root, env:desktopEnvironment(root, await availablePort()), timeout:100000,
    });
    // Playwright disposes its Electron handle when the last window exits.
    child = application.process();
    assert.equal(await application.evaluate(({app}) => app.getPath("userData")),
      path.join(root, "local", "Chem Code", "Browser"));
    const workspace = await application.firstWindow({timeout:75000});
    await workspace.locator("#message-input:enabled").waitFor({timeout:40000});
    await checkQuit(application, workspace);
    await application.close();
    assert.equal(child.exitCode, 0);
    console.log("Windows terminal kept its socket and worker through cancelled quit and opener close.");
  } finally {
    if (application && child?.exitCode === null) await application.close().catch(() => {});
    fs.rmSync(root, {recursive:true, force:true, maxRetries:8, retryDelay:250});
  }
}

if (require.main === module) run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
