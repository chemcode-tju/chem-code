/** Show the rail action and its real shortcut without resizing or clipping the rail. */
export function initRailHints(rail) {
  const hint = document.createElement("div");
  hint.className = "rail-hint";
  hint.setAttribute("aria-hidden", "true"); // The button already has the same accessible name.
  hint.hidden = true;
  document.body.append(hint);

  let owner, timer, title;
  function hide() {
    clearTimeout(timer);
    if (owner && title && !owner.title) owner.title = title;
    hint.hidden = true;
    owner = null;
  }
  function show(button, keyboard) {
    hide();
    owner = button;
    title = button.title;
    button.removeAttribute("title");
    timer = setTimeout(() => {
      if (!button.getClientRects().length || document.querySelector("dialog[open]")) return hide();
      const rect = button.getBoundingClientRect();
      hint.textContent = button.getAttribute("aria-label");
      const keys = button.getAttribute("aria-keyshortcuts");
      if (keys) {
        const key = document.createElement("kbd");
        const mac = document.documentElement.dataset.desktop === "macos" || /Mac/.test(navigator.platform);
        const chord = keys.split(" ")[0].split("+");
        const modifiers = mac ? {Meta:"⌘",Shift:"⇧",Alt:"⌥"} : {Meta:"Ctrl+",Shift:"Shift+",Alt:"Alt+"};
        const letter = chord.pop().toUpperCase();
        key.textContent = chord.reverse().map(part=>modifiers[part] || "").join("") + letter;
        hint.append(key);
      }
      hint.hidden = false;
      hint.style.left = Math.round(rail.getBoundingClientRect().right + 5) + "px";
      const y = rect.top + (rect.height - hint.offsetHeight) / 2;
      hint.style.top = Math.round(Math.max(4, Math.min(y, innerHeight - hint.offsetHeight - 4))) + "px";
    }, keyboard ? 60 : 360);
  }
  for (const button of rail.querySelectorAll(".icon-button:not(.workspace-rail-brand)")) {
    button.addEventListener("pointerenter", event => {
      if (event.pointerType === "mouse") show(button, false);
    });
    button.addEventListener("focus", () => {
      if (button.matches(":focus-visible")) show(button, true);
    });
    for (const event of ["pointerleave", "blur"]) {
      button.addEventListener(event, () => { if (owner === button) hide(); });
    }
  }
  for (const event of ["keydown", "pointerdown", "scroll", "resize", "blur", "languagechange"]) {
    window.addEventListener(event, hide, { capture: true, passive: true });
  }
}
