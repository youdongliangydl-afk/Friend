import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, realpathSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { PiHost } from '../src/pi/host';
import { configFromEnv } from '../src/pi/model-config';
import type { Settings, View } from '../src/pi/shared';

if (process.argv[2] !== '--live') throw Error('请显式指定 --live 以使用已配置的模型和公开检索服务。');
const model = configFromEnv();
if (!model) throw Error('未配置模型');
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-live-')));
const work = join(root, 'project');
mkdirSync(work);
const output = resolve(process.argv[3] || 'output/playwright/pi-live');
mkdirSync(output, { recursive: true });
const workerPath = resolve(process.env.PI_TEST_WORKER ?? 'dist-pi/worker.mjs');
const settings: Settings = {
  profiles: [{ id: 'environment', model: model.model, baseUrl: model.baseUrl, locked: false, active: true }],
  defaultMode: 'steer',
  permission: 'ask',
  webProvider: 'duckduckgo',
  webConfigured: true,
};
const config = { get: () => settings, model: () => model, web: () => ({ provider: 'duckduckgo' as const }) };
const create = () => new PiHost(root, workerPath, config, () => {});
let host = create();
const trace: unknown[] = [];
const token = randomUUID().slice(0, 10);
writeFileSync(join(work, 'notes.md'), 'Friend acceptance.\n最后一行的标识为 ' + token + '。\n');
async function wait(id: string, timeout = 150000) {
  const deadline = Date.now() + timeout;
  let streaming = false;
  while (Date.now() < deadline) {
    const v = host.view(id);
    streaming ||= !!v.delta;
    const pending = v.pending[0];
    if (pending) {
      if (pending.tool === 'write' && pending.target === join(work, 'report.md'))
        host.answer(id, pending.id, true);
      else {
        host.stop(id);
        throw Error('非预期操作 ' + pending.tool);
      }
    }
    if (!['running', 'starting', 'waiting'].includes(v.session.status)) {
      const summary = {
        status: v.session.status,
        error: v.session.error,
        streaming,
        messages: v.messages.map((m) => ({
          role: m.role,
          tool: m.tool,
          error: m.error,
          applied: m.applied,
          file: m.file,
          sources: m.sources,
          preview: m.text.slice(0, 260),
        })),
      };
      trace.push(summary);
      console.log(JSON.stringify(summary));
      assert.equal(v.session.status, 'idle');
      return v;
    }
    await delay(50);
  }
  throw Error('模型执行超时');
}
const answer = (view: View) => view.messages.findLast((m) => m.role === 'assistant')?.text ?? '';
try {
  const s = host.create({ workspace: work });
  host.send({
    type: 'send',
    id: s.id,
    text: '请用 read 读取项目中的 notes.md，原样回复最后一行的标识，别做其他事。',
  });
  const first = await wait(s.id);
  assert.ok(first.messages.some((m) => m.tool === 'read' && !m.error) && answer(first).includes(token));
  await host.close();
  host = create();
  assert.ok(host.view(s.id).messages.some((m) => m.text.includes(token)));
  host.send({ type: 'send', id: s.id, text: '不要重新调用工具，给我上一条回答中的标识。' });
  assert.ok(answer(await wait(s.id)).includes(token));
  if (!process.env.PI_TEST_READ_ONLY) {
    const paper = host.create({ workspace: work });
    host.send({
      type: 'send',
      id: paper.id,
      text: '请实际调用 academic_search 使用参数 source=arxiv, query=retrieval-augmented generation, count=5 检索论文，取检索结果中的一篇，用 fetch_url 读取其 arxiv.org/abs/ 页面。根据真实摘要写出标题、原文链接、方法和局限，注明局限是否为分析推测。用 write 保存为 report.md，最后简短汇报。只用这些工具。',
    });
    const done = await wait(paper.id, 220000);
    assert.ok(done.messages.some((m) => m.tool === 'academic_search' && !m.error && m.sources?.length));
    const body = readFileSync(join(work, 'report.md'), 'utf8');
    assert.ok(done.messages.some((m) => m.tool === 'fetch_url' && !m.error && m.sources?.length));
    assert.ok(done.messages.some((m) => m.tool === 'write' && m.applied));
    assert.ok(done.messages.some((m) => m.sources?.some((source) => body.includes(source.url))));
    writeFileSync(join(output, 'report.md'), body);
  }
  trace.push({ passed: true });
} finally {
  await host.close();
  writeFileSync(join(output, 'results.json'), JSON.stringify(trace, null, 2));
  rmSync(root, { recursive: true, force: true });
}
