// Exercises the Pi provider projection separately from the persisted desktop receipts.
import { strict as assert } from 'node:assert';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fixture, isolatedApp, eventually, repo, tool } from './pi-desktop-fixture.mjs';
const exe = process.argv[2] || undefined;
const dir = resolve(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'ptc-reuse');
mkdirSync(dir, { recursive: true });
const sourceSha256 = JSON.parse(
  readFileSync(
    exe
      ? resolve(dirname(exe), '../Resources/app/dist-pi/build-info.json')
      : join(repo, 'dist-pi/build-info.json'),
  ),
).sourceSha256;
const report = { passed: false, sourceSha256, calls: [], errors: [] };
const paths = Array.from({ length: 24 }, (_, i) => 'part-' + i + '.txt');
const inputs = [['合格', '待核对'], ['合格'], ['"合格"']];
const server = await fixture((body, i) => {
  if (i < 3) return tool('ptc_checkpoint', { paths, count: inputs[i] }, 'batch-' + i);
  return '合格 48 项，待核对 24 项。';
});
const client = await isolatedApp(server, exe, { hidden: true });
try {
  const { page } = await client.launch();
  const field = page.getByRole('textbox', { name: '输入消息', exact: true });
  await field.waitFor();
  const snapshot = await page.evaluate(() => window.friendPi.snapshot());
  const target = snapshot.sessions.find((s) => s.kind === 'chat');
  assert(target.workspace.startsWith(client.root + '/'));
  for (const f of paths) writeFileSync(join(target.workspace, f), '合格 待核对 合格');
  await field.fill('统计合格和待核对，再分别检查原词和带引号的原词。');
  await field.press('Enter');
  const current = await eventually(
    async () => {
      const v = await page.evaluate((id) => window.friendPi.view(id), target.id);
      assert.notEqual(v.session.status, 'failed', v.session.error);
      return v.messages.length > 1 && v.session.status === 'idle' && v;
    },
    '未完成',
    30000,
  );
  const receipts = current.messages.filter((m) => m.tool === 'ptc_checkpoint');
  assert.equal(receipts.length, 3);
  assert.equal(server.requests.length, 4);
  for (let i = 0; i < 3; i++) {
    const previous = server.requests[i].body;
    const next = server.requests[i + 1].body;
    assert.deepEqual(previous.tools, next.tools);
    assert.deepEqual(previous.messages, next.messages.slice(0, previous.messages.length));
    const raw = JSON.parse(receipts[i].text);
    const model = JSON.parse(next.messages.at(-1).content);
    for (const k of ['cached', 'failed', 'totals', 'countedLiterals']) assert.deepEqual(model[k], raw[k]);
    assert.equal(raw.failed, 0);
    assert(raw.items.every((x) => x.sha256.length === 64));
    report.calls.push({
      cached: model.cached,
      count: model.countedLiterals,
      totals: model.totals,
      bytes: Buffer.byteLength(next.messages.at(-1).content),
      rawBytes: Buffer.byteLength(receipts[i].text),
      reference: model.sameFileHashesAsToolCall,
      related: model.relatedCount?.cached,
    });
    if (i === 1) {
      assert.equal(raw.cached, 24);
      assert.deepEqual(raw.totals.counts, [48]);
      assert.equal(model.sameFileHashesAsToolCall, 'batch-0');
      assert(model.items.every((x) => x.cached && x.counts.length === 1 && x.counts[0] === 2 && x.sha256 === undefined));
    }
    if (i === 2) {
      assert.equal(raw.cached, 0);
      assert.deepEqual(raw.totals.counts, [0]);
      assert.equal(raw.relatedCount.literal, '合格');
      assert.deepEqual(raw.relatedCount.hits, Array(24).fill(2));
      assert.equal(model.relatedCount.cached, 24);
    }
  }
  const card = page.locator('.pi-tool-card').last();
  await card.evaluate((el) => {
    let e = el.parentElement;
    while (e) {
      if (e instanceof HTMLDetailsElement) e.open = true;
      e = e.parentElement;
    }
    el.querySelector('details').open = true;
  });
  const block = card.locator('.pi-checkpoint-summary');
  await block.locator('summary').first().click();
  await block.getByText(/原词包含引号/).waitFor();
  await card.screenshot({ path: join(dir, 'literal.png'), scale: 'css' });
  assert.deepEqual(server.errors, []);
  report.passed = true;
  console.log('PASS', report.calls);
} finally {
  report.errors.push(...server.errors.map(String));
  writeFileSync(join(dir, 'result.json'), JSON.stringify(report, null, 2));
  await client.close();
  await server.close();
}
