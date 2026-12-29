// Opt-in native Pi suggestion smoke. The two turns contain synthetic text only.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { eventually, isolatedApp, repo } from './pi-desktop-fixture.mjs';
const exe = process.argv[2] === 'dev' ? undefined : process.argv[2];
assert.ok(process.argv[2] && process.argv.includes('--live'));
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'real-suggestions');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(
  readFileSync(
    join(exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi'), 'build-info.json'),
  ),
);
const result = { passed: false, sourceSha256, packaged: !!exe, steps: [], errors: [] };
const client = await isolatedApp(null, exe, { live: true });
let page;
const b = (label) => page.getByRole('button', { name: label, exact: true });
const box = () => page.getByRole('textbox', { name: '输入消息', exact: true });
try {
  ({ page } = await client.launch());
  page.on('pageerror', (e) => result.errors.push(e.message));
  await box().waitFor();
  for (const [kind, choiceA, choiceB, topic] of [
    ['chat', '表格', '清单', '整理读书会行动项'],
    ['assistant', '线上', '线下', '周末读书会的举办方式'],
  ]) {
    if (kind === 'assistant') {
      await b('Personal Agent').click();
      await page.locator('.pi-manager-chat').waitFor();
    }
    const id = await page.evaluate(
      async (kind) => (await window.friendPi.snapshot()).sessions.find((s) => s.kind === kind).id,
      kind,
    );
    const view = () => page.evaluate((id) => window.friendPi.view(id), id);
    await box().fill(
      '我还没有决定' +
        topic +
        '选哪种形式。请简短比较「' +
        choiceA +
        '」和「' +
        choiceB +
        '」，最后用一句话问我选择哪一个，等我选完再继续。这里只讨论方案。只用普通文字直接回复，不要调用任何工具，不要创建任务、提问工具或文件。',
    );
    await box().press('Enter');
    const v = await eventually(
      async () => {
        const current = await view();
        return current.session.status === 'idle' && current.messages.at(-1)?.role === 'assistant' && current;
      },
      '没有收到完整的文字回复',
      90000,
    );
    assert.equal(v.messages.filter((m) => m.role === 'user').length, 1);
    const row = {
      kind,
      reply: v.session.lastReplyId,
      answer: v.messages.at(-1).text,
      tools: v.messages.filter((m) => m.role === 'tool').map((m) => m.tool),
    };
    result.steps.push(row);
    const card = page.locator('.pi-next-step');
    const line = page.locator('.pi-next-sentence button span');
    await eventually(
      async () => (await card.isVisible()) || (await line.isVisible()),
      '模型未提供可用建议',
      35000,
    );
    row.sentence = (await line.count()) ? await line.innerText() : '';
    assert.equal(await page.locator('.pi-next-step, .pi-next-sentence').count(), 1);
    row.options = await card.locator('div button').allTextContents();
    row.question = (await card.count()) ? await card.locator('strong').innerText() : '';
    await page.screenshot({ path: join(out, kind + '.png'), scale: 'css', animations: 'disabled' });
    assert.equal(row.tools.length, 0);
    assert.ok(
      row.options.some((text) => text.includes(choiceA)) &&
        row.options.some((text) => text.includes(choiceB)),
      '选择卡必须对应两种给定方案',
    );
    const selected = row.options.find((text) => text.includes(choiceA));
    await b(selected).first().click();
    assert.equal(await box().inputValue(), selected);
    const after = await view();
    assert.deepEqual(
      after.messages.map((m) => m.id),
      v.messages.map((m) => m.id),
    );
    row.onlyDraft = true;
    await page.screenshot({ path: join(out, kind + '-draft.png'), scale: 'css', animations: 'disabled' });
    console.log('PASS', kind, 'model-grounded options and draft');
  }
  assert.deepEqual(result.errors, []);
  result.passed = true;
} finally {
  if (!result.passed && page)
    await page.screenshot({ path: join(out, 'failure.png'), scale: 'css' }).catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
  await client.close();
}
