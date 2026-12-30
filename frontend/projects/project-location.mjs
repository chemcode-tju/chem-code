import {createFolderDialog} from '../components/folder-dialog.mjs';
import {hostLabel} from './project-view.mjs';
import {t} from '../components/i18n.mjs';

const $ = id => document.getElementById(id);
const localHost = {id:'local', transport:'local', enabled:true};
const customModel = '__custom__';

function option(label, id) {
  const item = new Option(label, id);
  item.dataset.noI18n = '';
  return item;
}

/** A project root, an agent's host and the requested compute cluster are distinct. */
export function projectLocations(data = {}) {
  const ssh = (data.hosts || []).filter(item => item.enabled && item.id !== 'local' && item.transport === 'ssh');
  const local = data.hosts?.find(item => item.id === 'local' && item.enabled);
  const hosts = [local || localHost, ...ssh];
  const agents = (data.agents || []).filter(item => item.enabled && hosts.some(host => host.id === item.host_id));
  return {hosts, ssh, agents, native:!!data.desktop_folder_picker};
}

export function createProjectLocations({api, state}) {
  const host = $('project-host'), path = $('project-directory'), browse = $('project-browse');
  const agent = $('project-agent'), model = $('project-model'), target = $('project-compute');
  const custom = $('project-model-custom');
  const folders = createFolderDialog(api, browse, selectDirectory);
  const drafts = new Map();
  let inventory, available, previousHost, assignable = false, generation = 0, catalog = 0;

  const hostName = id => hostLabel(id, inventory.hosts);

  function selectDirectory(directory) {
    path.value = directory;
    path.dispatchEvent(new Event('input', {bubbles:true}));
    return true;
  }

  function canBrowse() {
    browse.hidden = !available || !inventory.hosts.some(item => item.id === host.value);
  }

  function render() {
    const selected = host.value || 'local';
    const hosts = inventory.hosts.map(item => item.id);
    // A temporarily unavailable project host must never silently become local.
    if (!hosts.includes(selected)) hosts.push(selected);
    host.replaceChildren(...hosts.map(id => option(hostName(id), id)));
    host.value = selected;
    canBrowse();
    agent.replaceChildren(new Option(t('跟随主对话'), ''), ...inventory.agents.map(item =>
      option(`${item.name || item.id} · ${hostName(item.host_id)}`, item.id)));
    target.replaceChildren(new Option(t('不指定'), ''), ...inventory.ssh.map(item => option(hostName(item.id), item.id)));
    $('project-compute-row').hidden = !inventory.ssh.length;
    $('project-assignment').hidden = !assignable || !available || (!inventory.agents.length && !inventory.ssh.length);
  }

  function translate() {
    for (const item of host.options) item.textContent = hostName(item.value);
    for (const item of agent.options) {
      const instance = inventory.agents.find(value => value.id === item.value);
      if (instance) item.textContent = `${instance.name || instance.id} · ${hostName(instance.host_id)}`;
    }
  }

  function reset() {
    generation++;
    catalog++;
    folders.close();
    drafts.clear();
    previousHost = 'local';
    host.replaceChildren(new Option(t('本机'), 'local'));
    inventory = projectLocations();
    assignable = false;
    available = false;
    browse.removeAttribute('aria-busy');
    render();
    resetModel();
  }

  async function load() {
    reset();
    if (state.auth.enabled) return;
    const version = generation;
    try {
      const data = await api('/api/hosting');
      if (version !== generation) return;
      inventory = projectLocations(data);
      available = true;
      render();
    } catch { /* Without host access keep the local default and any existing location. */ }
  }

  function configure(project) {
    previousHost = project?.host_id || 'local';
    drafts.clear();
    if (![...host.options].some(item => item.value === previousHost)) host.add(option(previousHost, previousHost));
    host.value = previousHost;
    path.value = project?.directory || '';
    canBrowse();
  }

  host.addEventListener('change', () => {
    drafts.set(previousHost, path.value);
    previousHost = host.value;
    path.value = drafts.get(previousHost) || '';
    canBrowse();
  });

  browse.addEventListener('click', async () => {
    if (browse.hasAttribute('aria-busy')) return;
    const version = generation, selected = host.value, directory = path.value;
    const active = () => version === generation && host.value === selected && path.value === directory &&
      !$('project-form').hidden && !browse.disabled;
    const web = message => folders.open({host:selected, label:hostName(selected), directory, message});
    if (selected !== 'local' || !inventory.native) return web();
    browse.setAttribute('aria-busy','true');
    try {
      const result = await api('/api/hosting/hosts/local/folder-picker', {
        method:'POST', body:JSON.stringify({path:directory}),
      });
      if (active() && result?.path) selectDirectory(result.path);
    } catch (error) {
      if (active()) web(error.message);
    } finally {
      if (version === generation) browse.removeAttribute('aria-busy');
    }
  });

  function resetModel() {
    catalog++;
    model.replaceChildren(new Option(t('默认模型'), ''));
    $('project-model-row').hidden = !agent.value;
    model.removeAttribute('aria-busy');
    custom.value = '';
    custom.hidden = true;
    custom.required = false;
  }

  function assignment(isNew) {
    assignable = isNew;
    agent.value = target.value = '';
    resetModel();
    $('project-assignment').hidden = !isNew || !available || (!inventory.agents.length && !inventory.ssh.length);
  }

  agent.addEventListener('change', async () => {
    resetModel();
    const instance = inventory.agents.find(item => item.id === agent.value);
    if (!instance) return;
    const request = catalog;
    model.setAttribute('aria-busy','true');
    try {
      const result = await api('/api/hosting/agents/' + encodeURIComponent(instance.id) + '/models');
      if (request !== catalog) return;
      for (const item of result.models || []) model.add(option(item.name || item.id, item.id));
      if (instance.backend === 'builtin' && result.provider !== 'chatgpt') {
        model.add(new Option(t('手动填写模型 ID'), customModel));
      }
    } catch {
      if (request === catalog) model.options[0].textContent = t('默认模型（目录不可用）');
    } finally {
      if (request === catalog) model.removeAttribute('aria-busy');
    }
  });
  model.addEventListener('change', () => {
    custom.hidden = model.value !== customModel;
    custom.required = !custom.hidden;
    if (!custom.hidden) custom.focus();
  });

  return {
    reset, load, configure, assignment, translate,
    get inventory() { return inventory; },
    fields: () => ({host_id:host.value, directory:path.value.trim()}),
    dispatch: () => ({
      instance_id:agent.value, model:model.value === customModel ? custom.value.trim() : model.value,
      compute_host:target.value,
    }),
  };
}
