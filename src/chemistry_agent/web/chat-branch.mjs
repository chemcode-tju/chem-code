import {createMarkdownRenderer,escapeHtml as esc} from './core.mjs';
import {fileIcon as icon} from './file-actions.mjs';
import {t} from './i18n.mjs';

const route=id=>'/sessions/'+encodeURIComponent(id)+'/branches';
const post=body=>({method:'POST',body:JSON.stringify(body)});
const label=raw=>esc(t(raw));
const data=text=>`<span data-no-i18n>${esc(text)}</span>`;

export function canBranch(turn) {
  return Boolean(turn && !turn.event && !turn.background && !turn.live &&
    (!turn.run || turn.run.status==='completed') && typeof turn.answer==='string' && turn.answer.trim() &&
    Number.isSafeInteger(turn.userThrough) && turn.userThrough>0 &&
    Number.isSafeInteger(turn.answerThrough) && turn.answerThrough>turn.userThrough);
}

function heading(title) {
  return `<header><h2 id="branch-heading">${icon('git-branch')}${label(title)}</h2>
    <button type="button" class="icon-button toolbar-button" data-branch-close
      title="${label('关闭')}" aria-label="${label('关闭')}">${icon('close')}</button></header>`;
}

function previewRows(turns) {
  return turns.map(({question},index)=>`<details data-branch-turn="${index}" ${index===turns.length-1?'open':''}>
    <summary>${icon('chevron')}<span>${index+1}</span>${data(question)}</summary>
    <section></section>
  </details>`).reverse().join('');
}

/** Keep original text reviewable and all preview links inert. Render only opened exchanges. */
function showAnswer(detail,turns,markdown) {
  const section=detail.querySelector('section');
  if (!detail.open || section.childElementCount) return;
  const {answer}=turns[Number(detail.dataset.branchTurn)];
  section.innerHTML=`<div class="branch-answer-heading"><h3>${label('回答')}</h3></div>
    <p class="branch-raw" data-no-i18n>${esc(answer)}</p>`;
  if (!markdown) return;
  const article=document.createElement('div');
  article.className='markdown';
  article.dataset.noI18n='';
  article.innerHTML=markdown.render(answer);
  if (!article.querySelector(':not(p,br)')) return;
  for (const link of article.querySelectorAll('a,.local-file-reference'))
    link.replaceWith(document.createTextNode(link.textContent));
  const raw=section.querySelector('.branch-raw');
  const button=document.createElement('button');
  button.type='button';
  button.className='quiet-button';
  button.innerHTML=icon('file-code')+label('原始文本');
  button.setAttribute('aria-pressed','false');
  button.onclick=()=>{
    article.hidden=!article.hidden;
    raw.hidden=!article.hidden;
    button.setAttribute('aria-pressed',String(article.hidden));
  };
  raw.hidden=true;
  section.firstElementChild.append(button);
  section.append(article);
}

function previewForm(view) {
  const agent={builtin:'Chem Agent',codex:'Codex',antigravity:'Antigravity'}[view.backend];
  const notes=[];
  if (view.references) notes.push('已略过附件、引用中的文件内容和操作参数。');
  if (view.skipped) notes.push('已略过后台通知与未配对的消息。');
  if (view.links) notes.push('本机文件链接已移除。');
  if (view.native_trimmed) notes.push('较长的历史保留在分支中，首轮会直接提供最近的内容。');
  return heading('创建对话分支')+`<form>
    <div class="branch-form-body">
      <label for="branch-name">${label('分支名称')}</label>
      <input id="branch-name" type="text" required maxlength="200" autocomplete="off" data-no-i18n>
      <p class="branch-origin">${label('原对话')} · ${data(view.source_title)}</p>
      <p class="branch-agent">${icon('laptop')}${label('本机')} · ${data(agent)} · ${data(view.model || t('默认模型'))}</p>
      <p>${label('独立目录，用户审批。不会继承项目、作业、工具记录或授权。')}</p>
      <h3>${label('将复制的对话')} <span>${view.turns.length}</span></h3>
      ${notes.length?`<p>${notes.map(label).join(' ')}</p>`:''}
      <div class="branch-turns">${previewRows(view.turns)}</div>
    </div>
    <p role="alert" hidden></p>
    <footer>
      <span>${label('发出新消息后才调用模型。')}</span>
      <button type="button" data-branch-close class="quiet-button">${label('取消')}</button>
      <button type="submit" class="primary">${icon('git-branch')}${label('创建并打开分支')}</button>
    </footer>
  </form>`;
}

function familyRows(family) {
  const groups=[['原对话',family.source?[family.source]:[]],['同源分支',family.siblings],['从本对话创建',family.children]];
  return heading('对话分支')+`<div class="branch-form-body branch-family">${groups.map(([title,rows])=>
    !rows.length?'':`<h3>${label(title)} <span>${rows.length}</span></h3>${rows.map(row=>
      `<button type="button" data-branch-go="${esc(row.id)}" class="quiet-button">
        ${icon(row===family.source?'chat':'git-branch')}${data(row.title)}${icon('chevron')}</button>`).join('')}`
  ).join('')}</div>`;
}

/** Resolve persisted message numbers, never rendered text or a paginated run index. */
export function createChatBranches({api,state,toast,open,refresh,focus,locked}) {
  const root=document.getElementById('conversation');
  let markdown;
  const dialog=document.createElement('dialog');
  dialog.id='chat-branch';
  dialog.setAttribute('aria-labelledby','branch-heading');
  document.body.append(dialog);
  let scope='',family,review,pending,saving,attempt,loading;
  const current=()=>state.sessionId ? JSON.stringify([state.accountVersion,state.navigation,state.sessionId]) : '';
  const busy=()=>state.busy || state.loading || state.recovering || locked?.();
  const errorText=error=>t(error?.message || '请求未能完成，请稍后重试。');

  function clearDialog() {
    review=null;
    pending?.abort();
    pending=null;
    dialog.replaceChildren();
    dialog.removeAttribute('aria-busy');
  }

  function close() {
    dialog.close();
    clearDialog();
  }

  function reset() {
    close();
    loading?.abort();
    saving?.abort();
    loading=saving=attempt=family=null;
    scope='';
    root.querySelectorAll('.branch-links').forEach(node=>node.remove());
  }

  function controls() {
    const map=new Map();
    for (const button of root.querySelectorAll('[data-chat-branch]')) {
      const turn=state.turns[Number(button.dataset.chatBranch)];
      button.hidden=!state.health?.chat_branches || !canBranch(turn);
      if (!button.hidden) map.set(turn.answerThrough,button);
    }
    return map;
  }

  function links() {
    const map=controls();
    const rows=new Map();
    const group=through=>{
      if (!rows.has(through)) rows.set(through,[]);
      return rows.get(through);
    };
    if (family.source) group(family.copied).push(
      `<button type="button" class="quiet-button" data-branch-go="${esc(family.source.id)}"
        title="${label('返回原回答')}">${icon('chevron-left')}${label('返回原回答')} · ${data(family.source.title)}</button>`);
    else if (family.source_unavailable) group(family.copied).push(
      `<span>${label('原对话已不可用。')}</span>`);
    const list=(title,count)=>`<button type="button" class="quiet-button" data-branch-family aria-haspopup="dialog">
      ${icon('git-branch')}${label(title)} <span>${count}</span>${icon('chevron')}</button>`;
    if (family.siblings.length) group(family.copied).push(list('同源分支',family.siblings.length));
    const bySource=new Map();
    for (const child of family.children) bySource.set(child.through,(bySource.get(child.through)||0)+1);
    for (const [through,count] of bySource) group(through).push(list('对话分支',count));
    const scroll=document.getElementById('chat-scroll');
    const pinned=scroll && scroll.scrollHeight-scroll.scrollTop-scroll.clientHeight<48;
    for (const [through,actions] of rows) {
      const footer=map.get(through)?.closest('.message-actions');
      if (!footer || footer.nextElementSibling?.classList.contains('branch-links')) continue;
      footer.insertAdjacentHTML('afterend',`<nav class="branch-links" aria-label="${label('对话分支')}">${actions.join('')}</nav>`);
    }
    if (pinned) scroll.scrollTop=scroll.scrollHeight;
  }

  function render() {
    const key=current();
    if (scope!==key) {
      reset();
      scope=key;
    }
    if (!scope || state.loading || state.recovering || !state.health?.chat_branches) {
      root.querySelectorAll('.branch-links').forEach(node=>node.remove());
      controls();
      return;
    }
    if (family) return links();
    if (!controls().size || loading) return;
    const controller=loading=new AbortController();
    api(route(state.sessionId),{signal:controller.signal}).then(result=>{
      if (key!==current() || loading!==controller || !result) return;
      family=result;
      links();
    }).catch(()=>{}).finally(()=>{if (loading===controller) loading=null;});
  }

  async function navigate(id) {
    const item=[family?.source,...(family?.children || []),...(family?.siblings || [])].find(row=>row?.id===id);
    if (!item || scope!==current()) return;
    if (busy()) return toast(t('对话正在处理请求，请稍后打开。'));
    close();
    try { await open(id,item===family.source?item.through:undefined); }
    catch (error) { toast(errorText(error)); }
  }

  function failed(message,retry=false) {
    const issue=dialog.querySelector('[role=alert]');
    issue.textContent=message;
    issue.hidden=false;
    if (retry) {
      const reload=document.createElement('button');
      reload.type='button';
      reload.className='quiet-button';
      reload.dataset.branchReview='';
      reload.textContent=t('重新预览');
      issue.append(reload);
    }
    issue.tabIndex=-1;
    issue.focus({preventScroll:true});
  }

  async function preview(turn,previousTitle) {
    if (!canBranch(turn) || scope!==current() || !state.health?.chat_branches) return;
    if (busy() || saving) return toast(t('对话正在处理请求，请稍后打开。'));
    clearDialog();
    const key=scope, controller=pending=new AbortController();
    review={turn,previousTitle};
    dialog.innerHTML=heading('创建对话分支')+`<p role="alert">${label('正在读取对话…')}</p>`;
    if (!dialog.open) dialog.showModal();
    try {
      const view=await api(route(state.sessionId)+'/preview',{
        ...post({through:turn.answerThrough,answer:turn.answer}),signal:controller.signal,
      });
      if (key!==current() || controller!==pending) return;
      review.view=view;
      dialog.innerHTML=previewForm(view);
      if (globalThis.markdownit) markdown??=createMarkdownRenderer(globalThis.markdownit);
      showAnswer(dialog.querySelector('details[open]'),view.turns,markdown);
      const input=dialog.querySelector('input');
      input.value=previousTitle ?? (t('分支')+' · '+view.source_title).slice(0,200);
      input.focus({preventScroll:true});
      input.select();
    } catch (error) {
      if (key===current() && controller===pending) failed(errorText(error),true);
    } finally {
      if (controller===pending) pending=null;
    }
  }

  async function create() {
    if (!review?.view || pending || saving || scope!==current()) return;
    const form=dialog.querySelector('form');
    const input=form.querySelector('input'), title=input.value.trim();
    if (!title) return input.focus();
    if (busy()) return failed(t('对话正在处理请求，请稍后打开。'));
    const {turn,view}=review, key=scope;
    const body={through:turn.answerThrough,revision:view.revision,title};
    // A lost HTTP response must not create a second branch on manual retry.
    const identity=JSON.stringify([state.sessionId,body]);
    if (attempt?.identity!==identity) attempt={identity,id:crypto.randomUUID()};
    // Dismissing the form after confirmation shouldn't abort an already sent
    // write. Let it refresh the sidebar without redirecting a user who left.
    const controller=saving=new AbortController();
    const submit=form.querySelector('[type=submit]');
    const dismiss=form.querySelector('[data-branch-close]');
    dismiss.textContent=t('关闭');
    dialog.setAttribute('aria-busy','true');
    form.querySelector('[role=alert]').hidden=true;
    input.readOnly=submit.disabled=true;
    try {
      const created=await api(route(state.sessionId),{
        ...post({...body,request_id:attempt.id}),signal:controller.signal,
      });
      if (key!==current() || controller!==saving) return;
      const enter=dialog.open && review?.view===view;
      attempt=null;
      if (enter) close();
      loading?.abort();
      loading=null;
      family=null;
      root.querySelectorAll('.branch-links').forEach(node=>node.remove());
      render();
      try { await refresh(); } catch (error) { toast(errorText(error)); }
      if (key!==current()) return;
      if (!enter || busy() || dialog.open) return toast(t('已创建对话分支。'));
      await open(created.id);
      if (state.sessionId===created.id) focus?.();
    } catch (error) {
      if (key!==current() || controller!==saving) return;
      if (!dialog.open || review?.view!==view) return toast(errorText(error));
      const stale=error.status===409;
      failed(errorText(error),stale);
      dismiss.textContent=t('取消');
      input.readOnly=false;
      submit.disabled=stale;
      dialog.removeAttribute('aria-busy');
    } finally {
      if (controller===saving) saving=null;
    }
  }

  root.addEventListener('click',event=>{
    const button=event.target.closest('button');
    if (!button || button.hidden || !state.health?.chat_branches || scope!==current()) return;
    if (button.hasAttribute('data-chat-branch')) void preview(state.turns[Number(button.dataset.chatBranch)]);
    if (button.hasAttribute('data-branch-go')) void navigate(button.dataset.branchGo);
    if (button.hasAttribute('data-branch-family') && family) {
      dialog.innerHTML=familyRows(family);
      dialog.showModal();
    }
  });
  dialog.addEventListener('submit',event=>{event.preventDefault();void create();});
  dialog.addEventListener('toggle',event=>{
    if (review?.view && event.target.matches('details[data-branch-turn]'))
      showAnswer(event.target,review.view.turns,markdown);
  },true);
  dialog.addEventListener('click',event=>{
    const button=event.target.closest('button');
    if (!button) return;
    if (button.hasAttribute('data-branch-close')) close();
    else if (button.hasAttribute('data-branch-go')) void navigate(button.dataset.branchGo);
    else if (button.hasAttribute('data-branch-review') && review)
      void preview(review.turn,dialog.querySelector('input')?.value ?? review.previousTitle);
  });
  dialog.addEventListener('close',()=>{if (!dialog.open) clearDialog();});

  return {render,reset};
}
