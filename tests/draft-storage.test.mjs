import test from "node:test";
import assert from "node:assert/strict";

import {createDraftStorage} from "../frontend/chat/draft-storage.mjs";

function setup(t) {
  const store = new Map();
  const old = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {configurable:true, value:{
    getItem:key => store.get(key) ?? null,
    setItem:(key, text) => store.set(key, text),
    removeItem:key => store.delete(key),
  }});
  t.after(() => {
    if (old) Object.defineProperty(globalThis, "localStorage", old);
    else delete globalThis.localStorage;
  });
  const state = {sessionId:null, auth:{}, loading:false};
  const input = {value:""};
  const selected = {delivery:null, resized:0};
  const api = createDraftStorage({
    state, input,
    changed:key => { selected.changed = key; },
    resize:() => { selected.resized++; },
    delivery:{
      snapshot:() => selected.delivery,
      restore:data => { selected.delivery = data; },
    },
  });
  return {store, input, state, selected, ...api};
}

test("old drafts remain separate across new chats, projects, conversations and users", t => {
  const {state, input, saveDraft, restoreDraft, draftKey} = setup(t);
  assert.equal(draftKey(), "chemistry.draft.local.new");
  input.value = "新对话";
  saveDraft();
  state.draftProject = "project1";
  assert.equal(draftKey(), "chemistry.draft.local.new.project1");
  input.value = "项目草稿";
  saveDraft();
  state.sessionId = "session2";
  assert.equal(draftKey(), "chemistry.draft.local.session2");
  restoreDraft();
  assert.equal(input.value, "");
  state.sessionId = null;
  state.auth.user = {id:"alice"};
  restoreDraft();
  assert.equal(input.value, "");
  state.auth.user = null;
  restoreDraft();
  assert.equal(input.value, "项目草稿");
  state.draftProject = null;
  restoreDraft();
  assert.equal(input.value, "新对话");
});

test("only a matching receipt restores; loading cannot overwrite an existing draft", t => {
  const {store, state, input, selected, saveDraft, restoreDraft, draftKey} = setup(t);
  const request = {request_id:"r1", session_id:"s1", message:"能量", file_ids:["f"]};
  state.sessionId = "s1";
  input.value = "能量";
  saveDraft(request);
  input.value = "other";
  state.loading = true;
  saveDraft();
  state.loading = false;
  restoreDraft();
  assert.equal(input.value, "能量");
  assert.deepEqual(state.pending.request, request);
  assert.equal(selected.changed, "s1");
  const source = store.get(draftKey());
  state.sessionId = "s2";
  store.set(draftKey(), source);
  restoreDraft();
  assert.equal(state.pending, null);
});

test("adopting a new chat never deletes a newer draft written in another window", t => {
  const {store, input, saveDraft, consumeBlank, draftKey} = setup(t);
  input.value = "First draft";
  saveDraft();
  input.value = "Another draft";
  consumeBlank();
  assert.equal(JSON.parse(store.get(draftKey())).text,"First draft");
  input.value = "First draft";
  consumeBlank();
  assert.equal(store.has(draftKey()),false);
});

test("corrupt storage never leaks the prior conversation's delivery target", t => {
  const {store, state, selected, input, draftKey, restoreDraft} = setup(t);
  selected.delivery = {receipt:{run_id:"old"}};
  state.outbox = [{id:1}];
  state.pending = {message:"old"};
  store.set(draftKey(), "{");
  restoreDraft();
  assert.equal(selected.delivery, undefined);
  assert.equal(state.pending, null);
  assert.deepEqual(state.outbox, []);
  assert.equal(input.value, "");
  assert.equal(selected.resized, 1);
  assert.equal(store.get(draftKey()), "{");
});
