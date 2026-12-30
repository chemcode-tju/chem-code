import {t} from '../components/i18n.mjs';
import {progressStatus} from './compute/progress-feed.mjs';

const number = value => Number.isFinite(value) ? String(value) : '';
const convergence = value => typeof value === 'boolean' ? t(value ? '收敛' : '未收敛') : '';
const acceptance = value => t(({passed:'通过', unconverged:'未收敛', needs_review:'待核对'})[value] || value || '');

// Use the same measurement definitions in the list, comparison and export.
// Never combine forces on free atoms, all atoms and NEB projections.
const measures = [
  ['ionic_step', '离子步', '', 'ionic step'],
  ['energy_ev', 'E₀', 'eV', 'E0'],
  ['free_force', '自由原子最大力', 'eV/Å', 'max free force'],
  ['all_force', '全原子最大力', 'eV/Å', 'max all atom force'],
  ['electronic', '电子', '', 'electronic convergence', convergence],
  ['ionic', '离子', '', 'ionic convergence', convergence],
  ['neb_force', 'NEB Fmax', 'eV/Å', 'NEB Fmax'],
  ['neb_target', 'NEB 阈值', 'eV/Å', 'NEB target'],
  ['neb_status', 'NEB 验收', '', 'NEB acceptance', acceptance],
  ['md_step', 'MD 步', '', 'MD step'],
  ['time_ps', '模拟时间', 'ps', 'simulation time'],
  ['temperature_k', '瞬时温度', 'K', 'instantaneous temperature'],
];

export function stepLabel(row) {
  if (row.plan_status === 'draft') return t('待确认');
  if (row.paused) return t('已暂停');
  if (row.status === 'running' && /^(queued|pending|waiting)$/i.test(row.scheduler)) return t('排队中');
  return row.status ? t(progressStatus(row.status).label) : '—';
}

export function recordKey(row) {
  return JSON.stringify([row.session, row.plan, row.node, row.job_id, row.revision]);
}

export function scientificFacts(row) {
  return measures.map(([key, label, unit, , format = number]) => [label, format(row.evidence[key]), unit]);
}

export function comparisonRows(items) {
  const fields = [
    ['项目', item => item.project], ['对话', item => item.session_title],
    ['计算方案', item => item.plan_title], ['方案版本', item => item.revision],
    ['方案状态', item => item.plan_status ? t(progressStatus(item.plan_status).label) : ''],
    ['步骤 ID', item => item.node], ['步骤状态', stepLabel],
    ['主机', item => item.host], ['作业号', item => item.scheduler_id],
    ['调度状态', item => item.scheduler],
    ['任务采纳', item => item.accepted ? t('已采用') : item.historical ? t('历史尝试') : ''],
    ['本地输出', item => t(({retrieved:'已取回', missing:'无可用记录', error:'读取失败'})[item.local_source] || '')],
  ];
  const rows = [];
  const facts = items.map(scientificFacts);
  for (const [index, [, name, unit]] of measures.entries()) {
    rows.push([t(name) + (unit ? ' (' + unit + ')' : ''), ...facts.map(list => list[index][1])]);
  }
  for (const [name, get] of fields) rows.push([t(name), ...items.map(get)]);
  return rows.filter(([, ...values]) => values.some(value => value != null && value !== ''));
}

function csvCell(value) {
  let text = String(value ?? '');
  if (typeof value === 'string' && /^\s*[=+@-]/.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

export function researchCSV(items) {
  const headers = ['project','session','session_title','plan','plan_title','revision','plan_status','node',
    'title','kind','parent','status','host','job_id','scheduler_id','scheduler','paused','accepted','historical',
    'updated_at','local_source'];
  const labels = measures.map(([, , unit, label]) => label + (unit ? ' (' + unit + ')' : ''));
  const rows = items.map(item => [...headers.map(key => item[key]), ...measures.map(([key]) => item.evidence[key])]);
  return '\uFEFF' + [[...headers, ...labels], ...rows].map(row => row.map(csvCell).join(',')).join('\r\n');
}
