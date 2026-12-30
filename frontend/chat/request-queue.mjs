import {t} from "../components/i18n.mjs";
import {buildTurns} from "../components/core.mjs";

function sameIds(left, right) {
  return Array.isArray(left) && left.length === right.length &&
    left.every((id, index) => id === right[index]);
}

/** An unchanged send after a lost response must resolve to the same server receipt.
 * The retry action always references the original body. The composer uses its visible files.
 */
export function requestForDraft(draft, previous) {
  if (previous?.request_id &&
      previous.session_id === draft.session_id && previous.message === draft.message &&
      previous.context === draft.context && previous.model === draft.model &&
      sameIds(previous.file_ids, draft.file_ids) && sameIds(previous.structure_ids, draft.structure_ids)) {
    return previous;
  }
  return {...draft, request_id:crypto.randomUUID()};
}

export function receiptSignature(receipt) {
  return JSON.stringify([receipt.updated_at, receipt.active_run_id,
    receipt.requests.map(item => [
      item.id, item.run_id, item.status, item.error, item.tools, item.steps, item.guidance,
      item.native_steer, item.editable, item.retryable, item.status === "queued" ? item.body?.message : null,
    ])]);
}

function needsHistory(state, receipt) {
  return state.recovering || receipt.updated_at !== state.loadedAt ||
    state.runs.some(run => run.status === "running" && run.id !== receipt.active_run_id);
}

/** Polling may replace a conversation only if no newer navigation or send has superseded it. */
export function createRequestQueue({state, read, api, onMetadata, onAccepted, onActivity, onHistory, render}) {
  let current = null;

  function startWrite() {
    current = null;
    state.busy = true;
    return state.accountVersion;
  }

  async function submit(body, {retry = false} = {}) {
    const version = state.accountVersion;
    const path = retry ? "/chat/requests?retry=true" : "/chat/requests";
    const receipt = await api(path, {method:"POST", body:JSON.stringify(body)});
    if (version !== state.accountVersion) return;
    if (!receipt || !receipt.status || receipt.id !== body.request_id ||
        (receipt.session_id && receipt.session_id !== body.session_id)) {
      // Preserve an unconfirmed draft even if the HTTP response itself said "OK".
      throw new Error(t("响应不完整，请重试。"));
    }
    // Even an immediate repeat failure can have exactly the last poll's signature.
    state.chatSignature = "";
    if (["queued", "running"].includes(receipt.status)) {
      state.outbox = [...state.outbox.filter(item => item.id !== receipt.id), {...receipt, body}];
    }
  }

  async function sync() {
    const id = state.sessionId, generation = state.navigation;
    if (!id || state.loading || state.busy || current?.generation === generation || document.hidden) return;
    const request = current = {generation};
    const stale = () => current !== request || id !== state.sessionId || generation !== state.navigation || state.busy;
    const base = "/sessions/" + encodeURIComponent(id);
    try {
      const receipt = await read(base + "/chat-requests?compact=true");
      if (stale()) return;
      if (state.retryMetadata) onMetadata(id, generation);
      const signature = receiptSignature(receipt);
      const accepted = state.pending?.request;
      const delivered = accepted && receipt.requests.some(item => item.id === accepted.request_id);
      if (delivered) {
        state.pending = null;
        onAccepted(accepted);
      }
      state.receipts = receipt.requests;
      const recovering = state.recovering;
      if (!delivered && !recovering && signature === state.chatSignature) return;
      onActivity(id, Boolean(receipt.active_run_id));
      if (needsHistory(state, receipt)) {
        const [session, runs] = await Promise.all([
          read(base), read(base + "/runs?limit=100&compact=true"),
        ]);
        if (stale()) return;
        state.runs = runs;
        state.turns = buildTurns(session.messages, runs);
        state.loadedAt = session.updated_at;
        state.recovering = false;
        onHistory(id, session, recovering);
      }
      const completed = new Set(state.runs.filter(run => run.status === "completed").map(run => run.id));
      state.outbox = receipt.requests.filter(item =>
        !["completed", "withdrawn"].includes(item.status) && !completed.has(item.run_id));
      state.chatSignature = signature;
      render({restore:recovering});
    } catch { /* Leave saved messages and drafts visible during a service restart. */ }
    finally { if (current === request) current = null; }
  }

  return {sync, startWrite, submit};
}
