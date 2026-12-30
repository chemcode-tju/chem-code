import {buildTurns} from "../components/core.mjs";

// Coalesce the usual fast pair of responses. An optional trace cannot hold a chat
// behind the full request timeout if the service is busy loading tool details.
const detailGrace = 100;
const retryDelay = 15_000;
const deferred = Symbol("details pending");

export function createChatHistory({state, read, render}) {
  let current = null;

  function reset() {
    current = null;
    state.loadedAt = null;
  }

  async function details(base) {
    try {
      const runs = await read(base + "/runs?limit=100&compact=true");
      return Array.isArray(runs) ? runs : null;
    } catch {
      return null;
    }
  }

  function stillReading(entry) {
    return current === entry && entry.id === state.sessionId &&
      entry.navigation === state.navigation && entry.turns === state.turns;
  }

  async function enrich(entry, pending) {
    const runs = await pending;
    if (!stillReading(entry)) return;
    if (!runs || state.busy) {
      entry.retryAt = performance.now() + retryDelay;
      return;
    }
    current = null;
    if (!runs.length && !state.runs.length) return;
    state.runs = runs;
    state.turns = buildTurns(entry.messages, runs);
    render();
  }

  function retry() {
    const entry = current;
    if (!entry?.retryAt || !stillReading(entry) || performance.now() < entry.retryAt) return;
    entry.retryAt = null;
    void enrich(entry, details(entry.base));
  }

  async function load(id, isCurrent) {
    const base = "/sessions/" + encodeURIComponent(id);
    const entry = current = {base, id, navigation:state.navigation};
    const saved = read(base);
    const pending = details(base);
    const session = await saved;
    if (entry !== current || !isCurrent()) return null;

    let timer;
    const result = await Promise.race([
      pending,
      new Promise(resolve => { timer = setTimeout(() => resolve(deferred), detailGrace); }),
    ]);
    clearTimeout(timer);
    if (entry !== current || !isCurrent()) return null;

    // A failed read is distinct from a successful response containing zero runs.
    const ready = Array.isArray(result);
    const runs = ready ? result : state.loadedAt === session.updated_at ? state.runs : [];
    state.runs = runs;
    state.turns = buildTurns(session.messages, runs);
    state.loadedAt = session.updated_at;
    if (ready) current = null;
    else {
      entry.messages = session.messages;
      entry.turns = state.turns;
      if (result === deferred) void enrich(entry, pending);
      else entry.retryAt = performance.now() + retryDelay;
    }
    return session;
  }

  // The inspector can link to an output older than the compact page. A late
  // lookup must not repaint a different chat or replace a newer delivery.
  async function includeRun(target) {
    const {sessionId:id, navigation, turns} = state;
    const unchanged = () => state.sessionId === id && state.navigation === navigation &&
      state.turns === turns && !state.busy && !state.loading;
    if (!id || !unchanged()) return false;
    const base = "/sessions/" + encodeURIComponent(id);
    const runs = [];
    const seen = new Set();
    while (unchanged()) {
      const page = await read(base + "/runs?limit=100&offset=" + runs.length + "&compact=true");
      if (!unchanged()) return false;
      for (const run of page) {
        if (seen.has(run.id)) return true; // The page is stale or the run list changed.
        runs.push(run);
        seen.add(run.id);
      }
      if (!seen.has(target)) {
        if (page.length < 100) return true;
        continue;
      }
      const session = await read(base);
      if (!unchanged()) return false;
      current = null;
      state.runs = runs;
      state.turns = buildTurns(session.messages, runs);
      state.loadedAt = session.updated_at;
      render();
      return true;
    }
    return false;
  }

  return {load, reset, retry, includeRun};
}
