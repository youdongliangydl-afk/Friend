import { isolatedApp, eventually } from './pi-desktop-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomInt } from 'node:crypto';
const exe = process.argv[2] === 'dev' ? undefined : resolve(process.argv[2]);
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'real-memory');
assert.ok(process.argv.includes('--live'));
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(
  readFileSync(
    exe ? resolve(dirname(exe), '../Resources/app/dist-pi/build-info.json') : 'dist-pi/build-info.json',
  ),
);
const cl = await isolatedApp(undefined, exe, { live: true }),
  result = { sourceSha256, passed: false, checks: [] };
const check = (t) => result.checks.push(t);
let page;
try {
  ({ page } = await cl.launch());
  const state = () => page.evaluate(() => window.friendPi.snapshot());
  const note = (a) => page.evaluate((a) => window.friendPi.textMemory(a), a);
  const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
  const box = () => page.getByRole('textbox', { name: '输入消息', exact: true });
  const newChat = async () => {
    const seen = new Set((await state()).sessions.map((s) => s.id));
    await page.keyboard.press('Meta+n');
    const id = await eventually(
      async () => (await state()).sessions.find((s) => !seen.has(s.id))?.id,
      'fresh',
    );
    await page.locator('[data-visible-session="' + id + '"]').waitFor();
    await box().waitFor();
    return id;
  };
  const send = async (id, text) => {
    await box().fill(text);
    await box().press('Enter');
    return eventually(
      async () => {
        const v = await view(id);
        if (v.session.status === 'failed') throw Error('send failed');
        return (
          v.session.status === 'idle' && v.messages.findLast((m) => m.role === 'assistant' && m.text)?.text
        );
      },
      'answer',
      75000,
    );
  };
  await box().waitFor();
  const id = await newChat(),
    mark = '玉兰' + randomInt(10000, 99999),
    next = '海棠' + randomInt(10000, 99999);

  await send(
    id,
    '请帮我记下这个长期偏好，以后跨项目、跨会话都要沿用。我所有的周报标题前缀都用「' + mark + '」。',
  );
  const first = await view(id);
  assert.ok(first.messages.some((m) => m.role === 'tool' && m.tool === 'remember' && !m.error));
  const n = await eventually(
    async () => (await note({ op: 'list' })).notes.find((a) => a.text.includes(mark)),
    'automatic write',
    65000,
  );
  assert.ok(
    n.state === 'accepted' &&
      n.scope === 'global' &&
      n.evidence.some((e) => e.sid === id && e.text.includes(mark)),
  );
  check('真实模型决定调用 remember，后台自动生成偏好并直接生效，原文可追溯');
  await page.screenshot({ path: join(out, '01-remember.png'), scale: 'css' });
  const q =
    '根据我此前的写作偏好，所有项目的周报标题前缀是什么？只答前缀，不调用工具。如无法确定就回复未知。';
  const answer = await send(await newChat(), q);
  assert.ok(answer.includes(mark));
  check('全新会话在问题不含答案时准确召回随机前缀');
  await page.screenshot({ path: join(out, '02-recall.png'), scale: 'css' });
  await page.keyboard.press('Meta+,');
  await page
    .getByRole('navigation', { name: '设置导航' })
    .getByRole('button', { name: '个性化', exact: true })
    .click();
  const item = page.locator('article.memory-row').filter({ hasText: mark });
  await item.getByRole('button', { name: /编辑记忆/ }).click();
  await page.getByRole('textbox', { name: '记忆内容' }).fill(n.text.replaceAll(mark, next));
  await page.getByRole('button', { name: '保存', exact: true }).last().click();
  await eventually(
    async () =>
      (await note({ op: 'list' })).notes.some(
        (a) => a.id === n.id && a.version === n.version + 1 && a.text.includes(next),
      ),
    'edited',
  );
  await page.screenshot({ path: join(out, '03-memory-settings.png'), scale: 'css' });
  await page.getByRole('button', { name: '返回会话', exact: true }).click();
  await box().waitFor();
  const after = await send(await newChat(), q);
  assert.ok(after.includes(next) && !after.includes(mark));
  check('在设置中编辑后第三个会话只回答新值');
  await page.screenshot({ path: join(out, '04-updated.png'), scale: 'css' });
  await page.getByRole('button',{name:'Doro助理',exact:true}).click();
  const owner=await eventually(async()=>(await state()).assistantId,'找不到Doro助理');
  const recalled=await send(owner,'请用 doro_recall 查找「周报标题前缀」这个偏好，告诉我现在用什么前缀。只回答原文，不要新增记忆。');
  assert.ok(recalled.includes(next) && !recalled.includes(mark));
  assert.ok((await view(owner)).messages.some(m=>m.tool==='doro_recall' && !m.error && m.text.includes(next)));
  check('Doro 主动查找普通会话中修订过的全局偏好，回执和答复都是新值');
  await page.screenshot({path:join(out,'05-doro-recall.png'),scale:'css'});
  result.passed = true;
} catch (e) {
  result.error = e.name;
  result.at = String(e.stack)
    .split('\n')
    .find((s) => s.includes('pi-memory-live.mjs:'))
    ?.split('mjs:')
    .pop();
  process.exitCode = 1;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
  console.log(result);
  await cl.close();
}
