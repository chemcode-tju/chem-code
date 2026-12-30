/* Loaded before styles so navigation does not flash the wrong theme. */
(() => {
  try { document.documentElement.lang = localStorage.getItem('chemistry.language') === 'en' ? 'en' : 'zh-CN'; } catch { /* Optional storage. */ }
  const storageKey = "chemistry.appearance";
  const defaults = { mode: "system", fontSize: 13, palette: "graphite", customColor: "#5476cd", terminalSize: 14 };
  const fontName = value => typeof value === "string" && /^[\p{L}\p{N}\p{M} ._+()-]{1,96}$/u.test(value) ? value.trim() : "";
  // Keep large surfaces near neutral. The swatch and controls carry the tint.
  // Share canvas colors with the native title bar before first paint.
  const palettes = [
    { id: "graphite", name: "石墨", swatch: "#696969", light: "#363636", dark: "#e0e0e0", day: "#ffffff", night: "#181818" },
    { id: "ocean", name: "海蓝", swatch: "#387ad5", light: "#1957a3", dark: "#9dcaff", day: "#fafcfe", night: "#181b1e" },
    { id: "jade", name: "松石", swatch: "#098981", light: "#00665f", dark: "#82dfcf", day: "#fafdfc", night: "#181d1c" },
    { id: "olive", name: "苔绿", swatch: "#668343", light: "#41651d", dark: "#bada91", day: "#fcfdfa", night: "#1b1c19" },
    { id: "amber", name: "琥珀", swatch: "#c07921", light: "#8c4d06", dark: "#f6c47e", day: "#fffdfa", night: "#1d1b18" },
    { id: "rose", name: "蔷薇", swatch: "#c45a7d", light: "#9e365a", dark: "#f9b4c9", day: "#fffafb", night: "#1e191b" },
    { id: "iris", name: "紫藤", swatch: "#8066ca", light: "#6241ad", dark: "#cdbeff", day: "#fcfbfe", night: "#1b191e" },
  ];
  const isHex = value => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
  function customPalette(hex) {
    const rgb = hex.slice(1).match(/../g).map(channel => parseInt(channel, 16));
    const mix = (gray, weight) => rgb.map(channel => Math.round(channel * (1 - weight) + gray * weight));
    const color = channels => "#" + channels.map(c => c.toString(16).padStart(2, "0")).join("");
    // Preserve the chosen hue. Only adjust the foreground if its luminance
    // would compromise legibility, including on a tinted or selected surface.
    function ink(dark) {
      for (let i = 0; i <= 100; i++) {
        const channels = mix(dark ? 255 : 0, i / 100);
        const [r, g, b] = channels.map(c => c <= 10 ? c / 3294.6 : ((c / 255 + .055) / 1.055) ** 2.4);
        const y = .2126 * r + .7152 * g + .0722 * b;
        if (dark ? y >= .56 : y <= .105) return color(channels);
      }
    }
    return { id: "custom", name: "自定义", swatch: hex, light: ink(false), dark: ink(true),
      day: color(mix(254, .982)), night: color(mix(24, .978)) };
  }
  function desktopBridge() {
    try { return window.webkit?.messageHandlers?.chemDesktop || null; }
    catch { return null; }
  }
  function postDesktop(payload) {
    try { desktopBridge()?.postMessage(payload); }
    catch { /* Optional native bridge. */ }
  }
  function normalize(value) {
    const known = value?.palette === "custom" || palettes.some(({ id }) => id === value?.palette);
    return {
      mode: ["light", "dark", "system"].includes(value?.mode) ? value.mode : defaults.mode,
      fontSize: Number.isInteger(value?.fontSize) && value.fontSize >= 13 && value.fontSize <= 22 ? value.fontSize : defaults.fontSize,
      palette: known ? value.palette : defaults.palette,
      uiFont: fontName(value?.uiFont), chatFont: fontName(value?.chatFont), codeFont: fontName(value?.codeFont),
      terminalSize: Number.isInteger(value?.terminalSize) && value.terminalSize >= 11 && value.terminalSize <= 24
        ? value.terminalSize : defaults.terminalSize,
      customColor: isHex(value?.customColor) ? value.customColor.toLowerCase() : defaults.customColor,
    };
  }
  let unsaved = null;
  function read() {
    if (unsaved) return { ...unsaved };
    try { return normalize(JSON.parse(localStorage.getItem(storageKey))); }
    catch { return { ...defaults }; }
  }
  const system = matchMedia("(prefers-color-scheme: dark)");
  function apply(value) {
    const settings = normalize(value);
    const dark = settings.mode === "dark" || (settings.mode === "system" && system.matches);
    const palette = palettes.find(({ id }) => id === settings.palette) || customPalette(settings.customColor);
    const root = document.documentElement;
    root.dataset.theme = dark ? "dark" : "light";
    root.dataset.palette = palette.id;
    const family = (name, fallback) => (name ? '"' + name + '", ' : "") + fallback;
    root.style.setProperty("--font-ui", family(settings.uiFont, "var(--system-ui-fonts)"));
    root.style.setProperty("--font-reading", family(settings.chatFont, "var(--font-ui)"));
    root.style.setProperty("--font-code", family(settings.codeFont, "var(--system-code-fonts)"));
    root.style.setProperty("--reading-size", settings.fontSize + "px");
    root.style.setProperty("--terminal-font-size", settings.terminalSize + "px");
    root.style.setProperty("--canvas-light", palette.day);
    root.style.setProperty("--canvas-dark", palette.night);
    root.style.setProperty("--palette-light", palette.light);
    root.style.setProperty("--palette-dark", palette.dark);
    root.style.setProperty("--palette-swatch", palette.swatch);
    if (window === window.top) {
      const canvas = palette.id === defaults.palette ? {} : {
        canvasLight: parseInt(palette.day.slice(1), 16), canvasDark: parseInt(palette.night.slice(1), 16),
      };
      postDesktop({ action: "theme", mode: settings.mode, ...canvas });
    }
    return settings;
  }
  function save(changes) {
    // Reading size, mode and color can be edited in different windows.
    const settings = apply({ ...read(), ...changes });
    try {
      localStorage.setItem(storageKey, JSON.stringify(settings));
      unsaved = null;
    } catch { unsaved = settings; }
    try { if (window !== window.top) window.top?.chemistryTheme?.apply?.(settings); }
    catch { /* Cross-origin parent. */ }
    return !unsaved;
  }
  globalThis.chemistryTheme = { read, apply, save, palettes, isHex, fontName };
  apply(read());
  system.addEventListener("change", () => apply(read()));
  addEventListener("storage", event => {
    if (event.key !== null && event.key !== storageKey) return;
    unsaved = null;
    apply(read());
  });

  if (window === window.top && desktopBridge()) {
    const dragSelectors = ".topbar, .queue-toolbar, .window-navigation, .sidebar-header, .inspector-strip, .settings-header, .terminal-window > header, .auth-loading";
    const interactiveSelectors = "button, a, input, select, textarea, summary, label, [role='button'], [role='tab'], [role='option'], [contenteditable='true'], .workspace-target, .dock-tab, .dock-add, #dock-grip, #sidebar-grip";
    const isTitlebarRegion = target => {
      if (!(target instanceof Element) || document.documentElement.dataset.nativeToolbar === '1') return false;
      if (target.closest(interactiveSelectors)) return false;
      return Boolean(target.closest(dragSelectors));
    };
    let pendingDrag = null;
    document.addEventListener("mousedown", (event) => {
      if (event.button !== 0 || event.detail !== 1) { pendingDrag = null; return; }
      if (!isTitlebarRegion(event.target)) { pendingDrag = null; return; }
      event.preventDefault();
      pendingDrag = { x: event.screenX, y: event.screenY };
    });
    document.addEventListener("mousemove", (event) => {
      if (!pendingDrag) return;
      if ((event.buttons & 1) === 0) { pendingDrag = null; return; }
      if (Math.hypot(event.screenX - pendingDrag.x, event.screenY - pendingDrag.y) < 3) return;
      pendingDrag = null;
      postDesktop({ action: "drag" });
    });
    const clearDrag = () => { pendingDrag = null; };
    addEventListener("mouseup", clearDrag);
    addEventListener("blur", clearDrag);
    document.addEventListener("dblclick", (event) => {
      if (event.button !== 0 || !isTitlebarRegion(event.target)) return;
      pendingDrag = null;
      event.preventDefault();
      postDesktop({ action: "titlebarDoubleClick" });
    });
  }
})();
