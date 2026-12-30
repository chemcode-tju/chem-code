import { t } from "../components/i18n.mjs";
import { fileIcon } from "../workspace/files/file-actions.mjs";

const $ = id => document.getElementById(id);
const defaults = { uiFont:"系统默认", chatFont:"跟随界面", codeFont:"等宽默认" };
const fallback = { uiFont:"var(--system-ui-fonts)", chatFont:"var(--font-ui)", codeFont:"var(--system-code-fonts)" };
const sampleSize = { uiFont:"var(--font-size-ui)", chatFont:"var(--reading-size)", codeFont:"var(--terminal-font-size)" };
const fontFamily = (key, name) => (name ? '"' + name + '", ' : "") + fallback[key];
const common = [
  "PingFang SC","Songti SC","Kaiti SC","Hiragino Sans GB","STHeiti","Microsoft YaHei",
  "Noto Sans CJK SC","Noto Serif CJK SC","Source Han Sans SC","Source Han Serif SC","SimSun",
  "Helvetica Neue","Avenir Next","Georgia","Times New Roman","Arial","Verdana","SF Mono",
  "Monaco","Menlo","Courier New","Consolas","JetBrains Mono","Source Code Pro","Fira Code",
  "Cascadia Code","IBM Plex Mono","Iosevka","DejaVu Sans Mono","Liberation Mono",
];

// A system family is not an @font-face rule: FontFaceSet.check alone also
// reports success for missing families. Measure the fallback and the grid.
function fontProbe() {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  const measured = new Map();
  const width = (family, sample) => {
    context.font = "32px " + family;
    return context.measureText(sample).width;
  };
  return name => {
    if (!measured.has(name)) {
      const font = '"' + name + '"';
      const present = ["serif", "monospace", "sans-serif"].some(base =>
        ["iiiiimmmmmWWl01","轨迹结构计算"].some(text =>
          Math.abs(width(font + ", " + base, text) - width(base,text)) > .1));
      const mono = present && Math.abs(width(font,"0000") - width(font,"iiii")) < .2 &&
        Math.abs(width(font,"0000") - width(font,"WWWW")) < .2;
      measured.set(name, { present, mono });
    }
    return measured.get(name);
  };
}

export function initFontPicker({theme,save}) {
  const dialog = $("font-catalog"), list = $("font-choices"), query = $("font-query");
  const size = $("terminal-font-size"), advice = $("font-advice"), apply = $("font-apply");
  const buttons = [...document.querySelectorAll("#font-settings [data-font]")];
  const preview = $("font-sample");
  const probe = fontProbe();
  let selected, current, catalogue, rows = [], opening = 0;
  for (let px = 11; px <= 24; px++) size.add(new Option(px + " px", String(px)));

  async function installed() {
    const choices = new Map();
    for (const family of common) {
      if (probe(family).present) choices.set(family, family);
    }
    // Only ask AppKit after a person opens this picker, never during launch.
    try {
      const items = await window.webkit?.messageHandlers?.chemFontCatalog?.postMessage("families");
      for (const row of Array.isArray(items) ? items : []) {
        const family = theme.fontName(row.family);
        if (family) choices.set(family, theme.fontName(row.label) || family);
      }
    } catch { /* Manual entry and the browser's available fonts remain usable. */ }
    return [...choices].map(([family,label])=>({family,label})).sort((a,b)=>
      a.label.localeCompare(b.label,document.documentElement.lang));
  }

  function refresh() {
    const settings = theme.read();
    for (const button of buttons) {
      const key = button.dataset.font, family = settings[key], label = button.querySelector("span");
      label.toggleAttribute("data-no-i18n", !!family);
      label.textContent = family || t(defaults[key]);
      button.title = label.textContent;
    }
    size.value = String(settings.terminalSize);
    $("font-reset").disabled = !buttons.some(button=>settings[button.dataset.font]);
  }
  // Preview in the picker only. Cancel, Escape and failed searches leave the
  // workspace, other open windows and their saved font preferences untouched.
  function previewFont(value) {
    preview.style.fontFamily = fontFamily(current, value);
    preview.style.fontSize = sampleSize[current];
  }
  function select(value) {
    selected = value;
    apply.disabled = value === undefined;
    previewFont(value ?? theme.read()[current]);
    for (const row of list.children) {
      row.setAttribute("aria-pressed", String(row.dataset.family === value));
      row.tabIndex = row.dataset.family === value ? 0 : -1;
    }
  }
  function draw() {
    const text = theme.fontName(query.value);
    const lowered = query.value.trim().toLocaleLowerCase();
    const matches = rows.filter(({family,label}) =>
      family.toLocaleLowerCase().includes(lowered) || label.toLocaleLowerCase().includes(lowered));
    if (text && !matches.some(item=>item.family.toLocaleLowerCase() === lowered)) {
      const {present,mono} = probe(text);
      if (present && (current !== "codeFont" || mono)) matches.unshift({family:text,label:text});
    }
    if (!lowered) matches.unshift({family:"",label:t(defaults[current])});
    advice.textContent = !matches.length ? t("未找到此字体。请核对本机安装的字体名称。") :
      current === "codeFont" ? t("此处仅列出等宽字体。") : "";
    const cards = matches.map(({family,label}) => {
      const node = document.createElement("button");
      node.type = "button";
      node.dataset.family = family;
      node.innerHTML = '<span></span><small data-no-i18n></small>' + fileIcon("check");
      node.firstElementChild.textContent = label;
      node.firstElementChild.toggleAttribute("data-no-i18n", Boolean(family));
      node.title = family && family !== label ? label + " · " + family : label;
      const sample = node.querySelector("small");
      sample.textContent = current === "codeFont" ? "01 Il  Wm  0.18 eV" : "化学 · Cu(111)";
      sample.style.fontFamily = fontFamily(current, family);
      node.addEventListener("click",()=>select(family));
      node.addEventListener("dblclick",()=>apply.click());
      return node;
    });
    list.replaceChildren(...cards);
    select(matches.find(item=>item.family === selected)?.family ?? matches[0]?.family);
    list.scrollTop = 0;
    if (!lowered) list.querySelector("[aria-pressed=true]")?.scrollIntoView({block:"nearest"});
  }

  for (const button of buttons) button.addEventListener("click", async () => {
    const generation = ++opening;
    current = button.dataset.font;
    selected = theme.read()[current];
    $("font-catalog-title").textContent = $(button.getAttribute("aria-labelledby").split(" ")[0]).textContent;
    previewFont(selected);
    rows = [];
    query.value = "";
    list.replaceChildren();
    apply.disabled = true;
    advice.textContent = t("正在读取…");
    dialog.showModal();
    query.focus();
    catalogue ??= installed();
    const all = await catalogue;
    if (!dialog.open || generation !== opening) return;
    rows = current === "codeFont" ? all.filter(item=>probe(item.family).mono) : all.slice();
    if (selected && !rows.some(item=>item.family === selected)) rows.unshift({family:selected,label:selected});
    draw();
  });
  query.addEventListener("input",draw);
  dialog.addEventListener("keydown",event=>{
    if (event.isComposing || event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dialog.close();
      return;
    }
    if (event.key === "Enter" && event.target === query) {
      event.preventDefault();
      apply.click();
      return;
    }
    if (!["ArrowUp","ArrowDown","Home","End"].includes(event.key) ||
        (!list.contains(event.target) && event.target !== query)) return;
    if (event.target === query && (event.key === "Home" || event.key === "End")) return;
    const count = list.childElementCount;
    if (!count) return;
    event.preventDefault();
    let index = event.target === query
      ? [...list.children].findIndex(row => row.getAttribute("aria-pressed") === "true")
      : [...list.children].indexOf(event.target);
    if (event.key === "Home") index = 0;
    else if (event.key === "End") index = count - 1;
    else if (index === -1) index = event.key === "ArrowUp" ? count - 1 : 0;
    else index = (index + (event.key === "ArrowUp" ? -1 : 1) + count) % count;
    const next = list.children[index];
    select(next.dataset.family);
    next.focus();
  });
  for (const close of dialog.querySelectorAll("[data-close-font]")) close.addEventListener("click",()=>dialog.close());
  apply.addEventListener("click",()=>{
    if (selected === undefined) return;
    dialog.close();
    save({[current]:selected});
  });
  size.addEventListener("change",()=>save({terminalSize:Number(size.value)}));
  $("font-reset").addEventListener("click",()=>save({uiFont:"",chatFont:"",codeFont:""}));
  return refresh;
}
