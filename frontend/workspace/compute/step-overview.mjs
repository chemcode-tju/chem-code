import { escapeHtml as esc } from '../../components/core.mjs';
import { t } from '../../components/i18n.mjs';
import { scientificFacts } from '../research-data.mjs';

const plain = (v, limit) => typeof v === 'string' && v.trim() && v.length <= limit ? v.trim() : '';
const object = v => v && typeof v === 'object' && !Array.isArray(v);
const numeric = v => Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v));
const publicKey = key => plain(key, 80) && !/^_|^(constructor|prototype|presentation)$|password|secret|token|api[_-]?key/i.test(key);

// Descriptors contain references, never executable templates or free-form metric values.
export function resultPresentation(result) {
  const metrics = [];
  if (!object(result)) return {summary:'', metrics};
  const spec = result.presentation?.version === 1 ? result.presentation : null;
  const summary = plain(spec?.summary, 400);
  const seen = new Set();
  for (const metric of Array.isArray(spec?.metrics) ? spec.metrics.slice(0, 6) : []) {
    const label = plain(metric?.label, 48), path = metric?.path;
    if (!label || !Array.isArray(path) || !path.length || path.length > 5 || !path.every(publicKey)) continue;
    const key = JSON.stringify(path);
    if (seen.has(key)) continue;
    const value = path.reduce((item, field) =>
      object(item) && Object.hasOwn(item, field) ? item[field] : undefined, result);
    if (!numeric(value) && !plain(value, 80) && typeof value !== 'boolean') continue;
    const unit = plain(metric.unit, 24);
    if (metric.unit && !unit) continue;
    metrics.push({label, value:String(value), unit, path});
    seen.add(key);
  }
  if (!metrics.length && !summary) {
    for (const field of Object.keys(result)) {
      if (!publicKey(field) || !numeric(result[field]) || /(^|_)id$/i.test(field)) continue;
      metrics.push({label:field, value:String(result[field]), unit:'', path:[field]});
      if (metrics.length === 4) break;
    }
  }
  return {summary, metrics};
}

function factsTable(rows) {
  if (!rows.length) return '';
  return `<dl class="step-facts">${rows.map(({label,value,unit,path}) => `<div>
    <dt${path ? ` title="${esc(JSON.stringify(path))}"` : ''}>${esc(label)}</dt>
    <dd>${esc(value)}${unit ? ` <small>${esc(unit)}</small>` : ''}</dd></div>`).join('')}</dl>`;
}

function nebSummary(evidence) {
  const {neb_force:force, neb_target:target, neb_status:status, neb_step:step} = evidence;
  if (force == null && target == null && !status && step == null) return '';
  const verdict = status === 'passed' ? '通过' : status === 'unconverged' ? '未收敛' : '待核对';
  const rows = [
    {label:t('最大投影力'), value:force, unit:'eV/Å'},
    {label:t('验收阈值'), value:target, unit:'eV/Å'},
  ].filter(row => numeric(row.value)).map(row => ({...row,value:String(row.value)}));
  // Both marks use the same zero-based linear scale. Only the recorded verdict sets the colour.
  const scale = Math.max(force, target);
  const meter = rows.length === 2 && force >= 0 && target > 0
    ? `<div class="step-scale" aria-hidden="true"><span style="width:${force / scale * 94}%"></span><i style="left:${target / scale * 94}%"></i></div>` : '';
  return `<section class="step-neb" data-verdict="${esc(String(status || ''))}">
    <h3>${t('NEB 验收')} <strong>${t(verdict)}</strong>${numeric(step) ? `<small>${t('优化步')} ${step}</small>` : ''}</h3>
    ${factsTable(rows)}${meter}</section>`;
}

export function overviewContent(runtime, selected) {
  const report = runtime.reports?.at(-1);
  if (selected && !report?.accepted_jobs?.includes(selected)) return {};
  return {result: report?.result ?? runtime.outputs?.result, report};
}

export function stepOverview(observation, result, showSource = true, report = null) {
  const {host, scheduler_id:id, scheduler, evidence = {}} = observation || {};
  const source = [host, id && '#' + id, scheduler && 'Slurm · ' + scheduler].filter(Boolean);
  const facts = scientificFacts({evidence: {...evidence, neb_force:null, neb_target:null, neb_status:null}})
    .filter(([,value]) => value !== '').map(([label,value,unit]) => ({label:t(label),value,unit}));
  const {summary, metrics} = resultPresentation(result);
  const reason = typeof report?.reason === 'string' ? report.reason.trim() : '';
  const text = summary || (reason.length > 320 ? reason.slice(0, 319) + '…' : reason);
  const heading = report ? 'Agent 解读' : summary ? '步骤解读' : '输出指标';
  return [
    nebSummary(evidence),
    facts.length && `<section><h3>${t('计算结果')}</h3>${factsTable(facts)}</section>`,
    showSource && source.length && `<p class="step-source">${source.map(s=>`<span>${esc(String(s))}</span>`).join('')}</p>`,
    (text || metrics.length) && `<section class="step-interpretation">
      <h3>${t(heading)}</h3>${text ? `<p>${esc(text)}</p>` : ''}
      ${factsTable(metrics)}</section>`,
  ].filter(Boolean).join('');
}

export function setupStepTabs(screen) {
  const tabs = [...screen.querySelectorAll('.step-tabs button')];
  const panel = tab => document.getElementById(tab.getAttribute('aria-controls'));
  function select(name, focus = false) {
    for (const tab of tabs) {
      const active = tab.id === 'step-tab-' + name;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      panel(tab).hidden = !active;
      if (active && focus) tab.focus();
    }
  }
  for (const tab of tabs) {
    tab.onclick = () => select(tab.id.slice(9));
    tab.onkeydown = event => {
      if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
      event.preventDefault();
      const visible = tabs.filter(item => !item.hidden);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? visible.length-1
        : (visible.indexOf(tab) + (event.key === 'ArrowRight' ? 1 : -1) + visible.length) % visible.length;
      select(visible[next].id.slice(9), true);
    };
  }
  const records = tabs.find(tab => tab.id === 'step-tab-records');
  const sections = [...panel(records).children];
  const update = () => {
    records.hidden = sections.every(section => section.hidden);
    if (records.hidden && !panel(records).hidden) select('overview');
  };
  const watcher = new MutationObserver(update);
  for (const section of sections) watcher.observe(section, {attributes:true, attributeFilter:['hidden']});
  update();
  return select;
}
