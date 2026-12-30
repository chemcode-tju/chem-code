import {t} from './i18n.mjs';
import {escapeHtml} from './core.mjs';
import {createProjectDialog} from './project-dialog.mjs';
import {syncFolderCaption} from './chat-location.mjs';
import {executionLabel, projectActivity, projectChats} from './project-view.mjs';

const $ = id => document.getElementById(id);
const icon = name => `<svg class="icon" aria-hidden="true"><use href="/assets/ui-icons.svg#i-${name}"/></svg>`;
const folderIcon = '<svg class="icon project-folder-closed" aria-hidden="true"><use href="/assets/ui-icons.svg#i-folder"/></svg><svg class="icon project-folder-open" aria-hidden="true"><use href="/assets/ui-icons.svg#i-folder-open"/></svg>';

/** Project grouping is independent of the execution host and working directory. */
export function createProjectNavigation({api, state, selectSession, newConversation, refreshSessions, refreshLocation, toast, sessionButton, navigationLocked, continuation, materials}) {
  let projects = [], selected = '', accountId = null, revealed = null;
  let membership = new Map();
  let inventory = {};
  const expanded = new Set();
  const activeProject = () => membership.get(state.sessionId);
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
    // Keep project actions separate from the disclosure hit target.
    return `<div class="project-group">
      <details class="project-folder" data-project="${id}"${expanded.has(project.id) ? ' open' : ''}>
        <summary>${folderIcon}<span data-no-i18n title="${name}">${name}</span></summary>
        <div class="project-children">${enable}${projectChats(project).map(sessionButton).join('')}</div>
      </details>
      <div class="project-row-actions">
        <button type="button" data-edit-project="${id}" aria-label="${t('管理项目')}" title="${t('管理项目')}">${icon('more-vertical')}</button>
        <button type="button" data-new-in="${id}" aria-label="${t('新对话')}" title="${t('新对话')}">${icon('plus-message')}</button>
      </div>
    </div>`;
  }

  function fixedTitle(id) {
    const project = membership.get(id);
    if (!project?.lead_id) return '';
    return id === project.lead_id ? t('主对话') : project.threads?.find(thread => thread.id === id)?.title || '';
  }

  function context() {
    const project = activeProject();
    const visible = Boolean(project && !state.loading);
    syncFolderCaption(visible || Boolean(!state.sessionId && selected && projects.find(item => item.id === selected)?.lead_id));
    $('project-context').hidden = !visible;
    $('project-context-name').textContent = $('project-context-name').title = visible ? project.name : '';
    $('project-activity').textContent = visible ? projectActivity(project, state.sessionId) : '';
    const thread = visible && project.threads?.find(item => item.id === state.sessionId);
    const execution = thread && executionLabel(thread, inventory);
    $('project-execution').hidden = !execution;
    $('project-execution').textContent = $('project-execution').title = execution || '';
    const isLead = visible && state.sessionId === project.lead_id;
    continuation?.context(visible && project.lead_id ? project : null, isLead);
    $('project-return').hidden = !project?.lead_id || isLead;
    $('project-delegate').hidden = !isLead;
    const title = fixedTitle(state.sessionId);
    if (title) $('conversation-title').textContent = title;
    if (!state.sessionId && selected) {
      const name = projects.find(item => item.id === selected)?.name;
      if (name) $('conversation-title').textContent = `${name} / ${t('新对话')}`;
    }
    $('message-input').placeholder = t(isLead ? '向主对话更新进展或分派任务…' : '输入研究问题…');
  }

  function render() {
    selected = state.sessionId ? activeProject()?.id || '' : state.draftProject || '';
    // The initial session and sidebar list can arrive in either order.
    const key = JSON.stringify([state.sessionId, selected]);
    if (key !== revealed) {
      if (selected) expanded.add(selected);
      revealed = key;
    }
    const list = $('project-list');
    const focus = list.contains(document.activeElement) ? document.activeElement : null;
    const selector = focus?.matches('summary') ? `[data-project="${CSS.escape(focus.parentElement.dataset.project)}"] > summary`
      : ['data-session','data-edit-project','data-new-in','data-enable-project'].map(attr => focus?.hasAttribute(attr)
        ? `[${attr}="${CSS.escape(focus.getAttribute(attr))}"]` : '').join('');
    list.innerHTML = projects.map(folder).join('');
    if (selector) list.querySelector(selector)?.focus({preventScroll:true});
    context();
  }

  function reset() {
    projects = [];
    inventory = {};
    membership.clear();
    selected = '';
    expanded.clear();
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
  $('project-list').addEventListener('toggle', event => {
    if (!event.target.isConnected) return;
    const id = event.target.dataset.project;
    if (id) event.target.open ? expanded.add(id) : expanded.delete(id);
  }, true);
  $('project-list').addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    const data = button.dataset;
    if (data.session) return navigate(data.session);
    if (data.editProject) return dialog.open(data.editProject, 'settings');
    if (data.enableProject) return dialog.open(data.enableProject, 'activate');
    if (data.newIn && !navigationLocked()) {
      expanded.add(data.newIn);
      newConversation({projectId:data.newIn, restoreSavedDraft:true});
    }
  });
  $('project-open').addEventListener('click', () => {
    const project = activeProject();
    if (project) dialog.open(project.id);
  });
  $('project-materials').addEventListener('click', () => {
    const project = activeProject();
    if (project) void materials.open(project.id);
  });
  $('project-delegate').addEventListener('click', () => {
    const project = activeProject();
    if (project?.lead_id) dialog.open(project.id, 'task');
  });
  $('project-return').addEventListener('click', () => {
    const project = activeProject();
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
    accept, render, reset, assign, fixedTitle, context, poll:dialog.poll,
    get ready() { return accountId !== null; },
    get current() { return activeProject(); },
    get choices() { return projects.map(({id, name}) => ({id, name})); },
    hosts(locations) {
      inventory = state.auth.enabled ? {} : locations;
      if (activeProject()?.lead_id) context();
    },
    includes(id) { return membership.has(id); },
  };
}
