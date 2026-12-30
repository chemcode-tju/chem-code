import {settingsHref} from "../settings/settings-dialog.mjs";
import {createWorkspaceHistory} from "./workspace-history.mjs";

const $ = id => document.getElementById(id);
export const workspaces = {
  chat: {path:"/", entry:"chat-workspace-entry", panel:"chat-panel", heading:"conversation-title"},
  research: {path:"/research", entry:"research-entry", panel:"research-page", heading:"research-heading"},
  monitor: {path:"/monitor", entry:"job-monitor-entry", panel:"queue-page", heading:"queue-heading"},
  tasks: {path:"/monitor/tasks", entry:"monitor-tasks-entry", panel:"monitor-tasks-page", heading:"monitor-tasks-heading"},
  board: {path:"/monitor/board", entry:"job-board-entry", panel:"job-board-page", heading:"job-board-heading"},
  memory: {path:"/memory", entry:"memory-entry", panel:"memory-page", heading:"memory-heading"},
};

/** Browser locations, window-local back/forward and the desktop session preference. */
export function createWorkspaceRouter({
  state, layout, locked, selectSession, newConversation, refreshHealth, pages, hasProject, onChange,
}) {
  let activeWorkspace = "chat";
  const projectWindow = new URLSearchParams(location.search).get('project_window') === '1';
  $('project-context').toggleAttribute('data-project-window', projectWindow);

  const navigationHistory = createWorkspaceHistory({
    current:() => ({workspace:activeWorkspace, session:state.sessionId, project:state.draftProject}),
    locked,
    available:({workspace, project}) => (workspace === "chat" || !$(workspaces[workspace].entry).hidden) &&
      (!project || hasProject(project)),
    async visit({workspace, session, project}) {
      setWorkspace(workspace, {navigate:true, chatSession:session, record:false});
      if (session && session !== state.sessionId) await selectSession(session);
      else if (!session && (state.sessionId || state.draftProject !== project)) {
        newConversation({restoreSavedDraft:true, projectId:project});
      }
      focusPage();
    },
  });

  function updateLinks(id) {
    $("model-status").href = settingsHref("agent", id, null, projectWindow);
    $("workspace-preferences").href = settingsHref("appearance", id, null, projectWindow);
    for (const [name, {path, entry}] of Object.entries(workspaces)) {
      if (name === "memory" && activeWorkspace === "memory") continue;
      $(entry).href = workspaceHref(path, id);
    }
  }

  function rememberSession(id) {
    updateLinks(id);
    const storageKey = sessionKey();
    // Looking at a worker in a separate window must not change the next main launch.
    if (!projectWindow) {
      try {
        if (id) localStorage.setItem(storageKey, id);
        else localStorage.removeItem(storageKey);
      } catch { /* Storage can be unavailable in a private browser. */ }
    }
    if (history.state?.workspaceSettings || location.pathname === "/memory") return;
    const url = new URL(location.href);
    if (id) url.searchParams.set("session", id);
    else url.searchParams.delete("session");
    history.replaceState(null, "", url);
  }

  function workspaceHref(path, id) {
    const params = new URLSearchParams();
    if (id) params.set("session", id);
    if (projectWindow) params.set("project_window", "1");
    return path + (params.size ? "?" + params : "");
  }

  function rememberMemoryLocation(params) {
    if (activeWorkspace !== "memory" || location.pathname !== "/memory") return;
    const locationParams = new URLSearchParams(params);
    if (projectWindow) locationParams.set("project_window", "1");
    const href = "/memory" + (locationParams.size ? "?" + locationParams : "");
    $("memory-entry").href = href;
    history.replaceState(null, "", href);
  }

  function setWorkspace(name, {navigate = false, focus = false, chatSession = state.sessionId, record = true, context} = {}) {
    layout.sidebar.close({restoreFocus:false});
    if (name === activeWorkspace) {
      if (!navigate && ["memory", "research"].includes(name)) void pages[name].enter();
      return;
    }
    const workspace = workspaces[name];
    const entry = $(workspace.entry);
    const chat = name === "chat";
    if (["monitor","board","tasks"].includes(name) && (state.auth.enabled || (entry.hidden && navigate))) return;

    pages[activeWorkspace].leave?.();
    activeWorkspace = name;
    for (const [key, view] of Object.entries(workspaces)) {
      $(view.panel).hidden = name !== key;
      $(view.entry).removeAttribute("aria-current");
    }
    entry.setAttribute("aria-current", "page");
    if (navigate) history.pushState(null, "", chat ? workspaceHref(workspace.path, chatSession) : entry.href);

    layout.sidebar.sync();
    if (record && navigate && (!chat || chatSession === state.sessionId)) navigationHistory.record();
    void pages[name].enter(context);
    onChange();
    if (focus) focusPage();
  }

  function workspaceForPath(path) {
    return Object.keys(workspaces).find(name => workspaces[name].path === path) || "chat";
  }

  async function openWorkspaceSession(session, plan = null) {
    if (state.busy) return;
    setWorkspace("chat", {navigate:true,chatSession:session});
    if (session !== state.sessionId) await selectSession(session, false, plan);
    else if (plan) await refreshHealth();
    chatHeading().focus({preventScroll:true});
  }

  function chatHeading() {
    const heading = $("chat-summary-toggle");
    return !heading.disabled && heading.getClientRects().length ? heading : $("message-input");
  }

  function focusPage() {
    const target = activeWorkspace === "chat" ? chatHeading() : $(workspaces[activeWorkspace].heading);
    target.focus({preventScroll:true});
  }

  function sessionKey() {
    return state.auth.user ? `chemistry.session.${state.auth.user.id}` : "chemistry.session";
  }

  function initialSession(entry) {
    const id = entry.searchParams.get("session");
    if (id || projectWindow || entry.searchParams.get("setup") === "compute") return id;
    try { return localStorage.getItem(sessionKey()); }
    catch { return null; }
  }

  if (projectWindow) updateLinks(null);

  function link(entry, name) {
    $(entry).addEventListener("click", event => {
      if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      setWorkspace(name, {navigate:true, focus:event.detail === 0});
    });
  }
  for (const [name, {entry}] of Object.entries(workspaces)) link(entry, name);
  link("sidebar-home", "chat");

  window.addEventListener("popstate", () => {
    if (history.state?.workspaceSettings || !$("login-screen").hidden) return;
    const workspace = workspaceForPath(location.pathname);
    setWorkspace(workspace);
    if (workspace !== "chat" || state.busy) return navigationHistory.record();
    const id = new URLSearchParams(location.search).get("session");
    if (id === state.sessionId) return navigationHistory.record();
    if (id) void selectSession(id, true);
    else newConversation({restoreSavedDraft:true});
  });

  return {
    current:() => activeWorkspace, inChat:() => activeWorkspace === "chat", focusPage, projectWindow,
    navigationHistory, setWorkspace, openWorkspaceSession, initialSession, workspaceForPath,
    rememberSession, rememberMemoryLocation,
  };
}
