import {escapeHtml as esc} from '../components/core.mjs';
import {fileIcon as icon} from '../workspace/files/file-actions.mjs';
import {t} from '../components/i18n.mjs';
import {batchLabel,timeText} from './continuation-view.mjs';

const invalid = '请检查作业号。区间必须属于同一数组，例如 32001_1 至 32001_5。';
const countIssue = '每批需包含 2 至 50 个不同的作业号。';
const failure = issue=>({ids:[],issue});

/** Only expand unambiguous Slurm array tasks. Never infer a run of unrelated job numbers. */
export function parseBatchIds(raw) {
  const ids = new Set();
  const input = raw.trim().replace(/\s*(?:至|到|[-~～–—])\s*/g,'-');
  for (const part of input.split(/[\s,，、;；]+/).filter(Boolean)) {
    const token = part.replace(/^#/,'').replace(/^(\d+)_\[(\d+)-(\d+)\]$/,'$1_$2-$3');
    const range = /^(\d{1,32})_(\d{1,32})-(?:#?(\d{1,32})_)?(\d{1,32})$/.exec(token);
    if (range) {
      const [,parent,start,other,end] = range;
      const low = Number(start), high = Number(end);
      if ((other && other!==parent) || !Number.isSafeInteger(high) || low>high) return failure(invalid);
      if (high-low>=50) return failure(countIssue);
      for (let i=low;i<=high;i++) ids.add(parent+'_'+i);
    } else if (/^\d{1,32}(?:_\d{1,32})?$/.test(token)) ids.add(token);
    else return failure(invalid);
    if (ids.size>50) return failure(countIssue);
  }
  for (const id of ids) {
    if (id.includes('_') && ids.has(id.split('_')[0])) return failure('请勿混选数组的主编号和子作业号。');
  }
  return {ids:[...ids],issue:ids.size<2 ? countIssue : ''};
}

export function reportIssue(project,assistant,host) {
  if (!project?.enabled || project.status==='paused') return '请先开启本项目的自动接续。';
  const server = assistant?.hosts.find(row=>row.id===host);
  if (!assistant?.running || assistant.paused || !server?.checked || server.stale || server.error)
    return '请等待监控助手取得该服务器的最新队列，再创建批次。';
  return '';
}

/** Preserve the exact submission identities users checked, even while the live queue refreshes. */
export function reportRequest(project,host,ids,selection,{title,instruction,after}) {
  const body = {project_id:project.id,host,job_ids:ids};
  if (title.trim()) body.title=title.trim();
  if (instruction.trim()) body.instruction=instruction.trim();
  if (after) body.report_after=Math.floor(new Date(after).getTime()/1000);
  const submitted = selection.filter(row=>row.host===host && ids.includes(row.job_id) && row.submitted);
  if (submitted.length) body.submitted=Object.fromEntries(submitted.map(row=>[row.job_id,row.submitted]));
  return body;
}

export function createReportDialog(save) {
  const dialog = document.getElementById('continuation-report');
  const el = name=>document.getElementById('report-'+name);
  const form=el('form'), host=el('host'), input=el('ids'), after=el('after'), error=el('error');
  let selected='', picks=[], busy=false, version=0;

  function warn(issue) {
    error.hidden=!issue;
    error.textContent=t(issue || '');
  }

  function validate(show=false) {
    const {ids,issue}=parseBatchIds(input.value);
    el('count').textContent=ids.length ? t(`已选 ${ids.length} 项`) : t('2 至 50 项');
    el('when').textContent=after.value ? after.value.replace('T',' ') : t('整批结束后立即汇报');
    const date=after.value && new Date(after.value);
    const invalidDate=date && (!(+date>Date.now()) || date.getFullYear()>9999 ||
      new Date(+date-date.getTimezoneOffset()*60000).toISOString().slice(0,16)!==after.value.slice(0,16));
    const problem=issue || (invalidDate && '请选择未来的本地时间，或清空时间。');
    warn(show || input.value.trim() && issue!==countIssue || invalidDate ? problem : '');
    input.setAttribute('aria-invalid',String(Boolean(issue && !error.hidden)));
    return problem ? null : ids;
  }

  function open(project,assistant,currentHost,selection) {
    if (!project || dialog.open) return;
    version++;
    selected=project.id;
    picks=selection;
    busy=form.inert=false;
    form.reset();
    el('timing').open=false;
    el('project').textContent=project.name;
    const policy=t(project.collection?.enabled ? '按项目设置取回文件，由主对话模型汇总。' :
      '自动整理已关闭，本批次只汇报作业状态。');
    el('policy').textContent=policy+(project.on_failure===false ? ' '+t('全部作业失败时仅保存本地报告。') : '');
    const preferred=picks[0]?.host || currentHost;
    const servers=[...new Set([preferred,...assistant.hosts.map(row=>row.id)].filter(Boolean))];
    host.replaceChildren(...servers.map(id=>new Option(id,id)));
    host.disabled=Boolean(picks.length);
    host.value=preferred || servers.find(id=>!reportIssue(project,assistant,id)) || servers[0] || '';
    input.value=picks.map(row=>row.job_id).join(', ');
    validate();
    const problem=reportIssue(project,assistant,host.value);
    if (problem) warn(problem);
    dialog.showModal();
    (picks.length>1 ? el('title') : input).focus({preventScroll:true});
  }

  function close() {
    version++;
    busy=form.inert=false;
    dialog.close();
    form.reset();
    el('project').textContent='';
    selected='';
    picks=[];
  }

  el('close').onclick=el('cancel').onclick=close;
  dialog.oncancel=event=>{
    event.preventDefault();
    if (!busy) close();
  };
  form.oninput=()=>validate();
  form.onsubmit=async event=>{
    event.preventDefault();
    if (busy || !selected) return;
    const ids=validate(true);
    if (!ids) return;
    const body=reportRequest({id:selected},host.value,ids,picks,{
      title:el('title').value, instruction:el('instruction').value, after:after.value,
    });
    const token=version;
    busy=form.inert=true;
    el('create').textContent=t(`正在核对 ${ids.length} 项…`);
    try {
      await save(body);
      if (version===token) close();
    } catch (error) {
      if (version===token) warn(error.message);
    } finally {
      if (version===token) busy=form.inert=false;
      if (!busy) el('create').textContent=t('创建批次');
    }
  };
  return {open,close};
}

const toolIcons={report:'book-open',progress:'timeline',cancel:'stop',retry:'refresh',chat:'chat'};
const action=(name,label,disabled=false,hint=label)=>`<button type="button" class="quiet-button"
    title="${esc(t(hint))}" aria-label="${esc(t(hint))}" data-cont-action="batch-${name}"${disabled?' disabled':''}>${icon(toolIcons[name])}${t(label)}</button>`;

export function batchStatus(batch, now=Date.now()/1000) {
  const {status,done,total,report_after:after}=batch;
  const timed=after && after>now && !['failed','delivered','cancelled'].includes(status);
  const label=timed && done===total && status==='watching' ? t('等待汇报时间') : batchLabel(status);
  return {timed,label};
}

export function reportRow(batch,stale=false) {
  const {id,title,status,host,job_ids:ids,done,total,report_after:after}=batch;
  const failed=status==='failed', delivered=status==='delivered', stopped=status==='cancelled';
  const state=failed?'blocked':delivered?'completed':stopped?'':'running';
  const {timed,label}=batchStatus(batch);
  const detail=batch.detail!==`已结束 ${done}/${total} 个作业` ? batch.detail : '';
  const actions=[];
  if (batch.report_id) actions.push(action('report','批次报告',false,'查看批次报告'));
  else if (batch.progress_id) actions.push(action('progress','最新进展',false,'查看进展'));
  if (['watching','collecting'].includes(status)) actions.push(action('cancel','停止等候',stale));
  if (failed) actions.push(action('retry','重试汇报',stale));
  if (delivered || status==='running') actions.push(action('chat','主对话',false,'打开主对话'));
  const members=new Map((batch.members || []).map(row=>[row.job_id,row]));
  const submitted=batch.members?.some(member=>member.submitted);
  const details=ids.map(job=>{
    const row=members.get(job);
    const time=submitted ? `<td class="report-submitted">${esc(row?.submitted?.replace('T',' ') || '—')}</td>` : '';
    const issue=['FAILED','TIMEOUT','NODE_FAIL','OUT_OF_MEMORY','BOOT_FAIL','DEADLINE'].includes(row?.state);
    return `<tr data-no-i18n${issue?' data-issue':''}><td>${esc(job)}</td><td>${esc(row?.state || '—')}</td>${time}<td>${esc(row?.exit_code || '—')}</td></tr>`;
  }).join('');
  return `<article class="continuation-row report-row" data-cont-key="${esc(id)}">
    <div class="continuation-facts">
      <div class="continuation-title"><strong data-no-i18n>${esc(title || t('整批汇报'))}</strong>
        <span class="workflow-state" data-state="${state}">${esc(label)}</span></div>
      <div class="report-count continuation-note"><span class="continuation-id" data-no-i18n>${esc(host)}</span>
        <progress value="${esc(done)}" max="${esc(total)}" aria-label="${t('已结束作业')}"></progress>
        <span>${t('已结束')} ${esc(done)} / ${esc(total)}</span>${timeText(batch.updated_at || batch.created_at)}</div>
      ${timed?`<p class="continuation-note">${t('最早汇报时间')} ${timeText(after)}</p>`:''}
      ${detail?`<p class="${failed?'continuation-warning':'continuation-note'}">${esc(t(detail))}</p>`:''}
    </div>
    <div class="continuation-tools">${actions.join('')}</div>
    <details class="report-members">
      <summary>${t('批次详情')}<svg class="icon disclosure" aria-hidden="true"><use href="/assets/design/ui-icons.svg#i-chevron"/></svg></summary>
      ${batch.origin?`<p class="continuation-note">${t(batch.origin==='lead'?'主对话创建':'手动创建')} · ${timeText(batch.created_at)}</p>`:''}
      ${batch.instruction?`<p class="continuation-note">${t('汇报重点')} · <span data-no-i18n>${esc(batch.instruction)}</span></p>`:''}
      <table><thead><tr><th>${t('作业号')}</th><th>${t('Slurm 状态')}</th>${submitted?`<th class="report-submitted">${t('提交时间')}</th>`:''}<th>${t('退出码')}</th></tr></thead>
        <tbody>${details}</tbody></table>
    </details>
  </article>`;
}
