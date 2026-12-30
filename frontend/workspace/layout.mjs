import {t} from "../components/i18n.mjs";
import {createSidebarLayout} from "./sidebar-layout.mjs";
import {initWorkspaceControls} from "./workspace-controls.mjs";
import {initInspectorTabs} from "./inspector-tabs.mjs";

const $ = id => document.getElementById(id);

/** Keep per-conversation tabs separate from temporary overlays and window-wide sizing. */
export function createWorkspaceLayout({workspace, workspaces, owner, focusPage, closeStructure, activateFiles}) {
  let inspectorSession = null;
  let firstVisitId = null;
  const splitWorkspace = matchMedia("(min-width:688px)");
  const setDockMaximized = initWorkspaceControls({closeInspector:()=>setInspectorOpen(false), onMaximized:syncDrawerAccessibility});

  let restoreChatInspector = false;
  const sidebar = createSidebarLayout({
    workspace,
    onChange:syncDrawerAccessibility,
    focusPage,
    restoreDock:() => setDockMaximized(false),
  });

  const inspectorTabs = initInspectorTabs((open, {persist = true} = {}) => {
    if (open) sidebar.close();
    setInspectorOpen(open, {focus:false, persist});
  }, closeStructure);

  function syncDrawerAccessibility() {
    const loginRequired = !$("login-screen").hidden;
    const obscured = loginRequired || sidebar.drawer;
    const inspectorHidden = obscured || !document.body.classList.contains("inspector-open");
    const projectOverlay = !inspectorHidden && !splitWorkspace.matches && document.body.hasAttribute("data-project-pane");
    for (const [name, {panel}] of Object.entries(workspaces)) {
      $(panel).inert = obscured || (name === "chat" && (projectOverlay || document.body.classList.contains("dock-max")));
    }
    $("sidebar").inert = loginRequired || projectOverlay;
    $("inspector").inert = inspectorHidden;
    $("inspector").setAttribute("aria-hidden", String(inspectorHidden));
  }

  function inspectorKey(id) {
    return "chemistry.inspector." + (owner() || "local") + "." + (id || "draft");
  }
  function saveInspector(id) {
    const open = document.body.classList.contains("inspector-open");
    try { localStorage.setItem(inspectorKey(id), JSON.stringify({...inspectorTabs.snapshot(), open})); } catch { /* Optional. */ }
  }
  function adoptInspector(id) {
    inspectorSession = id;
    saveInspector(id);
    try { localStorage.removeItem(inspectorKey(null)); } catch { /* Optional. */ }
  }
  function restoreInspector(id, fresh = false) {
    if (id && id === inspectorSession && !fresh) return;
    inspectorSession = id;
    let saved;
    try {
      if (fresh) localStorage.removeItem(inspectorKey(id));
      else saved = JSON.parse(localStorage.getItem(inspectorKey(id)));
    } catch { /* Use the default dock. */ }
    firstVisitId = !saved && id ? id : null;
    setDockMaximized(false);
    inspectorTabs.restore(saved);
    const overlay = saved?.tab === "project" && !splitWorkspace.matches;
    setInspectorOpen(!overlay && saved?.open === true, {focus:false, persist:false});
  }
  function setInspectorOpen(open, { focus = true, persist = true } = {}) {
    if (workspace() !== "chat" && open) { restoreChatInspector = true; return; }
    const wasFocused = $("inspector").contains(document.activeElement);
    if (open) {
      inspectorTabs.loadActive();
      if (inspectorTabs.active() === "file") activateFiles();
    }
    document.body.classList.toggle("inspector-open", open);
    if (!open) setDockMaximized(false);
    const toolsToggle = $("tools-toggle");
    const toolsLabel = t(open ? "收起研究面板" : "展开研究面板");
    toolsToggle.title = toolsLabel;
    toolsToggle.querySelector("use").setAttribute("href", "/assets/design/ui-icons.svg#i-panel-right-" + (open ? "close" : "open"));
    toolsToggle.setAttribute("aria-label", toolsLabel);
    toolsToggle.setAttribute("aria-expanded", String(open));
    $("inspector-close").setAttribute("aria-expanded", String(open));
    if (persist) saveInspector(inspectorSession);
    syncDrawerAccessibility();
    if (focus && open) inspectorTabs.focusActive();
    else if (focus && wasFocused) {
      const target = inspectorTabs.active() === "project" ? $("project-pane-toggle") : $("tools-toggle");
      if (target.getClientRects().length) target.focus({preventScroll:true});
      else $("message-input").focus({preventScroll:true});
    }
  }

  function suspend() {
    restoreChatInspector = document.body.classList.contains("inspector-open");
    setInspectorOpen(false, {focus:false, persist:false});
  }

  function resume() {
    if (restoreChatInspector) setInspectorOpen(true, {focus:false, persist:false});
    restoreChatInspector = false;
  }

  function consumeFirstVisit(id) {
    if (!id || id !== firstVisitId) return false;
    firstVisitId = null;
    return true;
  }

  function reset() {
    firstVisitId = inspectorSession = null;
    restoreChatInspector = false;
    inspectorTabs.restore();
    setInspectorOpen(false, {focus:false, persist:false});
  }

  splitWorkspace.addEventListener("change", () => {
    if (!splitWorkspace.matches) setDockMaximized(false);
    syncDrawerAccessibility();
  });

  $("tools-toggle").addEventListener("click", () => {
    sidebar.close();
    setInspectorOpen(!document.body.classList.contains("inspector-open"));
  });
  $("inspector-close").addEventListener("click", () => setInspectorOpen(false));

  // Registered after local menus to let their Escape handlers consume the key first.
  function handleEscape(event) {
    if (event.key !== "Escape" || event.isComposing || event.defaultPrevented || document.querySelector("dialog[open]")) return;
    if (document.body.classList.contains("sidebar-open")) sidebar.close();
    else if (document.body.classList.contains("inspector-open")) setInspectorOpen(false);
  }

  return {
    handleEscape, sidebar, splitWorkspace, inspectorTabs, syncDrawerAccessibility, setDockMaximized,
    setInspectorOpen, restoreInspector, adoptInspector, consumeFirstVisit, suspend, resume, reset,
  };
}
