import test from "node:test";
import assert from "node:assert/strict";
import {createChatHistory} from "../frontend/chat/history.mjs";
import {createRequestQueue, requestForDraft, receiptSignature} from "../frontend/chat/request-queue.mjs";

const draft = {
  session_id:"s1", message:"Test", context:null, model:"research",
  file_ids:["one","two"], structure_ids:["A"],
};
const previous = {...draft, request_id:"r1"};

test("a matching composer retries idempotently, but its files, structures, model and context are authoritative", () => {
  assert.equal(requestForDraft(structuredClone(draft), previous),previous);
  for (const change of [
    {file_ids:["two","one"]}, {file_ids:["three"]}, {structure_ids:[]}, {structure_ids:["B"]},
    {session_id:"s2"}, {message:"Test 2"}, {model:"analysis"}, {context:"Another step"},
  ]) {
    const request = requestForDraft({...draft,...change},previous);
    assert.ok(request.request_id);
    assert.notEqual(request.request_id,previous.request_id);
    assert.deepEqual(request,{...draft, ...change, request_id:request.request_id});
  }
});

function setup(t, overrides = {}) {
  const saved = Object.getOwnPropertyDescriptor(globalThis,"document");
  Object.defineProperty(globalThis, "document", {configurable:true,value:{hidden:false}});
  t.after(() => {
    if (saved) Object.defineProperty(globalThis,"document",saved);
    else delete globalThis.document;
  });
  const state = {
    sessionId:"s1", navigation:1, accountVersion:1, turns:[], runs:[], outbox:[],
    loading:false, busy:false, loadedAt:"1", recovering:false,
  };
  const changes = [];
  const queue = createRequestQueue({
    state, history:createChatHistory({state, read:overrides.read, render:() => changes.push("details")}),
    onActivity(){}, onMetadata(){},
    onHistory:(id, session, recovering) => changes.push([id, session.title, recovering]),
    onAccepted:request => changes.push(request.request_id),
    render:options => changes.push(options),
    ...overrides,
  });
  return {state, changes, queue};
}

test("unconfirmed or foreign send responses cannot consume the active draft", async t => {
  let response;
  const {queue,state} = setup(t,{api:async () => response});
  for (response of [null, {}, {id:"r1"}, {id:"x",status:"completed"},
    {id:"r1",status:"queued",session_id:"other"}]) {
    await assert.rejects(queue.submit(previous),/响应不完整/);
    assert.deepEqual(state.outbox,[]);
  }
  response = {id:"r1",status:"queued",session_id:"s1"};
  await queue.submit(previous);
  await queue.submit(previous);
  assert.equal(state.outbox.length,1);
  assert.equal(state.outbox[0].body,previous);
});

test("a slow receipt cannot replace a newer send after busy clears", async t => {
  let resolve;
  const result = new Promise(ready => { resolve = ready; });
  const {state,queue,changes} = setup(t, {
    read:() => result,
    api:async () => ({id:"r1",session_id:"s1",status:"queued"}),
  });
  const polling = queue.sync();
  queue.startWrite();
  await queue.submit(previous);
  state.busy = false;
  resolve({updated_at:"1",requests:[]});
  await polling;
  assert.equal(state.outbox[0].body,previous);
  assert.deepEqual(changes,[]);
});

test("reconnect reads authoritative messages even with an identical receipt signature", async t => {
  const receipt = {updated_at:"1", requests:[]};
  const {state,queue,changes} = setup(t,{read:async url => {
    if (url.includes("/chat-requests")) return receipt;
    if (url.includes("/runs")) return [];
    return {title:"Recovered",updated_at:"1",messages:[{role:"user",content:"hello"}]};
  }});
  state.recovering = true;
  state.chatSignature = receiptSignature(receipt);
  await queue.sync();
  assert.equal(state.recovering,false);
  assert.equal(state.turns[0].text,"hello");
  assert.deepEqual(changes,[["s1","Recovered",true],{restore:true}]);
  await queue.sync();
  assert.equal(changes.length,2);
});
