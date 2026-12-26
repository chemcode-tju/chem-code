import {t} from './i18n.mjs';
import {messageRow, projectContacts} from './project-view.mjs';

const $ = id => document.getElementById(id);
const pageSize = 20;

/** Keep expanded history when a new first page or an acknowledgement arrives. */
export function messagePage(view, data, {more, background}) {
  // A full new page can arrive while offline. Without overlap, restart at
  // the new cursor rather than jumping straight past the unseen messages.
  const preserve = background && view.items.length > pageSize &&
    data.items.some(item => item.id === view.items[0].id);
  const items = new Map();
  if (more) for (const item of view.items) items.set(item.id, item);
  for (const item of data.items) items.set(item.id, item);
  if (preserve) for (const item of view.items) {
    if (!items.has(item.id)) items.set(item.id, item);
  }
  const next = preserve ? view.next : data.next_before_id ? {before_id:data.next_before_id}
    : data.next_offset ? {offset:data.next_offset} : null;
  return {items:[...items.values()], next};
}

export function createProjectMail({api, state, save, feedback}) {
  const form = $('project-message-form'), recipients = $('project-recipient');
  const list = $('project-mail-list'), input = $('project-message');
  const wake = $('project-message-wake');
  let current = null;
  const valid = view => current === view && state.accountVersion === view.account && view.sender === state.sessionId;
  const path = view => '/api/projects/' + encodeURIComponent(view.project.id) + '/messages';

  function draw() {
    const {items, sender, contacts} = current;
    list.innerHTML = items.map(message => messageRow(message, contacts, sender)).join('') ||
      `<p class="project-hint">${t('暂无线程消息。')}</p>`;
    $('project-mail-more').hidden = !current.next;
  }

  function contacts(project) {
    if (!current || !valid(current)) return;
    const previous = recipients.value;
    current.project = project;
    current.contacts = projectContacts(project);
    const sender = current.sender;
    $('project-sender').textContent = current.contacts.get(sender) || '';
    recipients.replaceChildren();
    if (current.contacts.size > 2 && sender === project.lead_id) {
      const placeholder = new Option(t('选择接收线程'),'');
      placeholder.disabled = true;
      recipients.add(placeholder);
    }
    for (const [id, name] of current.contacts) {
      if (id === sender) continue;
      const option = new Option(name, id);
      option.dataset.noI18n = '';
      recipients.add(option);
    }
    // Do not silently retarget a draft while other subtasks appear.
    if (previous) recipients.value = previous;
    else if (sender !== project.lead_id) recipients.value = project.lead_id;
    else if (current.contacts.size > 2) recipients.value = '';
    form.hidden = !recipients.length || !current.contacts.has(sender);
    $('project-mail-empty').hidden = !form.hidden;
  }

  async function read(more = false, background = false) {
    const view = current;
    if (!view || !valid(view)) return;
    if (background && list.hasAttribute('aria-busy')) return;
    const request = ++view.generation;
    const page = more ? view.next : {offset:0};
    const query = new URLSearchParams({session_id:view.sender, ...page, limit:pageSize});
    if (!background) feedback();
    list.setAttribute('aria-busy','true');
    try {
      const data = await api(path(view) + '?' + query);
      if (!valid(view) || request !== view.generation) return;
      Object.assign(view, messagePage(view, data, {more,background}));
      draw();
    } catch (error) {
      if (valid(view) && request === view.generation && !background) feedback(error.message,true);
    } finally {
      if (valid(view) && request === view.generation) list.removeAttribute('aria-busy');
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    const view = current;
    if (!view || !valid(view)) return;
    const message = input.value.trim(), to = recipients.value;
    if (!message) return feedback('请填写消息。');
    if (to === view.sender || !view.contacts.has(to)) return feedback('请选择其他项目线程。');
    const body = {from_session_id:view.sender, to_thread_id:to, message, wake:wake.checked};
    const key = JSON.stringify(body);
    if (view.attempt?.key !== key) view.attempt = {key, id:crypto.randomUUID()};
    body.request_id = view.attempt.id;
    void save(() => api(path(view), {method:'POST', body:JSON.stringify(body)}), () => {
      if (!valid(view)) return;
      view.attempt = null;
      input.value = '';
      wake.checked = false;
      input.focus();
      void read();
    });
  });
  recipients.addEventListener('change', () => { wake.checked = false; });
  list.addEventListener('click', event => {
    const reply = event.target.closest('[data-reply-thread]');
    if (!reply || !current?.contacts.has(reply.dataset.replyThread)) return;
    recipients.value = reply.dataset.replyThread;
    wake.checked = false;
    input.focus();
  });
  $('project-mail-more').addEventListener('click', () => read(true));

  return {
    reset() {
      current = null;
      form.reset();
      recipients.replaceChildren();
      $('project-sender').replaceChildren();
      list.replaceChildren();
      list.removeAttribute('aria-busy');
      $('project-mail-more').hidden = true;
    },
    open(project) {
      current = {project, sender:state.sessionId, account:state.accountVersion, items:[], generation:0};
      contacts(project);
      void read();
      if (!form.hidden) recipients.focus();
    },
    contacts, read,
    translate() { if (current && valid(current)) { contacts(current.project); draw(); } },
  };
}
