import {t} from '../components/i18n.mjs';
import {escapeHtml as esc} from '../components/core.mjs';
import {readConnectionCheck} from './connection-checks.mjs';
import {clockTime, duration} from '../workspace/compute/monitor-preferences.mjs';
import {hostState, pollingState, wakeTargets} from '../workspace/compute/monitor-status.mjs';

export function createComputeSettings(selectTab,api) {
  const $ = id => document.getElementById(id);
  let active='',generation=0,storage,snapshot;
  try {storage=window.sessionStorage;} catch {}
  const overview=async()=>{
    const run=++generation;
    $('runtime-refresh').disabled=true;
    const [runtime,selection,health,knowledge,hosting,monitors]=await Promise.all([
      api('/api/environments').catch(()=>null), api('/api/agents/selection').catch(()=>null),
      api('/health').catch(()=>null),api('/api/knowledge/settings').catch(()=>null),
      api('/api/hosting').catch(()=>null),api('/api/hosting/monitors').catch(()=>null),
    ]);
    if(run!==generation || active!=='automation')return;
    $('runtime-refresh').disabled=false;
    snapshot={runtime,selection,health,knowledge,hosting,monitors};
    renderOverview();
  };
  function renderOverview() {
    if (!snapshot) return;
    const {runtime,selection,health,knowledge,hosting,monitors}=snapshot;
    const runtimeHost=$('runtime-host');
    runtimeHost.toggleAttribute('data-no-i18n',Boolean(runtime?.platform_host));
    runtimeHost.textContent=runtime?.platform_host || t('无法读取运行位置');
    $('runtime-monitor').textContent=t(typeof runtime?.monitor_running==='boolean'
      ? (runtime.monitor_running?'运行中':'已停止') : '无法读取监控状态');
    showHelper(monitors);
    const selected=selection?.backend, instance=hosting?.agents.find(a=>a.id===selection?.instance_id);
    const hostName=id=>{
      const name=hosting?.hosts.find(h=>h.id===id)?.name || id;
      const localPrefix='本机 · ';
      return id==='local' && name.startsWith(localPrefix) ? `${t('本机')} · ${name.slice(localPrefix.length)}` : name;
    };
    const agentLabel=instance ? `${hostName(instance.host_id)} · ${instance.name} · ${selection.model || t('跟随默认模型')}`
      : selected==='builtin' ? `Chem Agent · ${t(health?.model_configured?'已配置':'未配置')}` : t('无法读取 Agent 配置');
    const groups=(monitors?.monitors || []).map(m=>[
      hostName(m.host),t(`${m.jobs} 项作业`),m.handoffs && t('交接中'),m.errors.length && t('连接待恢复'),
    ].filter(Boolean).join(' · '));
    if (monitors?.unreadable) groups.push(t('部分作业记录无法读取'));
    const monitorLabel=groups.join(' / ') || t(monitors ? '暂无监控作业' : '无法读取监控状态');
    const nodeLabel=runtime ? t(`已启用 ${runtime.environments.filter(row=>row.enabled).length} 个节点`) : t('无法读取服务器');
    const check=knowledge?.enabled && readConnectionCheck(storage,'openviking',JSON.stringify([knowledge.endpoint,knowledge.root_uri,knowledge.has_api_key]));
    const knowledgeLabel=!knowledge ? t('无法读取知识配置') : !knowledge.enabled ? t('未启用')
      : check ? t(check.authenticated?'上次测试通过':'上次测试失败') : t('已启用 · 尚未检测');
    $('compute-steps').innerHTML=[
      ['Agent 与模型',agentLabel,'agent','model'],
      ['作业监控',monitorLabel,null,'activity'],
      ['服务器与环境',nodeLabel,'servers','servers'],
      ['知识与技能',`OpenViking · ${knowledgeLabel}`,'knowledge','memory'],
    ].map(([name,detail,target,icon])=>overviewItem(name,detail,target,icon)).join('');
  }
  function showHelper(monitors) {
    const assistant = monitors?.assistant;
    $('runtime-helper').hidden = !assistant;
    $('runtime-hosts').replaceChildren();
    if (!assistant) {
      $('runtime-exit').textContent = t(monitors ? '平台关闭后暂停检查。' : '无法读取监控状态');
      return;
    }
    const polling = assistant.installed && assistant.running && !assistant.paused;
    const targets = wakeTargets(assistant);
    $('runtime-polling').textContent = [pollingState(assistant),
      polling && assistant.hosts.length && assistant.interval>0 && duration(assistant.interval),
    ].filter(Boolean).join(' · ');
    $('runtime-wake').textContent = targets.length ? targets.map(host=>host.id).join(' · ')
      : t(!polling ? '不可用' : !assistant.wake_enabled ? '已关闭' : '暂无可用服务器');
    const cells = (name,value) => `<div class="runtime-location"><span>${esc(name)}</span><span>${esc(value)}</span></div>`;
    const rows = assistant.hosts.map(host=>{
      const info = [hostState(host)];
      if (polling && host.checked && !host.stale && !host.error) {
        for (const [key,label] of [['running','运行中'],['pending','排队中'],['other','其他']]) {
          if (Number.isInteger(host[key]) && (key!=='other' || host[key]>0)) info.push(t(label)+' '+host[key]);
        }
      }
      if (host.checked) info.push(clockTime(host.checked,host.stale));
      return cells(host.id,info.filter(Boolean).join(' · '));
    });
    if (assistant.last_wake) rows.push(cells(t('最近后台启动'),clockTime(assistant.last_wake,true)));
    if (assistant.wake_error) rows.push(`<p>${esc(t(assistant.wake_error))}</p>`);
    $('runtime-hosts').innerHTML = rows.join('');
    $('runtime-exit').textContent = t(!assistant.installed || !assistant.running
      ? '从 Chem Code 菜单打开监控助手，退出后仍可监控。'
      : !polling || !assistant.wake_enabled || !assistant.hosts.length
        ? '请检查监控助手的服务器和唤醒设置。'
        : '仅按项目规则接续已登记的作业。电脑休眠或离线时暂停检查，集群作业不受影响。');
  }
  $('runtime-refresh').onclick=overview;
  $('compute-steps').onclick=event=>{
    const button=event.target.closest('[data-generic-setting]');
    if (button) selectTab(button.dataset.genericSetting);
  };
  window.addEventListener('languagechange',()=>{if(active==='automation')renderOverview();});
  return {async activate(panel) {active=panel;generation++;if(panel==='automation')await overview();}};
}

function overviewItem(name, detail, target, icon) {
  const description=`<svg class="icon" aria-hidden="true"><use href="/assets/design/ui-icons.svg#i-${icon}"/></svg>
    <span class="overview-description"><strong>${esc(t(name))}</strong><small data-no-i18n>${esc(detail)}</small></span>`;
  if (!target) return `<li class="overview-item">${description}</li>`;
  return `<li><button type="button" class="overview-item" data-generic-setting="${target}">
    ${description}<svg class="icon" aria-hidden="true"><use href="/assets/design/ui-icons.svg#i-chevron"/></svg>
  </button></li>`;
}
