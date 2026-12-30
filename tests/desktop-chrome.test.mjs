import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const themeSource = readFileSync(new URL("../src/chemistry_agent/web/theme.js", import.meta.url), "utf8");
const glassCss = readFileSync(new URL("../src/chemistry_agent/web/solid-glass.css", import.meta.url), "utf8");
const chatWorkspaceCss = readFileSync(new URL("../src/chemistry_agent/web/chat-workspace.css", import.meta.url), "utf8");

function runThemeScript({ desktop = true, initialStorage = {} } = {}) {
  const posted = [];
  const docListeners = new Map();
  const winListeners = new Map();
  const storage = new Map(Object.entries(initialStorage));
  const styleProps = new Map();

  class FakeElement {
    constructor(tag, classes = [], attrs = {}) {
      this.tagName = tag.toUpperCase();
      this.classes = new Set(classes);
      this.attrs = attrs;
      this.parentElement = null;
    }
    matches(selector) {
      return selector.split(",").some((part) => {
        const s = part.trim();
        if (!s) return false;
        if (s.startsWith(".")) return this.classes.has(s.slice(1));
        if (s.startsWith("#")) return this.attrs.id === s.slice(1);
        const attrMatch = s.match(/^\[([^=\]]+)=['"]([^'"]+)['"]\]$/);
        if (attrMatch) return this.attrs[attrMatch[1]] === attrMatch[2];
        if (s.includes(" > ")) {
          const [parentSel, childSel] = s.split(" > ");
          return this.matches(childSel) && Boolean(this.parentElement?.matches(parentSel));
        }
        return this.tagName === s.toUpperCase();
      });
    }
    closest(selector) {
      let current = this;
      while (current) {
        if (current.matches(selector)) return current;
        current = current.parentElement;
      }
      return null;
    }
  }

  const documentElement = {
    lang: "zh-CN",
    dataset: {},
    style: { setProperty: (name, value) => styleProps.set(name, value) },
  };
  const context = {
    Element: FakeElement,
    Math,
    JSON,
    parseFloat,
    document: {
      documentElement,
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
    },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => "44px" }),
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    webkit: desktop ? { messageHandlers: { chemDesktop: { postMessage: (msg) => posted.push({ ...msg }) } } } : undefined,
  };
  context.window = context;
  context.top = context;
  context.globalThis = context;
  vm.runInNewContext(themeSource, context);

  const dispatchDoc = (type, event) => {
    const full = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...event };
    for (const fn of docListeners.get(type) || []) fn(full);
    return full;
  };
  const dispatchWin = (type, event = {}) => {
    for (const fn of winListeners.get(type) || []) fn(event);
  };
  return { context, posted, FakeElement, dispatchDoc, dispatchWin, documentElement, styleProps, storage };
}

test("legacy preferences gain a palette, partial changes keep size and native colors in sync", () => {
  const key = "chemistry.appearance";
  const { context, documentElement, styleProps, posted, storage, dispatchWin } = runThemeScript({
    initialStorage: { [key]: '{"mode":"dark","fontSize":20}' },
  });
  const theme = context.chemistryTheme;
  assert.equal(documentElement.dataset.palette, "graphite");
  assert.equal(theme.read().fontSize, 20);
  assert.ok(theme.save({ palette: "ocean" }));
  assert.equal(documentElement.dataset.theme, "dark");
  assert.equal(posted.at(-1).canvasLight, parseInt(styleProps.get("--canvas-light").slice(1), 16));
  assert.equal(posted.at(-1).canvasDark, parseInt(styleProps.get("--canvas-dark").slice(1), 16));
  theme.save({ mode: "light", fontSize: 14 }); // structure viewer edits only these fields
  assert.equal(JSON.parse(storage.get(key)).palette, "ocean");
  assert.equal(documentElement.dataset.palette, "ocean");
  theme.save({ palette: "custom", customColor: "#FFAA99" });
  assert.equal(styleProps.get("--palette-swatch"), "#ffaa99");
  storage.set(key, JSON.stringify({ palette: "iris", mode: "dark", fontSize: 18 }));
  dispatchWin("storage", { key });
  assert.equal(documentElement.dataset.palette, "iris");
  assert.equal(styleProps.get("--reading-size"), "18px");
  storage.clear();
  dispatchWin("storage", { key: null });
  assert.equal(documentElement.dataset.palette, "graphite");
  assert.deepEqual(posted.at(-1), { action: "theme", mode: "system" });
});

test("invalid colors never reach CSS and blocked storage keeps in-page changes usable", () => {
  const { context, styleProps, documentElement } = runThemeScript({
    initialStorage: { "chemistry.appearance": '{"palette":"__proto__","customColor":"url(a)","fontSize":0}' },
  });
  const theme = context.chemistryTheme;
  assert.equal(documentElement.dataset.palette, "graphite");
  assert.equal(theme.read().fontSize, 13);
  for (const value of ["#000;-", "#888", "#01234567", "bad", null, {}, []]) {
    theme.save({ palette: "custom", customColor: value });
    assert.equal(styleProps.get("--palette-swatch"), "#5476cd");
  }
  context.localStorage.setItem = () => { throw Error("quota"); };
  assert.equal(theme.save({ palette: "jade" }), false);
  assert.equal(theme.save({ mode: "dark" }), false);
  assert.equal(documentElement.dataset.palette, "jade");
  assert.equal(theme.read().mode, "dark");
});

test("accent text stays readable against every canvas, including extreme custom colors", () => {
  const {context, styleProps} = runThemeScript({desktop: false});
  const theme = context.chemistryTheme;
  const luminance = hex => hex.match(/[a-f\d]{2}/gi).reduce((value, byte, i) => {
    const channel = parseInt(byte, 16) / 255;
    return value + [.2126,.7152,.0722][i] * (channel <= .04045 ? channel / 12.92 : ((channel+.055)/1.055)**2.4);
  }, 0);
  const choices = [
    ...theme.palettes.map(({id})=>({palette:id})),
    ...["#000000","#ffffff","#ff0000","#ffff00","#00ffff","#aaaaaa","#0000ff","#62e50a"]
      .map(customColor=>({palette:"custom",customColor})),
  ];
  for (const choice of choices) {
    theme.apply(choice);
    for (const mode of ["light","dark"]) {
      const ink = luminance(styleProps.get("--palette-" + mode));
      const canvas = luminance(styleProps.get("--canvas-" + mode));
      assert.ok((Math.max(ink, canvas)+.05)/(Math.min(ink, canvas)+.05) >= 4.5,
        JSON.stringify({choice,mode,canvas,ink}));
    }
  }
});

test("theme.js syncs appearance mode to native macOS bridge and degrades cleanly in browsers", () => {
  const desktop = runThemeScript({ desktop: true });
  assert.deepEqual(desktop.posted, [{ action: "theme", mode: "system" }]);
  desktop.context.chemistryTheme.save({ mode: "dark", fontSize: 18 });
  assert.equal(desktop.documentElement.dataset.theme, "dark");
  assert.equal(desktop.styleProps.get("--reading-size"), "18px");
  assert.deepEqual(desktop.posted.at(-1), { action: "theme", mode: "dark" });

  const browser = runThemeScript({ desktop: false });
  assert.equal(browser.posted.length, 0);
  browser.context.chemistryTheme.save({ mode: "light", fontSize: 16 });
  assert.equal(browser.documentElement.dataset.theme, "light");
});

test("macOS titlebar drag only starts after pointer movement and ignores interactive controls", () => {
  const { posted, FakeElement, dispatchDoc, dispatchWin } = runThemeScript({ desktop: true });
  posted.length = 0;

  const toolbar = new FakeElement("header", ["queue-toolbar"]);
  const heading = new FakeElement("h1");
  heading.parentElement = toolbar;
  const button = new FakeElement("button");
  button.parentElement = toolbar;

  // Clicking and moving on a button inside the toolbar must not drag the window.
  dispatchDoc("mousedown", { button: 0, detail: 1, target: button, clientY: 20, screenX: 100, screenY: 20 });
  dispatchDoc("mousemove", { buttons: 1, screenX: 120, screenY: 20 });
  assert.deepEqual(posted, []);

  // Small jitter (< 3px) on the toolbar heading does not trigger window drag.
  const down = dispatchDoc("mousedown", { button: 0, detail: 1, target: heading, clientY: 20, screenX: 200, screenY: 20 });
  assert.equal(down.defaultPrevented, true);
  dispatchDoc("mousemove", { buttons: 1, screenX: 201, screenY: 21 });
  assert.deepEqual(posted, []);

  // Real drag (>= 3px) notifies native AppKit window drag once.
  dispatchDoc("mousemove", { buttons: 1, screenX: 210, screenY: 20 });
  dispatchDoc("mousemove", { buttons: 1, screenX: 230, screenY: 20 });
  assert.deepEqual(posted, [{ action: "drag" }]);
  dispatchWin("mouseup");

  // Double-clicking empty titlebar triggers macOS titlebarDoubleClick; on a button it does nothing.
  posted.length = 0;
  dispatchDoc("dblclick", { button: 0, target: button, clientY: 20 });
  assert.deepEqual(posted, []);
  dispatchDoc("dblclick", { button: 0, target: heading, clientY: 20 });
  assert.deepEqual(posted, [{ action: "titlebarDoubleClick" }]);

  // Only the navigation header is draggable. The list below it remains selectable.
  posted.length = 0;
  const list = new FakeElement("nav", ["sidebar-destinations"]);
  dispatchDoc("mousedown", { button: 0, detail: 1, target: list, clientY: 80, screenX: 20, screenY: 80 });
  dispatchDoc("mousemove", { buttons: 1, screenX: 30, screenY: 80 });
  assert.deepEqual(posted, []);

  const navigation = new FakeElement("nav", ["window-navigation"]);
  dispatchDoc("mousedown", { button: 0, detail: 1, target: navigation, clientY: 16, screenX: 20, screenY: 16 });
  dispatchDoc("mousemove", { buttons: 1, screenX: 30, screenY: 16 });
  assert.deepEqual(posted, [{ action: "drag" }]);
});

test("macOS unified titlebar styles stay scoped to data-desktop=macos and reset in fullscreen", () => {
  assert.match(glassCss, /html\[data-desktop="macos"\]/);
  assert.match(glassCss, /html\[data-desktop="macos"\]\[data-desktop-fullscreen="1"\]/);
  assert.match(glassCss, /html\[data-desktop="macos"\][^{]+\.workspace-shell :is\([^)]*\.queue-toolbar/);
  assert.match(glassCss, /html\[data-native-toolbar="1"\]\[data-navigation-items="1"\] \.workspace-shell \.window-navigation \{display:none;/);
  assert.match(glassCss, /\.workspace-shell\.dock-max\.inspector-open \.inspector-strip/);
  assert.match(chatWorkspaceCss, /html\[data-desktop="macos"\]:not\(\[data-desktop-fullscreen="1"\]\) \.terminal-window > header/);
});
