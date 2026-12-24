// Opt-in, real-model desktop test for delegated capability creation. No daily profile or external writes.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { isolatedApp, repo } from './pi-desktop-fixture.mjs';
const args = process.argv.slice(2);
const target = args.find((a) => !a.startsWith('--'));
assert.ok(target && args.includes('--live'), '请指定 dev 或签名包可执行文件，并显式提供 --live');
const exe = target === 'dev' ? undefined : resolve(target);
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'real-bunny-create');
mkdirSync(out, { recursive: true });
const buildInfo = exe
  ? resolve(dirname(exe), '../Resources/app/dist-pi/build-info.json')
  : join(repo, 'dist-pi/build-info.json');
const { sourceSha256 } = JSON.parse(readFileSync(buildInfo, 'utf8'));
const result = { sourceSha256, passed: false, checks: [] };
const checks = result.checks;
const client = await isolatedApp(undefined, exe, { live: true });
const capId = 'temp-convert';
// The generated capability must not be reachable from the host's real data directory.
function findCapability(id) {
  const path=join(client.data,'friend-pi.sqlite');
  const db=new DatabaseSync(path,{readOnly:true});
  try {
    const row=db.prepare('SELECT c.version,c.enabled,v.summary,v.body FROM pi_capabilities c JOIN pi_capability_versions v ON v.id=c.id AND v.version=c.version WHERE c.id=? AND c.deleted=0').get(id);
    assert.ok(row);
    return {path,version:Number(row.version),enabled:Number(row.enabled),summary:JSON.parse(row.summary),body:JSON.parse(row.body)};
  } finally {db.close()}
}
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
    '请委派一个创造任务：帮我创建可复用的温度换算助手，能力 ID 用 ' +
      capId +
      '，接收 {"c": 摄氏度数值}（c 为数字），返回对应的华氏度数字。创建后用已知样例验证（例如 0 摄氏度是 32 华氏度，100 摄氏度是 212 华氏度），并汇报能力 ID、名称和版本。使用内置创造模式的隔离沙箱生成和运行纯函数，勿执行额外的系统命令、联网或写入其他文件。完成后你亲自验收并告诉我结果。',
  );
  const { snap, ops } = await until(
    (s, v) => s.tasks.length >= 1 && s.tasks.every((t) => t.status === 'done') && v.session.status === 'idle',
    240,
  );
  assert.equal(snap.tasks.length, 1);
  assert.ok(ops.includes('task_create'));
  assert.ok(ops.includes('task_inspect'));
  assert.ok(ops.includes('task_review'));
  checks.push('助理委派创造任务，收到回执后核验并验收');
  const task = snap.tasks[0];
  const child = await view(task.sessionId);
  assert.equal(child.session.kind, 'task');
  assert.equal(child.session.taskId, task.id);
  assert.ok(realpathSync(child.session.workspace).startsWith(client.root + '/'));
  const childOps = tools(child);
  assert.ok(childOps.includes('define_capability'));
  assert.ok(!childOps.some((t) => ['run_shell', 'run_tests', 'start_job', 'bash'].includes(t)));
  checks.push('被派任务实际执行 define_capability，且未调用终端');
  const cap = findCapability(capId);
  assert.ok(realpathSync(cap.path).startsWith(client.root + '/'));
  assert.ok(cap.version >= 1 && cap.summary.id === capId);
  assert.equal(cap.enabled, 1);
  assert.equal(cap.summary.version, cap.version);
  assert.ok(cap.summary.testCount >= 2 && cap.body.tests?.length === cap.summary.testCount);
  for (const t of cap.body.tests) {
    // The model may also test rejection of null, string or missing values.
    if(typeof t.input?.c!=='number'){
      assert.notEqual(typeof t.expected,'number','非法输入不能被当作有效温度');
      continue;
    }
    assert.equal(typeof t.expected, 'number');
    assert.ok(Math.abs(t.expected - (t.input.c * 9) / 5 - 32) < 1e-9);
  }
  const independent=[];
  for(const c of [0,100,-40,37.5]){
    const res=await page.evaluate(arg=>window.friendPi.runCapability(arg),{id:capId,input:{c},version:cap.version});
    assert.equal(typeof res.output,'number');
    assert.ok(Math.abs(res.output-((c*9)/5+32))<1e-9);
    independent.push([c,res.output]);
  }
  result.independent=independent;
  result.capability = { id: capId, version: cap.version, testCount: cap.body.tests.length };
  checks.push('隔离数据库保存能力版本 ' + cap.version + '，内置测试样例正确');
  await proof('01-created');
  const before = (await view(snap.assistantId)).messages.length;
  const celsius = 5 * (1 + Math.floor(Math.random() * 19));
  const expected = (celsius * 9) / 5 + 32;
  result.sample = { celsius, expected };
  await send(
    '请现在直接调用已创建的能力 ' +
      capId +
      '，传入 {"c": ' +
      celsius +
      '}，告诉我返回的华氏度数字和所用版本。只做这次调用，不要新建任务、修改能力或改动文件。',
  );
  const after = await until(
    (s, v) =>
      v.session.status === 'idle' && v.messages.slice(before).some((m) => m.role === 'assistant' && m.text),
    120,
  );
  const end = after.assistant.messages.slice(before);
  assert.ok(end.some((m) => m.tool === 'run_capability' && !m.error && !m.running));
  const answer = end.findLast((m) => m.role === 'assistant').text;
  assert.match(answer, new RegExp(`(?:^|[^\\d.])${expected}(?=$|[^\\d.])`));
  assert.deepEqual(
    after.snap.tasks.map((t) => [t.id, t.runs.length]).sort(),
    snap.tasks.map((t) => [t.id, t.runs.length]).sort(),
  );
  const latest = findCapability(capId);
  assert.equal(latest.version, cap.version);
  result.answer = answer;
  checks.push('独立追问触发 run_capability，随机摄氏度 ' + celsius + ' 得 ' + expected + '，版本未变');
  await proof('02-follow-up');
  result.passed = true;
} catch (e) {
  result.error = e.name;
  result.at = String(e.stack)
    .split('\n')
    .find((s) => s.includes('pi-bunny-create-live.mjs:'))
    ?.split('mjs:')
    .pop();
  await proof('failure').catch(() => {});
  process.exitCode = 1;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
  await client.close();
}
