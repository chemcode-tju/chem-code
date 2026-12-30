import {escapeHtml} from '../components/core.mjs';
import {fileIcon} from './files/file-actions.mjs';
import {getLanguage} from '../components/i18n.mjs';

export const kinds = {plan:'计算方案', calculation:'计算记录', lesson:'故障经验', document:'补充文档'};
export const levels = {unverified:'未核验', observed:'已记录', converged:'收敛检查通过'};
const esc = value => escapeHtml(String(value ?? ''));
const valueText = value => value === undefined ? '未记录' : typeof value === 'string' ? value : JSON.stringify(value);
export const dateText = value => new Date(value).toLocaleString(getLanguage(), {hour12:false});
function displayTitle(title, source) {
  const prefix = source && source + ' / ';
  return prefix && title?.startsWith(prefix) && title.slice(prefix.length).trim()
    ? title.slice(prefix.length) : title;
}

export function memoryScope(scope, session = '', project = '') {
  const selected = ['personal','project','session'].includes(scope) ? scope : 'personal';
  return {scope:selected, session:selected === 'session' ? session : '', project_id:selected === 'project' ? project : ''};
}

export function resultCard(item) {
  const name = displayTitle(item.title, item.session_title);
  const source = item.title === item.session_title ? '' :
    `<span class="card-source"${item.session_title ? ' data-no-i18n' : ''}>${esc(item.session_title || '研究平台')}</span>`;
  return `<span class="card-meta"><span>${esc(kinds[item.kind] || item.kind)}</span><span>v${esc(item.version)}</span><span class="evidence-tag ${item.evidence?.level === 'converged' ? 'converged' : ''}">${esc(levels[item.evidence?.level] || '未核验')}</span></span>
    <span class="card-title" data-no-i18n>${esc(name)}</span>${source}`;
}

function section(title, html) {
  return `<section class="document-section"><h3>${esc(title)}</h3>${html}</section>`;
}

function table(headers, rows, preserve = () => false) {
  return `<div class="table-scroll"><table><thead><tr>${headers.map(h=>`<th scope="col">${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((row,rowIndex)=>`<tr>${row.map((value,column)=>`<td${preserve(rowIndex,column) ? ' data-no-i18n' : ''}>${esc(valueText(value))}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

function lessonBody(item) {
  try {
    const record = JSON.parse(item.content);
    if (!record || typeof record !== 'object' || !('original_error' in record)) return null;
    const changes = Array.isArray(record.parameter_changes) ? record.parameter_changes.filter(row=>row && typeof row === 'object') : [];
    return section('原始报错', `<p class="error-message"${record.original_error !== undefined ? ' data-no-i18n' : ''}>${esc(valueText(record.original_error))}</p>`)
      + section('当时的修复说明', `<p${record.proposed_reason !== undefined ? ' data-no-i18n' : ''}>${esc(valueText(record.proposed_reason))}</p>`)
      + (changes.length ? section('参数变化 · 修复前 → 修复后', table(['参数','修复前','修复后'], changes.map(row=>[
          row.parameter, row.reference_present === false ? '未显式记录' : row.reference,
          row.current_present === false ? '未显式记录' : row.current,
        ]), (row,column)=>column===0 || (column===1 ? changes[row].reference_present!==false : changes[row].current_present!==false)) + '<p class="document-notice">参数变化不等于已证实的报错根因。</p>') : '')
      + section('后续结果', `<p>${esc(({completed:'后续执行完成', failed:'后续执行仍失败', running:'后续执行中'})[record.retry_outcome] || record.retry_outcome || '尚无后续结果')}</p>`);
  } catch { return null; }
}

function calculationRecord(content) {
  // Keep generated records separate from user-authored Markdown. Only promote
  // recorded facts, without inferring convergence from a process status.
  try {
    const record = JSON.parse(content);
    if (!record || Array.isArray(record) || typeof record !== 'object') return null;
    if (!['status','finished_ok','outputs','results','run_status','exit_message'].some(key => Object.hasOwn(record,key))) return null;
    const rows = [];
    for (const [key,title] of [['status','步骤状态'],['finished_ok','进程正常结束'],['error_code','错误代码'],['error','错误信息'],['exit_message','退出信息']]) {
      const value = record[key];
      if (typeof value === 'number' || typeof value === 'boolean' || (typeof value === 'string' && value.trim())) rows.push([title,value]);
    }
    for (const group of ['outputs','results']) {
      const values = record[group];
      if (values && !Array.isArray(values) && typeof values === 'object') {
        for (const [name,value] of Object.entries(values)) {
          if (typeof value === 'number' || typeof value === 'boolean' || (typeof value === 'string' && value && value.length < 120)) rows.push([name,value]);
          if (rows.length >= 12) break;
        }
      }
    }
    return rows;
  } catch { return null; }
}

function planSummary(content,evidence,markdown) {
  const match = content.match(/\n\n```json\n([\s\S]+)\n```\s*$/);
  if (!match) return null;
  try {
    const plan = JSON.parse(match[1]);
    if (!Array.isArray(plan?.nodes) || typeof plan.goal !== 'string') return null;
    const intro = content.slice(0,match.index);
    if (intro !== plan.goal + '\n\n状态：' + evidence.status + '。方案及执行节点：') return null;
    return `<div class="markdown">${markdown.render(plan.goal)}</div>`
      + section('计算方案',table(['检查项','记录'],[['方案状态',evidence.status],['步骤数',plan.nodes.length]],(_,column)=>column===1));
  } catch { return null; }
}

function evidenceDetail(item, rows) {
  const evidence = item.evidence || {};
  const hasChecks = ['electronic_converged', 'ionic_converged', 'scientifically_validated',
    'process_state', 'scheduler_job_id', 'exit_status'].some(key => Object.hasOwn(evidence, key));
  // A manually filed note is not a calculation. Never turn missing fields into a failed check.
  if (!hasChecks && !['calculation', 'lesson'].includes(item.kind)) return '';
  const check = value => value === true ? '通过' : value === false ? '未通过' : '未记录';
  const evidenceRows = [
    ['电子收敛', check(evidence.electronic_converged)],
    ['离子收敛', check(evidence.ionic_converged)],
    ['科学精度', evidence.scientifically_validated === true ? '有审核记录' : '未验证'],
  ];
  if (rows) evidenceRows.push(...rows);
  if (evidence.process_state) evidenceRows.push(['进程状态',evidence.process_state]);
  if (evidence.scheduler_job_id) evidenceRows.push(['调度作业', evidence.scheduler_job_id]);
  if (evidence.exit_status != null) evidenceRows.push(['退出码', evidence.exit_status]);
  return section('证据与适用性', table(['检查项','记录'], evidenceRows,(row,column)=>row>=3&&column===1));
}

export function documentBody(item, sourceTitle, markdown) {
  const evidence = item.evidence || {};
  const rows = item.kind === 'calculation' ? calculationRecord(item.content) : null;
  const summary = rows ? '' : item.kind === 'lesson' ? lessonBody(item) :
    item.kind === 'plan' ? planSummary(item.content,evidence,markdown) : null;
  const detail = evidenceDetail(item, rows);
  const tags = [...(item.systems || []), ...(item.tasks || [])];
  const raw = JSON.stringify({parameters:item.parameters, applicability:item.applicability, evidence, source_key:item.source_key}, null, 2);
  return `<header class="document-header">
    <div class="document-bar">
      <div class="card-meta"><span>${esc(kinds[item.kind] || item.kind)}</span><span>v${esc(item.version)}</span><span class="evidence-tag ${evidence.level === 'converged' ? 'converged' : ''}">${esc(levels[evidence.level] || '未核验')}</span></div>
      <div class="actions">
        ${item.session_id ? `<a data-memory-source href="/?session=${encodeURIComponent(item.session_id)}" aria-label="来源对话" title="来源对话">${fileIcon('chat')}</a>` : ''}
        <a data-download aria-label="下载 Markdown" title="下载 Markdown">${fileIcon('download')}</a>
        <button type="button" data-versions aria-haspopup="dialog" aria-label="版本记录" title="版本记录">${fileIcon('clock')}</button>
        <button class="forget" type="button" data-forget aria-label="移出检索" title="移出检索">${fileIcon('eye-off')}</button>
      </div>
    </div>
    <h2 data-no-i18n title="${esc(item.title)}">${esc(displayTitle(item.title, sourceTitle))}</h2>
    <p class="document-meta"><span${sourceTitle ? ' data-no-i18n' : ''}>${esc(sourceTitle || '研究平台')}</span> · <time data-no-i18n datetime="${esc(item.updated_at)}">${esc(dateText(item.updated_at))}</time></p>
    </header>
    ${tags.length ? `<p class="document-meta" data-no-i18n>${tags.map(esc).join(' · ')}</p>` : ''}
    ${summary ?? `<div class="markdown">${markdown.render(item.content)}</div>`}
    ${detail}
    ${item.applicability ? `<p class="document-notice" data-no-i18n>${esc(item.applicability)}</p>` : ''}
    ${summary !== null ? `<details class="raw-record"><summary>完整原始记录与代码</summary><pre data-no-i18n>${esc(item.content)}</pre></details>` : ''}
    <details class="raw-record"><summary>${item.kind === 'document' ? '来源信息' : '计算参数与来源标识'}</summary><pre data-no-i18n>${esc(raw)}</pre></details>`;
}
