import {bindPaneResize} from "../components/pane-resize.mjs";
import {t} from "../components/i18n.mjs";

const $ = id => document.getElementById(id);
const docked = matchMedia("(min-width:1024px)");
const collapseKey = "chemistry.sidebarCollapsed";
const widthKey = "chemistry.sidebarWidth";

function preference(key) {
  try { return localStorage.getItem(key); }
  catch { return null; }
}

function remember(key, value) {
  try { localStorage.setItem(key, String(value)); }
  catch { /* Keep this window usable without storage. */ }
}

/** Compact navigation is a temporary drawer. It never changes the desktop preference. */
export function createSidebarLayout({workspace, onChange, focusPage, restoreDock}) {
  const sidebar = $("sidebar");
  const toggle = $("sidebar-toggle");
  const body = document.body;
  let collapsed = preference(collapseKey) === "true";
  let drawer = false;
  let previousFocus = null;

  function focusToggle() {
    if (toggle.getClientRects().length) toggle.focus({preventScroll:true});
    else focusPage();
  }

  function sync() {
    const open = docked.matches ? !collapsed : drawer;
    const chat = workspace() === "chat";
    const current = $("extra-workspaces").querySelector('[aria-current="page"]');
    if (current && open) $("extra-workspaces").open = true;
    body.classList.toggle("sidebar-collapsed", !docked.matches || !open);
    body.classList.toggle("sidebar-open", drawer);
    $("screen-overlay").hidden = !drawer;
    $("sidebar-content").hidden = !open;
    $("chat-workspace-entry").hidden = chat;
    toggle.setAttribute("aria-expanded", String(open));
    toggle.title = t(open ? "折叠侧栏" : "展开侧栏");
    toggle.setAttribute("aria-label", toggle.title);
    toggle.querySelector("use").setAttribute("href", "/assets/design/ui-icons.svg#i-panel-left-" + (open ? "close" : "open"));
    onChange();
  }

  function close({restoreFocus = true} = {}) {
    if (!drawer) return;
    drawer = false;
    sync();
    if (restoreFocus && !document.querySelector("dialog[open]")) {
      if (previousFocus?.isConnected && previousFocus.getClientRects().length && !previousFocus.closest("[inert]")) {
        previousFocus.focus({preventScroll:true});
      } else focusToggle();
    }
    previousFocus = null;
  }

  function toggleNavigation({keyboard = false} = {}) {
    if (body.classList.contains("dock-max")) restoreDock();
    if (!docked.matches) {
      if (drawer) return close();
      previousFocus = document.activeElement;
      drawer = true;
      sync();
      const first = $("new-chat").disabled ? $("sidebar-home") : $("new-chat");
      if (keyboard || document.activeElement !== toggle) first.focus({preventScroll:true});
      return;
    }
    const focusedInside = sidebar.contains(document.activeElement);
    collapsed = !collapsed;
    remember(collapseKey, collapsed);
    sync();
    if (collapsed && focusedInside) focusToggle();
    else if (!collapsed && keyboard) $("sidebar-home").focus({preventScroll:true});
  }

  function trapFocus(event) {
    if (!drawer || event.key !== "Tab" || event.defaultPrevented ||
        document.querySelector("dialog[open]") || event.target.closest(".agent-menu")) return;
    const stops = [...sidebar.querySelectorAll("a[href],button:enabled,input:enabled,summary,[tabindex='0']")]
      .filter(element => element.getClientRects().length && !element.closest("[inert]"));
    const first = stops[0], last = stops.at(-1);
    if (!sidebar.contains(document.activeElement) || document.activeElement === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus();
    }
  }

  toggle.addEventListener("click", event => toggleNavigation({keyboard:event.detail === 0}));
  $("sidebar-dismiss").addEventListener("click", () => close());
  $("screen-overlay").addEventListener("click", () => close());
  document.addEventListener("keydown", trapFocus);
  docked.addEventListener("change", () => {
    const wasInside = $("sidebar-content").contains(document.activeElement);
    drawer = false;
    previousFocus = null;
    sync();
    if (wasInside && $("sidebar-content").hidden) focusToggle();
  });
  initSidebarResize(sidebar, toggleNavigation);
  return {sync, close, toggle:toggleNavigation, get drawer() { return drawer; }};
}

/** Pointer and keyboard paths use the same bounds and persist only committed changes. */
function initSidebarResize(sidebar, toggle) {
  const grip = $("sidebar-grip");
  const body = document.body;
  const minimum = Number(grip.getAttribute("aria-valuemin"));
  const upper = Number(grip.getAttribute("aria-valuemax"));
  const initial = Number(grip.getAttribute("aria-valuenow"));
  let desired = Number(preference(widthKey)) || initial;

  function maximum() {
    // Leave room for the conversation and a minimum-width research pane.
    const css = getComputedStyle(body);
    const panes = ["--chat-pane-min","--inspector-pane-min"].map(token => parseFloat(css.getPropertyValue(token)));
    return Math.max(minimum, Math.min(upper, body.clientWidth - panes[0] - panes[1]));
  }
  function resize(width, save = false) {
    const max = maximum();
    const value = Math.min(max, Math.max(minimum, Math.round(width)));
    body.style.setProperty("--sidebar-width", value + "px");
    grip.setAttribute("aria-valuenow", String(value));
    grip.setAttribute("aria-valuemax", String(max));
    if (save) {
      desired = value;
      remember(widthKey, value);
    }
  }
  const dragging = bindPaneResize(grip, {
    dragClass:"sidebar-drag",
    enabled:() => docked.matches && !body.classList.contains("sidebar-collapsed"),
    start:() => sidebar.offsetWidth,
    preview:(width, delta) => resize(width + delta),
    restore:() => resize(desired),
    commit(width, delta) {
      if (width + delta < minimum - 56) {
        resize(desired);
        toggle();
      } else resize(width + delta, true);
    },
  });
  grip.addEventListener("dblclick", () => resize(initial, true));
  grip.addEventListener("keydown", event => {
    if (event.altKey || event.metaKey || event.ctrlKey) return;
    const step = event.shiftKey ? 8 : 24;
    const widths = {Home:minimum, End:upper, ArrowLeft:sidebar.offsetWidth - step,
      ArrowRight:sidebar.offsetWidth + step, Enter:initial};
    if (!Object.hasOwn(widths, event.key)) return;
    event.preventDefault();
    resize(widths[event.key], true);
  });
  window.addEventListener("resize", () => { if (!dragging() && docked.matches) resize(desired); });
  resize(desired);
}
