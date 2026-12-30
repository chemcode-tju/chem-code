import {createSessionActions, filters} from "./session-actions.mjs";
import {isUnread, relativeTime, renderList, sessionPreferences, sessionRow, sortSessions, updateSeen} from "./session-list.mjs";
import {t} from "../components/i18n.mjs";
import {escapeHtml as esc} from "../components/core.mjs";

const $ = id => document.getElementById(id);
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const fallback = label => `<p class="sidebar-empty">${esc(t(label))}</p>`;

export function createSessionSidebar({api, read, state, projects, toast, locked, running, activate,
  inChat, refresh, render, openWindow, showSummary}) {
  const sidebar = $("sidebar-scroll");
  let view = null;
  let account = -1;
  let filter = "all";
  let selected = null;
  let lookup = new Map();
  let extra = new Map();
  let request = 0;
  const drafts = new Map();
  const owner = () => state.auth.user?.id || "local";
  const draftPrefix = () => `chemistry.draft.${owner()}.`;

  function preferences() {
    if (account !== state.accountVersion || !view) {
      view = sessionPreferences(owner());
      account = state.accountVersion;
    }
    return view;
  }
  function change(mutate) {
    mutate();
    if (!preferences().save()) toast(t("本机存储不可用，本次偏好只保留到窗口关闭。"));
    render();
  }
  function setRead(item, read) {
    change(() => {
      if (!read) view.unread.add(item.id);
      else {
        view.unread.delete(item.id);
        if (item.updated_at) view.seen.set(item.id, item.updated_at);
      }
    });
  }
  function hasDraft(id) {
    if (!drafts.has(id)) {
      let exists = false;
      try {
        const saved = JSON.parse(localStorage.getItem(draftPrefix() + id) || "{}");
        exists = Boolean(saved.text?.trim() || saved.pending);
      } catch { /* No available local draft. */ }
      drafts.set(id, exists);
    }
    return drafts.get(id);
  }
  function isRunning(item) {
    return running().has(item.id) || item.status === "running";
  }
  function matches(item) {
    if (view.archived.has(item.id) && !item.role) return filter === "archived";
    if (filter === "all") return true;
    if (filter === "unread") return isUnread(view, item);
    if (filter === "running") return isRunning(item);
    return filter === "drafts" && hasDraft(item.id);
  }
  function row(item, showProject = false) {
    if (!item) return "";
    preferences();
    if (!matches(item)) return "";
    return sessionRow(item, {
      active:inChat() && item.id === state.sessionId, running:isRunning(item), unread:isUnread(view, item),
      draft:hasDraft(item.id), showTime:view.showTime, pin:showProject,
    });
  }
  function onFilter(value) {
    filter = value;
    render();
    void loadExtra();
    if (value !== "all") $("reset-session-filter").scrollIntoView({block:"nearest"});
  }
  function current() { return lookup.get(state.sessionId); }
  const actions = createSessionActions({
    api, state, projects, toast, refresh, current, change, preferences, locked,
    filter:() => filter, onFilter, isUnread:item => isUnread(view, item), setRead, openWindow, showSummary,
  });

  // The regular list is paginated. Resolve just the missing IDs, with the same
  // ownership checks as the regular endpoint. Never load transcripts here.
  async function loadExtra() {
    const token = ++request;
    const prefs = preferences();
    if (!state.hasMore) {
      if (extra.size) { extra.clear(); render(); }
      return;
    }
    const known = new Set([...state.sessions.map(item => item.id), ...projects.chats.map(item => item.id)]);
    const wanted = new Set([...prefs.pinned, ...running(), state.sessionId]);
    if (filter === "archived") for (const id of prefs.archived) wanted.add(id);
    if (filter === "unread") for (const id of prefs.unread) wanted.add(id);
    if (filter === "drafts") {
      const prefix = draftPrefix();
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (key?.startsWith(prefix) && hasDraft(key.slice(prefix.length))) wanted.add(key.slice(prefix.length));
        }
      } catch { /* The current page still works. */ }
    }
    const ids = [...wanted].filter(id => id && uuid.test(id) && !known.has(id));
    if (!ids.length && !extra.size) return;
    const resolved = new Map();
    try {
      for (let i = 0; i < ids.length; i += 80) {
        const batch = ids.slice(i, i + 80);
        const params = new URLSearchParams({limit:80});
        for (const id of batch) params.append("ids", id);
        const rows = await read("/sessions?" + params);
        if (token !== request || prefs !== view) return;
        for (const item of rows) if (batch.includes(item.id)) resolved.set(item.id, item);
      }
      extra = resolved;
      render();
    } catch (error) {
      if (token === request && filter !== "all") toast(t(error.message));
    }
  }

  function update() {
    const prefs = preferences();
    const active = inChat() && !state.loading && !state.recovering ? state.sessionId : null;
    lookup = new Map(extra);
    for (const item of state.sessions) lookup.set(item.id, item);
    for (const item of projects.chats) lookup.set(item.id, {...lookup.get(item.id), ...item});
    const visible = !document.hidden && document.hasFocus() ? active : null;
    updateSeen(prefs, lookup.values(), visible, selected !== visible);
    selected = visible;

    const filtered = filter !== "all";
    const pins = [...view.pinned].map(id => row(lookup.get(id), true)).join("");
    const latest = [...lookup.values()].filter(item => (filtered || (!item.projectId && !view.pinned.has(item.id))) &&
      (filtered || !extra.has(item.id) || item.id === active) && matches(item));
    sortSessions(latest, view.sort);
    const reset = $("reset-session-filter");
    reset.hidden = !filtered;
    reset.querySelector("span").textContent = t(filters.find(([value]) => value === filter)[1]);
    $("session-options").toggleAttribute("data-filtered", filtered);
    $("project-group").hidden = filtered;
    $("pinned-group").hidden = filtered || !pins;
    $("recent-group").querySelector(".history-heading").hidden = filtered;
    $("load-more").hidden = !state.hasMore || ["archived","running","drafts"].includes(filter);
    for (const toggle of sidebar.querySelectorAll("[data-section]")) {
      const expanded = filtered || !view.collapsed.has(toggle.dataset.section);
      toggle.setAttribute("aria-expanded", String(expanded));
      $(toggle.getAttribute("aria-controls")).hidden = !expanded;
    }
    renderList($("pinned-list"), pins);
    renderList($("session-list"), latest.map(item => row(item, filtered)).join("") ||
      fallback(filtered ? "没有匹配的对话" : "暂无对话"));
  }

  function focusSession(id) {
    const item = lookup.get(id);
    if (!item || locked()) return;
    if (isUnread(view, item)) setRead(item, true);
    void activate(id);
  }
  sidebar.addEventListener("click", event => {
    const target = event.target.closest("button");
    if (!target) return;
    const {section, sessionActions, session} = target.dataset;
    if (section) return change(() => {
      if (!view.collapsed.delete(section)) view.collapsed.add(section);
    });
    if (sessionActions && lookup.has(sessionActions)) return actions.showMenu(lookup.get(sessionActions), target);
    if (session) focusSession(session);
  });
  sidebar.addEventListener("contextmenu", event => {
    const anchor = event.target.closest(".session-row")?.querySelector("[data-session-actions]");
    const item = anchor && lookup.get(anchor.dataset.sessionActions);
    if (!item) return;
    event.preventDefault();
    actions.showMenu(item, anchor);
  });
  sidebar.addEventListener("keydown", event => {
    const button = event.target.closest("button[data-session]");
    if (!button || !(event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) return;
    event.preventDefault();
    button.nextElementSibling.click();
  });
  $("reset-session-filter").addEventListener("click", () => {
    onFilter("all");
    $("session-options").focus({preventScroll:true});
  });
  function refreshTimes() {
    if (document.hidden || $("sidebar-content").hidden) return;
    for (const time of sidebar.querySelectorAll(".session-button time")) {
      const text = relativeTime(time.dateTime);
      if (time.textContent !== text) time.textContent = text;
    }
  }
  setInterval(refreshTimes, 60000);
  window.addEventListener("focus", () => {
    if (view && !state.loading && !document.hidden) render();
  });
  window.addEventListener("storage", event => {
    if (!view || account !== state.accountVersion) return;
    if (event.key === view.name) {
      view = sessionPreferences(owner());
      render();
      void loadExtra();
    } else if (event.key?.startsWith(draftPrefix())) {
      drafts.delete(event.key.slice(draftPrefix().length));
      render();
    }
  });

  return {
    update, loadExtra, run:actions.run, onFilter, current,
    projectRow:item => row(lookup.get(item.id) || item),
    draftChanged:id => drafts.delete(id),
    selectIndex(index) {
      const ids = [...new Set([...sidebar.querySelectorAll("[data-session]")].filter(button =>
        !sidebar.contains(button.closest("[hidden], details:not([open])"))).map(button => button.dataset.session))];
      if (ids[index]) focusSession(ids[index]);
    },
    reset() {
      actions.reset();
      view = null;
      request++;
      filter = "all";
      drafts.clear();
      extra.clear();
      lookup.clear();
      selected = null;
      renderList($("session-list"), "");
      renderList($("pinned-list"), "");
    },
  };
}
