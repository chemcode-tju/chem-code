/** Scroll and search focus belong to a conversation, not to a particular DOM render. */
export function createChatViewport({state, root, viewport}) {
  const positions = new Map();
  let located = null;
  let timer;

  function nearBottom() {
    return viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 48;
  }

  function remember() {
    if (!state.sessionId || state.loading || state.recovering || !viewport.clientHeight) return;
    // A conversation at the end follows new answers received while away.
    positions.set(state.sessionId, nearBottom() ? null : viewport.scrollTop);
  }

  function resume() {
    if (state.sessionId && !state.loading && !state.recovering) {
      viewport.scrollTop = positions.get(state.sessionId) ?? viewport.scrollHeight;
    }
  }

  function messageTarget(through) {
    const index = state.turns.findIndex(turn => turn.userThrough === through || turn.answerThrough === through);
    if (index < 0) return null;
    const article = root.querySelector(`[data-turn-index="${index}"],[data-batch-index="${index}"]`);
    if (!article || article.hidden) return null;
    const prompt = state.turns[index].userThrough === through;
    const body = prompt ? article.querySelector(".user-bubble")
      : article.querySelector(".answer-output:not(.activity-draft),.capacity-notice") || article.querySelector(".assistant-body");
    return body || article;
  }

  function mark(target, focus) {
    target.tabIndex = -1;
    target.classList.add("located-message");
    if (focus) target.focus({preventScroll:true});
  }

  function clearMark() {
    clearTimeout(timer);
    located = null;
    root.querySelector(".located-message")?.classList.remove("located-message");
  }

  function locate(through) {
    const target = messageTarget(through);
    if (!target) return false;
    clearMark();
    located = {through, session:state.sessionId, navigation:state.navigation};
    mark(target, true);
    target.scrollIntoView({block:target.offsetHeight > viewport.clientHeight * .72 ? "start" : "center"});
    timer = setTimeout(clearMark, 2200);
    return true;
  }

  // Resolve the message again after an activity update without retaining detached nodes.
  function beforeRender() {
    const keep = located && located.session === state.sessionId && located.navigation === state.navigation;
    const marked = keep && root.querySelector(".located-message");
    const focus = marked && marked === document.activeElement;
    const y = marked && marked.getBoundingClientRect().top;
    const through = marked && located.through;
    const top = nearBottom() ? null : viewport.scrollTop;
    return () => {
      const replacement = through && messageTarget(through);
      if (replacement) {
        mark(replacement, focus);
        viewport.scrollTop += replacement.getBoundingClientRect().top - y;
      } else {
        viewport.scrollTop = top ?? viewport.scrollHeight;
      }
    };
  }

  function reset() {
    clearMark();
    positions.clear();
  }
  return {remember, resume, locate, beforeRender, nearBottom, reset};
}
