import {answerBox} from '../chat/answer-ui.mjs';
import {escapeHtml as esc} from '../components/core.mjs';
import {t} from '../components/i18n.mjs';
import {batchLabel} from './continuation-view.mjs';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const prefix='continuation:';

/** A plain answer, a project message and an individual job can all mention a batch. Only its receipt links it. */
export function batchEvents(snapshot,project,session) {
  const events=new Map();
  if (!session || !project?.id || project.lead_id!==session || !snapshot?.batches?.length ||
      !snapshot.projects?.some(row=>row.id===project.id && row.lead_id===session)) return events;
  for (const row of snapshot.batches) {
    if (row.project_id!==project.id || !uuid.test(row.id) || !uuid.test(row.request_id)) continue;
    const key=prefix+row.request_id;
    // Never choose between two batches claiming the same notification.
    events.set(key,events.has(key) ? null : row);
  }
  return events;
}

export function batchSlot(event,index,session) {
  if (!event.startsWith(prefix) || !uuid.test(event.slice(prefix.length))) return '';
  return `<article class="turn" data-batch-event="${esc(event)}" data-batch-session="${esc(session)}" data-batch-index="${index}" hidden></article>`;
}

function link(action,icon,label,hint=label) {
  return `<button type="button" class="quiet-button" data-batch-open="${action}" aria-haspopup="dialog"
      title="${esc(t(hint))}" aria-label="${esc(t(hint))}">
    <svg class="icon" aria-hidden="true"><use href="/assets/design/ui-icons.svg#i-${icon}"/></svg>${t(label)}</button>`;
}

/** Chat history and the monitoring snapshot arrive independently. Patch just the matching notifications. */
export function createBatchNotices({root,scroll,chat,markdown,open,history}) {
  let snapshot=null;
  function sync(next) {
    const slots=root.querySelectorAll(':scope > [data-batch-event]');
    if (next!==undefined) {
      snapshot=next;
      if (!slots.length) return;
    }
    const {session,project,turns}=chat();
    const events=batchEvents(snapshot,project,session);
    const shown=new Set();
    const pinned=scroll.scrollHeight-scroll.clientHeight-scroll.scrollTop<48;
    for (const slot of slots) {
      const {batchEvent:key,batchSession,batchIndex}=slot.dataset;
      const turn=turns[batchIndex];
      const row=batchSession===session && turn?.event===key && events.get(key);
      if (!row) {
        slot.hidden=true;
        delete slot.dataset.batchState;
        if (slot.childNodes.length) slot.replaceChildren();
        continue;
      }
      shown.add(key);
      const signature=JSON.stringify([row.id,row.status,row.report_id]);
      if (slot.dataset.batchState===signature) continue;
      slot.dataset.batchState=signature;
      slot.hidden=false;
      const focused=slot.contains(document.activeElement) && document.activeElement.dataset.batchOpen;
      // Only receipt-backed notices use this generated footer. Keep the original in history and exports.
      const notice=turn.answer.replace(/\r?\n\r?\n本批共用一次主对话接续。\s*$/,'');
      slot.innerHTML=`<div class="assistant-message"><div class="assistant-body">
        ${answerBox(markdown.render(notice))}
        <div class="project-report-actions batch-actions">
          ${row.report_id ? link('report','book-open','批次报告','查看批次报告') : ''}
          ${link('materials','files','本批资料')}
          ${row.report_id ? '' : `<span class="continuation-note">${esc(batchLabel(row.status))}</span>`}
        </div>
      </div></div>`;
      if (focused) slot.querySelector(`[data-batch-open="${focused}"]`)?.focus({preventScroll:true});
    }
    history(shown);
    if (pinned && shown.size) scroll.scrollTop=scroll.scrollHeight;
  }

  root.addEventListener('click',event=>{
    const button=event.target.closest('.batch-actions [data-batch-open]');
    const slot=button?.closest('[data-batch-event]');
    if (!slot || slot.parentElement!==root || slot.hidden) return;
    const {session,project,turns}=chat();
    const {batchEvent:key,batchSession,batchIndex}=slot.dataset;
    if (batchSession!==session || turns[batchIndex]?.event!==key) return;
    const row=batchEvents(snapshot,project,session).get(key);
    if (!row) return;
    const target={key:row.id,host:row.host,job_id:row.title};
    if (button.dataset.batchOpen==='report') target.report_id=row.report_id;
    void open(project.id,target);
  });
  return {sync};
}
