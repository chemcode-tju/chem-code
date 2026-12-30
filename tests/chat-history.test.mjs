import test from "node:test";
import assert from "node:assert/strict";
import {setImmediate} from "node:timers/promises";
import {createChatHistory} from "../frontend/chat/history.mjs";

const saved = {updated_at:"1",messages:[
  {role:"user",content:"任务"}, {role:"assistant",content:"准备就绪"},
  {role:"assistant",content:"自动汇报"},
]};
const runs = ["准备就绪","自动汇报"].map((answer, i) => ({
  id:"r"+i, status:"completed", started_at:String(i), answer,
}));

function setup(read) {
  const state = {sessionId:"test", navigation:1, turns:[], runs:[], busy:false, loading:false};
  const frames = [];
  const history = createChatHistory({state, read, render:() => frames.push(state.turns)});
  return {state, frames, history};
}

function delayed() {
  let done;
  const wait = new Promise(resolve => { done = resolve; });
  return {wait, done};
}

test("unavailable traces never merge a background answer or block the original reply", async () => {
  const {history,state,frames} = setup(async path => {
    if (path.includes("runs?")) throw Error("timeout");
    return saved;
  });
  const response = await history.load("test", () => true);
  assert.equal(response.updated_at,"1");
  assert.deepEqual(state.turns.map(turn => turn.answer),["准备就绪","自动汇报"]);
  assert.equal(state.turns[1].background,true);
  assert.deepEqual(frames,[]);
});

test("delayed run details enhance only the exact visible history", async () => {
  const cases = [null,"navigation","replacement","reset","write"];
  await Promise.all(cases.map(async change => {
    const {wait,done} = delayed();
    const {history,state,frames} = setup(path => path.includes("runs?") ? wait : Promise.resolve(saved));
    await history.load("test",() => true);
    assert.deepEqual(state.runs,[]);
    if (change === "navigation") state.navigation++;
    if (change === "replacement") state.turns = [...state.turns];
    if (change === "reset") history.reset();
    if (change === "write") state.busy = true;
    done(runs);
    await setImmediate();
    assert.equal(frames.length, change ? 0 : 1);
    if (!change) {
      assert.deepEqual(state.turns.map(turn => turn.run.id),["r0","r1"]);
      assert.equal(state.turns[1].background,true);
    }
  }));
});

test("an old file link does not page forever or replace a more recent chat", async () => {
  const repeated = Array.from({length:100},(_,index) => ({id:String(index)}));
  const reads = [];
  const {history,frames} = setup(async path => {
    reads.push(path);
    assert.ok(reads.length <= 2);
    return repeated;
  });
  await history.includeRun("missing");
  assert.equal(reads.length,2);
  assert.equal(frames.length,0);
  const loading = delayed();
  const next = setup(async path => path.includes("runs?") ? runs : loading.wait);
  const result = next.history.includeRun("r0");
  await setImmediate();
  next.state.navigation++;
  loading.done(saved);
  assert.equal(await result,false);
  assert.equal(next.frames.length,0);
});

test("opening the source for a published file loads its earlier run page", async () => {
  const first = Array.from({length:100},(_,i)=>({id:String(i), status:"failed"}));
  const {history,state,frames} = setup(async path => {
    if (!path.includes("/runs?")) return saved;
    return path.includes("&offset=0&") ? first : runs;
  });
  assert.equal(await history.includeRun("r0"),true);
  assert.equal(frames.length,1);
  assert.equal(state.runs.length,102);
  assert.equal(state.turns[0].run.id,"r0");
});
