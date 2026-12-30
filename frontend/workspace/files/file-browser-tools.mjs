import {escapeHtml as esc} from '../../components/core.mjs';
import {fileIcon} from './file-actions.mjs';
import {isStructureName} from '../../viewers/structure-links.mjs';
import {t} from '../../components/i18n.mjs';

const types={
  directory:['文件夹','folder'],structure:['结构与轨迹','structures'],table:['数据表','table'],
  input:['参数与脚本','file-code'],log:['日志与输出','activity'],image:['图片与媒体','image'],
  document:['文档与报告','document'],other:['其他','document'],
};
const sorts={name:'名称顺序',reverse:'名称倒序',type:'按文件类型',size:'大文件优先',mtime:'最近修改优先'};
const format=(source,...values)=>t(source).replace(/\{(\d+)\}/g,(_,index)=>values[index]);
const collator=new Intl.Collator(undefined,{numeric:true,sensitivity:'base'});
const compactDate=new Intl.DateTimeFormat(undefined,{month:'2-digit',day:'2-digit',year:'2-digit'});
const compactTime=new Intl.DateTimeFormat(undefined,{hour:'2-digit',minute:'2-digit',hour12:false});
const temporary=/(?:~|\.(?:bak|tmp|temp|swp|orig|old))$/i;
const action=(key,title,icon)=>`<button type="button" class="file-action" data-files="${key}" title="${esc(t(title))}" aria-label="${esc(t(title))}">${fileIcon(icon)}</button>`;

export function fileCategory(name,kind='file') {
  if (kind==='directory') return 'directory';
  if (isStructureName(name) || /\.(?:mol2?|sdf|cube|arc|gen)$/i.test(name)) return 'structure';
  if (/\.(?:csv|tsv|xlsx?|ods|parquet|npy|npz|h5|hdf5|dat)$/i.test(name)) return 'table';
  if (/\.(?:png|jpe?g|svg|webp|gif|tiff?|avif|bmp|mp4|webm|mov|mp3|wav)$/i.test(name)) return 'image';
  if (/\.(?:md|markdown|txt|rst|pdf|tex|docx?|rtf)$/i.test(name)) return 'document';
  if (/^(?:OUTCAR|OSZICAR|REPORT|vasprun|log\.lammps)(?:$|[._-])|\.(?:log|out|err|stdout|stderr)$/i.test(name)) return 'log';
  if (/^(?:INCAR|KPOINTS|Makefile)(?:$|[._-])|\.(?:py|m?js|ts|sh|slurm|json|ya?ml|toml|ipynb|cpp|f90|xml|inp|in|lammps|mdp)$/i.test(name)) return 'input';
  return 'other';
}

export function relativeEntry(path) {
  return typeof path==='string' && path.length>0 && path.length<=4096 &&
    path.split('/').every(part=>part && !part.startsWith('.') && !/[\u0000-\u001f\\]/.test(part) &&
      !['archive','node_modules','__pycache__'].includes(part.toLowerCase()));
}

export function sortEntries(a,b,sort) {
  if (a.kind==='directory' && b.kind!=='directory') return -1;
  if (b.kind==='directory' && a.kind!=='directory') return 1;
  if (sort==='type' && a.kind!==b.kind) return collator.compare(t(types[a.kind][0]),t(types[b.kind][0]));
  if (sort==='size' || sort==='mtime') {
    const unknown=value=>value==null || value==='' || !Number.isFinite(Number(value));
    if (unknown(a[sort])!==unknown(b[sort])) return unknown(a[sort])?1:-1;
    const delta=(Number(b[sort])||0)-(Number(a[sort])||0);
    if (delta) return delta;
  }
  return collator.compare(a.name,b.name)*(sort==='reverse'?-1:1);
}

export function sizeLabel(size) {
  if (!Number.isFinite(size) || size<0) return '';
  const power=Math.min(4,Math.max(0,Math.floor(Math.log2(size || 1)/10)));
  return Number((size/1024**power).toFixed(1))+' '+['B','KiB','MiB','GiB','TiB'][power];
}

export function fileMetadata(entry) {
  const kind=fileCategory(entry.name,entry.kind);
  const date=Number.isFinite(entry.mtime)?new Date(entry.mtime*1000):null;
  const stamp=date && Number.isFinite(+date)?date.toLocaleString():'';
  const timestamp=stamp?compactDate.format(date):'';
  const size=sizeLabel(entry.size);
  const details=esc([size,timestamp].filter(Boolean).join(' · '))+(stamp?'<span class="file-entry-time"> '+esc(compactTime.format(date))+'</span>':'');
  return {
    icon:fileIcon(types[kind][1]),
    meta:`<small class="file-entry-meta"><span>${esc(t(types[kind][0]))}</span>${details?`<span title="${esc(stamp)}" data-no-i18n>${details}</span>`:''}</small>`,
    attrs:`data-kind="${kind}" data-name="${esc(entry.name)}" data-size="${size?entry.size:''}" data-mtime="${timestamp?entry.mtime:''}"`,
    actions:action('copy',entry.kind==='directory'?'复制文件夹路径':'复制文件路径','copy')+(entry.kind==='directory'?action('enter','进入文件夹','arrow-right'):''),
  };
}

const options=labels=>Object.entries(labels).map(([value,title])=>`<option value="${value}">${esc(t(title))}</option>`).join('');
const filters={all:'全部类型',...Object.fromEntries(Object.entries(types).map(([key,[title]])=>[key,key==='directory'?'只显示文件夹':title]))};

// Bookmarks and comparisons belong to the current source/root/session only.
// Nothing about the user's directory is persisted or shared with another tab.
export function createFileTools({tree,results,rootInfo,onNavigate,onCompare,onClose}) {
  const pane=tree.parentElement;
  const search=pane.querySelector('.file-browser-filter');
  const host=document.createElement('div');
  host.className='file-tools';
  host.innerHTML=`<div class="file-trail-row">
      <nav aria-label="${esc(t('目录导航'))}" class="file-trail"></nav>
      ${action('copy-folder','复制文件夹路径','copy')}${action('recent','常用文件夹','clock')}
    </div>
    <div class="file-places" hidden></div>
    <div class="file-find-row">
      ${action('filters','文件显示和排序','filter')}${action('details','文件详情','list')}
      ${action('compare','比较文件','file-diff')}
    </div>
    <div class="file-filters" hidden>
      <label>${esc(t('筛选类型'))}<select data-type>${options(filters)}</select></label>
      <label>${esc(t('排序方式'))}<select data-sort>${options(sorts)}</select></label>
      <label><input type="checkbox" data-clean>${esc(t('隐藏临时与备份文件'))}</label>
      <div><button type="button" data-files="reset">${esc(t('清除筛选'))}</button>
      <button type="button" data-files="collapse">${esc(t('收起子文件夹'))}</button></div>
    </div>
    <div class="file-pick" hidden></div>
    <div class="file-tree-note" role="status" hidden></div>
    <div class="file-copy-feedback" role="status" hidden></div>`;
  pane.prepend(host);
  host.querySelector('.file-find-row').prepend(search);
  const find=selector=>host.querySelector(selector);
  const cmd=action=>find('[data-files="'+action+'"]');
  const folders=find('.file-places'),crumbs=find('.file-trail'),pick=find('.file-pick');
  const settings=find('.file-filters'),type=find('[data-type]'),sort=find('[data-sort]'),clean=find('[data-clean]');
  const notice=find('.file-tree-note'),feedback=find('.file-copy-feedback');
  const input=search.querySelector('input');
  input.placeholder=t('筛选文件…');
  input.title=t('在整个工作目录查找…');
  const caption=document.createElement('span');
  caption.textContent=t('比较');
  cmd('compare').append(caption);
  let path='',recent=[],pinned=[],selection=[],comparing=false,copyId=0;
  const active=()=>results.hidden?tree:results;
  const currentList=()=>active().querySelector(':scope > ul');
  const displayPath=relative=>{
    const {root}=rootInfo();
    return root ? (relative ? root.replace(/\/$/,'')+'/'+relative : root) : relative || '.';
  };
  function updateCrumbs() {
    const {root,source}=rootInfo();
    const names=[root?.split('/').filter(Boolean).at(-1) || source || t('工作区起点'),...(path?path.split('/'):[])];
    crumbs.innerHTML=names.map((name,index)=>{
      const relative=names.slice(1,index+1).join('/');
      return `${index?fileIcon('chevron'):''}<button type="button" data-open-folder="${esc(relative)}" data-no-i18n title="${esc(displayPath(relative))}" ${index===names.length-1?'aria-current="location"':''}>${esc(name)}</button>`;
    }).join('');
    requestAnimationFrame(()=>{crumbs.scrollLeft=crumbs.scrollWidth;});
  }
  function drawFolders() {
    const item=folder=>`<div><button type="button" data-open-folder="${esc(folder)}" data-no-i18n title="${esc(displayPath(folder))}">${fileIcon(pinned.includes(folder)?'pin':'folder')}<span>${esc(folder)}</span></button>
      ${pinned.includes(folder)?`<button type="button" data-unpin="${esc(folder)}" title="${esc(t('取消固定文件夹'))}" aria-label="${esc(t('取消固定文件夹'))}">${fileIcon('close')}</button>`:''}</div>`;
    const previous=recent.filter(folder=>!pinned.includes(folder) && folder!==path);
    folders.innerHTML=(path?`<button type="button" data-files="pin">${fileIcon('pin')}${esc(t(pinned.includes(path)?'取消固定文件夹':'固定当前文件夹'))}</button>`:'')+
      pinned.map(item).join('')+(previous.length?`<small>${esc(t('最近访问'))}</small>`+previous.map(item).join(''):'')+
      (!pinned.length && !previous.length && !path?`<small>${esc(t('本次浏览暂无其他文件夹。'))}</small>`:'');
  }
  function openPanel(name='') {
    folders.hidden=name!=='recent';
    settings.hidden=name!=='filters';
    cmd('recent').setAttribute('aria-expanded',String(!folders.hidden));
    cmd('filters').setAttribute('aria-expanded',String(!settings.hidden));
    if (!folders.hidden) drawFolders();
  }
  function navigate(folder) {
    if (folder && !relativeEntry(folder)) return;
    openPanel();
    path=folder;
    feedback.hidden=true;copyId++;
    if (folder) recent=[folder,...recent.filter(item=>item!==folder)].slice(0,8);
    updateCrumbs();
    onNavigate(path);
  }
  function markSelections() {
    for (const item of pane.querySelectorAll('[data-file]')) {
      const position=selection.indexOf(item.dataset.entry);
      if (comparing) item.setAttribute('aria-pressed',String(position>=0));
      else item.removeAttribute('aria-pressed');
      if (position>=0) item.dataset.side=position?'B':'A';
      else delete item.dataset.side;
    }
  }
  function drawPick() {
    cmd('compare').setAttribute('aria-pressed',String(comparing));
    pick.hidden=!comparing;
    pick.innerHTML=comparing?`<div>
      ${selection.length===2?`<button class="primary" type="button" data-files="run">${fileIcon('file-diff')}${esc(t('开始比较'))}</button>`:`<strong>${esc(t(selection.length?'选择第二个文件':'选择两个文本文件'))}</strong>`}
      ${action('cancel','取消比较','close')}</div>`+selection.map((file,i)=>
      `<div><b>${i?'B':'A'}</b><span title="${esc(file)}" data-no-i18n>${esc(file)}</span><button type="button" class="file-action" data-remove="${i}" title="${esc(t('移除所选文件'))}" aria-label="${esc(t('移除所选文件'))}">${fileIcon('minus')}</button></div>`).join(''):'';
    markSelections();
  }
  function start(files=[]) {
    comparing=true;
    selection=files.filter(relativeEntry).slice(0,2);
    openPanel();
    drawPick();
  }
  function cancel() {
    selection=[];comparing=false;
    drawPick();
    onClose();
  }
  function choose(file) {
    if (!comparing) return false;
    if (!relativeEntry(file)) return true;
    if (selection.includes(file)) selection=selection.filter(path=>path!==file);
    else if (selection.length<2) selection.push(file);
    else {showFeedback(t('请先移除已选文件。'));return true;}
    onClose();
    drawPick();
    return true;
  }
  function applyList(list) {
    const items=[...list.children];
    for (const item of items) {
      const {name,kind}=item.dataset;
      item.hidden=(kind!=='directory' && type.value!=='all' && type.value!==kind) || (clean.checked && temporary.test(name));
      if (item.hidden) item.querySelector('[data-highlighted]')?.removeAttribute('data-highlighted');
    }
    const sorted=[...items].sort((a,b)=>sortEntries(a.dataset,b.dataset,sort.value));
    if (sorted.some((item,index)=>item!==items[index])) list.append(...sorted);
  }
  function refresh(target) {
    const list=target?.querySelector(':scope > ul');
    if (list) applyList(list);
    if (!target) for (const ul of pane.querySelectorAll('.file-browser-tree ul')) applyList(ul);
    if (comparing) markSelections();
    const options=type.value!=='all'||sort.value!=='name'||clean.checked;
    cmd('filters').classList.toggle('file-filtered',options);
    const showing=currentList();
    const count=showing?.children.length || 0;
    const shown=showing?.querySelectorAll(':scope > li:not([hidden])').length || 0;
    const partial=!!active().querySelector(':scope > .file-tree-more');
    notice.hidden=!count || (!options && !partial && !pane.hasAttribute('data-details') && results.hidden);
    notice.textContent=!shown?t('没有符合筛选条件的条目'):shown<count?format('显示 {0} / {1} 项',shown,count):format('已加载 {0} 项',count);
    if (count && partial && options) notice.textContent+=' · '+t('仅筛选和排序已加载的条目。');
  }
  function showFeedback(text,copyText='') {
    const id=++copyId;
    feedback.textContent=text;
    feedback.hidden=false;
    if (copyText) {
      const field=document.createElement('input');
      field.readOnly=true;field.value=copyText;field.setAttribute('aria-label',t('复制路径'));
      feedback.append(field);field.select();
    } else setTimeout(()=>{if(copyId===id) feedback.hidden=true;},2400);
  }
  async function copy(relative) {
    const full=displayPath(relative),id=++copyId;
    try {
      await navigator.clipboard.writeText(full);
      if (id===copyId) showFeedback(t('路径已复制'));
    } catch {if (id===copyId) showFeedback(t('无法复制，请手动选择路径。'),full);}
  }
  function resetOptions() {type.value='all';sort.value='name';clean.checked=false;}
  pane.addEventListener('click',event=>{
    const button=event.target.closest('button');
    if (!button) return;
    const {files,openFolder,unpin,remove}=button.dataset;
    if (openFolder!==undefined) return navigate(openFolder);
    if (unpin!==undefined) {pinned=pinned.filter(item=>item!==unpin);drawFolders();return;}
    if (remove!==undefined) return choose(selection[Number(remove)]);
    const entry=button.closest('.file-browser-row')?.querySelector('[data-entry]');
    if (files==='enter' && entry) navigate(entry.dataset.entry);
    if (files==='copy' && entry) void copy(entry.dataset.entry);
    if (files==='copy-folder') void copy(path);
    if (files==='pin' && path) {
      pinned=pinned.includes(path)?pinned.filter(item=>item!==path):[path,...pinned];
      drawFolders();
    }
    if (files==='details') {
      const active=pane.toggleAttribute('data-details');
      button.setAttribute('aria-pressed',String(active));
      button.title=t(active?'紧凑列表':'文件详情');
      button.setAttribute('aria-label',button.title);
      button.innerHTML=fileIcon(active?'list-tree':'list');
      refresh();
    }
    if (files==='recent') openPanel(folders.hidden?'recent':'');
    if (files==='filters') openPanel(settings.hidden?'filters':'');
    if (files==='reset') {resetOptions();refresh();}
    if (files==='collapse') {
      for (const entry of tree.querySelectorAll('[data-directory][aria-expanded=true]')) {
        entry.setAttribute('aria-expanded','false');
        document.getElementById(entry.getAttribute('aria-controls')).hidden=true;
      }
      openPanel();
    }
    if (files==='compare') {if (comparing) cancel();else start();}
    if (files==='cancel') cancel();
    if (files==='run' && selection.length===2) onCompare([...selection]);
  });
  settings.onchange=()=>refresh();
  pane.addEventListener('keydown',event=>{
    if (event.key!=='Escape' || event.defaultPrevented || event.target.matches('select')) return;
    if (!folders.hidden || !settings.hidden) {
      cmd(folders.hidden?'filters':'recent').focus();
      openPanel();
    } else if (comparing) {cancel();cmd('compare').focus();}
    else return;
    event.preventDefault();event.stopPropagation();
  });
  function reset(folder='') {
    path=folder;
    recent=[];pinned=[];copyId++;
    feedback.hidden=notice.hidden=true;
    feedback.replaceChildren();folders.replaceChildren();
    resetOptions();openPanel();cancel();updateCrumbs();
  }
  cmd('details').setAttribute('aria-pressed','false');
  reset();
  return {refresh,updateCrumbs,start,choose,cancel,reset,focus:()=>cmd('compare').focus(),copy};
}
