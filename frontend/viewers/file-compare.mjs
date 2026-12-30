import {escapeHtml as esc} from '../components/core.mjs';
import {fileIcon} from '../workspace/files/file-actions.mjs';
import {t} from '../components/i18n.mjs';
import {compareFiles,changeWindow} from './file-difference.mjs';

const label=(source,...values)=>t(source).replace(/\{(\d+)\}/g,(_,index)=>values[index]);
const iconButton=(action,title,icon)=>`<button type="button" data-diff="${action}" title="${esc(t(title))}" aria-label="${esc(t(title))}">${fileIcon(icon)}</button>`;
const limitNote='仅比较预览中的完整行，每份最多 256 KiB、8,000 行。';

function highlight(text,other) {
  if (!other || !text || text.length+other.length>4096) return esc(text);
  const a=Array.from(text),b=Array.from(other);
  let start=0,end=0;
  while (start<a.length && a[start]===b[start]) start++;
  while (end<Math.min(a.length,b.length)-start && a.at(-end-1)===b.at(-end-1)) end++;
  const stop=a.length-end;
  if (stop<=start) return esc(text);
  return esc(a.slice(0,start).join(''))+'<mark>'+esc(a.slice(start,stop).join(''))+'</mark>'+esc(a.slice(stop).join(''));
}

function codeRow(model,row,index) {
  const line=(file,number,side,other)=>{
    if (number===null) return '<span class="diff-gap" aria-hidden="true"></span>';
    const kind=row.kind==='same'?'same':side==='a'?'deleted':'added';
    const noNewline=file.noNewline && number===file.lines.length-1;
    const mark=kind==='deleted'?'−':kind==='added'?'+':' ';
    return `<div class="diff-line" data-side="${side}" data-mark="${kind}">
      <span class="diff-line-number">${number+1}</span><span class="diff-sign">${mark}</span><code>${highlight(file.lines[number],other)}${noNewline?`<span class="diff-eol">↵ ${esc(t('末行无换行符'))}</span>`:''}</code>
    </div>`;
  };
  const left=row.kind==='changed'?model.left.lines[row.a]:null;
  const right=row.kind==='changed'?model.right.lines[row.b]:null;
  return `<div class="diff-row" data-row="${index}" data-change="${row.kind}">${line(model.left,row.a,'a',right)}${line(model.right,row.b,'b',left)}</div>`;
}

// Quote whole selected lines, including both versions. A fence longer than any
// backtick run in the files keeps their text inert in the Markdown composer.
export function quoteDifference(model,paths,from,to) {
  const lines=['--- A / '+paths[0],'+++ B / '+paths[1]];
  for (const [side,file,sign] of [['a',model.left,'-'],['b',model.right,'+']]) {
    for (const row of model.rows.slice(from,to)) {
      if (row[side]===null || row.kind==='same') continue;
      const i=row[side];
      lines.push(sign+' '+(i+1)+' | '+file.lines[i]);
      if (file.noNewline && i===file.lines.length-1) lines.push('  '+t('末行无换行符'));
    }
  }
  const info=[t('文件差异'),model.truncated?t(limitNote):'',model.ignoreWhitespace?t('忽略行内空白'):''].filter(Boolean).join(' · ');
  const body=lines.join('\n'),tick=String.fromCharCode(96);
  if (body.length>12000 || lines.length===2) return '';
  const longest=(body.match(/`+/g)||[]).reduce((max,run)=>Math.max(max,run.length),2);
  const fence=tick.repeat(longest+1);
  const draft=info+'\n'+fence+'diff\n'+body+'\n'+fence;
  return draft.length<=12000 ? draft : '';
}

function selectedRange(code,view) {
  const selection=window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return view;
  const range=selection.getRangeAt(0);
  if (!code.contains(range.commonAncestorContainer)) return view;
  const rows=[...code.querySelectorAll('[data-row]:not([data-change="same"])')].filter(row=>range.intersectsNode(row));
  return rows.length?{from:Number(rows[0].dataset.row),to:Number(rows.at(-1).dataset.row)+1}:null;
}

// Both previews are captured from one browser scope. View changes never re-read either file.
export function showComparison(host,{paths,previews,signal,back,appendDraft}) {
  if (signal.aborted) return;
  let model=compareFiles(...previews),index=0,offset=0,view=null;
  const element=document.createElement('section');
  element.className='file-compare';
  element.setAttribute('aria-label',t('文件差异'));
  element.innerHTML=`<header class="diff-top">
      ${iconButton('back','重新选择文件','chevron-left')}<strong>${esc(t('文件差异'))}</strong>
      <div class="diff-stats"></div>${iconButton('swap','交换左右文件','arrow-up-down')}
    </header>
    <div class="diff-files" data-no-i18n></div>
    <div class="diff-navigation">
      ${iconButton('prev','上一处差异','previous')}
      <label><input type="number" data-change-index min="1" aria-label="${esc(t('差异位置'))}"><span data-total></span></label>
      ${iconButton('next','下一处差异','next')}
      ${iconButton('only','仅看差异','fold')}${iconButton('columns','合并查看','columns')}
      ${appendDraft?iconButton('quote','引用这处差异','cite'):''}
    </div>
    <div class="diff-options">
      <label><input type="checkbox" data-ignore-space>${esc(t('忽略行内空白'))}</label>
      <details><summary>${esc(t('比较范围'))}</summary><span>${esc(t(limitNote))} ${esc(t('不同平台的换行符按同一种处理。'))}</span></details>
    </div>
    <p class="diff-notice" role="status"></p>
    <div class="diff-sections" hidden>
      ${iconButton('up','前一段','chevron-left')}<span data-segment></span>${iconButton('down','后一段','chevron')}
    </div>
    <section class="diff-confirm" hidden>
      <label>${esc(t('只追加到当前对话草稿，不会发送。'))}<textarea readonly data-no-i18n></textarea></label>
      <div><button type="button" data-diff="cancel">${esc(t('取消'))}</button><button type="button" class="primary" data-diff="confirm">${esc(t('确认加入草稿'))}</button></div>
    </section>
    <div class="diff-code" data-no-i18n tabindex="0"></div>`;
  host.replaceChildren(element);
  const find=selector=>element.querySelector(selector);
  const cmd=action=>find('[data-diff="'+action+'"]');
  const code=find('.diff-code'),confirm=find('.diff-confirm'),number=find('[data-change-index]');
  const ignore=find('[data-ignore-space]'),notice=find('.diff-notice');
  let onlyChanges=false,pendingDraft='',scopeNote='';
  if (appendDraft) {
    const text=document.createElement('span');
    text.textContent=t('引用这处差异');
    cmd('quote').append(text);
  }
  function closeConfirm() {
    pendingDraft='';
    confirm.hidden=true;
    confirm.querySelector('textarea').value='';
  }
  function update() {
    closeConfirm();
    const total=model.changes?.length || 0;
    const files=[model.left,model.right];
    find('.diff-files').innerHTML=paths.map((path,i)=>
      `<span title="${esc(path)}"><b>${i?'B':'A'}</b><span>${esc(path)}</span>${files[i]?.truncated?`<small>${esc(t('截断'))}</small>`:''}</span>`).join('');
    find('.diff-stats').innerHTML=model.error?'':[['added','新增行','+'],['deleted','删除行','−'],['changed','修改行','~']].map(([kind,key,sign])=>
      `<span title="${esc(t(key))}" aria-label="${esc(t(key))} ${model.counts[kind]}" data-stat="${kind}"><b>${sign}${model.counts[kind]}</b><span>${esc(t(key))}</span></span>`).join('');
    find('.diff-navigation').hidden=!total;
    find('.diff-options').hidden=!!model.error;
    find('.diff-sections').hidden=true;
    scopeNote=[model.error && (model.invalid?'B · ':'A · ')+t(model.error),model.truncated?t(limitNote):'',model.coarse?t('部分改动过于密集，已按整段替换显示。'):''].filter(Boolean).join(' ');
    notice.textContent=scopeNote;
    cmd('only').setAttribute('aria-pressed',String(onlyChanges));
    cmd('columns').setAttribute('aria-pressed',String(!element.classList.contains('diff-unified')));
    view=total?changeWindow(model,index,offset,onlyChanges):null;
    code.replaceChildren();
    if (!view) {
      if (!model.error) {
        const empty=document.createElement('p');
        empty.textContent=t(model.truncated?'预览范围内没有差异，未读取的部分可能不同。':'两份文本在当前比较设置下相同。');
        code.append(empty);
      }
      return;
    }
    number.max=String(total);
    number.value=String(index+1);
    find('[data-total]').textContent='/ '+total;
    cmd('prev').disabled=index===0;
    cmd('next').disabled=index===total-1;
    if (view.last-view.first>view.step) {
      find('.diff-sections').hidden=false;
      cmd('up').disabled=view.from===view.first;
      cmd('down').disabled=view.to===view.last;
      find('[data-segment]').textContent=label('本处第 {0}–{1} 行，共 {2} 行',view.from-view.first+1,view.to-view.first,view.last-view.first);
    }
    code.innerHTML=model.rows.slice(view.start,view.end).map((row,i)=>
      onlyChanges && row.kind==='same' ? '' : codeRow(model,row,view.start+i)).join('');
    for (let i=view.from;i<view.to;i++) code.querySelector('[data-row="'+i+'"]')?.setAttribute('data-current','');
    host.scrollTop=0;
    const first=code.querySelector('[data-current]');
    const distance=first.getBoundingClientRect().top-code.getBoundingClientRect().top;
    code.scrollTop=Math.max(0,distance-Math.min(code.clientHeight/4,80));
  }
  const jump=next=>{index=Math.max(0,Math.min(model.changes.length-1,next));offset=0;update();};
  const refresh=()=>{model=compareFiles(...previews,ignore.checked);index=0;offset=0;update();};
  number.onchange=()=>{if(Number.isInteger(number.valueAsNumber)) jump(number.valueAsNumber-1);else number.value=String(index+1);};
  ignore.onchange=refresh;
  element.addEventListener('keydown',event=>{
    if (event.key==='Escape' && !confirm.hidden) {
      event.preventDefault();event.stopPropagation();closeConfirm();cmd('quote').focus();return;
    }
    if (!view || event.target!==code || !['ArrowUp','ArrowDown'].includes(event.key) || !event.altKey) return;
    event.preventDefault();
    jump(index+(event.key==='ArrowUp'?-1:1));
  });
  code.addEventListener('click',event=>{
    const row=event.target.closest('[data-row]');
    if (!row || !view?.whole || row.dataset.change==='same' || !window.getSelection()?.isCollapsed) return;
    const selected=Number(row.dataset.row);
    const next=model.changes.findIndex(change=>change.start<=selected && change.end>selected);
    if (next>=0 && next!==index) jump(next);
  });
  cmd('quote')?.addEventListener('mousedown',event=>event.preventDefault());
  element.addEventListener('click',event=>{
    const action=event.target.closest('[data-diff]')?.dataset.diff;
    if (!action || signal.aborted) return;
    if (action==='back') back();
    if (action==='swap') {paths.reverse();previews.reverse();refresh();}
    if (!view) return;
    if (action==='next' || action==='prev') jump(index+(action==='next'?1:-1));
    if (action==='up' || action==='down') {offset+=view.step*(action==='up'?-1:1);update();}
    if (action==='only') {onlyChanges=!onlyChanges;update();}
    if (action==='columns') {
      const unified=element.classList.toggle('diff-unified');
      cmd('columns').setAttribute('aria-pressed',String(!unified));
      cmd('columns').title=t(unified?'并排查看':'合并查看');
      cmd('columns').setAttribute('aria-label',cmd('columns').title);
    }
    if (action==='quote') {
      const range=selectedRange(code,view);
      const draft=range && quoteDifference(model,paths,range.from,range.to);
      if (!draft) {
        closeConfirm();
        const error=t(range?'本处差异过长，请选择更小的片段。':'请选择有改动的行。');
        notice.textContent=[error,scopeNote].filter(Boolean).join(' ');
        return;
      }
      notice.textContent=scopeNote;
      const preview=confirm.querySelector('textarea');
      pendingDraft=draft;
      preview.value=draft;
      confirm.hidden=false;
      preview.focus();preview.setSelectionRange(0,0);preview.scrollTop=0;
    }
    if (action==='confirm' && !confirm.hidden) {
      const draft=pendingDraft;
      closeConfirm();
      if (draft) appendDraft?.(draft);
    }
    if (action==='cancel') {closeConfirm();cmd('quote').focus();}
  });
  update();
  cmd('back').focus({preventScroll:true});
}
