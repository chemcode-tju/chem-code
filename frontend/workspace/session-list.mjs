import {escapeHtml as esc} from "../components/core.mjs";
import {getLanguage, t} from "../components/i18n.mjs";
import {fileIcon as icon} from "./files/file-actions.mjs";

const ordering = new Intl.Collator(undefined, {numeric:true, sensitivity:"base"});

export function relativeTime(stamp, now = Date.now(), english = getLanguage() === "en") {
  const date = new Date(stamp);
  if (!stamp || !Number.isFinite(+date)) return "";
  const minutes = Math.floor((now - date) / 60000);
  if (minutes < -1) return date.toLocaleDateString(english ? "en" : "zh-CN");
  if (minutes < 1) return english ? "now" : "刚刚";
  if (minutes < 60) return minutes + (english ? "m" : " 分钟");
  if (minutes < 1440) return Math.floor(minutes / 60) + (english ? "h" : " 小时");
  if (minutes < 10080) return Math.floor(minutes / 1440) + (english ? "d" : " 天");
  return date.toLocaleDateString(english ? "en-US" : "zh-CN", {
    year:new Date(now).getFullYear() === date.getFullYear() ? undefined : "2-digit",
    month:"numeric", day:"numeric",
  });
}

export function sortSessions(items, sort) {
  if (sort === "title") items.sort((a, b) => ordering.compare(a.title, b.title));
  else {
    const key = sort === "created" ? "created_at" : "updated_at";
    items.sort((a, b) => (b[key] || "").localeCompare(a[key] || ""));
  }
  return items;
}

export function sessionRow(item, {active, running, unread, draft, showTime, pin = false}) {
  const role = item.role === "lead" ? " data-project-lead" : item.role === "thread" ? " data-project-worker" : "";
  const title = pin && item.projectName ? item.projectName + " / " + item.title : item.title;
  const date = item.updated_at && new Date(item.updated_at);
  const timestamp = date && Number.isFinite(+date) ? date.toLocaleString(getLanguage()) : "";
  const hint = [title, timestamp, draft && t("有草稿")].filter(Boolean).join("\n");
  const id = esc(item.id);
  let status = "";
  if (item.pending_approval) status = `<span class="session-state">${t("待审批")}</span>`;
  else if (running) status = `<i class="session-activity" role="img" aria-label="${t("运行中")}">${icon("running")}</i>`;
  else if (unread) status = `<i class="session-unread" role="img" aria-label="${t("未读")}"></i>`;
  else if (draft && !active) status = `<span class="session-state">${t("草稿")}</span>`;
  else if (showTime && timestamp) status = `<time datetime="${esc(item.updated_at)}">${esc(relativeTime(item.updated_at))}</time>`;
  const marker = item.role === "thread" ? icon("git-branch") : item.role === "lead" ? icon("message-square-text") : "";
  return `<div class="session-row">
    <button type="button" class="session-button${active ? " active" : ""}" data-session="${id}"${role}
      aria-current="${active ? "page" : "false"}" title="${esc(hint)}">
      ${marker}<span class="session-title" data-no-i18n>${esc(title)}</span>${status}
    </button>
    <button type="button" class="icon-button session-actions" data-session-actions="${id}" aria-haspopup="menu"
      aria-expanded="false" aria-label="${esc(t("对话操作") + " · " + title)}" title="${t("对话操作")}">${icon("more")}</button>
  </div>`;
}

/** Store IDs and timestamps only. No titles, messages, paths, or model data. */
export function sessionPreferences(account) {
  const name = "chemistry.sidebar." + account;
  let saved;
  try { saved = JSON.parse(localStorage.getItem(name)); } catch { /* First visit. */ }
  const ids = key => new Set(Array.isArray(saved?.[key]) ? saved[key].filter(id => typeof id === "string") : []);
  const view = {
    name, pinned:ids("pinned"), archived:ids("archived"), unread:ids("unread"), collapsed:ids("collapsed"),
    seen:new Map(Object.entries(saved?.seen || {})),
    sort:["updated", "created", "title"].includes(saved?.sort) ? saved.sort : "updated",
    showTime:saved?.showTime !== false,
  };
  view.save = () => {
    if (view.seen.size > 2000) view.seen = new Map([...view.seen].slice(-1500));
    try {
      localStorage.setItem(name, JSON.stringify({
        pinned:[...view.pinned], archived:[...view.archived], unread:[...view.unread],
        collapsed:[...view.collapsed], seen:Object.fromEntries(view.seen),
        sort:view.sort, showTime:view.showTime,
      }));
      return true;
    } catch { return false; }
  };
  return view;
}

export function isUnread(view, item) {
  return view.unread.has(item.id) || Boolean(view.seen.has(item.id) && item.updated_at &&
    item.updated_at > view.seen.get(item.id));
}

/** First display establishes a baseline. Selecting a conversation marks it read. */
export function updateSeen(view, items, selected, opened = false) {
  let changed = false;
  for (const {id, updated_at} of items) {
    if (id === selected && opened && view.unread.delete(id)) changed = true;
    if (!updated_at || (id !== selected && view.seen.has(id)) ||
        (view.seen.has(id) && view.seen.get(id) >= updated_at)) continue;
    view.seen.delete(id);
    view.seen.set(id, updated_at);
    changed = true;
  }
  if (changed) view.save();
}

const rendered = new WeakMap();
/** Preserve the user's place when an unrelated session changes during a poll. */
export function renderList(root, html) {
  if (rendered.get(root) === html) return;
  const focused = root.contains(document.activeElement) ? document.activeElement : null;
  const key = ["session", "sessionActions", "editProject", "newIn", "enableProject", "projectHome", "projectFold"]
    .find(attr => focused?.dataset[attr]);
  root.innerHTML = html;
  rendered.set(root, html);
  if (key) {
    const match = [...root.querySelectorAll("button")].find(button => button.dataset[key] === focused.dataset[key]);
    (match || document.getElementById("session-options")).focus({preventScroll:true});

  }
}
