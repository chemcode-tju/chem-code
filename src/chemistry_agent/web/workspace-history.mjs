// Navigation is private to this window. Never cross the server's origin, an
// account change, or a settings history entry when choosing a previous chat.
const $ = id => document.getElementById(id);
const same = (a, b) => a && b && a.workspace === b.workspace && a.session === b.session && a.project === b.project;

export function createWorkspaceHistory({current, visit, locked, available}) {
  let routes = [], index = -1, moving = null;
  const back = $("navigate-back"), forward = $("navigate-forward");

  function next(direction) {
    let candidate = index + direction;
    while (routes[candidate] && (!available(routes[candidate]) || same(routes[index], routes[candidate]))) {
      candidate += direction;
    }
    return routes[candidate] ? candidate : -1;
  }

  function sync() {
    const disabled = Boolean(moving || locked());
    back.disabled = disabled || next(-1) === -1;
    forward.disabled = disabled || next(1) === -1;
  }

  function record({replace = false} = {}) {
    if (moving) return;
    const entry = current();
    if (!same(routes[index], entry)) {
      if (replace && index >= 0) routes[index] = entry;
      else {
        routes.splice(index + 1, routes.length, entry);
        if (routes.length > 150) routes.shift();
        index = routes.length - 1;
      }
    }
    sync();
  }

  async function go(direction) {
    const target = next(direction);
    if (moving || locked() || target === -1) return;
    const route = moving = routes[target];
    sync();
    try {
      await visit(route);
    } finally {
      // A sign-out or a different navigation can supersede a slow read.
      if (moving === route) {
        moving = null;
        if (same(route, current())) {
          index = target;
          sync();
        } else {
          routes.splice(target, 1);
          if (target < index) index--;
          record();
        }
      }
    }
  }

  function reset() {
    routes = [];
    index = -1;
    moving = null;
    back.disabled = forward.disabled = true;
  }

  back.addEventListener("click", () => void go(-1));
  forward.addEventListener("click", () => void go(1));
  return {record, sync, reset};
}
