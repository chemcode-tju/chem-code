import { initFontPicker } from "./font-picker.mjs";
import { t } from "../components/i18n.mjs";

const $ = id => document.getElementById(id);
const paletteButton = ({ id, name, swatch }) => {
  const button = document.createElement("button");
  button.type = "button";
  button.dataset.palette = id;
  button.style.setProperty("--chip", swatch);
  button.innerHTML = `<span class="color-chip" aria-hidden="true"><svg class="icon"><use href="/assets/design/ui-icons.svg#i-check"/></svg></span><span class="sr-only"></span>`;
  button.lastElementChild.textContent = t(name);
  button.title = t(name);
  return button;
};

/** One keyboard stop per group. Preserve the other settings on every change. */
function bindChoices(group, key, save) {
  const buttons = [...group.querySelectorAll("button")];
  for (const [index, button] of buttons.entries()) {
    button.addEventListener("click", () => save({ [key]: button.dataset[key] }));
    button.addEventListener("keydown", event => {
      if (event.altKey || event.metaKey || event.ctrlKey) return;
      const cols = getComputedStyle(group).gridTemplateColumns.split(" ").length;
      const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols }[event.key];
      let next;
      if (event.key === "Home") next = 0;
      else if (event.key === "End") next = buttons.length - 1;
      else if (step) next = (index + (cols === buttons.length ? Math.sign(step) : step) + buttons.length) % buttons.length;
      else return;
      event.preventDefault();
      buttons[next].focus();
      buttons[next].click();
    });
  }
  return value => buttons.forEach(button => {
    const selected = button.dataset[key] === value;
    button.setAttribute("aria-pressed", String(selected));
    button.tabIndex = selected ? 0 : -1;
  });
}

export function initAppearance() {
  const theme = globalThis.chemistryTheme;
  const color = $("custom-color"), hex = $("color-hex"), font = $("chat-font-size");
  const options = $("palette-options");
  const custom = paletteButton({ id: "custom", name: "自定义", swatch: theme.read().customColor });
  options.replaceChildren(...theme.palettes.map(paletteButton), custom);
  const refreshFonts = initFontPicker({theme, save});
  const showMode = bindChoices(document.querySelector("#appearance .theme-options"), "mode", save);
  const showPalette = bindChoices(options, "palette", save);

  function setError(invalid) {
    hex.setAttribute("aria-invalid", String(invalid));
    $("color-error").textContent = invalid ? t("请输入六位色值，例如 #5476CD。") : "";
  }
  function refresh() {
    const value = theme.read();
    showMode(value.mode);
    showPalette(value.palette);
    $("active-palette").textContent = options.querySelector("[aria-pressed=true]")?.textContent || "";
    font.value = String(value.fontSize);
    refreshFonts();
    custom.style.setProperty("--chip", value.customColor);
    $("palette-reset").disabled = value.palette === "graphite";
    $("custom-palette").hidden = value.palette !== "custom";
    color.value = value.customColor;
    hex.value = value.customColor.toUpperCase();
    setError(false);
  }
  function save(change) {
    const saved = theme.save(change);
    $("appearance-notice").textContent = saved ? "" : t("已应用；浏览器禁止存储，刷新后可能恢复默认。");
    refresh();
  }
  function applyHex() {
    const next = "#" + hex.value.trim().replace(/^#/, "");
    if (!theme.isHex(next)) { setError(true); return; }
    save({ palette: "custom", customColor: next });
  }
  $("palette-reset").addEventListener("click", () => {
    save({ palette: "graphite" });
    options.firstElementChild.focus();
  });
  font.addEventListener("change", () => save({ fontSize: Number(font.value) }));
  color.addEventListener("input", () => save({ palette: "custom", customColor: color.value }));
  hex.addEventListener("change", applyHex);
  hex.addEventListener("input", () => setError(false));
  hex.addEventListener("keydown", event => {
    if (event.key === "Enter") { event.preventDefault(); applyHex(); }
    else if (event.key === "Escape" && hex.value !== theme.read().customColor.toUpperCase()) {
      event.stopPropagation();
      event.preventDefault();
      refresh();
    }
  });
  window.addEventListener("storage", event => {
    if (event.key === "chemistry.appearance" || event.key === null) refresh();
  });
  refresh();
}
