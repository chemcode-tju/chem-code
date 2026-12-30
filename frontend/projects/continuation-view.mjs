import {escapeHtml as esc} from '../components/core.mjs';
import {fileIcon as icon} from '../workspace/files/file-actions.mjs';
import {getLanguage, t} from '../components/i18n.mjs';
import {clockTime, duration} from '../workspace/compute/monitor-preferences.mjs';

const labels = new Map(Object.entries({
  off:'已关闭', paused:'已暂停', idle:'待命', waiting:'等待作业', working:'正在接续',
  approval:'待审批', attention:'需处理', watching:'监控中', unavailable:'等待数据',
  checking:'核对中', blocked:'受阻', observed:'收到终态', queued:'唤醒已排队',
  running:'对话处理中', delivered:'接续完成', failed:'接续失败', skipped:'已跳过',
}));
const scheduler = new Map(Object.entries({
  RUNNING:'运行中', PENDING:'排队中', CONFIGURING:'配置中', COMPLETING:'收尾中',
  COMPLETED:'调度完成', FAILED:'失败', CANCELLED:'已取消', TIMEOUT:'超时',
  OUT_OF_MEMORY:'内存不足', NODE_FAIL:'节点故障', SUSPENDED:'已挂起', PREEMPTED:'已抢占',
}));
const collectionLabels = new Map(Object.entries({
  queued:'等待整理', fetching:'取回文件中', analyzing:'分析中', retry:'等待重试',
  ready:'整理完成', partial:'已取回，解读失败', failed:'整理失败',
}));
const batchLabels = new Map(Object.entries({
  watching:'等待整批结束', collecting:'汇总结果中', queued:'唤醒已排队', running:'主对话汇报中',
  delivered:'已汇报', failed:'汇报失败', cancelled:'已停止等候',
}));
export const batchLabel = status => t(batchLabels.get(status) || '状态未知');
const collectionLabel = result => result ? t(collectionLabels.get(result.status) || '整理状态未知') : '';
const collectionProblem = result => ['partial','failed'].includes(result.status);
const errors = new Set(['failed', 'blocked', 'attention', 'approval', 'unavailable']);
const active = new Set(['working', 'watching', 'checking', 'running', 'queued']);
const data = text => `<span data-no-i18n>${esc(text || '—')}</span>`;
const count = value => Number.isInteger(value) && value >= 0 ? value.toLocaleString(getLanguage()) : '—';
const isProblem = item => errors.has(item.status);
const key = row => [row.host, row.job_id && '#' + row.job_id].filter(Boolean).join(' · ');
const hostName = row => `<span class="continuation-id" data-no-i18n>${esc(key(row) || '—')}</span>`;
const source = row => t(row.source === 'follow' ? '手动关注' : '方案作业');
const translated = value => esc(t(value || ''));
export const statusLabel = value => t(labels.get(value) || '状态未知');

export function timeText(epoch) {
  if (!Number.isFinite(epoch) || epoch <= 0) return '—';
  const date = new Date(epoch * 1000);
  if (!Number.isFinite(+date)) return '—';
  return `<time datetime="${date.toISOString()}" title="${esc(date.toLocaleString(getLanguage()))}">${esc(clockTime(epoch,true))}</time>`;
}

export function statusMark(value) {
  const state = errors.has(value) ? 'blocked' : active.has(value) ? 'running' :
    value === 'delivered' ? 'completed' : '';
  return `<span class="workflow-state" data-state="${state}">${esc(statusLabel(value))}</span>`;
}

export function assistantState({desktop, assistant:a}) {
  if (!desktop) return t('仅在平台运行时接续');
  if (!a.installed) return t('未安装助手');
  if (!a.running) return t('助手离线');
  if (a.paused) return t('采样已暂停');
  if (!a.wake_enabled) return t('仅在平台运行时接续');
  if (!a.hosts.length) return t('未选择监控服务器');
  return t('助手在线');
}

const hostFields = [['running','运行中'],['pending','排队中'],['other','其他'],['unconfirmed','待确认']];
function hostState(host) {
  if (host.error) return t(host.error);
  if (!host.checked) return t('等待采样');
  if (host.stale) return t('上次快照');
  return host.accounting === false ? t('记账不可用') : '';
}

/** Account totals stay separate from jobs registered to the selected project. */
export function assistantView(snapshot) {
  const {desktop, assistant:a} = snapshot;
  const extra = !desktop ? t('平台关闭后暂停检查。') :
    !a.installed || !a.running ? t('从 Chem Code 菜单打开监控助手，退出后仍可监控。') :
    a.paused || !a.wake_enabled || !a.hosts.length ? t('请检查监控助手的服务器和唤醒设置。') : '';
  const live=desktop && a.installed && a.running && !a.paused && a.wake_enabled && a.hosts.length;
  const parts = [`<span class="workflow-state" data-state="${live?'completed':''}">${esc(assistantState(snapshot))}</span>`];
  if (a.running && !a.paused && a.interval > 0) parts.push(esc(t('采样间隔')) + ' ' + esc(duration(a.interval)));
  if (a.last_wake) parts.push(esc(t('最近后台启动')) + ' ' + timeText(a.last_wake));
  const table = !a.hosts.length ? '' : `<div class="continuation-servers">
    <div class="continuation-server continuation-labels" aria-hidden="true">
      <span>${t('服务器')}</span>${hostFields.map(([,title])=>`<span>${t(title)}</span>`).join('')}
      <span>${t('上次采样')}</span>
    </div>${a.hosts.map(host=>{
      const issue = hostState(host);
      return `<div class="continuation-server"${host.stale?' data-stale':''}>
        <span>${icon('servers')}${data(host.id)}${issue ? `<small>${esc(issue)}</small>` : ''}</span>
        ${hostFields.map(([field,title]) => `<span data-metric="${field}"${host[field]>0?' data-nonempty':''}><span class="continuation-metric">${t(title)}</span> ${count(host[field])}</span>`).join('')}
        <span><span class="sr-only">${t('上次采样')}</span>${timeText(host.checked)}</span>
      </div>`;
    }).join('')}
  </div>`;
  return `<div class="continuation-note">${parts.join(' · ')}${extra ? ' · ' + esc(extra) : ''}</div>
    ${a.wake_error ? `<p class="continuation-warning">${translated(a.wake_error)}</p>` : ''}${table}`;
}

export function projectRows(snapshot, projectId, host = '', query = '') {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const matches = item => {
    if (host && item.host !== host) return false;
    if (!terms.length) return true;
    const content = [item.title, item.host, item.job_id && '#' + item.job_id, item.session_title, item.state,
      item.status, item.detail, item.reason, item.submitted, item.source && source(item),
      item.status && statusLabel(item.status), t(scheduler.get(item.state)), item.collection?.model,
      item.collection?.detail, item.collection?.status, collectionLabel(item.collection),
      item.job_ids && batchLabel(item.status), item.job_ids?.map(id=>'#'+id).join(' '),
      item.members?.map(member=>member.state).join(' ')].filter(Boolean).join(' ').toLocaleLowerCase();
    return terms.every(term=>content.includes(term));
  };
  const selected = item => item.project_id === projectId && matches(item);
  const jobs = snapshot.jobs.filter(selected);
  const attention = jobs.filter(isProblem);
  const history = snapshot.events.filter(row=>row.project_id===projectId).sort((a,b)=>b.at-a.at);
  const events = history.filter(matches);
  if (history[0]?.status==='failed' && events.includes(history[0]) &&
      snapshot.projects?.find(row=>row.id===projectId)?.status==='attention') attention.unshift(history[0]);
  // The same terminal job can still appear in the watch list during handoff.
  const seen = new Map();
  for (const row of [...events,...jobs]) {
    if (!row.collection) continue;
    const key = row.id || row.key;
    if (!seen.has(key) || row.collection.updated > seen.get(key).collection.updated) seen.set(key,row);
  }
  const collections = [...seen.values()].sort((a,b)=>b.collection.updated-a.collection.updated);
  const flagged = new Set(attention.map(row=>row.id || row.key));
  for (const row of collections) {
    if (collectionProblem(row.collection) && !flagged.has(row.id || row.key)) attention.push(row);
  }
  const available = snapshot.available.filter(matches);
  const batches = (snapshot.batches || []).filter(selected);
  return {jobs, attention, events, collections, available, batches};
}

const toolIcons={chat:'chat',step:'list-tree',unfollow:'minus',results:'folder-open','retry-results':'refresh'};
const action = (name, label) => `<button type="button" class="quiet-button" data-cont-action="${name}">${icon(toolIcons[name])}${t(label)}</button>`;

export function rowKey(row, view) {
  if (view === 'available') return JSON.stringify([row.host,row.job_id,row.submitted]);
  return row.id || row.key;
}

/** Empty job results should point at the next useful step for this project. */
export function collectionGuide(project, rows, jobKey='') {
  if (rows.batches?.some(batch=>jobKey ? batch.id===jobKey : !['cancelled','delivered'].includes(batch.status)))
    return {hint:'整批作业的进度和汇报见「整批汇报」。',view:'batches',label:'查看批次'};
  if (jobKey) return {hint:'请稍后刷新，或查看监控任务中的整理状态。',view:'collections',label:'查看整理状态'};
  if (!project?.collection?.enabled) return {hint:'在「监控任务」的主对话接续中开启自动整理。'};
  if (!project.enabled || project.status==='paused') return {hint:'已设置自动整理，恢复主对话接续后生效。'};
  if (rows.collections.length) return {hint:'自动整理已开启，可查看取回和解读进度。',view:'collections',label:'查看整理状态'};
  if (rows.jobs.length) return {hint:'自动整理已开启，等待已登记作业结束。',view:'jobs',label:'查看已登记作业'};
  return {hint:'自动整理已开启。项目方案会自动登记，也可以关注外部作业。',view:'available',label:'选择队列作业'};
}

export function collectionRetryIssue(row,project) {
  if (!project) return '';
  if (!project.enabled || project.status==='paused' || !project.collection?.enabled) return '请先恢复主对话接续并开启自动整理。';
  if (row.success===false && !project.on_failure) return '已关闭失败作业的接续，请先核对接续规则。';
  if (['watching','skipped'].includes(row.status)) return '此作业当前不能重试整理。';
  return '';
}

function collectionResult(row,project) {
  const result = row.collection;
  const problem = collectionProblem(result);
  const label = esc(collectionLabel(result));
  const counts = [t('取回文件')+' '+count(result.files),t('生成资料')+' '+count(result.derived)];
  const tools = [];
  const issue = problem && result.can_retry && collectionRetryIssue(row,project);
  if (result.report_id || result.files || result.derived || ['ready','partial'].includes(result.status)) {
    tools.push(action('results','查看成果'));
  } else if (result.status==='failed' && result.has_materials!==false) tools.push(action('results','查看进展'));
  if (problem && result.can_retry && !issue) tools.push(action('retry-results',result.status==='partial'?'重试解读':'重试整理'));
  const detail = [result.model && data(result.model), result.updated && timeText(result.updated),
    result.next_retry && (t('下次重试')+' '+timeText(result.next_retry))].filter(Boolean).join(' · ');
  const state = problem ? 'blocked' : result.status==='ready' ? 'completed' : 'running';
  return `<div class="collection-result">
    <div>
      <div class="continuation-title"><span class="workflow-state" data-state="${state}">${label}</span>
        <span class="continuation-note">${counts.join(' · ')}</span></div>
      ${detail ? `<div class="continuation-note">${detail}</div>` : ''}
      ${result.detail ? `<p class="${problem?'continuation-warning':'continuation-note'}">${translated(result.detail)}</p>` : ''}
      ${issue ? `<p class="continuation-note">${translated(issue)}</p>` : ''}
    </div>
    ${tools.length ? `<div class="continuation-tools">${tools.join('')}</div>` : ''}
  </div>`;
}

export function renderItem(row, view, canFollow, selectable = false, project = null) {
  const event = view === 'events' || Boolean(row.id), available = view === 'available';
  const title = `<strong data-no-i18n>${esc(row.title || key(row) || '—')}</strong>`;
  const meta = [hostName(row)];
  if (row.state) {
    const label = scheduler.has(row.state) ? t(scheduler.get(row.state)) : row.state;
    meta.push(data(row.collection ? 'Slurm '+label : label));
  }
  if (available && row.submitted) meta.push(data(row.submitted.replace('T', ' ')));
  if (!event && !available) {
    meta.push(esc(source(row)));
    if (row.session_title) meta.push(data(row.session_title));
    if (row.updated) meta.push(timeText(row.updated));
  }
  const controls = [];
  if (available) {
    controls.push(`<button type="button" class="secondary" data-cont-action="follow"${canFollow ? '' : ' disabled'}>${icon('plus')}${t('关注作业')}</button>`);
  } else {
    if (row.session_id) controls.push(action('chat','打开对话'));
    if (row.session_id && row.plan_id && row.node_id) controls.push(action('step','查看步骤'));
    if (!event && view!=='collections' && row.source === 'follow') controls.push(action('unfollow','取消关注'));
  }
  const identity = rowKey(row,view);
  const checkbox = selectable ? `<label class="continuation-flag"><input type="checkbox" data-cont-action="pick"
    aria-label="${esc(t('选择作业'))} ${esc(key(row))}"></label>` : '';
  const note = event ? row.detail : row.reason;
  return `<article class="continuation-row" data-cont-key="${esc(identity)}">
    ${checkbox}
    <div class="continuation-facts">
      <div class="continuation-title">${title}${available ? '' : statusMark(row.status)}</div>
      <div class="continuation-note">${meta.join(' · ')}</div>
      ${note ? `<p class="continuation-detail">${translated(note)}</p>` : ''}
    </div>
    <div class="continuation-tools">${event ? timeText(row.at) : ''}${controls.join('')}</div>
    ${row.collection && !available ? collectionResult(row,project) : ''}
  </article>`;
}

/** Explicit copy only. Avoid sharing prompts, other projects or unrelated queue contents. */
export function projectSummary(snapshot, project) {
  const {jobs, events, collections, batches} = projectRows(snapshot, project.id);
  const lines = [
    [project.name, statusLabel(project.status), clockTime(snapshot.updated, true)].join(' · '),
    assistantState(snapshot),
  ];
  if (project.reason) lines.push(t(project.reason));
  for (const job of jobs) {
    lines.push([key(job),job.title,job.state,statusLabel(job.status),t(job.reason)].filter(Boolean).join(' · '));
  }
  if (batches.length) lines.push(t('整批汇报'));
  for (const batch of batches.slice(0,5)) {
    lines.push([batch.host,batch.title,batchLabel(batch.status),t('已结束')+' '+count(batch.done)+'/'+count(batch.total)].join(' · '));
  }
  if (collections.length) lines.push(t('结果整理'));
  for (const row of collections.slice(0,5)) {
    lines.push([key(row),collectionLabel(row.collection),t('取回文件')+' '+count(row.collection.files),
      t('生成资料')+' '+count(row.collection.derived)].join(' · '));
  }
  if (events.length) lines.push(t('接续记录'));
  for (const item of events.slice(0,5)) {
    lines.push([clockTime(item.at,true),key(item),item.title,statusLabel(item.status)].filter(Boolean).join(' · '));
  }
  return lines.join('\n');
}
