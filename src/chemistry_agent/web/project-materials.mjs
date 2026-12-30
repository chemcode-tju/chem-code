import {t} from './i18n.mjs';
import {createProjectSpace} from './project-space.mjs';
import {fileSize, jobLabel, resource, thumbnail} from './project-space-data.mjs';
import {fileMessage} from './file-preview.mjs';
import {fileIcon} from './file-actions.mjs';
import {showFileText} from './file-preview-text.mjs';
import {attachCurve} from './material-table.mjs';
import {createStructureBridge, getFileBlob, isStructureName} from './structure-links.mjs';

const $ = id => document.getElementById(id);
const previewPart = name => $('material-preview-'+name);
const fileLimit = 128 * 1024 * 1024;
const textLimit = 256 * 1024;
const text = value => String(value || '').trim();

export function draftReport(turn, session) {
  const body = text(turn?.answer);
  if (!body || body.length>60000 || !session) return null;
  const first = body.split(/\r?\n/).find(line=>/^#{1,4}\s+/.test(line)) || text(turn.text).split(/\r?\n/)[0] || body.split('\n')[0];
  const title = first.replace(/^#{1,4}\s+/, '').replace(/\*\*/g,'').trim().slice(0,96) || t('分析报告');
  return {kind:'report', title, body, session_id:session,...(turn.run?.id ? {run_id:turn.run.id} : {})};
}

export function reference(item) {
  const content = text(item.body || item.summary);
  const title = [item.title, item.versions>1 && 'v'+item.version].filter(Boolean).join(' · ');
  const path = item.path && item.path!==item.title ? ' · '+item.path : '';
  const label = '「'+title+'」'+path;
  if (!content) return '> '+label;
  const short = content.length>4000 ? content.slice(0,4000)+'\n…' : content;
  return '> '+label+'\n> '+short.replaceAll('\n','\n> ');
}

async function readExcerpt(url, signal) {
  const response = await fetch(url,{signal,credentials:'same-origin',redirect:'error'});
  if (!response.ok) {
    const result = await response.json().catch(()=>null);
    throw Error(result?.error?.message || '文件暂时无法读取。');
  }
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8',{fatal:true});
  let remaining = textLimit, content = '';
  let truncated = response.headers.get('X-Preview-Truncated')==='1';
  try {
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      content += decoder.decode(value.subarray(0,remaining),{stream:true});
      remaining -= value.length;
      if (remaining<0) { truncated=true; break; }
    }
    if (!truncated) content += decoder.decode();
    if (content.includes('\0')) return null;
    return {text:content,truncated};
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  } finally { await reader.cancel().catch(()=>{}); }
}

function imageScale(image) {
  const button=document.createElement('button');
  button.type='button';
  button.className='file-action';
  function update(actual) {
    image.classList.toggle('actual-size',actual);
    button.title=t(actual ? '适应窗口' : '实际大小');
    button.setAttribute('aria-label',button.title);
    button.innerHTML=fileIcon(actual ? 'fit' : 'zoom');
  }
  button.onclick=image.onclick=()=>update(!image.classList.contains('actual-size'));
  update(false);
  return button;
}

function materialViewer(markdown) {
  const dialog = $('project-material-preview'), target = previewPart('body');
  const actions = previewPart('actions');
  let controller;
  function clear() {
    controller?.abort();
    controller = null;
    previewPart('title').textContent = previewPart('path').textContent = '';
    for (const part of ['title','path']) previewPart(part).removeAttribute('title');
    actions.replaceChildren();
    target.replaceChildren();
    target.removeAttribute('data-kind');
  }
  previewPart('close').onclick = () => dialog.close();
  dialog.addEventListener('close', () => { if (!dialog.open) clear(); });

  async function preview(item) {
    clear();
    controller = new AbortController();
    const {signal} = controller;
    // Stored names include a job prefix. Keep the original basename for structure format detection.
    const name = (item.collection_key && item.title) || item.name || item.title, url = resource(item.url);
    const download = resource(item.download_url) || url;
    const error = message => {
      if (!signal.aborted) fileMessage(target,message || '文件暂时无法读取。','alert');
    };
    previewPart('title').title=previewPart('title').textContent = name;
    const size = [fileSize(item.size),item.truncated && fileSize(item.original_size)].filter(Boolean).join(' / ');
    previewPart('path').title=previewPart('path').textContent = [item.collection_key && jobLabel(item),item.path!==name && item.path,
      item.truncated && t('仅日志尾段'),size,
      item.versions>1 && 'v'+item.version].filter(Boolean).join(' · ');
    if (!dialog.open) dialog.showModal();
    if (!url || !download) return error();
    const link = document.createElement('a');
    link.href = download;
    link.className = 'quiet-button';
    link.download = item.name || name;
    link.title=t(item.truncated ? '下载日志尾段' : '下载原件');
    link.setAttribute('aria-label',link.title);
    link.innerHTML=fileIcon('download')+'<span></span>';
    link.lastElementChild.textContent=link.title;
    actions.append(link);
    fileMessage(target,'正在读取文件…');
    try {
      if (thumbnail(item)) {
        target.dataset.kind='image';
        const image=document.createElement('img');
        image.alt=name;
        image.decoding='async';
        const scale=imageScale(image);
        actions.prepend(scale);
        image.onerror=()=>{scale.remove();error('无法预览此媒体。');};
        image.src=url;
        target.replaceChildren(image);
      } else if (/\.pdf$/i.test(name)) {
        const {showPdf} = await import('./file-preview-pdf.mjs');
        if (!signal.aborted) await showPdf(target,url,signal,()=>error('无法预览此 PDF。'));
      } else if (item.kind==='structure' && isStructureName(name) && (!item.size || item.size<=fileLimit)) {
        const frame=document.createElement('iframe');
        frame.title=t('结构查看器')+' · '+name;
        target.replaceChildren(frame);
        const bridge=createStructureBridge({frame,selectTab:()=>{},toast:error});
        signal.addEventListener('abort',()=>bridge.dispose(),{once:true});
        frame.src='/structures?embed=1';
        await bridge.open(name,options=>getFileBlob(download,options),{signal});
      } else {
        const data = await readExcerpt(url,signal);
        if (signal.aborted) return;
        if (!data) return fileMessage(target,'此文件格式没有文本预览。');
        if (/\.(md|markdown)$/i.test(name)) {
          const article = document.createElement('article');
          article.className = 'markdown';
          article.dataset.noI18n='';
          article.innerHTML=markdown(data.text);
          target.replaceChildren(article);
          if (data.truncated) {
            const notice=document.createElement('small');
            notice.textContent=t('仅预览前 256 KiB');
            target.prepend(notice);
          }
        } else {
          showFileText(target,name,data,signal);
          if (/\.(csv|tsv)$/i.test(name)) {
            target.querySelector('.file-preview-controls button:nth-child(2)')?.click();
            attachCurve(target,name,data,signal);
          }
        }
      }
    } catch (failure) { error(failure.message); }
  }
  return {preview,reset(){ dialog.close(); clear(); }};
}

export function projectMaterials({api,state,toast,markdown,current,locked,navigate,appendDraft,attach,collectionSettings}) {
  const viewer=materialViewer(markdown);
  let transferring;
  const page = createProjectSpace({api,toast,markdown,preview:viewer.preview,source,quote,upload,collectionSettings});
  function report(index) {
    const project=current();
    if (!project) return;
    const draft=draftReport(state.turns[index],state.sessionId);
    if (!draft) return toast(t('请先选取不超过 60000 字的报告内容。'));
    void page.open(project.id,draft);
  }

  async function source(item) {
    if (!item.session_id || locked()) return toast(t('对话正在处理请求，请稍后打开。'));
    await navigate(item);
    if (!item.run_id || item.plan_id || state.sessionId!==item.session_id) return;
    const node=$('conversation').querySelector('[data-generated-run="'+CSS.escape(item.run_id)+'"]')?.closest('.turn');
    node?.scrollIntoView({block:'start'});
  }

  async function quote(item,project) {
    if (locked()) return toast(t('对话正在处理请求，请稍后打开。'));
    const session = current()?.id===project.id ? state.sessionId :
      project.lead_id || item.session_id || project.sessions?.[0]?.id;
    if (!session) return toast(t('请先在本项目中打开一条对话。'));
    const account = state.accountVersion;
    if (session!==state.sessionId) await navigate({session_id:session});
    if (state.sessionId!==session || state.accountVersion!==account || current()?.id!==project.id) return;
    if (item.file_id) {
      attach({id:item.file_id,name:item.name,size:item.size,text_available:item.text_available});
      $('message-input').focus();
    } else appendDraft(reference(item));
  }

  function upload(project,dropped=null) {
    if (transferring) return page.notice(t('正在添加文件…'));
    const account=state.accountVersion;
    async function saveFiles(files) {
      if (!files.length || transferring || state.accountVersion!==account || !page.showing(project.id)) return;
      const controller=transferring=new AbortController();
      const failed=[];
      let received=0,duplicates=0;
      try {
        for (const file of files) {
          if (account!==state.accountVersion || controller.signal.aborted) return;
          try {
            if (file.size>fileLimit) throw Error(t('文件超过 128 MiB，请从项目目录查看。'));
            const result=await api('/api/projects/'+encodeURIComponent(project.id)+'/space/files',{
              method:'POST',headers:{'Content-Type':'application/octet-stream','X-File-Name':encodeURIComponent(file.name)},
              body:file,signal:controller.signal,
            });
            if (result.duplicate) duplicates++; else received++;
          } catch (error) { failed.push(file.name+' · '+t(error.message)); }
        }
        if (account!==state.accountVersion || controller.signal.aborted) return;
        if (page.showing(project.id)) await page.refresh();
        const parts=[t('已添加')+' '+received];
        if (duplicates) parts.push(t('已存在')+' '+duplicates);
        if (failed.length) parts.push(t('未添加')+' '+failed.length+' · '+failed[0]);
        if (page.showing(project.id)) page.notice(parts.join(' · '),Boolean(failed.length));
        else toast(project.name+' · '+parts.join(' · '));
      } finally { if (transferring===controller) transferring=null; }
    }
    if (dropped) return saveFiles(dropped);
    const input=document.createElement('input');
    input.type='file';
    input.multiple=true;
    input.onchange=()=>saveFiles(Array.from(input.files));
    input.click();
  }
  $('conversation').addEventListener('click',event=>{
    const button=event.target.closest('[data-collect-report]');
    if (button) report(Number(button.dataset.collectReport));
  });
  return {open:page.open,reset(){ transferring?.abort(); transferring=null; viewer.reset(); page.reset(); }};
}
