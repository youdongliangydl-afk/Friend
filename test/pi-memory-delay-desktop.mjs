// Use real Electron profiles and wall clock scheduling. Move only the *isolated*
// due timestamp across the boundary while the app is closed; never sleep for six hours.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { eventually, fixture, isolatedApp, repo, lastUser, textOf } from './pi-desktop-fixture.mjs';
const exe = process.argv[2];
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'memory-delay');
mkdirSync(out, { recursive: true });
const dist = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(dist, 'build-info.json')));
const result = { sourceSha256, passed: false, checks: [], errors: [] };
let extractions = 0;
const mock = await fixture((body) => {
  if (body.messages.some((m) => textOf(m).startsWith('你是 Friend 本机文本记忆整理助手'))) {
    const input = JSON.parse(lastUser(body));
    extractions++;
    assert.equal(body.tools?.length ?? 0, 0);
    const user = input.turns.filter((t) => t.role === 'user');
    assert.equal(user.length, 2);
    assert.ok(user[1].text.includes('月报'));
    assert.ok(input.turns.some((t) => t.role === 'assistant' && t.text.includes('好的')));
    return JSON.stringify({
      notes: [
        {
          topic: '总结格式',
          scope: 'global',
          kind: 'preference',
          entryIds: user.map((t) => t.entryId),
          text: '周报和月报均使用文字表格',
          quotes: user.map((t) => t.text),
        },
      ],
    });
  }
  return '好的，使用文字表格。';
});
const cl = await isolatedApp(mock, exe);
let page;
const notes = () => page.evaluate(() => window.friendPi.textMemory({ op: 'list' }));
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
async function launch() {
  ({ page } = await cl.launch());
  page.on('pageerror', (e) => result.errors.push(e.message));
  await input().waitFor();
}
const appDb = join(cl.data, 'friend-pi.sqlite');
const verifyDue = (sid, earliest, count) => {
  const db = new DatabaseSync(appDb, { readOnly: true });
  try {
    const rows = db.prepare('SELECT entry,due,urgent FROM memory_turns WHERE sid=?').all(sid);
    assert.equal(rows.length, count);
    for (const row of rows) {
      assert.ok(row.due >= earliest + 21600000 && row.due <= Date.now() + 21600000);
      assert.equal(row.urgent, 0);
    }
    return rows[0].due;
  } finally {
    db.close();
  }
};
try {
  await launch();
  await page.evaluate(() =>
    window.friendPi.act({
      type: 'settings',
      patch: { desktop: { nextSentence: false, nextStepCard: false } },
    }),
  );
  const id = (await page.evaluate(() => window.friendPi.snapshot())).sessions.find(
    (s) => s.kind === 'chat',
  ).id;
  let due;
  for (const [i, text] of ['我习惯一律用文字表格看周报', '月报也一律用文字表格'].entries()) {
    const start = Date.now();
    await input().fill(text);
    await input().press('Enter');
    await eventually(async () => {
      const v = await page.evaluate((id) => window.friendPi.view(id), id);
      return v.session.status === 'idle' && v.messages.filter((m) => m.role === 'assistant').length === i + 1;
    }, '未完成对话');
    const next = verifyDue(id, start, i + 1);
    if (i) assert.ok(next > due);
    due = next;
    assert.equal(extractions, 0);
  }
  result.checks.push('两轮未触发 remember，第二次答复后重新从六小时开始计时');
  await cl.closeWindow();
  await launch();
  assert.equal(extractions, 0);
  assert.deepEqual((await notes()).notes, []);
  await cl.closeWindow();
  const db = new DatabaseSync(appDb);
  try {
    assert.equal(
      db.prepare('UPDATE memory_turns SET due=? WHERE sid=? AND urgent=0').run(Date.now() - 1, id).changes,
      2,
    );
  } finally {
    db.close();
  }
  await launch();
  const saved = await eventually(
    async () => (await notes()).notes.find((n) => n.topic === '总结格式'),
    '重启后未自动整理逾期问答',
    30000,
  );
  assert.equal(saved.state, 'accepted');
  assert.equal(saved.evidence.length, 2);
  assert.match(saved.text, /周报/);
  assert.match(saved.text, /月报/);
  assert.equal(extractions, 1);
  result.checks.push('未到期时重启无请求。在隔离库模拟到期，重启后无人工操作即可自动整理、存储两条证据');
  await cl.closeWindow();
  await launch();
  assert.equal((await notes()).notes.length, 1);
  const check = new DatabaseSync(appDb, { readOnly: true });
  try {
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM memory_turns').get().n, 0);
  } finally {
    check.close();
  }
  assert.equal(extractions, 1);
  result.checks.push('再次重启已完成记录不重复提取');
  assert.deepEqual([...mock.errors, ...mock.blocked, ...result.errors], []);
  result.passed = true;
  console.log('PASS', result.checks);
} catch (e) {
  result.errors.push(String(e), ...mock.errors);
  throw e;
} finally {
  await cl.close();
  await mock.close();
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
}
