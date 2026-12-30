import {escapeHtml} from "../components/core.mjs";
import {icon} from "../components/icons.mjs";
import {t} from "../components/i18n.mjs";
import {batchSlot} from "../projects/continuation-notices.mjs";
import {isProjectEvent, messageBody, projectEventThread, threadReportBody, threadReportLink} from "../projects/project-view.mjs";
import {structureButton} from "../viewers/structure-links.mjs";
import {resultFigures} from "../viewers/result-figures.mjs";
import {contextFiles, renderFiles} from "../workspace/files/files.mjs";
import {activity, answerBox, answerFooter, capacityFooter, capacityNotice, liveAnswerFooter, restoreQuestion, visibleReference} from "./answer-ui.mjs";
import {guidanceRows} from "./chat-workspace.mjs";
import {groupMessages} from "./group-messages.mjs";

/** Keep persisted turns, queue receipts and unsent drafts distinct. */
export function createTurnView({state, markdown, questionCard, isFinal}) {
  function renderUser(text, context, files = [], structures = []) {
    const attachedFiles = files.length ? files : contextFiles(context);
    context = visibleReference(context);
    return `<div class="user-message"><div class="user-bubble"><span data-no-i18n>${escapeHtml(text)}</span>${renderFiles(attachedFiles)}${structures.map(s => structureButton("artifact",s.id,s.name+".extxyz",s.name)).join("")}${context && !attachedFiles.length ?
      `<details class="attached-reference"><summary>${icon("document")} ${t("附件与上下文")}</summary><pre>${escapeHtml(context)}</pre></details>` : ""}</div></div>`;
  }

  function artifactLinks(calls) {
    const links = new Map();
    for (const call of calls) {
      if (!call.success) continue;
      const r = call.result || {};
      if (call.name === "calculation_analyze" && r.analysis_id) {
        const base = "/api/automation/chat/" + encodeURIComponent(state.sessionId) + "/analyses/" + encodeURIComponent(r.analysis_id) + "/artifacts";
        links.set(r.analysis_id,resultFigures(base,r.files,r.name || "分析结果"));
      }
      const isStructure = ["build_structure","import_structure","calculation_import_result"].includes(call.name);
      const id = isStructure ? r.id : r.surface_structure_id || r.structure_id;
      if (id) links.set(id, structureButton("artifact",id,(r.name || "structure")+".extxyz",r.name || "输入结构"));
      if (r.finished_ok && r.output_structure && r.id) links.set(r.id,structureButton("job",r.id,"optimized.extxyz","优化结构"));
      if (/^calculation_(?:plan|prepare|preview|submit|job)/.test(call.name) && !isStructure) links.set("task",`<button type="button" class="plan-entry" data-task-panel>${icon('map')}<span>计算方案</span>${icon('chevron')}</button>`);
    }
    return [...links.values()].join(" ");
  }

  function turnAnswer(turn,index) {
    const ask = turn.calls.find(call=>call.name==="ask_user_question" && call.success && call.result?.status==="awaiting_user");
    const speeches = turn.groupMessages ? groupMessages(turn.groupMessages, markdown) : '';
    if (!ask) return speeches || answerBox(markdown.render(turn.answer));
    const active=!state.turns.slice(index+1).some(other=>!other.event) && !state.outbox.length && !state.pending;
    return speeches + questionCard(ask.result,active);
  }

  function eventAnswer(turn, index) {
    const project = isProjectEvent(turn.event);
    if (!project && !isFinal(turn.event)) return batchSlot(turn.event,index,state.sessionId);
    const threadId = projectEventThread(turn.event);
    const body = threadId ? threadReportBody(turn.answer, markdown)
      : turn.event.startsWith('project-message:') ? messageBody(turn.answer) : markdown.render(turn.answer);
    const figures = project ? '' : `<div data-plan-report="${escapeHtml(turn.event)}"></div>`;
    return `<article class="turn" data-turn-index="${index}"><div class="assistant-message"><div class="assistant-body">
      ${figures}${answerBox(body)}${threadId ? threadReportLink(threadId) : ''}${answerFooter(index)}
    </div></div></article>`;
  }

  function retryableReceipt(item) {
    return item?.status === 'failed' && item.retryable !== false &&
      typeof item.body?.message === 'string' && Boolean(item.body.message.trim()) &&
      (!item.session_id || item.session_id === state.sessionId) &&
      item.body.session_id === state.sessionId;
  }

  function renderTurn(turn, index) {
    if (turn.event) return eventAnswer(turn, index);
    const protectedSubmission = turn.calls.some(call => call.name === "calculation_submit_confirmed");
    const prompt = protectedSubmission ? turn.text.replace(/^确认提交预览 [0-9a-f-]{36}/i, "确认提交") : turn.text;
    const user = turn.background ? '' : renderUser(prompt, turn.context, turn.files, turn.structures);
    const guidance = guidanceRows({guidance:(turn.guidance || []).map(message => ({message,status:"delivered"}))});
    const running = turn.run?.status === "running";
    const process = activity({
      id:turn.run?.id || index,start:turn.run?.started_at,end:turn.run?.finished_at,
      calls:turn.calls,steps:turn.steps,running,deferred:!running,
    });
    const diagnostic = !turn.groupMessages?.length && capacityNotice(turn.answer);
    const actions = diagnostic ? capacityFooter(index, !turn.background && !protectedSubmission && prompt)
      : turn.answer ? answerFooter(index) : '';
    return `<article class="turn" data-turn-index="${index}">${user}${guidance}<div class="assistant-message">
      <div class="assistant-body">${process}${diagnostic || turnAnswer(turn,index)}${artifactLinks(turn.calls)}
      <div data-generated-run="${escapeHtml(turn.run?.id || "")}"></div>${actions}</div></div></article>`;
  }

  function renderReceipt(item) {
    const failed = ["failed", "uncertain"].includes(item.status);
    const running = item.status === "running";
    const label = failed ? item.error || "处理失败" : item.status === "queued" ? "等待上一条回复" : "";
    const prompt = item.body?.message ? renderUser(item.body.message, item.body.context || "") : "";
    const canRestore = failed && item.body?.message && item.steps?.some(step => step.type === "provider_error");
    const receipt = escapeHtml(item.id);
    const progress = activity({
      id:item.run_id || item.id, start:item.started_at || (running ? item.created_at : null),
      end:item.finished_at, calls:item.tools || [], steps:item.steps || [], running, draftRequest:item.id,
    });
    const partial = item.partial_group?.length ? groupMessages(item.partial_group, markdown)
      : item.partial_answer ? answerBox(markdown.render(item.partial_answer)) : "";
    const status = label ? `<div class="${failed ? "message-error" : "thinking-indicator"}">${escapeHtml(label)}</div>` : "";
    const recovery = canRestore ? `<footer class="message-actions">${restoreQuestion()}</footer>` : retryableReceipt(item)
      ? `<button class="retry-button" data-retry-request="${receipt}">重试这条消息</button>` : "";
    const edit = item.editable ? `<div class="queue-actions">
      <button type="button" data-queue-edit="${receipt}">修改</button>
      <button type="button" data-queue-withdraw="${receipt}">撤回</button></div>` : "";
    return `<article class="turn" data-receipt="${receipt}">${prompt}${guidanceRows(item)}
      <div class="assistant-message"><div class="assistant-body">${progress}<div data-live-group></div>${partial}${status}${recovery}${edit}${liveAnswerFooter(item.id)}</div></div></article>`;
  }

  function renderPending(pending) {
    const prompt = renderUser(pending.message, pending.context, pending.files, pending.structures);
    const body = pending.error
      ? `<div class="message-error">${escapeHtml(pending.error)}<br><button class="retry-button" id="retry-message">${icon("refresh")}重试这条消息</button></div>`
      : '<div class="thinking-indicator"><span></span><span></span><span></span>正在分析问题…</div>';
    return `<article class="turn">${prompt}<div class="assistant-message"><div class="assistant-body">${body}</div></div></article>`;
  }

  return {renderTurn, renderReceipt, renderPending, retryableReceipt};
}
