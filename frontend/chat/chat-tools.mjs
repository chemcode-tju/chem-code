import {t} from "../components/i18n.mjs";
import {createCascadeMenu} from "../components/agent-menu.mjs";
import {fileIcon as icon} from "../workspace/files/file-actions.mjs";
import {endpoint,glyph,label,feedback} from "./chat-toolkit.mjs";
import {mountSearch} from "./chat-search.mjs";
import {mountPrompts} from "./chat-prompts.mjs";
import {mountMarks,quotation} from "./chat-marks.mjs";
import {mountExport} from "./chat-export.mjs";

const $=id=>document.getElementById(id);
const tools=[
  ["search","搜索对话","find",mountSearch],
  ["prompts","常用提示词","clipboard-list",mountPrompts],
  ["marks","研究摘录","bookmark",mountMarks],
  ["export","导出对话","download",mountExport],
];

export function withDraft(value,text,range) {
  // Only replace the explicit // abbreviation if the original draft is still intact.
  if (range && range.value===value && value.slice(range.start,range.end).startsWith("//"))
    return value.slice(0,range.start)+text+value.slice(range.end);
  return value+(value && !value.endsWith("\n\n")?"\n\n":"")+text;
}

export function canMark(turn) {
  return Boolean(Number.isSafeInteger(turn?.answerThrough) && turn.answerThrough>0 && turn.answer?.trim() &&
    (!turn.event || /^(project|project-review|project-message|plan|continuation):/.test(turn.event)));
}

export function createChatTools({api,state,toast,go,projects,activate,commands,closeMenu,markdown,branches,materials}) {
  const field=$("message-input"),conversation=$("conversation");
  const dialog=document.createElement("dialog");
  dialog.id="chat-tools-dialog";
  dialog.setAttribute("aria-label",t("对话工具"));
  document.body.append(dialog);
  let generation=0,validator=null,dispose=null,active="",marksVersion=0,marksKey="",marks=new Set();
  const supported=()=>Boolean(state.health?.chat_tools && (!state.auth.enabled || state.auth.user));
  const guard=(...args)=>{
    if (args.length) {validator=args[0];return;}
    return !validator || validator();
  };
  function cleanup() {
    generation++;
    dispose?.();dispose=validator=null;
    active="";
    dialog.replaceChildren();
  }
  function close(force=false) {
    if (!force && !guard()) return false;
    if (dialog.open) dialog.close();
    cleanup();
    return true;
  }
  dialog.addEventListener("cancel",event=>{event.preventDefault();close();});
  dialog.addEventListener("close",()=>{if (!dialog.open && active) cleanup();});
  dialog.addEventListener("click",event=>{
    const button=event.target.closest("button");
    if (button?.hasAttribute("data-tool-close")) close();
    if (button?.dataset.toolTab && button.dataset.toolTab!==active) open(button.dataset.toolTab);
  });
  function insertText(text,range) {
    const updated=withDraft(field.value,text,range);
    const message=state.loading || field.disabled ? "对话正在处理请求，请稍后打开。" :
      updated.length>field.maxLength ? "草稿过长，请缩短选区。" : "";
    if (message) {
      if (dialog.open) feedback(dialog,new Error(message));
      else toast(t(message));
      return;
    }
    const position=range && range.value===field.value ? range.start+text.length : updated.length;
    close(true);
    activate();
    field.value=updated;
    field.dispatchEvent(new Event("input",{bubbles:true}));
    field.focus();
    field.setSelectionRange(position,position);
    field.scrollTop=field.scrollHeight;
  }

  function open(key,options={}) {
    if (!supported() || !guard()) return;
    if (!dialog.open && document.querySelector("dialog[open]")) return;
    closeMenu();
    cleanup();
    active=key;
    const account=state.accountVersion, token=generation, session=state.sessionId, navigation=state.navigation;
    const valid=()=>token===generation && state.accountVersion===account && dialog.open;
    const header=tools.map(([name,text,symbol])=>`<button type="button" class="quiet-button"
      data-tool-tab="${name}" aria-pressed="${key===name}" aria-label="${label(text)}"
      title="${label(text)}">${icon(symbol)}<span>${label(text)}</span></button>`).join("");
    dialog.innerHTML=`<header><div role="group" aria-label="${label("对话工具")}">${header}</div>
      ${glyph("data-tool-close","close","关闭")}</header><div class="tool-panel"></div>`;
    const panel=dialog.querySelector(".tool-panel");
    const sameTarget=()=>session===state.sessionId && navigation===state.navigation;
    if (!dialog.open) dialog.showModal();
    const context={
      panel,api,state,toast,valid,go,guard,close,markdown,dispose:fn=>dispose=fn,
      project:projects.current?.name || "",projects:projects.choices,
      title:$("conversation-title").textContent, draft:()=>sameTarget()?field.value:"",
      insert(text,range) {
        if (!valid()) return;
        if (!sameTarget()) {
          feedback(panel,new Error("对话已切换，请重新打开。"));
          return;
        }
        insertText(text,range);
      },
      commands:commands(),
      syncMarks:()=>sync(true),
    };
    tools.find(([name])=>name===key)[3](context,options);
  }

  function markAction(turn) {
    if (!supported() || !state.sessionId || !canMark(turn)) return null;
    const saved = marks.has(turn.answerThrough);
    return {
      label:t(saved ? "编辑摘录" : "保存摘录"), icon:saved ? "bookmark-check" : "bookmark",
      action:()=>open("marks", {turn}),
    };
  }
  // All completed answers share one menu. Never reuse a turn index across a
  // re-render or project change, even when the next conversation has the same length.
  const answerMenu = createCascadeMenu(conversation, "answer-menu", "start");
  function more(control) {
    if (control.getAttribute("aria-expanded")==="true") return answerMenu.close(true);
    const index=Number(control.closest("[data-answer-index]")?.dataset.answerIndex);
    const turn=state.turns[index], session=state.sessionId, project=projects.current?.id;
    if (!turn || !session) return;
    const actions=[
      markAction(turn),
      branches.available(turn) && {label:t("从这里分支"),icon:"git-branch",action:()=>branches.preview(turn)},
      project && {label:t("存为项目报告"),icon:"save",action:()=>materials.report(index)},
    ].filter(Boolean);
    if (!actions.length) return;
    answerMenu.open(t("更多操作"),actions.map(({label,icon,action})=>({
      label,icon,command:true,
      action:()=>{
        answerMenu.close(true);
        if (!control.isConnected || state.turns[index]!==turn ||
            state.sessionId!==session || project!==projects.current?.id) return;
        void action();
      },
    })),control);
  }
  function paint() {
    const ready = supported() && state.sessionId;
    for (const footer of conversation.querySelectorAll("[data-answer-index]")) {
      const turn = state.turns[Number(footer.dataset.answerIndex)];
      footer.querySelector("[data-chat-quote]").hidden = !ready || !turn?.answerThrough;
      footer.toggleAttribute("data-marked", Boolean(ready && marks.has(turn?.answerThrough)));
      footer.toggleAttribute("data-project-only", !(ready && canMark(turn)) && !branches.available(turn));
    }
  }
  function sync(force=false) {
    if (answerMenu.visible) answerMenu.reposition();
    const available=supported();
    for (const id of ["chat-search","marks-entry","prompt-upload"]) $(id).hidden=!available;
    const key=available && state.sessionId ? state.accountVersion+"/"+state.sessionId : "";
    if (key===marksKey && !force) {paint();return;}
    const request=++marksVersion;
    if (key!==marksKey) marks.clear();
    marksKey=key;
    paint();
    if (!key) return;
    void api(endpoint+"/marks?session="+encodeURIComponent(state.sessionId)).then(rows=>{
      if (request!==marksVersion) return;
      marks=new Set(rows.map(item=>item.through));
      paint();
    }).catch(()=>{ if (request===marksVersion) marksKey=""; });
  }

  conversation.addEventListener("click",event=>{
    const menuControl=event.target.closest("[data-answer-more]");
    if (menuControl) return more(menuControl);
    const control=event.target.closest("[data-chat-quote]");
    if (!control || control.hidden || !supported()) return;
    const turn=state.turns[Number(control.dataset.chatQuote)];
    if (!turn?.answerThrough) return;
    const range=window.getSelection();
    const answer=control.closest(".assistant-body")?.querySelector(".answer-output");
    const selected=answer?.contains(range?.anchorNode) && answer?.contains(range?.focusNode) ? range.toString().trim() : "";
    insertText(quotation(selected || turn.answer));
  });
  $("chat-search").onclick=()=>open("search");
  $("marks-entry").onclick=()=>open("marks");
  $("prompt-upload").onclick=()=>open("prompts");
  field.addEventListener("keydown",event=>{
    if (!supported() || event.key!=="Tab" || event.shiftKey || event.isComposing ||
        field.selectionEnd!==field.selectionStart || event.altKey || event.metaKey || event.ctrlKey) return;
    const end=field.selectionStart, short=field.value.slice(0,end).match(/(?:^|\n)(\/\/([^\n/]{0,80}))$/u);
    if (!short) return;
    event.preventDefault();
    open("prompts",{query:short[2],source:{value:field.value,start:end-short[1].length,end}});
  });
  window.addEventListener("languagechange",()=>{dialog.setAttribute("aria-label",t("对话工具"));paint();});
  window.addEventListener("focus",()=>{if (state.sessionId && supported()) sync(true);});
  return {sync,open,markAction,reset(){answerMenu.close();close(true);marks.clear();marksKey="";marksVersion++;}};
}

export function initScrollToLatest() {
  const viewport=$("chat-scroll"), button=$("jump-latest");
  let pending=false;
  const update=()=>{
    if (pending) return;
    pending=true;
    requestAnimationFrame(()=>{
      pending=false;
      button.hidden=!viewport.clientHeight || viewport.scrollHeight-viewport.clientHeight-viewport.scrollTop<250;
    });
  };
  viewport.addEventListener("scroll",update,{passive:true});
  const observer=new ResizeObserver(update);
  observer.observe(viewport);
  observer.observe($("conversation"));
  button.onclick=()=>{
    viewport.scrollTo({top:viewport.scrollHeight,behavior:matchMedia("(prefers-reduced-motion:reduce)").matches?"auto":"smooth"});
    $("message-input").focus({preventScroll:true});
  };
  update();
}
