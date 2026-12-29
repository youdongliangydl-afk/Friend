// test/pi-model-catalog.test.ts
import { test } from "node:test";
import * as assert from "node:assert/strict";
import { parseModelCatalog as parse } from "../src/pi/model-catalog";

test("两类目录：按 ID 而非显示名去重，保留自定义命名空间", () => {
  assert.deepEqual(parse({
    data: [{ id: "team/custom-v2:fast", name: "同名", context_length: 8192, max_output_tokens: 512 }],
    models: [
      { name: "models/custom-v2", displayName: "同名", inputTokenLimit: 4096, outputTokenLimit: 256 },
      { name: "models/custom-v2", displayName: "另一名称", access: { status: "denied" } },
    ],
  }), [
    { id: "team/custom-v2:fast", name: "同名", contextWindow: 8192, maxOutputTokens: 512 },
    { id: "custom-v2", name: "同名", contextWindow: 4096, maxOutputTokens: 256, denied: true },
  ]);
});

test("窗口、输入、输出、价格不互换；显式规格冲突时不猜测", () => {
  assert.deepEqual(parse([
    { id: "a", context_window: 100, max_input_tokens: 70, max_output_tokens: 20 },
    { id: "b", max_input_tokens: 70, max_tokens: 90, pricing: { context_length: 100 } },
    { id: "c", context_window: 80, context_length: 90, inputTokenLimit: 70, outputTokenLimit: 10 },
    { id: "d", context_window: 20, max_output_tokens: 30 },
    { id: "e", max_output_tokens: 30, outputTokenLimit: 20 },
  ]), [
    { id: "a", contextWindow: 100, maxOutputTokens: 20 }, { id: "b" },
    { id: "c", maxOutputTokens: 10 }, { id: "d" }, { id: "e" },
  ]);
  for (const bad of ["1024", 0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, true, {}]) {
    assert.deepEqual(parse([{ id: "a", context_window: bad, outputTokenLimit: bad }]), [{ id: "a" }]);
  }
});

test("图片仅按输入能力；访问拒绝仅按型号；推理档位过滤去重", () => {
  const levels = ["none", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
  assert.deepEqual(parse({ denied: true, data: [
    { id: "a", input_modalities: ["text", "image"], supported_reasoning_efforts: [...levels, "high", {}, "other"] },
    { id: "b", capabilities: { supports_images: true }, denied: true },
    { id: "c", supports_images: false, input_modalities: ["image"] },
    { id: "d", output_modalities: ["image"], supports_images: "true", denied: "true", status: "offline" },
    { id: "e", capabilities: { supports_images: false } },
  ] }), [
    { id: "a", supportsImages: true, reasoningEffortLevels: levels },
    { id: "b", supportsImages: true, denied: true }, { id: "c" }, { id: "d" },
    { id: "e", supportsImages: false },
  ]);
});

test("忽略非目录、继承字段、危险文本和多余元数据", () => {
  for (const bad of [null, "catalog", { data: {} }, { models: [null, 1, {}, { id: [] }] }]) {
    assert.deepEqual(parse(bad), []);
  }
  const inherited: unknown = Object.create({ id: "inherited" });
  const injected: unknown = JSON.parse('{"id":"clean","__proto__":{"denied":true},"api_key":"private"}');
  assert.deepEqual(parse([
    inherited, injected, { id: "__proto__" }, { id: "file:///tmp/config" }, { id: "sk-private" },
    { id: "x".repeat(257) }, { id: "ok", name: "sk-private", base_url: "localhost:8080" },
  ]), [{ id: "clean" }, { id: "ok" }]);
});

test("最多 1000 个不同 ID；达到上限后仍处理已收录型号的拒绝", () => {
  const rows = Array.from({ length: 1001 }, (_, i) => ({ id: `custom-${i}` }));
  const items = parse({ data: [rows[0], ...rows, { id: "custom-0", denied: true }] });
  assert.equal(items.length, 1000);
  assert.deepEqual(items[0], { id: "custom-0", denied: true });
  assert.equal(items.at(-1)?.id, "custom-999");
});

test('subscription catalogs use visible slugs, retain response order and declared reasoning choices',()=>{
  assert.deepEqual(parse({models:[{slug:'visible',visibility:'list',display_name:'Model A',supported_reasoning_efforts:[{effort:'high'}]},
    {slug:'hidden',visibility:'hide'}]}),[{id:'visible',name:'Model A',reasoningEffortLevels:['high']}]);
});
