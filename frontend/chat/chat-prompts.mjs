import {t,getLanguage} from "../components/i18n.mjs";
import {fileIcon as icon} from "../workspace/files/file-actions.mjs";
import {escapeHtml as esc} from "../components/core.mjs";
import {action,arrowSearch,data,empty,endpoint,failure,feedback,glyph,input,label,pending} from "./chat-toolkit.mjs";

const root=endpoint+"/templates";
const fieldPattern=/\{\{([^{}\r\n]{1,48})\}\}/gu;
const blank={title:"",tag:"",body:"",pinned:false,revision:0};
export const fields = text => [...new Set(Array.from(text.matchAll(fieldPattern),match=>match[1].trim()).filter(Boolean))];
export function fillPrompt(body,values) {
  return body.replace(fieldPattern,(whole,key)=>values.get(key.trim()) || whole);
}

function samples() {
  const presets = getLanguage()==="en" ? [
    ["Review convergence","Review {{system}} using {{files}}. Separate scheduler state, electronic convergence and ionic convergence. Give the observed values, thresholds and units for each. Flag missing evidence."],
    ["Compare calculations","Compare {{calculation A}} and {{calculation B}}. Check structure, reference state and settings before interpreting differences in {{observable}}. Give sources and units."],
    ["Summarize a batch","Summarize {{batch}} by unique input. Report accepted, pending and unsuccessful items separately. Include source paths, figures and questions that require my decision."],
    ["Plan next steps","For {{objective}}, propose a minimal set of experiments given {{constraints}}. Include the evidence, expected cost and stop criteria. Wait for review before execution."],
  ] : [
    ["核对收敛","请根据 {{输出文件}} 逐项核对 {{研究体系}} 的调度状态、电子收敛和离子收敛。列出实际值、判断阈值、单位和依据，缺少证据的项目单独标出。"],
    ["对比计算结果","请对比 {{计算 A}} 和 {{计算 B}}。先核对结构、参考态与计算设置是否可比，再解释 {{目标物理量}} 的差异。给出来源和单位。"],
    ["汇总批量任务","请按原始输入去重，汇总 {{任务批次}}。区分已通过、待核对和失败的样本，整理原始路径、关键图表与需要我决定的问题。"],
    ["制定研究计划","围绕 {{研究目标}}，在 {{约束条件}} 下设计最小验证方案。给出依据、预估成本和停止条件。先交我审阅，暂不执行。"],
  ];
  return presets.map(([title,body],i)=>({...blank,title,body,id:"sample-"+i,preset:true}));
}

export function mountPrompts(ctx,{fromDraft=false,query="",source}={}) {
  const {api,panel,valid,guard,insert,draft}=ctx;
  let items=[],view=0;
  const examples=samples();
  const model=()=>[...items,...examples];
  const back=()=>{if(guard()) catalogue();};
  function edit(item) {
    const id=item.id || crypto.randomUUID();
    const editId=++view;
    const original=item.id && !item.preset;
    panel.innerHTML=`<div class="tool-subhead">${glyph("data-back","chevron-left","返回")}
      <h3>${label(original?"编辑提示词":"新建提示词")}</h3></div>
      <form class="tool-editor">
        <div class="tool-scroll">
          <div class="tool-field-row">
            <label>${label("名称")}<input name="title" maxlength="80" required autocomplete="off"></label>
            <label>${label("标签")}<input name="tag" maxlength="40" autocomplete="off"></label>
          </div>
          <label>${label("提示词正文")}<textarea name="body" maxlength="16000" rows="9" required data-no-i18n></textarea></label>
          <div class="tool-help"><span>${label("用 {{名称}} 留出每次需要填写的内容。")}</span>
            ${action("data-add","插入参数","plus","quiet-button")}</div>
          <label class="tool-check"><input name="pinned" type="checkbox">${label("置顶")}</label>
          <p role="alert" data-tool-error></p>
        </div>
        <footer>${original?action("data-remove","删除","", "quiet-button tool-danger"):""}
          ${action("data-cancel","取消","","quiet-button")}<button type="submit" class="primary">${label("保存")}</button>
        </footer>
      </form>`;
    const form=panel.querySelector("form"), controls=form.elements, text=controls.body;
    controls.title.value=item.title;
    controls.tag.value=item.tag;
    text.value=item.body;
    controls.pinned.checked=item.pinned;
    const changed=()=>controls.title.value!==item.title || controls.tag.value!==item.tag ||
      text.value!==item.body || controls.pinned.checked!==Boolean(item.pinned);
    let busy=false;
    guard(()=>!busy && (!changed() || confirm(t("放弃未保存的修改？"))));
    panel.querySelector("[data-back]").onclick=back;
    form.querySelector("[data-cancel]").onclick=back;
    form.querySelector("[data-add]").onclick=()=>{
      const field=text.value.slice(text.selectionStart,text.selectionEnd) || t("参数");
      if (text.value.length+4+field.length>text.maxLength) return;
      const start=text.selectionStart;
      text.setRangeText("{{"+field+"}}",start,text.selectionEnd,"end");
      text.focus();
      text.setSelectionRange(start+2,start+2+field.length);
    };
    async function persist(deleting) {
      if (busy) return;
      if (deleting && !confirm(t("删除这条提示词？"))) return;
      const payload={title:controls.title.value.trim(),body:text.value,tag:controls.tag.value.trim(),
        pinned:controls.pinned.checked,revision:item.revision||0};
      if (!deleting && (!payload.title || !payload.body.trim())) {
        feedback(panel,new Error("请填写名称和正文。"));return;
      }
      busy=true;
      for (const el of form.elements) el.disabled=true;
      try {
        await api(root+"/"+id+(deleting?"?revision="+payload.revision:""),
          deleting?{method:"DELETE"}:{method:"PUT",body:JSON.stringify(payload)});
        if (!valid() || view!==editId) return;
        guard(null);
        query="";
        await load();
      } catch (error) {
        if (valid() && view===editId) feedback(panel,error);
      } finally {
        busy=false;
        for (const el of form.elements) el.disabled=false;
      }
    }
    form.onsubmit=event=>{event.preventDefault();void persist(false);};
    if (original) form.querySelector("[data-remove]").onclick=()=>persist(true);
    controls.title.focus();
  }
  function use(item) {
    ++view;
    const names=fields(item.body);
    panel.innerHTML=`<div class="tool-subhead">${glyph("data-back","chevron-left","返回")}<h3>${data(item.title)}</h3>
      ${action("data-copy-template","另存为模板","copy","quiet-button")}</div>
      <form class="tool-editor">
        <div class="tool-scroll">
          ${names.map((name,i)=>`<label>${data(name)}<input name="field${i}" required autocomplete="off" maxlength="2000"></label>`).join("")}
          <h4>${label("插入预览")}</h4><div class="tool-preview" data-no-i18n></div>
          <p role="alert" data-tool-error></p>
        </div>
        <footer>${action("data-cancel","取消","","quiet-button")}
          <button type="submit" class="primary">${icon("corner-down-left")}${label("插入草稿")}</button></footer>
      </form>`;
    const form=panel.querySelector("form"), preview=panel.querySelector(".tool-preview");
    const answers=()=>new Map(names.map((key,i)=>[key,form.elements["field"+i].value.trim()]));
    guard(()=>![...answers().values()].some(Boolean) || confirm(t("放弃已填写的参数？")));
    panel.querySelector("[data-back]").onclick=back;
    panel.querySelector("[data-cancel]").onclick=back;
    panel.querySelector("[data-copy-template]").onclick=()=>{
      const body=fillPrompt(item.body,answers());
      if (body.length>16000) {feedback(panel,new Error("提示词不能超过 16000 个字符。"));return;}
      edit({...blank,title:item.title,body,tag:item.tag});
    };
    const update=()=>{preview.textContent=fillPrompt(item.body,answers());};
    form.oninput=update;
    update();
    form.onsubmit=event=>{
      event.preventDefault();
      if ([...answers().values()].some(value=>!value)) {
        feedback(panel,new Error("请填写所有参数。"));return;
      }
      insert(preview.textContent,source);
    };
    (form.querySelector("input")||form.querySelector("[type=submit]")).focus();
  }
  function catalogue() {
    ++view;guard(null);
    panel.innerHTML=`<div class="tool-filters">${input("prompt-search","搜索提示词或标签")}
      ${action("data-from-draft","从草稿创建","edit","quiet-button")}
      ${action("data-new","新建提示词","plus","primary")}</div>
      <div class="tool-results"></div>`;
    const field=panel.querySelector("#prompt-search"), list=panel.querySelector(".tool-results");
    const reset=arrowSearch(field,list,"[data-use-prompt]");
    field.value=query;
    const from=panel.querySelector("[data-from-draft]");
    from.disabled=!draft().trim() || draft().length>16000;
    from.onclick=()=>edit({...blank,body:draft()});
    panel.querySelector("[data-new]").onclick=()=>edit(blank);
    function draw() {
      query=field.value;
      const words=query.trim().toLowerCase().split(/\s+/);
      const visible=model().filter(item=>words.every(word=>
        [item.title,item.tag,item.body].join(" ").toLowerCase().includes(word)));
      reset();
      const section=(heading,rows)=>rows.length?`<h3>${label(heading)}</h3>${rows.map(item=>
        `<div class="tool-row">
          <button type="button" data-use-prompt="${esc(item.id)}" class="tool-result">
            ${icon(item.pinned?"pin":item.preset?"flask":"document")}
            <span class="hit-body">
              <span class="hit-heading"><strong data-no-i18n>${esc(item.title)}</strong>
                ${item.tag?`<small data-no-i18n>${esc(item.tag)}</small>`:""}
              </span><span class="hit-snippet" data-no-i18n>${esc(item.body.slice(0,160))}</span>
            </span>
          </button>
          ${item.preset?glyph('data-duplicate="'+item.id+'"',"copy","另存为模板"):
            glyph('data-edit="'+esc(item.id)+'"',"pencil","编辑提示词")}
        </div>`).join("")}`:"";
      list.innerHTML=section("我的提示词",visible.filter(item=>!item.preset))+
        section("研究模板",visible.filter(item=>item.preset)) || empty("没有匹配的提示词");
    }
    list.onclick=event=>{
      const button=event.target.closest("button");
      if (!button) return;
      const {usePrompt,edit:change,duplicate}=button.dataset;
      const item=model().find(row=>row.id===(usePrompt||change||duplicate));
      if (item) {
        if (usePrompt) use(item);
        else edit(duplicate?{...blank,title:item.title,body:item.body}:item);
      }
    };
    field.oninput=draw;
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
      if (fromDraft && draft().length<=16000) {fromDraft=false;edit({...blank,body:draft()});}
      else catalogue();
    } catch(error) {
      if (!valid() || version!==view) return;
      panel.innerHTML=failure(error);
      panel.querySelector("[data-reload]").onclick=load;
    }
  }
  void load();
}
