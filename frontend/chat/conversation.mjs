import {t} from "../components/i18n.mjs";
import {activityOpen, activitySteps, initAnswerControls, initDeferredActivities, capacityNotice} from "./answer-ui.mjs";
import {guidanceRows} from "./chat-workspace.mjs";
import {addressDraft, groupMessages} from "./group-messages.mjs";
import {liveAnswer} from "./live-answer.mjs";
import {createTurnView} from "./turn-view.mjs";
import {userQuestions} from "./user-questions.mjs";
import {createChatViewport} from "./viewport.mjs";

const $ = id => document.getElementById(id);

function restoreGuidance(root, state) {
  for (const receipt of state.receipts || []) {
    if (receipt.session_id !== state.sessionId || receipt.status !== "completed" || !receipt.guidance?.length) continue;
    const target = root.querySelector(`[data-generated-run="${CSS.escape(receipt.run_id || "")}"]`);
    if (!target) continue;
    const delivered = state.turns.find(turn => turn.run?.id === receipt.run_id)?.guidance;
    const guidance = receipt.guidance.filter(note =>
      !["included", "delivered"].includes(note.status) || !delivered?.includes(note.message));
    target.insertAdjacentHTML("beforebegin", guidanceRows({...receipt, guidance}));
  }
}

/** Own the displayed history, pending requests and single live answer subscription. */
export function createConversationView({
  api, state, markdown, toast, sync, appendDraft, roster, isFinal, onTurns, onMessages, onRender,
}) {
  const root = $("conversation");
  const viewport = $("chat-scroll");
  const scroll = createChatViewport({state, root, viewport});
  const questionCard = userQuestions({root, session:() => state.sessionId, api, sync, toast});
  const {renderTurn, renderReceipt, renderPending, retryableReceipt} = createTurnView({
    state, markdown, questionCard, isFinal,
  });
  initAnswerControls({root:document.body, answer:i => state.turns[i]?.answer, toast});
  initDeferredActivities({root, resolve:id => state.turns.find((turn,index) => String(turn.run?.id || index) === id)});

  function updateMentions(container = root) {
    const members = roster();
    for (const button of container.querySelectorAll("[data-mention-member]")) {
      const matches = members.filter(member => member.name.toLowerCase() === button.dataset.memberName.toLowerCase());
      button.hidden = state.metadataLoading || matches.length !== 1 || matches[0].id !== button.dataset.mentionMember;
    }
  }

  root.addEventListener("click", event => {
    if (event.target.closest("[data-restore-question]")) {
      const article = event.target.closest(".turn");
      const question = article.dataset.receipt
        ? state.outbox.find(item => item.id === article.dataset.receipt)?.body?.message
        : state.turns[Number(article.dataset.turnIndex)]?.text;
      if (question) appendDraft(question);
      return;
    }
    const button = event.target.closest("[data-mention-member]");
    if (!button || button.hidden) return;
    const input = $("message-input");
    input.value = addressDraft(input.value, button.dataset.memberName, roster());
    input.dispatchEvent(new Event("input", {bubbles:true}));
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  });

  const renderPartial = text => markdown.renderPartial?.(text) ?? markdown.render(text);

  function liveGroup(feed, group, text) {
    if (feed.messages !== group) {
      feed.messages = group;
      feed.groupPrefixLength = group.map(speech => "### " + speech.name + "\n\n" + speech.answer).join("\n\n").length;
      feed.innerHTML = groupMessages(group, markdown);
      updateMentions(feed);
    }
    const current = text.slice(feed.groupPrefixLength);
    const body = feed.lastElementChild?.querySelector(".markdown");
    if (body && body.dataset.draft !== current) {
      body.dataset.draft = current;
      body.innerHTML = renderPartial(current);
    }
  }

  function liveFrame(request, text, steps, group) {
    const el = root.querySelector(`[data-live-request="${CSS.escape(request)}"]`);
    if (!el) return;
    const pinned = scroll.nearBottom();
    const activity = el.closest("[data-activity]");
    const stepList = activity.querySelector("[data-activity-steps]");
    if (steps && activity.dataset.steps !== JSON.stringify(steps)) {
      activity.dataset.steps = JSON.stringify(steps);
      stepList.innerHTML = activitySteps(steps);
    }
    if (group?.length) {
      liveGroup(activity.parentElement.querySelector("[data-live-group]"), group, text);
      el.dataset.preview = text;
    } else if (el.dataset.preview !== text) {
      el.dataset.preview = text;
      const expanded = el.querySelector(".capacity-notice")?.open;
      el.innerHTML = text ? capacityNotice(text, true) || renderPartial(text) : "";
      if (expanded) el.querySelector(".capacity-notice")?.setAttribute("open", "");
    }
    el.parentElement.hidden = !text || Boolean(group?.length);
    const footer = el.closest(".assistant-body")?.querySelector(`[data-live-footer="${CSS.escape(request)}"]`);
    if (footer) footer.hidden = !text;
    activity.querySelector("[data-activity-placeholder]").hidden = Boolean(text || stepList.childElementCount);
    if (pinned) viewport.scrollTop = viewport.scrollHeight;
  }

  const streamed = liveAnswer({render:liveFrame, settle:sync});

  function render({restore = false} = {}) {
    const hasConversation = state.recovering || state.turns.length > 0 || state.pending !== null || state.outbox.length > 0;
    const welcome = $("welcome");
    welcome.hidden = hasConversation || state.loading;
    viewport.closest(".main-panel").classList.toggle("new-session", !welcome.hidden);
    root.hidden = !hasConversation && !state.loading;
    if (state.loading || state.recovering) {
      streamed.close();
      const label = state.recovering ? "正在重新连接这段对话…" : "正在打开这段研究对话…";
      root.innerHTML = `<div class="thinking-indicator">${t(label)}</div>`;
      onRender();
      return;
    }
    const position = restore ? scroll.resume : scroll.beforeRender();
    const expanded = new Map([...root.querySelectorAll("[data-activity]")].map(el =>
      [el.dataset.activity, {open:el.open, running:el.dataset.running === "true"}]));
    root.innerHTML = state.turns.map(renderTurn).join("");
    onTurns();
    restoreGuidance(root, state);
    if (state.outbox.length) root.insertAdjacentHTML("beforeend", state.outbox.map(renderReceipt).join(""));
    for (const el of root.querySelectorAll("[data-activity]")) {
      el.open = activityOpen(el.dataset.running === "true", expanded.get(el.dataset.activity));
    }
    const active = state.outbox.find(item => item.status === "running") || state.outbox.find(item => item.status === "queued");
    streamed.follow(state.sessionId, active?.id);
    if (state.pending) root.insertAdjacentHTML("beforeend", renderPending(state.pending));
    onMessages(root);
    position();
    onRender();
  }

  function reset() {
    streamed.close();
    scroll.reset();
    root.replaceChildren();
  }
  return {render, scroll, updateMentions, retryableReceipt, reset};
}
