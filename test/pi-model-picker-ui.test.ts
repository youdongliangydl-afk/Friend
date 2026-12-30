import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type Locator } from 'playwright-core';
import type { PickerFixtureCall, PickerFixtureOptions } from './fixtures/model-picker-renderer';
import type { Action } from '../src/pi/shared';

const executablePath = process.env.FRIEND_STYLE_BROWSER;
const draft = '保留这份草稿';
const attachment = '/fixture/附件.txt';

test('the Composer model picker uses compact production layout and applies explicit selections', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER to run the offline renderer', timeout: 60_000,
}, async t => {
  const bundle = await build({
    write: false, outdir: 'output', bundle: true, jsx: 'automatic', target: 'chrome138', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl' },
    entryPoints: { renderer: 'src/pi/renderer/main.tsx', fixture: 'test/fixtures/model-picker-renderer.tsx' },
  });
  const css = bundle.outputFiles.find(file => file.path.endsWith('/renderer.css'))!.text;
  const js = bundle.outputFiles.find(file => file.path.endsWith('/fixture.js'))!.text;
  const browser = await chromium.launch({ executablePath, headless: true,
    args: ['--disable-background-networking', '--disable-sync', '--disable-component-update',
      '--host-resolver-rules=MAP * ~NOTFOUND'] });
  t.after(() => browser.close());

  async function open(options: PickerFixtureOptions = {}) {
    const page = await browser.newPage({ offline: true, serviceWorkers: 'block', colorScheme: 'light',
      viewport: { width: 920, height: 700 }, reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.setDefaultTimeout(3000);
    page.on('pageerror', error => errors.push(error.message));
    // A routed secure origin provides crypto.randomUUID and local storage without network access.
    await page.route('**/*', route => {
      if (route.request().url() === 'https://fixture.invalid/' && route.request().isNavigationRequest()) {
        return route.fulfill({ contentType: 'text/html; charset=utf-8',
          body: '<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>' });
      }
      errors.push(route.request().url());
      return route.abort();
    });
    await page.goto('https://fixture.invalid/');
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: js });
    const draw = (data: PickerFixtureOptions) => page.evaluate(data => Reflect.get(window, 'pickerFixture').draw(data), data);
    await draw(options);
    const trigger = page.locator('button.pi-model-button');
    const panel = page.getByRole('dialog', { name: '会话模型选项' });
    const search = panel.getByRole('combobox', { name: '搜索模型或供应商' });
    const list = panel.getByRole('listbox', { name: '可选模型' });
    const option = (id: string) => list.getByRole('option').and(list.locator(`[data-profile-id="${id}"]`));
    const calls = (): Promise<PickerFixtureCall[]> => page.evaluate(() => Reflect.get(window, 'pickerFixture').calls);
    async function showList() {
      await trigger.click();
      await panel.locator('.pi-choose-profile').click();
      await search.waitFor();
      assert(await search.evaluate(el => el === document.activeElement));
    }
    async function assertSwitched(model: string) {
      await panel.waitFor({ state: 'hidden' });
      assert.match(await trigger.getAttribute('aria-label') ?? '', new RegExp(model));
      assert(await trigger.evaluate(el => el === document.activeElement));
      assert.equal(await page.getByRole('textbox', { name: '输入消息' }).inputValue(), draft);
    }
    async function assertNoConfirmations() {
      assert.equal(await page.locator('dialog[open]').count(), 0);
      assert.deepEqual(await page.evaluate(() => Reflect.get(window, 'pickerFixture').confirmations), []);
    }
    async function close() {
      assert.deepEqual(errors, []);
      await page.close();
    }
    return { page, trigger, panel, search, list, option, showList, assertSwitched, assertNoConfirmations, calls, draw, close };
  }

  await t.test('quick menu and searchable list fit above the trigger at wide and narrow widths', async sub => {
    const ui = await open({ otherProfiles: 20 });
    sub.after(ui.close);
    const { page, trigger, panel, search, list, option } = ui;
    const app = page.locator('.pi-app[data-workspace-mode="work"]');
    await app.evaluate(el => {
      const rail = document.createElement('aside');
      rail.className = 'pi-sidebar';
      el.prepend(rail);
    });
    async function bounds(locator: Locator) {
      const box = await locator.boundingBox();
      assert.ok(box);
      return box;
    }
    async function assertAnchored() {
      const view = page.viewportSize()!;
      const menu = await bounds(panel), button = await bounds(trigger);
      assert(menu.x >= 0 && menu.y >= 0 && menu.x + menu.width <= view.width, JSON.stringify(menu));
      assert(Math.abs(button.y - (menu.y + menu.height) - 6) < 2, JSON.stringify({ menu, button }));
      const right = Math.max(menu.width + 10, Math.min(view.width - 10, button.x + button.width));
      assert(Math.abs(menu.x + menu.width - right) < 2, JSON.stringify({ menu, button }));
      return menu;
    }
    const ringButton = page.locator('button.cu-ring');
    const sendButton = page.getByRole('button', { name: '发送', exact: true });
    const wideRing = await bounds(ringButton), wideSend = await bounds(sendButton);
    for (const { width, height, sidebar, colorScheme } of [
      { width: 920, height: 700, sidebar: false, colorScheme: 'light' },
      { width: 720, height: 560, sidebar: true, colorScheme: 'light' },
      { width: 360, height: 480, sidebar: false, colorScheme: 'dark' },
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme });
      await app.evaluate((el, sidebar) => el.classList.toggle('pi-sidebar-hidden', !sidebar), sidebar);
      if (sidebar) {
        const toolbar = await bounds(page.locator('.pi-composer-bar.pi-input-tools'));
        assert(Math.abs(toolbar.width - 405) < 12, `expected the narrow Work toolbar, measured ${toolbar.width}px`);
        const effort = trigger.locator('.pi-current-effort');
        const dimensions = await effort.evaluate(el => ({
          text: (el as HTMLElement).innerText, display: getComputedStyle(el).display,
          visibility: getComputedStyle(el).visibility,
          clientWidth: el.clientWidth, scrollWidth: el.scrollWidth,
        }));
        assert(dimensions.display !== 'none' && dimensions.visibility === 'visible'
          && dimensions.clientWidth > 0 && dimensions.scrollWidth <= dimensions.clientWidth, JSON.stringify(dimensions));
        assert.equal(dimensions.text, 'max');
        const modelBox = await bounds(trigger), effortBox = await bounds(effort);
        const ring = await bounds(ringButton), send = await bounds(sendButton);
        assert(modelBox.x <= effortBox.x && effortBox.x + effortBox.width <= modelBox.x + modelBox.width);
        assert(Math.abs(ring.width - wideRing.width) < 1 && Math.abs(send.width - wideSend.width) < 1);
        assert(toolbar.x <= ring.x && ring.x + ring.width <= modelBox.x
          && modelBox.x + modelBox.width <= send.x && send.x + send.width <= toolbar.x + toolbar.width,
        JSON.stringify({ toolbar, ring, modelBox, send }));
      }
      await trigger.click();
      const choice = panel.locator('.pi-choose-profile');
      const slider = panel.getByRole('slider', { name: '推理等级' });
      const advisor = panel.locator('.pi-advisor-entry');
      await slider.waitFor();
      const quick = await assertAnchored();
      assert(quick.width <= 250 && quick.height <= 200, JSON.stringify(quick));
      assert.match(await panel.innerText(), /^Max[\s\S]*Fixture-Primary/);
      assert.equal(await slider.getAttribute('aria-valuetext'), 'Max');
      assert.deepEqual(JSON.parse(await slider.getAttribute('data-levels') ?? ''), ['low', 'medium', 'high', 'max']);
      assert((await bounds(choice)).y < (await bounds(slider)).y && (await bounds(slider)).y < (await bounds(advisor)).y);
      assert.equal(await panel.locator('.pmp-ticks i').count(), 4);
      const track = await bounds(panel.locator('.pmp-track'));
      const fill = await bounds(panel.locator('.pmp-fill'));
      assert(track.width > 100 && Math.abs(track.width - fill.width) < 1);
      assert.equal(await panel.getByRole('group', { name: '主模型档位' }).count(), 0);
      assert.doesNotMatch(await panel.innerText(), /更换模型|思考强度|连接供应商|上下文空间|模型设置|4\s*\/\s*4/);

      await choice.click();
      await search.waitFor();
      const full = await assertAnchored();
      assert(full.width > quick.width && full.width <= 340, JSON.stringify(full));
      assert.equal(await search.getAttribute('placeholder'), '搜索');
      assert.equal(await search.evaluate(el => getComputedStyle(el).outlineStyle), 'none');
      assert.equal(await panel.getByRole('button').count(), 0);
      assert.equal(await option('primary').getAttribute('aria-selected'), 'true');
      assert.equal(await list.getByRole('option', { selected: true }).count(), 1);
      assert.equal(await list.getByRole('option').count(), 25);
      assert.deepEqual(await list.getByRole('group').evaluateAll(groups => groups.map(group => group.getAttribute('aria-label'))),
        ['服务甲', '服务乙']);
      assert(await list.evaluate(el => el.scrollHeight > el.clientHeight && getComputedStyle(el).overflowY === 'auto'));
      assert.equal(await option('other').locator('svg').count(), 0);
      assert.equal(await option('primary').locator('svg').count(), 1);
      await search.fill('服务乙 Fixture-Other');
      assert.equal(await list.getByRole('option').count(), 1);
      assert.equal(await search.getAttribute('aria-activedescendant'), await option('other').getAttribute('id'));
      await search.fill('此模型不存在');
      await panel.getByRole('status').waitFor();
      assert.equal(await panel.getByRole('status').innerText(), '没有匹配的模型');
      assert.equal(await list.getByRole('option').count(), 0);
      await page.mouse.click(1, 1);
      await panel.waitFor({ state: 'hidden' });
    }
    assert.deepEqual(await ui.calls(), []);
  });

  await t.test('short model names leave enough room to display their full service names', async sub => {
    const ui = await open({ shortModelNames: true });
    sub.after(ui.close);
    await ui.page.evaluate(async () => { await document.fonts.ready; });
    const clipped: { surface: string; text?: string; clientWidth: number; scrollWidth: number }[] = [];
    for (const [id, model, service] of [['primary', 'iris-main', '鸢尾服务'], ['other', 'violet-plus', '紫罗兰服务']]) {
      async function check(surface: string, row: Locator) {
        for (const [selector, text] of [['.pmp-name > :first-child', model], ['.pmp-service', '· ' + service]]) {
          const actual = await row.locator(selector).evaluate(el => ({
            text: el.textContent?.trim(), clientWidth: el.clientWidth, scrollWidth: el.scrollWidth,
          }));
          assert.equal(actual.text, text);
          assert(actual.clientWidth > 0, `${surface}: ${text} has no visible width`);
          if (actual.scrollWidth > actual.clientWidth) clipped.push({ surface, ...actual });
        }
      }
      await ui.draw({ profileId: id });
      await check('composer trigger', ui.trigger);
      await ui.trigger.click();
      const choice = ui.panel.locator('.pi-choose-profile');
      await check('quick menu row', choice);
      await choice.click();
      await check('model list row', ui.option(id));
      await ui.page.mouse.click(1, 1);
      await ui.panel.waitFor({ state: 'hidden' });
    }
    assert.deepEqual(clipped, [], 'each displayed name must fit its available text width');
  });

  await t.test('direct list distinguishes unnamed services sharing a model ID without exposing endpoint secrets', async sub => {
    const ui = await open({ personal: true, permission: 'chat', duplicateModels: true, noReasoning: true });
    sub.after(ui.close);
    await ui.trigger.click();
    await ui.search.waitFor();
    assert.equal(await ui.panel.getByRole('slider').count(), 0);
    await ui.search.fill('shared-model');
    assert.equal(await ui.list.getByRole('option').count(), 2);
    for (const id of ['a', 'b']) {
      const name = new RegExp(`shared-model\\s*·\\s*${id}\\.invalid`);
      const option = ui.option(id);
      assert.equal(await option.and(ui.list.getByRole('option', { name })).count(), 1);
      assert.match(await option.innerText(), name);
      assert.match(await option.innerText(), /仅本轮授权 · 对话与引用$/);
    }
    assert.doesNotMatch(await ui.panel.evaluate(el => el.innerHTML),
      /private-models|fixture-user|fixture-password|fixture-token|access_token/);
    await ui.search.fill('b.invalid shared-model');
    assert.equal(await ui.list.getByRole('option').count(), 1);
    assert.equal(await ui.option('b').count(), 1);
    assert.deepEqual(await ui.calls(), []);
  });

  await t.test('Work switches within and across services on click and Enter with history and an attachment', async sub => {
    const ui = await open({ attachments: [attachment] });
    sub.after(ui.close);
    await ui.page.getByText('附件.txt', { exact: true }).waitFor();
    await ui.showList();
    await ui.option('other').click();
    await ui.assertSwitched('Fixture-Other-Service');
    await ui.showList();
    await ui.search.fill('Fixture-Same-Service');
    assert.equal(await ui.search.getAttribute('aria-activedescendant'), await ui.option('same').getAttribute('id'));
    await ui.search.press('Enter');
    await ui.assertSwitched('Fixture-Same-Service');
    await ui.showList();
    await ui.option('primary').click();
    await ui.assertSwitched('Fixture-Primary');
    await ui.showList();
    assert.equal(await ui.search.getAttribute('aria-activedescendant'), await ui.option('primary').getAttribute('id'));
    await ui.search.press('ArrowDown');
    assert.equal(await ui.search.getAttribute('aria-activedescendant'), await ui.option('same').getAttribute('id'));
    await ui.search.press('Enter');
    await ui.assertSwitched('Fixture-Same-Service');
    assert.deepEqual(await ui.calls(), ['other', 'same', 'primary', 'same'].map(profileId => (
      { type: 'update', id: 'work', patch: { profileId } }
    )));
    await ui.page.getByText('附件.txt', { exact: true }).waitFor();
    await ui.assertNoConfirmations();
  });

  await t.test('Personal preserves the existing grant and can explicitly choose a one-turn scope', async sub => {
    const ui = await open({ personal: true, permission: 'chat', attachments: [attachment] });
    sub.after(ui.close);
    await ui.showList();
    assert.doesNotMatch(await ui.option('other').innerText(), /仅本轮授权/);
    await ui.option('other').click();
    await ui.assertSwitched('Fixture-Other-Service');
    assert.deepEqual(await ui.calls(), [{ type: 'update', id: 'personal', patch: { profileId: 'other' } }]);

    await ui.draw({ profileId: 'primary', permission: 'apps' });
    await ui.showList();
    await ui.search.fill('Fixture-Other-Service');
    const other = ui.option('other');
    assert.match(await other.innerText(), /仅本轮授权.*对话与引用及附件/s);
    assert.doesNotMatch(await other.innerText(), /\/fixture\//);
    assert.equal((await ui.calls()).length, 1);
    await ui.search.press('Enter');
    await ui.assertSwitched('Fixture-Other-Service');
    const calls = await ui.calls() as Extract<Action, { type: 'update' }>[];
    assert.equal(calls.length, 2);
    const requestId = calls[1].chatOnce?.requestId;
    assert.match(requestId ?? '', /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i);
    assert.deepEqual(calls[1], { type: 'update', id: 'personal', patch: { profileId: 'other' },
      chatOnce: { identity: 'destination-other', revision: 42, attachments: [attachment], requestId } });
    await ui.showList();
    assert.match(await ui.option('other').innerText(), /仅本轮授权/);
    await ui.assertNoConfirmations();
  });

  await t.test('unready Personal permissions, locked/recovering models, busy sessions and failed saves block unsafe dispatch', async sub => {
    const ui = await open({ personal: true, permission: 'pending' });
    sub.after(ui.close);
    await ui.showList();
    for (const [id, label] of [['other', /权限状态尚未就绪/], ['locked', /连接不可用/], ['recovering', /恢复中/]] as const) {
      assert(await ui.option(id).isDisabled(), id);
      assert.match(await ui.option(id).innerText(), label);
    }
    await ui.search.fill('Fixture-Other-Service');
    await ui.search.press('Enter');
    assert.deepEqual(await ui.calls(), []);
    await ui.draw({ permission: 'wrong-owner' });
    assert(await ui.option('other').isDisabled());
    await ui.page.mouse.click(1, 1);

    await ui.draw({ personal: false, running: true });
    await ui.showList();
    assert(await ui.option('other').isDisabled());
    await ui.search.fill('Fixture-Other-Service');
    await ui.search.press('Enter');
    assert.deepEqual(await ui.calls(), []);
    await ui.page.mouse.click(1, 1);
    await ui.draw({ running: false, rejectNextSwitch: true });
    await ui.showList();
    await ui.option('other').click();
    const error = ui.panel.getByRole('alert');
    await error.waitFor();
    assert.equal(await error.innerText(), '测试连接已失效');
    assert.equal(await ui.option('primary').getAttribute('aria-selected'), 'true');
    assert.match(await ui.trigger.getAttribute('aria-label') ?? '', /Fixture-Primary/);
    await ui.option('other').click();
    await ui.assertSwitched('Fixture-Other-Service');
    assert.deepEqual(await ui.calls(), Array.from({ length: 2 }, () => (
      { type: 'update', id: 'work', patch: { profileId: 'other' } }
    )));
    await ui.assertNoConfirmations();
  });

  await t.test('locked current model keeps a keyboard path to settings', async sub => {
    const ui = await open({ locked: true });
    sub.after(ui.close);
    await ui.trigger.click();
    assert(await ui.panel.getByRole('slider', { name: '推理等级' }).isDisabled());
    await ui.panel.getByText(/连接不可用/).waitFor();
    await ui.panel.locator('.pi-choose-profile').press('Shift+F10');
    const manage = ui.panel.getByRole('button', { name: '模型设置' });
    await manage.waitFor();
    assert(await manage.evaluate(el => el === document.activeElement));
    await manage.press('Enter');
    await ui.panel.waitFor({ state: 'hidden' });
    assert.deepEqual(await ui.calls(), [{ type: 'settings' }]);
  });

  await t.test('the rejected Personal send keeps its draft and requires an explicit retry', async sub => {
    const ui = await open({ personal: true, permission: 'apps', attachments: [attachment], rejectSend: true });
    sub.after(ui.close);
    const { page } = ui;
    await page.getByRole('textbox', { name: '输入消息' }).press('Enter');
    const retry = page.getByRole('dialog', { name: /处理下一轮/ });
    await retry.getByText(/草稿已保留/).waitFor();
    assert.deepEqual(await ui.calls(), [{ type: 'sendFixture', text: draft, attachments: [attachment] }]);
    await retry.getByRole('button', { name: '仅本次允许' }).click();
    await retry.waitFor({ state: 'hidden' });
    await ui.panel.waitFor({ state: 'hidden' });
    assert.equal(await page.getByRole('textbox', { name: '输入消息' }).inputValue(), draft);
    const [first, second, ...later] = await ui.calls();
    assert.equal(first.type, 'sendFixture');
    assert(second.type === 'update');
    assert.equal(second.patch.profileId, 'primary');
    assert.equal(second.chatOnce?.identity, 'destination-primary');
    assert.deepEqual(second.chatOnce?.attachments, [attachment]);
    assert.deepEqual(later, []);
  });

  await t.test('cross-service Work advisor keeps a separate read-only confirmation', async sub => {
    const ui = await open({ attachments: [attachment] });
    sub.after(ui.close);
    await ui.trigger.click();
    await ui.panel.locator('.pi-advisor-entry').click();
    const advisor = ui.page.getByRole('dialog', { name: '顾问选项' });
    const other = advisor.getByRole('listbox', { name: '可选顾问' }).getByRole('option', { name: /Fixture-Other-Service/ });
    const confirm = ui.page.getByRole('dialog', { name: /只读审阅当前会话/ });
    async function enable() {
      await other.click();
      const strength = advisor.getByRole('slider', { name: '顾问思考强度' });
      await strength.press('Home');
      assert.equal(await strength.getAttribute('aria-valuetext'), 'Low');
      await advisor.getByRole('button', { name: '启用顾问' }).click();
      await confirm.getByText('工具结果与支持的附件').waitFor();
      assert.match(await confirm.innerText(), /当前对话与引用[\s\S]*附件.txt/);
    }
    await enable();
    assert.deepEqual(await ui.calls(), []);
    await confirm.getByRole('button', { name: '保留原模型' }).click();
    await confirm.waitFor({ state: 'hidden' });
    assert.deepEqual(await ui.calls(), []);
    await advisor.getByRole('button', { name: '返回' }).click();
    await enable();
    await confirm.getByRole('button', { name: '确认切换' }).click();
    await confirm.waitFor({ state: 'hidden' });
    assert.deepEqual(await ui.calls(), [{ type: 'advisor', id: 'work', profileId: 'other', choice: 'low' }]);
    assert.match(await ui.trigger.getAttribute('aria-label') ?? '', /Fixture-Primary/);
  });
});
