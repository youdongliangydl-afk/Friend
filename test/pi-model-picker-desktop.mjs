import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { build as bundle } from 'esbuild';
import { fixture, isolatedApp, repo, lastUser, toolNames, tool, eventually } from './pi-desktop-fixture.mjs';
const exe = process.argv[2],
  out = resolve(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'model-picker');
mkdirSync(out, { recursive: true });
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const proof = {
  passed: false,
  packaged: !!exe,
  sourceSha256: JSON.parse(readFileSync(join(build, 'build-info.json'))).sourceSha256,
  checks: [],
  screenshots: [],
  requests: [],
  errors: [],
  lag: {
    passed: false,
    layer: 'source-component',
    source: 'src/pi/renderer/ModelPicker.tsx',
    sourceSha256: createHash('sha256')
      .update(readFileSync(join(repo, 'src/pi/renderer/ModelPicker.tsx')))
      .digest('hex'),
    boundary: {
      bundledBy: 'esbuild stdin TSX iife fixture (bundle, write:false, jsx automatic, css empty)',
      packagedRun: !!exe,
      packagedPickerCoveredByFixture: false,
      note: 'fixture 始终打包仓库源码组件；即使运行已打包 App，本回归也只验证源码 ModelPicker，dist-pi 内的构建产物由原有实机流覆盖',
    },
    commits: [],
    chooses: [],
    checks: [],
    errors: [],
  },
};
const lagHtml = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;font:14px/1.4 sans-serif}
#root{padding:16px}
.pmp-panel{margin:0;border:1px solid #999;padding:10px;background:#fff;color:#111;max-width:calc(100vw - 20px)}
.pmp-options{max-height:180px;overflow:auto}
button{font:inherit}
</style></head><body><div id="root"></div><script>
try { window.localStorage.getItem('friend-lag'); } catch (e) {
  var store = new Map();
  Object.defineProperty(window, 'localStorage', { configurable: true, value: {
    getItem: function (k) { return store.has(k) ? store.get(k) : null; },
    setItem: function (k, v) { store.set(k, String(v)); },
    removeItem: function (k) { store.delete(k); },
    clear: function () { store.clear(); },
    key: function (i) { return Array.from(store.keys())[i] || null; },
    get length() { return store.size; }
  }});
}
</script></body></html>`;
const lagFixture = `
import { useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { ModelPicker } from './src/pi/renderer/ModelPicker.tsx';

const makeProfile = (id, model, active) => ({
  id,
  provider: 'openai-compatible',
  api: 'openai-completions',
  baseUrl: 'http://127.0.0.1:1/v1',
  apiKey: 'lag-fixture-key',
  model,
  thinkingMode: 'reasoning-effort',
  reasoningEffort: 'medium',
  active,
  locked: false,
});
const profiles = [makeProfile('lag-a', 'model-a', true), makeProfile('lag-b', 'model-b', false)];
let binding = { profileId: 'lag-a', model: 'model-a', choice: 'max' };
const commits = [];
const chooses = [];
let failNext = false;
let version = 0;
const listeners = new Set();
const emit = () => { version += 1; for (const listener of listeners) listener(); };
const subscribe = (listener) => { listeners.add(listener); return () => listeners.delete(listener); };
const snapshot = () => version;
async function adjust(choice, profile) {
  commits.push({ choice, profileId: profile.id });
  if (failNext) { failNext = false; throw new Error('模拟保存失败'); }
}
async function choose(profile) {
  chooses.push(profile.id);
  binding = { profileId: profile.id, model: profile.model };
  emit();
}
function App() {
  useSyncExternalStore(subscribe, snapshot);
  return (
    <ModelPicker
      label="会话模型"
      profiles={profiles}
      binding={binding}
      disabled={false}
      choose={choose}
      adjust={adjust}
      manage={() => {}}
    />
  );
}
window.lag = {
  binding: () => ({ ...binding }),
  commits: () => commits.map((item) => ({ ...item })),
  chooses: () => [...chooses],
  echo: (choice) => { binding = { ...binding, choice }; emit(); },
  failNext: () => { failNext = true; },
};
createRoot(document.getElementById('root')).render(<App />);
`;
async function runLagRegression(app) {
  const lag = proof.lag;
  const result = await bundle({
    stdin: { contents: lagFixture, resolveDir: repo, loader: 'tsx', sourcefile: 'friend-lag-fixture.tsx' },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'silent',
  });
  const code = result.outputFiles[0].text;
  lag.bundleBytes = code.length;
  const waiting = app.waitForEvent('window');
  await app.evaluate(
    async ({ BrowserWindow }, url) => {
      const win = new BrowserWindow({
        show: false,
        width: 480,
        height: 560,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false,
          paintWhenInitiallyHidden: true,
        },
      });
      globalThis.__friendLagWindow = win;
      await win.loadURL(url);
    },
    'data:text/html;charset=utf-8,' + encodeURIComponent(lagHtml),
  );
  let extra;
  try {
    extra = await waiting;
    extra.setDefaultTimeout(12_000);
    extra.on('pageerror', (e) => {
      lag.errors.push(e.message);
    });
    await extra.addScriptTag({ content: code });
    const frame = () =>
      extra.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const log = () =>
      extra.evaluate(() => ({
        binding: window.lag.binding(),
        commits: window.lag.commits(),
        chooses: window.lag.chooses(),
      }));
    const echo = async (choice) => {
      await extra.evaluate((value) => window.lag.echo(value), choice);
      await frame();
    };
    await frame();
    const slider = extra.getByRole('slider', { name: '推理等级' });
    const shown = () => slider.getAttribute('aria-valuetext');
    await extra.locator('.pi-model-button').click();
    await frame();
    await slider.waitFor();
    assert.equal(await shown(), 'Max');
    await slider.press('ArrowLeft');
    await frame();
    let snapshot = await log();
    assert.deepEqual(snapshot.commits, [{ choice: 'xhigh', profileId: 'lag-a' }]);
    assert.equal(snapshot.binding.choice, 'max', '父 binding 应仍停留在 max');
    assert.equal(await shown(), 'Xhigh', 'adjust 已 resolve 但父延迟回显时仍应显示 Xhigh');
    await slider.press('ArrowLeft');
    await frame();
    snapshot = await log();
    assert.deepEqual(
      snapshot.commits,
      [
        { choice: 'xhigh', profileId: 'lag-a' },
        { choice: 'high', profileId: 'lag-a' },
      ],
      '快速两次 ArrowLeft 不应丢失第二次',
    );
    assert.equal(await shown(), 'High');
    await echo('xhigh');
    assert.equal(await shown(), 'High', '过时的 xhigh 回显不应覆盖 High');
    await echo('high');
    assert.equal(await shown(), 'High', '父回显 high 时保持 High');
    await echo('low');
    assert.equal(await shown(), 'Low', '外部改为 low 应能回显');
    lag.checks.push('延迟绑定：Xhigh 保持，提交严格为 xhigh→high，过期回显不覆盖，low 可回显');
    await extra.evaluate(() => window.lag.failNext());
    await slider.press('ArrowRight');
    await frame();
    const alert = extra.locator('.pmp-error');
    await alert.waitFor();
    assert.equal(await alert.textContent(), '模拟保存失败');
    snapshot = await log();
    assert.deepEqual(snapshot.commits.at(-1), { choice: 'medium', profileId: 'lag-a' });
    assert.equal(await shown(), 'Low', '保存失败应回退到父值 low');
    await slider.press('ArrowRight');
    await frame();
    assert.equal(await shown(), 'Medium', '失败后可重试并保留待回显值');
    assert.equal(await extra.locator('.pmp-error').count(), 0);
    await echo('medium');
    assert.equal(await shown(), 'Medium');
    lag.checks.push('adjust 失败显示错误并回退父值，重试成功后继续提交');
    await extra.locator('.pi-choose-profile').click();
    await frame();
    await extra.locator('[data-profile-id="lag-b"]').click();
    await frame();
    await slider.waitFor();
    snapshot = await log();
    assert.deepEqual(snapshot.chooses, ['lag-b']);
    assert.equal(snapshot.binding.profileId, 'lag-b');
    assert.equal(await shown(), 'Medium');
    await slider.press('ArrowRight');
    await frame();
    snapshot = await log();
    assert.deepEqual(snapshot.commits.at(-1), { choice: 'high', profileId: 'lag-b' });
    await echo('high');
    assert.equal(await shown(), 'High');
    lag.checks.push('切换 profile 后按新 profile 提交并可回显');
    snapshot = await log();
    lag.commits = snapshot.commits;
    lag.chooses = snapshot.chooses;
    assert.deepEqual(lag.errors, []);
    lag.passed = true;
  } catch (error) {
    lag.errors.push(String(error));
    throw error;
  } finally {
    await app
      .evaluate(({ BrowserWindow }) => {
        const win = globalThis.__friendLagWindow;
        delete globalThis.__friendLagWindow;
        if (win && !win.isDestroyed()) win.destroy();
      })
      .catch(() => {});
    if (extra && !extra.isClosed()) await extra.close().catch(() => {});
  }
}
const base = await fixture(() => '默认回复');
const plan = await fixture((body) => {
  const prompt = lastUser(body),
    last = body.messages.at(-1);
  if (!toolNames(body).includes('task_create')) return '已核对' + prompt;
  if (prompt.includes('[Friend 任务事件]')) {
    const taskId = prompt.match(/"taskId":"([^"]+)"/)[1];
    if (last.role !== 'tool') return tool('task_inspect', { taskId }, 'check');
    if (last.tool_call_id === 'check')
      return tool(
        'task_review',
        { taskId, runId: JSON.parse(last.content).runId, verdict: 'done', summary: '核对完成。' },
        'approve',
      );
    return '读书会核对完毕。';
  }
  return last.role === 'tool'
    ? '已经安排核对。'
    : tool('task_create', { title: '核对安排', goal: '确认读书会时长。' }, 'delegate');
}, 'Friend-Planner');
const flash = await fixture((body) => '已确认' + lastUser(body), 'Friend-Flash');
const client = await isolatedApp(base, exe);
let page, app;
const state = () => page.evaluate(() => window.friendPi.snapshot());
const act = (a) => page.evaluate((v) => window.friendPi.act(v), a);
const owner = async () => {
  const s = await state();
  return s.sessions.find((t) => t.id === s.assistantId);
};
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
  proof.screenshots.push(name);
};
const button = (name) => page.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const close = async () => {
  await page.keyboard.press('Escape');
  await page.locator('.pmp-panel').waitFor({ state: 'hidden' });
};
try {
  ({ page, app } = await client.launch());
  page.on('pageerror', (e) => proof.errors.push(e.message));
  await input().waitFor();
  for (const [endpoint, model, options] of [
    [plan, 'Friend-Planner', { thinkingMode: 'reasoning-effort', reasoningEffort: 'medium' }],
    [flash, 'Friend-Flash', { thinkingMode: 'enable-thinking' }],
  ]) {
    await act({
      type: 'model',
      op: 'testAndSave',
      model,
      ...options,
      provider: 'openai-compatible',
      api: 'openai-completions',
      baseUrl: endpoint.origin + '/v1',
      apiKey: 'friend-pi-desktop-fixture-key',
    });
  }
  const profiles = (await state()).settings.profiles;
  const planner = profiles.find((p) => p.model === 'Friend-Planner'),
    worker = profiles.find((p) => p.model === 'Friend-Flash');
  const id = (await state()).sessions.find((t) => t.kind === 'chat').id;
  const session = async () => (await state()).sessions.find((t) => t.id === id);
  const model = page.locator('.pi-model-button').first(),
    list = page.locator('.pi-choose-profile'),
    slider = page.getByRole('slider', { name: '推理等级' }),
    search = page.getByRole('combobox', { name: '搜索模型或供应商' });
  const pick = async (filter, confirm = false) => {
    await list.click();
    await search.fill(filter);
    await search.press('Enter');
    if (confirm) await button('确认切换').click();
    await page.locator('.pmp-quick').waitFor();
  };
  const submit = async (text, endpoint, field, expected) => {
    await input().fill(text);
    await input().press('Enter');
    const { body } = await endpoint.waitFor((b) => lastUser(b) === text, '请求未到达对应模型');
    assert.equal(body[field], expected);
    proof.requests.push({ text, model: body.model, field, value: body[field] ?? null });
    await eventually(async () => (await session()).status === 'idle', '会话仍在运行');
  };
  const draft = '核对第一版';
  await input().fill(draft);
  await model.click();
  await list.click();
  await search.fill('无匹配的模型');
  await page.getByText('没有匹配的模型', { exact: true }).waitFor();
  await search.press('Escape');
  assert.equal(await search.inputValue(), '');
  await search.fill('Friend-');
  await search.press('ArrowDown');
  await search.press('ArrowUp');
  if (!((await page.locator('[data-keyboard=true]').getAttribute('data-profile-id')) === planner.id))
    await search.press('ArrowDown');
  await shot('01-search');
  await search.press('Enter');
  await button('确认切换').click();
  await slider.waitFor();
  assert.equal((await session()).profileId, planner.id);
  assert.equal(await input().inputValue(), draft);
  proof.checks.push('搜索、空态、Esc 清空、键盘选中和保留草稿');
  const box = await slider.boundingBox(),
    y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 3, y, { steps: 12 });
  assert.equal(await slider.getAttribute('aria-valuetext'), 'Max');
  assert.equal((await session()).thinkingChoice, undefined);
  await page.mouse.up();
  await eventually(async () => (await session()).thinkingChoice === 'max', '松手后未提交');
  await slider.press('ArrowLeft');
  await slider.press('ArrowLeft');
  await eventually(async () => (await session()).thinkingChoice === 'high', '快速连续调整未保存');
  await slider.press('End');
  await eventually(async () => (await session()).thinkingChoice === 'max', 'End 未保存');
  await shot('02-range');
  await close();
  await submit(draft, plan, 'reasoning_effort', 'max');
  await model.click();
  await slider.press('ArrowLeft');
  await slider.press('ArrowLeft');
  await eventually(async () => (await session()).thinkingChoice === 'high', '切换到 High 后未持久化');
  assert.equal(await slider.getAttribute('aria-valuetext'), 'High');
  await shot('02b-high');
  await close();
  await submit('连续调低两档后的请求', plan, 'reasoning_effort', 'high');
  await model.click();
  await button('恢复默认').click();
  await eventually(async () => (await session()).thinkingChoice === undefined, '未恢复默认');
  await close();
  await submit('核对第二版', plan, 'reasoning_effort', 'medium');
  proof.checks.push('拖动只在松手时生效，连续按键、End、恢复默认及实际强度');
  await model.click();
  await pick('Friend-Flash', true);
  await button('关闭').and(page.locator('.pmp-flags button')).click();
  await eventually(async () => (await session()).thinkingChoice === 'disabled', '未关闭思考');
  await shot('03-flags');
  await close();
  await submit('关闭思考', flash, 'enable_thinking', false);
  await model.click();
  await button('服务商默认').click();
  await eventually(async () => (await session()).thinkingChoice === 'provider', '未跟随服务商');
  await close();
  await submit('服务商设定', flash, 'enable_thinking', undefined);
  await model.click();
  await button('恢复默认').click();
  await eventually(async () => (await session()).thinkingChoice === undefined, '未恢复布尔默认');
  await close();
  await submit('按原设置', flash, 'enable_thinking', true);
  proof.checks.push('布尔开关关闭、服务商默认不传字段、恢复开启');
  await button('个人助理').click();
  await button('助理设置').click();
  await button('助理模型').click();
  await pick('Friend-Planner');
  await close();
  await page.getByRole('combobox', { name: '模型模式' }).selectOption('custom');
  await button('任务模型').click();
  await list.click();
  await page.locator('.pmp-follow').click();
  await eventually(async () => (await owner()).assignmentFollowsDefault, '任务没有跟随默认');
  await page.locator('.pmp-quick').waitFor();
  assert.equal(await slider.count(), 0);
  await close();
  await act({ type: 'model', op: 'select', profileId: worker.id });
  await button('任务模型').getByText('跟随默认 · Friend-Flash', { exact: true }).waitFor();
  await shot('04-follow');
  await button('关闭助理设置').click();
  await input().fill('安排核对读书会');
  await input().press('Enter');
  const req = await flash.waitFor((b) => lastUser(b).includes('确认读书会时长'), '任务未使用实际默认模型');
  assert.equal(req.body.enable_thinking, true);
  proof.requests.push({
    text: '委派任务',
    model: req.body.model,
    field: 'enable_thinking',
    value: req.body.enable_thinking,
  });
  await eventually(
    async () =>
      (await state()).tasks.some((t) => t.title === '核对安排' && t.status === 'done') &&
      (await owner()).status === 'idle',
    '未核验',
    25000,
  );
  assert.equal((await owner()).profileId, planner.id);
  proof.checks.push('跟随默认在新建时读取最新设置，独立派发、核对和汇报');
  await act({ type: 'settings', patch: { desktop: { theme: 'dark' } } });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(760, 580));
  await button('助理设置').click();
  await button('任务模型').click();
  await list.click();
  await page.locator('.pmp-follow[aria-selected=true][data-keyboard=true]').waitFor();
  await search.press('ArrowDown');
  await search.press('ArrowUp');
  await page.locator('.pmp-follow[data-keyboard=true]').waitFor();
  assert.ok(
    await page.locator('.pmp-panel').evaluate((el) => {
      const r = el.getBoundingClientRect();
      return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
    }),
  );
  await shot('05-narrow-dark');
  await search.press('Escape');
  await page.locator('.pmp-quick').waitFor();
  await close();
  proof.checks.push('深色窄窗与两级返回');
  await runLagRegression(app);
  assert.equal(page.isClosed(), false, '关闭额外窗口后主页面应仍打开');
  assert.ok((await state()).sessions.length > 0, '额外窗口关闭后主用例仍可读取状态');
  proof.checks.push('独立隐藏窗口源码 ModelPicker 延迟回显回归（详见 proof.lag）');
  for (const endpoint of [plan, base, flash]) {
    assert.deepEqual(endpoint.errors, []);
    assert.deepEqual(endpoint.blocked, []);
  }
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log('PASS', proof.checks);
} catch (error) {
  proof.errors.push(String(error));
  await shot('failure').catch(() => {});
  throw error;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await Promise.all([plan, flash, base].map((s) => s.close()));
}
