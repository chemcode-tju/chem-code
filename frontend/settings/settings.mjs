import { initAppearance } from "./appearance.mjs";
import { createAgentSettings } from "./agent-settings.mjs";
import { createHostingSettings } from "./hosting-settings.mjs";
import { getLanguage, setLanguage, translateUI } from "../components/i18n.mjs";
import { createModelSettings } from "./model-settings.mjs";
import { createComputeSettings } from "./compute-settings.mjs";
import { createKnowledgeSettings } from "./knowledge-settings.mjs";
import { createEnvironmentSettings } from "./environment-settings.mjs";
import { createMcpSettings } from "./mcp-settings.mjs";
import { createTaskAgentSettings } from "./task-agent-settings.mjs";
const $ = (id) => document.getElementById(id);
const pageParams = new URLSearchParams(location.search);
const session = pageParams.get("session");
const sessionQuery = session ? "?" + new URLSearchParams({session}) : "";
const workspaceHref = "/" + sessionQuery;
document.querySelector(".close-settings").href = workspaceHref;
// Only the same-origin workspace may host the settings controls and their messages.
let embedded = false;
if (parent !== window && pageParams.get("embed") === "1") {
  try { embedded = parent.location.origin === location.origin; } catch { /* Foreign host. */ }
}
document.documentElement.classList.toggle("embedded-settings", embedded);
if (embedded && parent.document.documentElement.dataset.nativeToolbar === "1") {
  document.documentElement.dataset.nativeSheet = "1";
}
const compactLayout = (embedded ? parent : window).matchMedia("(max-width:767px)");
function syncNavigationLayout() {
  document.documentElement.classList.toggle("compact-settings", compactLayout.matches);
  document.querySelector(".settings-sidebar nav").setAttribute("aria-orientation", compactLayout.matches ? "horizontal" : "vertical");
}
syncNavigationLayout();
compactLayout.addEventListener("change", syncNavigationLayout);
function closeSettings() {
  if (embedded) parent.postMessage({type:"chem:close-settings"}, location.origin);
  else location.assign(workspaceHref);
}
document.querySelector(".close-settings").addEventListener("click", (event) => {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault(); closeSettings();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !document.querySelector("dialog[open]")) {
    event.preventDefault(); closeSettings();
  }
});

async function api(path, options = {}) {
  const response = await fetch(path, { ...options, headers: { "Content-Type": "application/json" } });
  const data = await response.json().catch(() => null);
  if (response.status === 401) { (embedded ? parent : window).location.assign(workspaceHref); throw new Error("请先登录研究空间。"); }
  if (!response.ok) {
    const error = new Error(data?.error?.message || "设置未保存，请检查输入格式。也请确认远程服务使用 HTTPS。");
    error.code = data?.error?.code;
    throw error;
  }
  return data;
}

function notice(text) {
  $("notice").textContent = text;
  $("notice").classList.add("error");
}

initAppearance();
api("/auth/status").then((data) => {
  $("settings-account").hidden = !data.enabled || !data.user;
  if (!data.enabled || !data.user) return;
  const name = data.user.username;
  $("settings-username").setAttribute("data-no-i18n", "");
  $("settings-username").textContent = name;
  $("settings-avatar").textContent = name.slice(0, 1).toUpperCase();
  $("settings-logout").hidden = false;
}).catch((error) => notice(error.message));
$("settings-logout").addEventListener("click", async () => {
  const button = $("settings-logout");
  button.disabled = true;
  try {
    await api("/auth/logout", {method:"POST"});
    (embedded ? parent : window).location.assign("/");
  } catch (error) {
    button.disabled = false;
    $("appearance-notice").textContent = error.message;
  }
});

const modelSettings = createModelSettings(api);
const computeSettings = createComputeSettings(focusSettingsTab,api);
const agentSettings = createAgentSettings(api);
const taskAgentSettings = createTaskAgentSettings(api);
const hostingSettings = createHostingSettings(api, hosting => {
  document.documentElement.classList.add("local-agent-settings");
  void taskAgentSettings.load(hosting);
});
const knowledgeSettings = createKnowledgeSettings(api);
const environmentSettings = createEnvironmentSettings(api);
createMcpSettings(api);
function showSettingsPanel() {
  const aliases = { general: "appearance", account: "appearance", "model-form": "agent", model: "agent" };
  const hash = embedded ? new URLSearchParams(location.search).get("tab") : location.hash.slice(1);
  const requested = Object.hasOwn(aliases, hash) ? aliases[hash] : hash;
  const selected = tabs.find(tab => tab.dataset.tab === requested)?.dataset.tab ?? "appearance";
  document.querySelectorAll("[data-panel]").forEach((panel) => { panel.hidden = panel.dataset.panel !== selected; });
  document.querySelectorAll("[data-tab]").forEach((tab) => {
    tab.setAttribute("aria-selected", String(tab.dataset.tab === selected));
    tab.tabIndex = tab.dataset.tab === selected ? 0 : -1;
  });
  $("notice").hidden = selected !== "agent";
  document.querySelector("main").scrollTop = 0;
  if (compactLayout.matches) document.querySelector('[data-tab][aria-selected="true"]')?.scrollIntoView({block:"nearest", inline:"nearest"});
  if (embedded) parent.postMessage({type:"chem:settings-tab", tab:selected}, location.origin);
  computeSettings.activate(selected);
  void knowledgeSettings.activate(selected);
  void environmentSettings.activate(selected);
  if (selected !== "agent") return;
  void hostingSettings.load().then(() => agentSettings.load()).catch(error => {
    if (error.code !== "automation_local_only") notice(error.message);
  });
  void modelSettings.load();
}
const tabs = [...document.querySelectorAll("[data-tab]")];
function selectTab(key) {
  // Nested documents must not push history entries ahead of the host dialog.
  if (!embedded && location.hash !== "#" + key) {
    location.hash = key;
    return;
  }
  if (embedded) {
    const url = new URL(location.href);
    url.searchParams.set("tab", key);
    history.replaceState(null, "", url);
  }
  showSettingsPanel();
}
function focusSettingsTab(key) {
  selectTab(key);
  tabs.find(tab => tab.dataset.tab === key)?.focus();
}
if (embedded) document.addEventListener("click", (event) => {
  const link = event.target.closest?.('a[href^="#"]');
  if (link && tabs.some(tab => tab.dataset.tab === link.hash.slice(1))) {
    event.preventDefault(); focusSettingsTab(link.hash.slice(1));
  }
});
tabs.forEach((tab) => {
  tab.addEventListener("click", () => selectTab(tab.dataset.tab));
  tab.addEventListener("keydown", (event) => {
    const offset = {ArrowDown:1, ArrowRight:1, ArrowUp:-1, ArrowLeft:-1}[event.key];
    if (!offset && !["Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const visible = tabs.filter(item => !item.hidden);
    const index = visible.indexOf(tab);
    const next = event.key === "Home" ? 0 : event.key === "End" ? visible.length - 1 : (index + offset + visible.length) % visible.length;
    visible[next].click(); visible[next].focus();
  });
});
window.addEventListener("hashchange", showSettingsPanel);
showSettingsPanel();
$("language").value = getLanguage();
$("language").addEventListener("change", () => setLanguage($("language").value));
window.addEventListener("languagechange", () => { $("language").value = getLanguage(); translateUI(); });
translateUI();
window.chemistrySettingsReady?.();
