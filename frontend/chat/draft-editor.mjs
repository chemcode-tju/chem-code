import {t} from "../components/i18n.mjs";
import {createDraftSuggestions} from "./draft-suggestions.mjs";

const $ = id => document.getElementById(id);

/** Recalling a prompt never replays its attachments or grants shell access. */
function promptHistory(turns) {
  const items = [];
  for (let index = turns.length - 1; index >= 0 && items.length < 50; --index) {
    const {event, background, text} = turns[index];
    if (event || background || !text?.trim() || /^\s*\/(?:auto|shell)\b/i.test(text)) continue;
    if (items.at(-1) !== text) items.push(text);
  }
  return items;
}

export function initDraftEditor({state, toast, commands, members, files, save, update, closeMenu}) {
  const field = $("message-input"), form = $("chat-form");
  const toggle = $("expand-draft"), meter = $("draft-limit");
  const autoSize = CSS.supports("field-sizing", "content");
  let expanded = false, frame = 0, lastWidth = 0, navigation = state.navigation;
  let history = [], cursor = -1, recalling = false;
  const suggestions = createDraftSuggestions({field,state,commands,members,files,toast,closeMenu});

  function setExpanded(next) {
    expanded = next;
    form.toggleAttribute("data-expanded", next);
    toggle.setAttribute("aria-expanded", String(next));
    toggle.title = t(next ? "收起输入框" : "展开输入框");
    toggle.setAttribute("aria-label", toggle.title);
    toggle.querySelector("use").setAttribute("href", "/assets/design/ui-icons.svg#i-" + (next ? "shrink" : "expand"));
    if (next) toggle.hidden = false;
    resize();
  }

  function resize() {
    if (state.navigation !== navigation) {
      navigation = state.navigation;
      suggestions.close();
      history = [];
      cursor = -1;
      if (expanded) return setExpanded(false);
    }
    if (expanded && !field.value && document.activeElement !== field) return setExpanded(false);
    const length = field.value.length;
    meter.hidden = length < field.maxLength * .9;
    if (!meter.hidden) {
      meter.textContent = `${length} / ${field.maxLength}`;
      meter.toggleAttribute("data-full", length >= field.maxLength);
    }
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (!field.clientWidth) return;
      if (!autoSize) {
        const scroll = field.scrollTop;
        field.style.height = "";
        if (!expanded && field.value) field.style.height = field.scrollHeight + "px";
        field.scrollTop = scroll;
      }
      if (!expanded) {
        const line = parseFloat(getComputedStyle(field).lineHeight);
        toggle.hidden = field.scrollHeight <= 2 * line + 8;
      }
    });
  }

  function expand() {
    if (field.disabled) return;
    suggestions.close();
    setExpanded(!expanded);
    field.focus({preventScroll:true});
  }

  function clear() {
    field.value = "";
    history = [];
    cursor = -1;
    suggestions.close();
    setExpanded(false);
  }

  function recall(event) {
    if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey ||
        field.selectionStart !== field.selectionEnd || state.busy || state.pending) return;
    if (cursor < 0 && event.key === "ArrowUp" && !field.value) history = promptHistory(state.turns);
    if (!history.length || (cursor >= 0 && history[cursor] !== field.value)) return;
    // A recalled single-line prompt places the caret at the end. Continue
    // through history there, but keep normal cursor movement in longer drafts.
    const atRecallEnd = cursor >= 0 && field.selectionEnd === field.value.length &&
      !field.value.includes("\n") && !expanded &&
      field.scrollHeight <= parseFloat(getComputedStyle(field).lineHeight) + 10;
    if (event.key === "ArrowUp" && (field.selectionStart === 0 || atRecallEnd)) {
      if (cursor + 1 >= history.length || history[cursor + 1].length > field.maxLength) return;
      cursor++;
    } else if (event.key === "ArrowDown" && cursor >= 0 && field.selectionEnd === field.value.length) cursor--;
    else return;
    event.preventDefault();
    recalling = true;
    field.value = history[cursor] || "";
    field.setSelectionRange(field.value.length,field.value.length);
    field.dispatchEvent(new Event("input", {bubbles:true}));
    recalling = false;
    field.scrollTop = field.scrollHeight;
  }

  toggle.addEventListener("click", expand);
  field.addEventListener("keydown", event => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && expanded) {
      event.preventDefault();
      expand();
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") recall(event);
    else if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      if (!event.repeat && !$("send-button").disabled) form.requestSubmit();
    }
  });
  field.addEventListener("paste", event => {
    const text = event.clipboardData?.getData("text/plain");
    if (!text || event.defaultPrevented) return;
    const length = field.value.length + text.replace(/\r\n?/g,"\n").length - field.selectionEnd + field.selectionStart;
    if (length > field.maxLength) {
      event.preventDefault();
      toast(t("粘贴内容超过输入上限，可改为上传文件。"));
    }
  });
  field.addEventListener("input", () => {
    if (!recalling) { cursor = -1; history = []; }
    save();
    update();
    resize();
  });
  new ResizeObserver(([entry]) => {
    const {width} = entry.contentRect;
    if (width === lastWidth) return;
    lastWidth = width;
    if (width) resize();
  }).observe(field);
  window.addEventListener("languagechange", () => setExpanded(expanded));
  resize();
  return {resize, clear, expand};
}
