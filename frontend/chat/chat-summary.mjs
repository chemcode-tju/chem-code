import {createAnchoredPanel} from "../components/agent-menu.mjs";
import {t} from "../components/i18n.mjs";
import {hostLabel} from "../projects/project-view.mjs";

const $ = id => document.getElementById(id);

// An empty project chat is already scoped, even when it has no messages yet.
export function offersLocation(state) {
  return !state.auth.enabled && !state.sessionId && !state.draftProject && !state.loading && !state.pending;
}

/** Use actual agent bindings. A project's folder and a worker's remote target
 * are not necessarily the directory or host that is running the conversation. */
export function summaryFields(project, id, binding, inventory) {
  const thread = project?.threads?.find(item => item.id === id);
  const host = key => hostLabel(key, inventory.hosts);
  const fields = [];
  if (project?.name) fields.push(["所属项目", project.name]);
  if (binding) {
    const model = binding.group?.length
      ? binding.group.map(member => member.name).join(" · ")
      : binding.model || inventory.agents?.find(agent => agent.id === binding.instance_id)?.name || binding.backend;
    fields.push(["运行主机", host(binding.host_id || "local")]);
    fields.push(["工作目录", binding.directory || t("默认工作目录")]);
    if (thread?.compute_host) fields.push(["计算目标", host(thread.compute_host)]);
    const monitor = binding.monitor_host;
    fields.push(["作业监控", monitor && monitor !== "auto" ? host(monitor) : t("自动 · 跟随 Agent 主机")]);
    if (model) fields.push([binding.group?.length ? "群组" : "模型", model]);
  }
  return fields;
}

export function createChatSummary({state, api, projects, selection, toast}) {
  const button = $("chat-summary-toggle"), native = $("native-summary-anchor");
  const panel = $("chat-summary"), choices = $("location-choices");
  const values = $("summary-values"), status = $("summary-status"), options = $("summary-location");
  const adjust = $("summary-adjust"), copy = $("summary-copy");
  let request = null;
  const popup = createAnchoredPanel(button, panel, "start", () => {
    request?.controller.abort();
    request = null;
    native.hidden = true;
    button.setAttribute("aria-expanded", "false");
    editing(false);
    values.replaceChildren();
    $("chat-summary-title").textContent = "";
  });

  function editing(active) {
    if (active && !options.contains(choices)) options.append(choices);
    if (!active && options.contains(choices)) $("chat-form").prepend(choices);
    choices.hidden = !active && !offersLocation(state);
    choices.classList.toggle("composer-header", !active);
    options.hidden = !active;
    values.hidden = active;
    adjust.setAttribute("aria-expanded", String(active));
  }

  function renderFields(fields) {
    const localized = fields.map(([label, value]) => [t(label), value]);
    // Keep text selection intact while background activity refreshes.
    const signature = JSON.stringify(localized);
    if (signature === request.signature) return;
    request.signature = signature;
    const fragment = document.createDocumentFragment();
    for (const [label, value] of localized) {
      const term = document.createElement("dt");
      const content = document.createElement("dd");
      term.textContent = label;
      content.setAttribute("data-no-i18n", "");
      content.textContent = value;
      fragment.append(term, content);
    }
    values.replaceChildren(fragment);
  }

  function draw() {
    const {item, current, loading, error} = request;
    const binding = current ? selection() : request.binding;
    const title = current ? $("conversation-title").textContent : item.title;
    const heading = $("chat-summary-title");
    if (heading.textContent !== title) heading.textContent = title;
    renderFields(summaryFields(projects.forChat(item.id), item.id, binding, projects.inventory));
    const reading = loading || (current && state.metadataLoading);
    status.hidden = !!binding && !error;
    status.textContent = status.hidden ? "" : t(reading ? "正在读取…" : "未能读取对话位置。");
    copy.hidden = !binding?.directory;
    adjust.hidden = !current || !binding;
    adjust.disabled = $("host-picker").disabled;
    popup.reposition();
  }

  function sync() {
    const blank = offersLocation(state);
    button.hidden = state.loading || !(state.sessionId || state.draftProject);
    button.disabled = !!state.auth.enabled;
    if (request && (state.auth.enabled || request.navigation !== state.navigation || request.account !== state.accountVersion ||
        request.current && button.hidden)) popup.close();
    if (blank && choices.parentElement !== $("chat-form")) $("chat-form").prepend(choices);
    const edit = request?.current && !options.hidden;
    choices.hidden = !blank && !edit;
    if (request) draw();
  }

  async function show(item, anchor) {
    if (state.auth.enabled) return;
    popup.close();
    const current = (item.id || null) === state.sessionId && !button.hidden;
    if (anchor === native) native.hidden = false;
    const snapshot = {item, current, loading:!current, controller:new AbortController(),
      navigation:state.navigation, account:state.accountVersion};
    request = snapshot;
    editing(false);
    draw();
    popup.open(anchor);
    if (!popup.visible) return;
    if (anchor === native) button.setAttribute("aria-expanded", "true");
    panel.focus({preventScroll:true});
    // Inspect another row without switching sessions, reading messages, or marking it read.
    if (current) return;
    try {
      snapshot.binding = await api("/api/agents/sessions/" + encodeURIComponent(item.id),
        {signal:snapshot.controller.signal});
    } catch {
      snapshot.error = true;
    }
    if (request !== snapshot) return;
    snapshot.loading = false;
    draw();
  }

  button.onclick = () => {
    if (button.hidden) return;
    if (request?.current) return popup.close(true);
    const nativeBar = document.documentElement.dataset.nativeToolbar === "1";
    if (nativeBar) {
      const x = Number(button.dataset.anchorX);
      native.style.left = Number.isFinite(x) && x > 0 ? x + "px" : "";
    }
    void show({id:state.sessionId}, nativeBar ? native : button);
  };
  button.oncontextmenu = event => { event.preventDefault(); button.click(); };
  $("summary-close").onclick = () => popup.close(true);
  copy.onclick = async () => {
    const path = (request?.current ? selection() : request?.binding)?.directory;
    if (!path) return;
    try {
      await navigator.clipboard.writeText(path);
      toast(t("已复制"));
    } catch { toast(t("复制失败，请手动选择内容。")); }
  };
  adjust.onclick = () => {
    if (!request?.current || adjust.disabled) return;
    editing(options.hidden);
    popup.reposition();
    if (!options.hidden) $("host-picker").focus({preventScroll:true});
  };
  window.addEventListener("languagechange", () => { if (request) draw(); });
  return {sync, show, close:() => popup.close()};
}
