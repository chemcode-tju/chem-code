import {t} from "../components/i18n.mjs";

const $ = id => document.getElementById(id);
const mac = navigator.userAgentData?.platform === "macOS" || /Mac|iPad|iPhone/.test(navigator.platform);
const macSymbols = {Meta:"⌘", Shift:"⇧", Alt:"⌥", Control:"⌃"};
const punctuation = {Comma:",", Slash:"/", BracketLeft:"[", BracketRight:"]", Backslash:"\\"};

function formatted(binding) {
  const parts = binding.split("+");
  if (!mac) return parts.map(part => part === "Control" ? "Ctrl" : part).join("+");
  const key = parts.pop();
  return parts.reverse().map(part => macSymbols[part]).join("") + key;
}

/** Both the key map and the help sheet read each control's aria-keyshortcuts. */
export function installShortcuts({find, exportChat, research, inChat}) {
  const dialog = $("keyboard-help");
  const modifier = mac ? "Meta+" : "Control+";
  const searchable = () => !$("chat-search").hidden;
  const commands = [
    ["new-chat", "新聊天"],
    ["chat-search", "搜索对话与命令", searchable],
    ["chat-scroll", "在对话中查找", () => searchable() && inChat(), find],
    ["prompt-upload", "常用提示词", searchable],
    ["marks-entry", "研究摘录", searchable],
    ["conversation", "导出对话", () => searchable() && inChat() && !$("conversation").hidden, exportChat],
    ["sidebar-toggle", "展开或收起侧栏"],
    ["tools-toggle", "切换研究面板", inChat],
    ["navigate-back", "后退"],
    ["navigate-forward", "前进"],
    ["research-entry", "研究台账", null, research],
    ["open-terminal", "服务器终端", () => !$("open-terminal").hidden],
    ["workspace-preferences", "设置"],
    ["shortcuts-entry", "键盘快捷键"],
  ].map(([id,label,available,run]) => {
    const control = $(id);
    const bindings = control.getAttribute("aria-keyshortcuts").trim().split(/\s+/);
    return {id,label,bindings,available,run:run || (() => control.click())};
  });
  const byKey = new Map();
  for (const row of commands) {
    for (const chord of row.bindings) byKey.set(chord,row);
  }
  const newChat = commands.find(row => row.id === "new-chat");
  $("new-chat").querySelector("kbd").textContent = formatted(newChat.bindings.find(key => key.startsWith(modifier)));

  function draw() {
    const entries = [];
    for (const row of commands) {
      if (row.available && !row.available()) continue;
      const term = document.createElement("dt");
      term.textContent = t(row.label);
      const value = document.createElement("dd");
      for (const binding of row.bindings) {
        if (!binding.startsWith(modifier)) continue;
        const shortcut = document.createElement("kbd");
        shortcut.dataset.noI18n = "";
        shortcut.textContent = formatted(binding);
        value.append(shortcut);
      }
      entries.push(term,value);
    }
    $("keyboard-list").replaceChildren(...entries);
  }

  $("shortcuts-entry").addEventListener("click", () => {
    if (document.querySelector("dialog[open]")) return;
    draw();
    dialog.showModal();
  });
  window.addEventListener("languagechange", () => { if (dialog.open) draw(); });
  document.addEventListener("keydown", event => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        event.metaKey === event.ctrlKey || event.getModifierState("AltGraph") ||
        !$("login-screen").hidden || document.querySelector("dialog[open]")) return;
    const latin = /^[a-z]$/i.test(event.key);
    const key = latin ? event.key.toUpperCase() :
      punctuation[event.code] || (/^Key[A-Z]$/.test(event.code) ? event.code.slice(3) : event.key);
    const parts = [event.metaKey ? "Meta" : "Control",event.altKey && "Alt",event.shiftKey && "Shift",key];
    const row = byKey.get(parts.filter(Boolean).join("+"));
    if (!row || (row.available && !row.available())) return;
    if (row.id === "chat-scroll" && event.target.closest("#inspector")) return;
    event.preventDefault();
    if (!event.repeat) row.run();
  });
}
