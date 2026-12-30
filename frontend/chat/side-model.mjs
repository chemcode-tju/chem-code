import { createCascadeMenu } from '../components/agent-menu.mjs';
import { t } from '../components/i18n.mjs';

// A side selection lives only in this tab and conversation, never in main-agent settings.
export function createSidePicker(anchor, { api, catalog, state }) {
  const menu = createCascadeMenu(anchor, 'side-model-menu', 'start');
  const choices = new Map();
  let owner = null, revision = 0;
  const current = () => choices.get(owner);
  const follow = () => t('跟随主对话');
  function render() {
    const label = current()?.label || follow();
    anchor.querySelector('span').textContent = label;
    anchor.title = label;
    document.getElementById('side-context').hidden = !current();
  }
  function close() {
    revision++;
    menu.close();
  }
  function choose(agent, model) {
    if (agent) {
      const choice = {backend: agent.backend, instance_id: agent.id, model: model.id};
      choices.set(owner, {choice, label: model.name || model.id});
    } else choices.delete(owner);
    close();
    render();
    document.getElementById('side-input').focus();
  }
  async function models(agent, reload = false) {
    const token = ++revision;
    const title = agent.name;
    menu.column(1, title, [{message: t('正在读取…')}]);
    const open = () => token === revision && menu.isColumnOpen(1, title);
    const refresh = {label: t('刷新模型列表'), command: true, action: () => models(agent, true)};
    try {
      const data = state.auth.enabled ? await api('/api/model/models') : await catalog(agent.id, reload);
      if (!open()) return;
      const selected = current()?.choice;
      const rows = (data.models || []).filter(model => model.id).map(model => ({
        label: model.name || model.id, noTranslate: true,
        searchText: [model.name, model.id].join(' '),
        selected: selected?.instance_id === agent.id && model.id === selected.model,
        action: () => choose(agent, model),
      }));
      if (data.authenticated === false || !rows.length) {
        menu.column(1, title, [{message: data.message || t('暂无可用模型')}, refresh]);
      } else {
        menu.column(1, title, [...rows, refresh], null, rows.length > 8 ? t('搜索模型') : '');
      }
    } catch (error) {
      if (open()) menu.column(1, title, [{message: error.message}, refresh]);
    }
  }
  anchor.onclick = async () => {
    if (menu.visible) return close();
    const token = ++revision;
    const first = {label: follow(), selected: !current(), action: () => choose()};
    const title = t('侧聊模型');
    menu.open(title, [first, {message: t('正在读取…')}]);
    try {
      const agents = state.auth.enabled
        ? [{id:'local-builtin', name:'Chem Agent', backend:'builtin'}]
        : (await api('/api/hosting')).agents.filter(a => a.enabled && a.host_id === 'local');
      if (token !== revision || !menu.visible) return;
      const rows = agents.map(agent => ({
        label: agent.id === 'local-antigravity' ? 'Antigravity · Gemini' : agent.name,
        branch: true, noTranslate: true, selected: current()?.choice.instance_id === agent.id,
        action: () => models(agent),
      }));
      menu.column(0, title, [first, ...rows]);
    } catch (error) {
      if (token === revision && menu.visible) menu.column(0, title, [first, {message:error.message}]);
    }
  };
  window.addEventListener('languagechange', render);
  return {
    get value() { return current()?.choice; },
    select(id) { close(); owner = id; render(); },
    reset() { choices.clear(); close(); owner = null; render(); },
    close,
  };
}
