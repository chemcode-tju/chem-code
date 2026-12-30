import {t} from '../components/i18n.mjs';
import {hostLabel, projectChats, projectContacts, projectSnapshot as snapshot, threadRow, timeLabel} from './project-view.mjs';
import {createProjectLocations} from './project-location.mjs';
import {createProjectMail} from './project-mail.mjs';
import {fileIcon as icon} from '../workspace/files/file-actions.mjs';

const $ = id => document.getElementById(id);
const projectPath = id => '/api/projects/' + encodeURIComponent(id);
const overviewPath = id => projectPath(id) + '/overview';
const threadPath = id => projectPath(id) + '/threads';
const changed = '项目已在别处更新。当前修改已保留，请先复制需要的内容再重新加载。';
const outdated = '后台版本过旧。请打开新版 Chem Code，待后台更新后重试。';
const invalidDirectory = '项目目录无效。请选择具体文件夹，或留空使用独立目录。';

// A pre-project service only accepts {name}. Never retry by dropping the
// unrecognized fields: that would silently create an ordinary folder.
function projectSettingsError(error) {
  const details = error.data?.detail;
  if (error.status !== 422 || !Array.isArray(details)) return error.message;
  const fields = details.filter(item => item?.loc?.[0] === 'body');
  if (fields.some(item => item.type === 'extra_forbidden' &&
    ['coordinated', 'request_id', 'host_id', 'directory'].includes(item.loc[1]))) return outdated;
  if (fields.some(item => item.loc[1] === 'directory')) return invalidDirectory;
  return error.message;
}

function selectThreads(list,filter) {
  for (const button of $('project-thread-filters').children)
    button.setAttribute('aria-pressed',String(button.dataset.filter===filter));
  for (const row of list.querySelectorAll('[data-thread-id]'))
    row.hidden=Boolean(filter && row.querySelector('[data-thread-state]').dataset.threadState!==filter);
}

/** Preserve disclosure, focus and scroll when a background task posts its report. */
function drawThreads(threads, inventory) {
  const list = $('project-threads');
  const scroll = $('project-dialog').scrollTop;
  const open = new Set([...list.querySelectorAll('details[open]')].map(el => el.closest('article').dataset.threadId));
  const focus = document.activeElement;
  const row = focus.closest('[data-thread-id]')?.dataset.threadId;
  const selector = focus.matches('a, summary') ? focus.localName : focus.closest('footer') ? 'footer button' : 'header button';
  list.innerHTML = threads.map(item => threadRow(item, inventory)).join('');
  const filters=$('project-thread-filters');
  const focusedFilter=filters.contains(focus);
  const attention=list.querySelectorAll('[data-thread-state="attention"]').length;
  const active=list.querySelectorAll('[data-thread-state="active"]').length;
  const counts=[['','全部',threads.length],['attention','需处理',attention],['active','进行中',active]];
  filters.hidden=threads.length<4 || !attention && !active;
  const selected=filters.querySelector('[aria-pressed=true]')?.dataset.filter || '';
  const keep=!filters.hidden && counts.some(([key,,count])=>key===selected && count);
  filters.innerHTML=counts.filter(([,,count])=>count).map(([key,label,count])=>
    `<button type="button" data-filter="${key}">${t(label)} <span>${count}</span></button>`).join('');
  $('project-threads-title').dataset.count=threads.length;
  selectThreads(list,keep ? selected : '');
  if (focusedFilter)
    filters.querySelector('[aria-pressed=true]')?.focus({preventScroll:true});
  for (const item of list.querySelectorAll('[data-thread-id]')) {
    if (open.has(item.dataset.threadId)) item.querySelector('details').open = true;
    item.querySelector('[data-stop-thread]')?.insertAdjacentHTML('afterbegin',icon('stop'));
    item.querySelector('[data-continue-thread]')?.insertAdjacentHTML('afterbegin',icon('play'));
    if (row === item.dataset.threadId) item.querySelector(selector)?.focus({preventScroll:true});
  }
  $('project-dialog').scrollTop = scroll;
}

export function createProjectDialog({api, state, onSaved, refreshSessions, navigate, toast, materials, projects}) {
  const filters=document.createElement('div');
  filters.id='project-thread-filters';
  filters.setAttribute('role','group');
  filters.setAttribute('aria-labelledby','project-threads-title');
  $('project-threads').before(filters);
  filters.onclick=event=>{
    const target=event.target.closest('button[data-filter]');
    if (target) selectThreads($('project-threads'),target.dataset.filter);
  };
  $('project-inbox').insertAdjacentHTML('afterbegin',icon('bell'));
  const dialog = $('project-dialog');
  const form = $('project-form');
  const existing = $('project-existing');
  const memoryForm = $('project-memory-form');
  const taskForm = $('project-task-form');
  const locations = createProjectLocations({api, state});
  const mail = createProjectMail({api, state, save, feedback});
  let current = null;
  let edits = 0;
  dialog.addEventListener('input', event => {
    edits++;
    if (event.target.id === 'project-directory') updateLocation();
    const invalid = form.querySelector('[aria-invalid=true]');
    if (invalid && (event.target === invalid ||
        (event.target.id === 'project-host' && invalid.id === 'project-directory'))) feedback();
  });
  $('project-host').addEventListener('change', updateLocation);
  function updateLocation() {
    const project = current?.project;
    const {host_id, directory} = locations.fields();
    $('project-location-note').hidden = !project?.lead_id ||
      (host_id === (project.host_id || 'local') && directory === (project.directory || ''));
    $('project-directory').title = directory || t('留空使用独立项目目录');
  }

  const valid = view => current === view && state.accountVersion === view.account;
  const active = () => current && !current.saving && valid(current);

  function feedback(message = '', retry = false, field = null) {
    for (const input of form.querySelectorAll('[aria-invalid]')) {
      input.removeAttribute('aria-invalid');
      input.removeAttribute('aria-errormessage');
    }
    if (field) {
      field.setAttribute('aria-invalid', 'true');
      field.setAttribute('aria-errormessage', 'project-error');
      if (!field.disabled) field.focus();
    }
    $('project-feedback').hidden = !message;
    $('project-error').textContent = t(message);
    $('project-retry').hidden = !retry;
  }

  function show(mode, title) {
    if (current.mode === 'mail') mail.reset();
    current.mode = mode;
    current.refreshNeeded = false;
    current.sequence++;
    feedback();
    $('project-dialog-title').textContent = t(title);
    $('project-overview').hidden = mode !== 'overview';
    $('project-refresh').hidden = mode !== 'overview' && mode !== 'mail';
    $('project-materials-manager').hidden = !current.id || !['overview','settings'].includes(mode);
    $('project-loading').hidden = mode !== 'loading';
    form.hidden = mode !== 'settings';
    memoryForm.hidden = mode !== 'memory';
    $('project-mail').hidden = mode !== 'mail';
    taskForm.hidden = mode !== 'task';
    dialog.scrollTop = 0;
  }

  function reset() {
    filters.replaceChildren();
    current = null;
    locations.reset();
    mail.reset();
    dialog.close();
    dialog.removeAttribute('aria-busy');
    for (const el of dialog.querySelectorAll('[data-project-locked]')) {
      el.disabled = false;
      delete el.dataset.projectLocked;
    }
    form.reset();
    existing.replaceChildren();
    existing.hidden = true;
    memoryForm.reset();
    taskForm.reset();
    for (const id of ['project-heading','project-goal-preview','project-location-preview','project-memory-topic',
      'project-memory-source','project-threads','project-task-topic','project-error']) {
      $(id).replaceChildren();
    }
  }

  function overview() {
    const project = current.project;
    if (current.mode !== 'overview') show('overview', '项目概览');
    $('project-heading').textContent = project.name;
    $('project-goal-preview').toggleAttribute('data-no-i18n', Boolean(project.goal));
    $('project-goal-preview').hidden = !project.goal;
    $('project-goal-preview').textContent = project.goal || '';
    const host = hostLabel(project.host_id || 'local', locations.inventory.hosts);
    const location=$('project-location-preview');
    location.textContent=location.title=`${host} · ${project.directory || t('独立项目目录')}`;
    location.insertAdjacentHTML('afterbegin',icon('folder'));
    $('project-main').hidden = project.lead_id === state.sessionId;
    $('project-inbox').hidden = !projectContacts(project).has(state.sessionId) || !project.threads.length;
    drawThreads(project.threads, locations.inventory);
  }

  function sameName() {
    const name = $('project-name').value.trim().normalize();
    return current.id || !name ? [] : projects().filter(item => item.name.trim().normalize() === name);
  }

  function suggestExisting() {
    const matches = sameName();
    const rows = matches.map(item => {
      const row = document.createElement('div'), label = document.createElement('span');
      const detail = document.createElement('small'), button = document.createElement('button');
      row.innerHTML = icon('folder-open');
      label.textContent = t('已有同名项目');
      detail.dataset.noI18n = '';
      const recent = item.sessions.find(chat => chat.id !== item.lead_id)?.title;
      detail.textContent = detail.title = [t(projectChats(item).length + ' 条对话'), recent].filter(Boolean).join(' · ');
      label.append(detail);
      button.type = 'button';
      button.className = 'quiet-button';
      button.dataset.useProject = item.id;
      button.textContent = t(item.lead_id ? '打开主对话' : '使用原项目');
      row.append(label, button);
      return row;
    });
    // Sidebar polling should not interrupt a keyboard selection or re-announce it.
    if (rows.length !== existing.childElementCount ||
        rows.some((row, index) => !row.isEqualNode(existing.children[index]))) existing.replaceChildren(...rows);
    existing.hidden = !matches.length;
    if (!current.id) {
      const submit = $('project-save');
      submit.textContent = t(matches.length ? '另建同名项目' : '创建项目');
      submit.title = t(matches.length ? '另建同名项目' : '创建并打开主对话');
    }
  }

  function useExisting(event) {
    if (!active() || current.id) return;
    const id = event.target.closest('[data-use-project]')?.dataset.useProject;
    const choice = id && sameName().find(item => item.id === id);
    if (!choice) return;
    const location = locations.fields(), navigation = state.navigation;
    // Recheck the selection without mutating either project. Keep the draft on a stale or failed read.
    void save(() => api(overviewPath(id)), (project, view) => {
      if (project.id !== id || project.name !== choice.name || project.lead_id !== choice.lead_id ||
          navigation !== state.navigation) {
        feedback('项目已更新，请重新选择。');
        void refreshSessions().catch(() => {});
        return;
      }
      if (project.lead_id) {
        reset();
        navigate(project.lead_id);
        return;
      }
      view.id = id;
      view.project = project;
      view.initial = 'activate';
      settings({enable:true});
      locations.configure(location);
    });
  }

  function configure() {
    const enabled = $('project-enable-row').hidden || $('project-enable').checked;
    $('project-fields').hidden = !enabled;
    suggestExisting();
    if (current.id) {
      const submit = $('project-save');
      submit.textContent = submit.title = t(enabled && !current.project.lead_id ? '启用并打开主对话' : '保存');
    }
  }

  function settings({enable = false} = {}) {
    current.initialEdit = edits;
    const project = current.project;
    show('settings', current.id ? '管理项目' : '新建项目');
    $('project-name').value = project?.name || '';
    $('project-enable-row').hidden = !current.id || Boolean(project.lead_id);
    $('project-enable').checked = enable;
    locations.configure(project);
    $('project-position').hidden = Boolean(state.auth.enabled);
    $('project-review-row').hidden = !project?.lead_id;
    updateLocation();
    $('project-instructions-row').hidden = !project?.lead_id;
    $('project-instructions').value = project?.instructions || '';
    $('project-review').checked = project?.auto_review ?? true;
    $('delete-project').hidden = !current.id;
    $('delete-project').textContent = t(project?.lead_id ? '删除项目' : '删除文件夹');
    configure();
    $(enable && !state.auth.enabled ? 'project-host' : 'project-name').focus();
  }

  function memorySource(project) {
    const source = project.updated_by === 'lead' ? '由主对话更新' : project.updated_by === 'user' ? '由你更新' : '暂无更新记录';
    $('project-memory-source').innerHTML = `${t(source)} ${timeLabel(project.updated_at)}`;
  }

  function memory({refresh = false} = {}) {
    const project = current.project;
    if (!refresh) show('memory', '项目记忆');
    $('project-memory-topic').textContent = project.name;
    memorySource(project);
    $('project-goal').value = project.goal || '';
    $('project-memory').value = project.memory || '';
    if (!refresh) $('project-memory').focus({preventScroll:true});
  }

  function editingMemory() {
    const project = current.project;
    return $('project-goal').value !== (project.goal || '') || $('project-memory').value !== (project.memory || '');
  }

  function delegate(thread = null) {
    show('task', thread ? '继续子任务' : '新建子任务');
    current.thread = thread;
    current.attempt = null;
    taskForm.reset();
    locations.assignment(!thread);
    $('project-task-topic').textContent = thread?.title || current.project.name;
    $('project-task-name-row').hidden = Boolean(thread);
    $('project-task-name').disabled = Boolean(thread);
    $('project-task-submit').textContent = t(thread ? '继续处理' : '分派任务');
    $(thread ? 'project-task' : 'project-task-name').focus();
  }

  async function read(mode = 'overview', {refresh = false} = {}) {
    const view = current, request = ++view.sequence, before = edits;
    view.reading = request;
    view.refreshNeeded = false;
    if (!view.project) $('project-loading').hidden = false;
    feedback();
    dialog.setAttribute('aria-busy', 'true');
    try {
      const project = await api(overviewPath(view.id));
      if (!valid(view) || request !== view.sequence) return;
      // A reload confirmation covers only the edits made before the request.
      if (['settings','memory'].includes(mode) && edits !== before) return feedback(changed,true);
      if (refresh && mode === 'memory' && editingMemory()) return feedback(changed,true);
      view.project = project;
      view.snapshot = snapshot(project);
      if (!project.lead_id || mode === 'settings') settings({enable:mode === 'activate'});
      else if (mode === 'task' && view.threadId) {
        const thread = project.threads.find(item => item.id === view.threadId);
        if (thread && !thread.pending_approval && !['running','queued'].includes(thread.status)) delegate(thread);
        else { overview(); feedback('子任务状态已更新，请在列表中核对。'); }
      }
      else if (mode === 'task') delegate();
      else if (mode === 'mail' && projectContacts(project).has(state.sessionId)) {
        show('mail', '线程消息');
        mail.open(project);
      }
      else if (mode === 'memory') memory({refresh});
      else overview();
    } catch (error) {
      if (!valid(view) || request !== view.sequence) return;
      if (refresh) view.refreshNeeded = true;
      $('project-loading').hidden = true;
      feedback(error.status === 404 && error.data?.detail === 'Not Found' ? outdated : error.message, true);
    } finally {
      if (valid(view) && view.reading === request) {
        view.reading = null;
        if (!view.saving) dialog.removeAttribute('aria-busy');
      }
    }
  }

  function open(id = null, mode = 'overview', threadId = null) {
    if (dialog.open) return;
    current = {id, threadId, account:state.accountVersion, sequence:0, initial:mode};
    show('loading', id ? '项目概览' : '新建项目');
    dialog.showModal();
    const view = current;
    void locations.load().then(() => {
      if (valid(view) && view.mode === 'overview' && !view.saving) overview();
    });
    if (id) void read(mode);
    else settings();
  }

  function cancel() {
    if (!active()) return;
    if (current.project?.lead_id && ['settings','task','memory','mail'].includes(current.mode) && current.initial === 'overview') {
      const focus = {memory:'project-memory-edit', mail:'project-inbox', task:'project-add-thread'}[current.mode];
      overview();
      $(focus || 'project-edit').focus();
      void read();
    } else reset();
  }

  async function save(operation, done) {
    if (!active()) return;
    const view = current;
    view.saving = true;
    view.sequence++;
    feedback();
    dialog.setAttribute('aria-busy','true');
    for (const el of dialog.querySelectorAll('button:enabled, input:enabled, textarea:enabled, select:enabled')) {
      el.dataset.projectLocked = '';
      el.disabled = true;
    }
    let result;
    try {
      result = await operation();
    } catch (error) {
      if (valid(view)) {
        const code = error.data?.error?.code;
        const conflict = error.status === 409 && ['settings','memory'].includes(view.mode) && (!code || code === 'project_changed');
        const message = view.mode === 'settings' ? projectSettingsError(error) : error.message;
        const directoryError = view.mode === 'settings' &&
          (code === 'project_directory_invalid' || message === invalidDirectory);
        feedback(conflict ? changed : message, conflict || view.mode === 'overview',
          directoryError ? $('project-directory') : null);
      }
      return;
    } finally {
      if (valid(view)) {
        dialog.removeAttribute('aria-busy');
        view.saving = false;
        for (const el of dialog.querySelectorAll('[data-project-locked]')) {
          el.disabled = false;
          delete el.dataset.projectLocked;
        }
        dialog.querySelector('[aria-invalid=true]')?.focus();
        if (!$('project-feedback').hidden) $('project-feedback').scrollIntoView({block:'nearest'});
      }
    }
    // Refresh failures must never turn a successful mutation into a repeated POST.
    if (valid(view)) done(result, view);
  }

  function submitSettings(event) {
    event.preventDefault();
    if (!active()) return;
    const name = $('project-name').value.trim();
    if (!name) return feedback('请输入项目名称。', false, $('project-name'));
    const {id, project} = current, navigation = state.navigation;
    const folderOnly = $('project-fields').hidden;
    const fields = {name, ...locations.fields()};
    const url = !id ? '/api/projects' : folderOnly ? projectPath(id) : overviewPath(id);
    const body = !id ? {...fields, coordinated:true} : folderOnly ? {name} : {...fields, revision:project.revision};
    if (!id) {
      const key = JSON.stringify(body);
      if (current.attempt?.key !== key && sameName().length &&
          !confirm(t('保留原项目，另外创建一个同名项目？'))) return;
      if (current.attempt?.key !== key) current.attempt = {key, id:crypto.randomUUID()};
      body.request_id = current.attempt.id;
    }
    if (project?.lead_id) {
      body.auto_review = $('project-review').checked;
      body.instructions = $('project-instructions').value.trim();
    }
    void save(() => api(url, {method:!id ? 'POST' : folderOnly ? 'PATCH' : 'PUT', body:JSON.stringify(body)}),
      updated => {
        reset();
        const moved = project?.lead_id && (project.host_id !== updated.host_id || project.directory !== updated.directory);
        const opened = !project?.lead_id && navigation === state.navigation && updated.lead_id;
        onSaved(updated.id, opened ? updated : null, moved ? project.lead_id : null);
      });
  }

  function submitMemory(event) {
    event.preventDefault();
    if (!active()) return;
    const {project} = current;
    const body = {
      name:project.name, revision:project.revision,
      goal:$('project-goal').value.trim(), memory:$('project-memory').value.trim(),
    };
    void save(() => api(overviewPath(project.id), {method:'PUT', body:JSON.stringify(body)}), updated => {
      current.project = updated;
      current.snapshot = snapshot(updated);
      overview();
      $('project-memory-edit').focus();
      void onSaved(project.id);
    });
  }

  function remove() {
    if (!active() || !current.id) return;
    const {project} = current;
    const warning = t(project.lead_id ? '删除后，研究目标、长期记忆、自定义指令和子任务关联将丢失。所有对话保留在聊天列表。'
      : '删除文件夹会保留所有对话，并将它们移回聊天列表。');
    const materials = project.material_revision || 0;
    const extra = materials ? '\n\n'+t('资料空间的手写记录、已保存报告和独立上传文件也会移除。请先下载需保留的资料。') : '';
    if (!confirm(`${project.name}\n\n${warning}${extra}`)) return;
    const url = `${projectPath(project.id)}?revision=${project.revision ?? 0}` +
      (materials ? '&materials='+materials : '');
    void save(() => api(url, {method:'DELETE'}), () => {
      reset();
      toast(t(project.lead_id ? '已删除项目，对话保留在聊天列表。' : '已删除文件夹，对话保留在聊天列表。'));
      onSaved(null);
    });
  }

  function afterTask() {
    const view = current;
    current.initial = 'overview';
    // Do not briefly offer stale Continue / Stop controls for the preceding turn.
    show('loading', '项目概览');
    void read();
    void refreshSessions().catch(error => {
      if (valid(view) && view.mode === 'overview') feedback(error.message, true);
    });
  }

  function submitTask(event) {
    event.preventDefault();
    if (!active()) return;
    const title = $('project-task-name').value.trim(), task = $('project-task').value.trim();
    const {id, thread, attempt} = current;
    if ((!thread && !title) || !task) return feedback('请填写子任务名称和任务要求。');
    const body = thread ? {task, thread_id:thread.id} : {title, task, ...locations.dispatch()};
    // Retry the same request after a lost receipt, without starting a second worker.
    const key = JSON.stringify(body);
    if (attempt?.key !== key) current.attempt = {key, id:crypto.randomUUID()};
    body.request_id = current.attempt.id;
    void save(() => api(threadPath(id), {method:'POST', body:JSON.stringify(body)}), afterTask);
  }

  function stop(target) {
    const thread = current.project.threads.find(item => item.id === target.dataset.stopThread);
    if (!thread || !thread.request_id || target.dataset.requestId !== thread.request_id) return;
    if (!confirm(`${thread.title}\n\n${t('停止本轮对话？工具执行结果可能需要核对。已提交的 Slurm 作业不会取消。')}`)) return;
    const url = threadPath(current.id) + '/' + encodeURIComponent(thread.id) + '/stop';
    void save(() => api(url, {method:'POST', body:JSON.stringify({request_id:thread.request_id})}), afterTask);
  }

  $('project-overview').addEventListener('click', event => {
    if (!active()) return;
    const button = event.target.closest('button');
    if (!button) return;
    if (button.id === 'project-edit') return settings();
    if (button.id === 'project-memory-edit') return memory();
    if (button.id === 'project-inbox') {
      show('mail', '线程消息');
      mail.open(current.project);
      return;
    }
    if (button.id === 'project-add-thread') return delegate();
    if (button.dataset.stopThread) return stop(button);
    if (button.dataset.continueThread) {
      const thread = current.project.threads.find(item => item.id === button.dataset.continueThread);
      if (thread) delegate(thread);
      return;
    }
    const id = button.id === 'project-main' ? current.project.lead_id : button.dataset.projectThread;
    if (id) { reset(); navigate(id); }
  });
  form.addEventListener('submit', submitSettings);
  $('project-name').addEventListener('input', () => { if (active() && !current.id) suggestExisting(); });
  existing.addEventListener('click', useExisting);
  memoryForm.addEventListener('submit', submitMemory);
  taskForm.addEventListener('submit', submitTask);
  $('project-enable').addEventListener('change', configure);
  $('delete-project').addEventListener('click', remove);
  $('project-refresh').addEventListener('click', () => current.mode === 'mail' ? mail.read() : read());
  $('project-retry').addEventListener('click', () => {
    if (!active()) return;
    if (['settings','memory'].includes(current.mode) && !confirm(t('重新加载会丢弃未保存的修改。'))) return;
    if (current.mode === 'mail') return mail.read();
    void read(current.mode === 'loading' ? current.initial : current.mode);
  });
  $('cancel-project').addEventListener('click', cancel);
  $('project-memory-cancel').addEventListener('click', cancel);
  $('project-mail-back').addEventListener('click', cancel);
  $('project-task-cancel').addEventListener('click', cancel);
  $('project-close').addEventListener('click', () => { if (active()) reset(); });
  $('project-materials-manager').addEventListener('click', () => {
    if (!active() || !current.id) return;
    const id = current.id;
    if (current.mode === 'settings' && edits !== current.initialEdit &&
        !confirm(t('打开资料空间将关闭未保存的项目设置，继续吗？'))) return;
    reset();
    void materials.open(id);
  });
  dialog.addEventListener('cancel', event => { event.preventDefault(); cancel(); });
  window.addEventListener('languagechange', () => {
    if (active()) locations.translate();
    if (active() && current.mode === 'settings') configure();
    if (active() && current.mode === 'overview') overview();
    if (active() && current.mode === 'memory') memorySource(current.project);
    if (active() && current.mode === 'mail') mail.translate();
  });
  return {
    open, reset,
    poll() {
      if (!active() || current.reading) return;
      // A cached sidebar can be older than the open dialog. Poll delivery
      // without replacing the contact list, and retry interrupted refreshes.
      if (current.mode === 'mail') return void mail.read(false, true);
      if (!current.refreshNeeded || !['overview','memory'].includes(current.mode)) return;
      if (current.mode === 'memory' && editingMemory()) return feedback(changed,true);
      void read(current.mode, {refresh:true});
    },
    sync(projects) {
      if (active() && current.mode === 'settings' && !current.id) suggestExisting();
      if (!active() || !['overview','mail','memory'].includes(current.mode)) return;
      if (current.reading === current.sequence) {
        current.refreshNeeded = true;
        return;
      }
      const project = projects.find(item => item.id === current.id);
      if (project && project.revision < current.project.revision) return;
      if (!project) {
        if (current.mode === 'memory' && editingMemory()) return feedback('项目不存在。');
        reset(); toast(t('项目不存在。'));
      } else if (current.mode === 'mail') {
        mail.contacts(project);
        void mail.read(false, true);
      } else if (current.mode === 'memory') {
        if (project.revision === current.project.revision) return;
        if (editingMemory()) return feedback(changed,true);
        void read('memory', {refresh:true});
      } else if (current.snapshot !== snapshot(project)) void read('overview', {refresh:true});
    },
  };
}
