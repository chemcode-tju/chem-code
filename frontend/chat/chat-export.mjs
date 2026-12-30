import {t,getLanguage} from "../components/i18n.mjs";
import {escapeHtml as esc} from "../components/core.mjs";
import {action,data,empty,feedback,label,saveFile} from "./chat-toolkit.mjs";

const cleanHeading = value => String(value ?? "").replace(/\s+/g," ").trim();
const byline = row => [row.project,row.tag && "#"+row.tag,row.modified_at?.slice(0,10)].filter(Boolean).map(cleanHeading).join(" · ");

// Reuse only visible text and explicit notes. Never serialize turns, runs or request objects.
export function exportableTurns(turns) {
  return turns.flatMap(turn => {
    if (turn.event && !/^(project|project-review|project-message|plan|continuation):/.test(turn.event)) return [];
    const question=turn.userThrough && !turn.background ? (turn.text||"").trim() : "";
    const answer=turn.answerThrough ? turn.answer : "";
    if (!question && !answer) return [];
    return [{question, answer, through:turn.answerThrough||turn.userThrough}];
  });
}

export function asMarkdown(title,rows) {
  const heading = value => cleanHeading(value).replace(/[\\\[\]*_<>!#\x60]/g,m=>"\\"+m);
  return "# "+heading(title)+"\n\n"+rows.map(row=>{
    const extra=byline(row);
    const annotation=row.note?.trim() ? "> **"+t("我的批注")+"**\n> "+row.note.replace(/\r?\n/g,"\n> ")+"\n\n" : "";
    return "## "+heading(row.title)+"\n\n"+(extra?heading(extra)+"\n\n":"")+annotation+row.text;
  }).join("\n\n---\n\n")+"\n";
}

function offlineRenderer() {
  if (!globalThis.markdownit) return text=>"<pre>"+esc(text)+"</pre>";
  const md=globalThis.markdownit({html:false,breaks:true,linkify:false});
  // Leave captions readable even offline. Downloads must neither fetch resources nor include scripts.
  md.renderer.rules.image=(tokens,index)=>esc(tokens[index].content || t("图片"));
  md.renderer.rules.link_open=()=>"<span>";
  md.renderer.rules.link_close=()=>"</span>";
  if (globalThis.katex && globalThis.texmath) md.use(globalThis.texmath,{
    engine:{renderToString:(source,options)=>globalThis.katex.renderToString(source,{
      ...options,output:"mathml",trust:false,strict:"ignore",throwOnError:false,
      macros:{},maxExpand:1000,maxSize:20,
    })},delimiters:["dollars","brackets"],
  });
  return text=>md.render(text);
}

export function asHTML(title,rows) {
  const render=offlineRenderer();
  return `<!doctype html>
<html lang="${esc(getLanguage())}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><style>
body{font:16px/1.7 system-ui,sans-serif;color:#23282d;background:white;margin:0 auto;padding:5vw;max-width:52rem;overflow-wrap:anywhere}
header{border-bottom:2px solid #424c52}h1{font-size:1.55rem}h2{font-size:1.25rem}h3{font-size:1.06rem}
section{padding:1.2rem 0;border-bottom:1px solid #d7dae0}small{color:#505c64}
aside,blockquote{margin:1em 0;border-left:3px solid #41847c;padding:.65em 1em;background:#f2f8f7}
aside,pre{white-space:pre-wrap}pre{padding:1em;background:#f3f4f6}code{font: .93em ui-monospace,monospace}
table{border-collapse:collapse;display:block;overflow:auto}td,th{border:1px solid #d7dae0;padding:.3em .7em;text-align:left}
math[display=block]{overflow-x:auto}p:last-child{margin-bottom:0}h1,h2,h3{break-after:avoid}
@media print{body{padding:0;font-size:11pt}pre,aside,table{break-inside:avoid}}
</style></head><body><header><small>Chem Code</small><h1>${esc(title)}</h1></header>
${rows.map(row=>`<section><h2>${esc(row.title)}</h2>${byline(row)?`<small>${esc(byline(row))}</small>`:""}
${row.note?.trim()?`<aside><strong>${label("我的批注")}</strong>\n${esc(row.note)}</aside>`:""}
${render(row.text)}</section>`).join("\n")}
</body></html>`;
}

export function saveRows(format,title,rows) {
  if (!rows.length) throw new Error("请选择要导出的内容。");
  const html=format==="html";
  const stem=Array.from(cleanHeading(title)).slice(0,60).join("") || "Chem Code";
  saveFile(stem+(html?".html":".md"),html?asHTML(title,rows):asMarkdown(title,rows),html?"text/html":"text/markdown");
}

export function exportActions() {
  return action("data-format=md","Markdown","download")+action("data-format=html","HTML","download","primary");
}

export function mountExport(ctx) {
  const {panel,state,title,project}=ctx;
  const turns=exportableTurns(state.turns);
  if (!turns.length) { panel.innerHTML=empty("当前对话还没有可导出的内容。","download"); return; }
  panel.innerHTML=`<div class="tool-subhead">
    <h3>${data(title)}</h3>${action("data-all","全选","","quiet-button")}${action("data-none","清空选择","","quiet-button")}</div>
    <div class="tool-scroll">
      <p class="tool-hint">${label("仅导出勾选的正文，不含工具日志和附件。")}</p>
      ${turns.map((row,i)=>`<label class="tool-check export-turn"><input type="checkbox" value="${i}" checked>
        <span class="hit-body"><strong data-no-i18n>${esc((row.question||t("助手回答")).slice(0,120))}</strong>
        <span class="hit-snippet" data-no-i18n>${esc(row.answer.slice(0,180))}</span></span>
      </label>`).join("")}
      <p role="alert" data-tool-error></p>
    </div>
    <footer><label class="tool-check"><input type="checkbox" id="include-questions" checked>${label("包含提问")}</label>
    <span class="tool-counter" role="status"></span>${exportActions()}</footer>`;
  const selection=[...panel.querySelectorAll(".export-turn input")];
  const questions=panel.querySelector("#include-questions");
  const selected=()=>selection.filter(box=>box.checked && (questions.checked || turns[Number(box.value)].answer));
  function update() {
    const count=selected().length;
    panel.querySelector(".tool-counter").textContent=count+" / "+turns.length;
    panel.querySelectorAll("[data-format]").forEach(button=>button.disabled=!count);
  }
  for (const attr of ["all","none"]) panel.querySelector("[data-"+attr+"]").onclick=()=>{
    selection.forEach(box=>box.checked=attr==="all");
    update();
  };
  panel.onchange=update;
  panel.querySelectorAll("[data-format]").forEach(button=>button.onclick=()=>{
    const rows=selected().flatMap(box=>{
      const row=turns[Number(box.value)], number=Number(box.value)+1;
      const pair=[];
      if (questions.checked && row.question) pair.push({title:number+" · "+t("提问"),text:row.question,project});
      if (row.answer) pair.push({title:number+" · "+t("回答"),text:row.answer,project});
      return pair;
    });
    try { saveRows(button.dataset.format,title,rows); }
    catch(error) { feedback(panel,error); }
  });
  update();
}
