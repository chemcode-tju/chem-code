const { app, BrowserWindow, dialog, Menu, session, shell } = require("electron");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, rmSync } = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

let worker;
let window;
let quitting = false;
let handshake;
const port = Number(process.env.CHEM_CODE_DESKTOP_PORT || 17895);
const origin = `http://127.0.0.1:${port}`;
const localAppData = process.env.LOCALAPPDATA || path.join(app.getPath("home"), "AppData", "Local");
const dataRoot = path.join(localAppData, "Chem Code");
const workspace = path.join(dataRoot, "Workspace");
const token = randomBytes(32).toString("base64url");

function requestReady() {
  return new Promise((resolve) => {
    const request = http.get(`${origin}/__desktop/ready`, {
      headers: { "x-chem-code-launch": token },
      timeout: 1500,
      agent: false,
    }, (response) => {
      response.resume();
      resolve(response.statusCode === 200);
    });
    request.on("timeout", () => request.destroy());
    request.on("error", () => resolve(false));
  });
}

function startWorker() {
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
    if (isLocal(url)) return { action: "allow" };
    openWebLink(url);
    return { action: "deny" };
  });
  contents.on("did-create-window", (child) => protectNavigation(child.webContents));
}

function installMenu() {
  const chinese = app.getLocale().startsWith("zh");
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: "Chem Code",
      submenu: [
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
  dialog.showErrorBox("Chem Code", `${error.message}\n\n${path.join(dataRoot, "service.log")}`);
  app.quit();
}

async function run() {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("Invalid desktop service port.");
  }
  mkdirSync(workspace, { recursive: true });
  installMenu();
  const profile = session.fromPartition("persist:workspace");
  await profile.setProxy({ mode: "direct" });
  profile.setPermissionRequestHandler((_contents, permission, done, details) => {
    done(permission === "clipboard-sanitized-write" && isLocal(details.requestingUrl));
  });
  profile.setPermissionCheckHandler((_contents, permission, requestingOrigin) => (
    permission === "clipboard-sanitized-write" && isLocal(requestingOrigin)
  ));

  const readyFile = startWorker();
  let startupFailure;
  worker.once("error", (error) => {
    startupFailure = error;
    if (window) startupError(error);
  });
  worker.once("exit", (code) => {
    startupFailure = new Error(`The local service exited (code ${code}).`);
    if (window) startupError(startupFailure);
  });
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (quitting) return;
    if (startupFailure) throw startupFailure;
    if (existsSync(readyFile) && await requestReady()) break;
    await delay(150);
  }
  if (Date.now() >= deadline) throw new Error("The local service did not finish starting.");
  removeHandshake();
  if (quitting) return;
  await profile.cookies.set({
    url: origin,
    name: "chem_code_desktop",
    value: token,
    path: "/",
    httpOnly: true,
    sameSite: "strict",
  });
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
  await window.loadURL(origin);
}

const browserData = path.join(dataRoot, "Browser");
mkdirSync(browserData, { recursive: true });
app.setPath("userData", browserData);
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setAppUserModelId("org.chemcode.desktop");
  app.on("second-instance", () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", (event) => {
    if (quitting) return;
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
      app.quit();
    });
  });
  app.whenReady().then(run).catch(startupError);
}
