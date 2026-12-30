import {bindPaneResize} from "../components/pane-resize.mjs";
import {t} from "../components/i18n.mjs";

export function initWorkspaceControls({closeInspector, onMaximized}) {
  const body=document.body, dock=document.getElementById('inspector'), grip=document.getElementById('dock-grip');
  const maximize=document.getElementById('dock-max');
  const metric = name => Number.parseFloat(getComputedStyle(body).getPropertyValue(name));
  const sidebar = document.getElementById("sidebar");
  const sidebarWidth = () => body.classList.contains("sidebar-collapsed") ? 0 : metric("--sidebar") || sidebar.offsetWidth;
  const minimumInspectorWidth = metric('--inspector-pane-min') || 300;
  const minimumChatWidth = metric('--chat-pane-min') || 320;
  const maximumWidth = () => Math.max(minimumInspectorWidth,
    body.clientWidth-sidebarWidth()-minimumChatWidth-metric('padding-inline-start')-metric('padding-inline-end'));
  const key = "chemistry.dockWidth";
  const wide = matchMedia("(min-width:688px)");
  const maximized = () => body.classList.contains("dock-max");

  function resize(width, save = false) {
    const value = Math.round(Math.max(minimumInspectorWidth, Math.min(maximumWidth(), width)));
    body.style.setProperty("--dock-width", value + "px");
    if (!save) return;
    try { localStorage.setItem(key, String(value)); }
    catch { /* Width still applies to this window. */ }
  }

  function restoreDefault() {
    body.style.removeProperty("--dock-width");
    try { localStorage.removeItem(key); }
    catch { /* The next window can still use its own preference. */ }
  }

  try {
    const saved = Number(localStorage.getItem(key));
    if (Number.isFinite(saved) && saved > 0) body.style.setProperty("--dock-width", saved + "px");
  } catch { /* Keep the responsive width. */ }

  const geometry = new ResizeObserver(() => {
    if (!dock.offsetWidth || !wide.matches) return;
    grip.setAttribute("aria-valuemin", String(minimumInspectorWidth));
    grip.setAttribute("aria-valuemax", String(maximized() ? body.clientWidth : maximumWidth()));
    grip.setAttribute("aria-valuenow", String(dock.offsetWidth));
  });
  for (const pane of [dock, body, sidebar]) geometry.observe(pane);

  function restore(snapshot) {
    // A responsive width has no inline value. A constrained saved width may
    // be wider than the pane currently on screen. Preserve either exactly.
    body.style.setProperty("--dock-width", snapshot.preference);
    if (maximized() !== snapshot.full) setMaximized(snapshot.full);
  }
  function snap(width, x) {
    if (width < minimumInspectorWidth - 60) return "close";
    return x <= sidebarWidth() + 24 ? "full" : "resize";
  }
  bindPaneResize(grip, {
    dragClass:"dock-drag",
    enabled:() => wide.matches && body.classList.contains("inspector-open"),
    start:() => ({width:dock.offsetWidth, full:maximized(), preference:body.style.getPropertyValue("--dock-width")}),
    restore,
    preview(snapshot, delta, x) {
      const width = snapshot.width - delta;
      const target = snap(width, x);
      if (maximized() && target !== "full") setMaximized(false);
      if (target === "resize") resize(width);
    },
    commit(snapshot, delta, x) {
      const width = snapshot.width - delta;
      const target = snap(width, x);
      if (target === "resize") {
        if (maximized()) setMaximized(false);
        resize(width, true);
      } else {
        restore(snapshot);
        if (target === "close") closeInspector();
        else setMaximized(true);
      }
    },
  });

  function resetWidth() {
    setMaximized(false);
    restoreDefault();
  }
  grip.addEventListener("dblclick", resetWidth);
  grip.addEventListener("keydown", event => {
    if (event.altKey || event.ctrlKey || event.metaKey ||
        !["ArrowLeft","ArrowRight","Home","End","Enter"].includes(event.key)) return;
    event.preventDefault();
    if (event.key === "Enter") return resetWidth();
    if (event.key === "Home") {
      setMaximized(false);
      return resize(minimumInspectorWidth, true);
    }
    const width = dock.offsetWidth;
    const grow = event.key === "ArrowLeft";
    if (event.key === "End" || (grow && width >= Math.floor(maximumWidth()))) return setMaximized(true);
    if (!grow && width <= minimumInspectorWidth) return closeInspector();
    const effective = maximized() ? maximumWidth() : width;
    const step = event.shiftKey ? 8 : 24;
    setMaximized(false);
    resize(effective + (grow ? step : -step), true);
  });

  function setMaximized(active) {
    body.classList.toggle("dock-max", active);
    maximize.setAttribute("aria-pressed", String(active));
    maximize.title = t(active ? "还原面板" : "最大化面板");
    maximize.setAttribute("aria-label", maximize.title);
    maximize.querySelector("use").setAttribute("href", "/assets/design/ui-icons.svg#i-" + (active ? "shrink" : "expand"));
    onMaximized();
  }
  maximize.onclick = () => setMaximized(!maximized());
  for(const dialog of document.querySelectorAll('dialog[data-workspace-dialog]')) {
    const trigger = document.querySelector('[data-dialog="'+dialog.id+'"]');
    if (dialog.id === 'context-panel') {
      bindContextPanel(dialog, trigger);
      continue;
    }
    trigger.onclick=()=>dialog.showModal();
    dialog.querySelector('[data-close]').onclick=()=>dialog.close();
  }
  return setMaximized;
}

/** Keep the context details beside the composer while leaving the chat usable. */
function bindContextPanel(panel, trigger) {
  function place() {
    if (!panel.open) return;
    const anchor = trigger.getBoundingClientRect();
    if (!anchor.width) { panel.close(); return; }
    const gap = 8, above = anchor.top - gap, below = innerHeight - anchor.bottom - gap;
    const height = panel.offsetHeight;
    const y = height <= above || above >= below ? anchor.top - gap - height : anchor.bottom + gap;
    panel.style.top = Math.max(gap, Math.min(y, innerHeight - gap - height)) + "px";
    panel.style.left = Math.max(gap, Math.min(anchor.right - panel.offsetWidth, innerWidth - gap - panel.offsetWidth)) + "px";
  }
  function closeAndFocus() { panel.close(); trigger.focus({preventScroll:true}); }
  trigger.onclick = () => {
    if (panel.open) { closeAndFocus(); return; }
    document.dispatchEvent(new CustomEvent("chem:menu-open", {detail:trigger}));
    panel.show(); place(); trigger.setAttribute("aria-expanded", "true");
  };
  panel.querySelector("[data-close]").onclick = closeAndFocus;
  document.addEventListener("chem:menu-open", event => { if (event.detail !== trigger && panel.open) panel.close(); });
  panel.addEventListener("close", () => { if (!panel.open) trigger.setAttribute("aria-expanded", "false"); });
  document.addEventListener("pointerdown", event => {
    if (panel.open && !panel.contains(event.target) && !trigger.contains(event.target)) panel.close();
  }, true);
  document.addEventListener("keydown", event => {
    if (panel.open && event.key === "Escape" && !event.defaultPrevented) {
      event.preventDefault(); closeAndFocus();
    }
  }, true);
  new ResizeObserver(place).observe(panel);
  window.addEventListener("resize", place);
  window.addEventListener("scroll", event => { if (panel.open && !(event.target instanceof Node && panel.contains(event.target))) place(); }, true);
}
