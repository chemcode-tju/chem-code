import test from "node:test";
import assert from "node:assert/strict";

import {ApiError, createApi} from "../frontend/components/api.mjs";

test("a late 401 from another login does not interrupt the active workspace", async () => {
  let version = 1;
  const errors = [];
  const api = createApi({
    version:() => version,
    onUnauthorized:error => errors.push(error),
    send:() => Response.json({error:{code:"authentication_required", message:"请登录。"}}, {status:401}),
  });
  const previous = api("/sessions");
  version++;
  await assert.rejects(previous, {status:401, code:"authentication_required"});
  assert.deepEqual(errors, []);
  await assert.rejects(api("/sessions"), {message:"请登录。"});
  assert.equal(errors.length, 1);
  assert.equal(errors[0].status, 401);
});

test("field-level validation metadata survives both current and older server responses", async () => {
  const data = {detail:[{loc:["body", "project_directory"], type:"value_error"}]};
  const api = createApi({send:() => Response.json(data, {status:422})});
  await assert.rejects(api("/projects"), err => {
    assert.ok(err instanceof ApiError);
    assert.equal(err.status, 422);
    assert.deepEqual(err.data, data);
    return true;
  });
});

test("no retry on write, no response body required on logout", async () => {
  const requests = [];
  const api = createApi({send:(path, options) => {
    requests.push([path, options]);
    return new Response(null, {status:204});
  }});
  assert.equal(await api("/auth/logout", {method:"POST", headers:{"X-Trace":"value"}}), null);
  assert.deepEqual(requests, [["/auth/logout", {method:"POST",
    headers:{"Content-Type":"application/json", "X-Trace":"value"}}]]);
});

test("cancelling a request or body read leaves the abort signal intact", async () => {
  const aborted = new DOMException("Stop", "AbortError");
  for (const send of [
    () => { throw aborted; },
    () => ({status:200, ok:true, json:() => Promise.reject(aborted)}),
  ]) {
    await assert.rejects(createApi({send})("/sessions"), err => err === aborted);
  }
});

test("truncated JSON and an offline service are reported as failed requests", async () => {
  for (const send of [
    () => new Response('{"status":', {headers:{"Content-Type":"application/json"}}),
    () => { throw new TypeError("network offline"); },
  ]) {
    await assert.rejects(createApi({send})("/health"), {name:"ApiError", status:0});
  }
});
