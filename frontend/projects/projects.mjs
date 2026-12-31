import {t} from '../components/i18n.mjs';
import {escapeHtml} from '../components/core.mjs';
import {createProjectDialog} from './project-dialog.mjs';
import {renderList} from '../workspace/session-list.mjs';
import {createCascadeMenu} from '../components/agent-menu.mjs';
import {fileIcon as icon} from '../workspace/files/file-actions.mjs';
import {projectActivity, projectChats} from './project-view.mjs';

const $ = id => document.getElementById(id);
/** Project grouping is independent of the execution host and working directory. */
export function createProjectNavigation({api, state, selectSession, newConversation, refreshSessions, refreshLocation, toast, sessionButton, navigationLocked, continuation, materials}) {
  let projects = [], selected = '', accountId = null, revealed = null;
  let membership = new Map();
  let inventory = {};
  const expanded = new Set();
  const actions = createCascadeMenu($('new-project'), 'project-menu', 'start');
  const folderKey = () => 'chemistry.openProjects.' + accountId;
  function rememberFolders() {
    try { localStorage.setItem(folderKey(), JSON.stringify([...expanded])); }
    catch { /* Preserve the in-memory selection. */ }
  }
  const activeProject = () => membership.get(state.sessionId);
  const shownProject = () => state.sessionId ? activeProject() :
    state.draftProject && projects.find(item => item.id === state.draftProject);
  const dialog = createProjectDialog({api, state, refreshSessions, navigate, toast, onSaved, materials,
    projects: () => projects});

  function navigate(id) {
    if (navigationLocked()) return toast(t('对话正在处理请求，请稍后打开。'));
    void selectSession(id);
  }

  async function onSaved(id, opened, moved) {
    const version = state.accountVersion;
    if (id) expanded.add(id);
    if (opened) {
      // The mutation already returned an authoritative lead. Never leave the
      // old composer editable while waiting for a potentially slow sidebar.
      const {name,lead_id,revision,sessions,threads} = opened;
      const summary = {id,name,lead_id,revision,sessions,threads};
      accept([...projects.filter(item => item.id !== id), summary]);
      navigate(lead_id);
    }
    try {
      await Promise.all([refreshSessions(), moved && moved === state.sessionId && refreshLocation(moved)]);
    }
    catch (error) { if (version === state.accountVersion) toast(t(error.message)); }
  }

  function folder(project) {
    const id = escapeHtml(project.id), name = escapeHtml(project.name);
    const enable = project.lead_id ? '' :
      `<button class="quiet-button project-activate" type="button" data-enable-project="${id}">${t('启用主对话')}</button>`;
    const open = expanded.has(project.id);
    const caption = t(open ? '折叠项目' : '展开项目');
    const home = t(project.lead_id ? '打开主对话' : '管理项目');
    const waiting = project.threads?.some(item => item.pending_approval || ['waiting','failed','uncertain'].includes(item.status));
    const dot = waiting ? `<i class="project-dot" role="img" aria-label="${t('需处理')}"></i>` : '';
    const chosen = project.id === selected && !$('chat-panel').hidden;
    return `<div class="project-group" data-project="${id}"${chosen ? ' data-current' : ''}>
      <div class="project-heading">
        <button type="button" class="icon-button" data-project-fold="${id}" aria-expanded="${open}"
          aria-controls="project-members-${id}" aria-label="${caption} · ${name}" title="${caption}">
          ${icon(open ? 'folder-open' : 'folder')}${icon(open ? 'chevron-down' : 'chevron')}
        </button>
        <button class="project-home" data-project-home="${id}" type="button" title="${home} · ${name}">
          <span data-no-i18n>${name}</span>${dot}
        </button>
        <div class="project-row-actions">
          <button class="icon-button" type="button" data-edit-project="${id}" aria-haspopup="menu" aria-expanded="false" aria-label="${t('管理项目')}" title="${t('管理项目')}">${icon('more')}</button>
          <button class="icon-button" type="button" data-new-in="${id}" aria-label="${t('新建项目对话')}" title="${t('新建项目对话')}">${icon('plus-message')}</button>
        </div>
      </div>
      <div class="project-children" id="project-members-${id}"${open ? '' : ' hidden'}>
        ${enable}${open ? projectChats(project).map(item => sessionButton(item)).join('') : ''}
      </div>
    </div>`;
  }

  function showProjectMenu(project, anchor) {
    if (anchor.getAttribute('aria-expanded') === 'true') return actions.close(true);
    const item = (label, icon, run, disabled = false) => ({
      label:t(label), icon, command:true, disabled, action() { actions.close(true); run(); },
    });
    const {id, lead_id:lead} = project;
    actions.open(t('项目'), [
      lead ? item('打开主对话', 'chat', () => navigate(lead), navigationLocked())
        : item('启用主对话', 'chat', () => dialog.open(id, 'activate'), navigationLocked()),
      item('新建项目对话', 'plus-message', () => newConversation({projectId:id}), navigationLocked()),
      ...(lead ? [
        item('新建子任务', 'branch-plus', () => dialog.open(id, 'task'), navigationLocked()),
        item('管理子任务', 'panel', () => dialog.open(id)),
        item('项目记忆', 'memory', () => dialog.open(id, 'memory')),
      ] : []),
      item('资料空间', 'library', () => void materials.open(id)),
      item('项目设置', 'settings', () => dialog.open(id, 'settings')),
    ], anchor);
  }

  function fixedTitle(id) {
    const project = membership.get(id);
    if (!project?.lead_id) return '';
    return id === project.lead_id ? t('主对话') : project.threads?.find(thread => thread.id === id)?.title || '';
  }

  function context() {
    const project = shownProject();
    const visible = Boolean(project && !state.loading);
    $('project-context').hidden = !visible;
    $('project-open').hidden = !visible;
    $('project-context-name').textContent = $('project-context-name').title = visible ? project.name : '';
    const activity = visible ? projectActivity(project, state.sessionId) : '';
    $('project-activity').textContent = activity;
    $('project-open').title = [t('项目菜单'),visible && project.name,activity].filter(Boolean).join(' · ');
    $('project-open').setAttribute('aria-label', $('project-open').title);
    const isLead = visible && Boolean(project.lead_id) && state.sessionId === project.lead_id;
    $('welcome-title').textContent = t(isLead ? '从哪里开始研究？' : '今天想研究什么？');
    continuation?.context(visible && state.sessionId && project.lead_id ? project : null, isLead);
    $('project-return').hidden = !project?.lead_id || isLead;
    $('project-delegate').hidden = !isLead;
    const title = fixedTitle(state.sessionId);
    if (title) $('conversation-title').textContent = title;
    if (!state.sessionId && selected) $('conversation-title').textContent = t('新对话');
    $('message-input').placeholder = t(isLead ? '向主对话更新进展或分派任务…' : '输入研究问题…');
  }

  // History may paint before the project list. Only name links owned by this project.
  function syncReportLinks() {
    const rows = $("conversation").querySelectorAll("[data-project-thread]");
    if (!rows.length) return;
    const threads = new Map(activeProject()?.threads?.map(item => [item.id, item.title]));
    for (const button of rows) {
      const name = threads.get(button.dataset.projectThread);
      const label = name || t("子任务");
      const hint = [t("查看子任务"),name].filter(Boolean).join(" · ");
      const caption = button.querySelector("span");
      if (caption && caption.textContent !== label) caption.textContent = label;
      if (button.title !== hint) {
        button.title = hint;
        button.setAttribute("aria-label",hint);
      }
    }
  }

  function render() {
    selected = state.sessionId ? activeProject()?.id || '' : state.draftProject || '';
    // The initial session and sidebar list can arrive in either order.
    const key = JSON.stringify([state.sessionId, selected]);
    if (key !== revealed) {
      if (selected) expanded.add(selected);
      revealed = key;
    }
    const empty = accountId === null ? "" :
      `<button type="button" class="load-more" data-create-project>${icon('plus')}${t('新建项目')}</button>`;
    renderList($("project-list"), projects.map(folder).join("") || empty);
    syncReportLinks();
    context();
  }

  function reset() {
    projects = [];
    inventory = {};
    membership.clear();
    selected = '';
    expanded.clear();
    actions.close();
    accountId = revealed = null;
    dialog.reset();
    materials?.reset();
    render();
  }

  function accept(data) {
    const id = state.auth.user?.id || 'local';
    if (accountId !== id) {
      if (accountId !== null) reset();
      accountId = id;
      try {
        const saved = JSON.parse(localStorage.getItem(folderKey()));
        if (Array.isArray(saved)) for (const project of saved) {
          if (data.some(row => row.id === project)) expanded.add(project);
        }
      } catch { /* Optional view preference. */ }
    }
    const previous = activeProject();
    projects = data;
    membership = new Map(projects.flatMap(project => projectChats(project).map(chat => [chat.id, project])));
    if (previous?.lead_id && !activeProject()) {
      const session = previous.sessions.find(item => item.id === state.sessionId);
      if (session) $('conversation-title').textContent = session.title;
    }
    dialog.sync(projects);
  }

  $('new-project').addEventListener('click', () => dialog.open());
  $('project-list').addEventListener('contextmenu', event => {
    const anchor = event.target.closest('.project-heading')?.querySelector('[data-edit-project]');
    if (!anchor) return;
    event.preventDefault();
    anchor.click();
  });
  $('project-list').addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    const data = button.dataset;
    if (button.hasAttribute('data-create-project') && !navigationLocked()) return dialog.open();
    if (data.projectFold) {
      if (!expanded.delete(data.projectFold)) expanded.add(data.projectFold);
      rememberFolders();
      return render();
    }
    if (data.editProject || data.projectHome) {
      const project = projects.find(item => item.id === (data.editProject || data.projectHome));
      if (!project) return;
      if (data.editProject) return showProjectMenu(project, button);
      if (!project.lead_id) return dialog.open(project.id, 'settings');
      expanded.add(project.id);
      rememberFolders();
      render();
      return navigate(project.lead_id);
    }
    if (data.enableProject) return dialog.open(data.enableProject, 'activate');
    if (data.newIn && !navigationLocked()) {
      expanded.add(data.newIn);
      newConversation({projectId:data.newIn, restoreSavedDraft:true});
    }
  });
  $('project-open').addEventListener('click', () => {
    const project = shownProject();
    if (project) showProjectMenu(project, $('project-open'));
  });
  $('project-materials').addEventListener('click', () => {
    const project = shownProject();
    if (project) void materials.open(project.id);
  });
  $('project-delegate').addEventListener('click', () => {
    const project = shownProject();
    if (project?.lead_id) dialog.open(project.id, 'task');
  });
  $('project-return').addEventListener('click', () => {
    const project = shownProject();
    if (project?.lead_id) navigate(project.lead_id);
  });
  $('conversation').addEventListener('click', event => {
    const id = event.target.closest('[data-project-thread]')?.dataset.projectThread;
    if (id) navigate(id);
  });
  async function assign(sessionId, projectId) {
    const version = state.accountVersion;
    await api(`/api/projects/sessions/${encodeURIComponent(sessionId)}`, {method:'PUT', body:JSON.stringify({project_id:projectId || null})});
    if (projectId && version === state.accountVersion) expanded.add(projectId);
  }
  return {
    accept, render, reset, assign, fixedTitle, context, syncReportLinks, poll:dialog.poll,
    get ready() { return accountId !== null; },
    get inventory() { return inventory; },
    get current() { return activeProject(); },
    forChat(id) { return id ? membership.get(id) : shownProject(); },
    get chats() {
      return projects.flatMap(project => projectChats(project).map(chat => ({
        ...chat, projectId:project.id, projectName:project.name,
      })));
    },
    open:(id, mode, threadId) => dialog.open(id, mode, threadId),
    async move(sessionId, projectId) {
      const account = state.accountVersion;
      await assign(sessionId, projectId);
      if (account === state.accountVersion) await onSaved(projectId, null, sessionId);
    },
    get choices() { return projects.map(({id, name}) => ({id, name})); },
    hosts(locations) {
      inventory = state.auth.enabled ? {} : locations;
      if (activeProject()?.lead_id) context();
    },
    includes(id) { return membership.has(id); },
  };
}
