/** Preserve existing local storage keys, including drafts for inactive projects. */
export function createDraftStorage({state, delivery, input, changed, resize}) {
  function draftTarget() {
    return state.sessionId || (state.draftProject ? `new.${state.draftProject}` : "new");
  }

  function draftKey() {
    return `chemistry.draft.${state.auth.user?.id || "local"}.${draftTarget()}`;
  }

  // Persist changes at their source. Writing unchanged fields on navigation or
  // pagehide can overwrite another window's draft or a chat still being loaded.
  function saveDraft(pending = state.pending?.request || null) {
    if (state.loading) return;
    changed(draftTarget());
    try {
      localStorage.setItem(draftKey(), JSON.stringify({text:input.value, pending, delivery:delivery.snapshot()}));
    } catch { /* The server receipt still persists every accepted message. */ }
  }

  function restoreDraft() {
    state.outbox = []; state.chatSignature = "";
    let draft;
    try {
      draft = JSON.parse(localStorage.getItem(draftKey()));
    } catch { /* Corrupt or unavailable storage must also clear the previous delivery target. */ }
    input.value = typeof draft?.text === "string" ? draft.text : "";
    delivery.restore(draft?.delivery);
    const request = draft?.pending;
    state.pending = state.sessionId && request?.session_id === state.sessionId &&
      typeof request.message === "string" && typeof request.request_id === "string" ? {
        message:request.message, context:request.context || "",
        files:[], structures:[], request,
        error:"发送状态未确认，可重试。",
      } : null;
    resize();
  }

  function consumeBlank() {
    if (state.sessionId) return;
    const key = draftKey();
    try {
      if (JSON.parse(localStorage.getItem(key) || "{}").text === input.value) localStorage.removeItem(key);
    } catch { /* Storage is optional. */ }
  }

  return {draftTarget, draftKey, saveDraft, restoreDraft, consumeBlank};
}
