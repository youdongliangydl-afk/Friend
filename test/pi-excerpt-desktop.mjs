// Isolated desktop acceptance for quoting a session reply into the composer draft.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  eventually,
  fixture,
  isolatedApp,
  lastUser,
  repo,
  textOf,
  userTexts,
} from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'conversation-excerpt');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json')));
const proof = { passed: false, sourceSha256, checks: [], screenshots: [], errors: [] };
const firstPrompt = '请记下第一条校验码。';
const secondPrompt = '请记下第二条校验码。';
const firstReply = '第一条答复校验码 ALDER-7319';
const secondReply = '第二条答复校验码 BIRCH-4826';
const targetReply = '已核对所选摘录，未引用其他内容。';
const endpoint = await fixture((body) => {
  const text = lastUser(body);
  if (text === firstPrompt) return firstReply;
  if (text === secondPrompt) return secondReply;
  if (text.includes('BIRCH-4826')) return targetReply;
  return '核对测试回复。';
});
const client = await isolatedApp(endpoint, executable);
let page;
const chat = () => page.locator('.pi-ordinary-chat').first();
const input = () => chat().getByRole('textbox', { name: '输入消息', exact: true });
const refs = () => chat().getByRole('listbox', { name: '选择引用', exact: true });
const refOption = () => refs().getByRole('option', { name: '摘录答复 年度沟通', exact: true });
const dialog = () => page.getByRole('dialog', { name: '引用对话', exact: true });
const act = (args) => page.evaluate((args) => window.friendPi.act(args), args);
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled' });
  proof.screenshots.push(name);
};
async function step(name, run) {
  await run();
  proof.checks.push(name);
}
async function activate(id, title) {
  const item = page.locator(`[data-session-id="${id}"]`);
  await item.waitFor();
  const named = item.getByRole('button', { name: title, exact: false }).first();
  if (await named.count()) await named.click();
  else await item.locator('button').first().click();
  await page.locator(`[data-session-id="${id}"] button[aria-current="true"]`).waitFor();
}
async function create(workspace, title) {
  const before = new Set((await snapshot()).sessions.map((session) => session.id));
  const created = await act({ type: 'new', workspace, title });
  const session = await eventually(async () => {
    const sessions = (await snapshot()).sessions;
    return created?.id
      ? sessions.find((candidate) => candidate.id === created.id)
      : sessions.find((candidate) => !before.has(candidate.id));
  }, '新建会话失败：' + title);
  assert.equal(session.kind, 'chat');
  assert.equal(session.workspace, workspace);
  assert.equal(session.title, title);
  await activate(session.id, title);
  return session;
}
async function sendSource(id, text) {
  await activate(id, '年度沟通');
  await input().fill(text);
  await input().press('Enter');
  await endpoint.waitFor((body) => lastUser(body) === text, '源会话消息未到达模型：' + text);
  await eventually(async () => (await view(id)).session.status === 'idle', '源会话未完成回复：' + text);
}
async function dialogChoices() {
  const roles = dialog().locator(
    '[role="radio"], [role="option"], [role="menuitemradio"], input[type="radio"]',
  );
  if (await roles.count()) return roles;
  return dialog().getByRole('button');
}
async function choiceText(choice) {
  return choice.evaluate((element) => {
    const label = element.closest('label');
    return [
      element.innerText ?? '',
      element.textContent ?? '',
      label?.innerText ?? '',
      element.getAttribute('aria-label') ?? '',
    ].join('\n');
  });
}
async function choiceSelected(choice) {
  return choice.evaluate((element) => {
    if (element instanceof HTMLInputElement) return element.checked;
    for (const attribute of [
      'aria-checked',
      'aria-selected',
      'aria-pressed',
      'data-selected',
      'data-state',
    ]) {
      const value = element.getAttribute(attribute);
      if (value === 'true' || value === 'checked' || value === 'selected') return true;
    }
    const nested = element.querySelector('input[type="radio"], input[type="checkbox"]');
    if (nested instanceof HTMLInputElement) return nested.checked;
    const classes = [element.className, element.closest('label')?.className ?? ''].join(' ');
    return /(?:^|\s)(selected|checked|chosen)(?:\s|$)/.test(classes);
  });
}
async function choiceWith(text) {
  const choices = await dialogChoices();
  const count = await choices.count();
  for (let index = 0; index < count; index++) {
    const choice = choices.nth(index);
    if ((await choiceText(choice)).includes(text)) return choice;
  }
  throw new Error('引用对话中找不到答复：' + text);
}
async function openExcerptDialog() {
  if (
    !(await refOption()
      .isVisible()
      .catch(() => false))
  ) {
    await input().fill('请核对 ');
    await input().fill('请核对 @年度');
    await refOption().waitFor();
  }
  await refOption().click();
  await dialog().waitFor();
}
try {
  const instance = await client.launch();
  page = instance.page;
  page.on('pageerror', (error) => proof.errors.push('pageerror: ' + error.message));
  await input().waitFor();
  const initial = (await snapshot()).sessions.find((session) => session.kind === 'chat');
  let source;
  let target;
  await step(
    'client creates two ordinary sessions in the same workspace and activates them from the sidebar',
    async () => {
      source = await create(initial.workspace, '年度沟通');
      target = await create(initial.workspace, '核对目标');
      assert.notEqual(source.id, target.id);
      assert.notEqual(source.id, initial.id);
      assert.equal((await snapshot()).sessions.find((s) => s.id === target.id).title, '核对目标');
    },
  );
  await step('source session stores two replies with distinct verification codes', async () => {
    await sendSource(source.id, firstPrompt);
    await sendSource(source.id, secondPrompt);
    const messages = (await view(source.id)).messages;
    assert.ok(messages.some((message) => message.role === 'assistant' && message.text.includes(firstReply)));
    assert.ok(messages.some((message) => message.role === 'assistant' && message.text.includes(secondReply)));
    assert.equal((await snapshot()).sessions.find((session) => session.id === source.id).title, '年度沟通');
    assert.equal(endpoint.requests.length, 2);
  });
  let draft = '';
  await step(
    'mention picker filters to the 对话 group and the quote dialog defaults to the latest reply; Esc keeps the typed text',
    async () => {
      await activate(target.id, '核对目标');
      await input().fill('请核对 @年度');
      await refs().getByRole('group', { name: '对话', exact: true }).waitFor();
      await refOption().waitFor();
      await shot('01-reference-selection');
      await refOption().click();
      await dialog().waitFor();
      await dialog().getByText(firstReply, { exact: false }).first().waitFor();
      await dialog().getByText(secondReply, { exact: false }).first().waitFor();
      const latest = await choiceWith(secondReply);
      const earlier = await choiceWith(firstReply);
      assert.equal(await choiceSelected(latest), true, '引用对话应默认选择最新答复');
      assert.equal(await choiceSelected(earlier), false, '旧答复不应默认选中');
      await shot('02-excerpt-preview');
      await dialog().getByRole('button', { name: '插入草稿', exact: true }).focus();
      await page.keyboard.press('Escape');
      await dialog().waitFor({ state: 'hidden' });
      assert.equal(await input().inputValue(), '请核对 @年度');
      assert.equal((await view(target.id)).messages.filter((message) => message.role === 'user').length, 0);
      assert.equal(endpoint.requests.length, 2);
    },
  );
  await step(
    'inserting only the chosen latest reply keeps the original prefix and does not send or include earlier source content',
    async () => {
      await openExcerptDialog();
      const earlier = await choiceWith(firstReply);
      await earlier.click();
      assert.equal(await choiceSelected(earlier), true, '应能选择较早的答复');
      const latest = await choiceWith(secondReply);
      await latest.click();
      assert.equal(await choiceSelected(latest), true, '应能切回最新答复');
      await dialog().getByRole('button', { name: '插入草稿', exact: true }).click();
      await dialog().waitFor({ state: 'hidden' });
      draft = await eventually(async () => {
        const current = await input().inputValue();
        return current.includes(secondReply) ? current : false;
      }, '草稿未包含选中的最新答复');
      assert.ok(draft.startsWith('请核对 '), '原前缀应保留：' + draft);
      assert.ok(draft.includes('年度沟通'), '草稿应包含会话标题：' + draft);
      assert.ok(draft.includes(secondReply), '草稿应包含选中的最新答复：' + draft);
      for (const excluded of [firstReply, 'ALDER-7319', firstPrompt, secondPrompt]) {
        assert.ok(!draft.includes(excluded), '草稿不应包含：' + excluded);
      }
      assert.equal((await view(target.id)).messages.filter((message) => message.role === 'user').length, 0);
      assert.equal(endpoint.requests.length, 2);
      await shot('03-draft');
    },
  );
  await step(
    'manual send reaches the model with only the inserted excerpt and shows the actual reply',
    async () => {
      await input().press('Enter');
      const request = await endpoint.waitFor(
        (body) => userTexts(body).includes(draft),
        '目标草稿未发送到模型',
      );
      const users = request.body.messages.filter((message) => message.role === 'user');
      assert.equal(users.length, 1, '服务端不应收到旧消息或额外用户消息');
      assert.equal(textOf(users[0]), draft, '服务端收到的内容应仅为目标草稿');
      const content = users[0].content;
      if (Array.isArray(content)) {
        assert.ok(
          content.every((part) => part.type === 'text'),
          '不应包含隐式图片/文件附件',
        );
      } else {
        assert.equal(typeof content, 'string', '不应包含隐式结构化附件');
      }
      const sentPayload = JSON.stringify(request.body.messages);
      for (const excluded of [firstReply, 'ALDER-7319', firstPrompt, secondPrompt]) {
        assert.ok(!sentPayload.includes(excluded), '模型请求不应包含：' + excluded);
      }
      assert.equal(request.body.messages.filter((message) => message.role === 'tool').length, 0);
      await eventually(
        async () =>
          (await view(target.id)).messages.some(
            (message) => message.role === 'assistant' && message.text.includes(targetReply),
          ),
        '目标会话未显示实际回复',
      );
      await eventually(async () => (await view(target.id)).session.status === 'idle', '目标会话未稳定');
      await chat().getByText(targetReply, { exact: false }).first().waitFor();
      await shot('04-actual-reply');
    },
  );
  await step('full conversation mention, inspect and return to the same unsent draft', async () => {
    await input().fill('请概括 @年度');
    await refs().getByRole('option', { name: '年度沟通', exact: true }).click();
    const tag = () => chat().getByRole('button', { name: /检查完整会话.*年度沟通/ });
    await tag().click();
    const review = page.getByRole('dialog', { name: '本次引用' });
    await review.getByText('完整会话', {exact:true}).waitFor();
    await review.getByRole('button', { name: '核对原文' }).click();
    await review.getByText(firstReply, { exact:false }).waitFor();
    await review.getByText(secondReply, { exact:false }).waitFor();
    await shot('05-whole-conversation');
    await review.getByRole('button', { name: '打开原会话' }).click();
    await page.locator(`[data-session-id="${source.id}"] button[aria-current="true"]`).waitFor();
    await activate(target.id, '核对目标');
    await tag().waitFor();
    await chat().getByRole('button', { name:'检查范围' }).click();
    await review.getByRole('button', {name:'移除'}).click();
    await eventually(async () => (await input().inputValue()).trim() === '请概括', '移除引用时正文丢失');
    assert.equal(endpoint.requests.length, 3);
  });
  await step('paste a link, reject a reference alone, then send full text as one-turn context', async () => {
    await input().fill('');
    await input().evaluate((node, id) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', 'friend://conversation/' + id);
      node.dispatchEvent(new ClipboardEvent('paste', {clipboardData, bubbles:true, cancelable:true}));
    }, source.id);
    await chat().getByRole('button', { name: /检查完整会话.*年度沟通/ }).waitFor();
    await input().press('Enter');
    await chat().getByText(/引用只提供资料/).waitFor();
    assert.equal(endpoint.requests.length, 3);
    await input().press('End');
    await page.keyboard.insertText('请概括前两次讨论');
    await input().press('Enter');
    const sent = await endpoint.waitFor(body => lastUser(body).includes('请概括前两次讨论'), '完整会话未随本轮发出');
    const full = JSON.stringify(sent.body.messages);
    for (const phrase of [firstPrompt, secondPrompt, firstReply, secondReply]) assert.ok(full.includes(phrase));
    assert.ok(!lastUser(sent.body).includes(firstPrompt));
    await eventually(async () => (await view(target.id)).session.status === 'idle', '引用后会话未结束');
    assert.ok(!JSON.stringify((await view(target.id)).messages).includes(firstPrompt));
  });
  await step('archiving excludes the source session from the sidebar list', async () => {
    await act({ type: 'toggleSessionFlag', id: source.id, flag: 'archived' });
    await eventually(
      async () => (await snapshot()).sessions.find((session) => session.id === source.id)?.archived === true,
      '源会话未归档',
    );
    await eventually(async () => {
      const item = page.locator(`[data-session-id="${source.id}"]`);
      return (await item.count()) === 0 || !(await item.first().isVisible());
    }, '已归档会话仍出现在侧栏列表');
    assert.ok(await page.locator(`[data-session-id="${target.id}"]`).first().isVisible());
    await input().fill('@年度');
    await chat().locator('.pi-mention-picker:not([aria-busy="true"])').waitFor();
    assert.equal(await refOption().count(), 0);
    assert.equal(await refs().getByRole('option', {name:'年度沟通', exact:true}).count(), 0);
    await input().press('Escape');
    assert.equal(endpoint.requests.length, 4);
  });
  for (const error of endpoint.errors) proof.errors.push('fixture: ' + error);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log(
    'PASS conversation excerpt selection, preview, draft insertion, literal send and archive exclusion',
  );
} catch (error) {
  proof.errors.push(error instanceof Error ? error.stack : String(error));
  if (page) await shot('failed').catch(() => {});
  throw error;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await endpoint.close();
}
