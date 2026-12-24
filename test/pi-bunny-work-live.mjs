// Opt-in, real-model desktop test. No daily profile, external writes, terminal commands or web lookups.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isolatedApp } from './pi-desktop-fixture.mjs';
assert.ok(process.argv[2] && process.argv.includes('--live'), '请指定签名包的可执行文件和 --live');
const exe = resolve(process.argv[2]);
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'real-bunny');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(
  readFileSync(resolve(dirname(exe), '../Resources/app/dist-pi/build-info.json'), 'utf8'),
);
const result = { sourceSha256, passed: false, checks: [] };
const checks = result.checks;
const client = await isolatedApp(undefined, exe, { live: true });
let page;
const state = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const proof = (name) =>
  page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
const send = async (text) => {
  const field = page.locator('.pi-chat-area').first().getByRole('textbox', { name: '输入消息', exact: true });
  await field.fill(text);
  await field.press('Enter');
};
const jobs = ['north', 'south'].map((name, i) => ({
  file: name + '.md',
  tag: randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase(),
  value: i === 0 ? '42' : '81',
}));
const tools = (v) => v.messages.filter((m) => m.role === 'tool' && !m.error && !m.running).map((m) => m.tool);
const until = async (test, seconds) => {
  const expires = Date.now() + seconds * 1000;
  do {
    const snap = await state();
    const assistant = await view(snap.assistantId);
    const ops = tools(assistant);
    result.status = { tasks: snap.tasks.map((t) => t.status), manager: assistant.session.status, tools: ops };
    if (await test(snap, assistant, ops)) return { snap, assistant, ops };
    if (
      assistant.session.status === 'failed' ||
      assistant.pending.length ||
      snap.tasks.some((t) => t.pending?.length || ['stopped', 'paused', 'failed'].includes(t.status))
    )
      throw Error('出现待处理或失败状态');
    await delay(500);
  } while (Date.now() < expires);
  throw Error('结果等待超时');
};
try {
  ({ page } = await client.launch());
  await page.getByRole('button', { name: 'Doro助理', exact: true }).click();
  await page.locator('section[aria-label="我的事项"]').waitFor();
  assert.equal((await state()).tasks.length, 0);
  await send(
    '请立即并行安排两个独立的一次性任务，各派给一个普通会话，分别交付一份 Markdown 文件。北区计算 17+25 并写到 north.md，内容带标记 ' +
      jobs[0].tag +
      '。南区计算 9×9 并写到 south.md，内容带标记 ' +
      jobs[1].tag +
      '。各自只用内置 write 写指定文件，禁止使用终端、脚本、网络或外发。完成后你逐项检查文件、验收并向我汇总两个结果。',
  );
  const { snap, ops } = await until(
    (s, v) => s.tasks.length >= 2 && s.tasks.every((t) => t.status === 'done') && v.session.status === 'idle',
    180,
  );
  assert.equal(snap.tasks.length, 2);
  assert.equal(new Set(snap.tasks.map((t) => t.sessionId)).size, 2);
  assert.equal(ops.filter((x) => x === 'task_create').length, 2);
  assert.ok(ops.filter((x) => x === 'task_inspect').length >= 2);
  assert.ok(ops.filter((x) => x === 'task_review').length >= 2);
  checks.push('助理派发两个独立托管会话，收到回执后逐一核验并完成');
  for (const job of jobs) {
    const task = snap.tasks.find((t) =>
      t.files.some((f) => f.path === job.file || f.path.endsWith('/' + job.file)),
    );
    assert.ok(task);
    const child = await view(task.sessionId);
    // A managed conversation has its own Pi transcript and the task discriminator until detached.
    assert.equal(child.session.kind, 'task');
    assert.equal(child.session.taskId, task.id);
    assert.equal(child.session.workspace, task.workspace);
    assert.ok(child.session.managed && !task.takeover);
    assert.ok(realpathSync(task.workspace).startsWith(client.root + '/'));
    const path = realpathSync(join(task.workspace, job.file));
    assert.ok(path.startsWith(client.root + '/'));
    const doc = readFileSync(path, 'utf8');
    assert.ok(doc.includes(job.tag) && doc.includes(job.value));
    assert.ok(tools(child).includes('write') && !tools(child).includes('bash'));
    checks.push(job.file + ' 的工具回执、实际文件、随机标记和计算结果均匹配');
  }
  await proof('01-delivered');
  const before = (await view(snap.assistantId)).messages.length;
  await send(
    '请现在调用 task_list 或 task_inspect 获取最新任务记录，再告诉我北区和南区的两个结果分别是多少。只汇报两个数字，不要重跑或新建。',
  );
  const after = await until(
    (s, v) =>
      v.session.status === 'idle' && v.messages.slice(before).some((m) => m.role === 'assistant' && m.text),
    90,
  );
  const end = after.assistant.messages.slice(before);
  assert.ok(end.some((m) => ['task_list', 'task_inspect'].includes(m.tool) && !m.error));
  const answer = end.findLast((m) => m.role === 'assistant').text;
  assert.ok(jobs.every((j) => answer.includes(j.value)));
  assert.deepEqual(
    after.snap.tasks.map((t) => [t.id, t.runs.length]).sort(),
    snap.tasks.map((t) => [t.id, t.runs.length]).sort(),
  );
  checks.push('追问两个结果时重新核对并答对，未增加任务或执行轮次');
  await proof('02-follow-up');
  result.passed = true;
} catch (e) {
  result.error = e.name;
  result.at = String(e.stack)
    .split('\n')
    .find((s) => s.includes('pi-bunny-work-live.mjs:'))
    ?.split('mjs:')
    .pop();
  await proof('failure').catch(() => {});
  process.exitCode = 1;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
  await client.close();
}
