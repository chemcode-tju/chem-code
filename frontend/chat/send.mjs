import {t} from "../components/i18n.mjs";
import {requestForDraft} from "./request-queue.mjs";

/** A send is bound to one account and one chat, including the first project assignment. */
export function createMessageSender({
  state, api, queue, models, uploads, calculations, projects, drafts, editor, conversation,
  toast, locked, updateControls, onCreated, onSent, clearRevision,
}) {
  const input = document.getElementById("message-input");

  async function ensureSession(account) {
    if (state.sessionId) return true;
    const session = state.startingSession || await api("/sessions", {method:"POST", body:"{}"});
    if (account !== state.accountVersion) return false;
    state.startingSession = session;
    await models.saveNewSession(session.id);
    if (account !== state.accountVersion) return false;
    // A failed assignment must retry on this same session before any message is sent.
    await projects.assign(session.id, state.draftProject);
    if (account !== state.accountVersion) return false;
    drafts.consumeBlank();
    state.sessionId = session.id;
    state.draftProject = state.startingSession = null;
    uploads.adopt(session.id);
    onCreated(session);
    return true;
  }

  function finish(account) {
    if (account !== state.accountVersion) return;
    state.busy = false;
    conversation.render();
    void queue.sync();
  }

  async function retryReceipt(item) {
    if (!conversation.retryableReceipt(item) || locked() || state.recovering || state.metadataLoading) return;
    // The server compares the complete stored body, including omitted fields.
    // A historical retry never borrows from or clears the active composer.
    const account = queue.startWrite();
    updateControls();
    try {
      await queue.submit({...item.body, request_id:item.id}, {retry:true});
      if (account === state.accountVersion) onSent();
    } catch (error) {
      if (account === state.accountVersion) toast(t(error.message));
    } finally {
      finish(account);
    }
  }

  function consume(request) {
    const files = request.file_ids || [];
    const structures = request.structure_ids || [];
    const unchanged = input.value.trim() === request.message &&
      !uploads.files.some(file => !files.includes(file.id)) &&
      !calculations.selectedIds().some(id => !structures.includes(id));
    if (files.length) uploads.clear(files);
    if (structures.length) calculations.clearSelection(structures);
    if (unchanged) editor.clear();
    drafts.saveDraft();
  }

  async function send(message, context = "", retry = null) {
    message = message.trim();
    context = context.trim();
    if (!message || state.busy || state.loading || state.recovering || state.metadataLoading ||
        models.saving || uploads.uploading) return;
    if (!state.health || !(models.grouped || state.health.model_configured)) {
      toast(t("请先连接并配置模型。"));
      return;
    }
    const account = queue.startWrite();
    const selectedModel = models.value;
    const previous = state.pending?.request;
    const files = retry?.files ?? uploads.files;
    const structures = retry?.structures ?? calculations.selection();
    const revision = state.revision;
    let outbound = retry?.request;
    state.pending = {message, context, files, structures};
    conversation.render();
    try {
      if (!await ensureSession(account)) return;
      // The retry button repeats the exact saved request. Normal sends reflect
      // the visible draft even if only its files, structures or model changed.
      outbound ??= requestForDraft({
        session_id:state.sessionId, message, context:context || null, model:selectedModel,
        file_ids:files.map(file => file.id), structure_ids:structures.map(item => item.id),
      }, previous);
      state.pending.request = outbound;
      drafts.saveDraft(outbound);
      await queue.submit(outbound);
      if (account !== state.accountVersion) return;
      state.pending = null;
      if (revision === state.revision && (!retry || retry.context === revisionContext(revision))) clearRevision();
      consume(outbound);
      uploads.select(state.sessionId);
      onSent();
    } catch (error) {
      if (account !== state.accountVersion) return;
      state.pending = {message, context, files, structures, request:outbound, error:error.message};
      drafts.saveDraft(outbound);
    } finally {
      finish(account);
      if (account === state.accountVersion) input.focus();
    }
  }

  function retryPending() {
    const pending = state.pending;
    if (pending) void send(pending.message, pending.context, pending);
  }

  return {send, retryPending, retryReceipt, consume};
}

export function revisionContext(revision) {
  if (!revision) return "";
  if (revision.planRevision) {
    return `修改方案/步骤：${revision.title}；先读取 calculation_plan_get，再用 calculation_plan_save 修改 plan_id=${revision.id}，expected_revision=${revision.planRevision}。`;
  }
  return "修改步骤：" + revision.title + "；用 calculation_prepare.revises_preview_id 替换草案 " + revision.id;
}
