// test/pi-plan-request.test.ts
import * as assert from "node:assert/strict";
import { test } from "node:test";
import { planRequest } from "../src/pi/plan-request.js";

const endpoint = "https://api.openai.com/v1/responses";
const failure = { name: "TypeError", message: "Invalid plan request" };
const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });

test("转换消息与原生函数，保留其他字段，不修改原请求", () => {
  const tools = [{ type: "function", name: "lookup", parameters: { type: "object" }, strict: true }];
  const input = [{ role: "system", content: "rules" }, { role: "user", content: "hello" }];
  const removed = [
    "background", "conversation", "max_output_tokens", "max_tool_calls", "metadata",
    "moderation", "multi_agent", "prompt", "prompt_cache_retention", "safety_identifier",
    "temperature", "top_logprobs", "top_p", "truncation", "user", "previous_response_id",
  ];
  const payload = {
    ...Object.fromEntries(removed.map(key => [key, 1])),
    model: "test", input, tools, tool_choice: "required", stream: false, store: true,
  };
  const headers = new Headers({
    Authorization: "Bearer synthetic", "Content-Type": "application/json", "Content-Length": "1",
  });
  const { signal } = new AbortController();
  const init: RequestInit = { ...post(payload), headers, signal, redirect: "error" };
  const out = planRequest(new URL(endpoint), init);

  assert.ok(typeof out.body === "string");
  assert.deepEqual(JSON.parse(out.body), {
    model: "test", stream: true, store: false,
    input: [
      { type: "additional_tools", role: "developer", tools },
      { role: "developer", content: "rules" },
      { role: "user", content: "hello" },
    ],
  });
  const sent = new Headers(out.headers);
  assert.equal(sent.get("authorization"), "Bearer synthetic");
  assert.equal(sent.get("content-type"), "application/json");
  assert.equal(sent.has("content-length"), false);
  assert.equal(out.signal, signal);
  assert.equal(out.redirect, "error");
  assert.equal(headers.get("content-length"), "1");
  assert.equal(init.body, JSON.stringify(payload));
});

test("继承 Request 的方法、headers 和 signal，但不读取其流式 body", () => {
  const request = new Request(endpoint, {
    ...post({ input: [] }),
    headers: { "X-Test": "original", "Content-Length": "999" },
    cache: "no-store",
  });
  assert.throws(() => planRequest(request), failure);
  assert.equal(request.bodyUsed, false);

  const out = planRequest(request, { body: JSON.stringify({ input: [], tools: [] }) });
  assert.equal(out.signal, request.signal);
  const effective = new Request(request, out);
  assert.equal(effective.method, "POST");
  assert.equal(effective.cache, "no-store");
  assert.equal(effective.headers.get("x-test"), "original");
  assert.equal(effective.headers.has("content-length"), false);
  assert.ok(typeof out.body === "string");
  assert.deepEqual(JSON.parse(out.body), { input: [], stream: true, store: false });
});

test("拒绝非确切路由、非 POST 和无效 body，错误不回显输入或授权", () => {
  const valid = post({ input: [] });
  for (const url of [
    endpoint + "/", endpoint + "?token=private", endpoint + "#private",
    endpoint.replace("https:", "http:"), endpoint.replace("api.openai.com", "example.invalid"),
  ]) {
    assert.throws(() => planRequest(url, valid), failure);
  }
  for (const init of [
    { body: valid.body }, { ...valid, method: "GET" }, { method: "POST" },
    { method: "POST", body: new TextEncoder().encode('{"input":[]}') },
    { method: "POST", body: "private malformed JSON" },
    post(null), post([]), post({}), post({ input: "private" }),
    { ...valid, headers: { "bad header": "Bearer private" } },
  ] satisfies RequestInit[]) {
    assert.throws(() => planRequest(endpoint, init), failure);
  }
});

test("拒绝非函数、混合工具列表及 input 中预置的额外工具", () => {
  const fn = { type: "function", name: "lookup" };
  for (const tools of [null, fn, [null], [{ type: "web_search" }], [fn, { type: "mcp" }]]) {
    assert.throws(() => planRequest(endpoint, post({ input: [], tools })), failure);
  }
  const input = [{ type: "additional_tools", role: "developer", tools: [{ type: "mcp" }] }];
  assert.throws(() => planRequest(endpoint, post({ input })), failure);
});
