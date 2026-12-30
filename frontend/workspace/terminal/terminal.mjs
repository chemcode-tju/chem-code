import {t} from '../../components/i18n.mjs';
import {fileIcon} from '../files/file-actions.mjs';
import {chooseTarget} from './terminal-core.mjs';
import {terminalActions} from './terminal-actions.mjs';
import {TerminalSession, terminalStyle} from './terminal-session.mjs';

const $ = id => document.getElementById(id);
const session = location.pathname.split('/')[2];
const queue = !session && new URLSearchParams(location.search).get('queue');
const endpoint = session ? '/api/hosting/sessions/' + encodeURIComponent(session) : '/api/hosting';
const tabs = [];
const current = () => active?.channel;
const phaseNames = {connecting:'正在连接…', connected:'已连接', disconnected:'已断开', failed:'已断开'};
let active, counter = 0, generation = 0, loading = false, loadError = '', targets = [];
let pendingExit, noticeTimer;

for (const item of document.querySelectorAll('[data-icon]')) {
  item.insertAdjacentHTML('afterbegin',fileIcon(item.dataset.icon));
  if (item.ariaLabel) item.title = item.ariaLabel;
}
function notify(message) {
  const notice = $('terminal-notice');
  clearTimeout(noticeTimer);
  notice.textContent = t(message);
  notice.hidden = !message;
  if (message) noticeTimer = setTimeout(() => { notice.hidden = true; }, 2400);
}
const actions = terminalActions({current,notify});

function syncWindow() {
  const count = tabs.filter(tab => tab.channel?.phase === 'connected').length;
  window.webkit?.messageHandlers?.chemDesktop?.postMessage({action:'terminal-activity',count});
}

function describe(tab) {
  return tab.target ? tab.target.host + ' · ' + tab.target.directory : t('新终端');
}
function updateTab(tab) {
  const {button, close, target, channel} = tab;
  button.dataset.phase = channel?.phase || 'choosing';
  button.title = describe(tab) + ' · ' + t(phaseNames[channel?.phase] || '尚未连接');
  button.setAttribute('aria-label',button.title);
  button.querySelector('span').textContent = target?.host || t('新终端');
  button.setAttribute('aria-selected',String(tab === active));
  button.tabIndex = tab === active ? 0 : -1;
  close.title = t('关闭终端') + ' · ' + describe(tab);
  close.setAttribute('aria-label',close.title);
  close.tabIndex = tab === active ? 0 : -1;
  if (tab === active) document.title = (target ? target.host + ' · ' : '') + t('SSH 终端');
}

function newTab(hint = {}) {
  const entry = document.createElement('div');
  entry.className = 'terminal-tab';
  entry.dataset.noI18n = '';
  entry.innerHTML = '<button class="terminal-dot" role="tab" aria-controls="terminal"><span></span><small class="tab-number"></small></button>' +
    '<button class="icon-button toolbar-button terminal-close">' + fileIcon('close') + '</button>';
  const [button,close] = entry.children;
  button.id = 'terminal-tab-' + (++counter);
  button.querySelector('small').textContent = '· ' + counter;
  const tab = {entry,button,close,hint};
  button.onclick = () => activate(tab);
  button.onkeydown = event => {
    if (!['ArrowLeft','ArrowRight','Home','End','Delete'].includes(event.key)) return;
    event.preventDefault();
    if (event.key === 'Delete') return requestExit(tab,true);
    const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1) :
      tabs[(tabs.indexOf(tab) + (event.key === 'ArrowLeft' ? -1 : 1) + tabs.length) % tabs.length];
    activate(next);
    next.button.focus();
  };
  close.onclick = () => requestExit(tab,true);
  tabs.push(tab);
  $('terminal-tabs').append(entry);
  activate(tab);
  void loadTargets();
}

function activate(tab) {
  if (tab !== active) actions.reset();
  notify('');
  active = tab;
  $('terminal').setAttribute('aria-labelledby',tab.button.id);
  for (const item of tabs) {
    updateTab(item);
    if (item.channel) item.channel.element.hidden = item !== active;
  }
  $('terminal-setup').hidden = Boolean(tab.channel);
  $('terminal-session').hidden = !tab.channel;
  if (tab.channel) {
    renderChannel();
    tab.channel.resize();
    tab.channel.term.focus();
  } else {
    renderChoices();
  }
  tab.entry.scrollIntoView({block:'nearest',inline:'nearest'});
}

async function loadTargets() {
  const request = ++generation;
  loading = true;
  loadError = '';
  renderChoices();
  try {
    const query = queue ? '?queue=' + encodeURIComponent(queue) : '';
    const response = await fetch(endpoint + (session ? '/location' : '/terminal/targets'+query), {cache:'no-store'});
    const body = await response.json();
    if (request !== generation) return;
    if (response.status===409 && queue) {
      targets = [];
      loadError = '作业已变更，请从作业监控重新打开。';
      return;
    }
    if (!response.ok || !Array.isArray(body.targets)) throw new Error('targets');
    targets = body.targets;
  } catch {
    if (request !== generation) return;
    targets = [];
    loadError = '无法读取终端位置，请刷新重试。';
  } finally {
    if (request === generation) {
      loading = false;
      renderChoices();
    }
  }
}

function choice(parent,icon,pressed,action) {
  const button = document.createElement('button');
  button.type = 'button';
  button.setAttribute('aria-pressed', String(pressed));
  button.tabIndex = pressed ? 0 : -1;
  button.innerHTML = fileIcon(icon) + '<span></span>' + fileIcon('check');
  button.onclick = () => {
    action();
    for (const peer of parent.children) {
      peer.setAttribute('aria-pressed',String(peer === button));
      peer.tabIndex = peer === button ? 0 : -1;
    }
    updateTab(active);
    $('terminal-prompt').hidden = true;
    $('terminal-connect').disabled = !active.target;
  };
  parent.append(button);
  return button;
}

for (const group of [$('terminal-hosts'),$('terminal-directories')]) {
  group.onkeydown = event => {
    if (!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(event.key)) return;
    const options = [...group.children];
    const index = options.indexOf(event.target);
    if (index < 0) return;
    event.preventDefault();
    const step = ['ArrowLeft','ArrowUp'].includes(event.key) ? -1 : 1;
    const next = event.key === 'Home' ? options[0] : event.key === 'End' ? options.at(-1) :
      options[(index + step + options.length) % options.length];
    next.focus();
    next.click();
  };
}

function setTarget(item) {
  active.target = item;
  active.hint = {host:item.host, directory:item.directory, queue:item.queue};
}

function renderDirectories() {
  const container = $('terminal-directories');
  container.replaceChildren();
  $('terminal-locations').hidden = !active.target;
  if (!active.target) return;
  const names = {session:'当前对话目录',home:'服务器主目录',job:'作业目录'};
  const icons = {session:'chat',home:'folder',job:'compute'};
  for (const item of targets.filter(row => row.host === active.target.host)) {
    const button = choice(container, icons[item.kind] || 'folder', item === active.target, () => setTarget(item));
    const title = button.querySelector('span');
    title.textContent = t(names[item.kind] || '起始目录');
    if (item.job_id) {
      const job = document.createElement('span');
      job.dataset.noI18n = '';
      job.textContent = ' · #' + item.job_id;
      title.append(job);
    }
    const path = document.createElement('code');
    path.dataset.noI18n = '';
    path.textContent = item.directory;
    button.insertBefore(path, button.lastChild);
  }
  container.querySelector('[aria-pressed=true]')?.scrollIntoView({block:'nearest'});
}

function renderChoices() {
  if (!active || active.channel) return;
  const hosts = $('terminal-hosts');
  const prompt = $('terminal-prompt');
  hosts.replaceChildren();
  const selected = !loading && chooseTarget(targets,active.hint);
  if (selected) setTarget(selected);
  else active.target = null;
  updateTab(active);
  $('refresh-targets').disabled = loading;
  $('terminal-connect').disabled = !selected;
  $('terminal-connect').hidden = !loading && !targets.length;
  const missing = !loading && targets.length > 0 && !selected;
  prompt.textContent = t(loading ? '正在读取服务器…' : loadError || (!targets.length ?
    '请先在服务器与环境中启用 SSH 服务器。' : missing ? '原来的主机或目录已不可用，请重新选择。' : ''));
  prompt.toggleAttribute('data-error',Boolean(loadError || missing));
  prompt.hidden = !prompt.textContent;
  renderDirectories();
  if (loading) return;
  const seen = new Set();
  for (const target of targets) {
    if (seen.has(target.host)) continue;
    seen.add(target.host);
    const button = choice(hosts,'servers',target.host === selected?.host, () => {
      if (active.target?.host !== target.host) setTarget(chooseTarget(targets,{host:target.host}));
      renderDirectories();
    });
    const name = button.querySelector('span');
    name.dataset.noI18n = '';
    name.textContent = target.name || target.host;
    if (target.name && target.name !== target.host) {
      const id = document.createElement('small');
      id.textContent = target.host;
      name.append(id);
    }
  }
  if (!selected && hosts.firstElementChild) hosts.firstElementChild.tabIndex = 0;
}

function renderChannel() {
  const channel = current();
  const {phase,term,error} = channel;
  const live = phase === 'connected' || phase === 'connecting';
  $('target').title = describe(active);
  $('target').querySelector('bdi').textContent = active.target.directory;
  term.textarea.setAttribute('aria-label',t('终端输入'));
  $('connection').className = 'terminal-dot';
  $('connection').dataset.phase = phase;
  $('connection').textContent = t(phaseNames[phase]);
  $('disconnect').hidden = !live;
  const label = t(phase === 'connecting' ? '取消连接' : '断开连接');
  $('disconnect').querySelector('span').textContent = label;
  $('disconnect').setAttribute('aria-label',label);
  $('paste-terminal').disabled = phase !== 'connected';
  $('copy-terminal').disabled = !term.hasSelection();
  $('terminal-size').textContent = term.cols + ' × ' + term.rows;
  $('terminal-retry').hidden = live;
  $('terminal-error').textContent = t(error);
}

function connect() {
  const tab = active;
  if (!tab?.target || tab.channel?.socket || (!tab.channel && loading)) return;
  actions.reset();
  tab.channel?.dispose();
  tab.channel = null;
  $('terminal-setup').hidden = true;
  $('terminal-session').hidden = false;
  tab.channel = new TerminalSession({
    container:$('terminal-panes'), endpoint:endpoint + '/terminal', target:tab.target, notify,
    changed(event) {
      if (!tab.channel) return;
      if (event === 'selection' || event === 'size') {
        if (tab !== active) return;
        const {term} = tab.channel;
        $('copy-terminal').disabled = !term.hasSelection();
        $('terminal-size').textContent = term.cols + ' × ' + term.rows;
        return;
      }
      updateTab(tab);
      syncWindow();
      if (tab !== active) return;
      if (event === 'end' && $('terminal-paste').open) actions.reset();
      renderChannel();
      if (event === 'connected' && !document.querySelector('dialog[open]')) tab.channel.term.focus();
    },
  });
  updateTab(tab);
  renderChannel();
  tab.channel.connect();
}

function removeTab(tab) {
  const index = tabs.indexOf(tab);
  if (index < 0) return;
  tab.channel?.dispose();
  tab.entry.remove();
  tabs.splice(index,1);
  syncWindow();
  if (tab !== active) return;
  if (tabs.length) activate(tabs[Math.min(index,tabs.length - 1)]);
  else if (window.webkit?.messageHandlers?.chemDesktop) window.close();
  else newTab();
}
function requestExit(tab, close = false) {
  if (tab.channel?.phase !== 'connected') {
    if (close) removeTab(tab);
    else tab.channel?.end();
    return;
  }
  pendingExit = {tab,close};
  notify('');
  $('confirm-heading').textContent = t(close ? '关闭此终端？' : '断开 SSH 连接？');
  $('confirm-location').textContent = describe(tab);
  $('confirm-action').textContent = t(close ? '关闭终端' : '断开连接');
  $('terminal-confirm').showModal();
  $('confirm-cancel').focus();
}
$('confirm-cancel').onclick = () => $('terminal-confirm').close();
$('confirm-action').onclick = () => {
  const {tab,close} = pendingExit;
  $('terminal-confirm').close();
  if (close) removeTab(tab);
  else tab.channel.end();
};
$('terminal-confirm').onclose = () => { pendingExit = null; };
$('new-terminal').onclick = () => newTab();
$('refresh-targets').onclick = loadTargets;
$('terminal-connect').onclick = $('reconnect').onclick = connect;
$('disconnect').onclick = () => requestExit(active);
$('change-location').onclick = () => {
  actions.reset();
  active.channel.dispose();
  active.channel = null;
  activate(active);
  void loadTargets();
};

function applyAppearance() {
  const style = terminalStyle();
  $('font-reset').textContent = style.fontSize + ' px';
  $('font-decrease').disabled = style.fontSize <= 11;
  $('font-increase').disabled = style.fontSize >= 24;
  for (const {channel} of tabs) {
    if (!channel) continue;
    channel.term.options = style;
    channel.resize();
  }
}
function fontSize(step) {
  const size = terminalStyle().fontSize;
  window.chemistryTheme.save({terminalSize:step ? Math.max(11,Math.min(24,size + step)) : 14});
}
$('font-decrease').onclick = () => fontSize(-1);
$('font-increase').onclick = () => fontSize(1);
$('font-reset').onclick = () => fontSize(0);
new MutationObserver(applyAppearance).observe(document.documentElement,{
  attributes:true, attributeFilter:['style','data-theme','data-palette'],
});
document.fonts.ready.then(applyAppearance);
window.addEventListener('languagechange', () => {
  for (const tab of tabs) updateTab(tab);
  if (current()) renderChannel();
  else renderChoices();
});

document.addEventListener('keydown', event => {
  if (event.isComposing || event.altKey || document.querySelector('dialog[open]')) return;
  const key = event.key.toLowerCase();
  const command = event.metaKey || (event.ctrlKey && event.shiftKey);
  if (!command) return;
  let action;
  if (key === 't') action = () => newTab();
  else if (key === 'w') action = () => requestExit(active,true);
  else if (current()) {
    if (key === 'f') action = actions.find;
    if (key === 'k') action = () => $('clear-terminal').click();
    if (key === 'c' && current().term.hasSelection() && $('terminal-panes').contains(event.target)) {
      action = () => $('copy-terminal').click();
    }
    if (['=','+','-','_','0'].includes(key)) action = () => fontSize(key === '0' ? 0 : '-_'.includes(key) ? -1 : 1);
  }
  if (!action) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  action();
}, true);

window.addEventListener('beforeunload',event => {
  if (tabs.some(tab => tab.channel?.phase === 'connected')) {
    event.preventDefault();
    event.returnValue = true;
  }
});
window.addEventListener('pagehide', () => {
  for (const {channel} of tabs) if (channel?.socket) channel.end();
});
newTab(Object.fromEntries(new URLSearchParams(location.search)));
