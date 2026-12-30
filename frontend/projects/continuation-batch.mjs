import {t} from '../components/i18n.mjs';
import {fileIcon as icon} from '../workspace/files/file-actions.mjs';
import {rowKey} from './continuation-view.mjs';

const limit = 50;
const el = name => document.getElementById('continuation-' + name);
const slot = row => row.host && row.job_id ? row.host + ' #' + row.job_id : row.key;

export function batchRequest(project, view, rows) {
  if (!project || !rows.length || rows.length > limit) return null;
  if (view === 'available') {
    const jobs = rows.map(({host,job_id,submitted})=>({host,job_id,submitted}));
    return {path:'/follows/batch',body:{project_id:project.id,jobs}};
  }
  if (view === 'jobs' && rows.every(row=>row.source==='follow' && row.project_id===project.id && row.key)) {
    return {path:'/follows/remove',body:{project_id:project.id,keys:rows.map(row=>row.key)}};
  }
  return null;
}

export function batchEligible(row,view,canFollow) {
  return view === 'available' ? canFollow : view === 'jobs' && row.source === 'follow' && Boolean(row.key);
}

/** Never add new jobs to a selection on refresh, even if the same Slurm number is reused. */
export function createBatch(send,group) {
  const all = el('all'), apply = el('batch'), report = el('result');
  const together = el('group'), create = el('new-report');
  const picks = new Set();
  let items = new Map(), project, view, result, busy = false, supportsGroups = false;
  const picked = () => [...picks].map(id=>items.get(id)).filter(Boolean);

  function sync() {
    const full = picks.size >= limit;
    const following = view === 'available';
    el('bulk').hidden = !items.size;
    all.checked = Boolean(picks.size) && (picks.size === items.size || full);
    all.indeterminate = picks.size > 0 && !all.checked;
    all.nextElementSibling.textContent = picks.size ? t('清空选择') :
      items.size > limit ? t('选择前 50 项') : t(following ? '选择筛选结果' : '选择手动关注项');
    for (const checkbox of el('rows').querySelectorAll('[data-cont-action="pick"]')) {
      checkbox.checked = picks.has(checkbox.closest('[data-cont-key]').dataset.contKey);
      checkbox.disabled = full && !checkbox.checked;
    }
    apply.hidden = !picks.size;
    const grouping = supportsGroups && following && picks.size >= 2;
    const mixed = grouping && new Set(picked().map(row=>row.host)).size > 1;
    create.hidden = !supportsGroups || grouping || (!following && view!=='batches');
    together.hidden = !grouping;
    el('group-hint').hidden = !mixed;
    together.disabled = mixed || busy;
    if (grouping) together.innerHTML = icon('files')+t(`整批汇报 ${picks.size} 项`);
    apply.className = grouping ? 'quiet-button' : 'secondary';
    if (picks.size) {
      apply.firstElementChild.textContent = t(busy ? '正在核对…' :
        grouping ? `逐个关注 ${picks.size} 项` : following ? `关注 ${picks.size} 项` : `取消关注 ${picks.size} 项`);
      apply.lastElementChild.textContent = project.name;
    }
    report.hidden = !result?.errors?.length;
    if (!report.hidden) {
      report.querySelector('summary').textContent = t(`已处理 ${result.changed} 项，${result.errors.length} 项失败`);
      report.querySelector('ul').replaceChildren(...result.errors.map(error=>{
        const li = document.createElement('li');
        li.textContent = [slot(error),t(error.detail)].join(' · ');
        return li;
      }));
    }
  }

  function clear() {
    result = null;
    items.clear();
    project = null;
    picks.clear();
    report.hidden = true;
    report.querySelector('ul').replaceChildren();
    apply.lastElementChild.textContent = '';
  }

  function draw(item, tab, rows, canFollow, saving, groups) {
    if (tab !== view || item.id !== project?.id) clear();
    busy = saving;
    supportsGroups = groups;
    project = item;
    view = tab;
    items = new Map(rows.filter(row=>batchEligible(row,view,canFollow)).map(row=>[rowKey(row,view),row]));
    for (const key of picks) if (!items.has(key)) picks.delete(key);
    sync();
  }

  all.onchange = () => {
    if (picks.size) picks.clear();
    else for (const key of [...items.keys()].slice(0,limit)) picks.add(key);
    sync();
  };
  el('rows').onchange = event => {
    if (event.target.dataset.contAction !== 'pick') return;
    const key = event.target.closest('[data-cont-key]').dataset.contKey;
    if (!event.target.checked) picks.delete(key);
    else if (items.has(key) && picks.size < limit) picks.add(key);
    sync();
  };
  create.onclick = together.onclick = () => {
    if (supportsGroups && !busy) group(view==='available' ? picked() : []);
  };
  apply.onclick = () => {
    const chosen = picked(), request = batchRequest(project,view,chosen);
    if (!request) return;
    const note = view === 'available' ? t(!together.hidden ? '逐个关注？每个作业结束后都可能唤醒主对话。' : '仅关注以上作业，结束后可唤醒主对话。') :
      t('取消以上关注？远端作业会继续运行。');
    const header = [project.name,apply.firstElementChild.textContent].join(' · ');
    if (!confirm(header + '\n' + chosen.map(slot).join(', ') + '\n' + note)) return;
    send(request.path,request.body);
  };
  function complete(batch) {
    const errors = batch.errors.map(error=>error.host ? error : {...error,
      host:items.get(error.key)?.host,job_id:items.get(error.key)?.job_id});
    result = {...batch,errors};
    const failed = new Set(errors.map(slot));
    for (const id of picks) if (!failed.has(slot(items.get(id)))) picks.delete(id);
    report.open = Boolean(failed.size);
  }
  return {draw,clear,complete};
}
