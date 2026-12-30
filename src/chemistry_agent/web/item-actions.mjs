import {createAnchoredPanel} from "./agent-menu.mjs";

const triggerSelector = "button[data-item-actions]";
const itemSelector = '[role=menuitem]:is(button:enabled,a[href])';

/** Bind once to a list or dialog. Each menu stays in its own row so its file
 * links, event handlers and focus belong to the same document and modal. */
export function bindItemActions(root) {
  const bindings = new WeakMap();
  let current = null;

  function reveal(trigger, last = false) {
    if (trigger.disabled || trigger.closest("[hidden],[inert]")) return;
    const menu = trigger.nextElementSibling;
    if (!menu?.matches('[role=menu]')) return;
    let panel = bindings.get(trigger);
    if (!panel) {
      panel = createAnchoredPanel(trigger, menu, "end", () => { current = null; });
      bindings.set(trigger, panel);
    }
    current?.close();
    panel.open();
    if (!panel.visible) return;
    current = panel;
    const items = menu.querySelectorAll(itemSelector);
    items[last ? items.length - 1 : 0]?.focus({preventScroll:true});
  }

  root.addEventListener("click", event => {
    const trigger = event.target.closest(triggerSelector);
    if (trigger) {
      if (trigger.getAttribute("aria-expanded") === "true") current?.close(true);
      else reveal(trigger);
    } else if (event.target.closest(itemSelector)) {
      current?.close(true);
    }
  });

  root.addEventListener("contextmenu", event => {
    if (event.defaultPrevented || event.target.closest("a,select,input,textarea,[role=menu]") ||
        window.getSelection()?.toString()) return;
    const trigger = event.target.closest("[data-item-row]")?.querySelector(triggerSelector);
    if (!trigger || trigger.disabled) return;
    event.preventDefault();
    reveal(trigger);
  });

  root.addEventListener("keydown", event => {
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
    const trigger = event.target.closest(triggerSelector);
    if (trigger && ["ArrowUp","ArrowDown"].includes(event.key)) {
      event.preventDefault();
      reveal(trigger, event.key === "ArrowUp");
      return;
    }
    const menu = event.target.closest(".item-actions[role=menu]");
    if (!menu || !current) return;
    const items = [...menu.querySelectorAll(itemSelector)];
    const pos = items.indexOf(document.activeElement);
    const next = {ArrowUp:pos-1, ArrowDown:pos+1, Home:0, End:items.length-1};
    if (!items.length || !Object.hasOwn(next, event.key)) return;
    event.preventDefault();
    items[(next[event.key]+items.length)%items.length].focus();
  });

  return {
    close: (focus = false) => current?.close(focus),
    get visible() { return Boolean(current?.visible); },
  };
}
