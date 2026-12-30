import {t, getLanguage} from "../components/i18n.mjs";
import {escapeHtml as esc} from "../components/core.mjs";
import {fileIcon as icon} from "../workspace/files/file-actions.mjs";

export const endpoint = "/api/chat-tools";
export const label = value => esc(t(value));
export const data = value => `<span data-no-i18n>${esc(value)}</span>`;
export const pending = () => `<p class="chat-tool-state" role="status">${label("正在读取…")}</p>`;
export const empty = (title, name="find") => `<div class="chat-tool-state" role="status">${icon(name)}<p>${label(title)}</p></div>`;
export const glyph = (attribute,name,title) => `<button type="button" class="icon-button toolbar-button" ${attribute}
  title="${label(title)}" aria-label="${label(title)}">${icon(name)}</button>`;
export const action = (attribute, title, name="", style="secondary") => `<button type="button" class="${style}" ${attribute}>
  ${name?icon(name):""}${label(title)}</button>`;
export const failure = error => `<div class="chat-tool-state" role="alert">
  <p>${label(error?.message || "请求未能完成，请稍后重试。")}</p>
  ${action("data-reload","重试","refresh")}</div>`;
export const input = (id,placeholder,max=160) => `<label class="tool-search-field">
  ${icon("find")}<input id="${id}" type="search" maxlength="${max}" autocomplete="off"
  aria-label="${label(placeholder)}" placeholder="${label(placeholder)}"></label>`;
export function stamp(date) {
  const time = new Date(date);
  if (!Number.isFinite(+time)) return "";
  return time.toLocaleDateString(getLanguage() === "en" ? "en-US":"zh-CN", {
    year:time.getFullYear() !== new Date().getFullYear()?"numeric":undefined,month:"short",day:"numeric",
  });
}
export function saveFile(name, text, type) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([text],{type:type+";charset=utf-8"}));
  link.download = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g,"_");
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(()=>URL.revokeObjectURL(link.href),60000);
}
export function feedback(panel,error) {
  const status = panel.querySelector("[data-tool-error]");
  if (status) status.textContent = t(error.message || "请求未能完成，请稍后重试。");
}

/** Focus the current match without taking text input away from the search field. */
export function arrowSearch(field, results, selector) {
  let chosen = -1;
  const items = () => [...results.querySelectorAll(selector)].filter(row=>row.getClientRects().length);
  const reset = () => {
    chosen = -1;
    field.removeAttribute("aria-activedescendant");
    results.querySelector("[data-current]")?.removeAttribute("data-current");
  };
  field.addEventListener("keydown",event=>{
    if (event.isComposing || event.keyCode === 229 || !["ArrowDown","ArrowUp","Enter"].includes(event.key)) return;
    event.preventDefault();
    const rows = items();
    if (!rows.length) return;
    if (event.key==="Enter") { (rows[chosen] || rows[0]).click(); return; }
    results.querySelector("[data-current]")?.removeAttribute("data-current");
    chosen = chosen < 0 ? (event.key==="ArrowDown"?0:rows.length-1) :
      (chosen + (event.key==="ArrowDown"?1:-1)+rows.length)%rows.length;
    const row = rows[chosen];
    row.dataset.current = "";
    row.id ||= field.id + "-item-" + chosen;
    field.setAttribute("aria-activedescendant",row.id);
    row.scrollIntoView({block:"nearest"});
  });
  field.addEventListener("input",reset);
  results.addEventListener("pointermove",reset);
  return reset;
}
