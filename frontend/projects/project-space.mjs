import {escapeHtml as esc} from '../components/core.mjs';
import {t} from '../components/i18n.mjs';
import {categories, editable, itemSummary, jobLabel, resource, sessionLabel, spaceIndex, versionKey} from './project-space-data.mjs';
import {folderLocation, noteView, spaceContent, spaceShell, unboundFolder} from './project-space-view.mjs';
import {documentOutline} from './project-space-outline.mjs';
import {bindItemActions} from '../components/item-actions.mjs';

const pageSize = 36;
const jobIdPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const message = error => t(error?.message || '请求未能完成，请稍后重试。');
const options = (select,items,value) => {
  const signature=JSON.stringify(items);
  if (select.dataset.psOptions!==signature) {
    select.replaceChildren(...items.map(([key,label])=>{
      const option=new Option(label,key);
      option.dataset.noI18n='';
      return option;
    }));
    select.dataset.psOptions=signature;
  }
  select.value=value;
};

export function createProjectSpace({api,toast,preview,source,quote,upload,markdown,collectionSettings}) {
  const dialog=document.getElementById('project-space');
  const itemActions=bindItemActions(dialog);
  const folderPicker=window.webkit?.messageHandlers?.chemProjectFolder;
  const el=name=>dialog.querySelector('#ps-'+name);
  const act=name=>dialog.querySelector('[data-ps-action="'+name+'"]');
  dialog.setAttribute('aria-labelledby','ps-name ps-title');
  let visit=0, baseRead=0, folderRead=0, id='', snapshot, directory, index;
  let loading, scanning, busy, mainIssue, directoryIssue, tab, reading, editor, limit;
  let expanded, listScroll, filters, choices, feedbackTimer, watchTimer, job;
  let documentView;
  const path=()=>'/api/projects/'+encodeURIComponent(id)+'/space';
  const selectedKey=()=>typeof job?.key==='string' && jobIdPattern.test(job.key) ? job.key : '';
  const current=token=>token===visit && dialog.open;
  const filtered=()=>Boolean(filters.query.trim() || filters.source || filters.session);
  const active=item=>item && index?.byId.get(item.id);

  function selectJob(next) {
    const prior=selectedKey();
    job=next;
    if (prior===selectedKey()) return;
    // A slow read for an old job must not replace the list or another job.
    baseRead++;
    loading=false;
    mainIssue='';
  }

  async function readMaterials(options,token,request) {
    const key=selectedKey(), url=path();
    const scoped=()=>api(url+'?collection='+encodeURIComponent(key),options);
    if (key && (job.direct || snapshot?.truncated)) return scoped();
    const result=await api(url,options);
    // The project can pass its history limit while a job remains open.
    if (key && result?.truncated && current(token) && request===baseRead) return scoped();
    return result;
  }

  function clear() {
    itemActions.close();
    visit++;
    documentView?.abort();
    clearTimeout(feedbackTimer);
    clearTimeout(watchTimer);
    delete dialog.dataset.dropLabel;
    id='';
    snapshot=directory=index=editor=choices=job=null;
    dialog.replaceChildren();
  }

  function reset() {
    if (dialog.open) dialog.close();
    clear();
  }

  function announce(text='',failure=false) {
    clearTimeout(feedbackTimer);
    const box=el('notice');
    box.hidden=!text;
    box.classList.toggle('ps-error',failure);
    box.textContent=text;
    if (text) feedbackTimer=setTimeout(()=>{ box.hidden=true; },failure?6000:2600);
  }

  // A native modal sits above the shell's ordinary toast layer.
  function notice(text,failure=false) {
    if (dialog.open && id) announce(text,failure);
    else toast(text);
  }

  function drawStatus() {
    const ready=Boolean(snapshot);
    const changing=Boolean(busy);
    act('refresh').disabled=loading || changing;
    act('upload').disabled=act('write').disabled=!ready || changing;
    act('upload').hidden=act('write').hidden=Boolean(editor);
    el('editor').hidden=!editor;
    el('content').hidden=Boolean(editor);
    el('toolbar').hidden=Boolean(editor || reading);
    el('job').hidden=!ready || !job?.key || Boolean(editor);
    act('clear-job').disabled=!ready || changing;
    el('toolbar').inert=!ready;
    el('nav').inert=!ready || changing || Boolean(editor);
    el('editor').inert=changing;
    el('save').disabled=!ready || changing || Boolean(editor?.conflict);
    el('content').inert=changing;
    el('content').setAttribute('aria-busy',String(loading));
    const info=[];
    if (mainIssue) info.push(`<span class="ps-error">${esc(mainIssue)}</span>
      <button type="button" class="quiet-button" data-ps-action="refresh">${t('重试')}</button>`);
    if (loading) info.push(t(ready?'正在刷新资料…':'正在读取项目资料…'));
    if (busy) info.push(t(busy));
    if (snapshot?.truncated) info.push(t('资料较多，当前仅显示部分记录。'));
    if (directory?.truncated) info.push(t('仅显示部分目录文件。'));
    if (directory?.available===false && directory.reason && !scanning) {
      if (directory.access) {
        info.push(esc(t(directory.reason)));
        if (folderPicker && snapshot?.project?.directory) {
          info.push(`<button type="button" class="secondary" data-ps-action="select-folder">${t('选择此文件夹')}</button>`);
        }
        info.push(`<button type="button" class="quiet-button" data-ps-action="retry-directory">${t('刷新资料')}</button>`);
      } else if (!unboundFolder(snapshot?.project,directory)) {
        info.push(`<span class="ps-small-folder">${esc(t(directory.reason))}</span>`);
      }
    }
    if (directoryIssue) info.push(`<span class="ps-error">${esc(directoryIssue)}</span>
      <button type="button" class="quiet-button" data-ps-action="retry-directory">${t('重新读取')}</button>`);
    el('status').innerHTML=info.map(value=>`<span>${value}</span>`).join('');
    if (ready) {
      el('location').innerHTML=folderLocation(snapshot.project,directory,directoryIssue,scanning);
      el('name').textContent=el('name').title=snapshot.project.name;
    }
  }

  function drawFilters() {
    const sources=[['',t('全部来源')],...index.sourceCounts];
    const sessions=[['',t('全部对话')],...[...index.sessions.values()].map(row=>[row.id,sessionLabel(row) || t('未命名对话')]),
      ['none',t('无关联对话')]];
    if (!sources.some(([key])=>key===filters.source)) sources.push([filters.source,el('source').selectedOptions[0]?.text || filters.source]);
    if (!sessions.some(([key])=>key===filters.session)) sessions.push([filters.session,t('原对话不可用')]);
    options(el('source'),sources,filters.source);
    options(el('session'),sessions,filters.session);
    const count=Number(Boolean(filters.session))+Number(Boolean(filters.source))+Number(filters.order!=='newest');
    const toggle=el('filters-toggle'), badge=toggle.querySelector('span');
    badge.hidden=count===0;
    badge.textContent=count ? String(count) : '';
    toggle.title=t('筛选') + (count ? ' · '+count : '');
    toggle.setAttribute('aria-label',toggle.title);
    for (const button of el('nav').children) {
      const name=button.dataset.psTab;
      const changed=tab===name && button.getAttribute('aria-pressed')!=='true';
      button.setAttribute('aria-pressed',String(tab===name));
      const total=index.kinds.get(name)?.length;
      button.querySelector('.ps-count').textContent=name!=='overview' && total ? String(total) : '';
      if (changed) requestAnimationFrame(()=>revealCategory(button));
    }
  }

  function revealCategory(button) {
    if (!button?.isConnected || button.getAttribute('aria-pressed')!=='true') return;
    const nav=button.parentElement;
    if (nav.scrollWidth>nav.clientWidth) button.scrollIntoView({block:'nearest',inline:'center'});
  }

  function showConflict() {
    editor.conflict=true;
    el('save-error').hidden=false;
    el('save-error').textContent=t('记录已在别处修改。草稿已保留，可另存为新记录。');
    el('save').disabled=true;
    act('save-copy').hidden=false;
  }

  function render(scroll) {
    drawStatus();
    if (!snapshot) return;
    index=spaceIndex(snapshot,directory,{...filters,collectionKey:job?.key},choices);
    if (job?.key) {
      const group=index.kinds.get('collections')[0] || job;
      el('job-title').textContent=[jobLabel(group),group.state && 'Slurm '+group.state].filter(Boolean).join(' · ');
    }
    drawFilters();
    if (editor) {
      if (editor.item && active(editor.item)?.revision!==editor.item.revision) showConflict();
      return;
    }
    const body=el('content');
    itemActions.close(true);
    const previous=body.scrollTop;
    const focus=body.contains(document.activeElement) ? document.activeElement : null;
    const focusRow=focus?.closest('[data-ps-item]')?.dataset.psItem;
    const contextRow=focus?.closest('[data-ps-context]')?.dataset.psContext;
    const focusAction=focus?.dataset.psAction;
    const item=index.byId.get(reading);
    if (!item) reading='';
    el('toolbar').hidden=Boolean(item);
    documentView?.abort();
    body.innerHTML=item ? noteView(index,item,markdown) : spaceContent(index,{
      tab,limit,expanded,filtered:filtered(),job,canConfigure:collectionSettings?.available(id),
      guide:tab==='collections' && !index.kinds.get('collections')?.length ? collectionSettings?.guide?.(id,job?.key) : null,
    });
    if (item) {
      documentView=new AbortController();
      documentOutline(body.querySelector('.ps-reading-layout'),body,documentView.signal);
    }
    if (focusRow || contextRow) {
      const row=contextRow ? [...body.querySelectorAll('[data-ps-context]')].find(row=>row.dataset.psContext===contextRow)
        : [...body.querySelectorAll('[data-ps-item]')].find(row=>row.dataset.psItem===focusRow);
      const target=focusAction ? row?.querySelector(`[data-ps-action="${focusAction}"]`) : row?.querySelector('[data-ps-version]');
      (target || body).focus({preventScroll:true});
    }
    body.scrollTop=scroll ?? previous;
  }

  async function loadDirectory() {
    const token=visit, request=++folderRead;
    scanning=true;
    directoryIssue='';
    drawStatus();
    try {
      const result=await api(path()+'/directory',{cache:'no-store',signal:AbortSignal.timeout?.(30000)});
      if (!current(token) || request!==folderRead) return;
      if (!Array.isArray(result?.items)) throw Error('响应不完整，请重试。');
      directory=result;
    } catch (error) {
      if (!current(token) || request!==folderRead) return;
      directoryIssue=t('读取项目目录失败。')+' '+message(error);
      directory=null;
    } finally {
      if (current(token) && request===folderRead) {
        scanning=false;
        render();
      }
    }
  }

  async function loadSpace() {
    const token=visit, request=++baseRead;
    loading=true;
    mainIssue='';
    drawStatus();
    try {
      const result=await readMaterials({cache:'no-store',signal:AbortSignal.timeout?.(30000)},token,request);
      if (!current(token) || request!==baseRead) return;
      if (result?.project?.id!==id || !Array.isArray(result.items) || !Array.isArray(result.sessions) || !Array.isArray(result.pins)) {
        throw Error('响应不完整，请重试。');
      }
      snapshot=result;
      // A batch link can open a report or progress entry, but only inside its own collection.
      if (job?.key && job.report_id) {
        const record=result.items.find(item=>item.id===job.report_id && item.source==='collection' &&
          item.collection_key===job.key && ['report','progress'].includes(item.kind));
        if (record) reading=record.id;
        delete job.report_id;
      }
    } catch (error) {
      if (current(token) && request===baseRead) mainIssue=message(error);
    } finally {
      if (current(token) && request===baseRead) {
        loading=false;
        render();
      }
    }
  }

  async function refresh() {
    if (!dialog.open || !id || busy) return;
    await Promise.all([loadSpace(),loadDirectory()]);
  }

  // Keep an open overview current while a simulation writes new results.
  // Never disturb a preview, a selection, a draft, or a more recent manual read.
  function watch(token) {
    if (!current(token)) return;
    const ready=()=>current(token) && !document.hidden && !busy && !loading && !scanning &&
      !editor && !reading && !itemActions.visible && !document.querySelector('#project-material-preview[open]') &&
      !document.activeElement?.matches('input, textarea, select') && !window.getSelection()?.toString();
    watchTimer=setTimeout(async()=>{
      const main=baseRead, folder=folderRead;
      try {
        if (!ready()) return;
        if (mainIssue || directoryIssue || !snapshot || !directory) return await refresh();
        const options={cache:'no-store',signal:AbortSignal.timeout?.(20000)};
        const [latest,files]=await Promise.all([readMaterials(options,token,main),
          directory.access==='denied' ? directory : api(path()+'/directory',options)]);
        if (!ready() || main!==baseRead || folder!==folderRead) return;
        if (latest?.project?.id!==id || !Array.isArray(latest.items) || !Array.isArray(latest.sessions) ||
            !Array.isArray(latest.pins) || !Array.isArray(files?.items)) return;
        if (JSON.stringify(latest)===JSON.stringify(snapshot) && JSON.stringify(files)===JSON.stringify(directory)) return;
        snapshot=latest;
        directory=files;
        render();
      } catch (error) {
        if (ready() && main===baseRead && folder===folderRead) { mainIssue=message(error); drawStatus(); }
      } finally { watch(token); }
    },30000);
  }

  function dirty() {
    return editor && (el('note-title').value!==editor.title || el('body').value!==editor.body || el('type').value!==editor.kind);
  }

  function canLeave() {
    return !busy && (!dirty() || confirm(t('放弃未保存的记录？')));
  }

  async function open(projectId,draft=null,collection=null,{category='',itemId=''}={}) {
    if (!projectId || (dialog.open && !canLeave())) return;
    clear();
    id=projectId;
    job=collection ? {...collection,direct:true} : null;
    tab=job?'collections':categories.some(([key])=>key===category) ? category : 'overview';
    filters={query:'',source:'',session:'',order:'newest'};
    choices=new Map();
    limit=pageSize;
    reading=busy=mainIssue=directoryIssue='';
    expanded=loading=scanning=false;
    listScroll=0;
    itemActions.close();
    dialog.innerHTML=spaceShell();
    el('source').replaceChildren(new Option(t('全部来源'),''));
    el('session').replaceChildren(new Option(t('全部对话'),''));
    if (!dialog.open) dialog.showModal();
    if (draft) edit(null,draft);
    const token=visit;
    watch(token);
    await refresh();
    if (itemId && current(token) && !busy && !editor && !reading && index && !filtered() && tab===category) {
      const item=index.byId.get(itemId);
      if (item) await read(item);
      else announce(t('这份资料已更新，请在资料空间中重新选择。'));
    }
  }

  function showTab(name) {
    if (!index || busy || editor) return;
    tab=name;
    reading='';
    limit=pageSize;
    if (name==='overview') { selectJob(null); clearFilters(); }
    else render(0);
    revealCategory(el('nav').querySelector('[aria-pressed=true]'));
  }

  function showJob(item) {
    tab='collections';
    selectJob(item ? {key:item.collection_key,host:item.host,job_id:item.job_id,state:item.state} : null);
    reading='';
    clearFilters();
    if (selectedKey() && snapshot?.truncated) void loadSpace();
    el('content').focus({preventScroll:true});
    revealCategory(el('nav').querySelector('[aria-pressed=true]'));
  }

  function filter() {
    filters={query:el('search').value,source:el('source').value,session:el('session').value,order:el('order').value};
    if (tab==='overview' && (filtered() || filters.order==='oldest')) tab='all';
    limit=pageSize;
    render(0);
  }

  function clearFilters() {
    el('search').value=el('source').value=el('session').value='';
    el('order').value='newest';
    filter();
  }

  function setPreview(show) {
    const button=act('render');
    button.setAttribute('aria-pressed',String(show));
    button.textContent=t(show?'继续编辑':'预览 Markdown');
    el('body').hidden=show;
    el('rendered').hidden=!show;
    el('rendered').innerHTML=show ? markdown(el('body').value) : '';
  }

  function syncLength() {
    el('length').textContent=el('body').value.length.toLocaleString()+' / 60,000';
  }

  function edit(item=null,draft=null) {
    if (item && !editable(item)) return;
    const content=item || draft || {};
    if (!reading) listScroll=el('content').scrollTop;
    const kind=content.kind==='report' || (!content.kind && tab==='report')?'report':'progress';
    editor={item,draft,kind,title:item?.title || '',body:item?.body || '',scroll:el('content').scrollTop};
    el('editor-title').textContent=t(item?'编辑记录':'新建记录');
    el('note-title').value=content.title || '';
    el('body').value=content.body || '';
    el('type').value=kind;
    el('save-error').hidden=true;
    act('save-copy').hidden=item?.source!=='collection';
    el('save').disabled=false;
    el('origin').hidden=!content.session_id;
    el('origin').textContent=content.session_id ? t(content.run_id?'保留原回复链接':'保留来源对话') : '';
    setPreview(false);
    syncLength();
    drawStatus();
    el('editor').scrollTop=0;
    el('note-title').focus();
  }

  function closeEditor() {
    const scroll=editor.scroll;
    editor=null;
    el('editor').reset();
    el('rendered').replaceChildren();
    render(scroll);
    el('content').focus({preventScroll:true});
  }

  function startChange(status) {
    busy=status;
    baseRead++;
    loading=false;
    drawStatus();
    return visit;
  }

  async function pin(item) {
    if (!item || !index || busy) return;
    const pinned=!index.pins.has(item.id);
    const token=startChange('正在更新收藏…');
    try {
      const result=await api(path()+'/pin',{method:'PUT',body:JSON.stringify({item_id:item.id,pinned})});
      if (!current(token)) return;
      if (!Array.isArray(result?.pins)) throw Error('响应不完整，请重试。');
      snapshot={...snapshot,pins:result.pins};
    } catch (error) {
      if (current(token)) announce(message(error),true);
    } finally {
      if (current(token)) { busy=''; render(); }
    }
  }

  async function save(asCopy=false) {
    if (!snapshot || busy || !editor || (!asCopy && editor.conflict)) return;
    const {item,draft}=editor;
    const updating=item && !asCopy;
    const title=el('note-title').value.trim(), body=el('body').value;
    const error=el('save-error');
    error.hidden=true;
    if (!title || !body.trim() || title.length>160 || body.length>60000) {
      error.hidden=false;
      error.textContent=t('请填写标题和正文。标题最多 160 字，正文最多 60000 字。');
      setPreview(false);
      el(!title || title.length>160?'note-title':'body').focus();
      return;
    }
    const payload={title,body,kind:el('type').value};
    if (updating) payload.revision=item.revision;
    else if (!asCopy && draft?.session_id) {
      payload.session_id=draft.session_id;
      if (draft.run_id) payload.run_id=draft.run_id;
    }
    const token=startChange('正在保存记录…');
    try {
      const result=await api(path()+'/notes'+(updating?'/'+encodeURIComponent(item.id):''),{
        method:updating?'PUT':'POST',body:JSON.stringify(payload),
      });
      if (!current(token)) return;
      if (!result?.id) throw Error('响应不完整，请重试。');
      snapshot={...snapshot,items:[result,...snapshot.items.filter(row=>row.id!==result.id)]};
      if (job?.key && job.key!==result.collection_key) {
        selectJob(null);
        tab=result.kind;
      }
      choices.set(versionKey(result),result.id);
      reading=result.id;
      editor=null;
      el('editor').reset();
      el('rendered').replaceChildren();
      announce(t('记录已保存'));
      render(0);
      void loadSpace();
    } catch (failure) {
      if (!current(token)) return;
      if (failure.status===409 && updating) {
        showConflict();
        void loadSpace();
      } else {
        error.hidden=false;
        error.textContent=message(failure);
        if (failure.status===409 && draft?.session_id) {
          error.textContent+=' '+t('可另存为不带来源的新记录。');
          act('save-copy').hidden=false;
        }
      }
    } finally {
      if (current(token)) { busy=''; drawStatus(); }
    }
  }

  async function read(item) {
    if (!item) return;
    if (resource(item.url)) return preview(item);
    if (!reading) listScroll=el('content').scrollTop;
    reading=item.id;
    render(0);
    el('content').focus({preventScroll:true});
  }

  async function perform(action,item) {
    if (action==='close') { if (canLeave()) dialog.close(); return; }
    if (action==='refresh') return refresh();
    if (action==='retry-directory') return loadDirectory();
    if (action==='select-folder' && folderPicker && snapshot?.project?.directory) {
      const token=visit;
      const result=await folderPicker.postMessage(snapshot.project.directory).catch(()=>'unavailable');
      if (!current(token) || result==='cancelled') return;
      if (result==='selected') return loadDirectory();
      announce(t(result==='different'?'所选文件夹与项目目录不同，未更改绑定。':'无法打开文件夹选择器。'),true);
      return;
    }
    if (action==='discard') { if (canLeave()) closeEditor(); return; }
    if (action==='save-copy') return save(true);
    if (action==='render') return setPreview(el('rendered').hidden);
    if (!snapshot || busy || editor) return;
    switch (action) {
      case 'upload': return upload(snapshot.project);
      case 'write': return edit();
      case 'edit': return edit(item);
      case 'more': limit+=pageSize; render(); break;
      case 'clear': clearFilters(); break;
      case 'open-job': if (item?.collection_key) showJob(item); break;
      case 'clear-job': showJob(null); break;
      case 'monitor':
      case 'configure': {
        if (!collectionSettings?.available(id)) return;
        const projectId=id;
        const destination=action==='monitor' ? collectionSettings.guide(id,job?.key)?.view : '';
        if (action==='monitor' && !destination) return;
        dialog.close();
        return collectionSettings.open(projectId,destination);
      }
      case 'pin': return pin(item);
      case 'read': return read(item);
      case 'back': reading=''; render(listScroll); break;
      case 'source':
      case 'quote': {
        if (!item) return;
        const project=snapshot.project;
        dialog.close();
        return action==='source' ? source(item) : quote(item,project);
      }
      case 'copy': {
        if (!item) return;
        const token=visit;
        try { await navigator.clipboard.writeText(itemSummary(item)); }
        catch { throw Error('复制失败，请手动选择内容。'); }
        if (current(token)) announce(t('已复制摘要'));
      }
    }
  }

  dialog.addEventListener('click',event=>{
    const button=event.target.closest('button[data-ps-tab],button[data-ps-action]');
    if (!button || button.disabled) return;
    if (button.dataset.psTab) {
      const shortcut=!el('nav').contains(button);
      showTab(button.dataset.psTab);
      if (shortcut && !button.isConnected) el('content').focus({preventScroll:true});
      return;
    }
    const key=button.closest('[data-ps-item]')?.dataset.psItem || button.closest('[data-ps-context]')?.dataset.psContext;
    const token=visit;
    void perform(button.dataset.psAction,index?.byId.get(key)).catch(error=>{
      if (current(token)) announce(message(error),true);
      else if (!dialog.open) toast(message(error));
    });
  });
  dialog.addEventListener('submit',event=>{
    if (event.target!==el('editor')) return;
    event.preventDefault();
    void save();
  });
  dialog.addEventListener('input',event=>{
    if (event.target===el('search')) filter();
    if (event.target===el('body')) syncLength();
  });
  dialog.addEventListener('change',event=>{
    const target=event.target;
    if (target.matches('#ps-session,#ps-source,#ps-order')) filter();
    if (target.matches('[data-ps-version]')) {
      const item=index.byId.get(target.value);
      if (!item) return;
      choices.set(versionKey(item),item.id);
      if (reading) reading=item.id;
      render(reading ? 0 : undefined);
      const row=[...el('content').querySelectorAll('[data-ps-item]')].find(row=>row.dataset.psItem===item.id);
      row?.querySelector('[data-ps-version]')?.focus({preventScroll:true});
    }
  });
  dialog.addEventListener('toggle',event=>{
    if (event.target.matches('.ps-brief')) expanded=event.target.open;
  },true);
  dialog.addEventListener('error',event=>{
    if (event.target.matches?.('.ps-media img')) event.target.remove();
  },true);
  dialog.addEventListener('cancel',event=>{ if (!canLeave()) event.preventDefault(); });
  dialog.addEventListener('close',()=>{ if (!dialog.open) clear(); });
  dialog.addEventListener('keydown',event=>{
    if (event.key==='Escape' || event.isComposing || event.defaultPrevented) return;
    const category=event.target.closest('#ps-nav button');
    if (category && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const buttons=[...el('nav').children],pos=buttons.indexOf(category);
      const next={ArrowLeft:pos-1,ArrowRight:pos+1,ArrowUp:pos-1,ArrowDown:pos+1,Home:0,End:buttons.length-1}[event.key];
      if (next!==undefined) {
        event.preventDefault();
        buttons[(next+buttons.length)%buttons.length].focus();
        return;
      }
    }
    if (!(event.metaKey || event.ctrlKey)) return;
    if (editor && event.key==='Enter') { event.preventDefault(); void save(); }
    else if (!editor && !reading && event.key.toLowerCase()==='f') {
      event.preventDefault();
      el('search').select();
    }
  });
  dialog.addEventListener('click',event=>{
    const trigger=event.target.closest('#ps-filters-toggle');
    if (!trigger) return;
    trigger.setAttribute('aria-expanded',String(trigger.getAttribute('aria-expanded')!=='true'));
  });
  dialog.addEventListener('dragover',event=>{
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    event.stopPropagation();
    const allowed=snapshot && !busy && !editor;
    event.dataTransfer.dropEffect=allowed?'copy':'none';
    if (allowed) dialog.dataset.dropLabel=t('松开以添加到项目');
  });
  dialog.addEventListener('dragleave',event=>{
    if (!dialog.contains(event.relatedTarget)) delete dialog.dataset.dropLabel;
  });
  dialog.addEventListener('drop',event=>{
    delete dialog.dataset.dropLabel;
    const transfer=event.dataTransfer;
    if (!transfer?.types.includes('Files')) return;
    event.preventDefault();
    event.stopPropagation();
    if (!snapshot || busy || editor) return;
    const files=Array.from(transfer.files);
    if (!files.length || Array.from(transfer.items).some(item=>item.webkitGetAsEntry?.()?.isDirectory)) {
      return announce(t('请拖入单个或多个文件。'),true);
    }
    void upload(snapshot.project,files);
  });
  const showing=projectId=>dialog.open && id===projectId;
  window.addEventListener('languagechange',()=>{
    if (!dialog.open || !id) return;
    render();
    requestAnimationFrame(()=>revealCategory(el('nav')?.querySelector('[aria-pressed=true]')));
  });
  return {open,reset,refresh,notice,showing};
}
