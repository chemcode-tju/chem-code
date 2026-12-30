import {escapeHtml as esc} from '../components/core.mjs';
import {effortLabel} from '../components/agent-menu.mjs';
import {presetDescription} from '../workspace/compute/task-agent-control.mjs';
import {t} from '../components/i18n.mjs';

export function createTaskAgentSettings(api) {
  const section = document.getElementById('task-agent-settings');
  const form = section.querySelector('form');
  const fields = form.elements;
  const notice = section.querySelector('[role="status"]');
  const rows = section.querySelector('[data-presets]');
  const save = form.querySelector('button[type="submit"]');
  const add = section.querySelector('[data-add-preset]');
  let items = [], instances = [], editing = null, catalog = [], catalogRequest;
  let loaded = false, pending = false;

  function lock(value) {
    pending = value;
    add.disabled = value || !form.hidden;
    for (const button of rows.querySelectorAll('button')) button.disabled = add.disabled;
    for (const field of fields) field.disabled = value;
    save.disabled = value || !fields.model.value ||
      [fields.instance, fields.model, fields.effort].some(field => field.selectedOptions[0]?.disabled);
  }

  function draw() {
    rows.innerHTML = items.map(item => `<div class="task-preset-row">
      <span class="agent-identity"><strong data-no-i18n>${esc(item.name)}</strong><span class="agent-model" data-no-i18n>${esc(presetDescription(item))}${item.enabled ? '' : ` · ${esc(t('已停用'))}`}</span></span>
      <button type="button" class="icon-button toolbar-button" data-edit-preset="${esc(item.id)}"
        aria-label="${esc(t('编辑')+' · '+item.name)}" title="${esc(t('编辑'))}">
        <svg class="icon" aria-hidden="true"><use href="/assets/design/ui-icons.svg#i-edit"/></svg>
      </button>
      ${item.enabled ? `<button type="button" class="quiet-button" data-disable-preset="${esc(item.id)}">停用</button>` : ''}
    </div>`).join('') || '<p class="task-preset-empty">暂无执行预设</p>';
  }

  // A missing choice is visible but cannot be submitted. Renaming a preset
  // must not move a saved task to a different model, Agent or reasoning level.
  function restore(field, value) {
    const available = !value || [...field.options].some(option=>option.value === value);
    if (!available) {
      const previous = new Option(`${value} · ${t('不在当前列表')}`,value);
      previous.dataset.noI18n = '';
      previous.disabled = true;
      field.prepend(previous);
    }
    field.value = value;
    field.title = field.selectedOptions[0]?.label || '';
    return available;
  }

  function showInstances(selected) {
    fields.instance.replaceChildren(...instances.map(item=>{
      const label = item.host_id === 'local' ? item.name : `${item.name} · ${item.host_id}`;
      const option = new Option(label,item.id);
      option.dataset.noI18n = '';
      return option;
    }));
    restore(fields.instance, selected);
  }

  async function load(hosting) {
    instances = hosting.agents.filter(item => item.enabled && ['builtin','codex','antigravity'].includes(item.backend));
    if (!form.hidden) {
      const selected = fields.instance.value;
      showInstances(selected);
      if (!instances.some(item=>item.id===selected)) void models();
    }
    if (loaded || pending) return;
    lock(true);
    try {
      items = (await api('/api/agents/presets')).items;
      loaded = true;
      draw();
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      lock(false);
    }
  }

  function efforts(selected = '') {
    const model = catalog.find(item => item.id === fields.model.value);
    fields.effort.innerHTML = `<option value="">${esc(t('跟随模型'))}</option>` + (model?.efforts || []).map(item => {
      const id = typeof item === 'string' ? item : item.id;
      return `<option value="${esc(id)}">${esc(t(effortLabel(id)))}</option>`;
    }).join('');
    restore(fields.effort,selected);
  }

  async function models(model = '', effort = '') {
    catalogRequest?.abort();
    const request = catalogRequest = new AbortController();
    catalog = [];
    fields.model.replaceChildren();
    efforts();
    save.disabled = true;
    if (!instances.some(item=>item.id===fields.instance.value)) {
      notice.textContent = t('请先添加或启用该 Agent。');
      return;
    }
    notice.textContent = t('正在读取模型…');
    try {
      const response = await api(`/api/hosting/agents/${encodeURIComponent(fields.instance.value)}/models`,{signal:request.signal});
      if (request.signal.aborted) return;
      if (!response.authenticated || !response.models?.length) throw Error(response.message || t('请先连接 Agent 并完成登录。'));
      catalog = response.models;
      fields.model.innerHTML = catalog.map(item => `<option data-no-i18n value="${esc(item.id)}">${esc(item.name || item.id)}</option>`).join('');
      restore(fields.model, model || catalog.find(item=>item.default)?.id || catalog[0].id);
      efforts(effort);
      lock(false);
      notice.textContent = save.disabled ? t('此实例未提供所选模型或推理强度。') : '';
    } catch (error) {
      if (!request.signal.aborted) notice.textContent = error.message;
    }
  }

  function edit(item = null) {
    editing = item;
    form.hidden = false;
    fields.name.value = item?.name || '';
    fields.instructions.value = item?.instructions || '';
    save.textContent = t(item && !item.enabled ? '启用并保存' : '保存');
    showInstances(item ? item.instance_id : instances[0]?.id || '');
    lock(false);
    fields.name.focus();
    void models(item?.model, item?.effort);
  }

  async function persist(id, body) {
    const item = await api(`/api/agents/presets/${id}`, {method:'PUT',body:JSON.stringify(body)});
    items = [...items.filter(row => row.id !== id), item];
    draw();
  }

  add.onclick = () => {
    if (!instances.length) {notice.textContent = t('请先添加或启用该 Agent。'); return;}
    edit();
  };
  rows.onclick = async event => {
    const button = event.target.closest('button');
    const item = items.find(row => row.id === (button?.dataset.editPreset || button?.dataset.disablePreset));
    if (!item) return;
    if (button.dataset.editPreset) return edit(item);
    const {id, name, backend, instance_id, model, effort, instructions} = item;
    const body = {name, backend, instance_id, model, effort, instructions, enabled:false};
    lock(true);
    try {await persist(id, body);} catch (error) {notice.textContent = error.message;}
    finally {lock(false);}
  };
  fields.instance.onchange = () => {
    fields.instance.title = fields.instance.selectedOptions[0]?.label || '';
    void models();
  };
  fields.model.onchange = () => {
    fields.model.title = fields.model.selectedOptions[0]?.label || '';
    efforts();
    lock(false);
    notice.textContent = '';
  };
  fields.effort.onchange = () => {
    fields.effort.title = fields.effort.selectedOptions[0]?.label || '';
    lock(false);
    if (!save.disabled) notice.textContent = '';
  };
  form.querySelector('[data-cancel-preset]').onclick = () => {
    catalogRequest?.abort();
    form.hidden = true;
    lock(false);
    notice.textContent = '';
    add.focus();
  };
  form.onsubmit = async event => {
    event.preventDefault();
    const instance = instances.find(item => item.id === fields.instance.value);
    if (!instance || save.disabled) return;
    lock(true);
    try {
      await persist(editing?.id || crypto.randomUUID(), {
        name:fields.name.value,backend:instance.backend,instance_id:instance.id,
        model:fields.model.value,effort:fields.effort.value,instructions:fields.instructions.value,enabled:true,
      });
      form.hidden = true;
      notice.textContent = t('已保存执行预设');
    } catch (error) {notice.textContent = error.message;}
    finally {
      lock(false);
      if (form.hidden) add.focus();
    }
  };
  window.addEventListener('languagechange', () => {
    if (loaded) {draw(); lock(pending);}
  });
  return {load};
}
