// Translate presentation only. User messages, names, file contents and model output are excluded.
import { workspaceMessages } from "../workspace/workspace-i18n.mjs";
import { terminalMessages } from "../workspace/terminal/terminal-i18n.mjs";
import { fileMessages } from "../workspace/files/files-i18n.mjs";
import { branchMessages } from "../chat/branch-i18n.mjs";
import { chatToolMessages } from "../chat/chat-tools-i18n.mjs";
import { settingsMessages } from "../settings/settings-i18n.mjs";
import { computeMessages } from "../workspace/compute/compute-i18n.mjs";
import { researchMessages } from "../workspace/research-i18n.mjs";
import { projectMessages } from "../projects/project-i18n.mjs";
import { continuationMessages } from "../projects/continuation-i18n.mjs";
import { conversationMessages } from "../chat/conversation-i18n.mjs";
import { commonMessages, commonLabels } from "./common-i18n.mjs";

// Match more specific labels before falling back to dynamic status patterns.
const messages = Object.assign(Object.create(null),
  terminalMessages, fileMessages, branchMessages, chatToolMessages, workspaceMessages,
  settingsMessages, computeMessages, researchMessages, projectMessages,
  continuationMessages, conversationMessages, commonMessages,
);

let language = "zh-CN";
try { language = localStorage.getItem("chemistry.language") === "en" ? "en" : "zh-CN"; } catch { /* Optional storage. */ }
export const getLanguage = () => language;
const escapePattern = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const patterns = Object.entries(messages).filter(([source]) => /\{\d+\}/.test(source)).map(([source, output]) => {
  const keys = [];
  const expression = source.split(/(\{\d+\})/).map(part => {
    if (/^\{\d+\}$/.test(part)) { keys.push(part); return '(.+?)'; }
    return escapePattern(part);
  }).join('');
  return {regex:new RegExp('^' + expression + '$'), keys, output};
});
function translate(value, depth = 0) {
  if (language !== "en" || typeof value !== "string" || depth > 5) return value;
  const trimmed = value.trim();
  if (messages[trimmed]) return value.replace(trimmed, () => messages[trimmed]);
  // Scientific values, units, times and already translated text need no pattern scan.
  if (!/[\u3400-\u9fff]/.test(trimmed)) return value;
  if (/^v\d+ · 修改 1 步$/.test(trimmed)) return value.replace(/修改 1 步/, "1 step changed");
  for (const {regex, keys, output} of patterns) {
    const match = trimmed.match(regex);
    if (match) return value.replace(trimmed, () => output.replace(/\{\d+\}/g, key => translate(match[keys.indexOf(key) + 1], depth + 1)));
  }
  const translated = value.replace(/^上下文用量 · (\d+)%$/, "Context usage · $1%")
    .replace(/^(\d+(?: \/ \d+)?) 步$/, "$1 steps")
    .replace(/^(Codex|Antigravity) 本机执行权限；平台工具沿用平台授权$/, "$1 local execution permissions; platform tools use workspace permissions")
    .replace(/^展开全部 (\d+) 个文件$/, "Show all $1 files")
    .replace(/^查看：/, "View: ").replace(/^下载：/, "Download: ").replace(/^用于对话：/, "Cite in chat: ")
    .replace(/^通知 · (\d+) 条未读$/, "Notifications · $1 unread")
    .replace(/^会话记忆 · 已摘要 (\d+) \/ (\d+) 条消息$/, "Chat memory · $1 of $2 messages summarized")
    .replace(/ · 已配置$/, " · Configured").replace(/ · 已登录$/, " · Signed in")
    .replace(/^(\d[\d,]* tokens · )对话已保存$/, "$1Saved")
    .replace(/^已使用 (\d+) 次研究工具(?: · (\d+) 次需调整输入)?$/, (_, n, failed) => `Used ${n} research tools${failed ? ` · ${failed} need attention` : ""}`);
  if (translated !== value) return translated;
  return value.includes(' · ') ? value.split(' · ').map(part => translate(part, depth + 1)).join(' · ') : value;
}
// Retain the source even when a component first renders t(source) in English.
// Bounded dynamic entries cover counts and status strings without retaining transcripts.
const sources = new Map(Object.entries(messages).map(([source, output]) => [output, source]));
for (const label of commonLabels) sources.set(messages[label], label);
const dynamicSources = new Map();
function sourceOf(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  const source = dynamicSources.get(trimmed) || sources.get(trimmed);
  return source ? value.replace(trimmed, () => source) : value;
}
export function t(value) {
  const output = translate(value);
  if (output !== value && !sources.has(output.trim())) {
    dynamicSources.set(output.trim(), value.trim());
    if (dynamicSources.size > 1000) dynamicSources.delete(dynamicSources.keys().next().value);
  }
  return output;
}
const protectedContent = '[data-no-i18n],.markdown,.session-button,.project-folder>summary>span,#conversation-title';
const ignored = `script,style,pre,code,input,textarea,${protectedContent}`;
const originals = new WeakMap();
function translateNode(node) {
  if (!node.parentElement || node.parentElement.closest(ignored)) return;
  let record = originals.get(node);
  if (!record || node.nodeValue !== record.output) record = { source: sourceOf(node.nodeValue) };
  record.output = t(record.source);
  if (node.nodeValue !== record.output) node.nodeValue = record.output;
  originals.set(node, record);
}
const attributeOriginals = new WeakMap();
function translateSubtree(root) {
  if (root.nodeType === 3) { translateNode(root); return; }
  if (root.nodeType !== 1 || root.closest(protectedContent)) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) translateNode(walker.currentNode);
  const attributes = '[placeholder],[aria-label],[title]';
  for (const element of [...(root.matches(attributes) ? [root] : []), ...root.querySelectorAll(attributes)]) {
    if (element.closest(protectedContent)) continue;
    const records = attributeOriginals.get(element) || {};
    for (const attribute of ['placeholder','aria-label','title']) {
      const value = element.getAttribute(attribute);
      if (value === null) continue;
      let record = records[attribute];
      if (!record || value !== record.output) record = {source:sourceOf(value)};
      record.output = t(record.source);
      if (value !== record.output) element.setAttribute(attribute,record.output);
      records[attribute] = record;
    }
    attributeOriginals.set(element, records);
  }
}
export function translateUI() {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = language;
  translateSubtree(document.body);
  updateDocumentTitle();
}
function updateDocumentTitle() {
  if(document.body?.classList.contains('terminal-window'))return;
  const page = {
    '/memory':'科研记忆',
    '/research':'研究台账',
  }[location.pathname] || (document.querySelector('[data-panel],#workspace-settings[open]') ? '设置' : '');
  const worker = document.querySelector('#project-context[data-project-window]:not([hidden])');
  const chat = worker && document.getElementById('conversation-title')?.textContent;
  const title = page ? `${t(page)} · Chem Code` : chat ? `${chat} · Chem Code` : 'Chem Code';
  if (document.title !== title) document.title = title;
}
export function setLanguage(value) {
  language = value === 'en' ? 'en' : 'zh-CN';
  try { localStorage.setItem('chemistry.language',language); localStorage.setItem('structure-viewer.language',language); } catch { /* Apply for this visit. */ }
  translateUI(); if (typeof window !== 'undefined') window.dispatchEvent(new Event('languagechange'));
}
if (typeof document !== 'undefined') {
  const observer = new MutationObserver(records => {
    // A progress tick should translate its changed nodes, not walk the entire transcript.
    const roots = new Set();
    for (const record of records) {
      if (record.type === 'childList') for (const node of record.addedNodes) roots.add(node);
      else roots.add(record.target);
    }
    for (const root of roots) {
      if (!root.isConnected) continue;
      // A large plan can insert hundreds of siblings in the same batch.
      let ancestor = root.parentNode;
      while (ancestor && !roots.has(ancestor)) ancestor = ancestor.parentNode;
      if (ancestor) continue;
      translateSubtree(root);
    }
    updateDocumentTitle();
  });
  translateUI();
  observer.observe(document.body,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['placeholder','aria-label','title']});
  window.addEventListener('storage',(event) => { if (event.key === 'chemistry.language') { language=event.newValue==='en'?'en':'zh-CN'; translateUI(); if (typeof window !== 'undefined') window.dispatchEvent(new Event('languagechange')); } });
}
