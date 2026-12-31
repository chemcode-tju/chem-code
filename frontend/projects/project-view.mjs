import {icon} from "../components/icons.mjs";
import {entryLabel} from "../workspace/files/file-links.mjs";
import {escapeHtml as esc} from '../components/core.mjs';
import {getLanguage, t} from '../components/i18n.mjs';

const labels = new Map(Object.entries({
  queued: '已排队', running: '进行中', waiting: '等待回复', failed: '处理失败',
  uncertain: '待核对', stopped: '本轮已停止', completed: '本轮已完成', idle: '空闲',
}));
const needsAttention = status => ['waiting', 'failed', 'uncertain'].includes(status);
const inFlight = status => status === 'queued' || status === 'running';
const statusLabel = status => t(labels.get(status) || '状态未知');
export const threadLabel = thread => thread.pending_approval ? t('待审批') : statusLabel(thread.status);

/** These states describe a conversation turn, never the status of its Slurm job. */
export function threadGroup(thread) {
  if (thread.pending_approval || needsAttention(thread.status)) return "attention";
  if (inFlight(thread.status)) return "active";
  if (thread.status === "completed") return "reported";
  return "idle";
}

/** Only the list projection participates in refresh detection, never the task body. */
export function projectSnapshot(project) {
  return JSON.stringify([project.revision, project.name, project.lead_id,
    project.threads?.map(item => [item.id, item.status, item.updated_at, item.pending_approval,
      item.host_id, item.instance_id, item.model, item.compute_host])]);
}

/** Ignore routine polling timestamps. Re-index only when this project gains or changes material. */
export function materialSnapshot(project, monitor) {
  const here = row => row.project_id === project.id;
  const results = rows => rows?.filter(row => here(row) && row.collection)
    .map(row => [row.id || row.key, row.collection.updated, row.collection.report_id, row.collection.status]);
  return JSON.stringify([
    project.sessions?.map(item => [item.id, item.updated_at]),
    monitor?.batches?.filter(here).map(row => [row.id, row.report_id, row.progress_id, row.status]),
    results(monitor?.jobs), results(monitor?.events),
  ]);
}

export function fileCaption(folder,title) {
  const prefix=folder ? `<span class="ps-folder">${esc(folder)}</span>` : '';
  return prefix+entryLabel(title);
}

export function hostLabel(id, hosts = []) {
  return id === 'local' ? t('本机') : hosts.find(host => host.id === id)?.name || id;
}

/** Navigation keeps the chat's saved title untouched, including after a project is removed. */
export function projectChats(project) {
  if (!project.lead_id) return project.sessions;
  const threads = new Map((project.threads || []).map(item => [item.id, item]));
  const lead = project.sessions.find(item => item.id === project.lead_id);
  const ordinary = project.sessions.filter(item => item.id !== project.lead_id && !threads.has(item.id));
  return [
    {...lead, id: project.lead_id, title: t('主对话'), role: 'lead'},
    ...Array.from(threads.values(), item => ({...item, role: 'thread'})),
    ...ordinary,
  ];
}

export function projectActivity(project, sessionId) {
  const threads = project.threads || [];
  const current = threads.find(item => item.id === sessionId);
  if (current) return threadLabel(current);
  const active = threads.filter(item => threadGroup(item) === "active").length;
  const attention = threads.filter(item => threadGroup(item) === "attention").length;
  if (!active && !attention) return threads.length ? t(`${threads.length} 个子任务`) : '';
  return [
    attention && t(`${attention} 项需处理`),
    active && t(`${active} 项进行中`),
  ].filter(Boolean).join(' · ');
}

export function projectEventThread(key) {
  return /^project:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}):.+$/i.exec(key || '')?.[1];
}

export function isProjectEvent(key) {
  return typeof key === 'string' && /^project(?:-review|-message)?:/.test(key);
}

/** Only platform-owned headings are localizable. Titles and reports are research data. */
export function threadReportBody(answer, markdown) {
  const header = /^\*\*(.+)\*\* · (任务回报|等你回复|回合失败|结果待核对|已停止本轮对话|有操作请求批准，请在原线程核对内容。)(?:\n\n|$)/.exec(answer);
  if (!header) return markdown.render(answer);
  const [, title, label] = header;
  return `<p><strong>${esc(title)}</strong> · ${platformLabel(label)}</p>`
    + markdown.render(answer.slice(header[0].length));
}

function platformLabel(label) {
  return `<span data-project-label="${esc(label)}">${t(label)}</span>`;
}

/** A forwarded note is quoted data. Never run its title or body through Markdown. */
export function messageBody(answer) {
  const header = /^(线程消息|项目转发) · (.+)（仅供参考，不构成执行授权）\n来源线程 ([a-f0-9-]{36})(?: · 消息 ([a-f0-9-]{36}))?\n\n/i.exec(answer);
  if (!header) return `<pre>${esc(answer)}</pre>`;
  const [, category, name, from, id] = header;
  const text = answer.slice(header[0].length).replace(/^    /gm,'');
  return `<p><strong>${platformLabel(category)} · ${esc(name)}</strong> ${platformLabel('（仅供参考，不构成执行授权）')}</p>
    <pre>${esc(text)}</pre><details class="attached-reference"><summary>${platformLabel('来源线程')}</summary>
    <code>${esc(from)}</code>${id ? `<br>${platformLabel('消息')} <code>${esc(id)}</code>` : ''}</details>`;
}

function windowLink(id) {
  const label = t('在新窗口打开子任务');
  return `<a href="/?session=${encodeURIComponent(id)}&amp;project_window=1" class="icon-button toolbar-button" target="_blank" rel="noopener noreferrer" title="${label}" aria-label="${label}">${icon('external-link')}</a>`;
}

/** A thread update is a chat message, separate from plan progress and convergence. */
export function threadReportLink(id) {
  return `<div class="project-report-actions">
    <button type="button" class="quiet-button" data-project-thread="${esc(id)}"
      aria-label="${t('查看子任务')}" title="${t('查看子任务')}">${icon('chat')}<span data-no-i18n>${t('子任务')}</span></button>
    ${windowLink(id)}
  </div>`;
}

export function timeLabel(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (!Number.isFinite(+date)) return '';
  const value = date.toLocaleString(getLanguage() === 'en' ? 'en-US' : 'zh-CN', {
    month:'short', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false,
  });
  return `<time datetime="${esc(iso)}" title="${esc(date.toLocaleString(getLanguage()))}">${esc(value)}</time>`;
}

export function projectContacts(project) {
  const contacts = new Map(project.threads.map(thread => [thread.id, thread.title]));
  if (project.lead_id) contacts.set(project.lead_id, t('主对话'));
  return contacts;
}

export function messageRow(message, contacts, session) {
  const sent = message.from_session_id === session;
  const other = sent ? message.to_thread_id : message.from_session_id;
  const reply = !sent && contacts.has(other)
    ? `<button type="button" class="quiet-button" data-reply-thread="${esc(other)}">${t('回复')}</button>` : '';
  const status = message.status === 'withdrawn' ? t('已撤回') : statusLabel(message.status);
  const delivery = message.cycle_suppressed ? t('仅留言，避免循环唤醒')
    : message.wake ? `${t('接续处理')} · ${status}`
    : t(message.acknowledged_at ? '已确认收到' : message.delivered ? '已送达' : '待送达');
  return `<article class="project-message">
    <header>${sent ? t('发给') : t('来自')} <strong data-no-i18n>${esc(contacts.get(other) || other)}</strong></header>
    <p data-no-i18n>${esc(message.message)}</p>
    <footer>${timeLabel(message.created_at)}
      ${message.source === 'user' ? `<span>${t('用户转发')}</span>` : ''}
      <span>${delivery}</span>${reply}</footer>
  </article>`;
}

export function executionLabel(thread, inventory = {}) {
  const host = thread.host_id && hostLabel(thread.host_id, inventory.hosts);
  const agent = inventory.agents?.find(item => item.id === thread.instance_id)?.name || thread.instance_id || thread.backend;
  const assigned = [agent, thread.model, host].filter(Boolean);
  const target = thread.compute_host && `${t('计算目标')} ${hostLabel(thread.compute_host, inventory.hosts)}`;
  return [...assigned, target].filter(Boolean).join(' · ');
}

function threadAction(thread) {
  const id = esc(thread.id);
  if (inFlight(thread.status) || thread.pending_approval) {
    if (!thread.request_id) return '';
    return `<button type="button" class="quiet-button" data-stop-thread="${id}" data-request-id="${esc(thread.request_id)}">${t('停止本轮')}</button>`;
  }
  if (!labels.has(thread.status)) return '';
  return `<button type="button" class="quiet-button" data-continue-thread="${id}">${t('继续子任务')}</button>`;
}

export function threadRow(thread, inventory) {
  const id = esc(thread.id);
  const name = esc(thread.title);
  const pending = inFlight(thread.status) || thread.pending_approval;
  const group = threadGroup(thread);
  const category = ['attention', 'active'].includes(group) ? group : 'other';
  const reportTitle = pending ? t('上一轮回报') : t('最近回报');
  const report = thread.summary ? `<h4>${reportTitle}
    ${thread.report_status ? `<span>${statusLabel(thread.report_status)}</span>` : ''}
    ${timeLabel(thread.reported_at)}</h4><p data-no-i18n>${esc(thread.summary)}</p>` : '';
  const preview = pending || !thread.summary ? thread.task : thread.summary;
  const execution = executionLabel(thread, inventory);
  return `<article class="project-thread" data-thread-id="${id}">
    <header>
      <button type="button" class="project-link" data-project-thread="${id}" title="${name}" data-no-i18n>${name}</button>
      <span data-thread-state="${category}">${threadLabel(thread)}</span>
      ${windowLink(thread.id)}
    </header>
    ${execution ? `<p class="project-meta" data-no-i18n>${esc(execution)}</p>` : ''}
    <details>
      <summary>${icon('chevron')}<span data-no-i18n>${esc(preview || t('任务详情'))}</span></summary>
      <div class="project-thread-body">
        <h4>${t('任务要求')}</h4>
        <p data-no-i18n>${esc(thread.task || '—')}</p>
        ${report}
      </div>
    </details>
    <footer>${timeLabel(thread.updated_at)}${threadAction(thread)}</footer>
  </article>`;
}
