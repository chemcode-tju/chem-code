import {t} from "../components/i18n.mjs";
import {materialSnapshot, projectContacts, projectSnapshot, threadGroup} from "./project-view.mjs";
import {spaceIndex} from "./project-space-data.mjs";
import {deskError, deskNote, projectFiles, projectResources, projectWatches, threadDetails, threadGroups} from "./project-desk-view.mjs";

const $ = id => document.getElementById(id);
const el = suffix => $("desk-" + suffix);
const panelOpen = () => document.body.classList.contains("inspector-open") && !$("inspector-panel-project").hidden;

/** A glanceable view over existing project data. No new scheduler polls or task actions. */
export function createProjectDesk({api, state, projects, inspector, continuation, materials,
  navigate, close, locked, onVisibility}) {
  const root = $("inspector-panel-project");
  const toggle = $("project-pane-toggle");
  const scroll = el("scroll");
  const search = el("search");
  const tabs = [...$("project-desk-tabs").querySelectorAll("[data-desk-tab]")];
  const views = new Map();
  const requests = new Map();
  const markup = new Map();
  let project = null, signature = "", tab = "threads", selected = "";
  let monitor = {}, visible = false, previousTop = 0;
  let materialsVersion = "";
  const narrow = matchMedia("(max-width:687px)");
  const backToChat = root.querySelector('[data-desk="close"]');

  function replace(target, html) {
    if (markup.get(target) === html) return;
    const before = target.contains(document.activeElement) && document.activeElement;
    const disclosures = new Set([...target.querySelectorAll("details[open]")].map(node => node.dataset.sectionId));
    target.innerHTML = html;
    markup.set(target, html);
    for (const details of target.querySelectorAll("details")) details.open = disclosures.has(details.dataset.sectionId);
    if (!before) return;
    const focus = [...target.querySelectorAll("button,a,summary")].find(button =>
      button.tagName === before.tagName && button.dataset.desk === before.dataset.desk && button.dataset.id === before.dataset.id);
    (focus || el("tab-" + tab)).focus({preventScroll:true});
  }

  function invalidate(key, keepVisible = false) {
    requests.get(key)?.abort();
    requests.delete(key);
    const previous = views.get(key);
    if (keepVisible && previous?.index) previous.outdated = true;
    else views.delete(key);
  }

  function syncMaterials() {
    if (!project) return false;
    const next = materialSnapshot(project, monitor.data);
    if (next === materialsVersion) return false;
    materialsVersion = next;
    invalidate("space", true);
    return true;
  }

  function reset() {
    for (const key of ["overview","space"]) invalidate(key);
    project = null;
    signature = materialsVersion = selected = search.value = "";
    previousTop = scroll.scrollTop = 0;
    tab = "threads";
    for (const target of markup.keys()) target.replaceChildren();
    markup.clear();
    el("name").textContent = el("thread-count").textContent = "";
    if (visible) {
      visible = false;
      document.body.removeAttribute("data-project-pane");
      onVisibility();
    }
    toggle.removeAttribute("data-attention");
    toggle.setAttribute("aria-expanded","false");
  }

  async function read(key) {
    if (!project || requests.has(key) || (views.has(key) && !views.get(key).outdated)) return;
    const id = project.id;
    const account = state.accountVersion;
    const controller = new AbortController();
    requests.set(key, controller);
    const current = () => account === state.accountVersion && project?.id === id && requests.get(key) === controller;
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
      const result = await api(`/api/projects/${encodeURIComponent(id)}/${key}`, {
        cache:"no-store", signal:controller.signal,
      });
      if (!current()) return;
      const matching = key === "space" ? result?.project?.id === id && Array.isArray(result.items) &&
        Array.isArray(result.sessions) && Array.isArray(result.pins) : result?.id === id && Array.isArray(result.threads);
      if (!matching) throw Error("响应不完整，请重试。");
      views.set(key, key === "space" ? {index:spaceIndex(result),truncated:result.truncated} : {detail:result});
    } catch (error) {
      if (current()) views.set(key, {error:controller.signal.aborted ? "读取超时，请重试。" : error.message});
    } finally {
      clearTimeout(timeout);
      if (current()) { requests.delete(key); draw(); }
    }
  }

  function renderThreads() {
    const count = project.threads.length;
    el("thread-list").hidden = Boolean(selected);
    el("detail").hidden = !selected;
    el("search-label").hidden = Boolean(selected) || (count < 6 && !search.value);
    if (!selected) {
      replace(el("thread-list"), threadGroups(project, state.sessionId, search.value, projects.inventory));
      return;
    }
    void read("overview");
    const info = views.get("overview");
    const item = info?.detail?.threads.find(thread => thread.id === selected);
    replace(el("thread-detail"), !info ? deskNote("正在读取任务详情…") :
      info.error ? deskError(info.error) : threadDetails(item, projects.inventory));
  }

  function renderMaterials() {
    void read("overview");
    void read("space");
    const overview = views.get("overview"), space = views.get("space");
    replace(el("resources"), !overview ? deskNote("正在读取项目信息…") :
      overview.error ? deskError(overview.error) : projectResources(overview.detail, projects.inventory));
    replace(el("files"), !space ? deskNote("正在读取项目资料…") :
      space.error ? deskError(space.error) : projectFiles(space.index, space.truncated));
  }

  function draw() {
    if (!project || !visible || document.hidden) return;
    if (tab === "watch" && !monitor.supported) tab = "threads";
    for (const button of tabs) {
      const active = button.dataset.deskTab === tab;
      button.setAttribute("aria-selected",String(active));
      button.tabIndex = active ? 0 : -1;
      $(button.getAttribute("aria-controls")).hidden = !active;
    }
    el("thread-count").textContent = project.threads.length || "";
    el("new-task").hidden = tab !== "threads" || Boolean(selected) || !project.threads.length;
    el("file-actions").hidden = tab !== "materials";
    el("footer").querySelector('[data-desk="mail"]').hidden =
      !project.threads.length || !projectContacts(project).has(state.sessionId);
    if (tab === "threads") renderThreads();
    if (tab === "materials") renderMaterials();
    if (tab === "watch") replace(el("watches"), projectWatches(monitor.data, project.id, monitor.stale));
  }

  function changeTab(next, focus = false) {
    const button = tabs.find(item => item.dataset.deskTab === next && !item.hidden);
    if (!button) return;
    if (tab !== next) scroll.scrollTop = 0;
    tab = next;
    draw();
    if (focus) button.focus({preventScroll:true});
  }

  function visibility() {
    const open = panelOpen() && Boolean(project);
    toggle.setAttribute("aria-expanded",String(open));
    if (visible === open) return;
    visible = open;
    document.body.toggleAttribute("data-project-pane", open);
    onVisibility();
    if (visible) {
      draw();
      if (narrow.matches && !root.contains(document.activeElement)) backToChat.focus({preventScroll:true});
    }
  }

  function sync() {
    if (!projects.ready || state.loading) return;
    const current = projects.current;
    const supported = Boolean(current?.lead_id);
    inspector.setAvailable("project", supported);
    toggle.hidden = !supported;
    if (project && (!supported || current.id !== project.id)) reset();
    if (!supported) { visibility(); return; }
    project = current;
    el("name").textContent = project.name;
    const key = projectSnapshot(current);
    if (key !== signature) {
      signature = key;
      invalidate("overview");
      invalidate("space");
    }
    syncMaterials();
    const attention = project.threads.filter(item => threadGroup(item) === "attention").length;
    toggle.toggleAttribute("data-attention", Boolean(attention));
    toggle.title = [t("项目概览"), attention && t(`${attention} 项需处理`)].filter(Boolean).join(" · ");
    toggle.setAttribute("aria-label",toggle.title);
    visibility();
    draw();
  }

  function open(page, {focus = true, persist = true} = {}) {
    if (!project) return;
    if (page) tab = page;
    inspector.select("project", {focus:false, persist});
    visibility();
    draw();
    if (focus) (narrow.matches ? backToChat : el("tab-" + tab)).focus({preventScroll:true});
  }

  function showThread(id) {
    if (!project?.threads.some(thread => thread.id === id)) return;
    previousTop = scroll.scrollTop;
    selected = id;
    changeTab("threads");
    scroll.scrollTop = 0;
    root.querySelector('[data-desk="back"]').focus({preventScroll:true});
  }

  function back() {
    const id = selected;
    selected = "";
    draw();
    scroll.scrollTop = previousTop;
    const previous = [...el("thread-list").querySelectorAll("[data-id]")].find(button => button.dataset.id === id);
    (previous || el("tab-threads")).focus({preventScroll:true});
  }

  function reload() {
    invalidate("overview");
    invalidate("space");
    draw();
  }

  function perform(action, id) {
    if (!project) return;
    const projectId = project.id;
    if (action === "close") return close();
    if (action === "peek") return showThread(id);
    if (action === "back") return back();
    if (action === "reload") return reload();
    if (action === "chat") {
      if (locked() || (!projectContacts(project).has(id) && !project.sessions.some(chat => chat.id === id))) return;
      if (narrow.matches) close();
      if (state.sessionId === id) return;
      return void navigate(id);
    }
    if (["settings","memory","mail","task"].includes(action)) return projects.open(projectId, action);
    if (action === "continue") return projects.open(projectId, "task", id);
    if (action === "space") return void materials.open(projectId);
    if (action === "category") return void materials.open(projectId,null,null,{category:id});
    if (action === "file") {
      const item = views.get("space")?.index?.byId.get(id);
      if (item) void materials.open(projectId,null,null,{category:item.kind, itemId:id});
    }
    if (action === "watch") continuation.openProject();
    if (action === "watches") continuation.openProject(id);
    if (action === "batch") {
      const batch = monitor.data?.batches?.find(row => row.project_id === projectId && row.id === id);
      if (batch) void materials.open(projectId,null,{key:batch.id,host:batch.host,job_id:batch.title,
        report_id:batch.report_id || batch.progress_id});
    }
  }

  // An expanded sidebar or a large saved tool pane can leave too little room for equations.
  function showOnFirstVisit() {
    if (!project || inspector.active() || narrow.matches || document.body.classList.contains("inspector-open")) return;
    const layout = getComputedStyle(document.body);
    const dock = parseFloat(layout.getPropertyValue("--dock-width")) ||
      parseFloat(layout.getPropertyValue("--project-dock")) || 356;
    if ($("chat-panel").clientWidth - dock >= 560) open("threads", {focus:false, persist:false});
  }

  narrow.addEventListener("change", () => {
    if (!visible) return;
    // A side-by-side panel must not become a modal over an active conversation.
    if (narrow.matches && !root.contains(document.activeElement)) close({focus:false, persist:false});
    else if (document.activeElement === backToChat) el("tab-" + tab).focus({preventScroll:true});
  });
  toggle.addEventListener("click", () => panelOpen() ? close() : open());
  root.addEventListener("click", event => {
    const button = event.target.closest("button");
    if (button?.dataset.deskTab) changeTab(button.dataset.deskTab);
    if (button?.dataset.desk) perform(button.dataset.desk,button.dataset.id);
  });
  root.addEventListener("keydown", event => {
    if (event.defaultPrevented || event.isComposing) return;
    if (event.key === "Escape" && tab === "threads" && (selected || search.value)) {
      event.preventDefault();
      if (selected) back();
      else { search.value = ""; draw(); }
      return;
    }
    if (!event.target.dataset.deskTab) return;
    const available = tabs.filter(button => !button.hidden);
    const index = available.indexOf(event.target), count = available.length;
    const keys = {ArrowLeft:(index + count - 1) % count, ArrowRight:(index + 1) % count, Home:0, End:count - 1};
    if (!Object.hasOwn(keys, event.key)) return;
    event.preventDefault();
    changeTab(available[keys[event.key]].dataset.deskTab, true);
  });
  search.addEventListener("input", draw);
  const observer = new MutationObserver(visibility);
  observer.observe(root, {attributes:true, attributeFilter:["hidden"]});
  observer.observe(document.body, {attributes:true, attributeFilter:["class"]});
  continuation.subscribe(snapshot => {
    monitor = snapshot;
    el("tab-watch").hidden = !snapshot.supported;
    const changed = !snapshot.stale && syncMaterials();
    if (tab === "watch" || (changed && tab === "materials")) draw();
  });
  $("project-space").addEventListener("close", () => {
    invalidate("space");
    if (tab === "materials") draw();
  });
  document.addEventListener("visibilitychange", draw);
  return {open, sync, reset, showOnFirstVisit, get visible() { return visible; }};
}
