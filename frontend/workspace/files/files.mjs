import {escapeHtml} from "../../components/core.mjs";
import {bindAttachmentInput} from "../../chat/attachment-input.mjs";
import {fileIcon as icon} from "./file-actions.mjs";
import {fileLink, downloadAction} from "./file-links.mjs";
import {sizeLabel} from "./file-browser-tools.mjs";
import {t} from "../../components/i18n.mjs";

const $ = id => document.getElementById(id);
const valid = file => typeof file?.name === "string" && typeof file.id === "string" &&
  /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(file.id);

function chip(file, busy) {
  const hint = [file.name, sizeLabel(file.size),
    file.text_available === false && t("二进制文件不会自动转换为文本。")].filter(Boolean).join(" · ");
  const remove = t("移除附件");
  return `<div class="attachment-chip">${fileLink(file,hint)}
    <span class="workspace-file-actions">${downloadAction(file)}
      <button type="button" class="file-action" data-remove-file="${file.id}" title="${escapeHtml(remove)}"
        aria-label="${escapeHtml(remove)} · ${escapeHtml(file.name)}" ${busy ? "disabled" : ""}>${icon("close")}</button>
    </span></div>`;
}

export function createFileUploads({state, toast, updateControls, onChange, onUnauthorized}) {
  const drafts = new Map();
  const list = $("attachment-list");
  const progress = $("upload-progress");
  let active = null;
  const draftKey = session => `chemistry.files.${state.auth.user?.id || "local"}.${session || "new"}`;
  const {choose, closeMenu} = bindAttachmentInput({
    toast, upload, available:() => Boolean(active && !active.controller && !state.busy && !state.loading),
  });

  function select(session) {
    const key = draftKey(session);
    if (!drafts.has(key)) {
      let files = [];
      try { files = JSON.parse(sessionStorage.getItem(key) || "[]"); } catch { /* Empty draft. */ }
      drafts.set(key, {key, files:Array.isArray(files) ? files.filter(valid) : [], controller:null});
    }
    active = drafts.get(key);
    closeMenu();
    render();
  }

  function persist(draft, previousKey = null) {
    try {
      if (draft.files.length) sessionStorage.setItem(draft.key, JSON.stringify(draft.files));
      else sessionStorage.removeItem(draft.key);
      if (previousKey) sessionStorage.removeItem(previousKey);
    } catch { /* Keep the current window's draft. */ }
  }

  function updateProgress() {
    const uploading = Boolean(active?.controller);
    progress.hidden = !uploading;
    $("upload-count").textContent = uploading ? `${active.index} / ${active.count}` : "";
    updateControls();
    onChange?.();
  }

  function render() {
    const files = active?.files || [];
    const old = list.querySelector(":focus")?.dataset.removeFile;
    list.hidden = !files.length;
    list.innerHTML = files.map(file => chip(file, state.busy)).join("");
    if (old) (list.querySelector(`[data-remove-file="${old}"]`) || $("message-input")).focus({preventScroll:true});
    updateProgress();
  }

  progress.querySelector("[data-cancel-upload]").addEventListener("click", () => {
    active?.controller?.abort();
    $("message-input").focus({preventScroll:true});
  });
  list.addEventListener("click", event => {
    const remove = event.target.closest("[data-remove-file]");
    if (!remove || !active || state.busy) return;
    const index = active.files.findIndex(file => file.id === remove.dataset.removeFile);
    if (index < 0) return;
    active.files.splice(index,1);
    persist(active);
    remove.closest(".attachment-chip").remove();
    list.hidden = !active.files.length;
    const neighbor = list.children[index] || list.lastElementChild;
    (neighbor?.querySelector("[data-remove-file]") || $("message-input")).focus({preventScroll:true});
    updateProgress();
  });

  async function upload(files) {
    const draft = active, version = state.accountVersion;
    if (!draft || !files.length || draft.controller || state.busy || state.loading) return;
    const controller = new AbortController();
    const current = () => version === state.accountVersion && !controller.signal.aborted;
    draft.controller = controller;
    draft.count = files.length;
    try {
      // Do not buffer entire trajectories or issue an unbounded upload fan-out.
      for (const [i,file] of files.entries()) {
        if (!current()) break;
        draft.index = i + 1;
        if (draft === active) updateProgress();
        try {
          const response = await fetch("/api/files", {
            method:"POST", body:file, signal:controller.signal,
            headers:{"Content-Type":"application/octet-stream","X-File-Name":encodeURIComponent(file.name)},
          });
          const data = await response.json().catch(() => null);
          if (!current()) break;
          if (response.status === 401) { onUnauthorized(); break; }
          if (!response.ok || !valid(data)) throw Error(data?.error?.message || t("文件上传失败，请重试。"));
          draft.files.push(data);
          persist(draft);
          if (draft === active) {
            list.hidden = false;
            list.insertAdjacentHTML("beforeend", chip(data, state.busy));
            if (!list.matches(":hover,:focus-within")) list.scrollTop = list.scrollHeight;
          }
        } catch (error) {
          if (current()) toast(`${file.name} · ${error.message}`);
        }
      }
    } finally {
      draft.controller = null;
      if (draft === active) updateProgress();
    }
  }
  window.addEventListener("languagechange", render);

  return {
    closeMenu, choose, select, render,
    get files() { return [...(active?.files || [])]; },
    get uploading() { return Boolean(active?.controller); },
    // Move attachments to the newly bound chat before the first delivery.
    // A lost response must not leave files attached to the next blank draft.
    adopt(session) {
      const key = draftKey(session);
      if (!active || active.key === key) return;
      const previous = active.key;
      drafts.delete(previous);
      active.key = key;
      drafts.set(key, active);
      persist(active, previous);
    },
    add(file) {
      if (!valid(file)) return;
      if (!active) select(state.sessionId);
      if (active.files.some(item => item.id === file.id)) return;
      active.files.push({id:file.id, name:file.name, size:file.size, text_available:file.text_available});
      persist(active);
      render();
    },
    clear(accepted) {
      if (active) {
        active.files = accepted ? active.files.filter(file => !accepted.includes(file.id)) : [];
        persist(active);
      }
      closeMenu();
      render();
    },
    reset() {
      for (const draft of drafts.values()) draft.controller?.abort();
      drafts.clear();
      active = null;
      closeMenu();
      render();
    },
  };
}

export function renderFiles(files) {
  if (!files?.length) return "";
  return `<div class="message-files">${files.map(file => `<span class="file-receipt">${fileLink(file)}
    <span class="workspace-file-actions">${downloadAction(file)}</span></span>`).join("")}</div>`;
}

export function contextFiles(context) {
  try {
    const tail = String(context).split(/\n\n(?=\{"uploaded_files":)/).at(-1);
    const {uploaded_files:files} = JSON.parse(tail);
    return Array.isArray(files) ? files.filter(valid) : [];
  } catch { return []; }
}
