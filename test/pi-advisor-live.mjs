// Opt-in live check. The main model and read-only advisor use separate Pi runtimes on the same configured endpoint.
import assert from 'node:assert/strict';
import { openAdvisorList } from './pi-model-picker-fixture.mjs';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { eventually, isolatedApp, repo } from './pi-desktop-fixture.mjs';
const exe = process.argv[2] === 'dev' ? undefined : process.argv[2];
assert.ok(process.argv.includes('--live') && process.argv[2]);
const { sourceSha256 } = JSON.parse(
  readFileSync(
    exe
      ? resolve(dirname(exe), '../Resources/app/dist-pi/build-info.json')
      : join(repo, 'dist-pi/build-info.json'),
  ),
);
const path = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'real-advisor');
mkdirSync(path, { recursive: true });
const nonce = randomUUID().slice(0, 8);
const client = await isolatedApp(undefined, exe, { live: true });
const proof = {
  passed: false,
  packaged: !!exe,
  sourceSha256,
  nonce,
  errors: [],
  checks: [],
  screenshots: [],
};
let page;
const snap = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const pic = async (s) => {
  await page.screenshot({ path: join(path, s + '.png'), animations: 'disabled', scale: 'css' });
  proof.screenshots.push(s + '.png');
};
const act = (a) => page.evaluate((a) => window.friendPi.act(a), a);
async function send(id, text, n) {
  await input().fill(text);
  await input().press('Enter');
  return eventually(
    async () => {
      const v = await view(id);
      if (v.session.status === 'failed' || v.pending.length) throw Error('模型未完成审阅');
      return v.session.status === 'idle' && v.messages.filter((m) => m.role === 'user').length === n && v;
    },
    '顾问测试超时',
    180000,
  );
}
try {
  ({ page } = await client.launch());
  page.on('pageerror', (e) => proof.errors.push(e.message));
  await input().waitFor();
  const state = await snap(),
    primary = state.settings.profiles.find((p) => p.active);
  const session = state.sessions.find((s) => s.kind === 'chat');
  assert.ok(session && primary && !primary.locked);
  await act({ type: 'settings', patch: { desktop: { nextSentence: false, nextStepCard: false } } });
  const original = await send(
    session.id,
    '记住展览编号 ' +
      nonce +
      '。明细为已到场 12 人，已报名但未到场 5 人，已取消 3 人。只回复「已记录」和编号，不要使用工具。',
    1,
  );
  assert.ok(original.messages.at(-1).text.includes(nonce));
  assert.equal(original.messages.filter((m) => m.role === 'tool').length, 0);
  const list = await openAdvisorList(page);
  const current = list.locator(`[role="option"][data-profile-id="${primary.id}"]`);
  const hasLevels = (await current.getAttribute('aria-haspopup')) === 'dialog';
  await current.click();
  if (hasLevels) await page.getByRole('button', { name: '启用顾问', exact: true }).click();
  await eventually(
    async () => (await view(session.id)).session.advisorProfileId === primary.id,
    '顾问选择未保存',
  );
  await page.keyboard.press('Escape');
  const second = await send(
    session.id,
    '请先用 consult_advisor 工具咨询一次，检查这句草稿的错误「已报名 20 人，全部已到场，现场出席率 100%」。再根据顾问建议更正文案，带上原编号，明确报名前后取消 3 人不计入分母，要列出正确出席数和分母，以分数表示。不用其他工具。',
    2,
  );
  const call = second.messages.filter((m) => m.role === 'tool');
  const answer = second.messages.at(-1);
  const question = second.messages.findLast((m) => m.role === 'user');
  const reviews = second.reviews?.[question.id] ?? [];
  proof.review = reviews.map(({ status, mode, text }) => ({ status, mode, text }));
  proof.tools = call.map((m) => ({ tool: m.tool, error: m.error }));
  proof.answer = answer.text;
  assert.deepEqual(
    call.map((m) => m.tool),
    ['consult_advisor'],
  );
  assert.ok(!call[0].error);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].status, 'advice');
  assert.equal(reviews[0].mode, 'demand');
  assert.match(reviews[0].text, /12/);
  assert.ok(call[0].text.includes(reviews[0].text));
  assert.equal(answer.role, 'assistant');
  assert.ok(answer.text.includes(nonce));
  assert.match(answer.text, /12\s*[\/／]\s*17/);
  assert.equal(second.session.profileId, primary.id);
  await page.locator('.pi-advisor-notes summary').click();
  await page.locator('.pi-advisor-notes p').waitFor();
  await pic('01-real-advice');
  proof.checks.push('主模型咨询独立顾问，原始工具回执和审阅记录一致，回复同时含随机编号与正确出席率');
  await act({ type: 'settings', patch: { desktop: { advisorMode: 'steps', advisorSteps: 1 } } });
  const third = await send(
    session.id,
    '只回复一行，严格按「展览编号｜已到场人数/有效报名人数」填写真实编号和数字。不要复述错误草稿，不需要工具。',
    3,
  );
  const recent = third.messages.findLast((m) => m.role === 'user');
  const finalReviews = third.reviews?.[recent.id] ?? [];
  proof.periodic = finalReviews.map((r) => r.status);
  assert.equal(finalReviews.length, 1);
  assert.equal(finalReviews[0].mode, 'steps');
  assert.ok(['clear', 'advice'].includes(finalReviews[0].status));
  assert.equal(third.messages.filter((m) => m.role === 'tool').length, 1);
  assert.ok(third.messages.at(-1).text.includes(nonce));
  assert.match(third.messages.at(-1).text, /12\s*[\/／]\s*17/);
  assert.ok(!third.tools.includes('consult_advisor'));
  await pic('02-periodic');
  proof.checks.push('切到每步自动审阅，未再次调用工具，主模型沿用原会话和原编号');
  const fourth = await send(
    session.id,
    '复核所有人数的包含关系。请回看最早的三组互斥明细，从明细独立重算总登记人数（含取消）、取消人数、有效报名人数（不含取消）、到场人数、有效报名未到场人数。仅输出一行「原展览编号｜总登记｜取消｜有效报名｜到场｜未到场」，每个字段用实际编号或数字代替，不带字段名、单位和其他文字，不用工具。',
    4,
  );
  const ledger = fourth.messages.at(-1);
  const fourthUser = fourth.messages.findLast((m) => m.role === 'user');
  proof.ledger = ledger.text;
  proof.ledgerReviews = fourth.reviews?.[fourthUser.id]?.map((item) => item.status);
  assert.equal(ledger.role, 'assistant');
  assert.deepEqual(
    ledger.text
      .trim()
      .split(/[|｜]/)
      .map((s) => s.trim()),
    [nonce, '20', '3', '17', '12', '5'],
  );
  assert.equal(fourth.messages.filter((m) => m.role === 'tool').length, 1);
  assert.ok(proof.ledgerReviews?.some((state) => state === 'clear' || state === 'advice'));
  await pic('03-counts');
  proof.checks.push('单独复核总登记、取消、有效报名、到场及未到场五个数量和展览编号');
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log('PASS live advisor consultation and automatic review');
} catch (e) {
  proof.errors.push(String(e.message).slice(0, 260));
  if (page) await pic('failure').catch(() => {});
  throw e;
} finally {
  writeFileSync(join(path, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
}
