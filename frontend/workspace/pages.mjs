import {t} from "../components/i18n.mjs";

/** A page can be left, reopened, or signed out while its first import is pending. */
export function deferredPage({panel, load, create, enter, leave, onError}) {
  let instance, loading, revision = 0;
  function busy(value) {
    if (value) panel.setAttribute("aria-busy", "true");
    else panel.removeAttribute("aria-busy");
  }
  return {
    get current() { return instance; },
    async enter(context) {
      const visit = ++revision;
      try {
        if (!instance) {
          busy(true);
          const request = loading ??= load();
          const module = await request.finally(() => {
            if (loading === request) loading = null;
          });
          if (visit !== revision) return;
          instance = create(module);
          busy(false);
        }
        await enter(instance, context);
      } catch (error) {
        if (visit !== revision) return;
        loading = null;
        busy(false);
        onError(error);
      }
    },
    leave() {
      revision++;
      busy(false);
      if (instance) leave(instance);
    },
    reset() {
      this.leave();
      instance?.reset?.();
    },
  };
}

export function createSecondaryPages({
  workspaces, state, api, markdown, toast, openResult, navigate, openSession, updateLocation, projects,
}) {
  const page = (name, options) => deferredPage({
    panel:document.getElementById(workspaces[name].panel),
    onError:() => toast(t("无法打开工作空间")),
    ...options,
  });
  const show = {enter:view => view.show(true), leave:view => view.show(false)};
  const monitor = page("monitor", {
    load:() => import("./compute/job-monitor.mjs"),
    create:module => module.initJobMonitor(() => state.sessionId),
    ...show,
  });
  const board = page("board", {
    load:() => import("./compute/job-board.mjs"),
    create:module => module.initJobBoard(),
    ...show,
  });
  const memory = page("memory", {
    load:() => import("./memory.mjs"),
    create:module => module.createMemoryWorkspace({api, markdown, updateLocation, openSession}),
    enter:view => view.activate(location.search),
    leave:view => view.closeDialogs(),
  });
  const research = page("research", {
    load:() => import("./research.mjs"),
    create(module) {
      const view = module.createResearch({api, toast, open:openResult});
      view.projects(projects());
      return view;
    },
    enter:(view, context) => view.activate(context?.session),
    leave:view => view.deactivate(),
  });
  return {
    routes:{monitor, board, memory, research},
    compareSession() {
      navigate("research", {session:state.sessionId});
    },
    researchShortcut() {
      if (document.getElementById(workspaces.research.panel).hidden) navigate("research");
      else research.current?.shortcut();
    },
    projectsChanged:items => research.current?.projects(items),
    reset() {
      for (const view of [monitor, board, memory, research]) view.reset();
    },
  };
}
