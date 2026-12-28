// Offline renderer integration. No Electron app, live model, system permissions or real profile.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

assert.ok(process.env.FRIEND_PI_TEST_OUTPUT, '请设置独立证据目录');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT, 'work-wait-ui');
mkdirSync(out);
const repo = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
const built = await build({
  absWorkingDir: repo,
  entryPoints: { renderer: 'src/pi/renderer/main.tsx' },
  bundle: true,
  platform: 'browser',
  format: 'esm',
  splitting: true,
  minify: true,
  jsx: 'automatic',
  target: 'chrome138',
  write: false,
  outdir: 'test-assets',
  define: {
    'process.env.NODE_ENV': '"production"',
    __FRIEND_VERSION__: JSON.stringify(pkg.version),
    __PI_VERSION__: JSON.stringify(pkg.dependencies['@earendil-works/pi-coding-agent']),
  },
  loader: { '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl' },
});
const assets = new Map(built.outputFiles.map((file) => ['/' + basename(file.path), Buffer.from(file.contents)]));
assets.set('/', readFileSync(join(repo, 'src/pi/renderer/index.html')));
assets.set('/friend.svg', readFileSync(join(repo, 'build/icon.svg')));
const origin = 'https://friend.invalid';
const proof = {
  source: 'renderer/main.tsx',
  browser: '',
  fakeBridge: true,
  assets: {},
  checks: [],
  shots: [],
  errors: [],
  blocked: [],
  passed: false,
};
for (const [name, bytes] of assets) proof.assets[name] = createHash('sha256').update(bytes).digest('hex');
const browser = await chromium.launch({
  channel: 'chrome',
  headless: true,
  args: ['--disable-background-networking', '--no-first-run', '--use-mock-keychain'],
});
proof.browser = browser.version();
const context = await browser.newContext({
  serviceWorkers: 'block',
  offline: true,
  locale: 'zh-CN',
  viewport: { width: 1240, height: 860 },
});
await context.route('**/*', (route) => {
  const url = new URL(route.request().url());
  const file = assets.get(url.pathname);
  if (url.origin !== origin || !file) {
    proof.blocked.push(url.pathname);
    return route.abort();
  }
  const contentType =
    url.pathname === '/'
      ? 'text/html'
      : url.pathname.endsWith('.svg')
        ? 'image/svg+xml'
        : url.pathname.endsWith('.css')
          ? 'text/css'
          : 'text/javascript';
  return route.fulfill({ status: 200, contentType, body: file });
});
const page = await context.newPage();
page.setDefaultTimeout(4500);
page.on('pageerror', (error) => {
  proof.errors.push(error.message);
  console.error(error.stack);
});
await page.addInitScript(() => {
  const now = Date.now();
  const session = (id, title) => ({
    id,
    title,
    kind: 'chat',
    workspace: '/synthetic/' + id,
    agentMode: 'ptc',
    profileId: 'test',
    model: 'test',
    permission: 'ask',
    status: 'idle',
    created: now,
    updated: now,
    pinned: false,
    archived: false,
  });
  const sessions = [session('A', '只读核对'), session('B', '其他会话')];
  for (const item of sessions)
    Object.assign(item, JSON.parse(sessionStorage.getItem('serverDraft:' + item.id) ?? '{}'));
  const settings = {
    profiles: [{ id: 'test', model: 'test', provider: 'openai-compatible', active: true, locked: false }],
    defaultMode: 'steer',
    permission: 'ask',
    resources: { skills: [], servers: [] },
    webProvider: 'none',
    webConfigured: false,
    desktop: { startupView: 'last', nextSentence: false, nextStepCard: false, restoreWorkbench: false },
  };
  const events = new Set();
  const records = { actions: [], reads: [], saves: [], prepares: [] };
  const readings = [],
    paused = [];
  let pause = false;
  let denied = false,
    rejectSend = false,
    deferred,
    holdSend = false,
    waits = [],
    queue = [];
  const dispatch = () => {
    for (const callback of events) callback('A');
  };
  window.friendPi = {
    changed(cb) {
      events.add(cb);
      return () => events.delete(cb);
    },
    navigate: () => () => {},
    openSession: () => () => {},
    // The current Work renderer subscribes on mount. This fixture never starts audio.
    workVoiceEvent: () => () => {},
    snapshot: async () =>
      structuredClone({
        sessions,
        settings,
        tasks: [],
        chatSchedules: [],
        modes: [{ id: 'ptc', name: 'PTC 模式', base: 'ptc', version: 1 }],
        capabilities: [],
        terminalTasks: [],
      }),
    syncCaptures: async () => ({}),
    wallpaper: async () => ({ current: null, draft: null }),
    prepareSession: async (id) => {
      records.prepares.push(id);
    },
    view: async (id) => {
      if (pause && id === 'A') await new Promise((resolve) => paused.push(resolve));
      if (denied && id === 'A') throw Error('原会话已不可访问');
      const active = sessions.find((s) => s.id === id);
      if (!active) throw Error('unknown session');
      const visible = id === 'A' && waits.length;
      return structuredClone({
        session: { ...active, branch: 'test-branch' },
        messages: visible ? [{ id: 'user', role: 'user', at: now, text: '核对两组库存' }] : [],
        queue: id === 'A' ? queue : [],
        delta: '',
        pending: [],
        tools: [],
        waitStatus: visible ? waits : undefined,
      });
    },
    saveDraft: async (id, input) => {
      records.saves.push({ id, ...input });
      const active = sessions.find((s) => s.id === id);
      active.draft = input.draft;
      active.draftRevision = input.revision + 1;
      sessionStorage.setItem(
        'serverDraft:' + id,
        JSON.stringify({ draft: active.draft, draftRevision: active.draftRevision }),
      );
      return { ...input, status: 'current', revision: active.draftRevision, attachments: [] };
    },
    act: async (action) => {
      records.actions.push(structuredClone(action));
      if (action.type !== 'send') throw Error('unexpected ' + action.type);
      if (rejectSend) {
        rejectSend = false;
        throw Error('受控拒绝');
      }
      if (holdSend) {
        holdSend = false;
        await new Promise((resolve) => {
          deferred = resolve;
        });
      }
      return { id: action.id };
    },
    waitResult(input) {
      records.reads.push(structuredClone(input));
      return new Promise((resolve, reject) => readings.push({ resolve, reject }));
    },
  };
  window.testWork = {
    pauseView: () => {
      pause = true;
    },
    releaseView: () => {
      pause = false;
      for (const done of paused.splice(0)) done();
    },
    records,
    respond: (index, value) => {
      if (value === null) readings[index].reject(Error('不可显示的后台详情'));
      else readings[index].resolve(value);
    },
    change: (options) => {
      if ('waits' in options) waits = options.waits;
      if ('denied' in options) denied = options.denied;
      if ('queue' in options) queue = options.queue;
      if ('session' in options) Object.assign(sessions[0], options.session);
      dispatch();
    },
    fail: () => {
      rejectSend = true;
    },
    hold: () => {
      holdSend = true;
    },
    settle: () => deferred(),
  };
  localStorage.setItem('friend-pi-product-mode', JSON.stringify({ mode: 'work', workSession: 'A' }));
});
const btn = (name) => page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();
const chat = (id) => page.locator('.pi-chat-area[data-visible-session="' + id + '"]').filter({ visible: true });
const input = page.getByRole('textbox', { name: '输入消息', exact: true }).filter({ visible: true }).first();
const option = btn('重开后只读汇总');
const plus = btn('添加附件与工作模式');
const addMenu = page.getByRole('group', { name: '添加附件与工作模式', exact: true });
const command = page.getByRole('option', { name: '委派选项', exact: true });
const chip = page.locator('[data-wait-summary-active]');
const original = btn('查看原结果');
const result = page.locator('[data-wait-result]');
const records = () => page.evaluate(() => window.testWork.records);
const change = (options) => page.evaluate((opts) => window.testWork.change(opts), options);
const respond = (index, value) => page.evaluate(([i, v]) => window.testWork.respond(i, v), [index, value]);
const frame = () =>
  page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
const select = async (id) => {
  await page
    .locator('.pi-session-row[data-session-id="' + id + '"] > button')
    .first()
    .click();
  await chat(id).waitFor();
};
const shot = async (name) => {
  await frame();
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled' });
  proof.shots.push(name);
};
async function check(name, fn) {
  proof.active = name;
  await fn();
  assert.deepEqual(proof.errors, []);
  proof.checks.push(name);
  console.log('ok', name);
}
async function openOptions(keyboard = false) {
  // Slash completion consumes its own command. Never overwrite a draft to get there.
  assert.equal(await input.inputValue(), '');
  const before = await chip.count();
  const sent = (await records()).actions.length;
  await input.fill('/delegate-options');
  await command.waitFor();
  assert.equal(await option.count(), 0);
  if (keyboard) await input.press('Enter');
  else await command.click();
  await option.waitFor();
  assert.equal(await chip.count(), before);
  assert.equal(await input.inputValue(), '');
  assert.equal((await records()).actions.length, sent);
  assert.ok(await btn('返回草稿').evaluate(button => button.matches(':focus')));
}
async function toggle(pressed = false) {
  await openOptions();
  assert.equal(await option.getAttribute('aria-pressed'), String(pressed));
  await option.click();
  await chip.waitFor({ state: pressed ? 'detached' : 'visible' });
}
try {
  await page.goto(origin);
  await chat('A').waitFor();
  await check('PTC 初始关闭，开启和取消均不改输入', async () => {
    await plus.click();
    await addMenu.waitFor();
    assert.equal(await option.count(), 0);
    assert.equal(await addMenu.locator('details,summary').count(), 0);
    assert.doesNotMatch(await addMenu.innerText(), /当前项目|更多命令|重开后只读汇总/);
    assert.match(await addMenu.innerText(), /重新读取项目说明[\s\S]*导出会话为 Markdown/);
    await page.keyboard.press('End');
    assert.ok(await addMenu.evaluate(menu => [...menu.querySelectorAll('button:enabled')].at(-1).matches(':focus')));
    await page.keyboard.press('Home');
    assert.ok(await addMenu.evaluate(menu => menu.querySelector('button:enabled').matches(':focus')));
    await page.keyboard.press('Escape');
    await addMenu.waitFor({ state: 'detached' });
    await openOptions();
    assert.equal(await option.getAttribute('aria-pressed'), 'false');
    await shot('01-option');
    await option.click();
    await chip.waitFor();
    assert.equal(await input.inputValue(), '');
    await toggle(true);
    await toggle();
    await input.fill('我只输入这一句。');
    await shot('02-grant');
    await btn('取消本轮重开后只读汇总').click();
    assert.equal(await input.inputValue(), '我只输入这一句。');
    assert.equal(await chip.count(), 0);
    assert.equal((await records()).actions.length, 0);
  });

  await check('正文、持久草稿和斜杠命令均不能开启授权，成功后下一条相同原文不带许可', async () => {
    const text = '重开后只读汇总。复制内容也不授予权限。';
    await input.fill('/重开后只读汇总');
    assert.equal(await option.count(), 0);
    await input.fill(text);
    assert.equal(await chip.count(), 0);
    await input.fill('');
    await toggle();
    await input.fill(text);
    await input.press('Enter');
    await chip.waitFor({ state: 'detached' });
    await input.fill(text);
    await input.press('Enter');
    await page.waitForFunction(() => window.testWork.records.actions.length === 2);
    const { actions, saves } = await records();
    assert.equal(actions[0].id, 'A');
    assert.equal(actions[0].waitSummary, true);
    assert.equal(actions[0].text, text);
    assert.notEqual(actions[0].requestId, actions[1].requestId);
    assert.equal(actions[1].text, text);
    assert.equal('waitSummary' in actions[1], false);
    assert.ok(saves.every((item) => !('waitSummary' in item)));
    assert.ok(
      await page.evaluate(() => Object.values(localStorage).every((value) => !value.includes('waitSummary'))),
    );
  });
  await check('失败保留本轮选择，切换会话和模式后均清空，延迟成功不影响新会话', async () => {
    await toggle();
    await input.fill('本轮核对');
    await page.evaluate(() => window.testWork.fail());
    await input.press('Enter');
    await page.locator('.pi-compose-error').filter({ hasText: '受控拒绝' }).waitFor();
    assert.equal(await page.getByRole('alert').filter({ hasText: '受控拒绝' }).count(), 1);
    assert.equal(await input.inputValue(), '本轮核对');
    await chip.waitFor();
    await select('B');
    assert.equal(await chip.count(), 0);
    await select('A');
    assert.equal(await chip.count(), 0);
    assert.equal(await input.inputValue(), '本轮核对');
    await input.fill('');
    await toggle();
    await change({ session: { workMode: 'plan' } });
    await chip.waitFor({ state: 'detached' });
    await plus.click();
    assert.equal(await option.count(), 0);
    await plus.click();
    await input.fill('/delegate-options');
    await page.getByRole('listbox', { name: '命令选择' }).waitFor();
    assert.equal(await command.count(), 0);
    await input.press('Escape');
    await change({ session: { workMode: 'normal' } });
    await btn('退出规划模式').waitFor({ state: 'detached' });
    await toggle();
    await input.fill('延迟返回的独立核对');
    await page.evaluate(() => window.testWork.hold());
    await input.press('Enter');
    await page.waitForFunction(() => window.testWork.records.actions.length === 4);
    await select('B');
    await toggle();
    await page.evaluate(() => window.testWork.settle());
    await frame();
    assert.equal(await chip.count(), 1);
    await select('A');
    assert.equal(await chip.count(), 0);
    assert.equal((await records()).actions.length, 4);
  });
  const first = {
    child: 'child-original-A',
    request: 'request-original-A',
    title: '库存与退货',
    state: 'ready',
    readable: true,
  };
  const second = {
    child: 'child-original-B',
    request: 'request-original-B',
    title: '费用核对',
    state: 'failed',
    readable: true,
  };
  const hold = {
    id: 'frozen-wait-original',
    policy: 'single',
    state: 'held',
    authorized: false,
    targets: [first],
  };
  const panel = page.locator('details[data-wait-status]');
  const inspect = async (wait) => {
    await change({ waits: [wait] });
    await page
      .locator('details[data-wait-policy="' + wait.policy + '"][data-wait-status="' + wait.state + '"]')
      .waitFor();
    await frame();
  };
  const singleRequest = { id: 'A', waitId: hold.id, child: first.child, request: first.request };
  const latestCalls = () => page.evaluate(() => window.testWork.records.actions.length);
  const beforeView = await latestCalls();
  const layout = async () => {
    const measures = await page.evaluate(() => {
      const rows = [
        ...document.querySelectorAll(
          '.pi-wait-results, .pi-wait-row, .pi-wait-row summary, .pi-wait-body, .pi-wait-line, [data-wait-result]',
        ),
      ];
      return rows.map((row) => ({
        name: row.localName,
        overflow: row.scrollWidth - row.clientWidth,
        clipped: row.getBoundingClientRect().right > window.innerWidth + 1 || row.getBoundingClientRect().left < 0,
      }));
    });
    assert.ok(
      measures.length >= 3 && measures.every((row) => row.overflow <= 1 && !row.clipped),
      JSON.stringify(measures),
    );
    return measures;
  };
  await check('C05 核对原派工，展开不读取，点击仅回读绑定请求，长正文分段加载', async () => {
    const spawn = { ...hold, policy: 'spawn', state: 'interrupted' };
    await inspect(spawn);
    await shot('03-spawn');
    await panel.locator('summary').click();
    await panel.locator('[data-wait-target]').waitFor();
    assert.equal((await records()).reads.length, 0);
    await original.click();
    assert.deepEqual((await records()).reads, [singleRequest]);
    const text = '库存共 143 件。<img src=x onerror=alert(1)>\n' + '原文'.repeat(6100);
    await respond(0, { text, status: 'idle', next: 13776 });
    await result.waitFor();
    assert.equal(await result.textContent(), text);
    assert.equal(await result.locator('img').count(), 0);
    await change({ waits: [spawn] });
    await frame();
    assert.equal(await result.textContent(), text);
    await btn('继续读取原结果').click();
    assert.deepEqual((await records()).reads[1], { ...singleRequest, offset: 13776 });
    await respond(1, { text: '\n原结果末尾', status: 'idle' });
    await page.waitForFunction(() =>
      document.querySelector('[data-wait-result]')?.textContent.endsWith('原结果末尾'),
    );
    assert.equal(await btn('继续读取原结果').count(), 0);
    assert.equal(await result.textContent(), text + '\n原结果末尾');
    await layout();
    await panel.locator('summary').click();
    await result.waitFor({ state: 'detached' });
    assert.equal(await latestCalls(), beforeView);
  });
  await check('C03 多目标并发回读，迟到的旧目标不覆盖当前项，长标题和无空格正文在窄窗可读', async () => {
    await page.setViewportSize({ width: 605, height: 740 });
    await inspect({
      ...hold,
      state: 'timeout',
      policy: 'all',
      targets: [
        first,
        second,
        { ...second, child: 'waiting', title: '项目核对'.repeat(15), state: 'pending', readable: false },
      ],
    });
    await panel.locator('summary').click();
    await panel.locator('[data-wait-target]').first().waitFor();
    assert.equal(await panel.locator('button[aria-label="查看原结果"]').count(), 2);
    await panel.locator('[data-wait-target="ready"] button').click();
    await panel.locator('[data-wait-target="failed"] button').click();
    assert.deepEqual((await records()).reads[3], {
      ...singleRequest,
      child: second.child,
      request: second.request,
    });
    await respond(3, { text: '汇率表暂缺。' + 'A'.repeat(1024), status: 'failed' });
    await result.waitFor();
    await respond(2, { text: '第一条的滞后响应', status: 'idle' });
    await frame();
    assert.equal(await result.getAttribute('data-wait-result'), 'failed');
    assert.equal(await page.getByText('第一条的滞后响应').count(), 0);
    await layout();
    await shot('04-group-narrow');
    await btn('收起原结果').click();
    await result.waitFor({ state: 'detached' });
    await page.setViewportSize({ width: 1240, height: 860 });
    await shot('05-group');
    assert.equal(await latestCalls(), beforeView);
  });
  await check('C04 更换请求、撤权和换会话立即清空预览，旧回包一律丢弃', async () => {
    await inspect(hold);
    await original.click();
    await respond(4, { text: '旧结果', status: 'idle', next: 1024 });
    await result.waitFor();
    await shot('06-original');
    await btn('继续读取原结果').click();
    await inspect({ ...hold, targets: [{ ...first, request: 'new-request' }] });
    await result.waitFor({ state: 'detached' });
    await respond(5, { text: '不可拼入新结果', status: 'idle' });
    await frame();
    assert.equal(await result.count(), 0);
    await original.click();
    assert.equal((await records()).reads[6].request, 'new-request');
    await inspect({ ...hold, targets: [{ ...first, request: 'new-request', readable: false }] });
    assert.equal(await original.count(), 0);
    await respond(6, { text: '撤权后不可见的文字', status: 'idle' });
    await frame();
    assert.equal(await result.count(), 0);
    await inspect(hold);
    await original.click();
    await select('B');
    await respond(7, { text: '不属于当前会话', status: 'idle' });
    await frame();
    assert.equal(await panel.count(), 0);
    await page.evaluate(() => window.testWork.pauseView());
    await select('A');
    await frame();
    assert.equal(await panel.count(), 0);
    await page.evaluate(() => window.testWork.releaseView());
    await panel.waitFor();
    assert.equal(await result.count(), 0);
    await original.click();
    await respond(8, { text: '已读首页', status: 'idle', next: 1401 });
    await result.waitFor();
    await btn('继续读取原结果').click();
    await respond(9, null);
    await result.waitFor({ state: 'detached' });
    await page.getByText('当前无法读取，请核对原会话和访问权限。', { exact: true }).waitFor();
    assert.equal(await page.getByText('不可显示的后台详情').count(), 0);
    await original.click();
    await respond(10, { text: '授权撤销后不能残留的正文', status: 'idle' });
    await result.waitFor();
    await change({ denied: true });
    await panel.waitFor({ state: 'detached' });
    assert.equal(await result.count(), 0);
    assert.equal(await latestCalls(), beforeView);
  });

  await check('C01/C03 时间、等候策略、同文凭证变化及收件状态可回读，缩小到 360px 会话仍可操作', async () => {
    await page.locator('.pi-error button').click();
    await change({ denied: false, waits: [] });
    const date = Date.now() + 150_000;
    await inspect({
      ...hold,
      policy: 'any',
      state: 'waiting',
      authorized: true,
      deadline: date,
      targets: [first, { ...second, state: 'running', readable: false }],
    });
    await page.setViewportSize({ width: 510, height: 730 });
    await panel.locator('summary').click();
    await panel.locator('time').waitFor();
    assert.equal(await panel.locator('time').getAttribute('dateTime'), new Date(date).toISOString());
    assert.match(await panel.innerText(), /任一项返回/);
    assert.match(await panel.innerText(), /已允许重开后只读汇总/);
    await layout();
    await shot('07-any');
    const bounds = await chat('A').boundingBox();
    proof.narrow = bounds.width;
    assert.ok(bounds.width <= 380);
    await original.click();
    await panel.locator('summary').click();
    await original.waitFor();
    await respond(11, { text: '已收起后才到达的旧结果', status: 'idle' });
    await frame();
    assert.equal(await result.count(), 0);
    await inspect({ ...hold, state: 'received', targets: [{ ...first, state: 'received' }] });
    await original.click();
    await respond(12, { text: '核对完成，退货 19 件。', status: 'idle' });
    await result.waitFor();
    await layout();
    await shot('08-received-narrow');
    await inspect({ ...hold, state: 'cancelled', targets: [{ ...first, state: 'ready' }] });
    assert.equal(await result.count(), 0);
    await change({
      waits: [{ ...hold, state: 'received', targets: [{ ...first, state: 'received', readable: false }] }],
    });
    await panel.waitFor({ state: 'detached' });
    assert.equal(await latestCalls(), beforeView);
  });

  await check('开启后草稿可恢复，授权不随重载保存，窄窗键盘开关可用', async () => {
    await page.setViewportSize({ width: 510, height: 785 });
    await change({ waits: [] });
    await openOptions(true);
    await page.keyboard.press('ArrowDown');
    assert.ok(await option.evaluate(button => button.matches(':focus')));
    await page.keyboard.press('Enter');
    await chip.waitFor();
    const draft = '仅恢复草稿，重开后只读汇总。';
    await input.fill(draft);
    await page.waitForFunction((text) => window.testWork.records.saves.some((item) => item.draft === text), draft);
    const b = await chip.boundingBox();
    assert.ok(b.x >= 0 && b.x + b.width <= 510);
    await shot('09-keyboard-narrow');
    assert.equal(await latestCalls(), beforeView);
    proof.records = await records();
    await page.reload();
    await chat('A').waitFor();
    assert.equal(await input.inputValue(), draft);
    assert.equal(await chip.count(), 0);
    await plus.click();
    await addMenu.waitFor();
    assert.equal(await option.count(), 0);
    await shot('10-reloaded');
    await page.keyboard.press('Escape');
    assert.equal(await input.inputValue(), draft);
    // Start a separate command after verifying the restored draft and the empty grant.
    await input.fill('');
    await openOptions(true);
    assert.equal(await option.getAttribute('aria-pressed'), 'false');
    await page.keyboard.press('Escape');
    await option.waitFor({ state: 'detached' });
    assert.equal(await latestCalls(), 0);
  });
  await check('一次手动选择遇到同轮双击只能提交一个带授权的请求', async () => {
    await toggle();
    await input.fill('只提交一次本次核对');
    await page.evaluate(() => {
      window.testWork.hold();
      const send = document.querySelector('.pi-send-button');
      send.click();
      send.click();
    });
    await frame();
    assert.equal((await records()).actions.length, 1);
    assert.equal((await records()).actions[0].waitSummary, true);
    await page.evaluate(() => window.testWork.settle());
    await chip.waitFor({ state: 'detached' });
  });
  await check('当前尝试失败后可手动重试，成功后原选择随本轮结束', async () => {
    await toggle();
    await input.fill('允许这轮重新提交');
    await page.evaluate(() => window.testWork.fail());
    await input.press('Enter');
    await page.locator('.pi-compose-error').filter({ hasText: '受控拒绝' }).waitFor();
    assert.equal(await chip.count(), 1);
    await input.press('Enter');
    await chip.waitFor({ state: 'detached' });
    const attempts = (await records()).actions.slice(1);
    assert.equal(attempts.length, 2);
    assert.notEqual(attempts[0].requestId, attempts[1].requestId);
    assert.ok(attempts.every((row) => row.waitSummary === true && row.text === '允许这轮重新提交'));
    assert.equal(await input.inputValue(), '');
  });
  assert.deepEqual(proof.blocked, []);
  proof.passed = true;
} catch (error) {
  proof.failure = error.message;
  await page.screenshot({ path: join(out, 'failure.png'), timeout: 1600 }).catch(() => {});
  throw error;
} finally {
  if (proof.records) proof.afterReload = await records().catch(() => ({}));
  else proof.records = await records().catch(() => ({}));
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' });
  await browser.close();
}
