import {t} from "../components/i18n.mjs";
import {escapeHtml as esc} from "../components/core.mjs";
import {fileIcon as icon} from "../workspace/files/file-actions.mjs";
import {endpoint, label, data, pending, empty, action, failure, input, stamp, arrowSearch} from "./chat-toolkit.mjs";

/** The query is always a literal, even when it contains INCAR flags or math. */
export function matchText(text,query) {
  const words = [...new Set(query.trim().split(/\s+/))].filter(Boolean).sort((a,b)=>b.length-a.length);
  if (!words.length) return esc(text);
  const pattern = new RegExp("("+words.map(w=>w.replace(/[.*+?^$\{\}()|[\]\\]/g,"\\$&")).join("|")+")","igu");
  return String(text).split(pattern).map((part,i)=>i%2?"<mark>"+esc(part)+"</mark>":esc(part)).join("");
}

function summary(row,query) {
  const message = !!row.through;
  const lead = message && row.role==="assistant" ? "model" : "chat";
  return `<button type="button" class="tool-result" data-session-hit="${esc(row.session)}" data-through="${row.through||0}">
    ${icon(lead)}<span class="hit-body"><span class="hit-heading">
      <strong data-no-i18n>${matchText(row.title,query)}</strong>
      ${message?`<small>${label(row.role==="user"?"提问":"回答")}</small>`:""}
      </span>${message?`<span class="hit-snippet" data-no-i18n>${matchText(row.snippet,query)}</span>`:""}
    </span><span class="hit-meta">${row.project?data(row.project):""}<time>${esc(stamp(row.updated_at))}</time></span>
  </button>`;
}

export function mountSearch(ctx,{current=false}={}) {
  const {panel,api,state,valid,commands,close,go,projects,dispose} = ctx;
  const active = state.sessionId;
  const scopes = [["all","全部内容"],["titles","仅标题"],["user","我的提问"],["assistant","助手回答"]];
  panel.innerHTML = `<div class="tool-filters">${input("library-find","搜索标题、消息或操作")}
    <select id="library-region" aria-label="${label("查找范围")}">
      <option value="">${label("全部对话")}</option>
      ${active?`<option value="current">${label("当前对话")}</option>`:""}
      ${projects.map(({id,name})=>`<option data-no-i18n value="${esc(id)}">${esc(name)}</option>`).join("")}
    </select>
    <select id="library-scope" aria-label="${label("内容类型")}">
      ${scopes.map(([value,name])=>`<option value="${value}">${label(name)}</option>`).join("")}
    </select></div>
    <div id="library-hits" class="tool-results">${pending()}</div>`;
  const field = panel.querySelector("#library-find"), results = panel.querySelector("#library-hits");
  const region = panel.querySelector("#library-region"), scope = panel.querySelector("#library-scope");
  if (current && active) region.value="current";
  const reset = arrowSearch(field,results,"[data-session-hit],[data-command]");
  let controller, timer, generation=0;
  let headings=[], messages=[], before=null, offset=null;
  dispose(()=>{clearTimeout(timer);controller?.abort();});
  function render() {
    const raw = field.value.trim(), actionsOnly = raw.startsWith(">");
    const query = actionsOnly ? raw.slice(1).trim() : raw;
    const terms = query.toLowerCase().split(/\s+/);
    const actions = scope.value==="all" && !region.value ?
      commands.map((item,index)=>({...item,index})).filter(item=>
        terms.every(word=>[item.name,t(item.name),item.keywords].join(" ").toLowerCase().includes(word))) : [];
    let html = "";
    if (headings.length) {
      html += `<h3>${label(raw?"对话标题":"最近对话")}</h3>` +
        headings.map(row=>summary(row,query)).join("");
      if (offset!=null) html += action("data-page=titles","更多对话","chevron-down","quiet-button more-tool");
    }
    if (messages.length) {
      html += `<h3>${label("消息正文")}</h3>` + messages.map(row=>summary(row,query)).join("");
      if (before!=null) html+=action("data-page=messages","更多匹配消息","chevron-down","quiet-button more-tool");
    }
    if (actions.length) {
      const quick = `<div class="quick-commands">${actions.map(({index,name,icon:symbol})=>
        action('data-command="'+index+'"',name,symbol,"quiet-button")).join("")}</div>`;
      html = !raw || actionsOnly ? quick+html : html+quick;
    }
    results.innerHTML = html || empty(raw?"没有匹配的对话或消息":"输入关键词查找消息");
    reset();
  }
  async function lookup(page) {
    controller?.abort();
    const version=++generation;
    const next=new AbortController();
    controller=next;
    const query=field.value.trim();
    if (!page) {
      headings=[];messages=[];before=offset=null;
      results.scrollTop=0;
      if (query.startsWith(">")) {render();return;}
      results.innerHTML=pending();
    }
    if (page) results.querySelectorAll("[data-page]").forEach(button=>button.disabled=true);
    let body = {query,scope:scope.value,limit:!query?18:(scope.value==="titles"?24:12)};
    if (region.value==="current") body.session=active;
    else if (region.value) body.project=region.value;
    if (page==="messages") body.before=before;
    if (page==="titles") Object.assign(body,{scope:"titles",offset});
    try {
      const response=await api(endpoint+"/find",{method:"POST",body:JSON.stringify(body),signal:next.signal});
      if (!valid() || generation!==version) return;
      if (page!=="messages") {headings.push(...response.titles);offset=response.offset;}
      if (page!=="titles") {messages.push(...response.messages);before=response.before;}
      const top = results.scrollTop;
      render();
      results.scrollTop = top;
    } catch(error) {
      if (valid() && generation===version) results.innerHTML=failure(error);
    }
  }
  function update(immediate=false) {
    clearTimeout(timer);
    generation++;
    controller?.abort();
    headings=[];messages=[];
    results.innerHTML=pending();
    if (immediate) void lookup();
    else timer=setTimeout(()=>lookup(),180);
  }
  field.addEventListener("input",event=>{if (!event.isComposing) update();});
  field.addEventListener("compositionend",()=>update());
  for (const control of [region,scope]) control.onchange=()=>update(true);
  results.addEventListener("click",event=>{
    const button=event.target.closest("button");
    if (!button) return;
    if (button.dataset.command!=null) {
      const item=commands[Number(button.dataset.command)];
      close();
      item.run();
    } else if (button.dataset.sessionHit) {
      close();
      void go(button.dataset.sessionHit,Number(button.dataset.through));
    } else if (button.dataset.page) void lookup(button.dataset.page);
    else if (button.hasAttribute("data-reload")) update(true);
  });
  field.focus();
  void lookup();
}
