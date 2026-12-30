import {createDraftStorage} from "./chat/draft-storage.mjs";
import {linkStructures} from "./chat/structure-actions.mjs";
import {icon} from "./components/icons.mjs";
import {createAttention, createDelivery, createSideChat, createTargetMenu, guidanceRows} from "./chat/chat-workspace.mjs";
import {createContextMeter} from "./chat/context-meter.mjs";
import {createApi} from "./components/api.mjs";
import {createChatBranches} from "./chat/chat-branch.mjs";
import {createSessionSidebar} from "./workspace/sidebar-sessions.mjs";
import {createChatSummary} from "./chat/chat-summary.mjs";
import {createSidebarLayout} from "./workspace/sidebar-layout.mjs";
import {installShortcuts} from "./workspace/workspace-shortcuts.mjs";
import {createWorkspaceHistory} from "./workspace/workspace-history.mjs";
import {installDesktopToolbar} from './workspace/desktop-chrome.mjs';
import {createResearch} from './workspace/research.mjs';
import {createWorkspaceFiles} from "./workspace/files/workspace-files.mjs";
import {createFileBrowser} from "./workspace/files/file-browser.mjs";
import {userQuestions} from './chat/user-questions.mjs';
import {activityOpen, activitySteps, initAnswerControls, initDeferredActivities, capacityNotice} from "./chat/answer-ui.mjs";
import {createTurnView} from "./chat/turn-view.mjs";
import {liveAnswer} from "./chat/live-answer.mjs";
import {addressDraft, groupMessages} from "./chat/group-messages.mjs";
import {createProgressFeed} from './workspace/compute/progress-feed.mjs';
import { settingsHref, initSettingsDialog } from "./settings/settings-dialog.mjs";
import {initWorkspaceControls} from './workspace/workspace-controls.mjs';
import { createProjectDesk } from "./projects/project-desk.mjs";
import { initInspectorTabs } from "./workspace/inspector-tabs.mjs";
import {createStructureBridge, createStructureDocuments, isStructureName} from "./viewers/structure-links.mjs";
import { createCalculations } from "./workspace/compute/calculations.mjs?v=20261102-general-plans";
import {initMonitorWakes} from "./workspace/compute/monitor-wakes.mjs";
import {createContinuation} from "./projects/continuation.mjs";
import {createBatchNotices} from "./projects/continuation-notices.mjs";
import {initJobMonitor} from "./workspace/compute/job-monitor.mjs";
import {initJobBoard} from "./workspace/compute/job-board.mjs";
import {createMemoryWorkspace} from "./workspace/memory.mjs";
import { createNotifications } from "./workspace/notifications.mjs";
import { createChatModelPicker } from "./chat/chat-models.mjs";
import { t } from "./components/i18n.mjs";
import {createFileUploads, contextFiles} from "./workspace/files/files.mjs";
import { createProjectNavigation } from "./projects/projects.mjs";
import { initDraftEditor } from "./chat/draft-editor.mjs";
import { workspaceCommands } from "./workspace/workspace-commands.mjs";
import { createChatTools, initScrollToLatest } from "./chat/chat-tools.mjs";
import { projectMaterials } from "./projects/project-materials.mjs";
import {isProjectEvent} from "./projects/project-view.mjs";
import { buildTurns, createMarkdownRenderer, escapeHtml } from "./components/core.mjs";

const $ = (id) => document.getElementById(id);
const markdown = globalThis.markdownit ? createMarkdownRenderer(globalThis.markdownit) : {
  render: (text) => `<p>${escapeHtml(text).replace(/\n/g, "<br>")}</p>`,
};
const state = {
  sessions: [], sessionId: null, draftProject: null, startingSession: null,
  turns: [], runs: [], pending: null, health: null,
  outbox: [], chatSignature: "",
  busy: false, loading: false, recovering: false, metadataLoading: false, retryMetadata: false,
  hasMore: false, navigation: 0,
  auth: { enabled: false, user: null }, accountVersion: 0,
};
const api = createApi({
  version:() => state.accountVersion,
  onUnauthorized(error) {
    if (error.code === "authentication_required") showLogin(t("登录已过期，请重新登录。"));
  },
});
const splitWorkspace = matchMedia("(min-width:688px)");
const chatBranches = createChatBranches({
  api, state, toast, locked:navigationLocked, open:goToMessage,
  refresh:()=>refreshSessions(false), focus:()=>$("message-input").focus(),
});
const setDockMaximized = initWorkspaceControls({closeInspector:()=>setInspectorOpen(false), onMaximized:syncDrawerAccessibility});
const jobMonitor = initJobMonitor(() => state.sessionId);
const monitorTasks = initMonitorWakes(() => state.sessionId);
const showResults = (project,job)=>materials.open(project,null,job);
const batchNotices = createBatchNotices({
  root:$('conversation'), scroll:$('chat-scroll'), markdown, open:showResults,
  chat:()=>({session:state.sessionId,project:projectNavigation.current,turns:state.turns}),
  history:shown=>progressFeed.setHistory(state.sessionId,state.turns.filter(turn=>!isProjectEvent(turn.event) && !shown.has(turn.event))),
});
const continuation = createContinuation({
  api, toast, tasks:monitorTasks,
  catalog:(...args)=>chatModels.catalog(...args),
  showTasks:()=>setWorkspace('tasks',{navigate:true}),
  showQueue:()=>setWorkspace('monitor',{navigate:true}),
  showResults, onBatches:batchNotices.sync,
  open(item) {
    if (navigationLocked()) return toast(t('对话正在处理请求，请稍后打开。'));
    void openMonitoredStep(item).catch(error=>toast(t(error.message)));
  },
});
const jobBoard = initJobBoard();
const workspaces = {
  chat: {path:"/", entry:"chat-workspace-entry", panel:"chat-panel", heading:"conversation-title"},
  research: {path:"/research", entry:"research-entry", panel:"research-page", heading:"research-heading"},
  monitor: {path:"/monitor", entry:"job-monitor-entry", panel:"queue-page", heading:"queue-heading"},
  tasks: {path:"/monitor/tasks", entry:"monitor-tasks-entry", panel:"monitor-tasks-page", heading:"monitor-tasks-heading"},
  board: {path:"/monitor/board", entry:"job-board-entry", panel:"job-board-page", heading:"job-board-heading"},
  memory: {path:"/memory", entry:"memory-entry", panel:"memory-page", heading:"memory-heading"},
};
let activeWorkspace = "chat";
const projectWindow = new URLSearchParams(location.search).get('project_window') === '1';
$('project-context').toggleAttribute('data-project-window', projectWindow);
let restoreChatInspector = false;
const sidebar = createSidebarLayout({
  workspace:() => activeWorkspace,
  onChange:syncDrawerAccessibility,
  focusPage:() => (activeWorkspace === "chat" ? chatHeading() : $(workspaces[activeWorkspace].heading)).focus({preventScroll:true}),
  restoreDock:() => setDockMaximized(false),
});
const navigationHistory = createWorkspaceHistory({
  current:() => ({workspace:activeWorkspace, session:state.sessionId, project:state.draftProject}),
  locked:navigationLocked,
  available:({workspace, project}) => (workspace === "chat" || !$(workspaces[workspace].entry).hidden) &&
    (!project || projectNavigation.choices.some(item => item.id === project)),
  async visit({workspace, session, project}) {
    setWorkspace(workspace, {navigate:true, chatSession:session, record:false});
    if (session && session !== state.sessionId) await selectSession(session);
    else if (!session && (state.sessionId || state.draftProject !== project)) {
      newConversation({restoreSavedDraft:true, projectId:project});
    }
    (activeWorkspace === 'chat' ? chatHeading() : $(workspaces[activeWorkspace].heading)).focus({preventScroll:true});
  },
});
initAnswerControls({root:document.body,answer:i=>state.turns[i]?.answer,toast});
initDeferredActivities({root:$("conversation"), resolve:id=>state.turns.find((turn,index)=>String(turn.run?.id || index)===id)});

const chatPositions=new Map();
let restorePosition=false;
let toastTimer;
let chatModels, chatSummary;
let inspectorSession = null;
let firstVisitId = null;
const contextMeter = createContextMeter({
  state, api, toast, updateControls, inChat:() => activeWorkspace === "chat",
});
const {reset:resetContextMeter, refresh:refreshContext} = contextMeter;

async function openMonitoredStep(item) {
  await openWorkspaceSession(item.session_id, item.plan_id);
  if (state.sessionId !== item.session_id || activeWorkspace !== 'chat') return;
  if (!item.plan_id) return;
  selectInspectorTab('calculation');
  if (item.node_id) {
    await calculations.openStep({
      session:item.session_id, plan:item.plan_id, node:item.node_id, job_id:item.job_id,
    }, {fromNotice:true});
  } else await calculations.refresh({selectPlan:item.plan_id});
}
const notifications = createNotifications({api, navigationLocked, toast, open:openMonitoredStep});
const memoryWorkspace = createMemoryWorkspace({api, markdown, updateLocation:rememberMemoryLocation, openSession:openWorkspaceSession});
const inspectorTabs = initInspectorTabs((open, {persist = true} = {}) => {
  if (open) sidebar.close();
  setInspectorOpen(open, {focus:false, persist});
}, () => viewer.reset());
const selectInspectorTab = inspectorTabs.select;
const viewer = createStructureBridge({selectTab:selectInspectorTab, toast});
const structureDocuments = createStructureDocuments({inspector:inspectorTabs, toast});
function appendDraft(text) {
  const field = $("message-input");
  if (state.loading || field.disabled) return;
  const updated = field.value + (field.value ? "\n\n" : "") + text;
  if (updated.length > (field.maxLength > 0 ? field.maxLength : 20000)) {
    toast(t("草稿过长，请缩短选区。"));
    return;
  }
  field.value = updated;
  field.dispatchEvent(new Event("input", {bubbles:true}));
  if (!splitWorkspace.matches) setInspectorOpen(false);
  field.focus();
  field.setSelectionRange(updated.length, updated.length);
  field.scrollTop = field.scrollHeight;
}
const fileBrowser = createFileBrowser({api, session:()=>state.sessionId, viewer:structureDocuments, appendDraft});
const research = createResearch({
  api, toast,
  navigate: () => setWorkspace('research', {navigate:true}),
  async open(item) {
    if (navigationLocked()) {
      toast(t('对话正在处理请求，请稍后打开。'));
      return;
    }
    await openWorkspaceSession(item.session, item.plan);
    if (state.sessionId !== item.session || activeWorkspace !== 'chat') return;
    if (item.file_id) {
      if (isStructureName(item.name)) fileBrowser.openAttachmentStructure(item.file_id, item.name);
      else {
        selectInspectorTab('file');
        await fileBrowser.openAttachment(item.file_id, item.name, item.path);
      }
    } else if (item.plan) {
      selectInspectorTab('calculation');
      await calculations.openStep(item);
    }
  },
});
$("compare-session").onclick = () => research.filterSession(state.sessionId);
const sideChat = createSideChat({api,state,markdown,toast,catalog:(...args)=>chatModels.catalog(...args)});
const delivery = createDelivery({api,state,toast,sync:syncChat,save:onDraftInput});
const targetMenu = createTargetMenu({api,state,toast,openFolder(data){
  selectInspectorTab('file');
  return fileBrowser.openProject({host_id:data.host,directory:data.directory});
}});
const attention = createAttention({api,state,toast,open:async id=>{
  await openWorkspaceSession(id); await syncChat(); await chatModels.refreshApprovals();
}, openStep:async item=>{
  await refreshHealth();
  if(state.sessionId!==item.session)return;
  selectInspectorTab('calculation');
  await calculations.openAttention(item);
}});
document.addEventListener('click',async event=>{
  const source=event.target.closest('[data-origin-run]');
  if(!source)return;
  const id=state.sessionId, target=source.dataset.originRun;
  const anchor=()=>document.querySelector(`[data-generated-run="${CSS.escape(target)}"]`);
  if(!anchor()){
    try {
      const runs=[];
      for(let offset=0;id===state.sessionId;offset+=100){
        const page=await api(`/sessions/${id}/runs?limit=100&offset=${offset}&compact=true`);
        runs.push(...page);
        if(page.length<100 || page.some(run=>run.id===target))break;
      }
      if(id!==state.sessionId)return;
      const session=await api('/sessions/'+id);
      if(id!==state.sessionId)return;
      state.runs=runs;state.turns=buildTurns(session.messages,runs);renderConversation(false);
    } catch(error){toast(error.message);return;}
  }
  const row=anchor();
  if(!row){toast(t('未找到来源回复。'));return;}
  if(!splitWorkspace.matches)setInspectorOpen(false);
  row.closest('article').scrollIntoView({block:'start'});
});
document.addEventListener('click', event => {
  const action = event.target.closest('a[data-preview-attachment]');
  if (!action || event.defaultPrevented || event.button || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
  const {previewAttachment:id,previewName:name} = action.dataset;
  if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id) || !name) return;
  event.preventDefault();
  if (isStructureName(name)) fileBrowser.openAttachmentStructure(id,name);
  else {
    selectInspectorTab('file');
    void fileBrowser.openAttachment(id,name);
  }
});
async function syncReport(id,event) {
    if (state.busy || state.loading || state.turns.some(t=>t.event===event)) return;
    const generation = state.navigation;
    const [session,runs] = await Promise.all([api("/sessions/"+id),api("/sessions/"+id+"/runs?limit=100&compact=true")]);
    if (!state.busy && !state.loading && generation===state.navigation && state.sessionId===id) {
      state.runs = runs;
      state.turns = buildTurns(session.messages,runs);
      renderConversation(false);
    }
  }
const progressFeed=createProgressFeed({
  api,getSession:()=>state.sessionId,markdown,
  onStep(item) {
    selectInspectorTab('calculation');
    void calculations.openStep(item, {fromProgress:true}).catch(error => toast(error.message));
  },
  async onFinal(id,key) {
    await syncReport(id,key);
    if(id!==state.sessionId) return false;
    renderConversation(false);
    return state.turns.some(turn=>turn.event===key);
  }
});
const calculations = createCalculations({
  syncReport, refreshProgress:id=>progressFeed.refresh(id),
  onPlans(id, plans) {
    progressFeed.setPlans(id, plans);
    $("compare-session").hidden = !id || !plans.length;
  },
  reviseStep(id,title,planRevision) {
    const field = $("message-input");
    if (!splitWorkspace.matches) setInspectorOpen(false);
    state.revision = {id,title,planRevision};
    $("revision-chip").hidden=false;
    $("revision-chip").textContent="修改："+title;
    $("revision-chip").insertAdjacentHTML("beforeend", icon("close"));
    field.focus();
  },
  viewer, openAttachment:fileBrowser.openAttachmentStructure,
  chatFiles: () => [...state.turns.flatMap(turn => turn.files?.length ? turn.files : contextFiles(turn.context)), ...uploads.files],
  api, getSession: () => state.sessionId,
  isBusy: () => state.busy || state.loading || chatModels?.saving || uploads.uploading,
  toast, onConfirmed: async (id) => { await selectSession(id); await refreshSessions(); },
});

function toast(message) {
  clearTimeout(toastTimer);
  $("toast").textContent = message;
  $("toast").hidden = false;
  toastTimer = setTimeout(() => { $("toast").hidden = true; }, 4200);
}

function rememberSession(id) {
  $("model-status").href = settingsHref("agent", id);
  $("workspace-preferences").href = settingsHref("appearance", id);
  for (const [name, {path, entry}] of Object.entries(workspaces)) {
    if (name === "memory" && activeWorkspace === "memory") continue;
    $(entry).href = workspaceHref(path, id);
  }
  const storageKey = state.auth.user ? `chemistry.session.${state.auth.user.id}` : "chemistry.session";
  // Looking at a worker in a separate window must not change the next main launch.
  if (!projectWindow) {
    try {
      if (id) localStorage.setItem(storageKey, id);
      else localStorage.removeItem(storageKey);
    } catch { /* Storage can be unavailable in a private browser. */ }
  }
  if (history.state?.workspaceSettings || location.pathname === "/memory") return;
  const url = new URL(location.href);
  if (id) url.searchParams.set("session", id);
  else url.searchParams.delete("session");
  history.replaceState(null, "", url);
}

function workspaceHref(path, id) {
  const href = id ? `${path}?session=${encodeURIComponent(id)}` : path;
  return projectWindow ? href + (id ? '&' : '?') + 'project_window=1' : href;
}

function rememberMemoryLocation(params) {
  if (activeWorkspace !== "memory" || location.pathname !== "/memory") return;
  const href = "/memory" + (params.size ? "?" + params : "");
  $("memory-entry").href = href;
  history.replaceState(null, "", href);
}

function syncDrawerAccessibility() {
  const loginRequired = !$("login-screen").hidden;
  const obscured = loginRequired || sidebar.drawer;
  const inspectorHidden = obscured || !document.body.classList.contains("inspector-open");
  const projectOverlay = !inspectorHidden && !splitWorkspace.matches && document.body.hasAttribute("data-project-pane");
  for (const [name, {panel}] of Object.entries(workspaces)) {
    $(panel).inert = obscured || (name === "chat" && (projectOverlay || document.body.classList.contains("dock-max")));
  }
  $("sidebar").inert = loginRequired || projectOverlay;
  $("inspector").inert = inspectorHidden;
  $("inspector").setAttribute("aria-hidden", String(inspectorHidden));
}

function setWorkspace(name, {navigate = false, focus = false, chatSession = state.sessionId, record = true} = {}) {
  sidebar.close({restoreFocus:false});
  if (name === activeWorkspace) {
    if (name === "memory" && !navigate) void memoryWorkspace.activate(location.search);
    if (name === "research" && !navigate) research.activate();
    return;
  }
  const workspace = workspaces[name];
  const entry = $(workspace.entry);
  const chat = name === "chat";
  if (["monitor","board","tasks"].includes(name) && (state.auth.enabled || (entry.hidden && navigate))) return;

  chatSummary?.close();
  if (!chat && activeWorkspace === "chat") {
    restoreChatInspector = document.body.classList.contains("inspector-open");
    setInspectorOpen(false, {focus:false,persist:false});
  }
  if (activeWorkspace === "memory") memoryWorkspace.closeDialogs();
  if (activeWorkspace === "research") research.deactivate();
  activeWorkspace = name;
  for (const [key, view] of Object.entries(workspaces)) {
    $(view.panel).hidden = name !== key;
    $(view.entry).removeAttribute("aria-current");
  }
  entry.setAttribute("aria-current", "page");
  if (navigate) history.pushState(null, "", chat ? workspaceHref(workspace.path, chatSession) : entry.href);

  sidebar.sync();
  if (record && navigate && (!chat || chatSession === state.sessionId)) navigationHistory.record();
  jobMonitor.show(name === "monitor");
  jobBoard.show(name === "board");
  if (name === "tasks") continuation.activate();
  if (chat && restoreChatInspector) setInspectorOpen(true, {focus:false,persist:false});
  if (name === "memory") void memoryWorkspace.activate(location.search);
  if (name === "research") research.activate();
  if (projectNavigation.ready) renderSessions();
  if (focus) (chat ? chatHeading() : $(workspace.heading)).focus({preventScroll:true});
}

function workspaceForPath(path) {
  return Object.keys(workspaces).find(name => workspaces[name].path === path) || "chat";
}

async function openWorkspaceSession(session, plan = null) {
  if (state.busy) return;
  setWorkspace("chat", {navigate:true,chatSession:session});
  if (session !== state.sessionId) await selectSession(session, false, plan);
  else if (plan) await refreshHealth();
  chatHeading().focus({preventScroll:true});
}

function chatHeading() {
  const heading = $("chat-summary-toggle");
  return !heading.disabled && heading.getClientRects().length ? heading : $("message-input");
}

// A status refresh may replace the entire conversation just after a search or branch jump.
// Re-resolve the persisted message number, without keeping detached turns alive.
let locatedMessage = null;
function messageTarget(through) {
  const index = state.turns.findIndex(turn => turn.userThrough === through || turn.answerThrough === through);
  if (index < 0) return null;
  const article = $("conversation").querySelector('[data-turn-index="' + index + '"],[data-batch-index="' + index + '"]');
  if (!article || article.hidden) return null;
  const prompt = state.turns[index].userThrough === through;
  const body = prompt ? article.querySelector(".user-bubble")
    : article.querySelector(".answer-output:not(.activity-draft),.capacity-notice") || article.querySelector(".assistant-body");
  return body || article;
}

function markMessage(target, focus) {
  target.tabIndex = -1;
  target.classList.add("located-message");
  if (focus) target.focus({preventScroll:true});
}

async function goToMessage(session, through) {
  if (navigationLocked() && state.sessionId !== session) {
    toast(t("对话正在处理请求，请稍后打开。"));
    return false;
  }
  await openWorkspaceSession(session);
  if (state.sessionId !== session || activeWorkspace !== "chat") return false;
  sidebar.close();
  setDockMaximized(false);
  if (!splitWorkspace.matches) setInspectorOpen(false, {focus:false, persist:false});
  if (!through) return true;
  const target = messageTarget(through);
  if (!target) {
    toast(t("这条消息暂时无法定位，已打开原对话。"));
    return false;
  }
  const mark = locatedMessage = {session, through, navigation:state.navigation};
  $("conversation").querySelector(".located-message")?.classList.remove("located-message");
  markMessage(target, true);
  target.scrollIntoView({block:target.offsetHeight > $("chat-scroll").clientHeight * .72 ? "start" : "center"});
  setTimeout(() => {
    if (locatedMessage !== mark) return;
    locatedMessage = null;
    $("conversation").querySelector(".located-message")?.classList.remove("located-message");
  }, 2200);
  return true;
}

for (const [name, {entry}] of Object.entries(workspaces)) {
  $(entry).addEventListener("click", event => {
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    setWorkspace(name, {navigate:true,focus:event.detail === 0});
  });
}
$("sidebar-home").addEventListener("click", event => {
  if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  setWorkspace("chat", {navigate:true, focus:event.detail === 0});
});
window.addEventListener("popstate", () => {
  if (history.state?.workspaceSettings || !$("login-screen").hidden) return;
  const workspace = workspaceForPath(location.pathname);
  setWorkspace(workspace);
  if (workspace !== "chat" || state.busy) return navigationHistory.record();
  const id = new URLSearchParams(location.search).get("session");
  if (id === state.sessionId) return navigationHistory.record();
  if (id) void selectSession(id, true);
  else newConversation({restoreSavedDraft:true});
});

function inspectorKey(id) {
  return "chemistry.inspector." + (state.auth.user?.id || "local") + "." + (id || "draft");
}
function saveInspector(id) {
  const open = document.body.classList.contains("inspector-open");
  try { localStorage.setItem(inspectorKey(id), JSON.stringify({...inspectorTabs.snapshot(), open})); } catch { /* Optional. */ }
}
function adoptInspector(id) {
  inspectorSession = id;
  saveInspector(id);
  try { localStorage.removeItem(inspectorKey(null)); } catch { /* Optional. */ }
}
function restoreInspector(id, fresh = false) {
  inspectorSession = id;
  let saved;
  try {
    if (fresh) localStorage.removeItem(inspectorKey(id));
    else saved = JSON.parse(localStorage.getItem(inspectorKey(id)));
  } catch { /* Use the default dock. */ }
  firstVisitId = !saved && id ? id : null;
  setDockMaximized(false);
  inspectorTabs.restore(saved);
  const overlay = saved?.tab === "project" && !splitWorkspace.matches;
  setInspectorOpen(!overlay && saved?.open === true, {focus:false, persist:false});
}
function setInspectorOpen(open, { focus = true, persist = true } = {}) {
  if (activeWorkspace !== "chat" && open) { restoreChatInspector = true; return; }
  const wasFocused = $("inspector").contains(document.activeElement);
  if (open) {
    inspectorTabs.loadActive();
    if (inspectorTabs.active() === "file") fileBrowser.activate();
  }
  document.body.classList.toggle("inspector-open", open);
  if (!open) setDockMaximized(false);
  const toolsToggle = $("tools-toggle");
  const toolsLabel = t(open ? "收起研究面板" : "展开研究面板");
  toolsToggle.title = toolsLabel;
  toolsToggle.querySelector("use").setAttribute("href", "/assets/design/ui-icons.svg#i-panel-right-" + (open ? "close" : "open"));
  toolsToggle.setAttribute("aria-label", toolsLabel);
  $("tools-toggle").setAttribute("aria-expanded", String(open));
  $("inspector-close").setAttribute("aria-expanded", String(open));
  if (persist) saveInspector(inspectorSession);
  syncDrawerAccessibility();
  if (focus && open) inspectorTabs.focusActive();
  else if (focus && wasFocused) {
    const target = inspectorTabs.active() === "project" ? $("project-pane-toggle") : $("tools-toggle");
    if (target.getClientRects().length) target.focus({preventScroll:true});
    else $("message-input").focus({preventScroll:true});
  }
}

function navigationLocked() {
  return state.busy || state.loading || chatModels?.saving || calculations.busy();
}

function updateSendButton(locked = navigationLocked()) {
  const input = $("message-input");
  input.disabled = state.loading || $("project-dialog").open;
  const ready = state.health && (chatModels?.grouped || state.health.model_configured);
  $("send-button").disabled = input.disabled || locked || state.recovering || state.metadataLoading || uploads.uploading || !ready || !input.value.trim();
}

// A modal makes the old composer inert, but browsers may still expose it as
// editable. Keep it locked continuously through the change of conversation.
new MutationObserver(() => updateSendButton()).observe($("project-dialog"), {
  attributes:true, attributeFilter:["open"],
});

function updateControls() {
  const locked = navigationLocked();
  contextMeter.syncControls(locked);
  $("agent-picker").disabled = Boolean(locked || state.metadataLoading);
  $("permission-picker").disabled = Boolean(locked || state.metadataLoading);
  for (const id of ["host-picker","folder-picker","folder-clear","monitor-picker"]) {
    $(id).disabled = Boolean(locked || state.metadataLoading || state.auth.enabled);
  }
  chatSummary?.sync();
  updateMentions($("conversation"));
  updateSendButton(locked);
  $("composer-add").disabled = locked || uploads.uploading;
  sideChat.select(state.sessionId);
  delivery.render();
  const sendLabel = !$("delivery-controls").hidden ? $("delivery-mode").selectedOptions[0].textContent : t(state.busy ? "正在生成回答" : "发送消息");
  $("send-button").title = sendLabel;
  $("send-button").setAttribute("aria-label", sendLabel);
  navigationHistory.sync();
  $("new-chat").disabled = $("quick-new-chat").disabled = locked;
  $("new-chat").setAttribute("aria-current", String(!state.sessionId && !state.draftProject && activeWorkspace === "chat"));
  $("new-project").disabled = locked;
  document.querySelectorAll("[data-new-in],[data-enable-project],#project-return,#project-delegate,#conversation [data-project-thread]").forEach((button) => { button.disabled = locked; });
  document.querySelectorAll(".session-button").forEach((button) => { button.disabled = locked; });
  document.querySelectorAll("[data-retry-request]").forEach(button => { button.disabled = locked || state.metadataLoading; });
  $("chat-form").setAttribute("aria-busy", String(state.busy));
}

async function refreshHealth() {
  const healthSession = state.sessionId;
  try {
    const health = await readChat("/health" + (healthSession ? `?session_id=${healthSession}` : ""));
    if (healthSession !== state.sessionId) return;
    state.health = chatModels?.adaptHealth(health) || health;
    chatBranches.render();
    chatTools.sync();
    $("shell-options").replaceChildren(...(state.health.ssh_hosts || []).map(host => {
      const button = document.createElement("button");
      button.type = "button";
      button.innerHTML = icon("terminal") + "<span></span>";
      button.title = button.lastElementChild.textContent = t("允许 Agent 使用服务器") + " · " + host;
      button.onclick = () => {
        const field = $("message-input");
        field.value = "/shell " + host + "\n" + field.value.replace(/^\/shell[ \t]+[^\n]*\n?/, "");
        field.dispatchEvent(new Event("input", {bubbles:true}));
        uploads.closeMenu();
        field.focus(); field.setSelectionRange(field.value.length, field.value.length);
      };
      return button;
    }));
    $("open-terminal").hidden = !state.health.ssh_terminal || state.auth.enabled;
    $("job-monitor-entry").hidden = !state.health.queue_monitor_enabled;
    $("monitor-tasks-entry").hidden = !state.health.queue_monitor_enabled;
    $("job-board-entry").hidden = !state.health.queue_monitor_enabled;
    continuation.support(Boolean(!state.auth.enabled && state.health.queue_monitor_enabled && state.health.continuation_enabled));
    calculations.enabled(Boolean(state.health.automation_enabled));
    notifications.enabled(Boolean(state.health.automation_enabled));
    chatModels?.render();
    const names = { "deepseek-flash": "DeepSeek Flash", "deepseek-v4-pro": "DeepSeek Pro" };
    $("model-label").textContent = state.health.model_configured
      ? `${names[state.health.model] || state.health.model} · ${state.health.provider === "chatgpt" ? "已登录" : "已配置"}` : "模型未配置";
    $("model-status").classList.toggle("unavailable", !chatModels?.grouped && !state.health.model_configured);
  } catch {
    if (healthSession !== state.sessionId) return;
    state.health = null;
    $("model-label").textContent = "服务未连接";
    $("model-status").classList.add("unavailable");
  }
  updateControls();
}

const titledSessions = new Set();
async function updateSessionTitle(id, session, turns) {
  const first = turns.find(turn=>!turn.event && turn.answer);
  if (!first || titledSessions.has(id) || !session.title_pending || projectNavigation.fixedTitle(id)) return;
  titledSessions.add(id);
  const version=state.accountVersion;
  try {
    const result=await api("/sessions/"+id+"/title",{method:"POST"});
    if (version!==state.accountVersion) return;
    if (state.sessionId===id) $("conversation-title").textContent=projectNavigation.fixedTitle(id) || result.title;
    await refreshSessions();
  } catch { titledSessions.delete(id); }
}

let runningSessions = new Set();
let desktopBuild = null;
let sidebarVersion = null, pollingAccount = null, sessionRequest = 0, sidebarLoading = false;
// An unresponsive read must eventually yield to a later poll. Mutations have
// their own receipt and retry handling and do not go through this helper.
function readChat(path) {
  return api(path, {signal:AbortSignal.timeout?.(30000)});
}

async function syncSidebar() {
  if (document.hidden || (state.auth.enabled && !state.auth.user) || state.loading || sidebarLoading) return;
  const account = state.accountVersion;
  if (pollingAccount === account) return;
  pollingAccount = account;
  try {
    const data = await readChat("/api/chat/activity");
    if (account !== state.accountVersion || state.loading || sidebarLoading) return;
    // Never reload a tab with unsaved form data or resubmit a pending request.
    if (data.desktop_build && desktopBuild && data.desktop_build !== desktopBuild) {
      toast(t("Chem Code 已更新。请保存当前编辑，然后重新加载窗口。"));
    }
    if (data.desktop_build) desktopBuild = data.desktop_build;
    if (sidebarVersion === data.version && projectNavigation.ready) return projectNavigation.poll();
    runningSessions = new Set(data.running);
    // A restart may restore the chat before the first project list is available.
    if (sidebarVersion === null && projectNavigation.ready) {
      renderSessions();
    } else if (!await refreshSessions(false, true)) return;
    sidebarVersion = data.version;
  } catch { /* Preserve the last known list while the local service is restarting. */ }
  finally { if (pollingAccount === account) pollingAccount = null; }
}
setInterval(syncSidebar, 3000);
window.addEventListener("focus", syncSidebar);
document.addEventListener("visibilitychange", syncSidebar);

const materials = projectMaterials({
  api, state, toast, markdown:text=>markdown.render(text),
  collectionSettings:continuation.collectionSettings,
  current:()=>projectNavigation.current, locked:navigationLocked,
  navigate:openMonitoredStep, appendDraft, attach:file=>uploads.add(file),
});
const projectNavigation = createProjectNavigation({
  api:(path,options)=>options ? api(path,options) : readChat(path),
  state, selectSession:openWorkspaceSession, newConversation:startChat, refreshSessions, toast,
  sessionButton:item=>sessionSidebar.projectRow(item), navigationLocked, continuation, materials,
  refreshLocation:id=>chatModels.loadSession(id),
});
chatSummary = createChatSummary({
  state, api, projects:projectNavigation, selection:() => chatModels?.binding, toast,
});
const sessionSidebar = createSessionSidebar({
  showSummary:chatSummary.show,
  api, read:readChat, state, projects:projectNavigation, toast, locked:navigationLocked,
  running:() => runningSessions, activate:openWorkspaceSession, inChat:() => activeWorkspace === "chat",
  refresh:() => refreshSessions(false, true).catch(error => toast(t(error.message))), render:renderSessions,
  openWindow:item => window.open(`/?session=${encodeURIComponent(item.id)}&project_window=1`, "_blank", "noopener,noreferrer"),
});
const projectDesk = createProjectDesk({
  api, state, projects:projectNavigation, inspector:inspectorTabs, continuation, materials,
  navigate:openWorkspaceSession, locked:navigationLocked, onVisibility:syncDrawerAccessibility,
  close:({focus = true, persist = true} = {}) => {
    setInspectorOpen(false, {focus:false, persist});
    if (focus) $("project-pane-toggle").focus({preventScroll:true});
  },
});
const chatTools = createChatTools({
  api, state, toast, go:goToMessage, projects:projectNavigation, markdown, branches:chatBranches, materials,
  closeMenu:()=>uploads.closeMenu(),
  activate() {
    if (activeWorkspace !== "chat") setWorkspace("chat", {navigate:true});
    setDockMaximized(false);
    sidebar.close();
    if (!splitWorkspace.matches) setInspectorOpen(false, {focus:false,persist:false});
  },
  commands:availableCommands,
});
function availableCommands() {
  return workspaceCommands({
    state, isChat:activeWorkspace === "chat", locked:navigationLocked(),
    projects:projectNavigation, desk:projectDesk, inspector:inspectorTabs,
    chat:() => startChat(), settings:tab => settingsDialog.open(tab,state.sessionId),
    tools:key => chatTools.open(key), upload:uploads.choose,
    expand:draftEditor.expand, sidebar:() => sidebar.toggle({keyboard:true}),
  });
}
initScrollToLatest();
chatModels = createChatModelPicker({
  api, state, toast, updateControls, refreshHealth,
  onLocation(value, locations) {
    fileBrowser.syncProject(value);
    targetMenu.render(value);
    projectNavigation.hosts(locations);
  },
  openSettingsTab:(tab, host)=>settingsDialog.open(tab, state.sessionId, host),
});
const uploads = createFileUploads({ state, toast, updateControls, onChange: () => calculations.drawStructures(), onUnauthorized: () => showLogin("登录已过期，请重新登录。") });

function renderSessions() {
  fileBrowser.syncSession();
  sessionSidebar.update();
  projectNavigation.render();
  chatSummary.sync();
  projectDesk.sync();
  if (!state.loading && projectNavigation.ready && firstVisitId && firstVisitId === state.sessionId) {
    firstVisitId = null;
    if (activeWorkspace === "chat" && !projectWindow && state.sessionId === projectNavigation.current?.lead_id) {
      projectDesk.showOnFirstVisit();
    }
  }
  updateControls();
}

async function refreshSessions(append = false, background = false) {
  const accountVersion = state.accountVersion, request = ++sessionRequest;
  const offset = append ? state.sessions.length : 0;
  const pages = background ? Math.max(1, Math.ceil(state.sessions.length / 50)) : 1;
  sidebarLoading = true;
  const [parts, projects] = await Promise.all([
    Promise.all(Array.from({length:pages}, (_, i) => readChat(`/sessions?limit=50&offset=${offset+i*50}`))),
    readChat("/api/projects"),
  ]).finally(() => { if (request === sessionRequest) sidebarLoading = false; });
  if (accountVersion !== state.accountVersion || request !== sessionRequest) return false;
  const sessions = parts.flat();
  projectNavigation.accept(projects);
  research.projects(projects);
  const merged = append ? [...state.sessions, ...sessions] : sessions;
  state.sessions = Array.from(new Map(merged.map(item => [item.id, item])).values());
  state.hasMore = parts.at(-1).length === 50;
  void attention.refresh();
  renderSessions();
  void sessionSidebar.loadExtra();
  if (!background) void syncSidebar();
  return true;
}

const workspaceFiles=createWorkspaceFiles({api, turns:()=>state.turns,session:()=>state.sessionId,
  attach:file=>{uploads.add(file);$("message-input").focus();},toast});

const questionCard = userQuestions({root:$("conversation"), session:()=>state.sessionId,
  api, sync:()=>syncChat(), toast});

function updateMentions(root) {
  const roster = chatModels?.mentionable || [];
  for (const button of root.querySelectorAll('[data-mention-member]')) {
    const matches = roster.filter(member => member.name.toLowerCase() === button.dataset.memberName.toLowerCase());
    button.hidden = state.metadataLoading || matches.length !== 1 || matches[0].id !== button.dataset.mentionMember;
  }
}

$("conversation").addEventListener('click', event => {
  if (event.target.closest('[data-restore-question]')) {
    const article = event.target.closest('.turn');
    const question = article.dataset.receipt
      ? state.outbox.find(item => item.id===article.dataset.receipt)?.body?.message
      : state.turns[Number(article.dataset.turnIndex)]?.text;
    if (question) appendDraft(question);
    return;
  }
  const button = event.target.closest('[data-mention-member]');
  if (!button || button.hidden) return;
  const input = $("message-input");
  input.value = addressDraft(input.value, button.dataset.memberName, chatModels.mentionable);
  input.dispatchEvent(new Event('input', {bubbles:true}));
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
});

const {renderTurn, renderReceipt, renderPending, retryableReceipt} = createTurnView({
  state, markdown, questionCard, isFinal:event => progressFeed.isFinal(event),
});

function renderConversation(scroll = true) {
  const viewport=$("chat-scroll");
  const keepMark = locatedMessage && locatedMessage.session === state.sessionId &&
    locatedMessage.navigation === state.navigation;
  const marked = keepMark && $("conversation").querySelector(".located-message");
  const keepFocus = marked && marked === document.activeElement;
  const priorY = marked && marked.getBoundingClientRect().top;
  const previousTop=viewport.scrollTop;
  const pinned=viewport.scrollHeight-viewport.clientHeight-previousTop<48;
  const expanded = new Map([...$("conversation").querySelectorAll("[data-activity]")].map(el=>[el.dataset.activity,{open:el.open,running:el.dataset.running==='true'}]));
  const hasConversation = state.recovering || state.turns.length > 0 || state.pending !== null || state.outbox.length > 0;
  $("welcome").hidden = hasConversation || state.loading;
  viewport.closest(".main-panel").classList.toggle("new-session", !$("welcome").hidden);
  $("conversation").hidden = !hasConversation && !state.loading;
  if (state.loading || state.recovering) {
    streamed.close();
    const label = state.recovering ? '正在重新连接这段对话…' : '正在打开这段研究对话…';
    $("conversation").innerHTML = `<div class="thinking-indicator">${t(label)}</div>`;
    updateControls();
    return;
  }
  $("conversation").innerHTML = state.turns.map(renderTurn).join("");
  batchNotices.sync();
  chatBranches.render();
  chatTools.sync();
  for(const receipt of state.receipts || []) {
    if(receipt.session_id!==state.sessionId || receipt.status!=='completed' || !receipt.guidance?.length)continue;
    const target=$("conversation").querySelector(`[data-generated-run="${CSS.escape(receipt.run_id || '')}"]`);
    target?.insertAdjacentHTML('beforebegin',guidanceRows({...receipt,guidance:receipt.guidance.filter(note=>!['included','delivered'].includes(note.status) || !state.turns.some(turn=>turn.run?.id===receipt.run_id && turn.guidance?.includes(note.message)))}));
  }
  calculations.drawReportFigures();
  if (state.outbox.length) {
    $("conversation").insertAdjacentHTML("beforeend", state.outbox.map(renderReceipt).join(""));
  }
  for (const el of $("conversation").querySelectorAll("[data-activity]")) el.open=activityOpen(el.dataset.running==='true',expanded.get(el.dataset.activity));
  streamed.follow(state.sessionId, (state.outbox.find(item => item.status === "running") || state.outbox.find(item => item.status === "queued"))?.id);
  if (state.pending) $("conversation").insertAdjacentHTML("beforeend", renderPending(state.pending));
  linkStructures($("conversation"), state, viewer);
  calculations.drawStructures();
  workspaceFiles.draw();
  const replacement = marked && messageTarget(locatedMessage.through);
  if (replacement) {
    markMessage(replacement, keepFocus);
    viewport.scrollTop += replacement.getBoundingClientRect().top - priorY;
  } else if (restorePosition && state.sessionId) {
    viewport.scrollTop=chatPositions.get(state.sessionId) ?? viewport.scrollHeight;
  } else {
    viewport.scrollTop=pinned ? viewport.scrollHeight : previousTop;
  }
  updateControls();
}

function transientReadFailure(error) {
  return [0,408,429].includes(error.status) || error.status >= 500;
}

function loadChatMetadata(id, navigation, plan, openedAt = performance.now()) {
  state.retryMetadata = false;
  const health = refreshHealth();
  void Promise.allSettled([chatModels.loadSession(id), health]).then(([binding]) => {
    if (navigation !== state.navigation || state.sessionId !== id) return;
    if (binding.status === 'rejected' && transientReadFailure(binding.reason)) {
      // The composer must not inherit the last thread's model during an outage.
      state.retryMetadata = true;
      $("composer-model").textContent = t("正在连接…");
      return;
    }
    state.metadataLoading = false;
    $("conversation").dataset.metadataLoadedMs = String(Math.round(performance.now() - openedAt));
    updateControls();
    if (!plan && !state.loading) void calculations.refresh().catch(() => {});
    void chatModels.refresh(false);
  });
  return health;
}

async function selectSession(id, quiet = false, plan = null) {
  const openedAt = performance.now();
  if (state.busy) return;
  if(state.sessionId && !state.loading) chatPositions.set(state.sessionId,$("chat-scroll").scrollTop);
  restorePosition=true;
  state.draftProject = state.startingSession = null;
  draftEditor.clear();
  if (id !== state.sessionId) {
    projectDesk.reset();
    resetContextMeter("正在读取上下文…");
    progressFeed.reset(id);
    clearRevision();
    state.sessionId = null;
    state.turns = [];
    state.runs = [];
    state.outbox = [];
    state.chatSignature = "";
    viewer.reset();
    structureDocuments.reset();
    calculations.reset(id);
  }
  workspaceFiles.reset();
  uploads.select(id);
  calculations.clearSelection();
  const navigation = ++state.navigation;
  state.sessionId = id;
  fileBrowser.syncSession();
  state.health = null;
  state.metadataLoading = true;
  state.loading = true;
  state.recovering = false;
  state.pending = null;
  projectNavigation.context();
  renderConversation(false);
  sidebar.close();
  if (inspectorSession !== id) restoreInspector(id);
  // Loading model catalogs must never gate reading a saved conversation.
  const health = loadChatMetadata(id, navigation, plan, openedAt);
  try {
    // Message history is authoritative. All tool details can be reconstructed from it.
    const [session, runs] = await Promise.all([
      readChat(`/sessions/${encodeURIComponent(id)}`),
      readChat(`/sessions/${encodeURIComponent(id)}/runs?limit=100&compact=true`).catch(() => []),
    ]);
    if (navigation !== state.navigation) return;
    $("conversation").dataset.historyLoadedMs = String(Math.round(performance.now() - openedAt));
    state.runs = runs;
    state.turns = buildTurns(session.messages, runs);
    state.loadedAt = session.updated_at;
    $("conversation-title").textContent = projectNavigation.fixedTitle(id) || session.title;
    void updateSessionTitle(id,session,state.turns);
    rememberSession(id);
  } catch (error) {
    if (navigation !== state.navigation) return;
    if (transientReadFailure(error)) {
      // Preserve the requested thread and its draft while the service restarts.
      state.recovering = true;
      rememberSession(id);
      $("conversation-title").textContent = projectNavigation.fixedTitle(id) ||
        state.sessions.find(item => item.id === id)?.title || t("正在重新连接这段对话…");
      return;
    }
    if (!quiet) toast(error.message);
    viewer.reset(); structureDocuments.reset(); calculations.reset();
    state.sessionId = null;
    state.metadataLoading = false;
    state.retryMetadata = false;
    chatModels.newConversation();
    state.turns = [];
    state.runs = [];
    rememberSession(null);
    workspaceFiles.reset();
    uploads.select(null); restoreInspector(null);
    $("conversation-title").textContent = t("新对话");
  } finally {
    if (navigation === state.navigation) {
      state.loading = false;
      navigationHistory.record();
      restoreDraft();
      renderConversation();
      restorePosition=false;
      performance.clearMeasures("chem:session:ready");
      performance.measure("chem:session:ready", {start:openedAt});
      $("conversation").dataset.readyMs = String(Math.round(performance.now() - openedAt));
      renderSessions();
      void syncChat();
      if (!plan && !state.metadataLoading) void calculations.refresh().catch(() => {});
      void workspaceFiles.refresh();
      void refreshContext();
      if (plan) await health;
    }
  }
}

function clearRevision() {
  state.revision = null;
  $("revision-chip").hidden = true;
}
$("revision-chip").addEventListener("click",clearRevision);

function startChat({projectId = null} = {}) {
  if (navigationLocked()) return;
  const sameDraft = !state.sessionId && state.draftProject === projectId;
  setWorkspace("chat", {navigate:true, chatSession:null, record:sameDraft});
  if (sameDraft) $("message-input").focus({preventScroll:true});
  else newConversation({restoreSavedDraft:true, projectId});
}

function newConversation({restoreSavedDraft = false, projectId = null} = {}) {
  if(state.sessionId) chatPositions.set(state.sessionId,$("chat-scroll").scrollTop);
  if (state.busy || state.loading || chatModels.saving) return;
  chatModels.newConversation();
  state.navigation += 1;
  clearRevision();
  state.draftProject = projectId;
  state.startingSession = null;
  state.sessionId = null;
  state.recovering = false;
  state.metadataLoading = false;
  state.retryMetadata = false;
  void refreshHealth();
  state.turns = [];
  state.runs = [];
  state.pending = null; state.outbox = []; state.chatSignature = "";
  viewer.reset(); structureDocuments.reset(); calculations.reset();
  resetContextMeter();
  rememberSession(null);
  navigationHistory.record();
  restoreInspector(null, !restoreSavedDraft);
  $("conversation-title").textContent = t("新对话");
  draftEditor.clear();
  if (restoreSavedDraft) restoreDraft();
  uploads.select(draftTarget());
  renderConversation(false);
  renderSessions();
  sidebar.close();
  $("message-input").focus();
}

const {draftTarget, draftKey, saveDraft, restoreDraft} = createDraftStorage({
  state, delivery, input:$("message-input"), changed:target => sessionSidebar.draftChanged(target),
  resize:() => draftEditor.resize(),
});

const streamed = liveAnswer({
  render(request, text, steps, group) {
    const el = document.querySelector(`[data-live-request="${CSS.escape(request)}"]`);
    if (!el) return;
    const scroll = $("chat-scroll");
    const pinned = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 56;
    const activity = el.closest('[data-activity]');
    if (steps && activity.dataset.steps !== JSON.stringify(steps)) {
      activity.dataset.steps = JSON.stringify(steps);
      activity.querySelector('[data-activity-steps]').innerHTML = activitySteps(steps);
    }
    if (group?.length) {
      const feed = activity.parentElement.querySelector('[data-live-group]');
      if (feed.messages !== group) {
        feed.messages = group;
        feed.groupPrefixLength = group.map(speech => '### ' + speech.name + '\n\n' + speech.answer).join('\n\n').length;
        feed.innerHTML = groupMessages(group, markdown);
        updateMentions(feed);
      }
      const current = text.slice(feed.groupPrefixLength);
      const body = feed.lastElementChild.querySelector('.markdown');
      if (body.dataset.draft !== current) {
        body.dataset.draft = current;
        body.innerHTML = markdown.renderPartial?.(current) ?? markdown.render(current);
      }
      el.dataset.preview = text;
    } else if (el.dataset.preview !== text) {
      el.dataset.preview = text;
      const expanded = el.querySelector('.capacity-notice')?.open;
      el.innerHTML = text ? capacityNotice(text, true) || (markdown.renderPartial?.(text) ?? markdown.render(text)) : "";
      if (expanded) el.querySelector('.capacity-notice')?.setAttribute('open', '');
    }
    el.parentElement.hidden = !text || Boolean(group?.length);
    const footer=el.closest('.assistant-body')?.querySelector(`[data-live-footer="${CSS.escape(request)}"]`);
    if(footer) footer.hidden=!text;
    activity.querySelector('[data-activity-placeholder]').hidden = Boolean(text || activity.querySelector('[data-activity-steps]').childElementCount);
    if (pinned) scroll.scrollTop = scroll.scrollHeight;
  },
  settle: () => void syncChat(),
});
let syncingChat = null;
async function syncChat() {
  const id = state.sessionId, generation = state.navigation;
  if (!id || state.loading || state.busy || syncingChat?.generation === generation || document.hidden) return;
  const request = syncingChat = {generation};
  const stale = () => syncingChat !== request || id !== state.sessionId || generation !== state.navigation || state.busy;
  try {
    const receipt = await readChat(`/sessions/${id}/chat-requests?compact=true`);
    if (stale()) return;
    if (state.retryMetadata) void loadChatMetadata(id, generation);
    const signature = JSON.stringify([receipt.updated_at, receipt.active_run_id,
      receipt.requests.map(item=>[item.id,item.status,item.error,item.tools,item.steps,item.guidance,item.native_steer,item.editable,item.retryable,item.status==="queued"?item.body?.message:null])]);
    if (state.pending?.request && receipt.requests.some(item=>item.id===state.pending.request.request_id)) {
      const accepted = state.pending.request.file_ids;
      if (accepted?.length) uploads.clear(accepted);
      if ($("message-input").value.trim() === state.pending.message) {
        draftEditor.clear();
      }
      state.pending = null;
      saveDraft();
    }
    state.receipts=receipt.requests;
    if (signature === state.chatSignature) return;
    if (runningSessions.has(id) !== Boolean(receipt.active_run_id)) void syncSidebar();
    let runs = state.runs;

    if (state.recovering || receipt.updated_at !== state.loadedAt ||
        state.runs.some(run=>run.status==='running' && run.id!==receipt.active_run_id)) {
      const [session, latest] = await Promise.all([
        readChat(`/sessions/${id}`), readChat(`/sessions/${id}/runs?limit=100&compact=true`),
      ]);
      if (stale()) return;

      runs = latest;
      state.runs = runs;
      state.turns = buildTurns(session.messages, runs);
      state.loadedAt = session.updated_at;
      if (state.recovering) {
        state.recovering = false;
        $("conversation-title").textContent = projectNavigation.fixedTitle(id) || session.title;
        if (!state.health) void refreshHealth();
      }
      void updateSessionTitle(id,session,state.turns);
      void calculations.refresh().catch(() => {});
      void workspaceFiles.refresh();
      void refreshContext();
    }
    const outbox = receipt.requests.filter(item=>!["completed","withdrawn"].includes(item.status) &&
      !runs.some(run=>run.id===item.run_id && run.status==="completed"));

    state.outbox = outbox;
    state.chatSignature = signature;
    renderConversation(false);
    updateControls();
  } catch { /* Keep saved messages and drafts visible while disconnected. */ }
  finally { if (syncingChat === request) syncingChat = null; }
}
setInterval(syncChat, 2000);
window.addEventListener("focus", syncChat);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && $("login-screen").hidden) {
    void syncChat();
    void refreshHealth();
  }
});

function acceptReceipt(receipt, body) {
  if (receipt && ["queued","running"].includes(receipt.status)) {
    // An immediate repeat failure can have exactly the last poll's signature.
    state.chatSignature = "";
    state.outbox = [...state.outbox.filter(item => item.id !== receipt.id), {...receipt, body}];
  }
}

async function retryReceipt(item) {
  if (!retryableReceipt(item) || navigationLocked() || state.recovering || state.metadataLoading) return;
  // Omitted fields are significant to the queue. A historical retry must
  // neither synthesize a new request nor read or change the current draft.
  const body = {...item.body,request_id:item.id};
  const account = state.accountVersion;
  state.busy = true;
  syncingChat = null;
  updateControls();
  try {
    const receipt = await api("/chat/requests?retry=true", {method:"POST", body:JSON.stringify(body)});
    if (account !== state.accountVersion) return;
    acceptReceipt(receipt, body);
    void refreshSessions().catch(()=>{});
  } catch (error) {
    if (account === state.accountVersion) toast(t(error.message));
  } finally {
    if (account === state.accountVersion) {
      state.busy = false;
      renderConversation(false);
      void syncChat();
    }
  }
}

async function sendChat(message, context = "", files = uploads.files) {
  if (state.busy || state.loading || state.recovering || state.metadataLoading || chatModels.saving || uploads.uploading || !message.trim()) return;
  const selectedModel = chatModels.value;
  if (!(state.health && (chatModels.grouped || state.health.model_configured))) { toast("请先连接并配置模型。"); return; }
  state.busy = true;
  // An older receipt snapshot must never roll back the queue after a send.
  syncingChat = null;
  const accountVersion = state.accountVersion;
  const structures = calculations.selection();
  let outbound = state.pending?.request;
  state.pending = { message:message.trim(), context:context.trim(), files, structures };
  renderConversation();
  try {
    if (!state.sessionId) {
      const session = state.startingSession || await api("/sessions", { method:"POST", body:JSON.stringify({}) });
      if (accountVersion !== state.accountVersion) return;
      state.startingSession = session;
      await chatModels.saveNewSession(session.id, selectedModel);
      if (accountVersion !== state.accountVersion) return;
      // Retry a failed project assignment on the same session before sending.
      await projectNavigation.assign(session.id, state.draftProject);
      if (accountVersion !== state.accountVersion) return;
      try {
        const key = draftKey();
        if (JSON.parse(localStorage.getItem(key) || "{}").text === $("message-input").value) localStorage.removeItem(key);
      } catch { /* Storage is optional. */ }
      state.sessionId = session.id;
      state.draftProject = state.startingSession = null;
      uploads.adopt(session.id);
      fileBrowser.syncSession();
      $("conversation-title").textContent = session.title;
      rememberSession(session.id);
      navigationHistory.record({replace:true});
      adoptInspector(session.id);
    }
    if (!outbound || outbound.message !== message.trim() || outbound.context !== (context.trim() || null)) {
      outbound = {
        request_id:crypto.randomUUID(), session_id:state.sessionId,
        message:message.trim(), context:context.trim() || null,
        file_ids:files.map(file=>file.id), model:selectedModel,
        structure_ids:calculations.selectedIds(),
      };
    }
    state.pending.request = outbound;
    saveDraft(outbound);
    const receipt = await api("/chat/requests", {
      method:"POST", body:JSON.stringify(outbound),
    });
    if (accountVersion !== state.accountVersion) return;
    state.pending = null;
    acceptReceipt(receipt, outbound);
    calculations.clearSelection();
    clearRevision();
    if ($("message-input").value.trim() === message.trim()) {
      draftEditor.clear();
    }
    uploads.clear(outbound.file_ids || []);
    uploads.select(state.sessionId);
    saveDraft();
    void refreshSessions().catch(()=>{});
  } catch (error) {
    if (accountVersion !== state.accountVersion) return;
    state.pending = { message:message.trim(), context:context.trim(), files, structures, request:outbound, error:error.message };
    saveDraft(outbound);
  } finally {
    if (accountVersion === state.accountVersion) {
      state.busy = false;
      renderConversation();
      $("message-input").focus();
      void syncChat();
    }
  }
}

$("chat-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if ($("send-button").disabled) return;
  if (await delivery.submit(uploads.files.length || calculations.selectedIds().length || state.revision)) return;
  const revision = state.revision;
  sendChat($("message-input").value,revision ? revision.planRevision
    ? `修改方案/步骤：${revision.title}；先读取 calculation_plan_get，再用 calculation_plan_save 修改 plan_id=${revision.id}，expected_revision=${revision.planRevision}。`
    : "修改步骤："+revision.title+"；用 calculation_prepare.revises_preview_id 替换草案 "+revision.id : "");
});
const draftEditor = initDraftEditor({
  state, toast, commands:availableCommands, members:() => state.metadataLoading ? [] : chatModels.mentionable,
  files:term => fileBrowser.references(term), save:saveDraft, update:updateSendButton, closeMenu:uploads.closeMenu,
});
function onDraftInput() {
  saveDraft();
  updateSendButton();
  draftEditor.resize();
}

for (const id of ["new-chat","quick-new-chat"]) $(id).addEventListener("click", () => startChat());
$("load-more").addEventListener("click", async () => {
  $("load-more").disabled = true;
  try { await refreshSessions(true); } catch (error) { toast(error.message); }
  finally { $("load-more").disabled = false; }
});
$("conversation").addEventListener("click", async (event) => {
  if (event.target.closest("[data-task-panel]")) selectInspectorTab("calculation");
  const retry = event.target.closest("[data-retry-request]");
  if (retry && !state.busy) {
    const item = state.outbox.find(item=>item.id===retry.dataset.retryRequest);
    void retryReceipt(item);
  }
  if (event.target.closest("#retry-message") && state.pending && !state.busy) {
    sendChat(state.pending.message, state.pending.context, state.pending.files);
  }
});
sidebar.sync();
splitWorkspace.addEventListener("change", () => {
  if (!splitWorkspace.matches) setDockMaximized(false);
  syncDrawerAccessibility();
});

$("tools-toggle").addEventListener("click", () => {
  sidebar.close();
  setInspectorOpen(!document.body.classList.contains("inspector-open"));
});
$("inspector-close").addEventListener("click", () => setInspectorOpen(false));
installShortcuts({
  find:() => chatTools.open("search",{current:true}),
  inChat:() => activeWorkspace === "chat",
  research:() => research.shortcut(),
});
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || event.isComposing || event.defaultPrevented || document.querySelector("dialog[open]")) return;
  if (document.body.classList.contains("sidebar-open")) sidebar.close();
  else if (document.body.classList.contains("inspector-open")) setInspectorOpen(false);
});

function showLogin(message = "") {
  navigationHistory.reset();
  projectDesk.reset();
  firstVisitId = null;
  sessionSidebar.reset();
  chatBranches.reset();
  chatTools.reset();
  runningSessions.clear(); sidebarVersion = null; sidebarLoading = false; sessionRequest++;
  sideChat.reset(); attention.reset(); targetMenu.clear(); research.reset(); state.receipts=[];
  $("workspace-settings").close();
  memoryWorkspace.reset();
  chatPositions.clear();progressFeed.reset();
  clearRevision(); viewer.reset(); structureDocuments.reset(); calculations.reset(); notifications.enabled(false);
  contextMeter.clearAccount();
  state.accountVersion += 1;
  state.navigation += 1;
  rememberSession(null);
  inspectorSession = null;
  inspectorTabs.restore();
  setInspectorOpen(false, {focus:false, persist:false});
  state.sessionId = null;
  state.draftProject = state.startingSession = null;
  state.sessions = [];
  fileBrowser.reset();
  state.turns = [];
  state.runs = [];
  state.pending = null; state.outbox = []; state.chatSignature = "";
  $("open-terminal").hidden = true;
  state.auth.user = null;
  chatModels.reset();
  continuation.reset();
  projectNavigation.reset();

  state.busy = false;
  state.loading = false;
  state.recovering = false;
  state.metadataLoading = state.retryMetadata = false;
  $("conversation").replaceChildren();
  $("conversation-title").textContent = t("新对话");
  draftEditor.clear();
  uploads.reset();
  titledSessions.clear();
  sidebar.close();
  $("login-screen").hidden = false;
  document.body.classList.remove("auth-checking");
  $("login-error").textContent = message;
  $("login-error").hidden = !message;
  $("login-password").value = "";
  syncDrawerAccessibility();
  $("login-username").focus();
}

async function startWorkspace() {
  $("login-screen").hidden = true;
  const entry = new URL(location.href);
  const setup = entry.searchParams.get("setup") === "compute";
  let id = entry.searchParams.get("session");
  const storageKey = state.auth.user ? `chemistry.session.${state.auth.user.id}` : "chemistry.session";
  try { if (!setup) id ||= localStorage.getItem(storageKey); } catch { /* Optional persistence. */ }
  setWorkspace(workspaceForPath(entry.pathname));
  const opening = id ? selectSession(id, true) : null;
  if (!opening) {
    chatModels.newConversation();
    void refreshHealth();
    uploads.select(null);
    restoreInspector(null);
    $("conversation-title").textContent = t("新对话");
    restoreDraft();
    renderConversation(false);
    updateControls();
  }
  document.body.classList.remove("auth-checking");
  syncDrawerAccessibility();
  settingsDialog.restoreLinkedSettings();
  void refreshSessions().catch(error => toast(error.message));
  if (opening) await opening;
  else navigationHistory.record();
  if (setup) {
    const field = $("message-input");
    if (!field.value.trim() && !state.pending) {
      field.value = t("请检查我的计算配置，告诉我还需要提供哪些服务器、软件、赝势和队列信息。");
      onDraftInput();
    } else toast(t("当前草稿已保留，可以在对话中询问计算配置。"));
    const url = new URL(location.href);
    url.searchParams.delete("setup"); history.replaceState(null,"",url);
    field.focus();
  }
}

async function initialize() {
  try {
    state.auth = await api("/auth/status");
    if (state.auth.enabled && !state.auth.user) showLogin();
    else await startWorkspace();
  } catch {
    showLogin("暂时无法连接服务，请稍后刷新页面重试。");
  }
}

$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("login-submit").disabled = true;
  $("login-error").hidden = true;
  try {
    const result = await api("/auth/login", { method: "POST", body: JSON.stringify({
      username: $("login-username").value, password: $("login-password").value,
    }) });
    state.auth = { enabled: true, user: result.user };
    $("login-password").value = "";
    await startWorkspace();
  } catch (error) {
    $("login-error").textContent = error.message;
    $("login-error").hidden = false;
  } finally {
    $("login-submit").disabled = false;
  }
});

window.addEventListener("languagechange", () => {
  if (!state.sessionId) $("conversation-title").textContent = t("新对话");
  for (const label of $("conversation").querySelectorAll("[data-project-label]")) {
    label.textContent = t(label.dataset.projectLabel);
  }
  renderSessions();
  sidebar.sync();
});
setInspectorOpen(false, {focus:false, persist:false});
const settingsDialog = initSettingsDialog({
  onOpen() { if (document.body.classList.contains("sidebar-open")) sidebar.close(); },
  async onClose() {
    if (!$("login-screen").hidden) return;
    await refreshHealth();
    if (state.health?.model_configured) void chatModels.refresh();
  },
});
const toolbarCommand = installDesktopToolbar(workspaces, () => activeWorkspace);
globalThis.__chemDesktopCommand = (command, choice) => {
  if (!$("login-screen").hidden) return false;
  if (document.querySelector("dialog[open]")) return true;
  if (command.startsWith("workspace-")) {
    const name = command.slice("workspace-".length);
    if (Object.hasOwn(workspaces, name) && !$(workspaces[name].entry).hidden) {
      setWorkspace(name, {navigate:true, focus:true});
    }
    return true;
  }
  if (command === "settings") {
    settingsDialog.open("appearance", state.sessionId);
    return true;
  }
  if (["search","prompts","marks","export"].includes(command)) {
    chatTools.open(command);
    return true;
  }
  if (command === "terminal") {
    if (!$("open-terminal").hidden) $("open-terminal").click();
    return true;
  }
  if (command === "new-chat") {
    startChat();
    return true;
  }
  if (command === "toggle-sidebar") {
    sidebar.toggle({keyboard:true});
    return true;
  }
  return toolbarCommand?.(command, choice) ?? false;
};
initialize();
setInterval(() => { if (!document.hidden && $("login-screen").hidden) refreshHealth(); }, 30000);
