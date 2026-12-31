import {getLanguage, t} from '../components/i18n.mjs';

export const categories = [
  ['overview','概览','panel'], ['report','报告','book-open'], ['progress','最新进展','clock'],
  ['collections','作业成果','compute'],
  ['data','数据','table'], ['image','图片画廊','image'], ['structure','结构与轨迹','structures'],
  ['document','文档','document'], ['pins','收藏','pin'], ['all','全部资料','folder-open'],
];
const sources = new Map(Object.entries({
  output:'生成文件', input:'对话附件', report:'任务回报', message:'对话回复', plan:'方案步骤',
  continuation:'监控接续', collection:'自动整理', note:'项目记录', directory:'项目目录', upload:'上传文件',
}));
const states = new Map(Object.entries({
  queued:'已排队', running:'进行中', waiting:'等待中', pending:'等待中', approval:'待审批',
  failed:'失败', blocked:'受阻', paused:'已暂停', idle:'空闲', uncertain:'待核对',
  skipped:'已跳过', cancelled:'已取消', stopped:'已停止', delivered:'接续完成', observed:'收到终态',
  completed:'已完成', draft:'草稿', stopping:'正在停止', accepted:'已采用',
  watching:'监控中', checking:'核对中', paused_until:'已暂停', submitted:'已提交', ready:'已就绪',
}));
// The project inspector and the full library share labels and file symbols.
const categoryById = new Map(categories.map(([id,label,glyph])=>[id,{label,glyph}]));
export const categoryLabel = tab => t(categoryById.get(tab)?.label || '其他');
export const categoryIcon = tab => categoryById.get(tab)?.glyph || 'document';
export const sourceLabel = item => t(sources.get(item.source) || '其他来源');
// The stored first line of a chat reply can still contain Markdown, or lose the
// initial '#' of a job ID. Derive display text only, keeping quotes and files intact.
function previewLine(line) {
  return line.trim().replace(/^(?:#{1,6}|[-+*>])\s+/,'')
    .replace(/!?\[([^\]\n]+)\]\((?:[^()\n]|\([^()\n]*\))+\)/g,'$1')
    .replace(/\*\*([^*\n]+)\*\*/g,'$1')
    .replace(/`([^`\n]+)`/g,'$1');
}

export function itemTitle(item) {
  const title = item.title || item.name || item.path || categoryLabel(item.kind);
  if (item.source!=='message' || !item.body) return title;
  const [first,second] = item.body.slice(0,620).split(/\r?\n/,2);
  const generated = [...first.replace(/^[#* ]+/,'')].slice(0,72).join('');
  if (item.title && first!==title && generated!==title) return title;
  if (tableHeader(first,second)) return first.split('|').map(previewLine).filter(Boolean).join(' · ') || title;
  const clean = previewLine(first);
  if (/^(`{3,}|~{3,})/.test(clean)) return sourceLabel(item);
  return clean || title;
}

const tableHeader = (line,next) => line.includes('|') && /^\s*\|?\s*:?-+:?\s*\|[\s|:-]+$/.test(next || '');
export const sessionLabel = item => item?.role==='lead' ? t('主对话') : item?.title || '';
export const editable = item => (item.source==='note' || item.source==='collection' && ['report','progress'].includes(item.kind)) &&
  Number.isInteger(item.revision) &&
  item.version===item.versions;
// Identically named output paths from different jobs are not versions of one file.
export const versionKey = item => item.group && item.collection_key ?
  'collection:'+JSON.stringify([item.collection_key,item.group]) : item.group ? 'group:'+item.group : 'item:'+item.id;
export function jobLabel(item) {
  // Batch material uses a short title where individual jobs have a Slurm number.
  const id=String(item.job_id || '');
  const label=/^\d+(?:_\d+)?$/.test(id) ? '#'+id : id;
  if (item.host && label.startsWith(item.host+' · ')) return label;
  return [item.host,label].filter(Boolean).join(' · ') || t('作业成果');
}
export function statusLabel(item) {
  if (!item.status) return '';
  if (item.status==='completed') {
    if (item.source==='plan') return t('步骤完成');
    if (['message','report'].includes(item.source)) return t('本轮已完成');
  }
  return states.has(item.status) ? t(states.get(item.status)) : item.status;
}

/** Only same-origin HTTP(S) resources from project metadata can be embedded or downloaded. */
export function resource(value, origin = globalThis.location?.origin) {
  if (typeof value!=='string' || !origin || !/^(?:\/(?!\/)|https?:\/\/)/i.test(value)) return '';
  try {
    const url = new URL(value,origin);
    if (url.origin!==origin || !['http:','https:'].includes(url.protocol) || url.username || url.password) return '';
    return url.href;
  } catch { return ''; }
}

export function thumbnail(item, origin) {
  if (item.kind!=='image') return '';
  const url = resource(item.url,origin);
  if (!url) return '';
  const mime = String(item.mime || '').split(';')[0].trim();
  const names = [item.name,item.path,item.title,url];
  try { names.push(decodeURIComponent(url)); } catch { return ''; }
  if (/svg|xml|html/i.test(mime) || names.some(name=>/\.svgz?(?:$|[?#&\s])/i.test(name))) return '';
  return /^image\/(?:png|apng|jpe?g|gif|webp|avif|bmp|tiff?)$/i.test(mime) ||
    names.some(name=>/\.(?:png|apng|jpe?g|gif|webp|avif|bmp|tiff?)(?:$|[?#&])/i.test(name)) ? url : '';
}

export function fileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes<0) return '';
  const units = ['B','KiB','MiB','GiB','TiB'];
  let amount = bytes, index = 0;
  while (amount>=1024 && index<units.length-1) { index++; amount/=1024; }
  return amount.toLocaleString(getLanguage(),{maximumFractionDigits:1}) + ' ' + units[index];
}

export function itemSummary(item) {
  return item.summary || item.body || [itemTitle(item),item.path!==itemTitle(item) && item.path,
    item.version && 'v'+item.version,fileSize(item.size)].filter(Boolean).join(' · ');
}

/** Compact snippets only. Full Markdown and every numeric value stay untouched in the reader. */
export function excerpt(item) {
  const title = itemTitle(item);
  const raw = item.body?.slice(0,620) || item.summary || '';
  if (!raw || raw===item.path || (item.source==='input' && raw==='会话附件')) return '';
  const lines = [];
  const rows = raw.split(/\r?\n/);
  // A table flattened into prose can detach values from their headings and units.
  // Prefer the accompanying remarks. The reader still shows the complete table.
  for (let i=0;i<rows.length;i++) {
    if (tableHeader(rows[i],rows[i+1])) {
      i++;
      while (rows[i+1]?.includes('|')) i++;
      continue;
    }
    if (/^\s*(?:`{3,}|~{3,})/.test(rows[i])) break;
    if (/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(rows[i])) {
      // An automatic batch report appends the full audit after the lead's answer.
      if (item.source==='collection' && item.kind==='report' && lines.length) break;
      continue;
    }
    if (item.source==='collection' && item.kind==='progress' && lines.length &&
        rows[i].trim()==='主对话已汇报，报告已存入资料空间') continue;
    const line = previewLine(rows[i]);
    if (line && (lines.length || line!==title)) lines.push(line);
  }
  const text = lines.join(' ');
  return /^#{1,6}\s/.test(raw) && !raw.includes('\n') && text.startsWith(title+' ') ?
    text.slice(title.length+1) : text;
}

const stamp = item => Date.parse(item.at);
function compare(a,b,order) {
  const left=stamp(a), right=stamp(b);
  if (Number.isFinite(left)!==Number.isFinite(right)) return Number.isFinite(right) ? 1 : -1;
  return (order==='oldest' ? left-right : right-left) || itemTitle(a).localeCompare(itemTitle(b),getLanguage(),{numeric:true});
}

/** Derive relative folders from the entire collection, before filtering or limiting the list. */
function fileFolders(items) {
  const paths=new Map(), folders=new Map();
  for (const item of items) {
    if (item.source!=='collection' || !item.collection_key || !item.url || !item.path) continue;
    const filename=itemTitle(item);
    const key=JSON.stringify([item.collection_key,filename]);
    if (!paths.has(key)) paths.set(key,new Map());
    const distinct=paths.get(key);
    if (!distinct.has(item.path)) distinct.set(item.path,[]);
    distinct.get(item.path).push(item.id);
  }
  for (const distinct of paths.values()) {
    if (distinct.size<2) continue;
    for (const [path,ids] of distinct) {
      const folder=path.slice(0,path.lastIndexOf('/')+1);
      if (folder) for (const id of ids) folders.set(id,folder);
    }
  }
  return folders;
}

/** Keep file versions bound to their exact IDs. A pinned older snapshot stays on that version. */
export function spaceIndex(base, directory, filters={}, choices=new Map()) {
  const byId = new Map([...base.items,...(directory?.items || [])].map(item=>[item.id,item]));
  const folders = fileFolders(byId.values());
  const sessions = new Map(base.sessions.map(session=>[session.id,session]));
  const pins = new Set(base.pins);
  const groups = new Map(), kinds = new Map(), sourceCounts = new Map();
  const terms = (filters.query || '').trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const visible = item => {
    if (filters.collectionKey && (item.source!=='collection' || item.collection_key!==filters.collectionKey)) return false;
    if (filters.source && item.source!==filters.source) return false;
    if (filters.session && (filters.session==='none' ? item.session_id : item.session_id!==filters.session)) return false;
    if (!terms.length) return true;
    const text = [itemTitle(item),item.name,item.summary,item.body,item.path,sourceLabel(item),categoryLabel(item.kind),
      sessionLabel(sessions.get(item.session_id)),item.status,statusLabel(item),item.version && 'v'+item.version,
      item.collection_key && jobLabel(item),item.state,item.truncated && t('仅日志尾段')]
      .filter(Boolean).join(' ').toLocaleLowerCase();
    return terms.every(term=>text.includes(term));
  };
  for (const item of byId.values()) {
    const key=versionKey(item);
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(item);
    sourceCounts.set(item.source,sourceLabel(item));
  }
  const versions = new Map(), rows = [];
  for (const [key,group] of groups) {
    group.sort((a,b)=>(b.version || 0)-(a.version || 0) || compare(a,b));
    const matches = group.filter(visible);
    if (!matches.length) continue;
    versions.set(key,matches);
    const preferred = choices.get(key);
    rows.push(matches.find(item=>item.id===preferred) || matches[0]);
  }
  rows.sort((a,b)=>compare(a,b,filters.order));
  const jobs = new Map();
  for (const row of rows) {
    if (!kinds.has(row.kind)) kinds.set(row.kind,[]);
    kinds.get(row.kind).push(row);
    if (row.source==='collection' && row.collection_key) {
      const {collection_key:key,host,job_id,state,at}=row;
      if (!jobs.has(key)) jobs.set(key,{key,host,job_id,state,at,items:[]});
      jobs.get(key).items.push(row);
    }
  }
  const pinned = [...pins].map(id=>byId.get(id)).filter(item=>item && visible(item));
  kinds.set('pins',filters.order==='oldest' ? pinned.reverse() : pinned);
  kinds.set('all',rows);
  kinds.set('collections',[...jobs.values()]);
  return {byId,folders,sessions,pins,versions,groups,kinds,sourceCounts,rows,project:base.project};
}
