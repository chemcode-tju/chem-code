import {icon} from "../components/icons.mjs";
import {escapeHtml as esc, TOOL_LABELS} from '../components/core.mjs';
import {getLanguage,t} from '../components/i18n.mjs';

const button = (attribute, label) => `<button type="button" class="copy-action" ${attribute} aria-label="${t(label)}" title="${t(label)}">${icon('copy')}</button>`;

const attempt = /^⚠\uFE0F? API error \(attempt \d+\): UNAVAILABLE \(code 503\): No capacity available for model ([\w./:-]+) on the server$/u;
const exhausted = /^⚠\uFE0F? Our servers are experiencing high traffic right now, please try again in a minute\. \(UNAVAILABLE \(code 503\): No capacity available for model ([\w./:-]+) on the server\)$/u;

/** Reduce only a complete provider diagnostic, preserving logs and any actual model answer. */
export function capacityNotice(text, live = false) {
  if (typeof text !== 'string' || !text.includes('No capacity available for model')) return '';
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const end = exhausted.exec(lines.at(-1));
  if (end) lines.pop();
  else if (!live) return '';
  const model = end?.[1] || attempt.exec(lines[0])?.[1];
  if (!model || !lines.every(line => attempt.exec(line)?.[1] === model)) return '';
  const title = t(end ? '模型服务繁忙（503），请稍后重试或更换模型。' : '模型服务繁忙（503），正在重试…');
  const count = lines.length ? ' · ' + t(lines.length + ' 次尝试') : '';
  return `<details class="capacity-notice"><summary title="${t('原始记录')}">${icon('alert')}<span>${esc(title)}
    <small data-no-i18n>${esc(model + count)}</small></span>${icon('chevron')}</summary>
    <pre data-no-i18n><code>${esc(text)}</code></pre></details>`;
}

export function duration(start,end) {
  const delta = Date.parse(end) - Date.parse(start);
  if (!Number.isFinite(delta) || delta < 0) return '';
  const seconds = Math.floor(delta / 1000), minutes = Math.floor(seconds / 60);
  return getLanguage()==='en' ? (minutes ? minutes+'m ' : '')+(seconds%60)+'s'
    : (minutes ? minutes+' 分 ' : '')+(seconds%60)+' 秒';
}

export function activitySteps(steps=[], calls=[], {deferDetails=false} = {}) {
  const byId = new Map(calls.map(call=>[call.call_id,call]));
  const rows = steps.length ? steps : calls.map(call=>({type:'tool',...call,status:call.success===false?'failed':'completed'}));
  return rows.map((step,index)=>{
    if (step.type === 'provider_error') return capacityNotice(step.text) || `<pre>${esc(step.text)}</pre>`;
    if (step.type === 'commentary') return `<div class="activity-commentary" data-no-i18n>${esc(step.text)}</div>`;
    const call = step.call_id ? byId.get(step.call_id) || step : step;
    const name = esc(t(TOOL_LABELS[step.name] || step.name || '工具'));
    const status = t(({running:'执行中',completed:'已完成',failed:'未完成',uncertain:'结果待核对'})[step.status] || '结果待核对');
    if (call.arguments===undefined && call.result===undefined) return `<div class="activity-item" data-status="${esc(step.status)}">${name}<small>${status}</small></div>`;
    const detail = deferDetails ? '' : activityDetail(steps,calls,index);
    return `<details class="activity-item"${deferDetails ? ` data-deferred-call="${index}"` : ''}><summary>${name}<small>${status}</small>${icon('chevron')}</summary>${detail}</details>`;
  }).join('');
}

export function activityDetail(steps, calls, index) {
  const step = (steps.length ? steps : calls)[index];
  if (!step) return '';
  const call = step.call_id ? calls.find(item=>item.call_id === step.call_id) || step : step;
  return `<pre>${esc(JSON.stringify({arguments:call.arguments,result:call.result},null,2))}</pre>`;
}

export function initDeferredActivities({root, resolve}) {
  root.addEventListener('toggle', event => {
    const target = event.target;
    if (!target.open || !root.contains(target)) return;
    const activity = target.closest('[data-activity]');
    if (!activity) return;
    const record = resolve(activity.dataset.activity);
    if (!record) return;
    const {steps=[], calls=[]} = record;
    if (target.hasAttribute('data-deferred-activity')) {
      target.removeAttribute('data-deferred-activity');
      const rows = activitySteps(steps,calls,{deferDetails:true});
      target.querySelector('[data-activity-steps]').innerHTML = rows;
      target.querySelector('[data-activity-placeholder]').hidden = Boolean(rows);
    } else if (target.hasAttribute('data-deferred-call')) {
      const index = Number(target.dataset.deferredCall);
      target.removeAttribute('data-deferred-call');
      target.insertAdjacentHTML('beforeend',activityDetail(steps,calls,index));
    }
  }, true);
}

export function activityOpen(running, previous) {
  return previous && previous.running === running ? previous.open : running;
}

export function activity({id,start,end,calls=[],steps=[],running=false,draftRequest=null,deferred=false}) {
  if (!start && !calls.length && !steps.length && !draftRequest) return '';
  const clock = duration(start, end || (running ? new Date().toISOString() : undefined));
  const elapsed = Date.parse(end) - Date.parse(start);
  const label = clock && (running || elapsed >= 1000) ? t(running?'已用时':'用时')+' '+clock : '';
  if (!running && !calls.length && !steps.length && !draftRequest) {
    // Keep short, direct replies together. Longer turns still expose the elapsed time.
    return elapsed >= 3000 && label ? `<div class="activity-duration">${esc(label)}</div>` : '';
  }
  const rows = deferred ? "" : activitySteps(steps,calls);
  const draft = draftRequest ? `<div class="answer-output activity-draft" hidden><div class="markdown" data-live-request="${esc(draftRequest)}"></div></div>` : '';
  return `<details class="turn-activity" data-activity="${esc(id)}" data-running="${running}"${deferred ? ' data-deferred-activity' : ''}${running?' open':''}><summary aria-label="${t('处理过程')}"><span${running && start?' data-clock="'+esc(start)+'"':''}>${esc(label || t('处理过程'))}</span>${icon('chevron')}</summary><div class="activity-log"><div data-activity-steps>${rows}</div><p data-activity-placeholder${rows?' hidden':''}>${t(running?'正在生成下一步…':'未调用工具')}</p>${draft}</div></details>`;
}

export function answerBox(html) {
  return `<div class="answer-output"><div class="markdown">${html}</div></div>`;
}
export const restoreQuestion = () => `<button type="button" class="tool-action" data-restore-question title="${t('将问题文字放回输入框')}" aria-label="${t('将问题文字放回输入框')}">${icon('reply')}</button>`;
export const capacityFooter = (index, question) => `<footer class="message-actions">${button('data-copy="'+index+'"','复制原始记录')}${question ? restoreQuestion() : ''}</footer>`;
export const answerFooter = index => `<footer class="message-actions" data-answer-index="${index}">
  ${button('data-copy="'+index+'"','复制回答')}
  <button type="button" class="tool-action" data-chat-quote="${index}" hidden title="${t('引用到草稿')}" aria-label="${t('引用到草稿')}">${icon('reply')}</button>
  <button type="button" class="tool-action" data-answer-more aria-expanded="false" aria-haspopup="menu" title="${t('更多操作')}" aria-label="${t('更多操作')}">${icon('more')}</button>
</footer>`;
export const liveAnswerFooter = request => `<footer class="message-actions" data-live-footer="${esc(request)}" hidden>${button('data-copy-live="'+esc(request)+'"','复制回答')}</footer>`;
export function progressMarkdown(markdown,source) {
  return `<div class="answer-output" data-source="${esc(source)}"><div class="markdown">${markdown.render(source)}</div>${button("data-copy-markdown","复制回答")}</div>`;
}

export function initAnswerControls({root, answer, toast}) {
  function equip(pre) {
    if (!pre.closest('.markdown,.activity-item,.calculation-preview,.model-record,.step-sections,.general-plan') || pre.parentElement?.classList.contains('copy-block')) return;
    const box=document.createElement('div');
    box.className='copy-block';
    pre.before(box);box.append(pre);box.insertAdjacentHTML('beforeend',button('data-copy-block','复制内容'));
  }
  // The page may stay open for days. Keep a clock only while a live turn
  // exists, without rescanning all historical messages every second.
  const clocks=new Set();
  let timer=0;
  function tick() {
    clearTimeout(timer);
    timer=0;
    const now=new Date().toISOString();
    for (const node of clocks) {
      if (!node.isConnected || !node.hasAttribute('data-clock')) clocks.delete(node);
      else if (!document.hidden) node.textContent=t('已用时')+' '+duration(node.dataset.clock,now);
    }
    if (clocks.size && !document.hidden) timer=setTimeout(tick,1000);
  }
  function attach(node) {
    if (node.tagName==='PRE') equip(node);
    if (node.hasAttribute('data-clock')) clocks.add(node);
  }
  function inspect(node) {
    if (node.nodeType!==1 || !node.isConnected) return;
    attach(node);
    if (node.childElementCount) node.querySelectorAll('pre,[data-clock]').forEach(attach);
  }
  const observer = new MutationObserver(records=>{
    for (const record of records) for (const node of record.addedNodes) inspect(node);
    if (!timer && clocks.size && !document.hidden) tick();
  });
  inspect(root);
  if (clocks.size) tick();
  observer.observe(root,{subtree:true,childList:true});
  document.addEventListener('visibilitychange',tick);
  root.addEventListener('click',async event=>{
    const control=event.target.closest('.copy-action');
    if (!control) return;
    const source=control.hasAttribute('data-copy-params') ? Array.from(control.parentElement.querySelectorAll('dt'),term=>term.textContent+' = '+term.nextElementSibling?.textContent).join('\n')
      : control.hasAttribute('data-copy-markdown') ? control.parentElement.dataset.source
      : control.hasAttribute('data-copy-block') ? control.parentElement.querySelector('pre').textContent
      : control.hasAttribute('data-copy-live') ? control.closest('.assistant-body')?.querySelector(`[data-live-request="${CSS.escape(control.dataset.copyLive)}"]`)?.dataset.preview : answer(Number(control.dataset.copy));
    if (source==null) return;
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(source);
      else {
        const field=document.createElement('textarea');
        field.value=source;field.className='sr-only';
        (control.closest('dialog[open]') || root).append(field);field.select();
        const ok=document.execCommand('copy');field.remove();control.focus({preventScroll:true});
        if (!ok) throw new Error();
      }
      control.innerHTML=icon('check');control.setAttribute('aria-label',t('已复制'));
      setTimeout(()=>{control.innerHTML=icon('copy');control.setAttribute('aria-label',control.title);},1400);
    } catch { toast(t('复制不可用，请选中文字后手动复制。')); }
  });
}

/** Hide only the application's own revision envelope; preserve actual references. */
export function visibleReference(context = '') {
  if (/^修改方案\/步骤：[\s\S]*；先读取 calculation_plan_get，再用 calculation_plan_save 修改 plan_id=[\w-]+，expected_revision=\d+。$/.test(context) ||
      /^修改步骤：[\s\S]*；用 calculation_prepare\.revises_preview_id 替换草案 [\w-]+$/.test(context)) return '';
  return context;
}
