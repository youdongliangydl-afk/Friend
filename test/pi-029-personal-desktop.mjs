// Run with node test/pi-029-personal-desktop.mjs [case-id ...] after the shared build.
// Development Electron only. Never inherit a local provider, browser profile or user data.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, model, repo } from './pi-desktop-fixture.mjs';

assert(!process.env.FRIEND_TEST_CANDIDATE && !process.env.FRIEND_PI_TEST_KEEP_PROFILE);
const dist = join(repo, 'dist-pi');
const manifest = JSON.parse(readFileSync(join(dist, 'build-info.json'), 'utf8'));
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');
function verifyBuild() {
  for (const [file, hash] of Object.entries(manifest.files)) {
    assert.equal(sha(join(dist, file)), hash, '候选文件已变化 ' + file);
  }
}
verifyBuild();
const base = join(repo, '../qa/personal-client');
mkdirSync(base, { recursive: true });
const out = mkdtempSync(join(base, 'run-'));
const report = {
  started: new Date().toISOString(), sourceSha256: manifest.sourceSha256,
  manifest: manifest.files, script: sha(import.meta.filename), fixture: sha(join(repo, 'test/pi-desktop-fixture.mjs')),
  runtime: 'hidden development Electron, disposable data, loopback fixture',
  seededBy: Object.fromEntries(['profile-location', 'companion-watches', 'companion-watch-results'].map(name => {
    const file = 'src/pi/' + name + '.ts';
    return [file, { fixtureSource: sha(join(repo, file)), buildSource: manifest.sources[file] }];
  })),
  cases: [],
};
const save = () => writeFileSync(join(out, 'result.json'), JSON.stringify(report, null, 2) + '\n');
const requested = new Set(process.argv.slice(2));

// Loaded before the real main module only when the case needs startup fault injection,
// a declared reasoning-capable fixture or a synthetic read-only source inventory.
function prepareFixture({ profile, origin, main, failures, hold, reasoning, watch }) {
  if (process.env.FRIEND_ISOLATED_TEST !== '1' || process.env.FRIEND_PI_DATA_DIR !== profile ||
      !process.argv.includes('--friend-hidden-test') || process.env.FRIEND_BASE_URL !== origin + '/v1' ||
      new URL(origin).hostname !== '127.0.0.1') throw Error('需独立隐藏的本机测试客户端');
  if (reasoning) process.env.FRIEND_REASONING_EFFORT = 'medium';
  const { ipcMain } = require('electron');
  const register = ipcMain.handle.bind(ipcMain);
  const gate = Promise.withResolvers();
  const trace = { attempts: 0, successes: 0, watchCommands: [] };
  globalThis.personalFixture = { trace, release: gate.resolve };
  ipcMain.handle = (channel, handler) => {
    if (channel === 'pi:act' && failures) return register(channel, async (event, action) => {
      if (action?.type !== 'assistant') return handler(event, action);
      if (++trace.attempts <= failures) throw Error('Synthetic Personal initialization failure');
      if (hold) await gate.promise;
      const result = await handler(event, action);
      trace.successes++;
      return result;
    });
    if (channel === 'pi:companion' && watch) return register(channel, async (event, request) => {
      const { op } = request.command;
      const preview = op === 'materialPreview' || op === 'materialClear';
      if (op !== 'view' && op !== 'update') {
        trace.watchCommands.push(op);
        if (!preview) throw Error('模拟来源禁止实际操作');
      }
      const view = structuredClone(await handler(event, preview
        ? { owner: request.owner, command: { op: 'view' } } : request));
      const current = view.profiles.find(item => item.id === view.mainProfileId);
      if (!current) throw Error('缺少本机模拟模型');
      Object.assign(view.prefs, { proactive: true, proactiveConsent: 'granted', modelId: current.id,
        monthlyLimit: 500000, modelGrants: { [current.identity]: ['chat', 'apps'] } });
      view.prefs.grants.files = { enabled: true, watch: true, scope: '/合成资料/读书会/活动报名', updatedAt: 1 };
      if (op === 'materialPreview') {
        trace.targets = request.command.targets;
        view.materials = { token: 'mock-preview', expires: Date.now() + 60000, model: current.identity,
          items: [{ id: 'summary', kind: 'files', title: '当天报名表', summary: '报名共 32 人。' }] };
      }
      return view;
    });
    return register(channel, handler);
  };
  require(main);
}

async function check(id, description, options, test) {
  if (requested.size && !requested.has(id)) return;
  const entry = { id, description, options, shots: [], pageErrors: [], passed: false };
  report.cases.push(entry);
  console.log(id, description);
  const server = await fixture(() => '已收到你的安排。');
  const client = await isolatedApp(server, undefined, {
    environmentModel: !options.offline, hidden: true, profileName: 'Personal-029-' + id + '-' + process.pid,
  });
  let page, app;
  const launch = async () => {
    let target;
    if (options.failures || options.reasoning || options.watch) {
      target = join(out, id + '.cjs');
      const data = { profile: client.data, origin: server.origin, main: join(dist, 'main.cjs'), ...options };
      writeFileSync(target, '(' + prepareFixture.toString() + ')(' + JSON.stringify(data) + ');\n');
    }
    ({ page, app } = await client.launch(target));
    page.on('pageerror', e => entry.pageErrors.push(String(e)));
    await page.setViewportSize({ width: 1330, height: 865 });
    await hidden();
  };
  async function hidden() {
    const status = await app.evaluate(({ app, BrowserWindow }, profile) => ({
      pid: process.pid, profile: app.getPath('userData') === profile,
      hidden: BrowserWindow.getAllWindows().every(w => !w.isVisible() && !w.isFocused()),
    }), client.data);
    (entry.windows ??= []).push(status);
    assert(status.hidden && status.profile);
  }
  const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
  const trace = () => app.evaluate(() => globalThis.personalFixture.trace);
  const release = () => app.evaluate(() => globalThis.personalFixture.release());
  const button = (name, root = page) => root.getByRole('button', { name, exact: true }).filter({ visible: true });
  const editor = () => page.getByRole('textbox', { name: '输入消息', exact: true }).filter({ visible: true });
  const mode = value => page.locator('.pi-app[data-workspace-mode="' + value + '"]:visible').waitFor();
  const personal = async () => {
    const dialog = page.getByRole('dialog', { name: '你好，怎么称呼你？' });
    await dialog.waitFor();
    await button('跳过', dialog).click();
    await dialog.waitFor({ state: 'hidden' });
    await mode('personal');
    await editor().waitFor();
    const state = await snapshot();
    assert.equal(state.sessions.filter(s => s.kind === 'assistant').length, 1);
    assert(state.assistantId);
    await page.locator('[data-visible-session="' + state.assistantId + '"]:visible').first().waitFor();
    entry.owner = state.assistantId;
  };
  const shot = async name => {
    const path = join(out, id + '-' + name + '.png');
    await page.screenshot({ path, scale: 'css', animations: 'disabled', timeout: 5000 });
    entry.shots.push({ name, sha256: sha(path) });
    save();
  };
  try {
    await launch();
    await test({ entry, page, app, data: client.data, button, editor, personal, mode, snapshot, trace, release, shot, server,
      restart: async () => { await client.closeWindow(); await launch(); return page; } });
    await hidden();
    entry.tasks = (await snapshot()).tasks.length;
    assert.equal(entry.tasks, 0, '未交办工作，不能自动创建任务');
    entry.passed = true;
  } catch (error) {
    entry.error = String(error.stack || error).slice(0, 3000);
    if (page && !page.isClosed()) {
      await shot('failed').catch(() => {});
      entry.ui = (await page.locator('body').innerText({ timeout: 1500 }).catch(() => '')).slice(0, 1800);
      entry.trace = await trace().catch(() => undefined);
    }
    console.error(id, entry.error, entry.ui);
  } finally {
    if (options.hold) await release().catch(() => {});
    await client.close().catch(e => { entry.closeError = String(e); });
    await server.close();
    entry.calls = Object.fromEntries(['requests', 'titles', 'reviews', 'visualReviews', 'suggestions']
      .map(k => [k, server[k].length]));
    entry.blocked = server.blocked;
    entry.errors = server.errors;
    if (Object.values(entry.calls).reduce((total, n) => total + n, 0) !== (options.chat ? 1 : 0))
      entry.unexpectedRequest = true;
    if (entry.unexpectedRequest || entry.closeError || entry.pageErrors.length ||
        entry.blocked.length || entry.errors.length) entry.passed = false;
    save();
  }
}

async function useSyntheticModel(page, owner, origin, allow) {
  // Only the fixture's synthetic data may reach the test server.
  await page.evaluate(async ({ owner, origin, allow }) => {
    const api = window.friendPi;
    const view = await api.companion({ owner, command: { op: 'view' } });
    const profile = view.profiles.find(p => p.id === view.mainProfileId);
    const active = (await api.snapshot()).settings.profiles.find(p => p.id === profile?.id);
    if (active?.id !== 'environment' || new URL(active.baseUrl).origin !== origin ||
        new URL(origin).hostname !== '127.0.0.1') throw Error('需独立本机模型');
    await api.companion({ owner, revision: view.revision, command: {
      op: 'model', identity: profile.identity, allow,
    } });
  }, { owner, origin, allow });
}

await check('P02', '原首次连接、自定义表单和稍后设置，跳过称呼后进入 Personal', { offline: true },
  async ({ page, button, personal, snapshot, shot }) => {
    await page.getByRole('heading', { name: '连接模型服务' }).waitFor();
    await shot('services');
    await button(/^自定义连接/).click();
    await page.getByLabel('服务地址').waitFor();
    await page.getByLabel('API 格式').waitFor();
    await page.getByLabel('显示名称').waitFor();
    await shot('custom');
    await button('返回').click();
    await button('稍后设置').click();
    await personal();
    assert.equal((await snapshot()).settings.profiles.length, 0);
    await shot('skipped');
  });

await check('P01', '全新资料直接进入 Personal，双模式各自保留草稿，重启恢复 Work 偏好', {},
  async ({ entry, page, button, editor, mode, personal, snapshot, restart, shot }) => {
    await personal();
    assert.equal((await snapshot()).sessions.filter(s => s.kind === 'chat').length, 0);
    const p = 'Personal 草稿 · 周六活动，尚未发送', w = 'Work 草稿 · 项目核对，尚未发送';
    await editor().fill(p);
    await shot('first');
    const { id } = await page.evaluate(() => window.friendPi.act({ type: 'new', fromWork: true }));
    assert(id && id !== entry.owner);
    entry.work = id;
    await button('Work Agent').click();
    await mode('work');
    await page.locator('[data-visible-session="' + id + '"]:visible').first().waitFor();
    assert.equal(await editor().inputValue(), '');
    await editor().fill(w);
    await button(/^Personal Agent/).click();
    await mode('personal');
    await eventually(async () => await editor().inputValue() === p, '切回 Personal 后草稿丢失');
    await button('Work Agent').click();
    await mode('work');
    await eventually(async () => await editor().inputValue() === w, '切回 Work 后草稿丢失');
    await shot('work');
    await restart();
    await mode('work');
    await eventually(async () => await editor().inputValue() === w, 'Work 重启未恢复原会话草稿');
    assert.equal((await snapshot()).assistantId, entry.owner);
    await shot('restart');
    await button(/^Personal Agent/).click();
    await mode('personal');
    await eventually(async () => await editor().inputValue() === p, '重启后 Personal 草稿丢失');
    await shot('restored');
  });

await check('P01legacy', '旧用户有普通会话、未保存模式时恢复 Work 原会话', {},
  async ({ page, entry, mode, personal, restart, editor, snapshot, shot }) => {
    await personal();
    const { id } = await page.evaluate(() => window.friendPi.act({ type: 'new', fromWork: true }));
    await eventually(async () => (await snapshot()).sessions.some(s => s.id === id && s.kind === 'chat'), '不存在普通会话');
    assert.equal((await snapshot()).settings.desktop?.startupView, undefined);
    await page.evaluate(() => localStorage.removeItem('friend-pi-product-mode'));
    const reopened = await restart();
    await mode('work');
    await reopened.locator('[data-visible-session="' + id + '"]:visible').first().waitFor();
    await editor().waitFor();
    assert.equal((await snapshot()).assistantId, entry.owner);
    assert.equal((await snapshot()).sessions.filter(s => s.kind === 'chat').length, 1);
    entry.work = id;
    await shot('legacy');
  });

for (const [id, preference] of [['P01new', { startupView: 'new' }], ['P01off', { assistantEnabled: false }]]) {
  await check(id, '无已存模式，既有启动设置优先 ' + JSON.stringify(preference), {},
    async ({ page, personal, mode, restart, snapshot, editor, shot }) => {
      await personal();
      await page.evaluate(desktop => window.friendPi.act({ type: 'settings', patch: { desktop } }), preference);
      if (preference.assistantEnabled === false) await mode('work');
      await page.evaluate(() => localStorage.removeItem('friend-pi-product-mode'));
      const reopened = await restart();
      await mode('work');
      await editor().waitFor();
      if (preference.assistantEnabled === false)
        assert(await reopened.getByRole('button', { name: 'Personal Agent', exact: true }).isDisabled());
      const state = await snapshot();
      assert.equal(state.sessions.filter(s => s.kind === 'chat').length, 1);
      await shot('restart');
    });
}

await check('D09', '主对话菜单名称、独立搜索与原项目授权详情', {},
  async ({ entry, page, button, personal, shot }) => {
    await personal();
    const menu = page.locator('.pi-session-actions-menu:visible');
    await button('当前会话操作').click();
    await menu.waitFor();
    entry.menu = await menu.innerText();
    assert.doesNotMatch(entry.menu, /搜索当前会话|恢复执行|编辑引用事项的资料与项目|项目授权|选择模型/);
    await button('历史成果', menu).waitFor();
    await button('资料访问授权', menu).waitFor();
    await shot('menu');
    await button('搜索主对话', menu).click();
    const search = page.getByRole('region', { name: '搜索主对话' });
    await search.getByRole('searchbox', { name: '搜索关键词' }).fill('合成检索');
    await search.getByText('没有符合条件的主对话记录。').waitFor();
    await shot('search');
    await button('关闭主对话搜索', search).click();
    await button('当前会话操作').click();
    await button('资料访问授权', menu).click();
    const access = page.getByRole('dialog', { name: '项目授权' });
    await access.waitFor();
    await shot('access');
    await button('关闭', access).click();
    await access.waitFor({ state: 'hidden' });
  });

await check('D09conditional', '原地引用真实规划事项，模拟中断时核对两个条件菜单名', {},
  async ({ page, entry, app, personal, button, editor, shot, snapshot }) => {
    await personal();
    const title = '读书会准备';
    await page.evaluate(({ id, title }) => window.friendPi.act({
      type: 'createMatter', id, title, goal: '准备活动名单', projects: [], files: [],
      requestId: crypto.randomUUID(), dispatch: false,
    }), { id: entry.owner, title });
    assert((await snapshot()).matters.some(m => m.title === title));
    // The view is interrupted for display only. No retries or tool calls are performed.
    await app.evaluate(({ ipcMain }, owner) => {
      const original = ipcMain._invokeHandlers.get('pi:view');
      if (!original || process.env.FRIEND_ISOLATED_TEST !== '1') throw Error('缺少隔离会话');
      ipcMain.removeHandler('pi:view');
      ipcMain.handle('pi:view', async (event, id, ...args) => {
        const view = await original(event, id, ...args);
        if (id !== owner) return view;
        return { ...view, session: { ...view.session, status: 'interrupted' } };
      });
    }, entry.owner);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await editor().waitFor();
    await button('我的事项').click();
    await button('查看事项 · ' + title).click();
    await button('在主对话引用').click();
    await page.locator('.pi-task-reference').filter({ hasText: title }).waitFor();
    await button('当前会话操作').click();
    const menu = page.locator('.pi-session-actions-menu:visible');
    await button('继续处理', menu).waitFor();
    await button('编辑引用事项的资料', menu).waitFor();
    entry.menu = await menu.innerText();
    assert.doesNotMatch(entry.menu, /恢复执行|资料与项目|搜索当前会话|项目授权/);
    await shot('conditional');
    await button('编辑引用事项的资料', menu).click();
    const edit = page.getByRole('dialog', { name: '编辑事项' });
    assert.equal(await edit.getByLabel('事项名称').inputValue(), title);
    assert.match(await edit.innerText(), /关联项目/);
    await shot('details');
    await button('取消', edit).click();
    await edit.waitFor({ state: 'detached' });
  });

await check('P03', '当前模型、可调推理强度、上下文用量圆环和详情', { reasoning: true },
  async ({ entry, page, personal, button, shot, server }) => {
    await personal();
    await useSyntheticModel(page, entry.owner, server.origin, ['chat']);
    const footer = page.locator('.pi-composer-right:visible');
    const ring = button(/^上下文窗口/, footer);
    await ring.click();
    await page.getByRole('dialog', { name: '上下文详情' }).waitFor();
    await shot('usage');
    await ring.click();
    await button(/^选择模型/, footer).click();
    const picker = page.getByRole('dialog', { name: '会话模型选项' });
    await picker.waitFor();
    const slider = picker.getByRole('slider', { name: '推理等级' });
    await slider.waitFor();
    assert(await slider.isEnabled());
    entry.initialLevel = await slider.getAttribute('aria-valuetext');
    assert.equal(entry.initialLevel, 'Medium');
    await slider.press('ArrowRight');
    await eventually(async () => await slider.getAttribute('aria-valuetext') === 'High', '未切换推理等级');
    await eventually(async () => (await page.evaluate(id => window.friendPi.view(id), entry.owner))
      .session.thinkingChoice === 'high', '推理等级没有保存在当前会话');
    await shot('reasoning');
    await button(/^选择模型/, picker).click();
    await picker.getByRole('listbox').waitFor();
    const option = picker.getByRole('option', { name: new RegExp('^' + model), selected: true });
    await option.waitFor();
    await shot('models');
  });

await check('P06', '首次打开连续两次失败，仍能在 Personal 续写，成功后保留草稿', { failures: 2 },
  async ({ entry, page, button, editor, personal, mode, snapshot, shot, trace }) => {
    const draft = '合成活动名单，等我确认后再整理。';
    await button('继续写草稿').click();
    await mode('personal');
    const local = page.getByRole('textbox', { name: '主对话临时草稿' });
    await local.fill(draft);
    await shot('failure');
    await button('重新打开').click();
    await eventually(async () => (await trace()).attempts === 2, '第二次故障未命中');
    await button('重新打开').waitFor();
    await mode('personal');
    assert.equal((await snapshot()).assistantId, undefined);
    assert.equal(await local.inputValue(), draft);
    await shot('retry');
    await button('重新打开').click();
    await personal();
    await eventually(async () => await editor().inputValue() === draft, '临时草稿未回填');
    entry.trace = await trace();
    assert.equal(entry.trace.attempts, 3);
    assert.equal(entry.trace.successes, 1);
    await shot('recovered');
  });

await check('P06late', '本人主动切换后，迟到的初始化成功不得抢回 Personal', { failures: 1, hold: true },
  async ({ mode, button, trace, release, shot, entry, snapshot }) => {
    await button('重新打开').click();
    await eventually(async () => (await trace()).attempts === 2, '未进入延迟初始化');
    if (await button('展开侧栏').isVisible()) await button('展开侧栏').click();
    await button('Work Agent').click();
    await mode('work');
    await release();
    await eventually(async () => (await trace()).successes === 1 && !!(await snapshot()).assistantId, '迟到的助理未打开');
    await mode('work');
    entry.trace = await trace();
    assert.equal(entry.trace.attempts, 2);
    await shot('stay-work');
  });

await check('P06existing', '既有主对话读取失败，保留草稿和附件，识别已变化的文件', {},
  async ({ entry, page, app, button, personal, editor, mode, shot, snapshot }) => {
    await personal();
    const prior = '这里是原草稿。', more = '继续写，暂不发。';
    const paths = ['有效附件.txt', '待核对.txt'].map(name => join(out, name));
    for (const path of paths) writeFileSync(path, '本机合成内容');
    await app.evaluate(({ dialog }, paths) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: paths });
    }, paths);
    await editor().fill(prior);
    await button('添加附件与工作模式').click();
    await button('添加文件').click();
    await page.locator('.pi-draft-chip').filter({ hasText: '有效附件.txt' }).waitFor();
    await page.locator('.pi-draft-chip').filter({ hasText: '待核对.txt' }).waitFor();
    await eventually(async () => (await page.evaluate(id => window.friendPi.readDraft(id), entry.owner)).draft === prior,
      '输入的原稿未落盘');
    await shot('before');
    // Only the synthetic owner's view fails. Snapshots, persisted drafts and attachment
    // checks still go through the unmodified host, including after renderer reload.
    await app.evaluate(({ ipcMain }, owner) => {
      const original = ipcMain._invokeHandlers.get('pi:view');
      if (!original || process.env.FRIEND_ISOLATED_TEST !== '1') throw Error('缺少隔离会话');
      globalThis.viewFault = { errors: 0, block: true };
      ipcMain.removeHandler('pi:view');
      ipcMain.handle('pi:view', (event, id, ...args) => {
        if (id === owner && globalThis.viewFault.block) {
          globalThis.viewFault.errors++;
          throw Error('Synthetic Personal read failure');
        }
        return original(event, id, ...args);
      });
    }, entry.owner);
    writeFileSync(paths[1], '内容已变化，必须重新选择。');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await button('继续写草稿').click();
    await mode('personal');
    assert.equal((await snapshot()).assistantId, entry.owner);
    await page.getByRole('textbox', { name: '主对话临时草稿' }).fill(more);
    await shot('during');
    entry.failures = await app.evaluate(() => {
      globalThis.viewFault.block = false;
      return globalThis.viewFault.errors;
    });
    assert(entry.failures > 0);
    await button('重新打开').click();
    await editor().waitFor();
    await mode('personal');
    assert.equal(await editor().inputValue(), prior + '\n' + more);
    assert.equal((await snapshot()).assistantId, entry.owner);
    await page.locator('.pi-draft-chip').filter({ hasText: '有效附件.txt' }).waitFor();
    await button('重选 待核对.txt').waitFor();
    assert(await button('发送').isDisabled());
    await shot('restored');
  });

await check('P08', '仅显示偏好内容，更正和撤回不暴露来源，不改其他记忆', { chat: true },
  async ({ entry, page, editor, button, personal, shot, server }) => {
    await personal();
    const prompt = '以后读书会尽量定在周六下午。';
    const correction = '以后读书会尽量定在周日上午。';
    const oldText = '读书会前准备书签。';
    const notes = () => page.evaluate(async () => (await window.friendPi.textMemory({ op: 'list' })).notes);
    await useSyntheticModel(page, entry.owner, server.origin, ['chat', 'memory']);
    await page.evaluate(text => window.friendPi.textMemory({
      op: 'add', topic: '读书会', text, kind: 'preference',
    }), oldText);
    const previous = (await notes()).find(n => n.scope === 'global' && n.text === oldText);
    assert(previous);
    await editor().fill(prompt);
    await button('发送').click();
    const card = page.locator('.companion-timeline-entry').filter({ has: page.getByRole('heading', { name: /^已(记住|更正)偏好$/ }) });
    await card.getByText('已记住偏好', { exact: true }).waitFor({ timeout: 25000 });
    const saved = (await notes()).find(n => n.id.startsWith('preference_') && n.topic === '读书会');
    assert(saved && saved.scope === 'session' && saved.scopeId === entry.owner && saved.text === prompt);
    assert((await card.innerText()).includes(prompt));
    assert.doesNotMatch(await card.innerText(), /查看来源|回到原消息|主对话|仅限读书会/);
    assert.equal(await card.locator('.memory-source').count(), 0);
    await shot('preference');
    await button('更正', card).click();
    await card.getByLabel('更正偏好').fill(correction);
    await button('保存', card).click();
    await card.getByText('已更正偏好', { exact: true }).waitFor();
    const updated = (await notes()).find(n => n.id === saved.id);
    assert(updated && updated.text === correction && updated.version > saved.version);
    entry.versions = [saved.version, updated.version];
    assert((await card.innerText()).includes(correction));
    assert(!(await card.innerText()).includes(prompt));
    assert.doesNotMatch(await card.innerText(), /查看来源|回到原消息|展开已授权原文/);
    await shot('corrected');
    await button('只用于这次', card).click();
    await card.waitFor({ state: 'detached' });
    const remaining = await notes();
    assert(!remaining.some(n => n.id === saved.id));
    assert(remaining.some(n => n.id === previous.id && n.version === previous.version && n.text === oldText));
    const transcript = await eventually(async () => {
      const v = await page.evaluate(id => window.friendPi.view(id), entry.owner);
      return v.session.status === 'idle' && v.messages.some(m => m.role === 'assistant' && m.text.includes('已收到你的安排')) && v;
    }, '等待真实会话收到回环模型答复', 30000);
    assert.equal(transcript.messages.filter(m => m.role === 'user' && m.text === prompt).length, 1);
    assert.equal(server.requests.length, 1);
    assert(lastUser(server.requests[0].body).includes(prompt));
    await shot('withdrawn');
  });

await check('P09', '模拟来源只读回显，核对范围、期限和行动边界，取消不创建任务', { watch: true },
  async ({ page, button, editor, personal, shot, trace, entry }) => {
    await personal();
    await editor().fill('帮我盯着活动报名和相关回复，到明天 14:00。');
    await button('发送').click();
    const card = page.getByRole('region', { name: '核对跟进范围' });
    await card.waitFor();
    await button('允许持续跟进', card).waitFor();
    await button('仅查这次', card).waitFor();
    const text = await card.innerText();
    assert.match(text, /活动报名/);
    assert.match(text, /跟进到\s*.*14:00/);
    assert.match(text, /仅整理资料和起草.*发送、预订、付费需确认/);
    assert.doesNotMatch(text, /预算|额度|本机|在线/);
    await shot('scope');
    await button('修改范围', card).click();
    const deadline = await card.getByLabel('跟进到').inputValue();
    assert.match(deadline, /T14:00$/);
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    assert.equal(new Date(deadline).toDateString(), tomorrow.toDateString());
    await card.getByRole('textbox', { name: /关键词/ }).fill('候补');
    await button('核对范围', card).click();
    await card.getByText(/只关注含「候补」/).waitFor();
    await shot('changed');
    await button('取消', card).click();
    await card.waitFor({ state: 'detached' });
    entry.trace = await trace();
    assert.deepEqual(entry.trace.watchCommands, []);
  });

await check('P05', '仅查这次进入单次资料核对，显示接收方，拒绝后不发送', { watch: true },
  async ({ page, button, editor, personal, shot, trace, entry }) => {
    await personal();
    await editor().fill('帮我盯着活动报名，到明天 14:00。');
    await button('发送').click();
    const card = page.getByRole('region', { name: '核对跟进范围' });
    await button('仅查这次', card).click();
    const once = page.getByRole('region', { name: '本次资料' });
    await once.waitFor();
    assert(await once.getByRole('checkbox', { name: '本地文件' }).isChecked());
    assert.match(await once.innerText(), /读书会.*活动报名/);
    await button('查看可选资料', once).click();
    await once.getByRole('checkbox', { name: /当天报名表/ }).check();
    const detail = await once.innerText();
    assert.match(detail, /报名共 32 人/);
    assert.match(detail, /随下一条消息发给/);
    assert(detail.includes(model));
    assert.match(detail, /已选 1 段摘录/);
    assert.doesNotMatch(detail, /不附带原件|原件或其他附件/);
    assert(await button('仅允许这一次', once).isEnabled());
    await shot('recipient');
    await button('先用现有资料', once).click();
    await once.waitFor({ state: 'detached' });
    await eventually(async () => (await trace()).watchCommands.includes('materialClear'), '拒绝后未清除预览');
    entry.trace = await trace();
    assert.deepEqual(entry.trace.watchCommands, ['materialPreview', 'materialClear']);
    assert.deepEqual(entry.trace.targets, [{ kind: 'files', object: '/合成资料/读书会/活动报名' }]);
    await shot('declined');
  });

// Prepare a previously checked synthetic watch with the product's result parser and
// store. Pause before loading it in the desktop. Grants exist only in this in-memory
// test double. The desktop profile never enables a data source or background work.
async function syntheticWatch(data, owner, reply) {
  const { tsImport } = await import('tsx/esm/api');
  const { DatabaseSync } = await import('node:sqlite');
  const { databaseFile } = await tsImport('../src/pi/profile-location.ts', import.meta.url);
  const { CompanionWatches } = await tsImport('../src/pi/companion-watches.ts', import.meta.url);
  const { watchSnapshot } = await tsImport('../src/pi/companion-watch-results.ts', import.meta.url);
  const profile = { id: 'fixture', identity: 'c'.repeat(64), label: '本机合成', active: true };
  const kind = reply ? 'lark' : 'files';
  const object = reply ? 'oc_029_synthetic' : join(data, '报名资料');
  const now = Date.now();
  const prefs = { proactive: true, exclude: [], modelGrants: { [profile.identity]: ['chat', 'apps'] },
    grants: { [kind]: { enabled: true, scope: object, watch: true, updatedAt: now } } };
  const docs = reply ? [['林岚', '周六下午 B 厅有空，还未预订。请在下午六点前告知是否保留。']] :
    [['报名表', '报名共 32 人，末八位报名编号为 25 至 32。'], ['场地说明', '原场地可坐 24 人，B 厅可坐 40 人，周六档期还没确认。']];
  const drafts = reply ? [{ title: '回复草稿', body: '谢谢，可以先告知 B 厅的租金吗？' }] : [
    { title: '询问草稿', body: '请问周六下午两点 B 厅能否安排 32 人？' },
    { title: '候补名单', body: '候补编号：25、26、27、28、29、30、31、32。' },
  ];
  const facts = docs.map(([title, text], i) => ({ reply, sample: {
    kind, title, key: 'synthetic-' + i, text, at: now,
  } }));
  const body = {
    kind: reply ? 'reply' : 'change', summary: reply ? 'B 厅有空，还未预订。' : '原场地座位不足。',
    evidence: docs.map(([, quote], i) => ({ source: i + 1,
      quote: reply ? '周六下午 B 厅有空，还未预订。' : quote })), drafts,
    ...(!reply && { comparison: { current: 32, limit: 24, unit: '个座位', kind: 'seats',
      label: '周六 14:00 · 读书会', details: 'B 厅可坐 40 人，周六档期还没确认。' } }),
  };
  const db = new DatabaseSync(databaseFile(data));
  try {
    const store = new CompanionWatches(db, {
      prefs: () => prefs, profile: () => profile, route: () => 'fixture',
      binding: () => 'fixture', valid: () => true, online: () => true, locked: () => false,
      available: () => 100000,
    });
    const watch = store.act(owner, { op: 'watchCreate', anchor: 'fixture-029', title: reply ?
      '跟进林岚关于场地的回复。' : '跟进读书会的报名人数和场地。',
      targets: [{ kind, object }], deadline: now + 3600000 });
    store.record(owner, watch, facts, watchSnapshot(facts), {
      title: '活动安排', reason: '本机合成', body: JSON.stringify(body), usage: 0, usageMeasured: true,
    }, 'fixture-session');
    const stored = store.list(owner)[0];
    assert(stored.result);
    return store.act(owner, { op: 'watchUpdate', id: stored.id, version: stored.version, action: 'pause' });
  } finally {
    db.close();
  }
}

for (const reply of [false, true]) {
  await check(reply ? 'P15' : 'P10', reply ? '已核对的合成回信和草稿，处理后结束跟进' :
    '已核对的合成超员卡片、依据、两份草稿、暂缓并重读', { storedResult: true },
    async ({ page, data, entry, button, editor, personal, mode, shot }) => {
      await personal();
      const initial = await syntheticWatch(data, entry.owner, reply);
      entry.watch = initial.id;
      const read = () => page.evaluate(async owner => {
        const { watches, prefs } = await window.friendPi.companion({ owner, command: { op: 'view' } });
        return { watches, proactive: prefs.proactive, enabled: Object.values(prefs.grants).some(g => g.enabled) };
      }, entry.owner);
      const before = await read();
      assert(!before.enabled && !before.proactive);
      assert.deepEqual(before.watches, [initial]);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await mode('personal');
      await editor().waitFor();
      const message = page.locator('.watch-message').filter({ has: page.locator('.watch-event-card') });
      await message.waitFor();
      const card = message.locator('.watch-event-card');
      const draft = '另一段没有发出的草稿。';
      await editor().fill(draft);
      if (reply) {
        assert.match(await message.innerText(), /有空，还未预订/);
        await button('停止跟进', card).waitFor();
        await button('我已处理', card).waitFor();
      } else {
        assert.equal(await card.locator('h3').innerText(), '还差 8 个座位');
        assert.match(await card.innerText(), /32 人，原有 24 个座位/);
        assert.match(await card.innerText(), /B 厅可坐 40 人，周六档期还没确认。/);
        assert.equal(await card.locator('.watch-units svg').count(), 32);
        assert.equal(await card.locator('.watch-units [data-excess]').count(), 8);
        assert.equal(await card.getByRole('button').count(), 3);
        assert.doesNotMatch(await message.innerText(), /预算|额度|本机|在线|原场地座位不足/);
        await button(/^上下文窗口/).waitFor();
        await button(/^选择模型/).waitFor();
      }
      await shot('card');
      for (const evidence of initial.result.evidence) {
        const source = message.locator('summary').filter({ hasText: reply ? '查看原文' : evidence.title });
        if (reply) {
          assert.equal(evidence.original, '周六下午 B 厅有空，还未预订。请在下午六点前告知是否保留。');
          assert.notEqual(evidence.original, evidence.quote);
          assert((await message.innerText()).includes(evidence.quote));
          assert(!(await message.innerText()).includes(evidence.original));
        }
        await source.click();
        await message.locator('details[open] blockquote')
          .filter({ hasText: reply ? evidence.original : evidence.quote }).waitFor();
      }
      await shot('evidence');
      if (reply) {
        await message.locator('summary').filter({ hasText: '收起原文' }).click();
        await message.locator('.watch-original > blockquote').waitFor();
        assert(!(await message.innerText()).includes(initial.result.evidence[0].original));
      }
      for (const [index, item] of initial.result.drafts.entries()) {
        await button('看' + item.title, card).click();
        const preview = message.getByRole('region', { name: '成果预览' });
        await preview.getByText(item.body, { exact: true }).waitFor();
        assert.equal(await editor().inputValue(), draft);
        await shot('preview-' + index);
        await button('返回原消息', preview).click();
        await preview.waitFor({ state: 'detached' });
      }
      assert.deepEqual(await read(), before, '查看原文或预览草稿不应修改成果');
      await button(reply ? '我已处理' : '暂时不用', card).click();
      await message.waitFor({ state: 'detached' });
      const after = await read();
      const stored = after.watches[0];
      assert.equal(stored.version, initial.version + 1);
      assert.equal(stored.id, initial.id);
      if (reply) {
        assert.equal(stored.state, 'handled');
        assert.equal(stored.result, undefined);
      } else {
        assert.equal(stored.result.dismissed, true);
        assert.deepEqual(stored.result.drafts, initial.result.drafts);
      }
      await page.reload({ waitUntil: 'domcontentloaded' });
      await editor().waitFor();
      await button('查看跟进安排').waitFor();
      assert.equal(await message.count(), 0);
      assert.deepEqual(await read(), after);
      assert.equal(await editor().inputValue(), draft);
      await shot('after');
    });
}
verifyBuild();
report.finished = new Date().toISOString();
report.passed = report.cases.length > 0 && report.cases.every(c => c.passed) &&
  [...requested].every(id => report.cases.some(c => c.id === id));
save();
console.log(JSON.stringify({ out, passed: report.passed, cases: report.cases.map(c => [c.id, c.passed]) }));
if (!report.passed) process.exitCode = 1;
