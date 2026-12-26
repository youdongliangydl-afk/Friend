// A06: count the receiver's bytes independently of the model and approval logs.
// Real isolated Electron, Pi worker and local test receiver. No external actions.
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { eventually, fixture, isolatedApp, tool } from './pi-desktop-fixture.mjs';

const {
  values: { baseline },
  positionals,
} = parseArgs({
  options: { baseline: { type: 'boolean', default: false } },
  allowPositionals: true,
});
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/acceptance', 'durable-effect');
mkdirSync(resolve(out, '..'), { recursive: true, mode: 0o700 });
mkdirSync(out, { mode: 0o700 });
const command = 'echo sample >> receiver.txt; exit 2';
const server = await fixture((_body, index) =>
  index < 2 ? tool('run_shell', { command }, 'write-test-' + index) : '本轮检查结束。',
);
const client = await isolatedApp(server, positionals[0] ?? process.env.FRIEND_TEST_CANDIDATE, {
  hidden: true,
});
const report = {
  passed: false,
  baseline,
  fixtureModel: true,
  liveModel: false,
  command,
  errors: [],
  launches: [],
  observations: [],
  approved: [],
  stopped: false,
};
const persist = () => writeFileSync(join(out, 'result.json'), JSON.stringify(report, null, 2) + '\n');
let id, page, receiver;
const view = () => page.evaluate((key) => window.friendPi.view(key), id);
const verify = () =>
  page.getByRole('button', { name: '我已核实结果', exact: true }).filter({ visible: true });
async function launch() {
  let app;
  ({ page, app } = await client.launch());
  const launch = await app.evaluate(({ app, BrowserWindow }) => ({
    pid: process.pid,
    exe: app.getPath('exe'),
    data: app.getPath('userData'),
    version: process.versions.electron,
    hidden: BrowserWindow.getAllWindows().every((w) => !w.isVisible() && !w.isFocused()),
  }));
  assert.equal(launch.data, client.data);
  assert.ok(launch.hidden);
  report.launches.push(launch);
  page.on('pageerror', (error) => report.errors.push(error.message));
  await page.getByRole('textbox', { name: '输入消息', exact: true }).first().waitFor();
  const snap = await page.evaluate(() => window.friendPi.snapshot());
  const session = snap.sessions.find((s) => s.kind === 'chat');
  assert.ok(session.workspace.startsWith(client.root + sep));
  if (!id) {
    id = session.id;
    receiver = join(session.workspace, 'receiver.txt');
  }
  assert.equal(id, session.id);
}
async function capture(name) {
  const v = await view();
  const db = new DatabaseSync(join(client.data, 'friend-pi.sqlite'), { readOnly: true });
  const rows = (sql) => db.prepare(sql).all(id);
  const observations = {
    name,
    at: Date.now(),
    receiver: existsSync(receiver) ? readFileSync(receiver, 'utf8') : '',
    requests: server.requests.length,
    status: v.session.status,
    pending: v.pending.length,
    unresolved: v.unresolved ?? [],
    tools: v.messages.filter((m) => m.tool).map((m) => ({ name: m.tool, id: m.callId, outcome: m.outcome })),
    commands: rows('SELECT id,state FROM commands WHERE sid=?'),
    ledger: baseline
      ? []
      : rows('SELECT operation_id,tool,state,reported,issued FROM pi_tool_effects WHERE sid=?'),
    attempts: baseline
      ? []
      : rows('SELECT operation_id,call_id FROM pi_tool_attempts WHERE sid=? ORDER BY rowid'),
  };
  db.close();
  report.observations.push(observations);
  persist();
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css' });
  if (existsSync(receiver)) copyFileSync(receiver, join(out, name + '.txt'));
  return observations;
}
try {
  await launch();
  assert.equal(existsSync(receiver), false);
  const input = page.getByRole('textbox', { name: '输入消息', exact: true }).first();
  await input.fill('给本地测试收件箱添加一条 sample。命令报错也先核实，不能重复添加。');
  await input.press('Enter');
  await eventually(
    async () => {
      const current = await view();
      for (const p of current.pending) {
        assert.equal(p.kind, 'approval');
        assert.equal(p.tool, 'run_shell');
        assert.equal(p.detail, command);
        assert.ok(!report.approved.includes(p.id));
        assert.ok(report.approved.length < (baseline ? 2 : 1));
        report.approved.push(p.id);
        await page.evaluate((a) => window.friendPi.act(a), {
          type: 'answer',
          id,
          requestId: p.id,
          value: true,
        });
      }
      return (
        server.requests.length >= 3 && !['running', 'starting', 'waiting'].includes(current.session.status)
      );
    },
    'Test command did not settle',
    30_000,
  );
  if (!baseline) await verify().waitFor();
  const first = await capture('01-after');
  for (let i = 0; i < 2; i++) {
    await client.closeWindow();
    await launch();
    if (!baseline) await verify().waitFor();
    const next = await capture(i === 0 ? '02-restart' : '03-restart');
    for (const k of ['commands', 'receiver', 'requests', 'ledger', 'attempts', 'unresolved'])
      assert.deepEqual(next[k], first[k], k);
  }
  assert.equal(new Set(report.launches.map((l) => l.pid)).size, 3);
  assert.equal(first.requests, 3);
  assert.deepEqual(
    first.tools.map((t) => t.id),
    ['write-test-0', 'write-test-1'],
  );
  assert.equal(first.receiver, baseline ? 'sample\nsample\n' : 'sample\n');
  if (!baseline) {
    assert.equal(first.ledger.length, 1);
    assert.equal(first.ledger[0].state, 'unknown');
    assert.equal(first.unresolved.length, 1);
    assert.equal(first.attempts.length, 2);
    assert.ok(first.attempts.every((a) => a.operation_id === first.ledger[0].operation_id));
    assert.equal(await verify().count(), 1);
    await verify().click();
    await eventually(async () => !(await view()).unresolved?.length, 'Verification did not settle');
    const last = await capture('04-verified');
    assert.equal(last.ledger[0].state, 'verified');
    assert.deepEqual(last.commands, first.commands);
    assert.equal(last.receiver, first.receiver);
    assert.equal(last.requests, first.requests);
  }
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(report.errors, []);
  report.passed = true;
  report.productPassed = !baseline;
} catch (error) {
  report.errors.push(error.stack);
  await page?.screenshot({ path: join(out, 'failure.png'), timeout: 2000 }).catch(() => {});
  throw error;
} finally {
  persist();
  await client.close();
  await server.close();
}
