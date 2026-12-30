import assert from "node:assert/strict";
import {test} from "node:test";
import {deferredPage} from "../frontend/workspace/pages.mjs";

function setup() {
  const events = [];
  let busy = false;
  const pending = [];
  const view = deferredPage({
    panel:{
      setAttribute() { busy = true; },
      removeAttribute() { busy = false; },
    },
    load() {
      const request = Promise.withResolvers();
      pending.push(request);
      return request.promise;
    },
    create(module) {
      events.push("create:" + module);
      return {reset() {events.push("clear");}};
    },
    enter(_view, context) { events.push("open:" + context); },
    leave() {events.push("close");},
    onError(error) {events.push(error.message);},
  });
  return {view, pending, events, busy:() => busy};
}

test("leaving during import cannot start a hidden queue or steal focus", async () => {
  const {view, pending, busy, events} = setup();
  const first = view.enter(1);
  assert.equal(busy(), true);
  view.leave();
  assert.equal(busy(), false);
  pending[0].resolve("monitor");
  await first;
  assert.deepEqual(events, []);
  assert.equal(view.current, undefined);
});

test("rapid back and forward shares one import and keeps only the last entry", async () => {
  const {view, pending, busy, events} = setup();
  const first = view.enter("old");
  view.leave();
  const later = view.enter("new");
  assert.equal(pending.length, 1);
  pending[0].resolve("results");
  await Promise.all([first,later]);
  assert.deepEqual(events, ["create:results", "open:new"]);
  assert.equal(busy(), false);
  view.reset();
  await view.enter("other");
  assert.equal(pending.length, 1);
  assert.deepEqual(events.slice(2), ["close","clear","open:other"]);
});

test("an old failed import is forgotten without reporting it in the next account", async () => {
  const {view, pending, busy, events} = setup();
  const first = view.enter("first");
  view.reset();
  pending[0].reject(new Error("old"));
  await first;
  assert.deepEqual(events, []);
  const retry = view.enter("next");
  pending[1].reject(new Error("current"));
  await retry;
  assert.equal(busy(), false);
  assert.deepEqual(events, ["current"]);
  const final = view.enter("again");
  pending[2].resolve("memory");
  await final;
  assert.deepEqual(events, ["current", "create:memory", "open:again"]);
});
