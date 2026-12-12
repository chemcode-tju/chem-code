// The page owns navigation and form state. AppKit only mirrors controls from the
// active workspace, and sends their commands back through the same checked paths.
const controls = {
  chat: {buttons:['new-chat', 'tools-toggle']},
  research: {buttons:['research-reload','research-new']},
  monitor: {buttons:['queue-refresh'], scope:'queue-host'},
  tasks: {buttons:['wake-refresh'], scope:'wake-scope'},
  board: {buttons:['job-board-refresh'], scope:'job-board-host'},
  memory: {buttons:['new-note']},
};
const $ = id => document.getElementById(id);
const label = element => element.getAttribute('aria-label') || element.title || element.textContent.trim();

export function toolbarScope(select) {
  if (!select) return null;
  return {
    label: select.labels?.[0]?.textContent.trim() || '',
    disabled: select.disabled || !select.options.length,
    choices: Array.from(select.options).filter(option=>!option.hidden).map(option => ({
      text:option.label, value:option.value, checked:option.selected, disabled:option.disabled,
    })),
  };
}

export function installDesktopToolbar(workspaces, currentWorkspace) {
  const root = document.documentElement;
  const bridge = window.webkit?.messageHandlers?.chemDesktop;
  if (window !== window.top || !bridge || root.dataset.appkit !== '1') return null;
  let previous = '', queued = false;
  function sync() {
    queued = false;
    if (!$('login-screen').hidden) return;
    const workspace = currentWorkspace();
    const {buttons,scope} = controls[workspace];
    const inspectorMax = document.body.classList.contains('dock-max');
    const actions = buttons.map(id => ({id, label:label($(id)), disabled:$(id).disabled}));
    if (workspace === 'chat') {
      const collapsed = $('sidebar-content').hidden;
      actions.unshift({id:'toggle-sidebar', label:label($(collapsed?'sidebar-expand':'sidebar-collapse')), disabled:inspectorMax});
    }
    const settings = $('workspace-settings').querySelector('iframe');
    const snapshot = {
      action:'toolbar', workspace, actions,
      title:settings && $('workspace-settings').open ? label(settings) :
        $(workspaces[workspace].heading).textContent.trim().slice(0,256),
      blocked:!!document.querySelector('dialog[open]'),
      scope:scope ? toolbarScope($(scope)) : null,
    };
    const signature = JSON.stringify(snapshot);
    if (previous === signature) return;
    bridge.postMessage(snapshot);
    previous = signature;
    root.dataset.nativeToolbar = '1';
  }
  function schedule() {
    if (!queued) { queued = true; queueMicrotask(sync); }
  }
  // Observe the small control surfaces only. Streaming messages and canvas
  // mutations should never cause a native toolbar rebuild.
  const observer = new MutationObserver(schedule);
  for (const el of document.querySelectorAll('.queue-toolbar,.topbar,.sidebar-header,#new-chat')) {
    observer.observe(el,{childList:true,characterData:true,subtree:true,attributes:true,
      attributeFilter:['disabled','aria-label','aria-expanded','selected']});
  }
  for (const el of document.querySelectorAll('dialog,.workspace-rail a,#login-screen,#sidebar-content,body')) {
    observer.observe(el,{attributes:true,attributeFilter:['aria-current','hidden','class','open']});
  }
  for (const {scope} of Object.values(controls)) if (scope) $(scope).addEventListener('change', schedule);
  window.addEventListener('languagechange',schedule);
  window.addEventListener('pageshow',schedule);
  schedule();

  return (command, choice) => {
    const workspace = currentWorkspace();
    const {buttons,scope} = controls[workspace];
    if (scope && command === scope) {
      const select = $(scope);
      const option = Array.from(select.options).find(item => item.value === choice);
      if (option && !option.hidden && !option.disabled && !select.disabled && option !== select.selectedOptions[0]) {
        select.value = choice;
        select.dispatchEvent(new Event('change',{bubbles:true}));
      }
      return true;
    }
    if (!buttons.includes(command)) return false;
    if (!$(command).disabled) $(command).click();
    return true;
  };
}
