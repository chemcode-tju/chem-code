import {t} from "../components/i18n.mjs";
import {externalContextView} from "./external-context.mjs";

const $ = id => document.getElementById(id);

/** Native context reads and manual compaction are scoped to one chat and login. */
export function createContextMeter({api, state, inChat, toast, updateControls}) {
  let contextGeneration = 0;
  let nativeContext = null;
  let contextSignature = "";
  let contextRequest = null;
  const nativeContextSynced = new Set();
  let contextPolling = false;

  function syncControls(locked) {
    const external = state.health?.agent_backend && state.health.agent_backend !== "builtin";
    const view = nativeContext ? externalContextView(nativeContext) : null;
    $("compact-context").hidden = !state.sessionId || (external && !view?.manual);
    $("compact-context").disabled = locked || !state.sessionId ||
      (external ? !view || view.disabled : !state.health?.model_configured);
  }

  function setMeter(percent = null) {
    const ring = $("context-ring");
    $("context-percent").hidden = percent === null;
    $("context-percent").textContent = percent === null ? "" : `${percent}%`;
    ring.style.setProperty("--used", String(Math.min(100, Math.max(0, percent || 0))));
    ring.toggleAttribute("data-used", percent > 0);
    const label = t("上下文用量") + (percent === null ? "" : ` · ${percent}%`);
    ring.title = label;
    ring.setAttribute("aria-label", label);
  }

  function resetContextMeter(message = "暂无对话记录。") {
    contextGeneration++;
    nativeContext = null;
    contextSignature = "";
    contextRequest = null;
    $("context-extra").hidden = true;
    $("context-extra").open = false;
    $("context-ring").hidden = Boolean(state.health?.agent_backend && state.health.agent_backend !== "builtin");
    $("native-context-details").replaceChildren();
    $("native-context-details").hidden = true;
    $("context-budget").hidden = false;
    $("context-summary").hidden = false;
    setMeter();
    $("context-panel").close();
    $("context-status").textContent = t("上下文用量");
    $("context-budget").textContent = t(message);
    $("context-summary").textContent = "";
  }

  async function refreshContext() {
    const id = state.sessionId;
    if (!id) { resetContextMeter(); return; }
    const generation = ++contextGeneration;
    try {
      const info = await api(`/sessions/${encodeURIComponent(id)}/context`);
      if (id !== state.sessionId || generation !== contextGeneration) return;
      if (info.managed_by) {
        const signature = JSON.stringify(info) + document.documentElement.lang;
        if (signature === contextSignature) return;
        contextSignature = signature;
        nativeContext = info;
        const view = externalContextView(info, document.documentElement.lang || 'zh-CN');
        setMeter(view.percent);
        $("context-ring").hidden = !view.visible;
        $("context-status").textContent = view.title;
        const usage = view.rows.find(([label])=>label === "上下文" || label === "上下文窗口");
        $("context-budget").hidden = false;
        $("context-budget").textContent = usage?.[1] || t("暂无用量数据");
        $("context-summary").hidden = true;
        const details = $("native-context-details");
        details.replaceChildren();
        for (const [label, value] of view.rows.filter(row => row !== usage)) {
          const term = document.createElement('dt'), description = document.createElement('dd');
          term.textContent = t(label); description.textContent = t(value);
          details.append(term, description);
        }
        details.hidden = !details.childElementCount;
        $("context-extra").hidden = details.hidden && !view.manual;
        updateControls();
        // One read-only native resume for old sessions; polling below only reads platform state.
        const syncKey = `${id}:${info.managed_by}`;
        if (info.has_thread && !info.updated_at && !info.busy && info.operation?.state !== "running" &&
            !nativeContextSynced.has(syncKey)) {
          nativeContextSynced.add(syncKey);
          void api(`/sessions/${encodeURIComponent(id)}/context/refresh?operation_id=${crypto.randomUUID()}`, {method:'POST'}).catch(() => {});
        }
        return;
      }
      nativeContext = null;
      contextSignature = '';
      $("context-ring").hidden = false;
      $("native-context-details").hidden = true;
      $("context-budget").hidden = false;
      $("context-summary").hidden = false;
      updateControls();
      const used = info.estimated_input_tokens, capacity = info.input_budget_tokens;
      const available = Number.isFinite(used) && Number.isFinite(capacity) && capacity > 0;
      const percent = available ? Math.round(100 * used / capacity) : null;
      setMeter(percent);
      $("context-status").textContent = t("上下文用量");
      $("context-extra").hidden = $("compact-context").hidden && !info.summary;
      $("context-budget").textContent = available ? `≈ ${used.toLocaleString()} / ${capacity.toLocaleString()} tokens` : t("暂无用量数据");
      $("context-summary").textContent = info.summary || "";
      $("context-summary").hidden = !info.summary;
    } catch (error) {
      if (id !== state.sessionId || generation !== contextGeneration) return;
      contextSignature = "";
      nativeContext = null;
      $("native-context-details").hidden = true;
      syncControls(state.busy || state.loading);
      setMeter();
      $("context-status").textContent = t("上下文用量");
      $("context-extra").hidden = true;
      $("context-budget").hidden = false;
      $("context-budget").textContent = error.message;
      $("context-summary").textContent = "";
    }
  }
  $("compact-context").onclick = async () => {
    if (!state.sessionId || $("compact-context").disabled) return;
    const id = state.sessionId, external = Boolean(nativeContext);
    const account = state.accountVersion;
    if (contextRequest?.session !== id) contextRequest = {session: id, id: crypto.randomUUID()};
    state.busy = true; updateControls();
    try {
      const result = await api(`/sessions/${encodeURIComponent(id)}/context/compact?operation_id=${contextRequest.id}`, { method: "POST" });
      if (account !== state.accountVersion) return;
      contextRequest = null;
      if (state.sessionId === id) await refreshContext();
      toast(external ? "已交给 Agent 压缩。" : result.context.summary_calls ? "历史已压缩" : "当前无需压缩");
    } catch (error) {
      if (account === state.accountVersion) toast(error.message);
    } finally {
      if (account === state.accountVersion) {
        state.busy = false;
        updateControls();
      }
    }
  };
  setInterval(async () => {
    if (document.hidden || !state.sessionId || state.loading || contextPolling) return;
    if (state.health?.agent_backend === 'builtin' || !inChat()) return;
    contextPolling = true;
    try { await refreshContext(); } finally { contextPolling = false; }
  }, 4000);

  function clearAccount() {
    nativeContextSynced.clear();
    resetContextMeter();
  }
  return {refresh:refreshContext, reset:resetContextMeter, syncControls, clearAccount};
}
