import {t, translateUI} from '../components/i18n.mjs';
import {settingsDisclosure} from './settings-disclosure.mjs';

const names = {builtin:'Chem Agent', codex:'Codex', antigravity:'Antigravity'};
const commands = {codex:'codex', antigravity:'agy'};
const localDefaults = new Set(['local-builtin','local-codex','local-antigravity']);
const $ = id => document.getElementById(id);
function option(label,value) {
  const item = new Option(label,value);
  item.dataset.noI18n = '';
  return item;
}

function agentCard(agent, editInstance) {
  const {id,backend,name,model,effort,executable,enabled} = agent;
  const subtitle = [name === names[backend] ? '' : names[backend], model || t('跟随默认模型'),
    enabled ? '' : t('未启用')].filter(Boolean).join(' · ');
  const {card,body} = settingsDisclosure(name, subtitle, {backend});
  card.dataset.instance = id;
  const facts = document.createElement('dl');
  facts.className = 'hosting-facts';
  for (const [label,value] of [['程序路径',executable],['默认模型',model],['推理强度',effort]]) {
    if (!value) continue;
    const dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = t(label);
    dd.textContent = value;
    dd.dataset.noI18n = '';
    facts.append(dt,dd);
  }
  const edit = document.createElement('button');
  edit.type = 'button';
  edit.className = 'secondary';
  edit.textContent = t('编辑');
  edit.onclick = () => editInstance(agent,edit);
  body.append(facts,edit);
  return card;
}

export function createHostingSettings(api, onInventory) {
  const select = $('agent-host'), form = $('instance-form'), list = $('host-agent-list');
  const add = $('host-add-agent'), discover = $('host-discover'), notice = $('hosting-notice');
  let host = new URLSearchParams(location.search).get('host') || 'local';
  let instance, editorTrigger, data, pending, dirty = false, busy = false, stale = true;

  function notify(message='', error=false) {
    notice.textContent = t(message);
    notice.classList.toggle('error',error);
  }
  function controls() {
    const editing = !form.hidden;
    for (const el of [...form.elements, ...list.querySelectorAll('button')]) el.disabled = busy;
    select.disabled = add.disabled = discover.disabled = busy || editing || !select.value;
    form.setAttribute('aria-busy',String(busy));
  }
  function render() {
    const hosts = data.hosts.filter(item=>item.enabled);
    if (!hosts.some(item=>item.id === host) && form.hidden) host = hosts.find(item=>item.id === 'local')?.id || hosts[0]?.id;
    select.replaceChildren(...hosts.map(item=>item.id === 'local' ? new Option(t('此计算机'),item.id) : option(item.name,item.id)));
    select.value = host || '';
    select.title = select.selectedOptions[0]?.label || '';
    $('local-agent-services').hidden = host !== 'local';
    const expanded = new Set([...list.querySelectorAll('details[open]')].map(row=>row.dataset.instance));
    const instances = data.agents.filter(item=>item.host_id === host && !localDefaults.has(item.id));
    list.replaceChildren(...instances.map(agent=>{
      const card = agentCard(agent,editInstance);
      card.open = expanded.has(agent.id);
      return card;
    }));
    if (host !== 'local' && !instances.length) {
      const message = document.createElement('p');
      message.className = 'hosting-empty';
      message.textContent = t('此主机尚未添加 Agent');
      list.append(message);
    }
    controls();
    translateUI();
  }
  function accept(next) {
    data = next;
    render();
    onInventory(data);
  }
  // Read only on the Agent tab. A server edit invalidates the inventory,
  // opening the server list or changing its display language does not.
  async function load() {
    if (pending) return pending;
    if (!stale) return;
    pending = (async () => {
      do {
        stale = false;
        const next = await api('/api/hosting');
        if (!stale) accept(next);
      } while (stale);
    })();
    try { await pending; }
    catch (error) { stale = true; throw error; }
    finally { pending = null; }
  }
  async function act(operation, success='已保存') {
    if (busy || pending) return;
    busy = true;
    notify('正在处理…');
    controls();
    try { await operation(); notify(success); }
    catch (error) { notify(error.message,true); }
    finally { busy = false; controls(); }
  }
  function clearCatalog() {
    $('instance-models').replaceChildren();
    $('instance-efforts').replaceChildren();
  }
  function editInstance(row=null, trigger=add) {
    if (!form.hidden && dirty) return notify('请先保存或取消当前修改。',true);
    editorTrigger = trigger;
    instance = row;
    dirty = false;
    form.hidden = false;
    $('instance-title').textContent = t(row ? '编辑 Agent' : '添加 Agent');
    $('instance-name').value = row?.name || names.codex;
    $('instance-backend').value = row?.backend || 'codex';
    $('instance-executable').value = row?.executable || commands.codex;
    $('instance-model').value = row?.model || '';
    $('instance-effort').value = row?.effort || '';
    $('instance-enabled').checked = row?.enabled !== false;
    clearCatalog();
    notify();
    controls();
    $('instance-name').focus();
  }
  function saveInstance(probe) {
    if (!form.reportValidity()) return;
    if (!host || host !== select.value) return notify('当前主机不可用，请取消后重新选择。',true);
    const item = {
      id:instance?.id || `${host}-${crypto.randomUUID()}`, host_id:host,
      name:$('instance-name').value.trim(), backend:$('instance-backend').value,
      executable:$('instance-executable').value.trim(), model:$('instance-model').value.trim(),
      effort:$('instance-effort').value.trim(), enabled:$('instance-enabled').checked,
    };
    void act(async()=>{
      const path = `/api/hosting/agents/${encodeURIComponent(item.id)}`;
      instance = await api(path,{method:'PUT',body:JSON.stringify(item)});
      dirty = false;
      form.hidden = !probe;
      stale = true;
      await load();
      if (!probe) return;
      clearCatalog();
      const result = await api(path+'/models');
      if (!result.authenticated) throw new Error(result.message || t('请在所选主机登录 Agent'));
      const models = result.models || [];
      const efforts = new Set(models.flatMap(model=>model.efforts || []).map(level=>level.id || level));
      $('instance-models').replaceChildren(...models.map(model=>option(model.name || model.id,model.id)));
      $('instance-efforts').replaceChildren(...[...efforts].map(value=>option(value,value)));
    });
  }
  select.onchange = () => { host = select.value; notify(); render(); };
  discover.onclick = () => act(async()=>{
    accept(await api(`/api/hosting/hosts/${encodeURIComponent(host)}/discover`,{method:'POST'}));
  },'检测完成');
  add.onclick = () => editInstance();
  form.oninput = () => { dirty = true; };
  $('instance-backend').onchange = () => {
    const next = $('instance-backend').value;
    const name = $('instance-name'), path = $('instance-executable');
    if (!name.value || Object.values(names).includes(name.value)) name.value = names[next];
    if (!path.value || Object.values(commands).includes(path.value)) path.value = commands[next];
    clearCatalog();
  };
  form.onsubmit = event => { event.preventDefault(); saveInstance(false); };
  $('instance-probe').onclick = () => saveInstance(true);
  $('instance-cancel').onclick = () => {
    form.hidden = true;
    controls();
    if (!select.value) render();
    (editorTrigger?.isConnected ? editorTrigger : add).focus();
  };
  document.addEventListener('chem:environments-updated',()=>{ stale = true; });
  window.addEventListener('languagechange',()=>{ if (data) render(); });
  return {load};
}
