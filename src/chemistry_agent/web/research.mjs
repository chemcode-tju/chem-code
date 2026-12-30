import {escapeHtml as esc} from './core.mjs';
import {getLanguage, t} from './i18n.mjs';
import {isStructureName} from './structure-links.mjs';
import {comparisonRows, recordKey, researchCSV, scientificFacts, stepLabel} from './research-data.mjs';

const byId = id => document.getElementById(id);
const icon = id => `<svg class="icon" aria-hidden="true"><use href="/assets/ui-icons.svg#i-${id}"/></svg>`;

function stamp(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '—';
  const label = date.toLocaleString(getLanguage(), {month:'short', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false});
  return `<time datetime="${date.toISOString()}" title="${esc(date.toLocaleString(getLanguage()))}">${esc(label)}</time>`;
}

function stepEvidence(item) {
  const facts = scientificFacts(item).filter(([,value]) => value !== '');
  if (!facts.length) return '<span class="research-none">—</span>';
  return facts.map(([label, value, unit]) =>
    `<span><span>${esc(t(label))}</span> <span><b>${esc(value)}</b>${unit ? ' ' + unit : ''}</span></span>`
  ).join('');
}

function stepRow(item, index, selected) {
  const job = [item.host, item.scheduler_id != null ? '#' + item.scheduler_id : ''].filter(Boolean).join(' · ');
  const where = [item.project, item.plan_title].filter(Boolean).join(' / ');
  const chosen = selected.has(recordKey(item));
  return `<div class="research-record" data-checked="${chosen}">
    <label><input type="checkbox" data-choose="${index}" ${chosen ? 'checked' : ''}
      aria-label="${esc(t('选择对照') + ' · ' + item.title)}"></label>
    <button type="button" class="research-identity" data-record="${index}">
      <strong data-no-i18n title="${esc(item.title)}">${esc(item.title)}</strong>
      <small data-no-i18n title="${esc(item.session_title + ' / ' + where)}">${esc(where)}</small>
      ${icon('chevron')}
    </button>
    <div class="research-state" data-status="${esc(item.status || '')}">
      <span>${item.imported ? esc(t("历史快照"))+" · " : ""}${esc(stepLabel(item))}</span>${item.accepted ? '<small>已采用</small>' : item.historical ? '<small>历史尝试</small>' : ''}
    </div>
    <div class="research-job" data-no-i18n ${job || item.scheduler ? '' : 'data-empty'}><span>${esc(job || '—')}</span>${item.scheduler ? `<small>${esc(item.scheduler)}</small>` : ''}</div>
    <div class="research-evidence">${stepEvidence(item)}</div>
    ${stamp(item.updated_at)}
  </div>`;
}

function simpleRow(item, index) {
  const file = Boolean(item.file_id);
  const name = file ? item.path : item.session_title;
  const where = [item.project, file && item.session_title, file && item.file_id.slice(0, 8)].filter(Boolean).join(' / ');
  const size = file ? new Intl.NumberFormat(getLanguage(), {
    style:'unit', unit:'byte', notation:'compact', maximumFractionDigits:1,
  }).format(item.size) : '';
  const symbol = file ? (isStructureName(item.name) ? 'structures' : 'document') : 'chat';
  return `<button type="button" data-record="${index}" class="research-simple">
    ${icon(symbol)}
    <span class="research-identity" data-no-i18n><strong title="${esc(name)}">${esc(name)}</strong>
      <small title="${esc(where)}">${esc(where)}</small></span>
    ${file ? `<small>${esc(size)}</small>` : ''}
    ${stamp(file ? item.modified_ns / 1e6 : item.updated_at)}${icon('chevron')}
  </button>`;
}

function matrix(items) {
  const headers = items.map((item, index) =>
    `<th scope="col"><button type="button" data-record="${index}" data-no-i18n>${esc(item.title)}</button></th>`);
  const scale = Math.max(0, ...items.flatMap(({evidence:e}) => [e.neb_force ?? 0, e.neb_target ?? 0]));
  function forceBar({evidence:e}) {
    if (!(scale > 0 && Number.isFinite(e.neb_force) && Number.isFinite(e.neb_target))) return '';
    const tooltip = t('NEB 阈值') + ' · ' + e.neb_target + ' eV/Å';
    return `<div class="research-force" aria-hidden="true" title="${esc(tooltip)}" style="--target:${e.neb_target / scale * 100}%"><i style="width:${e.neb_force / scale * 100}%"></i></div>`;
  }
  const rows = comparisonRows(items).map(([label, ...values]) => {
    const cells = values.map((value, index) => {
      const bar = label === 'NEB Fmax (eV/Å)' ? forceBar(items[index]) : '';
      return `<td data-no-i18n>${esc(String(value ?? '') || '—')}${bar}</td>`;
    });
    return `<tr><th scope="row">${esc(label)}</th>${cells.join('')}</tr>`;
  });
  return `<div class="research-matrix" tabindex="0"><table><thead><tr><th scope="col">计算步骤</th>${headers.join('')}</tr></thead>
    <tbody>${rows.join('')}</tbody></table></div>`;
}

const placeholders = {
  auto:'检索研究记录', files:'搜索文件名、路径或对话…',
  sessions:'搜索项目或对话…', steps:'搜索步骤、作业号或主机…',
};
const emptyLabels = {steps:'暂无计算步骤', files:'暂无成果文件', sessions:'暂无对话'};

export function createResearch({api, open, navigate, toast}) {
  const page = byId('research-page');
  const search = byId('research-search');
  const project = byId('research-project');
  const rows = byId('research-rows');
  const notice = byId('research-notice');
  const more = byId('research-more');
  const filters = page.querySelector('.research-filters');
  const categories = page.querySelector('.research-categories');
  const categoryIcons = {steps:'compute', files:'document', sessions:'chat'};
  for (const button of categories.querySelectorAll('[data-category]')) {
    button.insertAdjacentHTML('afterbegin', icon(categoryIcons[button.dataset.category]));
    button.setAttribute('aria-controls', rows.id);
  }
  byId('research-export').insertAdjacentHTML('afterbegin',icon('download'));
  byId('research-clear').innerHTML = icon('close') + '<span>清空选择</span>';
  byId('research-clear').title = t('清空选择');
  const selected = new Map();
  let category = 'auto', filter = 'all', scope = '', request, delay, reading;
  let items = [], hasMore = false, comparing = false, counts = null, unreadable = 0;

  function cancel() {
    clearTimeout(delay);
    request?.abort();
    reading?.abort();
    reading = null;
    request = null;
    rows.removeAttribute('aria-busy');
  }

  function message(text = '') {
    notice.hidden = !text;
    notice.textContent = t(text);
  }

  function syncSelection() {
    byId('research-selection').hidden = !selected.size;
    byId('research-export').hidden = !comparing;
    byId('research-export').disabled = Boolean(reading);
    byId('research-compare').disabled = Boolean(request);
    const action = comparing ? t('返回列表') : t('对照所选') + ' · ' + selected.size;
    byId('research-compare').innerHTML = icon(comparing ? 'chevron-left' : 'compare') + esc(action);
    byId('research-compare').setAttribute('aria-pressed', String(comparing));
  }

  function draw() {
    const steps = category === 'steps';
    for (const button of page.querySelectorAll('[data-category]')) {
      button.setAttribute('aria-pressed', String(button.dataset.category === category));
    }
    page.classList.toggle('comparing', comparing);
    byId('research-heading').textContent = comparing ? t('计算对照') + ' · ' + selected.size : t('研究台账');
    byId('research-scope').hidden = !scope || comparing;
    search.placeholder = t(placeholders[category]);
    filters.hidden = !steps || comparing;
    for (const button of filters.querySelectorAll('button')) {
      const key = button.dataset.stateFilter;
      button.setAttribute('aria-pressed', String(filter === key));
      button.querySelector('span').textContent = counts?.[key] ?? '';
    }
    syncSelection();
    more.hidden = comparing || !hasMore;
    if (comparing) {
      rows.innerHTML = matrix([...selected.values()]);
    } else if (!items.length) {
      rows.innerHTML = '';
    } else if (steps) {
      const header = '<div class="research-columns"><span>研究步骤</span><span>步骤状态</span><span>主机与调度</span><span>科学证据</span><span>方案更新</span></div>';
      rows.innerHTML = header + items.map((item, index) => stepRow(item, index, selected)).join('');
    } else {
      rows.innerHTML = items.map(simpleRow).join('');
    }
  }

  async function load(append = false) {
    cancel();
    const controller = new AbortController();
    request = controller;
    const params = new URLSearchParams({category, project:project.value, q:search.value.trim(),
      state:filter, offset:String(append ? items.length : 0)});
    if (scope) params.set('session', scope);
    rows.setAttribute('aria-busy', 'true');
    byId('research-compare').disabled = true;
    more.disabled = true;
    message('正在读取记录…');
    try {
      const result = await api('/api/research?' + params, {signal:controller.signal});
      if (controller.signal.aborted) return;
      category = result.category;
      page.querySelector('[data-category="steps"]').hidden = !result.steps_available;
      items = append ? items.concat(result.items) : result.items;
      hasMore = result.more;
      counts = result.counts;
      unreadable = result.unreadable;
      for (const item of items) {
        if (selected.has(recordKey(item))) selected.set(recordKey(item), item);
      }
      draw();
      let status = '';
      if (!items.length) status = search.value || project.value || filter !== 'all'
        ? '没有匹配的研究记录' : emptyLabels[category];
      if (unreadable) status = t(status) + ' ' + t('部分方案记录暂时无法读取。');
      message(status);
    } catch (error) {
      if (!controller.signal.aborted) message(error.message);
    } finally {
      if (request === controller) {
        request = null;
        rows.removeAttribute('aria-busy');
        byId('research-compare').disabled = false;
        more.disabled = false;
      }
    }
  }

  async function compare() {
    comparing = !comparing;
    reading?.abort();
    reading = null;
    message();
    draw();
    page.querySelector('.research-sheet').scrollTop = 0;
    if (!comparing) return;
    const queue = [...selected.values()].filter(item => item.kind === 'job' && item.job_id
      && ['completed', 'failed', 'unconverged', 'needs_review'].includes(item.status));
    if (!queue.length) return;
    const controller = new AbortController();
    reading = controller;
    syncSelection();
    message('正在读取本地输出…');
    async function worker() {
      while (queue.length && !controller.signal.aborted) {
        const item = queue.shift();
        const params = new URLSearchParams({session:item.session, plan:item.plan, node:item.node, job:item.job_id});
        try {
          const {evidence} = await api('/api/research/evidence?' + params, {signal:controller.signal});
          if (controller.signal.aborted) return;
          const local_source = Object.keys(evidence).length ? 'retrieved' : 'missing';
          selected.set(recordKey(item), {...item, local_source, evidence:{...item.evidence, ...evidence}});
        } catch {
          if (controller.signal.aborted) return;
          selected.set(recordKey(item), {...item, local_source:'error'});
        }
      }
    }
    await Promise.all([worker(), worker()]);
    if (controller.signal.aborted) return;
    reading = null;
    message();
    draw();
  }

  function update(debounce = false, keepSelection = false) {
    cancel();
    items = [];
    hasMore = comparing = false;
    counts = null;
    if (!keepSelection) selected.clear();
    draw();
    if (debounce) {
      byId('research-compare').disabled = true;
      message('正在读取记录…');
      delay = setTimeout(load, 220);
    } else void load();
  }

  function focus() {
    if (matchMedia('(pointer: coarse)').matches) return;
    search.focus();
    search.select();
  }

  search.oninput = () => update(true, true);
  project.onchange = () => { scope = ''; update(false, true); };
  byId('research-reload').onclick = () => update();
  byId('research-scope').onclick = () => { scope = ''; update(); };
  byId('research-more').onclick = () => load(true);
  byId('research-clear').onclick = () => {
    if (reading) { reading.abort(); reading = null; message(); }
    selected.clear(); comparing = false; draw();
  };
  byId('research-compare').onclick = compare;
  byId('research-export').onclick = () => {
    const blob = new Blob([researchCSV([...selected.values()])], {type:'text/csv;charset=utf-8'});
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'chem-code-results.csv';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  rows.onchange = event => {
    const checkbox = event.target.closest('[data-choose]');
    if (!checkbox) return;
    const item = items[checkbox.dataset.choose];
    if (checkbox.checked) selected.set(recordKey(item), item);
    else selected.delete(recordKey(item));
    checkbox.closest('.research-record').dataset.checked = String(checkbox.checked);
    syncSelection();
  };
  page.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    const {category:next, stateFilter, record} = button.dataset;
    if (next && next !== category) {
      category = next;
      filter = 'all';
      scope = '';
      update();
    } else if (stateFilter && filter !== stateFilter) {
      filter = stateFilter;
      update(false, true);
    } else if (record !== undefined) {
      const item = comparing ? [...selected.values()][record] : items[record];
      void open(item).catch(error => toast(error.message));
    }
  });

  for (const group of [categories, filters]) {
    group.addEventListener('keydown', event => {
      if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
      const buttons = [...group.querySelectorAll('button:not([hidden]):enabled')];
      const current = buttons.indexOf(event.target);
      if (current < 0) return;
      const step = event.key === 'ArrowRight' ? 1 : -1;
      const next = event.key === 'Home' ? buttons[0] : event.key === 'End' ? buttons.at(-1) :
        buttons[(current + step + buttons.length) % buttons.length];
      event.preventDefault();
      next.focus();
      next.click();
    });
  }

  document.addEventListener('keydown', event => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'k'
        || document.querySelector('dialog[open]') || !byId('login-screen').hidden) return;
    event.preventDefault();
    if (page.hidden) navigate();
    else {
      if (comparing) void compare();
      focus();
    }
  });
  window.addEventListener('languagechange', () => { if (!page.hidden) draw(); });

  return {
    activate() { update(); focus(); },
    deactivate:cancel,
    filterSession(id) {
      scope = id;
      category = 'steps';
      filter = 'all';
      project.value = search.value = '';
      navigate();
    },
    projects(data) {
      const id = project.value;
      project.replaceChildren(new Option(t('全部项目'), ''));
      for (const item of data) {
        const option = new Option(item.name, item.id);
        option.setAttribute('data-no-i18n', '');
        project.add(option);
      }
      project.value = data.some(item => item.id === id) ? id : '';
      if (id && !project.value && !page.hidden) update();
    },
    reset() {
      cancel();
      category = 'auto';
      filter = 'all';
      search.value = scope = '';
      project.replaceChildren(new Option(t('全部项目'), ''));
      page.querySelector('[data-category="steps"]').hidden = true;
      selected.clear();
      items = [];
      comparing = hasMore = false;
      counts = null;
      draw();
      message();
    },
  };
}
