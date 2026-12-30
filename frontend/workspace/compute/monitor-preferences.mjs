import { getLanguage, t } from '../../components/i18n.mjs';

export function duration(seconds) {
  if (seconds === 0) return t('手动刷新');
  const [divisor, unit] = seconds % 3600 === 0 ? [3600,'小时'] : seconds % 60 === 0 ? [60,'分钟'] : [1,'秒'];
  if (getLanguage() === 'en') return [seconds/divisor, {1:'s',60:'min',3600:'h'}[divisor]].join(' ');
  return [seconds/divisor, t(unit)].join(' ');
}

export function clockTime(value, includeDate = false) {
  const date = new Date(typeof value === 'number' ? value * 1000 : value);
  if (!value || !Number.isFinite(date.getTime())) return '—';
  return date.toLocaleString(getLanguage(), {
    ...(includeDate ? {month:'numeric',day:'numeric'} : {}),
    hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false,
  });
}

const $ = id => document.getElementById(id);
const fields = ['queue', 'job', 'history'];
const path = '/api/job-monitor/settings';

export function monitorPreferences({api, snapshot, onSave}) {
  const dialog = $('monitor-preferences'), form = $('timing-form'), status = $('timing-status');
  const body = form.querySelector('.timing-body');
  let data = null, version = 0, saving = false;

  function message(text = '') {
    status.textContent = text;
    status.hidden = !text;
  }
  function setValues(timing) {
    for (const name of fields) $('timing-'+name).value = String(timing[name+'_seconds']);
  }
  function describe() {
    const {history, wakes} = data;
    const {hosts, next, historyView, last} = snapshot();
    const live = historyView ? hosts.map(host => host.name) :
      hosts.map(host => [host.name, host.error ? t('读取失败') : clockTime(host.checked)].join(' · '));
    if (!hosts.length) live.push(t('尚未配置计算服务器'));
    else if (last && !historyView) live.unshift(t('上次刷新')+' '+clockTime(last));
    if (hosts.length && next && !historyView) live.push(t('下次刷新')+' '+clockTime(next));
    $('timing-live').textContent = live.join('   /   ');
    const platform = [data.platform_running ? t('平台运行中') : t('平台未运行')];
    platform.push(t('跟踪中')+' '+data.active_jobs);
    if (data.remote_jobs) platform.push(t('远端监控')+' '+data.remote_jobs);
    if (data.last_check) platform.push(t('最近作业检查')+' '+clockTime(data.last_check,true));
    if (data.unreadable) platform.push(t('部分方案记录暂时无法读取。'));
    $('timing-platform').textContent = platform.join(' · ');
    const mechanism = [t('扫描周期')+' '+duration(data.sweep_seconds)];
    if (data.last_sweep) mechanism.push(t('上次扫描')+' '+clockTime(data.last_sweep));
    if (data.bridge_enabled) mechanism.push(t('调度事件可提前触发检查'));
    $('timing-mechanism').textContent = [
      mechanism.join(' · '),
      t('仅到期作业会查询状态，实际间隔受扫描和连接耗时影响。'),
      t('远端观察器独立采样')+' '+duration(data.remote_seconds),
    ].join('\n');
    const rows = history.hosts.map(host => {
      const record = history.last_attempts[host];
      const label = {ok:'已采集',unavailable:'记账数据不可用',error:'读取失败',disabled:'未启用'}[record?.status];
      return [host, t(label || '等待采集'), record?.at && clockTime(record.at,true)].filter(Boolean).join(' · ');
    });
    if (!rows.length) rows.push(t('未启用后台历史采集。保存间隔不会启用采集。'));
    else {
      if (!history.running) rows.push(t('采集服务未运行'));
      if (history.next_at) rows.push(t('下次采集')+' '+clockTime(history.next_at,true));
      rows.push(t('失败重试间隔')+' '+duration(history.retry_seconds));
    }
    $('timing-history-state').textContent = rows.join('\n');
    const wake = [wakes.enabled ? t('已启用的定时任务')+' '+wakes.count : t('平台 Agent 已停用')];
    if (wakes.enabled && wakes.next_at) wake.push(t('下次唤醒')+' '+clockTime(wakes.next_at,true));
    $('timing-wake-state').textContent = wake.join(' · ')+'\n'+t('检查队列不会自动发起对话。作业需先登记唤醒。');
    $('timing-instruction').textContent = wakes.instruction;
  }

  $('queue-settings').onclick = async () => {
    const token = ++version;
    data = null;
    body.hidden = true;
    $('timing-save').disabled = $('timing-defaults').disabled = true;
    message(t('正在读取…'));
    dialog.showModal();
    try {
      const response = await api(path);
      if (token !== version || !dialog.open) return;
      data = response;
      for (const name of fields) {
        const key = name+'_seconds';
        $('timing-'+name).replaceChildren(...data.choices[key].map(seconds =>
          new Option(duration(seconds)+(seconds===data.defaults[key]?' · '+t('默认'):''), String(seconds))));
      }
      setValues(data.timing);
      describe();
      message();
      body.hidden = false;
      body.scrollTop = 0;
      $('timing-save').disabled = $('timing-defaults').disabled = false;
    } catch (error) { if (token === version) message(error.message); }
  };
  $('timing-close').onclick = () => dialog.close();
  $('timing-defaults').onclick = () => setValues(data.defaults);
  $('timing-tasks').onclick = () => {dialog.close();$('monitor-tasks-entry').click();};
  dialog.oncancel = event => {if(saving) event.preventDefault();};
  form.onsubmit = async event => {
    event.preventDefault();
    if (!data || saving) return;
    const change = {revision:data.timing.revision};
    for (const name of fields) change[name+'_seconds'] = Number($('timing-'+name).value);
    saving = form.inert = true;
    try {
      const result = await api(path, {method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify(change)});
      onSave(result.timing);
      dialog.close();
    } catch (error) { message(error.message); }
    finally { saving = form.inert = false; }
  };
  return {sync(){if (dialog.open && data) describe();}};
}
