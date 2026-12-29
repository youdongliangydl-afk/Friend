import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo, tool, toolText } from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
const dir = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'questions');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(readFileSync(join(dir, 'build-info.json')));
const result = { sourceSha256, passed: false, errors: [], checks: [], screens: [], answers: {} };
const choices = ['中文简报', '英文报告'];
const server = await fixture((body) => {
  const key = lastUser(body).match(/^Q_(\w+)$/)?.[1];
  if (key === 'RECOVER') return '已恢复执行。';
  assert.ok(key, '未知问题测试请求');
  const id = 'call_q_' + key;
  const last = body.messages.at(-1);
  if (last.role === 'tool' && last.tool_call_id === id) {
    result.answers[key] = toolText(body).at(-1);
    if (key === 'PLAN')
      return tool(
        'confirm_plan',
        { steps: [{ id: 'one', text: '完成核对', status: 'pending' }] },
        'plan_confirm',
      );
    if (key === 'GOAL')
      return tool(
        'finish_goal',
        { status: 'completed', summary: '资料已核对', evidence: 'fixture' },
        'goal_complete',
      );
    return `问题 ${key} 已完成。`;
  }
  if (last.role === 'tool' && last.tool_call_id === 'plan_confirm' && key === 'PLAN') {
    assert.match(toolText(body).at(-1), /拒绝|rejected/);
    return `问题 ${key} 已完成。`;
  }
  if (last.role === 'tool' && last.tool_call_id === 'goal_complete' && key === 'GOAL')
    return `问题 ${key} 已完成。`;
  const data = { question: '请选择报告的交付格式。', options: choices };
  if (key !== 'MISSING') data.recommendedOption = choices[0];
  if (key !== 'AUTOUNSAFE') data.automaticAnswerAllowed = true;
  return tool('ask_user', data, id);
});

const app = await isolatedApp(server, exe);
let page, sid;
const state = () => page.evaluate(() => window.friendPi.snapshot());
const view = () => page.evaluate((id) => window.friendPi.view(id), sid);
const act = (action) => page.evaluate((action) => window.friendPi.act(action), action);
const button = (name) => page.getByRole('button', { name, exact: true });
const pending = () => page.locator('.pi-pending-card');
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css' });
  result.screens.push(name);
};
const pref = (patch) => act({ type: 'settings', patch: { desktop: patch } });
const idle = () => eventually(async () => (await view()).session.status === 'idle', '会话未完成', 15_000);
const mode = (workMode) => act({ type: 'update', id: sid, patch: { workMode } });
const send = async (key) => {
  await act({ type: 'send', id: sid, text: 'Q_' + key });
  const req = await eventually(
    async () => (await view()).pending.find((item) => item.kind === 'question'),
    `${key}: 未提出问题`,
  );
  await pending().waitFor();
  return req;
};
const done = async (key, auto, expected = choices[0], timeout = 15_000) => {
  await eventually(() => result.answers[key], `${key}: 模型没有接到回答`, timeout);
  assert.ok(result.answers[key].includes(expected));
  assert.equal(result.answers[key].includes('用户尚未回复'), auto);
  await idle();
};
async function open() {
  ({ page } = await app.launch());
  page.on('pageerror', (error) => result.errors.push(error.message));
  await button('设置').waitFor();
  sid ||= (await state()).sessions.find((item) => item.kind === 'chat').id;
}

try {
  await open();
  await pref({ nextStepCard: false, nextSentence: false });
  await button('设置').click();
  await page
    .getByRole('navigation', { name: '设置导航' })
    .getByRole('button', { name: '对话与输入', exact: true })
    .click();
  const toggle = page.getByRole('switch', { name: '倒计时后自动代答', exact: true });
  assert.equal(await toggle.isChecked(), false);
  assert.equal(await page.getByRole('spinbutton', { name: '等待秒数' }).count(), 0);
  assert.equal(await page.getByRole('radiogroup', { name: '目标模式', exact: true }).count(), 0);
  assert.equal(await page.getByRole('radiogroup', { name: '计划模式', exact: true }).count(), 0);
  await shot('01-lab-defaults');
  await button('返回会话').click();

  const normal = await send('DEFAULT');
  assert.equal(normal.questionDeadline, undefined);
  await button(choices[1]).click();
  await done('DEFAULT', false, choices[1]);
  const missing = await send('MISSING');
  assert.equal(missing.questionDeadline, undefined);
  await button(choices[1]).click();
  await done('MISSING', false, choices[1]);
  result.checks.push('默认手动回答，实际选项回答进入 Pi 模型');

  await pref({ questionMode: 'auto' });
  const unsafe = await send('AUTOUNSAFE');
  assert.equal(unsafe.questionDeadline, undefined);
  await button(choices[1]).click();
  await done('AUTOUNSAFE', false, choices[1]);
  const automatic = await send('AUTO');
  assert.equal(automatic.questionPolicy, 'auto');
  assert.ok(
    automatic.questionDeadline - Date.now() > 7000 && automatic.questionDeadline - Date.now() <= 10_000,
  );
  await shot('02-auto-countdown');
  await done('AUTO', true);
  await page.locator('.pi-auto-answer').filter({ hasText: '系统已代选 A · 中文简报' }).waitFor();
  const early = await send('EARLY');
  assert.equal(early.questionPolicy, 'auto');
  await button(choices[1]).click();
  await done('EARLY', false, choices[1]);
  const wait = await send('WAIT');
  assert.equal(wait.questionPolicy, 'auto');
  await button('改为手动').click();
  await eventually(
    async () => (await view()).pending.find((item) => item.id === wait.id)?.questionDeadline === undefined,
    '倒计时没有取消',
  );
  await shot('03-manual-wait');
  await button(choices[1]).click();
  await done('WAIT', false, choices[1]);
  result.checks.push('自动只在模型显式声明且推荐有效时等待 10 秒继续，可提前回答或改为手动');

  await mode('plan');
  const plan = await send('PLAN');
  assert.equal(plan.questionPolicy, 'auto');
  assert.ok(plan.questionDeadline);
  const approval = await eventually(
    async () => (await view()).pending.find((item) => item.kind === 'approval'),
    '计划确认未发出',
    15_000,
  );
  assert.equal(approval.risk, 'plan');
  assert.equal(approval.questionDeadline, undefined);
  assert.equal(approval.questionPolicy, undefined);
  await shot('04-plan-approval');
  await button('拒绝').click();
  await done('PLAN', true, choices[0], 15_000);
  await mode('goal');
  const goal = await send('GOAL');
  assert.equal(goal.questionPolicy, 'auto');
  assert.ok(goal.questionDeadline);
  await done('GOAL', true);
  await mode('normal');
  result.checks.push('计划与目标模式统一使用全局提问设置，计划审批保持人工确认');

  const changing = await send('CHANGING');
  assert.equal(changing.questionPolicy, 'auto');
  await pref({ questionMode: 'ask' });
  await eventually(
    async () =>
      (await view()).pending.find((item) => item.id === changing.id)?.questionDeadline === undefined,
    '修改设置未取消倒计时',
  );
  await new Promise((resolve) => setTimeout(resolve, 10_100));
  assert.equal(result.answers.CHANGING, undefined);
  await button(choices[1]).click();
  await done('CHANGING', false, choices[1]);
  await pref({ questionMode: 'auto' });
  const stopping = await send('STOP');
  assert.equal(stopping.questionPolicy, 'auto');
  await act({ type: 'stop', id: sid });
  await eventually(async () => (await view()).session.status === 'interrupted', '停止未生效');
  assert.equal((await view()).pending.length, 0);
  assert.equal(result.answers.STOP, undefined);
  const restart = await send('RESTART');
  assert.equal(restart.questionPolicy, 'auto');
  await app.closeWindow();
  await open();
  assert.equal((await view()).pending.length, 0);
  assert.equal((await view()).session.status, 'interrupted');
  assert.equal(result.answers.RESTART, undefined);
  assert.equal((await state()).settings.desktop.questionMode, 'auto');
  result.checks.push('设置修改、停止与冷启动清除旧倒计时，保留已保存提问偏好');
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(result.errors, []);
  result.passed = true;
  console.log('PASS', result.checks);
} catch (error) {
  result.errors.push(error instanceof Error ? error.stack : String(error));
  throw error;
} finally {
  if (!result.passed && page) await shot('failure').catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
  await app.close();
  await server.close();
}
