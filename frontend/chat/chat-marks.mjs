import {t} from "../components/i18n.mjs";
import {escapeHtml as esc} from "../components/core.mjs";
import {action,arrowSearch,data,empty,endpoint,failure,feedback,glyph,input,label,pending,stamp} from "./chat-toolkit.mjs";
import {saveRows,exportActions} from "./chat-export.mjs";
import {matchText} from "./chat-search.mjs";

const root=endpoint+"/marks";
export const quotation = text => String(text).trim().split(/\r?\n/).map(line=>"> "+line).join("\n")+"\n\n";

export function mountMarks(ctx,{turn}={}) {
  const {panel,api,state,guard,valid,go,close,syncMarks,insert,projects}=ctx;
  let items=[],query="",region="",view=0;
  const selection=new Set();
  const back=()=>{if (guard()) catalogue();};
  function failed(error,again) {
    panel.innerHTML=failure(error);
    panel.querySelector("[data-reload]").onclick=again;
  }
  function edit(item) {
    const version=++view, original=Boolean(item.id);
    panel.innerHTML=`<div class="tool-subhead">${glyph("data-back","chevron-left","返回")}
        <h3>${data(item.title)}</h3>
        ${action("data-goto","定位原文","arrow-right","quiet-button")}</div>
      <form class="tool-editor">
        <div class="tool-scroll">
          <div class="tool-help"><span>${item.project?data(item.project):label("助手回答")}</span>
          ${action("data-quote","引用到草稿","reply","quiet-button")}</div>
          <div class="tool-preview mark-source" tabindex="0" data-no-i18n>${esc(item.text)}</div>
          <label>${label("标签")}<input name="tag" list="previous-mark-tags" maxlength="40" autocomplete="off"></label>
          <datalist id="previous-mark-tags">${[...new Set(items.map(row=>row.tag).filter(Boolean))].map(tag=>
            `<option value="${esc(tag)}" data-no-i18n></option>`).join("")}</datalist>
          <label>${label("我的批注")}<textarea name="note" rows="4" maxlength="4000" data-no-i18n></textarea></label>
          <p role="alert" data-tool-error></p>
        </div>
        <footer>${original?action("data-remove","移除摘录","","quiet-button tool-danger"):""}
          ${action("data-cancel","取消","","quiet-button")}
          <button type="submit" class="primary">${label(original?"保存修改":"保存摘录")}</button>
        </footer>
      </form>`;
    const source=panel.querySelector(".mark-source");
    source.classList.add("markdown");
    source.innerHTML=ctx.markdown.render(item.text);
    for (const link of source.querySelectorAll("a,.local-file-reference"))
      link.replaceWith(document.createTextNode(link.textContent));
    const form=panel.querySelector("form"),controls=form.elements;
    controls.tag.value=item.tag;
    controls.note.value=item.note;
    let busy=false;
    const changed=()=>controls.tag.value!==item.tag || controls.note.value!==item.note;
    guard(()=>!busy && (!changed() || confirm(t("放弃未保存的修改？"))));
    panel.querySelector("[data-back]").onclick=back;
    panel.querySelector("[data-cancel]").onclick=()=>turn?close():back();
    panel.querySelector("[data-goto]").onclick=()=>{ if (close()) void go(item.session,item.through); };
    panel.querySelector("[data-quote]").onclick=()=>{ if (guard()) insert(quotation(item.text)); };
    async function persist(removing) {
      if (busy || (removing && !confirm(t("移除此摘录和批注？原对话会保留。")))) return;
      const body={session:item.session,through:item.through,tag:controls.tag.value.trim(),
        note:controls.note.value,revision:item.revision || 0};
      busy=true;
      for (const el of form.elements) el.disabled=true;
      try {
        if (removing) await api(root+"/"+item.id+"?revision="+item.revision,{method:"DELETE"});
        else await api(root,{method:"PUT",body:JSON.stringify(body)});
        if (!valid() || view!==version) return;
        guard(null);
        if (removing) selection.delete(item.id);
        syncMarks();
        if (turn) {
          close();
          ctx.toast(t(removing?"已移除摘录":"已保存到研究摘录"));
        } else await load();
      } catch(error) {
        if (valid() && view===version) feedback(panel,error);
      } finally {
        busy=false;
        for (const el of form.elements) el.disabled=false;
      }
    }
    form.onsubmit=event=>{event.preventDefault();void persist(false);};
    if (original) form.querySelector("[data-remove]").onclick=()=>persist(true);
    controls.note.focus({preventScroll:true});
  }

  async function open(id) {
    const version=++view;
    panel.innerHTML=pending();
    try {
      const item=await api(root+"/"+id);
      if (valid() && version===view) edit(item);
    } catch(error) {
      if (valid() && version===view) failed(error,()=>open(id));
    }
  }

  function catalogue() {
    const version=++view;
    turn=null;
    guard(null);
    panel.innerHTML=`<div class="tool-filters">${input("mark-search","搜索摘录、批注或标签")}
        <select id="mark-region" aria-label="${label("查找范围")}">
          <option value="">${label("全部对话")}</option>
          ${state.sessionId?`<option value="current">${label("当前对话")}</option>`:""}
          ${projects.map(({id,name})=>`<option value="${esc(id)}" data-no-i18n>${esc(name)}</option>`).join("")}
        </select>
        ${action("data-all","全选","","quiet-button")}</div>
      <div class="tool-results"></div>
      <p role="alert" data-tool-error></p>
      <footer><span role="status" class="tool-counter"></span>
        ${action("data-none","清空选择","","quiet-button")}${exportActions()}</footer>`;
    const list=panel.querySelector(".tool-results"),field=panel.querySelector("#mark-search");
    const filter=panel.querySelector("#mark-region");
    const reset=arrowSearch(field,list,"[data-open-mark]");
    const formats=[...panel.querySelectorAll("[data-format]")];
    const all=panel.querySelector("[data-all]"),none=panel.querySelector("[data-none]");
    field.value=query;filter.value=region;
    let visible=[];
    function update() {
      panel.querySelector(".tool-counter").textContent=t("已选择")+" "+selection.size+" / "+items.length;
      all.disabled=!visible.length || visible.every(item=>selection.has(item.id));
      none.disabled=!selection.size;
      formats.forEach(button=>button.disabled=!selection.size);
    }
    function draw() {
      query=field.value;region=filter.value;
      const terms=query.toLowerCase().trim().split(/\s+/);
      visible=items.filter(item=>{
        if (region && (region==="current"?item.session!==state.sessionId:item.project_id!==region)) return false;
        const content=[item.note,item.tag,item.snippet,item.title,item.project].join(" ").toLowerCase();
        return terms.every(term=>content.includes(term));
      });
      reset();
      list.innerHTML=visible.map(item=>`<div class="tool-row mark-row">
        <label class="tool-check"><input type="checkbox" aria-label="${label("选择摘录")}" value="${esc(item.id)}" ${selection.has(item.id)?"checked":""}></label>
        <button type="button" class="tool-result" data-open-mark="${esc(item.id)}">
          <span class="hit-body">
            <span class="hit-heading"><strong data-no-i18n>${matchText(item.title,query)}</strong>
              ${item.tag?`<small data-no-i18n>${matchText(item.tag,query)}</small>`:""}
            </span>
            <span class="hit-snippet" data-no-i18n>${matchText(item.snippet,query)}</span>
            ${item.note?`<span class="hit-note" data-no-i18n>${matchText(item.note,query)}</span>`:""}
          </span><span class="hit-meta">${item.project?data(item.project):""}<time>${esc(stamp(item.modified_at))}</time></span>
        </button>
        ${glyph('data-source-mark="'+esc(item.id)+'"',"arrow-right","定位原文")}
        </div>`).join("") || empty(items.length?"没有匹配的摘录":"在回答的「更多操作」中选择「保存摘录」。","bookmark");
      update();
    }
    field.oninput=draw;filter.onchange=draw;
    list.onchange=event=>{
      const box=event.target;
      if (box.type!=="checkbox") return;
      if (box.checked) selection.add(box.value); else selection.delete(box.value);
      update();
    };
    list.onclick=event=>{
      const button=event.target.closest("button");
      if (!button) return;
      const {openMark,sourceMark}=button.dataset;
      if (openMark) void open(openMark);
      else if (sourceMark) {
        const item=items.find(row=>row.id===sourceMark);
        if (item && close()) void go(item.session,item.through);
      }
    };
    all.onclick=()=>{visible.forEach(item=>selection.add(item.id));draw();};
    none.onclick=()=>{selection.clear();draw();};
    for (const button of formats) button.onclick=async()=>{
      const rows=items.filter(row=>selection.has(row.id));
      if (!rows.length) return;
      panel.inert=true;
      panel.querySelector("[data-tool-error]").textContent="";
      try {
        const full=[];
        for (const row of rows) {
          panel.querySelector(".tool-counter").textContent=t("正在整理…")+" "+(full.length+1)+" / "+rows.length;
          const item=await api(root+"/"+row.id);
          if (!valid() || view!==version) return;
          if (item.revision!==row.revision) throw new Error("这条记录已在别处更新。请重新打开后再编辑。");
          full.push(item);
        }
        saveRows(button.dataset.format,t("研究摘录"),full);
      } catch(error) {
        if (valid() && view===version) feedback(panel,error);
      } finally {
        if (valid() && view===version) {panel.inert=false;update();}
      }
    };
    draw();
    field.focus();
  }

  async function load() {
    const version=++view;
    panel.innerHTML=pending();
    try {
      const rows=await api(root);
      if (!valid() || version!==view) return;
      items=rows;
      for (const id of selection) if (!items.some(item=>item.id===id)) selection.delete(id);
      if (!turn) {catalogue();return;}
      const prior=items.find(item=>item.session===state.sessionId && item.through===turn.answerThrough);
      if (prior) await open(prior.id);
      else edit({session:state.sessionId,through:turn.answerThrough,tag:"",note:"",revision:0,
        title:ctx.title,project:ctx.project,text:turn.answer});
    } catch(error) {
      if (valid() && version===view) failed(error,load);
    }
  }
  void load();
}
