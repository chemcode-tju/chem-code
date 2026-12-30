import {createCascadeMenu} from "../components/agent-menu.mjs";
import {t} from "../components/i18n.mjs";

const $ = id => document.getElementById(id);

export const filters = [
  ["all", "全部对话", "chat"],
  ["unread", "未读", "bell"],
  ["running", "运行中", "running"],
  ["drafts", "有草稿", "pen-line"],
  ["archived", "已归档", "folder"],
];
const sorts = [["updated", "最近更新"], ["created", "最近创建"], ["title", "按标题"]];

function initRename({state, api, refresh}) {
  const dialog = $("rename-session");
  const field = $("rename-session-title");
  const error = $("rename-session-error");
  const save = $("rename-session-save");
  const cancel = $("rename-session-cancel");
  let editing;

  function status(pending) {
    field.readOnly = pending;
    cancel.disabled = pending;
    save.disabled = pending || !field.value.trim();
  }
  function open(item) {
    editing = {id:item.id, previous:item.title, account:state.accountVersion};
    field.value = item.title;
    error.hidden = true;
    status(false);
    dialog.showModal();
    field.select();
  }
  function reset() {
    editing = null;
    dialog.close();
    field.value = "";
    error.textContent = "";
  }
  field.addEventListener("input", () => status(false));
  cancel.addEventListener("click", reset);
  dialog.addEventListener("cancel", event => {
    event.preventDefault();
    if (!field.readOnly) reset();
  });
  $("rename-session-form").addEventListener("submit", async event => {
    event.preventDefault();
    const request = editing;
    const title = field.value.trim();
    if (!request || field.readOnly || !title) return;
    if (title === request.previous) return reset();
    status(true);
    error.hidden = true;
    try {
      const result = await api(`/sessions/${encodeURIComponent(request.id)}/title`, {
        method:"PUT", body:JSON.stringify({previous:request.previous, title}),
      });
      if (request !== editing || request.account !== state.accountVersion) return;
      if (state.sessionId === request.id) $("conversation-title").textContent = result.title;
      reset();
      void refresh();
    } catch (failure) {
      if (request !== editing || request.account !== state.accountVersion) return;
      error.textContent = t(failure.message);
      error.hidden = false;
      status(false);
      field.focus();
      if (failure.status === 409) void refresh();
    }
  });
  return {open, reset};
}

/** One popup for the whole sidebar. Rows can be replaced by an activity refresh. */
export function createSessionActions({state, api, projects, refresh, toast, current, preferences,
  change, filter, onFilter, isUnread, setRead, locked, openWindow, showSummary}) {
  const options = $("session-options");
  const menu = createCascadeMenu(options, "session-menu", "start");
  const rename = initRename({state, api, refresh});
  const close = () => menu.close(true);
  const command = (label, icon, run) => ({
    label:t(label), icon, command:true, action() { close(); run(); },
  });
  function showOptions() {
    if (options.getAttribute("aria-expanded") === "true") return close();
    const view = preferences();
    const sorting = sorts.map(([key, name]) => ({
      label:t(name), selected:view.sort === key, action:() => {
        close();
        change(() => { view.sort = key; });
      },
    }));
    menu.open(t("对话显示选项"), [
      ...filters.map(([value, name, icon]) => ({
        label:t(name), icon, selected:filter() === value, action:() => { close(); onFilter(value); },
      })),
      {label:t("排序"), icon:"arrow-up-down", branch:true,
        action:() => menu.column(1, t("排序"), sorting)},
      command(view.showTime ? "隐藏更新时间" : "显示更新时间", "clock",
        () => change(() => { view.showTime = !view.showTime; })),
    ]);
  }

  function togglePin(item) {
    const view = preferences();
    change(() => {
      if (!view.pinned.delete(item.id)) {
        view.archived.delete(item.id);
        view.pinned.add(item.id);
        view.collapsed.delete("pinned");
      }
    });
  }
  function toggleArchive(item) {
    if (item.role) return;
    const view = preferences();
    const archived = view.archived.has(item.id);
    change(() => {
      if (!archived) {
        view.pinned.delete(item.id);
        view.archived.add(item.id);
      } else view.archived.delete(item.id);
    });
    toast(t(archived ? "已恢复到对话列表。" : "已归档。可在显示选项中恢复。"));
  }

  async function move(item, id) {
    const account = state.accountVersion;
    if (item.role || locked() || (item.projectId || "") === id) return;
    try {
      await projects.move(item.id, id);
      if (account === state.accountVersion) toast(t(id ? "已移入项目。" : "已从项目移出。"));
    } catch (error) {
      if (account === state.accountVersion) toast(t(error.message));
    }
  }

  function chooseProject(item) {
    const rows = projects.choices.map(project => ({
      label:project.name, noTranslate:true, searchText:project.name, icon:"folder",
      selected:item.projectId === project.id,
      action:() => { close(); void move(item, project.id); },
    }));
    if (item.projectId) rows.unshift(command("移出项目", "chat", () => void move(item, "")));
    menu.column(1, t("移动到项目"), rows, null, rows.length > 8 ? t("搜索项目") : "");
  }

  function run(action, item = current()) {
    if (!item) return;
    if (action === "pin") togglePin(item);
    if (action === "archive") toggleArchive(item);
    if (action === "read") setRead(item, isUnread(item));
    if (action === "rename" && !item.role && !locked()) rename.open(item);
    if (action === "window") openWindow(item);
  }

  function showMenu(item, anchor) {
    if (anchor.getAttribute("aria-expanded") === "true") return close();
    const view = preferences();
    const pinned = view.pinned.has(item.id);
    const archived = view.archived.has(item.id);
    const rows = [
      command(pinned ? "取消置顶" : "置顶对话", pinned ? "pin-off" : "pin", () => run("pin", item)),
      command(isUnread(item) ? "标为已读" : "标为未读", "bell", () => run("read", item)),
      ...(!state.auth.enabled ? [command("对话摘要", "info", () => showSummary(item, anchor))] : []),
      command("在新窗口打开", "external-link", () => run("window", item)),
    ];
    if (!item.role) {
      rows.push({...command("重命名对话", "pencil", () => run("rename", item)), disabled:locked()});
      if (projects.choices.length) rows.push({
        label:t("移动到项目"), icon:"folder", branch:true, disabled:locked(), action:() => chooseProject(item),
      });
      rows.push(command(archived ? "取消归档" : "归档对话", archived ? "rotate-ccw" : "folder",
        () => run("archive", item)));
    } else if (item.projectId) {
      rows.push(command("项目设置", "settings", () => projects.open(item.projectId, "settings")));
    }
    menu.open(t("对话操作"), rows, anchor);
  }
  options.addEventListener("click", showOptions);
  window.addEventListener("languagechange", () => menu.close());
  return {
    run, showMenu,
    get visible() { return menu.visible; },
    reset() { menu.close(); rename.reset(); },
  };
}
