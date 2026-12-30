import {t} from "../components/i18n.mjs";

const $ = id => document.getElementById(id);
const pageSize = 50;

/** Refresh the visible pages and project list together. Ignore superseded responses. */
export function createSessionFeed({state, api, read, toast, projects, render, accept, refreshAttention, loadExtra}) {
  const titledSessions = new Set();
  async function title(id, session, turns) {
    if (!session.title_pending || titledSessions.has(id) || projects.fixedTitle(id)) return;
    if (!turns.some(turn => !turn.event && turn.answer)) return;
    titledSessions.add(id);
    const version=state.accountVersion;
    try {
      const result=await api("/sessions/"+id+"/title",{method:"POST"});
      if (version!==state.accountVersion) return;
      if (state.sessionId===id) $("conversation-title").textContent=projects.fixedTitle(id) || result.title;
      await refresh();
    } catch { if (version === state.accountVersion) titledSessions.delete(id); }
  }

  let runningSessions = new Set();
  let desktopBuild = null;
  let sidebarVersion = null, pollingAccount = null, sessionRequest = 0, sidebarLoading = false;

  async function poll() {
    if (state.accessPending || document.hidden || (state.auth.enabled && !state.auth.user) || state.loading || sidebarLoading) return;
    const account = state.accountVersion;
    if (pollingAccount === account) return;
    pollingAccount = account;
    try {
      const data = await read("/api/chat/activity");
      if (account !== state.accountVersion || state.loading || sidebarLoading) return;
      // Never reload a tab with unsaved form data or resubmit a pending request.
      if (data.desktop_build && desktopBuild && data.desktop_build !== desktopBuild) {
        toast(t("Chem Code 已更新。请保存当前编辑，然后重新加载窗口。"));
      }
      if (data.desktop_build) desktopBuild = data.desktop_build;
      if (sidebarVersion === data.version && projects.ready) {
        await projects.poll();
        return;
      }
      runningSessions = new Set(data.running);
      // A restart may restore the chat before the first project list is available.
      if (sidebarVersion === null && projects.ready) {
        render();
      } else if (!await refresh(false, true)) return;
      sidebarVersion = data.version;
    } catch { /* Preserve the last known list while the local service is restarting. */ }
    finally { if (pollingAccount === account) pollingAccount = null; }
  }
  setInterval(poll, 3000);
  window.addEventListener("focus", poll);
  document.addEventListener("visibilitychange", poll);

  async function refresh(append = false, background = false) {
    const accountVersion = state.accountVersion, request = ++sessionRequest;
    const offset = append ? state.sessions.length : 0;
    const pages = background ? Math.max(1, Math.ceil(state.sessions.length / pageSize)) : 1;
    sidebarLoading = true;
    const [parts, projectList] = await Promise.all([
      Promise.all(Array.from({length:pages}, (_, i) => read(`/sessions?limit=${pageSize}&offset=${offset + i * pageSize}`))),
      read("/api/projects"),
    ]).finally(() => { if (request === sessionRequest) sidebarLoading = false; });
    if (accountVersion !== state.accountVersion || request !== sessionRequest) return false;
    const sessions = parts.flat();
    projects.accept(projectList);
    accept(projectList);
    const merged = append ? [...state.sessions, ...sessions] : sessions;
    state.sessions = Array.from(new Map(merged.map(item => [item.id, item])).values());
    state.hasMore = parts.at(-1).length === pageSize;
    void refreshAttention();
    render();
    void loadExtra();
    if (!background) void poll();
    return true;
  }

  function reset() {
    sessionRequest++;
    sidebarVersion = pollingAccount = null;
    sidebarLoading = false;
    runningSessions.clear();
    titledSessions.clear();
  }

  return {poll, refresh, title, reset, get running() { return runningSessions; }};
}
