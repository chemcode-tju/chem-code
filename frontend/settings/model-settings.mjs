import { fillModelOptions } from "../chat/models.mjs";
import { t } from "../components/i18n.mjs";

const $ = id => document.getElementById(id);

// Configure the built-in provider independently of the local CLI agents.
export function createModelSettings(api) {
  const card = $("chem-agent-settings"), form = $("model-form");
  let detailsRead = false, loginRequest = 0, catalogRequest = 0;
  function notice(message, error=false) {
    const node = $("model-notice");
    node.textContent = t(message);
    node.classList.toggle("error",error);
  }
  let polling;
  let busy = false;
  let savedSettings = null;
  let models = [];
  let manualModel = false;
  let lastAuth = null;
  let chatgptAuthenticated = false;
  let accounts = [];

  function showModels() {
    fillModelOptions($("model-choice"), models, $("model").value.trim(), {
      defaultLabel: $("provider").value === "chatgpt" ? "自动选择" : "请选择模型",
      manual: true,
    });
    $("model-advanced").hidden = !manualModel && (($("provider").value === "chatgpt" && !$("model").value) || models.some(item => item.id === $("model").value));
  }
  function togglePanels() {
    const chatgpt = $("provider").value === "chatgpt";
    $("chatgpt-panel").hidden = !chatgpt;
    $("api-panel").hidden = chatgpt;
    $("model-optional").hidden = !chatgpt;
    $("model").required = !chatgpt;
    $("base-url").required = !chatgpt;
    $("base-url").disabled = chatgpt;
    $("api-key").disabled = chatgpt;
    $("clear-key").hidden = !savedSettings?.has_api_key || savedSettings.provider !== $("provider").value;
    $("model").placeholder = chatgpt ? "留空自动选择可用模型" : "填写服务商提供的模型 ID";
    $("thinking-label").hidden = $("provider").value !== "deepseek";
    showModels();
  }
  function displaySettings(data) {
    manualModel = false;
    savedSettings = data;
    document.dispatchEvent(new CustomEvent("chem:model-settings", {detail:{provider:data.provider,model:data.model,configured:data.provider === "chatgpt" ? undefined : Boolean(data.model && (data.has_api_key || data.provider === "openai-compatible"))}}));
    $("provider").value = data.provider;
    $("base-url").value = data.base_url;
    $("model").value = data.model;
    $("thinking").checked = data.thinking;
    $("api-key").value = "";
    $("api-key").placeholder = data.has_api_key ? "已保存（留空保留）" : "输入 API Key";
    togglePanels();
    modelDirty();
  }
  function modelDirty() {
    const changed=Boolean(savedSettings && ($('api-key').value || $('provider').value!==savedSettings.provider
      || $('model').value.trim()!==savedSettings.model || $('thinking').checked!==savedSettings.thinking
      || ($('provider').value!=='chatgpt' && $('base-url').value.trim()!==savedSettings.base_url)));
    document.dispatchEvent(new CustomEvent('chem:model-dirty',{detail:changed}));
  }
  async function refreshModels(manual = false) {
    const request = ++catalogRequest;
    if ($("provider").value === "chatgpt" && !chatgptAuthenticated) {
      models = []; showModels();
      $("catalog-status").textContent = manual ? "请先登录 ChatGPT。" : "";
      return;
    }
    if (!savedSettings || $("api-key").value || $("provider").value !== savedSettings.provider ||
        (savedSettings.provider !== "chatgpt" && $("base-url").value.trim().replace(/\/$/, "") !== savedSettings.base_url)) {
      models = []; showModels();
      $("catalog-status").textContent = "请先保存连接设置。"; return;
    }
    $("catalog-status").textContent = "正在读取模型列表…";
    try {
      const result = await api("/api/model/models");
      if (request !== catalogRequest) return;
      models = result.models;
      showModels();
      $("catalog-status").textContent = models.length ? "" : "未发现模型。";
    } catch (error) {
      if (request !== catalogRequest) return;
      models = []; showModels();
      $("catalog-status").textContent = error.message;
    }
  }
  async function save() {
    if (!form.reportValidity()) throw new Error("请完整填写模型设置。");
    displaySettings(await api("/api/model/settings", { method: "PUT", body: JSON.stringify({
      provider: $("provider").value, model: $("model").value.trim(),
      base_url: $("provider").value === "chatgpt" ? "https://api.deepseek.com" : $("base-url").value.trim(),
      api_key: $("api-key").value || null, thinking: $("thinking").checked,
    }) }));
  }
  async function action(operation) {
    if (busy) return;
    busy = true;
    form.setAttribute("aria-busy", "true");
    form.querySelectorAll("button,select").forEach((node) => { node.disabled = true; });
    try { await operation(); }
    catch (error) { notice(error.message || "无法连接服务，请稍后重试。", true); }
    finally {
      busy = false;
      form.removeAttribute("aria-busy");
      form.querySelectorAll("button,select").forEach((node) => { node.disabled = false; });
      togglePanels();
    }
  }
  async function refreshLogin() {
    clearTimeout(polling);
    const request = ++loginRequest;
    const data = await api("/api/model/chatgpt/status");
    if (request !== loginRequest || $("provider").value !== "chatgpt") return;
    chatgptAuthenticated = Boolean(data.authenticated);
    if (savedSettings?.provider === "chatgpt") document.dispatchEvent(new CustomEvent("chem:model-settings", {detail:{provider:"chatgpt",model:savedSettings.model,configured:chatgptAuthenticated}}));
    const labels = { starting: "正在启动授权…", waiting: "请在官方页面完成授权。", complete: "授权完成。", failed: "登录失败，请重新授权。", expired: "授权已超时，请重新登录。", cancelled: "已取消登录。", idle: "尚未登录 ChatGPT。" };
    const pending = ["starting", "waiting"].includes(data.login.state);
    $("chatgpt-status").textContent = pending ? labels[data.login.state] : data.authenticated
      ? data.authentication_mode === "codex" ? "已连接（旧授权）" : "已登录 ChatGPT。"
      : labels[data.login.state] || "尚未登录。";
    if (data.login.state === "failed" && data.login.error) notice(data.login.error, true);
    accounts = data.accounts || [];
    const select = $("chatgpt-account");
    select.hidden = select.labels[0].hidden = !accounts.length;
    select.replaceChildren(new Option(t("选择已保存的账号"), ""), ...accounts.map(item => {
      const option = new Option(item.label,item.id);
      option.dataset.noI18n = "";
      return option;
    }));
    select.value = data.active_account || "";
    $("browser-login").hidden = pending || data.authenticated;
    $("cancel-login").hidden = !pending;
    $("provider-connections").hidden = pending;
    $("chatgpt-logout").hidden = !data.authenticated;
    $("add-account").hidden = !accounts.length && !data.authenticated;
    $("device-login").hidden = data.legacy_available === false;
    const url = data.login.url;
    let valid = false;
    try { valid = url && ["https://auth.openai.com", "https://chatgpt.com"].includes(new URL(url).origin); } catch { /* Ignore invalid URLs. */ }
    $("authorization").hidden = !pending || (!valid && !data.login.code);
    $("authorization-link").hidden = !valid;
    if (pending && valid) $("authorization-link").href = url;
    else $("authorization-link").removeAttribute("href");
    $("device-code-row").hidden = !data.login.code;
    $("device-code").textContent = pending && data.login.code || "";
    clearTimeout(polling);
    if (pending) polling = setTimeout(() => refreshLogin().catch((error) => notice(error.message, true)), 2000);
    const identity = `${data.authentication_mode}:${data.active_account}:${data.authenticated}`;
    if (lastAuth !== null && lastAuth !== identity) await refreshModels();
    lastAuth = identity;
  }
  $("provider").addEventListener("change", () => {
    ++loginRequest;
    ++catalogRequest;
    clearTimeout(polling);
    notice("");
    manualModel = false;
    models = [];
    $("api-key").value = "";
    $("model").value = $("provider").value === "deepseek" ? "deepseek-flash" : "";
    if ($("provider").value === "deepseek") $("base-url").value = "https://api.deepseek.com";
    else if ($("provider").value === "openai-compatible") $("base-url").value = "";
    $("catalog-status").textContent = "请先保存连接设置。";
    $("api-key").placeholder = "输入 API Key";
    togglePanels();
    if ($("provider").value === "chatgpt") void action(refreshLogin);
  });
  function connectionChanged() {
    ++catalogRequest;
    models = [];
    showModels();
    $("catalog-status").textContent = "请先保存连接设置。";
  }
  $("base-url").addEventListener("input", connectionChanged);
  $("api-key").addEventListener("input", connectionChanged);
  $("model-choice").addEventListener("change", () => {
    if ($("model-choice").value === "__manual__") { manualModel = true; $("model-advanced").hidden = false; $("model").focus(); return; }
    manualModel = false;
    $("model").value = $("model-choice").value;
    $("model-advanced").hidden = Boolean($("model").value) || $("provider").value === "chatgpt";
  });
  $("model").addEventListener("input", showModels);
  form.addEventListener("input",modelDirty);
  form.addEventListener("change",modelDirty);
  $("refresh-models").addEventListener("click", () => action(() => refreshModels(true)));
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    action(async () => { await save(); notice("已保存"); await refreshModels(); });
  });
  $("test-model").addEventListener("click", () => action(async () => {
    await save(); notice("设置已保存，正在测试 AI 响应…");
    const result = await api("/api/model/test", { method: "POST" });
    notice(`连接成功：${result.answer}`);
  }));
  async function login(method, newAccount = false) {
    const accountId = newAccount ? null : $("chatgpt-account").value || null;
    await save();
    await api("/api/model/chatgpt/login", { method: "POST", body: JSON.stringify({ method, new_account: newAccount, account_id: accountId }) });
    notice("已启动 ChatGPT 授权，请完成官方登录页面上的操作。");
    await refreshLogin();
  }
  for (const method of ["browser", "device"]) $(`${method}-login`).addEventListener("click", () => action(() => login(method)));
  $("add-account").addEventListener("click", () => action(() => login("browser", true)));
  $("chatgpt-account").addEventListener("change", () => action(async () => {
    if (!$("chatgpt-account").value) return;
    if (!accounts.find((item) => item.id === $("chatgpt-account").value)?.authenticated) {
      await login("browser"); return;
    }
    await api("/api/model/chatgpt/account", { method: "POST", body: JSON.stringify({ account_id: $("chatgpt-account").value }) });
    await refreshLogin();
  }));
  $("cancel-login").addEventListener("click", () => action(async () => { await api("/api/model/chatgpt/cancel", { method: "POST" }); await refreshLogin(); }));
  $("chatgpt-logout").addEventListener("click", () => action(async () => {
    const result = await api("/api/model/chatgpt/logout", { method: "POST" });
    await refreshLogin();
    notice(result?.remote_revoked === false ? "已退出本地登录，远端撤销未确认；可在 ChatGPT 用量设置中断开应用。" : "已退出本研究空间的 ChatGPT 登录。");
  }));
  $("clear-key").addEventListener("click", () => action(async () => {
    await api("/api/model/settings/key", { method: "DELETE" });
    displaySettings(await api("/api/model/settings")); await refreshModels();
    notice("已删除保存的 API Key，并切换为 ChatGPT 登录方式。");
  }));
  window.addEventListener("pagehide", () => {
    ++loginRequest;
    ++catalogRequest;
    clearTimeout(polling);
  });


  async function loadDetails() {
    if (detailsRead || !card.open || !savedSettings) return;
    if ($("provider").value === "chatgpt") await refreshLogin();
    await refreshModels();
    detailsRead = true;
  }
  function load() {
    if (savedSettings && (!card.open || detailsRead)) return;
    return action(async () => {
      if (!savedSettings) displaySettings(await api("/api/model/settings"));
      await loadDetails();
    });
  }
  card.addEventListener("toggle", () => { if (card.open) void load(); });
  return {load};
}
