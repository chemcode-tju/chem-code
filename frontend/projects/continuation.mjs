import {t} from '../components/i18n.mjs';
import {fileIcon as icon} from '../workspace/files/file-actions.mjs';
import {batchEligible,createBatch} from './continuation-batch.mjs';
import {createReportDialog,reportIssue,reportRow} from './continuation-reports.mjs';
import {collectionDraft,collectionError,collectionIssue,collectionPolicy,createCollectionOptions} from './continuation-collection.mjs';
import {assistantView, collectionGuide, collectionRetryIssue, projectRows, projectSummary, renderItem, statusLabel, statusMark, timeText} from './continuation-view.mjs';

const endpoint = '/api/job-monitor/continuation';
const $ = id => document.getElementById(id);
const el = name => $('continuation-' + name);
const step = 20;
const paused = project => project.status === 'paused';
const active = project => project.enabled && !paused(project);
const toggleLabel = project => !project.enabled ? '开启接续' : paused(project) ? '恢复接续' : '暂停接续';

function updateOptions(select, options, value) {
  const signature = JSON.stringify(options);
  if (signature !== select.dataset.signature) {
    select.replaceChildren(...options.map(([id,label])=>{
      const option = new Option(label,id);
      option.dataset.noI18n = '';
      return option;
    }));
    select.dataset.signature = signature;
  }
  if (select.value !== value) select.value = value;
}

function replaceMarkup(node, html) {
  if (node.dataset.markup === html) return;
  const focus = node.contains(document.activeElement) && document.activeElement;
  const row = focus && focus.closest('[data-cont-key]');
  const expanded = new Set([...node.querySelectorAll('.report-members[open]')].map(detail=>detail.closest('[data-cont-key]').dataset.contKey));
  node.innerHTML = html;
  node.dataset.markup = html;
  if (expanded.size) for (const detail of node.querySelectorAll('.report-members')) {
    detail.open = expanded.has(detail.closest('[data-cont-key]').dataset.contKey);
  }
  if (row) {
    const target = Array.from(node.children).find(child=>child.dataset.contKey === row.dataset.contKey);
    target?.querySelector(focus.matches('summary') ? 'summary' : `[data-cont-action="${focus.dataset.contAction}"]`)?.focus({preventScroll:true});
  }
}

export function createContinuation({api, catalog, toast, open, showTasks, showQueue, showResults, tasks, onBatches}) {
  const panel = $('continuation'), list = $('monitor-task-list');
  const toolbar = $('project-continuation'), shortcut = $('project-continuation-open');
  const quick = $('project-continuation-toggle');
  const select = el('project'), search = el('search'), host = el('host'), form = el('form');
  for (const [id,glyph] of [
    ['continuation-check','list-checks'],['continuation-edit','settings'],['collection-edit','model'],
    ['continuation-new-report','plus'],['continuation-save','save'],['continuation-clear','close'],
  ]) $(id).insertAdjacentHTML('afterbegin',icon(glyph));
  const query=document.createElement('div');
  query.className='continuation-query';
  search.before(query);
  query.innerHTML=icon('find');
  query.append(search);
  const drafts = new Map();
  const reports = createReportDialog(body=>changeReport(body));
  const batch = createBatch((path,body)=>void change(path,'POST',body,'已更新关注'),
    picks=>reports.open(current(),data.assistant,host.value,picks));
  let enabled = false, preferProjects = true, data = null, revision = 0;
  let loading = false, saving = false, stale = false, contextId = '', lead = false;
  let selected = '', view = 'jobs', limit = step, visible = [];
  let queueHost = '';
  const observers = new Set();
  const onTasks = () => !$('monitor-tasks-page').hidden;
  const onPanel = () => onTasks() && !panel.hidden;
  const wantsData = () => enabled && (onPanel() || (contextId && !$('chat-panel').hidden));
  const project = id => data?.projects.find(row=>row.id === id);
  const current = () => project(selected);
  const collection = createCollectionOptions({api, catalog, edit,
    toggle() {
      const item = current();
      if (!item?.collection || drafts.has(item.id)) return;
      const enabled = !item.collection.enabled;
      void save(item,{collection:{...item.collection,enabled}},enabled ? '已开启自动整理' : '已关闭自动整理');
    },
    open() { if (current()) void showResults(selected,{}); },
  });

  function syncMode() {
    const projects = enabled && preferProjects;
    $('queue-continuation').hidden = !enabled;
    $('monitor-modes').hidden = !enabled;
    $('monitor-projects').setAttribute('aria-pressed', String(projects));
    $('monitor-schedules').setAttribute('aria-pressed', String(!projects));
    $('wake-scope').hidden = projects;
    panel.hidden = !projects;
    list.hidden = projects;
  }

  function context(item, isLead) {
    const next = item?.id || '', changed = contextId !== next;
    contextId = next;
    lead = isLead;
    drawShortcut();
    onBatches?.(data);
    if (changed && wantsData() && !project(contextId)) void read();
  }

  function drawShortcut() {
    toolbar.hidden = !(enabled && contextId);
    for (const observer of observers) observer({supported:!toolbar.hidden, data, stale});
    if (toolbar.hidden) return;
    const item = project(contextId);
    const label = [t('主对话接续'), item && !stale && statusLabel(item.status)].filter(Boolean).join(' · ');
    shortcut.title = label;
    shortcut.setAttribute('aria-label', label);
    quick.hidden = !(lead && item);
    if (quick.hidden) return;
    quick.disabled = saving || stale || drafts.has(contextId);
    quick.setAttribute('aria-checked', String(active(item)));
    quick.title = t(drafts.has(contextId) ? '请先处理未保存的接续规则。' : toggleLabel(item));
    quick.setAttribute('aria-label', quick.title);
  }

  function setView(name) {
    batch.clear();
    view = name;
    limit = step;
    for (const button of el('views').children) {
      button.setAttribute('aria-pressed',String(button.dataset.view === name));
      if (button.dataset.view===name) requestAnimationFrame(()=>revealView(button));
    }
  }

  function revealView(button) {
    const tabs=el('views');
    if (tabs.scrollWidth<=tabs.clientWidth || button.getAttribute('aria-pressed')!=='true') return;
    const target=button.getBoundingClientRect(), bounds=tabs.getBoundingClientRect();
    tabs.scrollLeft+=target.left-bounds.left+(target.width-bounds.width)/2;
  }

  function selectProject(id) {
    collection.close();
    selected = id;
    queueHost = '';
    host.value = '';
    search.value = '';
    setView('jobs');
    form.hidden = !drafts.has(id);
    el('edit').setAttribute('aria-expanded', String(!form.hidden));
  }

  function canFollow() {
    return !stale && current() && active(current()) && data.assistant.running && !data.assistant.paused;
  }

  function drawRows() {
    if (!current()) return;
    const rows = projectRows(data, selected, host.value, search.value);
    const groups = Array.isArray(data.batches);
    el('views').querySelector('[data-view=batches]').hidden = !groups;
    if (!groups && view==='batches') setView('jobs');
    for (const button of el('views').children) {
      const count = rows[button.dataset.view].length;
      button.querySelector('span').textContent = String(count);
      button.toggleAttribute('data-nonempty',count>0);
    }
    const filtered = Boolean(search.value.trim() || host.value);
    el('clear').hidden = !filtered;
    const ready = active(current()) && canFollow() && data.assistant.hosts.some(server=>!reportIssue(current(),data.assistant,server.id));
    el('new-report').disabled = !ready || saving;
    el('hint').textContent = view==='batches' ? t(!active(current()) ? '请先开启本项目的自动接续。' :
      !ready ? '请等待监控助手取得该服务器的最新队列，再创建批次。' :
        '可粘贴历史作业号，或在「可关注」中多选。整批结束后只唤醒一次。') :
      view !== 'available' ? '' :
      t(!active(current()) ? '先开启本项目的自动接续，再关注作业。' :
        !canFollow() ? '关注队列作业需要监控助手持续采样。' :
        groups ? '多选同一台服务器的作业，可在整批结束后统一汇报。' :
        '仅所选作业会关联到当前项目。关注不会提交计算。');
    visible = rows[view].slice(0, limit);
    const follow = canFollow();
    const owner = current();
    const items = visible.map(row=>view==='batches' ? reportRow(row,stale) :
      renderItem(row,view,follow,!stale && batchEligible(row,view,follow),owner)).join('');
    const empty = {jobs:rows.batches.length ? '整批作业的进度和汇报见「整批汇报」。' : '没有已登记的作业。可从「可关注」中选择队列作业。',
      batches:'当前项目还没有汇报批次。',
      collections:owner.collection?.enabled ? collectionGuide(owner,rows).hint : '还没有整理记录。启用后，已登记作业结束时将自动整理。',
      attention:'当前没有需处理的作业。', events:'还没有接续记录。', available:'当前没有可关注的作业。'};
    el('rows').dataset.view = view;
    replaceMarkup(el('rows'), items || `<p class="queue-message">${t(filtered ? '没有符合筛选条件的记录。' : empty[view])}</p>`);
    el('more').hidden = rows[view].length <= limit;
    batch.draw(current(),view,stale ? [] : rows[view],follow,saving,groups);
  }

  function drawRules(item) {
    const draft = drafts.get(item.id);
    const conflict = draft && draft.revision !== item.revision;
    const values = draft || item;
    if (el('instruction').value !== values.instruction) el('instruction').value = values.instruction;
    el('failure').checked = values.on_failure;
    el('conflict').hidden = !conflict;
    collection.draw(item,draft,saving || stale);
    el('save').disabled = !draft || conflict || saving || stale || Boolean(collectionIssue(draft.collection));
    el('cancel').textContent = t(conflict ? '放弃草稿并重新加载' : '取消');
    el('delay').hidden = !active(item);
    el('toggle').disabled = el('delay').disabled = saving || stale || Boolean(draft);
    el('toggle').innerHTML = icon(active(item)?'pause':'play')+t(toggleLabel(item));
    el('toggle').className = active(item) ? 'secondary' : 'primary';
    el('toggle').title = draft ? t('请先处理未保存的接续规则。') : '';
    el('toggle').setAttribute('aria-pressed', String(active(item)));
    form.inert = saving;
  }

  function render() {
    drawShortcut();
    onBatches?.(data);
    if (!data || !enabled) return;
    if (!selected) selected = (project(contextId) || data.projects[0])?.id || '';
    const item = current();
    updateOptions(select, data.projects.map(row=>[row.id,row.name+' · '+statusLabel(row.status)]), selected);
    select.disabled = !data.projects.length || saving;
    el('content').hidden = false;
    el('empty').hidden = Boolean(item);
    el('empty').textContent = t(data.projects.length ? '当前项目不可用，请重新选择项目。' : '先为项目启用主对话，再设置自动接续。');
    el('summary').hidden = !item;
    el('guide').hidden = !item;
    el('background').hidden = !data.desktop;
    el('chat').disabled = !item;
    el('check').disabled = saving || stale;
    el('copy').disabled = !item;
    panel.querySelector('.continuation-list').hidden = !item;
    panel.querySelector('.continuation-list').inert = saving;
    replaceMarkup(el('hosts'), assistantView(data));
    if (!item) {
      form.hidden = true;
      collection.draw(null);
      batch.clear();
      return;
    }
    replaceMarkup(el('state'),statusMark(item.status));
    const note = item.reason==='等待整批作业汇报' ? item.reason :
      ['waiting','idle'].includes(item.status) ? '只在作业结束时唤醒，空闲时不调用模型。' :
      item.reason || (item.enabled ? '' : '开启后，已登记的作业可唤醒主对话。');
    el('reason').textContent = t(note);
    if (paused(item) && item.paused_until) el('reason').insertAdjacentHTML('beforeend',
      ` · ${t('恢复时间')} ${timeText(item.paused_until)}`);
    drawRules(item);
    if (view==='collections' && !item.collection) setView('jobs');
    const ids = new Set([queueHost,...(data.assistant.hosts.map(h=>h.id)), ...data.available.map(job=>job.host),
      ...[...data.jobs,...data.events,...(data.batches || [])].filter(row=>row.project_id===selected).map(row=>row.host)].filter(Boolean));
    updateOptions(host, [['',t('全部服务器')],...[...ids].sort().map(id=>[id,id])], queueHost || (ids.has(host.value) ? host.value : ''));
    drawRows();
  }

  function feedback(error) {
    el('error').hidden = !error;
    el('error').querySelector('span').textContent = error ? t(error.message) : '';
  }

  function accept(result) {
    if (!result?.assistant || !Array.isArray(result.projects) || !Array.isArray(result.jobs) ||
        !Array.isArray(result.events) || !Array.isArray(result.available)) throw Error('响应不完整，请重试。');
    data = result;
    stale = false;
    feedback(null);
    el('message').textContent = '';
    for (const id of drafts.keys()) if (!project(id)) drafts.delete(id);
  }

  async function read(quiet = false) {
    if (!enabled || saving || (loading && quiet)) return;
    const token = ++revision;
    loading = true;
    if (!data) el('message').textContent = t('正在读取接续状态…');
    try {
      const result = await api(endpoint, {cache:'no-store',signal:AbortSignal.timeout?.(30000)});
      if (token === revision) accept(result);
    } catch (error) {
      if (token !== revision) return;
      stale = true;
      feedback(error);
      el('message').textContent = data ? t('当前显示上次成功读取的记录。') : '';
    } finally {
      if (token === revision) {
        loading = false;
        render();
      }
    }
  }

  async function change(path, method, body, success, savedDraft = '') {
    if (!enabled || saving || stale) return;
    const token = ++revision;
    saving = true;
    loading = false;
    feedback(null);
    render();
    let failure;
    try {
      const result = await api(endpoint + path, {method,body:JSON.stringify(body)});
      if (token !== revision) return;
      accept(result);
      if (savedDraft) {
        drafts.delete(savedDraft);
        form.hidden = true;
        collection.openOptions(false);
        el('edit').setAttribute('aria-expanded','false');
      }
      if (result.batch) {
        if (selected === body.project_id) batch.complete(result.batch);
        const {changed,errors} = result.batch;
        toast(t(errors.length ? `已处理 ${changed} 项，${errors.length} 项失败` :
          body.jobs ? `已关注 ${changed} 项` : `已取消关注 ${changed} 项`));
      } else toast(t(success));
    } catch (error) {
      if (token === revision) failure = error;
    } finally {
      if (token === revision) saving = false;
    }
    if (token !== revision) return;
    if (failure) {
      if (failure.status === 409) {
        await read();
        // A conflict refresh increments revision. A newer read, edit or reset
        // owns the panel and must not inherit the previous error.
        if (!enabled || token + 1 !== revision) return;
      }
      const message = collectionError(failure);
      feedback({message});
      if (!onPanel()) toast(t(message));
      else if (savedDraft) el('error').scrollIntoView({block:'nearest'});
    }
    render();
  }

  /** Batch endpoints return a single batch. Keep the selected project and refresh the queue separately. */
  async function changeReport(body,row=null,action='') {
    if (!enabled || saving || stale || !current() || selected!==body.project_id || !Array.isArray(data?.batches))
      throw Error('请刷新后重新选择项目。');
    if (!row) {
      const problem=reportIssue(current(),data.assistant,body.host);
      if (problem) throw Error(problem);
    }
    const token=++revision;
    saving=true;
    loading=false;
    feedback(null);
    render();
    let refresh=false;
    try {
      const path=endpoint+'/batches'+(row ? '/'+encodeURIComponent(row.id)+'/'+action : '');
      const result=await api(path,{method:'POST',body:JSON.stringify(body)});
      if (token!==revision) return;
      const updated=result?.batch;
      if (!updated?.id || !Array.isArray(updated.job_ids) || updated.project_id!==body.project_id || row && updated.id!==row.id)
        throw Error('响应不完整，请重试。');
      const existing=data.batches.some(item=>item.id===updated.id && item.status!=='cancelled');
      const others=data.batches.filter(item=>item.id!==updated.id);
      data.batches=[updated,...others];
      if (!row && selected===body.project_id) {
        queueHost=host.value=search.value='';
        setView('batches');
      }
      toast(t(!row ? existing ? '已打开现有批次' : '已创建汇报批次' : action==='cancel' ? '已停止等候' : '已请求重试汇报'));
      refresh=true;
    } catch (error) {
      if (token!==revision) return;
      refresh=error.status===409;
      if (!row) throw error;
      toast(t(error.message));
    } finally {
      if (token===revision) {
        saving=false;
        render();
        if (refresh) void read(true);
      }
    }
  }

  function save(item, changes, message, fromForm = false) {
    const {enabled, on_failure, instruction, revision, paused_until} = item;
    return change('/projects/' + encodeURIComponent(item.id), 'PUT',
      {enabled,on_failure,instruction,revision,paused_until,...changes}, message, fromForm ? item.id : '');
  }

  function toggle(item) {
    if (!item || drafts.has(item.id)) return;
    void save(item,{enabled:!active(item),paused_until:0},active(item) ? '自动接续已暂停' : '自动接续已开启');
  }

  function edit() {
    const item = current();
    if (!item) return;
    const original = drafts.get(item.id);
    const draft = {revision:original?.revision ?? item.revision,
      instruction:el('instruction').value, on_failure:el('failure').checked, collection:collection.read()};
    if (draft.on_failure === item.on_failure && draft.instruction === item.instruction &&
        JSON.stringify(draft.collection)===JSON.stringify(collectionDraft(item.collection))) drafts.delete(item.id);
    else drafts.set(item.id,draft);
    drawRules(item);
    drawShortcut();
  }

  function activate() {
    syncMode();
    if (onPanel()) {
      render();
      void read();
    } else if (onTasks()) void tasks.load();
  }

  function mode(projects) {
    collection.close();
    preferProjects = projects;
    $('monitor-tasks-scroll').scrollTop = 0;
    activate();
  }

  function reset() {
    revision++;
    reports.close();
    contextId = selected = queueHost = '';
    enabled = loading = saving = stale = false;
    preferProjects = true;
    data = null;
    onBatches?.(null);
    visible = [];
    drafts.clear();
    collection.draw(null);
    syncMode();
    drawShortcut();
    el('content').hidden = form.hidden = true;
    el('edit').setAttribute('aria-expanded','false');
    el('instruction').value = el('message').textContent = search.value = '';
    feedback(null);
    replaceMarkup(el('rows'),'');
    replaceMarkup(el('hosts'),'');
    for (const input of [select,host]) updateOptions(input, [], '');
    setView('jobs');
  }

  function support(allowed) {
    if (allowed === enabled) return;
    if (!allowed) return reset();
    enabled = true;
    drawShortcut();
    activate();
    if (!onTasks() && wantsData()) void read();
  }

  $('monitor-projects').onclick = () => mode(true);
  $('monitor-schedules').onclick = () => mode(false);
  $('queue-continuation').onclick = () => {
    if (!enabled) return;
    preferProjects = true;
    selectProject(selected || contextId || data?.projects[0]?.id || '');
    queueHost = $('queue-host').value;
    setView('available');
    showTasks();
    $('monitor-tasks-scroll').scrollTop = 0;
    select.focus({preventScroll:true});
  };
  $('wake-refresh').onclick = () => onPanel() ? void read() : void tasks.load();
  function openProject(destination = 'jobs') {
    if (!contextId || !enabled) return;
    preferProjects = true;
    selectProject(contextId);
    if (destination !== 'jobs') setView(destination);
    showTasks();
    $('monitor-tasks-scroll').scrollTop = 0;
    $('monitor-projects').focus({preventScroll:true});
  }
  shortcut.onclick = () => openProject();
  quick.onclick = () => toggle(project(contextId));
  el('toggle').onclick = () => toggle(current());
  el('chat').onclick = () => current() && open({session_id:current().lead_id});
  el('queue').onclick = showQueue;
  el('error').querySelector('button').onclick = () => void read();
  el('check').onclick = () => void change('/check','POST',{},'已请求核对接续状态。');
  el('copy').onclick = async () => {
    if (!current()) return;
    try {
      await navigator.clipboard.writeText(projectSummary(data,current()));
      toast(t('已复制接续概况'));
    } catch { toast(t('复制失败，请手动选择内容。')); }
  };
  select.onchange = () => {
    const previous = view, filter = host.value, query = search.value;
    selectProject(select.value);
    if (previous==='batches') setView('batches');
    if (previous==='available') {
      queueHost = filter;
      search.value = query;
      setView('available');
    }
    render();
  };
  el('delay').onchange = event => {
    const hours = Number(event.target.value);
    event.target.value = '';
    if (hours > 0 && current()) void save(current(),{
      paused_until:Math.floor(Date.now()/1000) + hours*3600,
    }, '已定时暂停接续');
  };
  el('edit').onclick = () => {
    form.hidden = !form.hidden && !form.classList.contains('collection-only');
    collection.openOptions(false);
    el('edit').setAttribute('aria-expanded',String(!form.hidden));
    if (!form.hidden) el('instruction').focus();
  };
  el('cancel').onclick = () => {
    drafts.delete(selected);
    form.hidden = true;
    collection.openOptions(false);
    el('edit').setAttribute('aria-expanded','false');
    el('edit').focus();
    render();
  };
  form.oninput = edit;
  form.onsubmit = event => {
    event.preventDefault();
    const draft = drafts.get(selected);
    const item = current();
    if (!draft || draft.revision !== item?.revision || collectionIssue(draft.collection)) return;
    const {collection:settings,...changes} = draft;
    if (settings && item.collection && JSON.stringify(settings)!==JSON.stringify(collectionDraft(item.collection))) {
      changes.collection = collectionPolicy(item.collection.enabled,settings);
    }
    void save(item,changes,'已保存接续规则',true);
  };
  el('views').onclick = event => {
    const button = event.target.closest('button[data-view]');
    if (button) { setView(button.dataset.view); drawRows(); }
  };
  search.oninput = host.onchange = () => { queueHost = ''; batch.clear(); limit = step; drawRows(); };
  el('clear').onclick = () => {
    queueHost = '';
    batch.clear();
    search.value = host.value = '';
    limit = step;
    drawRows();
    search.focus();
  };
  el('more').onclick = () => { limit += step; drawRows(); };
  el('rows').onclick = event => {
    const button = event.target.closest('[data-cont-action]');
    if (!button || saving || !current()) return;
    const item = button.closest('[data-cont-key]');
    const row = visible[Array.from(el('rows').children).indexOf(item)];
    if (!row) return;
    const action = button.dataset.contAction;
    if (view==='batches' && row.project_id===selected) {
      if (action==='batch-chat') return open({session_id:current().lead_id});
      if (action==='batch-report' || action==='batch-progress') {
        const report_id=action==='batch-report' ? row.report_id : row.progress_id;
        if (report_id) return showResults(selected,{key:row.id,host:row.host,job_id:row.title,report_id});
      }
      if (stale) return;
      const header=[current().name,row.host,row.title].join(' · ')+'\n';
      if (action==='batch-cancel' && ['watching','collecting'].includes(row.status) &&
          confirm(header+t('停止等候这批作业？远端作业会继续运行。')))
        void changeReport({project_id:selected},row,'cancel');
      if (action==='batch-retry' && row.status==='failed' &&
          confirm(header+t('手动重试一次未完成的汇报？不会重新提交计算。')))
        void changeReport({project_id:selected},row,'retry');
      return;
    }
    if (action === 'chat') return open({session_id:row.session_id});
    // Slurm numbers are not the workflow's internal job IDs.
    if (action === 'step') return open({session_id:row.session_id, plan_id:row.plan_id, node_id:row.node_id});
    const key = row.id || row.key;
    if (action === 'results' && key) return showResults(selected,{key,host:row.host,job_id:row.job_id});
    if (stale) return;
    const job = [row.host,'#'+row.job_id,current().name].join(' · ');
    if (action==='retry-results' && key && row.collection?.can_retry && ['partial','failed'].includes(row.collection.status)) {
      if (collectionRetryIssue(row,current())) return;
      const message = row.collection.status==='partial' ? '使用已取回的文件重新解读？不会重新提交计算。' :
        '重新整理此作业的结果？不会重新提交计算。';
      if (!confirm(job + '\n' + t(message))) return;
      void change('/projects/'+encodeURIComponent(selected)+'/results/'+encodeURIComponent(key)+'/retry',
        'POST',undefined,'已请求重新整理。');
    }
    if (action === 'follow' && canFollow() && view === 'available') {
      if (!confirm(job + '\n' + t('关注此作业？结束后可唤醒该项目的主对话。'))) return;
      const {host,job_id,submitted} = row;
      void change('/follows','POST',{project_id:selected,host,job_id,submitted},'已关注作业');
    }
    if (action === 'unfollow' && row.source === 'follow' && row.key) {
      if (!confirm(job + '\n' + t('取消关注？远端作业会继续运行。'))) return;
      void change('/follows/' + encodeURIComponent(row.key),'DELETE',undefined,'已取消关注');
    }
  };
  const poll = () => {
    if (wantsData() && !document.hidden) void read(true);
  };
  const collectionSettings = {
    available:id=>enabled && Boolean(project(id)?.collection) && !saving,
    guide(id,jobKey) {
      if (stale || !this.available(id)) return null;
      return collectionGuide(project(id),projectRows(data,id),jobKey);
    },
    open(id,destination='') {
      if (!this.available(id)) return;
      preferProjects = true;
      selectProject(id);
      setView(destination || 'collections');
      showTasks();
      render();
      $('monitor-tasks-scroll').scrollTop = 0;
      if (destination) {
        const button=el('views').querySelector('[aria-pressed=true]');
        button?.focus({preventScroll:true});
        el('views').scrollIntoView({block:'center'});
        return;
      }
      collection.expand(true);
    },
  };
  window.addEventListener('languagechange',render);
  document.addEventListener('visibilitychange',poll);
  setInterval(poll,15000);
  return {activate, context, reset, support, collectionSettings, openProject,
    subscribe(observer) {
      observers.add(observer);
      observer({supported:enabled && Boolean(contextId), data, stale});
      return () => observers.delete(observer);
    },
  };
}
