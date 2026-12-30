/** The palette and inline / menu use the same availability rules.
 * Actions open a view or picker. None submits a prompt or starts an operation.
 */
const $ = id => document.getElementById(id);
const click = id => () => $(id).click();

export function workspaceCommands({state, isChat, locked, projects, desk, inspector, chat, settings, tools, upload, expand, sidebar}) {
  const actions = [];
  function add(id, name, icon, run, keywords = "") {
    actions.push({id, name, icon, run, keywords:id + " " + keywords});
  }

  if (isChat) {
    if (!$("agent-picker").disabled) add("model","切换模型与推理强度","model",click("agent-picker"),"模型 agent reasoning");
    if (!$("permission-picker").disabled) add("permissions","执行权限","shield",click("permission-picker"),"approval 审批");
    if (!$("composer-add").disabled) add("upload","上传文件","paperclip",upload,"attach 附件");
    if (state.health?.chat_tools) add("prompts","常用提示词","clipboard-list",() => tools("prompts"),"templates prompt 模板");
    add("files","浏览工作区文件","files",() => inspector.select("file"),"文件夹 explorer");
    if (!$("chat-summary-toggle").hidden && !$("chat-summary-toggle").disabled) {
      add("details","对话摘要","info",click("chat-summary-toggle"),"host folder server directory monitor 主机 服务器 工作目录 文件夹 作业监控");
    } else if (!$("location-choices").hidden && !$("host-picker").disabled) {
      add("folder","选择工作目录","folder-open",click("folder-picker"),"directory 文件夹");
      add("host","选择服务器","servers",click("host-picker"),"server 主机");
      add("monitor","选择作业监控位置","radar",click("monitor-picker"),"queue 监控");
    }
    const project = projects.current;
    if (project?.lead_id) {
      add("project","项目概览","panel",() => desk.open("threads"),"overview 项目 进展");
      if (!locked) add("task","新建子任务","branch-plus",click("project-delegate"),"thread 分工");
      if (!$("desk-tab-watch").hidden) add("watch","自动接续","workflow",() => desk.open("watch"),"wake batch 批次");
      if (project.lead_id !== state.sessionId && !locked) add("lead","返回主对话","chat",click("project-return"),"main 主项目");
      add("memory","项目记忆","memory",() => projects.open(project.id,"memory"),"goal 目标");
    }
    if (project) add("space","资料空间","library",click("project-materials"),"materials 报告 空间");
    if (!$("context-ring").hidden && $("agent-picker").dataset.grouped !== "true") {
      add("context","上下文用量","info",click("context-ring"),"tokens 压缩");
    }
    if (state.sessionId) {
      add("side","侧边对话","chat",() => inspector.select("side"),"sidechat");
      add("plan","计算方案","map",() => inspector.select("calculation"),"steps 步骤");
      add("results","对话成果","flask",() => inspector.select("results"),"outputs 结果");
    }
    add("expand","展开或收起输入框","expand",expand,"draft 草稿");
  }
  if (state.health?.chat_tools) {
    add("search","搜索对话","find",() => tools("search"),"find 查找");
    add("marks","研究摘录","bookmark",() => tools("marks"),"highlights 书签 批注");
    if (state.sessionId) add("export","导出对话","download",() => tools("export"),"markdown html 保存");
  }
  if (!locked) {
    add("new","新聊天","plus-message",chat,"chat 新对话");
    add("new-project","新建项目","folder-plus",click("new-project"),"new project");
  }
  if (!$("open-terminal").hidden) add("terminal","服务器终端","terminal",click("open-terminal"),"ssh");
  add("sidebar","展开或收起侧栏","left-panel",sidebar,"navigation");
  add("settings","设置","settings",() => settings("appearance"),"preferences appearance font theme palette 偏好 外观 字体 字号 主题配色 语言");
  return actions;
}
