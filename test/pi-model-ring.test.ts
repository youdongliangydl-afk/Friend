import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { contextUsage } from '../src/pi/context-usage';
import type { View } from '../src/pi/shared';

// Run the actual usage reducer over synthetic provider receipts. Keep output
// separate from input, and leave an explicit zero distinct from an omission.
const binding = { model: 'M4', service: 'fixture', limit: 128000 };
function receipt(read: number | undefined, { complete = true, scale = 1, model = binding.model } = {}): SessionEntry {
  const cacheRead = read ?? 0;
  const message = {
    role: 'assistant' as const, model, provider: 'fixture', api: 'openai-completions' as const,
    timestamp: 0, stopReason: 'stop' as const, content: [],
    usage: {
      input: (10000 - cacheRead) * scale, cacheRead: cacheRead * scale, cacheWrite: 0,
      output: 240 * scale, totalTokens: 10240 * scale,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    forestContext: {
      service: binding.service, limit: binding.limit, cacheReported: read !== undefined, complete,
      parts: { messages: 4200 * scale, tools: 2100 * scale, skills: 950 * scale,
        system: 1700 * scale, memory: 750 * scale, other: 540 * scale },
    },
  };
  return { id: String(read), parentId: null, timestamp: new Date(0).toISOString(), type: 'message', message };
}

const executablePath = process.env.FRIEND_STYLE_BROWSER;
if (executablePath) test('Personal and Work share one main-model ring, live readings and independent menus', async t => {
  // The complete production stylesheet comes from the app entry point. Execute
  // only the Composer fixture, without booting the desktop or a live bridge.
  const bundle = await build({
    write: false, outdir: 'output', bundle: true, jsx: 'automatic', target: 'chrome138',
    platform: 'browser', define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl' },
    entryPoints: { renderer: 'src/pi/renderer/main.tsx' },
    stdin: { resolveDir: process.cwd() + '/src/pi/renderer', loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { Composer } from './Composer';
      import { applyAppearance } from './Appearance';
      import { desktopPrefs } from '../preferences';
      const root = createRoot(document.querySelector('#root'));
      const noop = () => {};
      window.calls = [];
      const action = async (request) => {
        window.calls.push(request ?? 'action');
        if (request?.type === 'compact' && window.deferCompact) {
          await new Promise((resolve, reject) => {
            window.finishCompact = error => error ? reject(Error(error)) : resolve();
          });
        }
        return {};
      };
      window.friendPi = {
        prepareSession: async () => {}, changed: () => noop, companionChanged: () => noop,
        conversationSources: async () => [],
      };
      window.draw = ({usage, work = false, showContext = true, model, running, draft = '', history = true}) => {
        const profiles = [
          {id:'primary', model, active:true, locked:false, baseUrl:'', reasoningEffort:'max',
            thinkingMode:'reasoning-effort', reasoningEffortLevels:['low','medium','high','max']},
          {id:'review', model:'Review', active:false, locked:false, baseUrl:''},
        ];
        const settings = { profiles, defaultMode:'steer', permission:'ask', desktop:{showContext, advisorEnabled:true, theme:'system'} };
        applyAppearance(desktopPrefs(settings));
        const session = { id:work?'work':'personal', kind:work?'chat':'assistant', title:'讨论', workspace:'/fixture',
          model, profileId:'primary', permission:'ask', status:running?'running':'idle', advisorProfileId:work?'review':undefined };
        const view = { session, messages:history?[{id:'1',role:'user',text:'整理要点',at:1}]:[], pending:[], delta:'',
          tools:[], queue:[], contextUsage:usage, metrics:{cacheHitPercent:23,contextPercent:90} };
        root.render(<div data-mode="development" data-workspace-mode={session.id}
          className={'pi-app pi-sidebar-hidden' + (work?'':' pi-assistant-page')}>
          <main className="pi-content" data-work-studio={work || undefined}>
            <div className="pi-main-layout">
              <div className={'pi-chat-area ' + (work?'pi-ordinary-chat':'pi-manager-chat')}>
                <div className="pi-scroll-shell"/>
                <Composer key={session.id} view={view} settings={settings} draft={draft} attachments={[]}
                  compactWork={work} workRoot={work} workCall={work?{session,unconfirmed:[]}:undefined}
                  personalMain={!work} personalCall={work?undefined:{start:action}}
                  focusVersion={0} act={action} setDraft={noop} setAttachments={noop}
                  onSettings={action} onModelOptions={action} onQuoteChange={noop} onSend={action}/>
              </div>
            </div>
          </main>
        </div>);
      };
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true,
    args: ['--disable-background-networking', '--disable-sync', '--disable-component-update', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block', deviceScaleFactor: 2,
    viewport: { width: 742, height: 660 }, colorScheme: 'light' });
  page.setDefaultTimeout(3000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => errors.push(request.url()));
  await page.setContent('<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>');
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith('/renderer.css'))!.text });
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith('/stdin.js'))!.text });
  type Options = {work?: boolean; showContext?: boolean; model?: string; running?: boolean; draft?: string; history?: boolean};
  async function draw(usage: View['contextUsage'], options: Options = {}) {
    await page.evaluate(data => Reflect.get(window, 'draw')(data), { usage, model: binding.model, ...options });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    assert.deepEqual(errors, []);
  }
  const ring = page.locator('button.cu-ring');
  const tip = page.getByRole('tooltip');
  const shot = async (name: string, details = false) => {
    if (!process.env.FRIEND_STYLE_OUTPUT) return;
    const box = (await page.locator('.pi-composer').boundingBox())!;
    const top = details ? (await page.locator('.cu-dialog:visible').boundingBox())!.y : box.y;
    const x = Math.max(0, Math.floor(box.x - 18)), y = Math.max(0, Math.floor(top - 22));
    const clip = { x, y, width: page.viewportSize()!.width - 2*x,
      height: Math.min(page.viewportSize()!.height, Math.ceil(box.y + box.height + 18)) - y };
    await page.screenshot({ path: process.env.FRIEND_STYLE_OUTPUT + '/' + name + '.png', clip, animations: 'disabled' });
  };
  const initial = contextUsage([receipt(8700)], binding);
  await draw(initial);
  assert.equal(await ring.count(), 1);
  assert.equal(await ring.innerText(), '87.0');
  await shot('01-Personal-默认');
  await ring.hover();
  await tip.waitFor();
  await shot('02-Personal-悬浮');
  const value = ring.locator('.cu-value');
  const arc = ring.locator('.cu-arc');
  const details = page.getByRole('dialog', { name: '上下文详情' });
  const model = page.locator('.pi-model-button');
  const picker = page.getByRole('dialog', { name: '会话模型选项' });
  const advisorPicker = page.getByRole('dialog', { name: '顾问选项' });
  const voice = page.getByRole('button', { name: '语音输入或持续通话' });
  async function layout(expectedButtons = 5) {
    assert.equal(await ring.count(), 1);
    assert.equal(await page.locator('.pi-composer-right > .cu-ring + .pi-model-picker').count(), 1);
    assert.equal(await page.locator('html').getAttribute('data-appearance-period'),
      await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
    const controls = page.locator('.pi-composer-bar :is(.pi-composer-left > .pi-picker-anchor > .pi-icon-button, ' +
      '.cu-ring,.pi-model-button,.wf-voice-start,.doro-voice-mic,.pi-stop-button,.pi-send-button):visible');
    const boxes = await controls.evaluateAll(buttons => buttons.map(button => {
      const { left, right, top, height } = button.getBoundingClientRect();
      return { left, right, center: top + height / 2 };
    }));
    assert.equal(boxes.length, expectedButtons);
    assert((await model.locator('.pmp-label').boundingBox())!.width > 15);
    for (const [i, box] of boxes.entries()) {
      assert(Math.abs(box.center - boxes[1].center) < 1, JSON.stringify(boxes));
      assert(box.left >= (i ? boxes[i - 1].right : 0) && box.right <= page.viewportSize()!.width, JSON.stringify(boxes));
    }
    const number = (await value.boundingBox())!, circle = (await ring.locator('svg').boundingBox())!;
    assert(Math.abs(number.x + number.width / 2 - circle.x - circle.width / 2) < 1);
    assert(Math.abs(number.y + number.height / 2 - circle.y - circle.height / 2) < 1);
    assert(number.width <= circle.width - 6, JSON.stringify({ number, circle }));
  }
  await layout();
  assert.equal(await ring.getAttribute('aria-label'), '上下文窗口 8%，缓存命中率 87.0%');
  assert.match(await arc.getAttribute('transform') ?? '', /^rotate\(-90 /);
  assert.deepEqual(await tip.locator('span').allTextContents(), ['上下文窗口', '8%', '缓存命中率', '87.0%']);
  assert.equal(await arc.getAttribute('stroke-dasharray'), '8 100');
  assert((await tip.boundingBox())!.y + (await tip.boundingBox())!.height < (await ring.boundingBox())!.y);

  // The second response changes the window and the branch-wide ratio. Keep
  // the same mounted component and tooltip through this refresh.
  const next = contextUsage([receipt(8700), receipt(9500, {scale: 6})], binding);
  await draw(next);
  assert.equal(await value.innerText(), '93.9');
  assert.equal(await arc.getAttribute('stroke-dasharray'), '48 100');
  assert.deepEqual(await tip.locator('span').allTextContents(), ['上下文窗口', '48%', '缓存命中率', '93.9%']);
  await page.keyboard.press('Escape');
  await tip.waitFor({state: 'hidden'});
  await ring.click();
  await details.locator('.cu-heading:focus').waitFor();
  assert.equal(await picker.count(), 0);
  assert.equal(await details.locator('.cu-cache span').last().innerText(), '93.9%');
  assert.equal(await details.locator('.cu-available').innerText(), '还剩 52% 可用 · 66,560 Token');
  await shot('03-Personal-详情', true);
  async function checkBar() {
    const segments = page.locator('.cu-dialog:visible .cu-fill i');
    const boxes = await segments.evaluateAll(items => items.map(item => {
      const { top, left, right } = item.getBoundingClientRect();
      return { top, left, right, key: item.getAttribute('data-category') };
    }));
    assert.deepEqual(boxes.map(b => b.key), ['messages','tools','skills','system','memory','other']);
    assert(boxes.every((b, i) => b.right > b.left && b.top === boxes[0].top && (!i || b.left >= boxes[i-1].right)));
  }
  await checkBar();
  await page.keyboard.press('Escape');
  await details.waitFor({state: 'hidden'});
  assert(await ring.evaluate(el => document.activeElement === el));
  await page.mouse.move(1,1);
  await model.focus();
  await page.keyboard.press('Shift+Tab');
  await tip.waitFor();
  assert(await ring.evaluate(el => el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none'));
  await page.keyboard.press('Enter');
  await details.waitFor();
  await model.click();
  await picker.waitFor();
  assert.equal(await details.count(), 0);
  assert.equal(await picker.getByRole('button', {name: /上下文空间|压缩设置|立即压缩/}).count(), 0);
  await ring.click();
  await details.waitFor();
  await checkBar();
  assert.equal(await picker.count(), 0);
  const settings = details.getByRole('button', { name: '压缩设置' });
  const compact = details.getByRole('button', { name: '立即压缩' });
  await page.evaluate(() => Reflect.set(window, 'deferCompact', true));
  await compact.click();
  assert(await compact.isDisabled());
  assert.equal(await compact.getAttribute('aria-busy'), 'true');
  await page.evaluate(() => Reflect.get(window, 'finishCompact')('压缩请求失败，请重试。'));
  const failure = details.getByRole('alert');
  await failure.waitFor();
  assert.equal(await failure.innerText(), '压缩请求失败，请重试。');
  await compact.click();
  await page.evaluate(() => Reflect.get(window, 'finishCompact')());
  await details.locator('button[aria-busy=true]').waitFor({ state: 'hidden' });
  assert.equal(await failure.count(), 0);
  assert(await details.isVisible());
  assert.equal(await compact.isDisabled(), false);
  await settings.click();
  await details.waitFor({ state: 'hidden' });
  await page.evaluate(() => Reflect.set(window, 'deferCompact', false));
  await draw(next, {history: false});
  await ring.click();
  assert(await compact.isDisabled());
  await draw(next, {running: true});
  assert(await compact.isDisabled());
  await draw(next, {showContext: false});
  assert.equal(await ring.count(), 0);
  assert.equal(await details.count(), 0);
  assert.equal(await tip.count(), 0);
  await model.click();
  await picker.locator('.pi-choose-profile').press('Shift+F10');
  assert.equal(await picker.getByText(/已用/).count(), 0);
  await picker.getByRole('button', {name: '上下文空间'}).click();
  await page.locator('.cu-inline').waitFor();
  await checkBar();
  await picker.getByRole('button', {name: '立即压缩'}).click();
  await picker.getByRole('button', {name: '压缩设置'}).click();
  await picker.waitFor({ state: 'hidden' });
  await page.mouse.click(1,1);
  await page.mouse.move(1,1);

  for (const [read, expected, name] of [
    [9945, '99.5', '04-Work-99.5'],
    [9995, '100.0', '05-Work-100.0'],
    [0, '0.0', '06-Work-0.0'],
    [undefined, '—', '07-Work-未上报缓存'],
  ] as const) {
    await draw(contextUsage([receipt(read)], binding), {work: true});
    assert.equal(await value.innerText(), expected);
    assert.equal(await arc.getAttribute('stroke-dasharray'), '8 100');
    await layout();
    await shot(name);
  }
  await draw(undefined, {work: true});
  assert.equal(await value.innerText(), '—');
  assert.equal(await arc.count(), 0);
  assert.equal(await ring.getAttribute('aria-label'), '上下文窗口 未知，缓存命中率 未知');
  await ring.hover();
  await tip.waitFor();
  await shot('08-Work-未上报');
  await draw(contextUsage([receipt(8700, {complete: false})], binding), {work: true});
  assert.equal(await value.innerText(), '87.0');
  assert.equal(await arc.count(), 0);
  assert.equal(await ring.getAttribute('aria-label'), '上下文窗口 未知，缓存命中率 87.0%');
  await draw(initial, {work: true});
  await model.click();
  await picker.locator('.pi-advisor-entry').click();
  await advisorPicker.getByRole('combobox', { name: '搜索顾问模型' }).waitFor();
  assert.equal(await ring.count(), 1);
  assert.equal(await advisorPicker.locator('.cu-ring').count(), 0);
  await page.mouse.click(1,1);
  await voice.click();
  await page.getByRole('group', { name: '语音方式' }).waitFor();
  assert.equal(await details.count(), 0);
  await ring.click();
  await details.waitFor();
  assert.equal(await voice.getAttribute('aria-expanded'), 'false');
  await page.mouse.click(1,1);
  await page.mouse.move(1,1);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({width: 360, height: 600});
  const long = 'M4-Research-Preview-Long-Profile-Name';
  const full = contextUsage([receipt(10000, {scale: 6, model: long})], {...binding, model: long});
  for (const work of [false, true]) {
    await draw(full, {work, model: long});
    await layout();
    await shot(work ? '10-Work-窄窗深色' : '09-Personal-窄窗深色');
  }
  await ring.hover();
  await tip.waitFor();
  await shot('11-Work-窄窗悬浮');
  await ring.click();
  await details.waitFor();
  await checkBar();
  await shot('12-Work-窄窗详情', true);
  await draw(initial, {work: true, showContext: false});
  assert.equal(await ring.count(), 0);

  // The editor itself is a top-layer popover. Escape should dismiss only
  // the active hint or details, and leave the unsent draft and controls intact.
  const draft = '第一段\n第二段\n第三段';
  await page.mouse.move(1,1);
  await draw(full, {work: true, model: long, draft, running: true});
  await layout(6);
  await page.getByRole('button', {name: '展开编辑'}).click();
  const expanded = page.getByRole('dialog', {name: '编辑草稿'});
  await expanded.waitFor();
  await ring.hover();
  await tip.waitFor();
  await page.keyboard.press('Escape');
  await tip.waitFor({state: 'hidden'});
  assert(await expanded.isVisible());
  await ring.click();
  await details.locator('.cu-heading:focus').waitFor();
  await page.keyboard.press('Escape');
  await details.waitFor({state: 'hidden'});
  assert.equal(await expanded.getByRole('textbox').inputValue(), draft);
  await page.keyboard.press('Escape');
  await expanded.waitFor({state: 'hidden'});
  assert.equal(await page.getByRole('textbox', {name: '输入消息'}).inputValue(), draft);
  const request = { type: 'compact', id: 'personal' };
  assert.deepEqual(await page.evaluate(() => Reflect.get(window, 'calls')),
    [request, request, '压缩模型', request, '压缩模型']);
  assert.deepEqual(errors, []);
});
