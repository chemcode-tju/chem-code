import {createCascadeMenu} from '../components/agent-menu.mjs';
import {t} from '../components/i18n.mjs';

const el = name=>document.getElementById('collection-'+name);
const backends = new Set(['builtin','codex','antigravity']);
const modes = new Map([['local','仅本地提取'],['lead','跟随主对话模型'],['custom','指定分析模型']]);
const opaqueChoice = choice=>choice ? {backend:choice.backend,instance_id:choice.instance_id,model:choice.model} : null;
const agentName = agent=>agent.id==='local-antigravity' ? 'Antigravity · Gemini' : agent.name || agent.id;

/** Keep text verbatim while editing; normalize only at the API boundary. */
export function collectionDraft(policy) {
  if (!policy) return null;
  return {mode:policy.mode, choice:opaqueChoice(policy.choice), patterns:policy.patterns.join('\n'), focus:policy.focus};
}

export function collectionPolicy(enabled,form) {
  return {enabled,mode:form.mode,choice:form.mode==='custom'?opaqueChoice(form.choice):null,
    patterns:form.patterns.split(/\r?\n/).map(line=>line.trim()).filter(Boolean),focus:form.focus.trim()};
}

export function collectionIssue(form) {
  if (!form) return '';
  const {mode,choice,patterns,focus}=collectionPolicy(false,form);
  if (!modes.has(mode)) return '请选择分析方式。';
  if (mode==='custom' && (!choice?.model || !choice.instance_id || !backends.has(choice.backend))) return '请选择本机的分析模型。';
  if (focus.length>500) return '分析重点最多 500 字。';
  if (patterns.length>16) return '最多填写 16 条文件路径。';
  for (const path of patterns) {
    const parts=path.split('/');
    if ([...path].length>240 || path.includes('**')) return '结果文件模式须为 1 到 240 个字符，不支持递归通配符。';
    if (parts.length>4) return '取回路径最多包含 3 层子目录。';
    if (parts.some(part=>!part || part!==part.trim() || /^[.~]/.test(part) || !/^[\p{L}\p{N}_.()+ ?*-]+$/u.test(part) ||
      part.toLowerCase()==='archive')) {
      return '请使用作业目录内的相对路径。';
    }
    if (parts.slice(0,-1).some(part=>/[*?]/.test(part))) return '通配符只能用于文件名。';
  }
  return '';
}

/** Validation responses identify the field while deliberately excluding rejected input. */
export function collectionError(error) {
  const issues=error.data?.detail;
  if (error.status!==422 || !Array.isArray(issues)) return error.message;
  const issue=issues.find(item=>item?.loc?.[0]==='body' && item.loc[1]==='collection');
  if (!issue) return error.message;
  if (issue.type==='extra_forbidden') return '后台版本过旧。请打开新版 Chem Code，待后台更新后重试。';
  if (issue.loc[2]==='patterns') return '取回路径无效。请检查相对路径，排除隐藏文件、输入和配置文件。';
  if (issue.loc[2]==='focus') return '分析重点包含无效字符，或超过 500 字。';
  return '请重新选择分析方式和可用模型。';
}

export function localAnalysts(agents) {
  return agents.filter(agent=>agent.enabled && agent.host_id==='local' && backends.has(agent.backend) && agent.id);
}

/** Model catalog lookup is user-initiated. It never changes the chat's model. */
function modelPicker(api,catalog,selected,choose) {
  const anchor=el('model');
  const menu=createCascadeMenu(anchor,'collection-model-menu','start');
  let revision=0;
  function close() {
    revision++;
    menu.close();
  }
  async function models(agent,reload=false) {
    const token=++revision;
    const title=agentName(agent);
    const current=()=>token===revision && menu.isColumnOpen(1,title);
    const refresh={label:t('刷新模型列表'),command:true,action:()=>models(agent,true)};
    menu.column(1,title,[{message:t('正在读取模型…')}]);
    try {
      const result=await catalog(agent.id,reload);
      if (!current()) return;
      const rows=(result.models || []).filter(model=>model.id).map(model=>({
        label:model.name || model.id, title:model.id, noTranslate:true, searchText:[model.id,model.name].join(' '),
        selected:selected()?.instance_id===agent.id && selected().model===model.id,
        action:()=>{
          close();
          choose({backend:agent.backend,instance_id:agent.id,model:model.id},model.name || model.id);
          anchor.focus();
        },
      }));
      if (!rows.length || result.authenticated===false) {
        menu.column(1,title,[{message:t(result.message || '暂无可用模型')},refresh]);
      } else menu.column(1,title,[...rows,refresh],null,rows.length>8?t('搜索模型'):'');
    } catch (error) {
      if (current()) menu.column(1,title,[{message:t(error.message)},refresh]);
    }
  }
  async function list() {
    const token=++revision, title=t('选择 Agent 和模型');
    const refresh={label:t('重新加载'),command:true,action:list};
    menu.open(title,[{message:t('正在读取…')}]);
    try {
      const result=await api('/api/hosting',{cache:'no-store'});
      if (token!==revision || !menu.visible) return;
      const rows=localAnalysts(result.agents || []).map(agent=>({
        label:agentName(agent),noTranslate:true,branch:true,title:agent.id,
        selected:selected()?.instance_id===agent.id,action:()=>models(agent),
      }));
      menu.column(0,title,rows.length ? rows : [{message:t('暂无可用的本机 Agent。')},refresh]);
    } catch (error) {
      if (token===revision && menu.visible) menu.column(0,title,[{message:t(error.message)},refresh]);
    }
  }
  anchor.onclick=()=>menu.visible ? close() : list();
  return close;
}

export function createCollectionOptions({api,catalog,edit,toggle,open}) {
  let owner='', choice=null;
  const names=new Map();
  const modelName=value=>value ? names.get(JSON.stringify(value)) ||
    [value.instance_id==='local-antigravity'?'Antigravity':value.instance_id,value.model].join(' · ') : t('选择 Agent 和模型');
  const close=modelPicker(api,catalog,()=>choice,(value,name)=>{
    names.set(JSON.stringify(value),name);
    choice=value;
    edit();
  });
  const options=el('options');
  const button=el('edit');
  const mode=el('mode');
  const form=document.getElementById('continuation-form');
  const rules=document.getElementById('continuation-edit');
  const collectionTab=document.querySelector('#continuation-views [data-view="collections"]');
  const syncExpanded=()=>{
    button.setAttribute('aria-expanded',String(!form.hidden && options.open));
    rules.setAttribute('aria-expanded',String(!form.hidden && !form.classList.contains('collection-only')));
  };
  const openOptions=(value,only=false)=>{
    form.classList.toggle('collection-only',only);
    options.open=value;
    syncExpanded();
  };
  options.ontoggle=()=>{
    syncExpanded();
    if (!options.open) close();
  };
  function expand(show) {
    const standalone=show && form.hidden && !el('toggle').disabled;
    form.hidden=!show;
    openOptions(show,standalone);
    if (show) mode.focus();
  }
  button.onclick=()=>expand(form.hidden || !options.open);
  el('toggle').onclick=toggle;
  el('space').onclick=open;

  function read() {
    if (!owner) return null;
    return {mode:mode.value,choice:mode.value==='custom'?choice:null,patterns:el('patterns').value,focus:el('focus').value};
  }

  function draw(project,draft,locked) {
    const policy=project?.collection;
    const next=policy?project.id:'';
    if (next!==owner) {
      close();
      owner=next;
      openOptions(Boolean(draft?.collection));
    }
    options.hidden=el('policy').hidden=el('guide').hidden=collectionTab.hidden=!policy;
    el('failure-guide').hidden=!policy || project.on_failure;
    if (!policy) {
      choice=null;
      names.clear();
      el('patterns').value=el('focus').value=el('summary').textContent='';
      el('model').querySelector('span').textContent='';
      return;
    }
    const values=draft?.collection || collectionDraft(policy);
    choice=values.choice;
    mode.value=values.mode;
    for (const field of ['patterns','focus']) if (el(field).value!==values[field]) el(field).value=values[field];
    el('focus-label').hidden=values.mode==='local';
    el('model').hidden=values.mode!=='custom';
    el('model').querySelector('span').textContent=el('model').title=modelName(choice);
    el('mode-note').textContent=t(values.mode==='local' ? '仅生成本地报告和图表，不额外调用模型。' :
      values.mode==='custom' && !choice ? '选择本机 Agent 及模型，例如 Antigravity 的 Gemini。' :
      '取回后单独调用模型只读解读，不更改主对话设置。');
    const quick=el('toggle');
    quick.setAttribute('aria-checked',String(policy.enabled));
    quick.disabled=locked || Boolean(draft);
    quick.title=t(draft?'请先处理未保存的接续规则。':policy.enabled?'关闭自动整理':'开启自动整理');
    const summary=[policy.mode==='custom'?modelName(policy.choice):t(modes.get(policy.mode)),
      policy.patterns.length ? t(`已指定 ${policy.patterns.length} 条路径`) : t('自动筛选文件')];
    if (policy.enabled && (!project.enabled || project.status==='paused')) summary.push(t('接续恢复后生效'));
    el('summary').textContent=summary.join(' · ');
    syncExpanded();
    const issue=collectionIssue(draft?.collection);
    el('validation').hidden=!issue || (values.mode==='custom' && !choice);
    el('validation').textContent=t(issue);
    if (issue && !form.hidden && !options.open) openOptions(true);
  }
  return {read,draw,close,openOptions,expand};
}
