import {escapeHtml as esc} from '../components/core.mjs';
import {getLanguage,t} from '../components/i18n.mjs';

const endpoint = '/api/automation/notifications';
const labels = {
  completed:'已完成', failed:'失败', blocked:'上游受阻', unconverged:'未收敛',
  needs_review:'待核对', submission_rejected:'提交被拒绝', uncertain:'需核对回执',
  stopped:'已停止', cancelled:'已取消',
};

function group(events, title, total) {
  if (!events.length) return '';
  const rows = events.map(item => {
    const time = new Date(item.created_at);
    const date = time.toLocaleString(getLanguage(), {month:'numeric', day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
    const name = [item.session_title, item.scheduler_job_id && '#' + item.scheduler_job_id].filter(Boolean).join(' · ');
    const action = t('标为已读');
    const id = esc(item.id);
    return `<div class="notification-row"${item.read_at?'':' data-unread'}>
      <span class="read-dot"></span>
      <a href="/?session=${encodeURIComponent(item.session_id)}" data-notice="${id}">
        <span class="notice-name" data-no-i18n>${esc(item.title)}</span>
        <span class="notice-state">${t(labels[item.kind] || '待核对')}</span>
        <small data-no-i18n>${esc(name)}</small>
        <time datetime="${esc(item.created_at)}" title="${esc(time.toLocaleString())}">${esc(date)}</time>
      </a>
      ${item.read_at?'':`<button class="icon-button" data-read="${id}" title="${action}" aria-label="${action} · ${esc(item.title)}"><svg class="icon" aria-hidden="true"><use href="/assets/design/ui-icons.svg#i-check"/></svg></button>`}
    </div>`;
  }).join('');
  return `<section class="notice-group"><h3>${t(title)}<small>${total}</small></h3>${rows}
    ${total>events.length && events.length<10000 ? '<button data-more-notices>'+t('查看更多')+'</button>' : ''}</section>`;
}

export function createNotifications({api, open, navigationLocked, toast}) {
  const $ = id => document.getElementById(id);
  const panel = $('notification-panel'), list = $('notification-list'), entry = $('notification-entry');
  const all = $('notification-read-all'), status = $('monitor-status');
  const filters = panel.querySelectorAll('[data-notice-filter]');
  let enabled = false, generation = 0, limit = 40, unreadOnly = false, through = null;
  let items = [], signature = '', writing = false, loading = false;
  function displayUnread(count) {
    $('unread-count').textContent = count > 99 ? '99+' : count || '';
    entry.title = count ? t('通知') + ' · ' + count : t('通知');
    entry.setAttribute('aria-label',entry.title);
    all.disabled = !count || writing;
  }
  function message(text = '') {
    status.hidden = !text;
    status.textContent = text;
  }
  async function refresh(full = panel.open) {
    if (!enabled || writing) return;
    const token = ++generation;
    loading = true;
    if (full && !signature) {
      all.disabled = true;
      message(t('正在读取…'));
    }
    try {
      const query = full ? `?limit=${limit}&unread_only=${unreadOnly}` : '?summary=true';
      const data = await api(endpoint+query);
      if (token !== generation) return;
      displayUnread(data.unread);
      if (!full) return;
      message(data.monitor?.error || '');
      through = data.through;
      const next = JSON.stringify([data.events,data.totals,unreadOnly,getLanguage()]);
      if (next === signature) return;
      signature = next;
      items = data.events;
      const normal = items.filter(e=>e.kind==='completed'), other = items.filter(e=>e.kind!=='completed');
      const focus = document.activeElement?.dataset;
      list.innerHTML = group(other,'需关注',data.totals?.exception ?? other.length)
        + group(normal,'已完成',data.totals?.normal ?? normal.length)
        || `<p class="queue-message">${t(unreadOnly ? '没有未读通知' : '暂无方案或作业通知')}</p>`;
      const id = focus?.read || focus?.notice;
      if (id) (list.querySelector(`[data-notice="${CSS.escape(id)}"]`) || filters[Number(unreadOnly)]).focus({preventScroll:true});
    } catch (error) {
      if (token === generation) {
        message(error.message);
        entry.title = t('通知读取失败');
        entry.setAttribute('aria-label',entry.title);
      }
    } finally {if (token === generation) loading = false;}
  }
  async function read(id, navigate = false) {
    if (writing || !enabled) return;
    const item = items.find(e=>e.id===id);
    if (navigate && navigationLocked()) return message(t('对话正在处理请求，请稍后打开。'));
    const token = ++generation;
    writing = true;
    try {
      if (!id) await api(endpoint+'/read-all'+(through == null ? '' : '?through='+through),{method:'POST'});
      else if (!item?.read_at) await api(endpoint+'/'+encodeURIComponent(id)+'/read',{method:'POST'});
      if (token !== generation) return;
      if (navigate && item && panel.open) {
        panel.close();
        await open(item);
      }
    } catch (error) {
      if (token === generation) {
        if (panel.open) message(error.message);
        else toast(error.message);
      }
      return;
    } finally {
      if (token === generation) writing = loading = false;
    }
    void refresh();
  }
  all.onclick = () => read(null);
  list.onclick = event => {
    if (event.target.closest('[data-more-notices]')) {limit=Math.min(10000,limit+40);void refresh();return;}
    const button = event.target.closest('[data-read]');
    if (button) return void read(button.dataset.read);
    const link = event.target.closest('[data-notice]');
    if (!link || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    void read(link.dataset.notice,true);
  };
  for (const button of filters) button.onclick = () => {
    if (writing) return;
    unreadOnly = button.dataset.noticeFilter === 'unread';
    for (const filter of filters) filter.setAttribute('aria-pressed',filter===button);
    limit=40;list.scrollTop=0;void refresh();
  };
  $('notification-refresh').onclick = () => refresh();
  entry.addEventListener('click',()=>refresh(true));
  window.addEventListener('languagechange',()=>refresh());
  document.addEventListener('visibilitychange',()=>{if(!document.hidden) void refresh();});
  setInterval(()=>{if(!document.hidden && !loading) void refresh();},15000);
  return {enabled(value) {
    const changed = enabled !== value;
    enabled=value;entry.hidden=!value;
    if (!changed) return;
    if (enabled) void refresh();
    else {
      generation++; signature=''; limit=40; items=[]; through=null;
      loading=writing=unreadOnly=false;
      for(const button of filters) button.setAttribute('aria-pressed',button===filters[0]);
      panel.close();list.replaceChildren();displayUnread(0);message();
    }
  },refresh};
}
