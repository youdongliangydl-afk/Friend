import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type Locator, type Page } from 'playwright-core';

const executablePath = process.env.FRIEND_STYLE_BROWSER;
const output = process.env.FRIEND_STYLE_OUTPUT;
const origin = 'https://form.invalid/';
const levels = ['none', 'low', 'high', 'max'];

// Link the renderer's actual stylesheet (including global overrides in import order)
// to our small entry point. No extra CSS to resize or reposition the controls.
async function assets() {
  const pkg = JSON.parse(await readFile('package.json', 'utf8'));
  const result = await build({
    entryPoints: { renderer: 'src/pi/renderer/main.tsx', fixture: 'test/pi-model-form-fixture.tsx' },
    outdir: 'output', write: false, bundle: true, minify: true, platform: 'browser', target: 'chrome138',
    format: 'esm', jsx: 'automatic',
    define: {
      'process.env.NODE_ENV': '"production"',
      __FRIEND_VERSION__: JSON.stringify(pkg.version),
      __PI_VERSION__: JSON.stringify(pkg.dependencies['@earendil-works/pi-coding-agent']),
    },
    loader: { '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl' },
  });
  const asset = (file: string) => result.outputFiles.find(item => item.path.endsWith('/' + file))!.text;
  return new Map([
    ['/index.html', await readFile('src/pi/renderer/index.html', 'utf8')],
    ['/renderer.css', asset('renderer.css')],
    ['/renderer.js', asset('fixture.js')],
    ['/friend.svg', await readFile('build/icon.svg', 'utf8')],
  ]);
}

async function box(locator: Locator) {
  const value = await locator.boundingBox();
  assert.ok(value && value.width && value.height, 'missing control: ' + locator);
  return value;
}

async function checkFooter(page: Page) {
  const footer = page.locator('.me-footer');
  assert.doesNotMatch(await footer.innerText(), /加密|只测试文本|测试不验证|尚未验证/);
  assert.equal(await footer.locator('.model-scope').count(), 0);
  const obscured = await footer.locator('button').evaluateAll(nodes => nodes.filter(node => {
    const r = node.getBoundingClientRect();
    const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return r.bottom > innerHeight || r.top < 0 || r.left < 0 || r.right > innerWidth ||
      node.scrollWidth > node.clientWidth + 1 || !node.contains(top);
  }).map(node => node.textContent));
  assert.deepEqual(obscured, []);
  return box(footer);
}

async function checkLayout(page: Page) {
  const form = page.locator('.pi-model-form');
  const { width } = await box(form);
  assert.ok(width >= Math.min(540, page.viewportSize()!.width - 300), 'avoid a narrow column in a wide window');
  assert.doesNotMatch(await form.innerText(), /思考模式|对象字段|布尔字段/);
  assert.equal(await form.locator('input[name=apiKey]').getAttribute('type'), 'password');
  assert.ok(await form.locator('input[name=supportsImages]').isVisible());
  const [preset, provider, address, model, context, output] = await Promise.all([
    '.me-presets', 'input[name=providerName]', 'input[name=baseUrl]', 'input[name=model]',
    'input[name=contextWindow]', 'input[name=maxOutputTokens]',
  ].map(selector => box(form.locator(selector))));
  assert.ok(address.y > provider.y && address.y < model.y && address.y > preset.y);
  if (width >= 640) {
    assert.ok(Math.abs(preset.y - provider.y) < 3 && provider.x > preset.x);
    assert.ok(Math.abs(context.y - model.y) < 3 && Math.abs(output.y - model.y) < 3);
  }
  const bounds = await form.evaluate(node =>
    [node, node.querySelector('.me-scroll')!, document.documentElement]
      .map(el => el.scrollWidth - el.clientWidth));
  assert.ok(bounds.every(extra => extra <= 1), 'horizontal overflow: ' + bounds);
  const footer = await checkFooter(page);
  const scroll = await box(form.locator('.me-scroll'));
  assert.ok(scroll.y + scroll.height <= footer.y + 1);
  const heading = await box(page.locator('.pi-connect-header, .pi-model-form > h3'));
  assert.ok(heading.y + heading.height <= scroll.y + 1, 'editor title overlaps the provider fields');
  if (page.viewportSize()!.width >= 900) {
    const features = await box(form.locator('.me-features'));
    assert.ok(features.y + features.height <= footer.y + 1, 'main controls should fit above actions');
  }
  if (width < 535) {
    assert.ok(provider.y > preset.y && context.y > model.y, 'narrow layout should wrap');
  }
}

const trigger = (page: Page) => page.locator('button[name=reasoningEffort]');
const menu = (page: Page) => page.locator('.rl-menu');
async function openMenu(page: Page) {
  const button = trigger(page);
  await button.scrollIntoViewIfNeeded();
  await button.press('Enter');
  await menu(page).waitFor();
  const panel = await box(menu(page));
  const footer = await checkFooter(page);
  assert.ok(panel.y >= 0 && panel.x >= 0 && panel.x + panel.width <= page.viewportSize()!.width);
  assert.ok(panel.y + panel.height <= footer.y + 1, 'menu overlaps the fixed actions');
  assert.ok(panel.width >= 240 && panel.height >= 120, 'too little space: ' + JSON.stringify(panel));
  const stable = await menu(page).evaluate(async node => {
    const samples = [];
    for (let i = 0; i < 4; i++) {
      await new Promise(requestAnimationFrame);
      const { x, y, width, height } = node.getBoundingClientRect();
      samples.push([x, y, width, height].join(','));
    }
    return new Set(samples).size === 1;
  });
  assert.ok(stable, 'fractional widths should not trigger a resize loop');
  assert.equal(await menu(page).evaluate(node => node.scrollWidth <= node.clientWidth + 1), true);
  assert.doesNotMatch(await menu(page).innerText(), /对象字段|布尔字段/);
  const providerDefault = menu(page).getByRole('button', { name: '服务商默认', exact: true });
  assert.equal(await providerDefault.getAttribute('title'), null);
  assert.ok(['true', 'false'].includes(await providerDefault.getAttribute('aria-pressed') ?? ''));
}
async function closeMenu(page: Page) {
  await page.keyboard.press('Escape');
  await menu(page).waitFor({ state: 'hidden' });
  assert.equal(await trigger(page).evaluate(node => document.activeElement === node), true);
  assert.equal(await page.locator('body').getAttribute('data-escaped'), null);
}

async function fill(page: Page) {
  const input = (name: string) => page.locator('input[name=' + name + ']');
  await input('providerName').fill('示例服务 Example');
  await input('baseUrl').fill('https://api.example.invalid/v1');
  await input('apiKey').fill('fixture-only');
  await input('model').fill('example-chat');
  await input('contextWindow').fill('131072');
  await input('maxOutputTokens').fill('8192');
}

const calls = async (page: Page) => JSON.parse(await page.locator('body').getAttribute('data-calls') ?? '[]');
async function chooseMax(page: Page) {
  await openMenu(page);
  const option = (name: string) => menu(page).locator('[aria-label="' + name + '"]');
  for (const name of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    assert.equal(await option(name).count(), 1);
  }
  for (const name of ['none', 'low', 'high']) await option(name).check();
  await option('low').press('Space');
  assert.ok(await option('high').isChecked() && !await option('low').isChecked());
  await option('low').check();
  await option('设为默认 max').click();
  for (const name of levels) assert.ok(await option(name).isChecked());
}

test('first connection, add and edit use the same responsive, keyboard-accessible model editor',
  { skip: !executablePath && 'set FRIEND_STYLE_BROWSER to run headless browser tests' }, async t => {
    const files = await assets();
    const browser = await chromium.launch({ headless: true, executablePath });
    t.after(() => browser.close());
    const sizes = [
      [1312, 880, 'light', 1], [1280, 800, 'light', 1], [900, 680, 'light', 1],
      [1440, 900, 'dark', 1], [900, 680, 'dark', 1.25],
    ] as const;
    for (const [width, height, theme, scale] of sizes) {
      const tag = width + 'x' + height + '-' + theme + (scale === 1 ? '' : '-125');
      await t.test(tag, async run => {
        // A 125% zoom on a 900x680 display gives 720x544 CSS pixels at DPR 1.25.
        const page = await browser.newPage({ viewport: { width: width / scale, height: height / scale },
          offline: true, locale: 'zh-CN', colorScheme: theme, deviceScaleFactor: scale });
        run.after(() => page.close());
        page.setDefaultTimeout(4000);
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.name));
        await page.route('**/*', route => {
          const url = new URL(route.request().url());
          const body = files.get(url.pathname);
          if (!url.href.startsWith(origin) || !body) {
            errors.push('unexpected network request');
            return route.abort();
          }
          const contentType = url.pathname.endsWith('.js') ? 'text/javascript' :
            url.pathname.endsWith('.css') ? 'text/css' : url.pathname.endsWith('.svg') ? 'image/svg+xml' : 'text/html';
          return route.fulfill({ body, contentType: contentType + '; charset=utf-8' });
        });
        const shot = async (name: string) => {
          if (!output) return;
          await page.mouse.move(0, 0);
          await page.evaluate(() => document.fonts.ready);
          await page.screenshot({ path: join(output, tag + '-' + name + '.png'), animations: 'disabled', caret: 'hide' });
        };
        const button = (name: string) => page.getByRole('button', { name, exact: true });
        const form = page.locator('.pi-model-form');
        await page.goto(origin + 'index.html?first');
        await form.waitFor();
        assert.equal(await page.locator('html').getAttribute('data-appearance-period'), theme);
        assert.equal(await button('测试连接并开始').isDisabled(), true);
        assert.ok(await button('稍后设置').isVisible());
        await checkLayout(page);
        await shot('first');
        await fill(page);
        await chooseMax(page);
        await shot('menu');
        await closeMenu(page);
        await shot('max');
        const selected = () => form.locator('.rl-tag').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-level')));
        assert.deepEqual(await selected(), levels);
        await button('移除 max').click();
        assert.deepEqual(await selected(), levels.slice(0, -1));
        assert.equal(await form.locator('.rl-tag[data-default]').count(), 1);
        await openMenu(page);
        await menu(page).getByRole('button', { name: '设为默认 max' }).click();
        await closeMenu(page);
        assert.deepEqual(await selected(), levels);
        await checkFooter(page);

        const input = (name: string) => form.locator('input[name=' + name + ']');
        await button('模型').click();
        assert.equal(await input('model').isVisible(), false);
        await button('模型').click();
        assert.equal(await input('model').inputValue(), 'example-chat');
        await input('supportsImages').uncheck();
        await input('maxOutputTokens').fill('131072');
        await button('测试连接并开始').click();
        await form.getByRole('alert').waitFor();
        assert.deepEqual(await calls(page), []);
        await input('maxOutputTokens').fill('8192');
        await button('测试连接并开始').click();
        await page.locator('body[data-done]').waitFor();
        const [action] = await calls(page);
        assert.equal((await calls(page)).length, 1);
        assert.equal(action.op, 'connect');
        assert.equal(action.providerName, '示例服务 Example');
        assert.equal(action.supportsImages, false);
        assert.equal(action.thinkingMode, 'reasoning-effort');
        assert.equal(action.reasoningEffort, 'max');
        assert.deepEqual(action.reasoningEffortLevels, levels);
        assert.equal(await page.locator('[name=apiKey]').count(), 0);

        await page.goto(origin + 'index.html?settings');
        await page.locator('[data-model-origin=add]').click();
        await shot('add');
        await checkLayout(page);
        await openMenu(page);
        await shot('add-menu');
        await page.keyboard.press('ArrowDown');
        assert.equal(await menu(page).evaluate(node => node.contains(document.activeElement)), true);
        await closeMenu(page);
        await fill(page);
        await button('自定义请求头').click();
        const headers = form.locator('[name=headersText]');
        await headers.fill('X-Example: synthetic-value');
        await button('高级设置').click();
        await input('timeoutMs').fill('60000');
        assert.ok(await form.locator('.me-scroll').evaluate(node => node.scrollTop > 0));
        await checkFooter(page);
        await page.evaluate(() => { document.body.dataset.fail = '1'; });
        await button('保存模型').click();
        const alert = form.getByRole('alert');
        await alert.waitFor();
        assert.equal(/fixture-only|synthetic-value/.test(await alert.innerText()), false);
        assert.match(await alert.innerText(), /连接失败/);
        await checkFooter(page);
        await input('baseUrl').fill('https://second.example.invalid/v1');
        assert.ok(!await input('apiKey').inputValue() && !await headers.inputValue());
        assert.ok(await button('保存模型').isDisabled());
        await button('取消').click();
        await page.evaluate(() => { delete document.body.dataset.fail; });
        assert.deepEqual((await calls(page)).map((a: { op: string }) => a.op), ['testAndSave']);
        await button('管理模型与代理').click();
        const details = button('模型详情 example-chat');
        assert.equal(await details.getAttribute('aria-expanded'), 'false');
        await details.click();
        assert.equal(await details.getAttribute('aria-expanded'), 'true');
        await page.locator('[data-model-origin=edit-sample]').click();
        await shot('edit');
        await checkLayout(page);
        assert.equal(await form.locator('input[name=apiKey]').inputValue(), '');
        await openMenu(page);
        await shot('edit-menu');
        const current = await box(menu(page).locator('[aria-label="默认 max"]'));
        const panel = await box(menu(page));
        assert.ok(current.y >= panel.y && current.y + current.height <= panel.y + panel.height + 1);
        await closeMenu(page);
        await button('测试连接').click();
        await form.getByRole('status').waitFor();
        await button('保存模型').click();
        await form.waitFor({ state: 'detached' });
        const [, probe, edit] = await calls(page);
        assert.equal(probe.op, 'testDraft');
        assert.equal(edit.op, 'testAndSave');
        assert.equal(edit.hasKey, false);
        assert.equal(edit.profileId, 'sample');
        assert.equal(edit.reasoningEffort, 'max');
        assert.deepEqual(edit.reasoningEffortLevels, levels);
        assert.deepEqual(errors, []);
      });
    }
  });
