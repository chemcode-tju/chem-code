import {escapeHtml as esc} from '../components/core.mjs';
import {fileIcon as icon} from '../workspace/files/file-actions.mjs';
import {entryLabel} from '../workspace/files/file-links.mjs';
import {t} from '../components/i18n.mjs';
import {timeLabel} from './project-view.mjs';
import {categories, categoryIcon, categoryLabel, editable, excerpt, fileSize, itemTitle, jobLabel, resource, sessionLabel, sourceLabel,
  statusLabel, thumbnail, versionKey} from './project-space-data.mjs';

const data = text => `<span data-no-i18n>${esc(text)}</span>`;
const button = (name,label,glyph,extra='')=>`<button type="button" class="file-action" data-ps-action="${name}"
  title="${esc(t(label))}" aria-label="${esc(t(label))}" ${extra}>${icon(glyph)}</button>`;
const textButton = (name,label,glyph,style='quiet-button')=>`<button type="button" class="${style}" data-ps-action="${name}"
  title="${esc(t(label))}" aria-label="${esc(t(label))}">${glyph ? icon(glyph) : ''}<span>${t(label)}</span></button>`;
const heading = (tab,count) => `<h2>${icon(categoryIcon(tab))}${categoryLabel(tab)} <span class="ps-count">${count}</span></h2>`;
const sectionLink = tab => {
  const title=esc(t('查看全部')+' · '+categoryLabel(tab));
  return `<button type="button" class="icon-button toolbar-button" data-ps-tab="${tab}"
    aria-label="${title}" title="${title}">${icon('chevron')}</button>`;
};
const emptyActions = () => `<div class="ps-tools">${textButton('write','写记录','edit','secondary')}${textButton('upload','添加文件','file-up')}</div>`;

export function spaceShell() {
  return `<div class="ps-shell">
    <header class="ps-header">
      <div class="ps-name">${icon('folder-open')}<strong id="ps-name" data-no-i18n></strong>${icon('chevron')}<h1 id="ps-title" tabindex="-1" autofocus>资料空间</h1></div>
      <div class="ps-tools">
        ${textButton('refresh','刷新资料','refresh','icon-button toolbar-button')}
        ${textButton('upload','添加文件','file-up','icon-button toolbar-button')}
        ${textButton('write','写记录','edit','icon-button toolbar-button')}
        ${textButton('close','关闭资料空间','close','icon-button toolbar-button')}
      </div>
    </header>
    <div class="ps-layout">
      <div class="ps-side">
        <nav aria-label="项目资料分类" id="ps-nav">${categories.map(([id,label,glyph])=>`<button type="button" data-ps-tab="${id}">
          ${icon(glyph)}<span>${t(label)}</span><span class="ps-count"></span></button>`).join('')}</nav>
        <div class="ps-location" id="ps-location"></div>
      </div>
      <div class="ps-main">
        <div id="ps-toolbar">
          <div class="ps-find">
            <div class="ps-query">${icon('find')}<input id="ps-search" type="search" aria-label="搜索项目资料" placeholder="搜索项目资料" autocomplete="off"></div>
            <button type="button" id="ps-filters-toggle" class="icon-button toolbar-button" aria-controls="ps-filters" aria-expanded="false" title="筛选" aria-label="筛选">${icon('filter')}<span hidden></span></button>
          </div>
          <div id="ps-filters">
            <select id="ps-source" aria-label="资料来源"></select>
            <select id="ps-session" aria-label="来源对话"></select>
            <select id="ps-order" aria-label="时间排序">
              <option value="newest">最新在前</option><option value="oldest">最早在前</option>
            </select>
          </div>
        </div>
        <div id="ps-job" hidden>
          ${textButton('clear-job','全部作业成果','chevron-left')}
          <strong id="ps-job-title" data-no-i18n></strong>
        </div>
        <div id="ps-status" role="status"></div>
        <div id="ps-notice" role="alert" hidden></div>
        <div id="ps-content" tabindex="-1"></div>
        <form id="ps-editor" novalidate hidden>
          <div class="ps-form-fields">
            <h2 id="ps-editor-title"></h2>
            <label><span>记录类型</span><select id="ps-type"><option value="progress">进展记录</option><option value="report">报告</option></select></label>
            <label><span>标题</span><input id="ps-note-title" maxlength="160" required autocomplete="off"></label>
            <div class="ps-body-label">
              <label for="ps-body">正文</label>
              <div class="ps-tools"><small id="ps-length"></small><button type="button" class="quiet-button" data-ps-action="render" aria-pressed="false">预览 Markdown</button></div>
            </div>
            <textarea id="ps-body" required maxlength="60000" rows="12" placeholder="记录进展、观察或结论，可用 Markdown 排版。"></textarea>
            <div class="markdown" id="ps-rendered" data-no-i18n hidden tabindex="0"></div>
            <p id="ps-origin" class="ps-secondary" hidden></p>
            <div id="ps-save-error" role="alert" hidden></div>
          </div>
          <div class="ps-form-actions">
            <button type="button" data-ps-action="discard" class="quiet-button">取消</button>
            <button type="button" data-ps-action="save-copy" class="secondary" hidden>另存为新记录</button>
            <button type="submit" class="primary" id="ps-save">保存记录</button>
          </div>
        </form>
      </div>
    </div>
  </div>`;
}

export function unboundFolder(project,directory) {
  return directory?.available===false && !directory.access && project && !project.directory &&
    (!project.host_id || project.host_id==='local');
}

export function folderLocation(project, directory, issue, pending) {
  if (!issue && !pending && unboundFolder(project,directory)) return '';
  const host=project.host_id==='local' ? t('本机') : project.host_id;
  const location = [host,project.directory].filter(Boolean).join(' · ');
  const message = issue || (pending ? '正在读取项目目录…' : directory?.reason ||
    (directory?.truncated ? '仅显示部分目录文件。' : directory?.available===false ? '项目目录不可用' : ''));
  return `<div class="ps-location-heading">${icon('folder')}${t('项目目录')}
    ${issue || directory?.access ? textButton('retry-directory','刷新资料','refresh','icon-button toolbar-button') : ''}</div>
    ${location ? `<span class="ps-path" data-no-i18n title="${esc(location)}">${esc(location)}</span>` : ''}
    ${message ? `<span>${esc(t(message))}</span>` : ''}`;
}

function versionLabel(item) {
  return Number.isInteger(item.version) && item.versions>1 ? 'v'+item.version : '';
}

function versionMenu(index,item,exact,detail) {
  const group = (detail ? index.groups : index.versions).get(versionKey(item));
  if (exact || !group || group.length<=1) return data(versionLabel(item));
  return `<select data-ps-version aria-label="${t('资料版本')}">
    ${group.map(row=>`<option data-no-i18n value="${esc(row.id)}" ${row.id===item.id?'selected':''}>${esc('v'+row.version)}</option>`).join('')}
  </select>`;
}

function pin(index,item) {
  const pinned = index.pins.has(item.id);
  return button('pin',pinned?'取消置顶':'置顶到收藏','pin',`aria-pressed="${pinned}"`);
}

function sourceInfo(index,item,compact) {
  const label = sourceLabel(item);
  const name = sessionLabel(index.sessions.get(item.session_id));
  if (!item.session_id) return esc(label);
  const action = item.plan_id && item.node_id ? '查看原步骤' : item.run_id ? '查看原回复' : '打开来源对话';
  if (compact) {
    const hint=esc([t(action),name || label].join(' · '));
    return `<button type="button" class="ps-link ps-origin" data-ps-action="source" title="${hint}"
        aria-label="${hint}">${icon('chat')}</button>`;
  }
  return `<button type="button" class="ps-link" data-ps-action="source" title="${esc(t(action))}">
    ${esc(label)}${name ? ' · '+data(name) : ''}${icon('arrow-right')}</button>`;
}

function attribution(index,item,compact) {
  const job=item.collection_key ? `<button type="button" class="ps-link" data-ps-action="open-job" title="${esc(t('查看此作业全部成果')+' · '+jobLabel(item))}">
    ${data(jobLabel(item))}${icon('chevron')}</button>` : '';
  return sourceInfo(index,item,compact)+job;
}

function metadata(index,item,short=false,grouped=false) {
  const status=statusLabel(item);
  const concise=short && item.source==='collection' && item.collection_key && !grouped;
  const origin=item.collection_key && item.url ? data(item.truncated ? t('仅日志尾段') :
    item.derived ? t('自动生成') : t('原始文件')) : '';
  return `<div class="ps-meta${concise?' ps-meta-brief':''}">${grouped?'':attribution(index,item,concise)}${origin}${status ? data(status) : ''}
    ${!short && Number.isFinite(item.size) ? data(fileSize(item.size)) : ''}${timeLabel(item.at)}</div>`;
}

function actions(index,item,{exact=false,detail=false,compact=false}={}) {
  const file=resource(item.url), download=resource(item.download_url);
  const version=!compact && item.versions>1 ? versionMenu(index,item,exact,detail) : '';
  const options=[];
  if (!file || item.summary) options.push(['copy','复制摘要','copy']);
  if (item.session_id || index.project.lead_id) options.push(['quote','用于对话','cite']);
  if (editable(item)) options.push(['edit','编辑记录','pencil']);
  const downloadLink=download ? `<a class="${detail?'file-action':'item-action'}" href="${esc(download)}"
      download="${esc(item.name || '')}" aria-label="${t('下载')}" title="${t('下载')}"
      ${detail?'':'role="menuitem" tabindex="-1"'}>${icon('download')}${detail?'':t('下载')}</a>` : '';
  if (detail) return `<div class="workspace-file-actions ps-item-actions">${version}
    ${file ? button('read','查看文件','eye') : ''}${downloadLink}
    ${options.map(args=>button(...args)).join('')}${pin(index,item)}</div>`;

  const picture=item.kind==='image';
  if (picture) options.push(['pin',index.pins.has(item.id)?'取消置顶':'置顶到收藏','pin']);
  const commands=options.map(([action,label,glyph])=>
    `<button type="button" class="item-action" role="menuitem" tabindex="-1" data-ps-action="${action}">${icon(glyph)}${t(label)}</button>`).join('');
  const title=esc(t('更多操作')+' · '+itemTitle(item));
  const more=commands || downloadLink ? `<button type="button" class="file-action" data-item-actions
      aria-label="${title}" title="${t('更多操作')}" aria-expanded="false" aria-haspopup="menu">${icon('more')}</button>
    <div class="agent-menu item-actions" role="menu" aria-label="${title}" hidden>${downloadLink}${commands}</div>` : '';
  return `<div class="workspace-file-actions ps-item-actions">${version}${picture?'':pin(index,item)}${more}</div>`;
}

function fileCaption(folder,title) {
  const prefix=folder ? `<span class="ps-folder">${esc(folder)}</span>` : '';
  return prefix+entryLabel(title);
}

function textEntry(index,item,tab,compact=false,grouped=false) {
  const title = itemTitle(item), path = item.path && item.path!==title ? item.path : '';
  const sample = excerpt(item);
  const filename = item.url && ['data','structure','document','image'].includes(item.kind);
  const folder = filename && index.folders.get(item.id);
  const label = filename ? fileCaption(folder,title) : esc(title);
  const body = `<button type="button" class="ps-open" data-ps-action="read" data-no-i18n title="${esc(folder ? path : title)}">
        <strong>${label}</strong>${sample ? `<span class="ps-sample">${esc(sample)}</span>` : ''}
      </button>`;
  const symbol = tab==='progress' ? null : categoryIcon(item.kind);
  return `<article class="ps-entry${compact?' ps-compact':''}" data-item-row data-ps-item="${esc(item.id)}" data-entry-kind="${esc(item.kind)}">
    ${symbol ? `<span class="ps-entry-icon">${icon(symbol)}</span>` : ''}
    <div class="ps-entry-body">${body}
      ${path && !compact && (!folder || folder+title!==path) ? `<span data-no-i18n class="ps-path" title="${esc(path)}">${esc(path)}</span>` : ''}
      ${metadata(index,item,compact,grouped)}
    </div>
    ${actions(index,item,{exact:tab==='pins',compact})}
  </article>`;
}

function imageEntry(index,item,compact=false) {
  const title = itemTitle(item), url = thumbnail(item), folder = index.folders.get(item.id);
  return `<article class="ps-picture" data-item-row data-ps-item="${esc(item.id)}">
    <button type="button" class="ps-open" data-ps-action="read" title="${esc(folder ? item.path : title)}" data-no-i18n>
      <span class="ps-media">
        ${icon('image')}${url ? `<img loading="lazy" decoding="async" referrerpolicy="no-referrer" src="${esc(url)}" alt="">` : ''}
      </span>
      <strong>${fileCaption(folder,title)}</strong>
    </button>
    ${actions(index,item,{compact})}
    ${compact ? '' : metadata(index,item,true)}
  </article>`;
}

function commonFileSource(items) {
  const [first]=items;
  if (items.length<2 || !first.collection_key) return false;
  // A single chat link is only accurate when every result points to the same turn or step.
  const fields=['collection_key','session_id','run_id','plan_id','node_id','host','job_id'];
  return items.every(item=>item.source==='collection' && item.url &&
    fields.every(key=>item[key]===first[key]));
}

function entries(index,tab,items,compact=false) {
  const gallery = tab==='image', timeline=tab==='progress';
  const grouped=['data','document','structure'].includes(tab) && commonFileSource(items);
  const context=grouped ? `<div class="ps-meta ps-file-source" data-ps-context="${esc(items[0].id)}">
    ${attribution(index,items[0],false)}</div>` : '';
  return `<div class="${gallery?'ps-gallery':timeline?'ps-timeline':'ps-list'}">${context}
    ${items.map(item=>gallery?imageEntry(index,item,compact):textEntry(index,item,tab,compact,grouped)).join('')}
  </div>`;
}

function section(index,tab,limit,displayed) {
  const all=index.kinds.get(tab) || [];
  const rows=all.filter(item=>!displayed.has(item.id)).slice(0,limit);
  if (!rows.length) return '';
  for (const item of rows) displayed.add(item.id);
  return `<section class="ps-section" data-ps-kind="${tab}"><div class="ps-section-heading">${heading(tab,all.length)}
    ${sectionLink(tab)}</div>
    ${entries(index,tab,rows,true)}
  </section>`;
}

function brief(project,expanded) {
  if (!project.goal && !project.memory) return '';
  return `<details class="ps-brief" ${expanded?'open':''}><summary>${icon('memory')}<span>${t('项目记忆')}</span>
    ${data(project.goal || project.memory)}${icon('chevron')}</summary>
    <div>${project.goal ? `<p>${data(project.goal)}</p>` : ''}${project.memory ? `<p>${data(project.memory)}</p>` : ''}</div>
  </details>`;
}

function overview(index,expanded) {
  const shown = new Set(['progress','report','image','data']);
  const recent = index.rows.filter(item=>!shown.has(item.kind) && !index.pins.has(item.id)).slice(0,4);
  const displayed = new Set();
  const sections = [['progress',3],['report',3],['image',4],['data',4],['pins',2]]
    .map(([tab,limit])=>section(index,tab,limit,displayed)).join('');
  const recentList = recent.length ? `<section class="ps-section">
    <div class="ps-section-heading"><h2>${icon('files')}${t('其他资料')}</h2>
      ${sectionLink('all')}
    </div>${entries(index,'all',recent,true)}</section>` : '';
  return `<div class="ps-overview">
    ${brief(index.project,expanded)}
    <div class="ps-columns">${sections}${recentList}</div>
  </div>`;
}

function empty(tab,filtered) {
  const symbols=categories.find(([id])=>id===tab);
  const message = filtered ? '没有匹配的资料' : tab==='pins' ? '还没有收藏' :
    tab==='overview' || tab==='all' ? '这个项目还没有资料' : '此分类暂无资料';
  const actions = filtered ? textButton('clear','清除筛选',null,'secondary') :
    tab==='pins' ? `<button type="button" class="secondary" data-ps-tab="all">${t('浏览全部资料')}</button>` : emptyActions();
  const help=!filtered && tab==='overview' ? `<span class="ps-secondary">${t('将文件拖到这里，或将对话回复存为项目报告。')}</span>` : '';
  return `<div class="ps-empty">${icon(symbols?.[2] || 'folder')}<h2>${t(message)}</h2>${help}${actions}</div>`;
}

function jobRow(job) {
  const report=job.items.find(row=>row.kind==='report');
  const counts=new Map();
  for (const row of job.items) counts.set(row.kind,(counts.get(row.kind) || 0)+1);
  const labels=[...counts].map(([kind,count])=>categoryLabel(kind)+' '+count);
  return `<button type="button" class="ps-job-row" data-ps-item="${esc(job.items[0].id)}" data-ps-action="open-job">
    ${icon('files')}
    <span>
      <span class="ps-meta"><strong>${data(jobLabel(job))}</strong>${job.state?data('Slurm '+job.state):''}${timeLabel(job.at)}</span>
      ${report ? `<span class="ps-path" data-no-i18n>${esc(itemTitle(report))}</span>` : ''}
      <span class="ps-secondary">${esc(labels.join(' · '))}</span>
    </span>${icon('chevron')}</button>`;
}

function jobResults(index,limit) {
  const block=kind=>{
    const items=index.kinds.get(kind);
    if (!items?.length) return '';
    return `<section class="ps-section" data-ps-kind="${kind}">
      <div class="ps-section-heading">${heading(kind,items.length)}</div>
      ${entries(index,kind,items.slice(0,limit))}
    </section>`;
  };
  const summary=['progress','report'].map(block).join('');
  const kinds=['data','structure','document','other'];
  const count=kinds.reduce((sum,kind)=>sum+(index.kinds.get(kind)?.length||0),0);
  const gallery=block('image'), other=kinds.map(block).join('');
  // Pair a single plot with a short file list. Large batches keep their whole table width.
  const files=index.kinds.get('image')?.length===1 && count>0 && count<=3
    ? `<div class="ps-columns">${gallery}<div class="ps-file-groups">${other}</div></div>`
    : gallery+other;
  const more=[...index.kinds].some(([kind,rows])=>!['all','pins'].includes(kind) && rows.length>limit);
  return `<div class="ps-overview ps-job-results">
    ${summary ? `<div class="ps-columns">${summary}</div>` : ''}
    ${files}
    ${more ? textButton('more','显示更多','chevron-down') : ''}
  </div>`;
}

export function spaceContent(index,{tab,limit,filtered,expanded,job,canConfigure,guide}) {
  const rows=tab==='overview' ? index.rows : index.kinds.get(tab) || [];
  if (tab==='overview' && rows.length) return overview(index,expanded);
  const settings=tab==='collections' && canConfigure ? textButton('configure','整理设置','settings') : '';
  const header=`<div class="ps-section-heading">${heading(tab,rows.length)}
    ${filtered ? textButton('clear','清除筛选','close') : settings}</div>`;
  if (tab==='collections') {
    if (!rows.length && !filtered) return `<div class="ps-empty">${icon('compute')}
      <h2>${t(job?.key?'此作业暂未生成资料。':'还没有作业成果')}</h2>
      <span class="ps-secondary">${t(guide?.hint || (job?.key?'请稍后刷新，或查看监控任务中的整理状态。':'已登记作业的成果会显示在这里。'))}</span>
      <div class="ps-tools">${settings}${guide?.view ? textButton('monitor',guide.label,'compute','secondary') :
        textButton('refresh','刷新资料','refresh','secondary')}</div></div>`;
    if (rows.length && job?.key) return (filtered ? header : '') + jobResults(index,limit);
    if (rows.length) return `<section class="ps-section">${header}${rows.slice(0,limit).map(jobRow).join('')}
      ${rows.length>limit ? textButton('more','显示更多','chevron-down') : ''}</section>`;
  }
  if (!rows.length) return (tab==='overview' ? brief(index.project,expanded) : header) + empty(tab,filtered);
  return `<section class="ps-section">${header}${entries(index,tab,rows.slice(0,limit))}
    ${rows.length>limit ? textButton('more','显示更多','chevron-down') : ''}</section>`;
}

export function noteView(index,item,markdown) {
  const title = itemTitle(item);
  return `<article class="ps-reading" data-ps-item="${esc(item.id)}">
    <div class="ps-section-heading">
      ${textButton('back','返回资料','chevron-left')}
      ${actions(index,item,{detail:true})}
    </div>
    <div class="ps-reading-layout">
      <div class="ps-paper">
        ${item.source==='message' && item.body ? '' : `<h2 data-no-i18n>${esc(title)}</h2>`}
        ${metadata(index,item)}
        ${item.body ? `<div class="markdown" data-no-i18n>${markdown(item.body)}</div>` :
          `<p class="ps-text" data-no-i18n>${esc(item.summary || item.path || '')}</p>`}
      </div>
    </div>
  </article>`;
}
