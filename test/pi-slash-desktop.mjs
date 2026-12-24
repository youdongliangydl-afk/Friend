// Isolated desktop acceptance for the ordinary-session command picker.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { deferred, eventually, fixture, isolatedApp, lastUser, repo } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'composer-slash');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json')));
const proof = { passed: false, sourceSha256, steps: [], screenshots: [], pageErrors: [] };
const gate = deferred();
const endpoint = await fixture((body) =>
  lastUser(body) === 'slash-fixture-hold'
    ? { hold: gate.promise, content: '当前验证已结束。' }
    : '命令选择器测试回复。',
);
const client = await isolatedApp(endpoint, executable);
let page;
const chat = () => page.locator('.pi-ordinary-chat').first();
const input = () => chat().getByRole('textbox', { name: '输入消息', exact: true });
const slash = () => chat().getByRole('listbox', { name: '命令选择', exact: true });
const option = (label) => slash().getByRole('option', { name: label, exact: true });
const plus = () => chat().getByRole('button', { name: '添加附件与工作模式', exact: true });
const plusMenu = () => chat().locator('.pi-workmode-popover');
const button = (name) => page.getByRole('button', { name, exact: true });
const act = (args) => page.evaluate((args) => window.friendPi.act(args), args);
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled' });
  proof.screenshots.push(name);
};
async function step(name, run) {
  await run();
  proof.steps.push(name);
}
async function choose(command) {
  await input().fill('/' + command);
  await slash().waitFor();
  await input().press('Enter');
}
try {
  const instance = await client.launch();
  page = instance.page;
  page.on('pageerror', (error) => proof.pageErrors.push(error.message));
  // No-content event diagnostics: timings, event categories, lengths and indices only (never text).
  await page.evaluate(() => {
    const log = (window.__slashDiag = []);
    const t0 = performance.now();
    const state = () => {
      const el = document.activeElement;
      const lb = document.querySelector('.pi-ordinary-chat [role="listbox"]');
      const opts = lb ? [...lb.querySelectorAll('[role="option"]')] : [];
      return {
        focus: `${el?.tagName ?? ''}:${el?.getAttribute('role') ?? ''}:${el?.closest?.('.pi-ordinary-chat') ? 'chat' : 'other'}`,
        sel: typeof el?.selectionStart === 'number' ? el.selectionStart : null,
        option: opts.findIndex((o) => o.getAttribute('aria-selected') === 'true'),
        menu: !!document.querySelector('.pi-workmode-popover'),
      };
    };
    const push = (entry) => {
      log.push({ t: Math.round(performance.now() - t0), ...entry, ...state() });
      if (log.length > 60) log.shift();
    };
    addEventListener(
      'input',
      (e) =>
        push({
          ev: 'input',
          inputType: e.inputType ?? null,
          composing: !!e.isComposing,
          len: typeof e.target?.value === 'string' ? e.target.value.length : null,
        }),
      true,
    );
    addEventListener(
      'keydown',
      (e) =>
        push({
          ev: 'key',
          cat: e.key === 'Enter' ? 'Enter' : e.key === 'ArrowDown' ? 'ArrowDown' : 'other',
          composing: !!e.isComposing,
        }),
      true,
    );
    const kind = (e) => ({ tag: e.target?.tagName ?? '', role: e.target?.getAttribute?.('role') ?? null });
    addEventListener('focusin', (e) => push({ ev: 'focus', ...kind(e) }), true);
    addEventListener('click', (e) => push({ ev: 'click', ...kind(e) }), true);
  });
  await input().waitFor();
  const source = (await snapshot()).sessions.find((session) => session.kind === 'chat');
  const sourceFile = 'slash-reference-fixture.txt';
  writeFileSync(join(source.workspace, sourceFile), '引用工作区中的原始内容。');
  const localFile = join(client.root, 'slash-local-fixture.txt');
  writeFileSync(localFile, '本地附件原始内容。');
  const skillRoot = join(client.root, 'fixture-slash-skill');
  mkdirSync(skillRoot);
  const skillFile = join(skillRoot, 'SKILL.md');
  writeFileSync(
    skillFile,
    '---\nname: fixture-slash-skill\ndescription: Command picker test\n---\nSkill instructions for the isolated picker test.\n',
  );
  await instance.app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, skillFile);
  await act({ type: 'resource', op: 'installSkill' });
  await step(
    'slash opens above the input with real grouped commands; keyboard selects project file',
    async () => {
      await input().fill('/');
      await slash().getByRole('group', { name: '添加文件', exact: true }).waitFor();
      await slash().getByRole('group', { name: '命令', exact: true }).waitFor();
      await option('fixture-slash-skill').waitFor();
      await slash().getByRole('group', { name: '技能', exact: true }).waitFor();
      assert.equal(await option('添加本地文件').getAttribute('aria-selected'), 'true');
      const bounds = await slash().boundingBox();
      const textbox = await input().boundingBox();
      assert.ok(bounds && textbox && bounds.y >= 0 && bounds.y + bounds.height <= textbox.y);
      await shot('01-initial-commands');
      assert.equal((await input().inputValue()).length, 1, '初始斜杠草稿长度应为 1');
      assert.equal(
        await input().evaluate((el) => document.activeElement === el),
        true,
        '键盘选择前输入框应保持焦点',
      );
      assert.equal(await slash().count(), 1, '键盘选择前命令选择器应保持打开');
      assert.equal(
        await slash().locator('[role="option"][aria-selected="true"]').count(),
        1,
        '命令选择器应恰有一个高亮项',
      );
      assert.equal(
        await option('添加本地文件').getAttribute('aria-selected'),
        'true',
        '初始高亮应保持在添加本地文件',
      );
      await input().press('ArrowDown');
      assert.equal(await option('引用项目文件').getAttribute('aria-selected'), 'true');
      await input().press('Enter');
      assert.equal(await input().inputValue(), '@');
      const files = chat().getByRole('listbox', { name: '项目文件', exact: true });
      await files.getByRole('option', { name: sourceFile, exact: true }).click();
      await chat()
        .getByRole('button', { name: '移除 ' + sourceFile, exact: true })
        .waitFor();
      assert.equal(await input().inputValue(), '');
      await chat()
        .getByRole('button', { name: '移除 ' + sourceFile, exact: true })
        .click();
      assert.equal(endpoint.requests.length, 0);
    },
  );
  await step('Esc cancels the temporary command, IME and Shift+Enter preserve text', async () => {
    await input().fill('/plan');
    await option('规划模式').waitFor();
    await input().dispatchEvent('compositionstart');
    await input().dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true });
    assert.equal(await input().inputValue(), '/plan');
    assert.equal((await view(source.id)).session.workMode ?? 'normal', 'normal');
    await input().dispatchEvent('compositionend');
    await input().press('Escape');
    assert.equal(await input().inputValue(), '');
    assert.equal(await slash().count(), 0);
    await input().fill('/plan');
    await input().press('Shift+Enter');
    assert.match(await input().inputValue(), /^\/plan\n$/);
    assert.equal(await slash().count(), 0);
    await input().fill('涉及 /plan 的正常内容');
    assert.equal(await slash().count(), 0);
    assert.equal(endpoint.requests.length, 0);
  });
  await step('selecting a real skill and plus-menu attachments preserves existing drafts', async () => {
    await choose('fixture-slash-skill');
    assert.equal(await input().inputValue(), '请使用「fixture-slash-skill」技能。');
    await input().fill('请保留这段草稿');
    await plus().click();
    await plusMenu().getByRole('searchbox', { name: '搜索已安装的技能', exact: true }).fill('fixture-slash');
    await plusMenu().getByRole('button', { name: 'fixture-slash-skill', exact: true }).click();
    assert.equal(await input().inputValue(), '请保留这段草稿\n请使用「fixture-slash-skill」技能。');
    await instance.app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, localFile);
    await plus().click();
    await plusMenu().getByRole('button', { name: '添加本地文件', exact: true }).click();
    const remove = chat().getByRole('button', { name: '移除 slash-local-fixture.txt', exact: true });
    await remove.waitFor();
    assert.match(await input().inputValue(), /^请保留这段草稿/);
    await shot('02-plus-attachment-draft');
    await remove.click();
    assert.equal(endpoint.requests.length, 0);
  });
  await step('slash work-mode commands and plus-menu commands update the Pi session', async () => {
    await choose('plan');
    await eventually(
      async () => (await view(source.id)).session.workMode === 'plan',
      'slash did not enter planning',
    );
    assert.equal(await input().inputValue(), '');
    await plus().click();
    assert.equal(await input().inputValue(), '', '点击加号后草稿应为空');
    await plusMenu().waitFor();
    await plusMenu().getByRole('button', { name: '目标模式', exact: true }).waitFor();
    await plusMenu().getByRole('button', { name: '目标模式', exact: true }).click();
    await eventually(
      async () => (await view(source.id)).session.workMode === 'goal',
      'plus did not enter goal',
    );
    await choose('normal');
    await eventually(
      async () => (await view(source.id)).session.workMode === 'normal',
      'slash did not return to normal',
    );
    await choose('delegate');
    assert.match(await input().inputValue(), /委派独立子任务/);
    await chat().getByRole('button', { name: '取消委派子任务', exact: true }).click();
    assert.equal(await input().inputValue(), '');
    assert.equal(endpoint.requests.length, 0);
  });
  await step('ordinary messaging remains literal and busy commands cannot be selected', async () => {
    const natural = '请解释 /plan 的实际用途';
    await input().fill(natural);
    await input().press('Enter');
    await endpoint.waitFor(
      (body) => lastUser(body) === natural,
      'ordinary slash text did not reach the model',
    );
    await eventually(
      async () => (await view(source.id)).session.status === 'idle',
      'ordinary session did not settle',
    );
    await input().fill('slash-fixture-hold');
    await input().press('Enter');
    await endpoint.waitFor(
      (body) => lastUser(body) === 'slash-fixture-hold',
      'held model turn did not start',
    );
    await input().fill('/compact');
    await option('压缩上下文').waitFor();
    assert.equal(await option('压缩上下文').isDisabled(), true);
    await input().press('Enter');
    assert.equal(await input().inputValue(), '/compact');
    assert.equal(endpoint.requests.length, 2);
    await input().press('Escape');
    await input().fill('/handoff');
    await option('转至新会话继续').waitFor();
    assert.equal(await option('转至新会话继续').isDisabled(), true);
    await input().press('Escape');
    await input().fill('/fork');
    await option('复制为新会话').waitFor();
    assert.equal(await option('复制为新会话').isDisabled(), true);
    await shot('03-running-command-disabled');
    await input().press('Escape');
    gate.resolve();
    await eventually(
      async () => (await view(source.id)).session.status === 'idle',
      'held turn did not finish',
    );
  });
  await step(
    'ordinary @ reference picker groups files, subagents and skills and keeps drafts without sending',
    async () => {
      const initialRequests = endpoint.requests.length;
      const initialSessions = (await snapshot()).sessions.length;
      const initialMode = (await view(source.id)).session.workMode ?? 'normal';
      const references = () => chat().getByRole('listbox', { name: '选择引用', exact: true });
      const ready = () => chat().locator('.pi-mention-picker:not([aria-busy="true"])');
      const group = (name) => references().getByRole('group', { name, exact: true });
      const opt = (groupName, name) => group(groupName).getByRole('option', { name, exact: true });
      const removes = () => chat().getByRole('button', { name: /^移除 / });
      const reset = async () => {
        if (await references().count()) await input().press('Escape');
        await input().fill('');
        while (await removes().count()) await removes().first().click();
      };
      const noSend = (action) =>
        assert.equal(
          endpoint.requests.length,
          initialRequests,
          `${action} 不应发送消息，实际请求数 ${endpoint.requests.length}`,
        );
      const selectedKey = async () => {
        const selected = references().locator('[role="option"][aria-selected="true"]');
        assert.equal(await selected.count(), 1, '引用选择器应恰有一个高亮项');
        return selected.first().evaluate((el) => {
          const parent = el.closest('[role="group"]');
          return `${parent?.getAttribute('aria-label') ?? ''}/${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim()}`;
        });
      };
      const folderName = 'at-ref-folder';
      const nestedName = 'nested-at-ref.txt';
      const folder = join(source.workspace, folderName);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(source.workspace, 'fixture.txt'), '提及选择器的第二个项目文件。');
      writeFileSync(join(folder, nestedName), '下钻目录中的引用内容。');
      try {
        assert.equal(await input().inputValue(), '', '新步骤开始前输入框应为空');
        assert.equal(await removes().count(), 0, '新步骤开始前不应存在附件');
        await input().pressSequentially('@');
        await ready().waitFor();
        await references().waitFor();
        for (const name of ['项目文件', '子 Agent', '技能', '添加文件']) await group(name).waitFor();
        for (const name of ['Worker', 'Explore', 'Verifier']) await opt('子 Agent', name).waitFor();
        await opt('技能', 'fixture-slash-skill').waitFor();
        for (const name of [sourceFile, 'fixture.txt']) await opt('项目文件', name).waitFor();
        await group('添加文件').getByRole('option').first().waitFor();
        const firstSelected = await selectedKey();
        await input().press('ArrowDown');
        const movedSelected = await eventually(async () => {
          const key = await selectedKey().catch(() => null);
          return key && key !== firstSelected ? key : null;
        }, `ArrowDown 未移动引用选择器高亮，起始：${firstSelected}`);
        await input().press('ArrowUp');
        await eventually(
          async () => (await selectedKey().catch(() => null)) === firstSelected,
          `ArrowUp 未恢复到 ${firstSelected}`,
        );
        proof.atReference = {
          groups: ['项目文件', '子 Agent', '技能', '添加文件'],
          keyboard: [firstSelected, movedSelected],
        };
        await shot('at-01-reference-picker');
        await input().fill('@Verifier');
        const verifierOption = opt('子 Agent', 'Verifier');
        await verifierOption.waitFor();
        await eventually(
          async () => (await verifierOption.getAttribute('aria-selected')) === 'true',
          'Verifier 应被高亮',
        );
        await input().press('Tab');
        const verifierDraft = await eventually(async () => {
          const value = await input().inputValue();
          return value.includes('agentId=verifier') ? value : false;
        }, 'Tab 选择 Verifier 后未填入 agentId=verifier');
        assert.match(verifierDraft, /[\u4e00-\u9fff]{2,}/, '选择 Verifier 后应填入可见中文指令');
        noSend('Tab 选择 Verifier');
        proof.atReference.verifierDraft = verifierDraft;
        await shot('at-02-verifier-draft');
        await reset();
        await input().fill('@');
        await ready().waitFor();
        await references().waitFor();
        await opt('项目文件', `${folderName}/`).click();
        const nestedOption = opt('项目文件', `${folderName}/${nestedName}`);
        await nestedOption.waitFor();
        await nestedOption.click();
        const nestedRemove = chat().getByRole('button', { name: `移除 ${nestedName}`, exact: true });
        await nestedRemove.waitFor();
        assert.equal(await input().inputValue(), '', '选择目录文件后输入应为空');
        await nestedRemove.click();
        await eventually(async () => (await removes().count()) === 0, '移除目录文件后附件未清理');
        proof.atReference.folderDrilldown = `${folderName}/${nestedName}`;
        await input().fill('保留草稿 @');
        await references().waitFor();
        await opt('技能', 'fixture-slash-skill').click();
        await eventually(async () => {
          const value = await input().inputValue();
          return value.startsWith('保留草稿') && value.includes('fixture-slash-skill');
        }, '选择技能后应保留前文草稿并写入技能指令');
        noSend('选择技能');
        assert.equal(await removes().count(), 0, '选择技能不应创建附件');
        await eventually(async () => (await references().count()) === 0, '选择技能后引用选择器未关闭');
        await input().pressSequentially(' 后续草稿');
        const preservedDraft = await input().inputValue();
        assert.ok(
          preservedDraft.includes('保留草稿') && preservedDraft.includes('后续草稿'),
          '选择技能后前后草稿应同时保留',
        );
        assert.ok(preservedDraft.includes('fixture-slash-skill'), '选择技能后应保留技能指令');
        noSend('填写后续草稿');
        await reset();
        await input().fill('文件草稿 @');
        await references().waitFor();
        await opt('项目文件', sourceFile).click();
        const fileRemove = chat().getByRole('button', { name: '移除 ' + sourceFile, exact: true });
        const fileOutcome = await eventually(async () => {
          if (await fileRemove.count()) return 'attachment';
          if ((await input().inputValue()).includes(sourceFile)) return 'draft';
          return false;
        }, '选择项目文件后应仅写入草稿或生成附件');
        noSend('选择项目文件');
        assert.ok((await input().inputValue()).includes('文件草稿'), '选择项目文件后应保留已有草稿');
        proof.atReference.fileOutcome = fileOutcome;
        if (fileOutcome === 'attachment') await fileRemove.click();
        await reset();
        await input().fill('Esc 保留草稿 @');
        await references().waitFor();
        await input().press('Escape');
        await eventually(async () => (await references().count()) === 0, 'Esc 未关闭引用选择器');
        assert.ok((await input().inputValue()).startsWith('Esc 保留草稿'), 'Esc 后应保留已有草稿');
        noSend('Esc 关闭引用选择器');
        await reset();
        await input().fill('@zzzz-no-such-reference');
        await eventually(
          async () =>
            (await references().count()) === 0 || (await references().getByRole('option').count()) === 0,
          '无匹配引用时不应显示选项',
        );
        await input().press('Enter');
        noSend('空结果 Enter');
        assert.equal((await view(source.id)).session.status, 'idle', '空结果 Enter 后会话应保持空闲');
        assert.ok(
          (await input().inputValue()).includes('@zzzz-no-such-reference'),
          '空结果 Enter 不应破坏草稿',
        );
        await reset();
        await input().pressSequentially('person@');
        assert.equal(await references().count(), 0, '邮箱中的 @ 不应打开引用选择器');
        await input().pressSequentially('example.com');
        assert.equal(await references().count(), 0, '输入邮箱时不应出现引用选择器');
        assert.equal(await input().inputValue(), 'person@example.com', '邮箱文本应原样保留');
        noSend('输入邮箱');
        await reset();
        assert.equal(await input().inputValue(), '', '结束时应恢复空草稿');
        assert.equal(await removes().count(), 0, '结束时应恢复无附件');
        assert.equal(await references().count(), 0, '结束时应恢复引用选择器关闭');
        assert.equal((await view(source.id)).session.status, 'idle', '结束时会话应保持空闲');
        assert.equal(
          (await view(source.id)).session.workMode ?? 'normal',
          initialMode,
          '结束时工作模式应恢复',
        );
        assert.equal((await snapshot()).sessions.length, initialSessions, '结束时不应创建新会话');
        noSend('整个 @ 引用交互');
      } finally {
        await reset().catch(() => {});
        rmSync(folder, { recursive: true, force: true });
      }
    },
  );
  await step('desktop commands open configured settings and real side chat', async () => {
    await choose('adopt');
    const adopt = page.getByRole('dialog', { name: '交给助理跟进', exact: true });
    await adopt.waitFor();
    await adopt.getByRole('button', { name: '取消', exact: true }).click();
    assert.equal((await snapshot()).tasks.length, 0);
    await choose('mcp');
    await page.getByRole('region', { name: 'MCP', exact: true }).waitFor();
    assert.equal(endpoint.requests.length, 2);
    await shot('04-mcp-settings');
    await button('返回会话').click();
    await choose('agents');
    await page.locator('.pref-agents').waitFor();
    assert.equal(endpoint.requests.length, 2);
    await button('返回会话').click();
    await choose('side');
    await page.getByRole('textbox', { name: /^侧栏输入消息/ }).waitFor();
    const side = await eventually(
      async () => (await snapshot()).sessions.find((session) => session.parentId === source.id),
      'side branch was not created',
    );
    assert.equal(side.workspace, source.workspace);
    await shot('05-side-chat');
    await button('关闭侧聊').click();
    if (await button('关闭工作台').isVisible()) await button('关闭工作台').click();
  });
  await step('fork and new commands create sessions; Bunny receives literal slash text', async () => {
    const beforeFork = new Set((await snapshot()).sessions.map((session) => session.id));
    await choose('fork');
    const fork = await eventually(
      async () => (await snapshot()).sessions.find((session) => !beforeFork.has(session.id)),
      'fork was not created',
    );
    await page.locator(`[data-session-id="${fork.id}"] button[aria-current="true"]`).waitFor();
    await eventually(async () => (await input().inputValue()) === '', 'fork draft did not clear');
    const beforeNew = new Set((await snapshot()).sessions.map((session) => session.id));
    await choose('new');
    const created = await eventually(
      async () => (await snapshot()).sessions.find((session) => !beforeNew.has(session.id)),
      'new session was not created',
    );
    await page.locator(`[data-session-id="${created.id}"] button[aria-current="true"]`).waitFor();
    await button('Doro助理').click();
    // The previous ordinary composer is still mounted during the async navigation.
    const bunny = page.locator('.pi-manager-chat').getByRole('textbox', { name: '输入消息', exact: true });
    await bunny.fill('/plan');
    assert.equal(await bunny.inputValue(), '/plan');
    assert.equal(await page.getByRole('listbox', { name: '命令选择', exact: true }).count(), 0);
    await bunny.press('Enter');
    await endpoint.waitFor((body) => lastUser(body) === '/plan', 'Bunny did not receive literal slash text');
  });
  assert.deepEqual(endpoint.errors, []);
  assert.deepEqual(proof.pageErrors, []);
  proof.passed = true;
  console.log('PASS ordinary slash and plus menu, keyboard selection, session mode, settings and navigation');
} catch (error) {
  proof.error = error instanceof Error ? error.stack : String(error);
  if (page) await shot('failed').catch(() => {});
  throw error;
} finally {
  proof.diagnostics = page
    ? await page.evaluate(() => (window.__slashDiag ?? []).slice(-60)).catch(() => [])
    : [];
  gate.resolve();
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await endpoint.close();
}
