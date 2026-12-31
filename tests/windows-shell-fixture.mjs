// Run the shipped Windows entry point with deterministic Electron and child-process doubles.
// The harness performs no network access, starts no worker, and never touches a user profile.
import {EventEmitter} from "node:events";
import {readFileSync} from "node:fs";
import {win32 as path} from "node:path";
import {Script} from "node:vm";
import {randomBytes} from "node:crypto";

const source = readFileSync(new URL("../apps/windows/main.cjs", import.meta.url), "utf8");
const tick = () => new Promise(resolve => setImmediate(resolve));
const cancellable = () => ({cancelled:false, preventDefault() {this.cancelled = true;}});

export async function launchShell({
  wake = false, statuses = [], previousHelper, readiness = [], initiallyBound = true,
} = {}) {
  const root = "C:\\Local\\测试用户", install = "C:\\Apps\\Chem Code\\resources";
  const app = new EventEmitter(), workers = [], helpers = [], windows = [], notifications = [];
  const errors = [], requests = [], delays = [], timers = new Set(), removed = [], external = [];
  const profile = {
    cookies:{set:async value => {profile.cookie = value;}},
    setProxy:async value => {profile.proxy = value;},
    setPermissionRequestHandler(value) {profile.authorize = value;},
    setPermissionCheckHandler(value) {profile.permitted = value;},
  };
  const audit = {
    app, workers, helpers, windows, notifications, errors, requests, external, profile, timers, removed,
    confirmed:false, prompts:[], relaunches:[], finished:0, bound:initiallyBound,
    second:monitorWake => app.emit("second-instance", {}, [], "", {monitorWake}),
    resume:async () => {delays.shift()?.(); await tick();},
    tick,
  };
  class Window extends EventEmitter {
    constructor(options = {}) {
      super();
      this.options = options;
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler:value => {this.openHandler = value;},
        getURL:() => this.url,
      });
      windows.push(this);
    }
    async loadURL(url) {this.url = url; this.emit("ready-to-show");}
    show() {this.visible = true;}
    focus() {this.focused = true;}
    isMinimized() {return false;}
    static getAllWindows() {return windows.filter(win => !win.closed);}
    static fromWebContents(contents) {return windows.find(win => win.webContents === contents);}
    popup(url) {
      const child = new Window();
      child.opener = this.openHandler({url}).outlivesOpener ? null : this;
      child.url = url;
      this.webContents.emit("did-create-window", child, {url});
      return child;
    }
    close() {
      if (this.closed || (this.connected && !this.closeRequested())) return;
      this.destroy();
    }
    destroy() {
      this.closed = true;
      for (const child of Window.getAllWindows()) if (child.opener === this) child.destroy();
      this.emit("closed");
    }
    closeRequested() {
      const event = cancellable();
      this.webContents.emit("will-prevent-unload", event);
      // Electron's preventDefault here overrides the renderer's beforeunload veto.
      return event.cancelled;
    }
  }
  class Notification extends EventEmitter {
    constructor(details) {super(); this.details = details; notifications.push(this);}
    static isSupported() {return true;}
    show() {this.visible = true;}
    close() {this.visible = false;}
  }
  Object.assign(app, {
    getLocale:() => "zh-CN",
    setPath:(_key, value) => {audit.browser = value;},
    requestSingleInstanceLock:value => {audit.lock = value; return true;},
    releaseSingleInstanceLock:() => {audit.lock = null;},
    relaunch:value => {audit.relaunches.push(value);},
    setAppUserModelId:value => {audit.appId = value;},
    whenReady:async () => {},
    quit() {
      const before = cancellable();
      app.emit("before-quit", before);
      if (before.cancelled) return;
      for (const win of Window.getAllWindows()) win.close();
      if (Window.getAllWindows().length) return;
      const last = cancellable();
      app.emit("will-quit", last);
      if (!last.cancelled) audit.finished++;
    },
  });
  const electron = {
    app, BrowserWindow:Window, Notification,
    session:{fromPartition:name => {profile.partition = name; return profile;}},
    Menu:{buildFromTemplate:template => template, setApplicationMenu:menu => {audit.menu = menu;}},
    shell:{openExternal:async url => external.push(url)},
    dialog:{
      showErrorBox:(_title, message) => errors.push(message),
      showMessageBoxSync(...args) {audit.prompts.push(args.at(-1)); return audit.confirmed ? 1 : 0;},
    },
  };
  const spawn = (file, args, options) => {
    const child = Object.assign(new EventEmitter(), {
      file, args, options, exitCode:null, signalCode:null, unref() {this.detached = true;},
      stdin:Object.assign(new EventEmitter(), {end() {child.ends = (child.ends || 0) + 1;}}),
      kill() {this.killed = true;},
      finish(code = 0) {
        child.exitCode = code;
        child.emit("exit", code);
        child.emit("close", code);
      },
    });
    (file.endsWith("Monitor.exe") ? helpers : workers).push(child);
    return child;
  };
  const modules = {
    electron, "node:path":path, "node:child_process":{spawn}, "node:crypto":{randomBytes},
    "node:fs":{
      existsSync:() => audit.bound, mkdirSync() {}, mkdtempSync:prefix => prefix + workers.length,
      openSync:() => 7, closeSync() {}, rmSync:name => removed.push(name),
      readFileSync:() => JSON.stringify({executable:previousHelper}),
    },
    "node:timers/promises":{setTimeout:() => new Promise(resolve => delays.push(resolve))},
    "node:http":{get(url, options, callback) {
      const request = new EventEmitter(), action = new URL(url).pathname.split("/").at(-1);
      requests.push({url, action, options});
      const response = Object.assign(new EventEmitter(), {setEncoding() {}, headers:{}, statusCode:200});
      let data;
      if (action === "ready") {
        response.statusCode = readiness.shift() ?? 200;
        data = "ready";
      } else if (action === "start") {
        response.statusCode = 303;
        response.headers.location = wake ? "/?session=fixture" : "/";
      } else if (action === "monitor") data = statuses.shift() ?? "busy";
      else throw new Error("Unrecognized desktop request");
      queueMicrotask(() => {
        callback(response);
        if (data) response.emit("data", data);
        response.emit("end");
      });
      return request;
    }},
  };
  const env = {LOCALAPPDATA:root, CHEM_CODE_MONITOR_WAKE:wake ? "1" : "0"};
  new Script(source, {filename:"apps/windows/main.cjs"}).runInNewContext({
    URL, process:{resourcesPath:install, env}, require(name) {
      if (!Object.hasOwn(modules, name)) throw new Error("Unexpected dependency: " + name);
      return modules[name];
    },
    setImmediate,
    setTimeout(fn) {timers.add(fn); return fn;},
    clearTimeout(fn) {timers.delete(fn);},
  });
  await tick();
  return audit;
}
