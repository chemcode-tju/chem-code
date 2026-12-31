import {escapeHtml as esc} from "../components/core.mjs";
import {fileIcon as icon} from "../workspace/files/file-actions.mjs";
import {t} from "../components/i18n.mjs";
import {executionLabel, fileCaption, hostLabel, threadGroup, threadLabel, timeLabel} from "./project-view.mjs";
import {relativeTime} from "../workspace/session-list.mjs";
import {categoryIcon, categoryLabel, fileSize, itemTitle, sourceLabel} from "./project-space-data.mjs";
import {assistantState, projectRows, statusLabel, timeText} from "./continuation-view.mjs";
import {batchStatus} from "./continuation-reports.mjs";

const groups = [
  ["attention","需处理"], ["active","进行中"], ["reported","本轮已完成"], ["idle","其他子任务"],
];
const marker = {attention:"alert", active:"running", reported:"check", idle:"clock"};
const text = value => `<span data-no-i18n>${esc(value)}</span>`;
const action = (key, glyph, label, id = "") => `<button type="button" class="quiet-button" data-desk="${key}"
  data-id="${esc(id)}">${icon(glyph)}<span>${t(label)}</span></button>`;
const heading = (label, count) => `<h3>${t(label)}${count > 1 ? `<span>${count}</span>` : ""}</h3>`;
const relative = stamp => stamp ? `<time datetime="${esc(stamp)}" title="${esc(new Date(stamp).toLocaleString())}">${relativeTime(stamp)}</time>` : "";
export const deskNote = message => `<p class="desk-note">${esc(t(message))}</p>`;
export const deskError = message => `<div role="alert">${deskNote(message)}${action("reload","refresh","重试")}</div>`;

function threadButton(thread, inventory) {
  const group = threadGroup(thread);
  const target = thread.compute_host && hostLabel(thread.compute_host, inventory?.hosts);
  const status = threadLabel(thread);
  const alreadyGrouped = !thread.pending_approval && ["running","completed"].includes(thread.status);
  const note = [!alreadyGrouped && status, target].filter(Boolean).join(" · ");
  const hint = [thread.title, status, executionLabel(thread, inventory)].filter(Boolean).join(" · ");
  return `<button type="button" class="desk-row" data-desk="peek" data-id="${esc(thread.id)}"
      data-group="${group}" data-status="${esc(thread.status)}" title="${esc(hint)}">
    ${icon(marker[group])}<span class="desk-info">${text(thread.title)}
      ${note ? `<small data-no-i18n>${esc(note)}</small>` : ""}
    </span>${relative(thread.updated_at)}
  </button>`;
}

export function threadGroups(project, session, query = "", inventory) {
  const threads = project.threads || [];
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const members = new Set([project.lead_id,...threads.map(item => item.id)]);
  const byGroup = new Map(groups.map(([id]) => [id, []]));
  for (const item of threads) {
    if (terms.length) {
      const content = [item.title, threadLabel(item), executionLabel(item, inventory)].join(" ").toLocaleLowerCase();
      if (!terms.every(term => content.includes(term))) continue;
    }
    byGroup.get(threadGroup(item)).push(item);
  }
  const latest = (a, b) => (b.updated_at || "").localeCompare(a.updated_at || "");
  const markup = groups.map(([key, title]) => {
    const items = byGroup.get(key);
    if (!items.length) return "";
    return `<section>${heading(title, items.length)}${items.sort(latest).map(item => threadButton(item, inventory)).join("")}</section>`;
  }).join("");
  if (terms.length) return markup || deskNote("没有匹配的子任务");
  const chats = project.sessions.filter(item => !members.has(item.id));
  const related = chats.length ? `<details class="desk-others" data-section-id="chats"><summary>
    ${icon("chevron")}${t("其他项目对话")}<span>${chats.length}</span></summary>
    ${chats.map(item => `<button type="button" class="desk-row" data-desk="chat" data-id="${esc(item.id)}"${item.id === session ? ' aria-current="page"' : ''}>
      ${icon("chat")}<span class="desk-info">${text(item.title)}</span>${relative(item.updated_at)}</button>`).join("")}</details>` : "";
  const empty = `<div class="desk-empty">${action("task","branch-plus","新建子任务")}</div>`;
  return (markup || empty) + related;
}

/** A prior report can remain visible while the next turn is running. */
export function threadDetails(thread, inventory) {
  if (!thread) return deskNote("这个子任务已不在项目中。");
  const pending = thread.pending_approval || threadGroup(thread) === "active";
  const execution = executionLabel(thread, inventory);
  const report = thread.summary ? `<section>${heading(pending ? "上一轮回报" : "最近回报")}
    ${timeLabel(thread.reported_at)}<p data-no-i18n>${esc(thread.summary)}</p></section>` : "";
  const task = thread.task ? `<section>${heading("任务要求")}<p data-no-i18n>${esc(thread.task)}</p></section>` : "";
  return `<article class="desk-detail">
    <header><h2 data-no-i18n>${esc(thread.title)}</h2>${threadLabel(thread)} · ${timeLabel(thread.updated_at)}</header>
    ${execution ? `<small data-no-i18n>${esc(execution)}</small>` : ""}
    <div class="desk-tools">
      ${action("chat","chat","打开对话",thread.id)}
      <a class="icon-button" aria-label="${t("在新窗口打开子任务")}" title="${t("在新窗口打开子任务")}"
        href="/?session=${encodeURIComponent(thread.id)}&amp;project_window=1" target="_blank" rel="noopener noreferrer">${icon("external-link")}</a>
    </div>
    ${pending ? task + report : report + task}
    ${!pending ? action("continue","play","继续子任务",thread.id) : ""}
  </article>`;
}

export function projectResources(project, inventory) {
  const place = [hostLabel(project.host_id, inventory?.hosts), project.directory || t("独立项目目录")].filter(Boolean).join(" · ");
  const goal = project.goal?.trim();
  const instructions = project.instructions?.trim();
  return `<section class="desk-brief">
    ${goal ? `${heading("项目目标")}<p data-no-i18n>${esc(goal)}</p>` : ""}
    <button type="button" class="desk-row" data-desk="settings" title="${esc(place)}">${icon("folder")}
      <span class="desk-info">${text(place)}</span></button>
    ${instructions ? `<button type="button" class="desk-row" data-desk="settings">${icon("pen-line")}
      <span class="desk-info">${t("项目指令")}<small data-no-i18n>${esc(instructions)}</small></span></button>` : ""}
  </section>`;
}

function fileButton(item, index) {
  const folder = index.folders.get(item.id);
  const title = itemTitle(item);
  const kind = categoryLabel(item.kind);
  const hint = [folder ? item.path : title, kind, sourceLabel(item), fileSize(item.size), item.version && `v${item.version}`]
    .filter(Boolean).join(" · ");
  return `<button type="button" class="desk-row" data-desk="file" data-id="${esc(item.id)}"
      data-entry-kind="${esc(item.kind)}" title="${esc(hint)}">
    ${icon(categoryIcon(item.kind))}<span class="sr-only">${esc(kind)}</span>
    <span class="desk-info" data-no-i18n>${item.url ? fileCaption(folder,title) : `<span>${esc(title)}</span>`}</span>${relative(item.at)}</button>`;
}

export function projectFiles(index, truncated) {
  const kinds = ["report","progress","data","image","structure","document"];
  const choices = kinds.filter(name => index.kinds.get(name)?.length).map(name =>
    `<button type="button" data-desk="category" data-id="${name}">${icon(categoryIcon(name))}
      <span>${categoryLabel(name)}</span><small>${index.kinds.get(name).length}</small></button>`).join("");
  const pinned = index.kinds.get("pins") || [];
  const list = (title, items, tab) => items.length ? `<section>${heading(title)}${items.slice(0,5).map(item=>fileButton(item,index)).join("")}
    ${items.length > 5 ? action("category","chevron","全部",tab) : ""}</section>` : "";
  return `${truncated ? deskNote("仅显示已索引的资料。") : ""}
    ${list("最近更新",index.rows.filter(item => !index.pins.has(item.id)),"all")}
    ${list("收藏",pinned,"pins")}
    ${!index.rows.length && !pinned.length ? deskNote("还没有项目资料。") : ""}
    ${choices ? `<div class="desk-kinds">${choices}</div>` : ""}`;
}

function batchButton(item) {
  const {label, timed} = batchStatus(item);
  return `<button type="button" class="desk-batch" data-desk="${item.report_id || item.progress_id ? "batch" : "watch"}"
      data-id="${esc(item.id)}"><strong data-no-i18n>${esc(item.title || t("整批汇报"))}</strong>
    <small>${text(item.host)} · ${t("已结束")} ${esc(item.done)} / ${esc(item.total)} · ${esc(label)}</small>
    <progress max="${esc(item.total)}" value="${esc(item.done)}" aria-label="${t("已结束作业")}"></progress>
    ${timed ? `<small>${t("最早汇报时间")} ${timeText(item.report_after)}</small>` : ""}
  </button>`;
}

export function projectWatches(snapshot, id, stale = false) {
  if (!snapshot) return stale ? action("watch","refresh","查看监控状态") : deskNote("正在读取接续状态…");
  const project = snapshot.projects.find(item => item.id === id);
  if (!project) return action("watch","refresh","查看监控状态");
  const rows = projectRows(snapshot, id);
  const hosts = snapshot.assistant.hosts.map(server => server.id).join(" · ");
  const status = stale ? t("当前显示上次成功读取的记录。") :
    [assistantState(snapshot), statusLabel(project.status)].join(" · ");
  const batches = rows.batches.slice(0, 4);
  const counts = [["attention","需处理"],["jobs","已关注"],["batches","汇报批次"],["events","接续记录"]];
  return `<p class="desk-note">${esc(status)}${hosts ? `<br>${text(hosts)}` : ""}</p>
    ${project.reason ? deskNote(project.reason) : ""}
    ${batches.length ? heading("整批汇报") + batches.map(batchButton).join("") : ""}
    <section class="desk-counts">${counts.map(([category, label]) =>
      `<button class="desk-row" type="button" data-desk="watches" data-id="${category}">
        <span class="desk-info">${t(label)}</span><span>${rows[category].length}</span>${icon("chevron")}</button>`).join("")}
    </section>${action("watch","settings","管理接续规则")}`;
}
