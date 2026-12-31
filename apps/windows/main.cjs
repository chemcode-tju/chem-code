const { app, BrowserWindow, dialog, Menu, Notification, session, shell } = require("electron");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, rmSync } = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

let worker;
let window;
let quitting = false;
let closingTerminal;
let handshake;
const monitorWake = process.env.CHEM_CODE_MONITOR_WAKE === "1";
delete process.env.CHEM_CODE_MONITOR_WAKE;
let foregroundRequested = !monitorWake;
let attention;
let serviceReady = false;
let opening = false;
let relaunch = false;
const port = Number(process.env.CHEM_CODE_DESKTOP_PORT || 17895);
const origin = `http://127.0.0.1:${port}`;
const localAppData = process.env.LOCALAPPDATA || path.join(app.getPath("home"), "AppData", "Local");
const dataRoot = path.join(localAppData, "Chem Code");
const workspace = path.join(dataRoot, "Workspace");
const token = randomBytes(32).toString("base64url");

function desktopRequest(endpoint) {
  return new Promise((resolve) => {
    const request = http.get(`${origin}/__desktop/${endpoint}`, {
      headers: { "x-chem-code-launch": token },
      timeout: endpoint === "start" ? 30000 : 2000,
      agent: false,
    }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { text += chunk.slice(0, 512 - text.length); });
      response.on("error", () => resolve({}));
      response.on("end", () => resolve({
        code: response.statusCode, text, location: response.headers.location,
      }));
    });
    request.on("timeout", () => request.destroy());
    request.on("error", () => resolve({}));
  });
}

function startWorker(background) {
  const python = path.join(process.resourcesPath, "Python", "python.exe");
  handshake = mkdtempSync(path.join(dataRoot, "startup-"));
  const readyFile = path.join(handshake, "bound");
  const fd = openSync(path.join(dataRoot, "service.log"), "w");
  try {
    worker = spawn(python, ["-I", "-B", "-X", "utf8", "-m", "chemistry_agent.desktop"], {
      stdio: ["pipe", fd, fd],
      cwd: workspace,
      windowsHide: true,
      env: {
        ...process.env,
        LOCALAPPDATA: localAppData,
        CHEM_CODE_DESKTOP_DATA: workspace,
        CHEM_CODE_MONITOR_WAKE: background ? "1" : "0",
        CHEM_CODE_DESKTOP_PORT: String(port),
        CHEM_CODE_DESKTOP_TOKEN: token,
        CHEM_CODE_DESKTOP_READY_FILE: readyFile,
      },
    });
  } finally {
    closeSync(fd);
  }
  worker.stdin.on("error", () => {});
  return readyFile;
}

function isLocal(url) {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

function isTerminal(url) {
  return isLocal(url) && /^\/terminal(?:\/|$)/.test(new URL(url).pathname);
}

function resumeQuit() {
  closingTerminal = undefined;
  // Let Electron finish removing the closed window before looking for the next.
  setImmediate(() => { if (!quitting) app.quit(); });
}

function closeTerminalsFirst(event) {
  if (quitting) return;
  // Electron can destroy an opener even when its child cancels beforeunload.
  // Ask each terminal to close before dispatching quit to the other windows.
  const terminal = closingTerminal || BrowserWindow.getAllWindows().find(
    candidate => isTerminal(candidate.webContents.getURL()),
  );
  if (!terminal) return;
  event.preventDefault();
  if (closingTerminal) return;
  closingTerminal = terminal;
  terminal.once("closed", resumeQuit);
  terminal.close();
}

function openWebLink(url) {
  try {
    if (["http:", "https:"].includes(new URL(url).protocol)) {
      void shell.openExternal(url).catch(() => {});
    }
  } catch {
    // Block malformed URLs and non-web schemes.
  }
}

function protectNavigation(contents) {
  contents.on("will-prevent-unload", (event) => {
    // Only a live SSH terminal vetoes closing. Acknowledge it in the owning
    // window before the local worker (which holds the socket) is asked to stop.
    const url = contents.getURL();
    if (!isTerminal(url)) return;
    const zh = app.getLocale().startsWith("zh");
    const owner = BrowserWindow.fromWebContents(contents);
    const selected = dialog.showMessageBoxSync(owner, {
      type: "warning",
      title: "Chem Code",
      message: zh ? "断开 SSH 终端？" : "Disconnect the SSH terminal?",
      detail: zh ? "关闭窗口可能会中断正在运行的交互式命令。"
        : "Closing this window may interrupt interactive commands.",
      buttons: zh ? ["取消", "断开连接"] : ["Cancel", "Disconnect"],
      defaultId: 0,
      cancelId: 0,
    });
    // Electron's preventDefault here overrides the renderer's veto.
    if (selected === 1) {
      event.preventDefault();
    } else if (owner && owner === closingTerminal) {
      owner.removeListener("closed", resumeQuit);
      closingTerminal = undefined;
    }
  });
  contents.on("will-navigate", (event) => {
    if (!isLocal(event.url)) {
      event.preventDefault();
      openWebLink(event.url);
    }
  });
  contents.on("will-redirect", (event) => {
    if (event.isMainFrame && !isLocal(event.url)) event.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (isTerminal(url)) return { action: "allow", outlivesOpener: true };
    if (isLocal(url)) return { action: "allow" };
    openWebLink(url);
    return { action: "deny" };
  });
  contents.on("did-create-window", (child) => protectNavigation(child.webContents));
}

function startMonitor(show = true) {
  const helper = path.join(process.resourcesPath, "Python", "Chem Code Monitor.exe");
  if (!show) {
    // A portable update can move the app. Replace a previously enabled helper
    // only when it points into another installation.
    try {
      const file = path.join(workspace, "monitor-assistant", "preferences.json");
      const saved = JSON.parse(readFileSync(file, "utf8")).executable;
      if (!saved || saved.toLowerCase() === helper.toLowerCase()) return;
    } catch {
      return;
    }
  }
  const child = spawn(helper, ["-I", "-B", "-X", "utf8", "-m", "chemistry_agent.windows_monitor"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    cwd: path.dirname(helper),
    env: {
      ...process.env, LOCALAPPDATA: localAppData,
      CHEM_CODE_TRAY_OPEN: show ? "1" : "0",
      CHEM_CODE_TRAY_UPGRADE: show ? "0" : "1",
    },
  });
  child.once("error", (error) => {
    if (show) dialog.showErrorBox("Chem Code Monitor", error.message);
  });
  child.unref();
}

function installMenu() {
  const chinese = app.getLocale().startsWith("zh");
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: "Chem Code",
      submenu: [
        {
          id: "open-monitor",
          label: chinese ? "打开监控助手" : "Open Monitor",
          click: () => startMonitor(),
        },
        {
          label: chinese ? "打开应用数据目录" : "Open app data folder",
          click: () => void shell.openPath(workspace),
        },
        { type: "separator" },
        { label: chinese ? "退出" : "Quit", role: "quit" },
      ],
    },
    {
      label: chinese ? "编辑" : "Edit",
      submenu: [{ role: "undo" }, { role: "redo" }, { type: "separator" },
        { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }],
    },
    {
      label: chinese ? "视图" : "View",
      submenu: [{ role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" },
        { type: "separator" }, { role: "togglefullscreen" }],
    },
  ]));
}

function removeHandshake() {
  if (!handshake) return;
  rmSync(handshake, { recursive: true, force: true });
  handshake = undefined;
}

function startupError(error) {
  if (quitting) return;
  if (foregroundRequested) dialog.showErrorBox("Chem Code", `${error.message}\n\n${path.join(dataRoot, "service.log")}`);
  app.quit();
}

function reopen() {
  foregroundRequested = true;
  if (window?.isMinimized()) window.restore();
  if (window) window.focus();
  else if (serviceReady) void openWorkspace().catch(startupError);
}

async function followWake() {
  let missed = 0;
  while (!foregroundRequested && !quitting) {
    const status = await desktopRequest("monitor");
    if (foregroundRequested || quitting) return;
    if (status.code !== 200) {
      if (++missed >= 20) throw new Error("Desktop monitor did not respond.");
    } else {
      missed = 0;
      if (status.text === "idle") {
        app.quit();
        return;
      }
      if (status.text === "approval" && !attention && Notification.isSupported()) {
        const zh = app.getLocale().startsWith("zh");
        attention = new Notification({
          title: "Chem Code",
          body: zh ? "主对话正在等你确认。点击打开项目。" : "The project lead needs your input. Click to open.",
        });
        attention.on("click", reopen);
        attention.show();
      }
    }
    await delay(2000);
  }
}

async function run() {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("Invalid desktop service port.");
  }
  mkdirSync(workspace, { recursive: true });
  const background = !foregroundRequested;
  const readyFile = startWorker(background);
  let startupFailure;
  worker.once("error", (error) => {
    startupFailure = error;
    if (serviceReady) startupError(error);
  });
  worker.once("exit", (code) => {
    startupFailure = new Error(`The local service exited (code ${code}).`);
    if (serviceReady) startupError(startupFailure);
  });
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (quitting) return;
    if (startupFailure) {
      if (background && foregroundRequested) {
        // A manual launch raced a wake which the database no longer accepts.
        removeHandshake();
        return run();
      }
      throw startupFailure;
    }
    if (existsSync(readyFile)) {
      const ready = await desktopRequest("ready");
      if (ready.code === 200 && ready.text === "ready") break;
    }
    await delay(150);
  }
  if (Date.now() >= deadline) throw new Error("The local service did not finish starting.");
  removeHandshake();
  if (quitting) return;
  serviceReady = true;
  if (foregroundRequested) await openWorkspace();
  else await followWake();
}

async function openWorkspace() {
  if (opening || quitting || window) return;
  opening = true;
  attention?.close();
  const response = await desktopRequest("start");
  if (quitting) return;
  if (response.code !== 303 || !/^\/(\?session=[a-z0-9-]+)?$/i.test(response.location || "")) {
    throw new Error("The desktop workspace could not be opened.");
  }
  installMenu();
  startMonitor(false);
  const profile = session.fromPartition("persist:workspace");
  await profile.setProxy({ mode: "direct" });
  profile.setPermissionRequestHandler((_contents, permission, done, details) => {
    done(permission === "clipboard-sanitized-write" && isLocal(details.requestingUrl));
  });
  profile.setPermissionCheckHandler((_contents, permission, requestingOrigin) => (
    permission === "clipboard-sanitized-write" && isLocal(requestingOrigin)
  ));
  await profile.cookies.set({
    url: origin,
    name: "chem_code_desktop",
    value: token,
    path: "/",
    httpOnly: true,
    sameSite: "strict",
  });
  if (quitting) return;
  window = new BrowserWindow({
    title: "Chem Code",
    width: 1280,
    height: 820,
    minWidth: 680,
    minHeight: 480,
    show: false,
    webPreferences: { session: profile, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  protectNavigation(window.webContents);
  window.once("ready-to-show", () => window.show());
  window.on("closed", () => { window = undefined; });
  await window.loadURL(origin + response.location);
  opening = false;
}

const browserData = path.join(dataRoot, "Browser");
mkdirSync(browserData, { recursive: true });
app.setPath("userData", browserData);
if (!app.requestSingleInstanceLock({ monitorWake })) {
  app.quit();
} else {
  app.setAppUserModelId("org.chemcode.desktop");
  app.on("second-instance", (_event, _argv, _cwd, data) => {
    if (data?.monitorWake) return;
    if (!quitting) {
      reopen();
    } else if (!relaunch) {
      // A user double-click during shutdown must outlive the old service and
      // its exclusive profile lock. Never inherit the wake flag or arguments.
      relaunch = true;
      app.relaunch({ args: [] });
    }
  });
  app.on("before-quit", closeTerminalsFirst);
  app.on("window-all-closed", () => app.quit());
  // will-quit runs only after all windows have accepted the close. If a terminal
  // vetoes the quit, it must retain its worker and its established connection.
  app.on("will-quit", (event) => {
    if (quitting) {
      if (worker && worker.exitCode === null && worker.signalCode === null) event.preventDefault();
      return;
    }
    quitting = true;
    if (!worker || worker.exitCode !== null || worker.signalCode !== null) {
      removeHandshake();
      return;
    }
    event.preventDefault();
    worker.stdin.end();
    const timer = setTimeout(() => worker.kill(), 11000);
    worker.once("close", () => {
      clearTimeout(timer);
      removeHandshake();
      app.releaseSingleInstanceLock();
      app.quit();
    });
  });
  app.whenReady().then(run).catch(startupError);
}
