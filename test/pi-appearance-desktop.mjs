import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fixture, isolatedApp, eventually } from './pi-desktop-fixture.mjs';

const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'appearance');
mkdirSync(output, { recursive: true });
const server = await fixture(() => '已连接');
const app = await isolatedApp(server, process.argv[2]);
let page;
const state = () => page.evaluate(() => window.friendPi.snapshot());
const button = (name) => page.getByRole('button', { name, exact: true });
const input = (name) => page.getByLabel(name, { exact: true });
const saved = (key, value) =>
  eventually(async () => (await state()).settings.desktop?.[key] === value, '设置未保存 ' + key);
const open = async () => {
  const launched = await app.launch();
  page = launched.page;
  // Keep this desktop test independent of the user's system clipboard.
  await page.evaluate(() => {
    let value = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text) => {
          value = text;
        },
        readText: async () => value,
      },
    });
  });
  await page.getByRole('textbox', { name: '输入消息', exact: true }).first().waitFor();
  await button('设置').waitFor();
  await button('设置').click();
  await page
    .getByRole('navigation', { name: '设置导航' })
    .getByRole('button', { name: '外观', exact: true })
    .click();
  await page.getByText('更多配色与字体', {exact:true}).click();
};
const hex = async (name, key, value) => {
  await input(name).fill(value);
  await input(name).press('Enter');
  await saved(key, value);
};
const shot = (name) => page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });
const variable = (name) =>
  page.evaluate(
    (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim().toLowerCase(),
    name,
  );

// A saved IPC snapshot precedes React's layout effect. Check the actual rendered
// value within two seconds and require it to remain exact on the next frame.
async function rendered(name, expected) {
  const start = performance.now();
  const first = await variable(name);
  await eventually(async () => (await variable(name)) === expected, name + ' 外观未应用', 2000);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
  const actual = await variable(name);
  assert.equal(actual, expected);
  console.log('CSS', name, first, actual, Math.round(performance.now() - start), 'ms');
}

const rootData = (key) => page.locator('html').evaluate((element, key) => element.dataset[key] ?? null, key);
const sampleStyle = (selector, prop) =>
  page
    .locator(selector)
    .first()
    .evaluate((element, prop) => getComputedStyle(element)[prop], prop);
async function sampleEqual(selector, prop, expected, message) {
  await eventually(async () => (await sampleStyle(selector, prop)) === expected, message, 2000);
  assert.equal(await sampleStyle(selector, prop), expected);
}
async function sampleMatch(selector, prop, pattern, message) {
  await eventually(async () => pattern.test(await sampleStyle(selector, prop)), message, 2000);
  assert.match(await sampleStyle(selector, prop), pattern);
}
const selectOptions = (name) =>
  input(name)
    .locator('option')
    .evaluateAll((options) =>
      options.map((option) => ({ value: option.value, label: option.textContent?.trim() ?? '' })),
    );
async function expectRoot(key, value, message) {
  await eventually(async () => (await rootData(key)) === value, message, 2000);
  assert.equal(await rootData(key), value);
}
const choose = async (name, value, key) => {
  await input(name).selectOption(value);
  await saved(key, value);
};

try {
  await open();
  await button('浅色模式').click();
  await saved('theme', 'light');
  await shot('01-light');
  await button('深色模式').click();
  await saved('theme', 'dark');
  await shot('02-dark');
  await input('UI 字体').selectOption('serif');
  await saved('bodyFont', 'serif');
  await input('UI 字号').selectOption('16');
  await saved('fontSize', 16);
  await input('代码字体').selectOption('menlo');
  await saved('codeFont', 'menlo');
  await input('代码字号').selectOption('15');
  await saved('codeSize', 15);
  await input('对话宽度').press('End');
  await saved('widthPosition', 100);
  await saved('chatWidth', 'full');
  await hex('强调色', 'accentColor', '#8ACBA9');
  await hex('背景色', 'backgroundColor', '#172129');
  await hex('前景色', 'foregroundColor', '#EDF4FA');
  await rendered('--pi-paper', '#172129');
  await rendered('--pi-brand', '#8acba9');
  await rendered('--pi-ink', '#edf4fa');
  await input('页面对比度').press('End');
  await saved('contrast', 100);
  await button('复制主题').click();
  await page.getByRole('status').filter({ hasText: '已复制主题' }).waitFor();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  const copiedSettings = JSON.parse(copied);
  assert.equal(copiedSettings.appearance.backgroundColor, '#172129');
  await button('重置背景色').click();
  await saved('backgroundColor', '');
  await rendered('--pi-paper', '#202020');
  const chooser = page.waitForEvent('filechooser');
  await button('导入主题').click();
  await (
    await chooser
  ).setFiles({ name: 'theme.json', mimeType: 'application/json', buffer: Buffer.from(copied) });
  await saved('backgroundColor', '#172129');
  await shot('03-custom');
  await app.closeWindow();
  await open();
  assert.equal(await input('UI 字体').inputValue(), 'serif');
  assert.equal(await input('代码字体').inputValue(), 'menlo');
  assert.equal(await input('对话宽度').inputValue(), '100');
  assert.equal(await input('页面对比度').inputValue(), '100');
  await rendered('--pi-paper', '#172129');
  await rendered('--pi-ink', '#edf4fa');
  await button('重置背景色').click();
  await saved('backgroundColor', '');
  await button('重置前景色').click();
  await saved('foregroundColor', '');
  await button('重置强调色').click();
  await saved('accentColor', '');
  await button('跟随系统').click();
  await saved('theme', 'system');
  await eventually(
    async () => (await page.locator('html').getAttribute('data-theme')) === null,
    '系统外观没有更新到窗口',
    2000,
  );
  assert.equal(await page.locator('html').getAttribute('data-theme'), null);
  await hex('背景色', 'backgroundColor', '#FAFAFA');
  await hex('前景色', 'foregroundColor', '#FAFAFA');
  await page.getByText(/已临时调整文字颜色/).waitFor();
  await rendered('--pi-ink', '#111111');
  await button('恢复默认外观').click();
  await saved('backgroundColor', '');
  await saved('foregroundColor', '');
  await saved('widthPosition', 0);
  await saved('contrast', 50);
  await saved('codeFont', 'system');
  await page.getByText(/已临时调整文字颜色/).waitFor({ state: 'hidden' });
  console.log('PASS appearance theme / fonts / width / color / contrast / import / copy / restart');

  // New font and size choices extend the old appearance page without changing its defaults,
  // aria labels or data-appearance-* hooks. Keep the original acceptance flow above intact.
  await page.locator('.appearance-type-preview').waitFor();
  await page.locator('.appearance-ui-sample').waitFor();
  await page.locator('.appearance-code-sample').waitFor();
  assert.equal(await page.locator('.appearance-type-preview .appearance-ui-sample').count(), 1);
  assert.equal(await page.locator('.appearance-type-preview .appearance-code-sample').count(), 1);
  await saved('bodyFont', 'system');
  await saved('fontSize', 14);
  await saved('codeSize', 13);
  await eventually(
    async () =>
      (await rootData('appearanceFont')) === 'system' &&
      (await rootData('appearanceCodeFont')) === 'system' &&
      (await rootData('appearanceSize')) === '14' &&
      (await rootData('appearanceCode')) === '13',
    '默认外观未完全应用',
    2000,
  );
  assert.equal(await input('UI 字体').getAttribute('aria-label'), 'UI 字体');
  assert.equal(await input('UI 字号').getAttribute('aria-label'), 'UI 字号');
  assert.equal(await input('代码字体').getAttribute('aria-label'), '代码字体');
  assert.equal(await input('代码字号').getAttribute('aria-label'), '代码字号');
  assert.equal(await input('UI 字体').inputValue(), 'system');
  assert.equal(await input('代码字体').inputValue(), 'system');
  assert.equal(await input('UI 字号').inputValue(), '14');
  assert.equal(await input('代码字号').inputValue(), '13');
  const defaultUiFamily = await sampleStyle('.appearance-ui-sample', 'fontFamily');
  const defaultCodeFamily = await sampleStyle('.appearance-code-sample', 'fontFamily');
  await sampleEqual('.appearance-ui-sample', 'fontSize', '14px', 'UI 样例字号未跟随默认值');
  await sampleEqual('.appearance-code-sample', 'fontSize', '13px', '代码样例字号未跟随默认值');

  const uiFonts = await selectOptions('UI 字体');
  assert.deepEqual(uiFonts.map(({ value }) => value).sort(), [
    'avenir',
    'charter',
    'native',
    'sans',
    'serif',
    'system',
  ]);
  const uiFontLabel = (value) => uiFonts.find((option) => option.value === value)?.label ?? '';
  assert.equal(uiFontLabel('system'), '跟随主题');
  assert.equal(uiFontLabel('native'), '系统默认');
  assert.match(uiFontLabel('avenir'), /Avenir/i);
  assert.match(uiFontLabel('charter'), /Charter/i);
  assert.equal(uiFontLabel('serif'), '衬线字体');
  assert.equal(uiFontLabel('sans'), '无衬线字体');

  const codeFonts = await selectOptions('代码字体');
  assert.deepEqual(codeFonts.map(({ value }) => value).sort(), [
    'courier',
    'jetbrains',
    'menlo',
    'mono',
    'native',
    'system',
  ]);
  const codeFontLabel = (value) => codeFonts.find((option) => option.value === value)?.label ?? '';
  assert.equal(codeFontLabel('system'), '跟随主题');
  assert.equal(codeFontLabel('native'), '系统等宽');
  assert.match(codeFontLabel('jetbrains'), /JetBrains Mono/i);
  assert.equal(codeFontLabel('menlo'), 'Menlo');
  assert.equal(codeFontLabel('mono'), 'Monaco');
  assert.equal(codeFontLabel('courier'), 'Courier New');

  const uiSizes = await selectOptions('UI 字号');
  assert.deepEqual(uiSizes.map(({ value }) => value).sort(), ['13', '14', '15', '16']);
  const uiSizeNames = { 13: '小号', 14: '标准', 15: '大号', 16: '超大号' };
  for (const option of uiSizes) {
    assert.match(option.value, /^\d+$/);
    assert.ok(
      option.label.includes(uiSizeNames[option.value]),
      `UI 字号 ${option.value} 标签缺少 ${uiSizeNames[option.value]}：${option.label}`,
    );
  }
  const codeSizes = await selectOptions('代码字号');
  assert.deepEqual(codeSizes.map(({ value }) => value).sort(), ['12', '13', '14', '15', '16']);
  const codeSizeNames = { 12: '小号', 13: '标准', 14: '大号', 16: '超大号' };
  for (const option of codeSizes) {
    assert.match(option.value, /^\d+$/);
    if (option.value === '15') {
      assert.match(option.label, /15\s*px/i, `代码字号兼容项应显示 15 px：${option.label}`);
    } else {
      assert.ok(
        option.label.includes(codeSizeNames[option.value]),
        `代码字号 ${option.value} 标签缺少 ${codeSizeNames[option.value]}：${option.label}`,
      );
    }
  }

  for (const [value, pattern, message] of [
    [
      'native',
      /system-ui|-apple-system|BlinkMacSystemFont|Segoe UI|Roboto|PingFang|Noto Sans|Arial|sans-serif/i,
      'UI 字体 native 未应用系统默认字体',
    ],
    ['avenir', /Avenir/i, 'UI 字体 avenir 未应用 Avenir'],
    ['charter', /Charter/i, 'UI 字体 charter 未应用 Charter'],
    ['serif', /Songti|Noto Serif|Georgia/i, 'UI 字体 serif 未应用衬线字体'],
    ['sans', /PingFang|Noto Sans|Arial/i, 'UI 字体 sans 未应用无衬线字体'],
  ]) {
    await choose('UI 字体', value, 'bodyFont');
    await expectRoot('appearanceFont', value, 'data-appearance-font 未更新为 ' + value);
    await sampleMatch('.appearance-ui-sample', 'fontFamily', pattern, message);
  }
  await choose('UI 字体', 'system', 'bodyFont');
  await expectRoot('appearanceFont', 'system', 'data-appearance-font 未恢复为 system');
  await sampleEqual('.appearance-ui-sample', 'fontFamily', defaultUiFamily, 'UI 字体 system 未恢复默认视觉');

  for (const [value, pattern, message] of [
    [
      'native',
      /ui-monospace|SFMono-Regular|SFMono|Menlo|Monaco|Consolas|monospace/i,
      '代码字体 native 未应用系统等宽字体',
    ],
    ['menlo', /Menlo/i, '代码字体 menlo 未应用 Menlo'],
    ['mono', /Monaco/i, '代码字体 mono 未应用 Monaco'],
    ['courier', /Courier New/i, '代码字体 courier 未应用 Courier New'],
  ]) {
    await choose('代码字体', value, 'codeFont');
    await expectRoot('appearanceCodeFont', value, 'data-appearance-code-font 未更新为 ' + value);
    await sampleMatch('.appearance-code-sample', 'fontFamily', pattern, message);
  }
  await choose('代码字体', 'jetbrains', 'codeFont');
  await expectRoot('appearanceCodeFont', 'jetbrains', 'data-appearance-code-font 未更新为 jetbrains');
  await sampleMatch(
    '.appearance-code-sample',
    'fontFamily',
    /JetBrains Mono/i,
    '代码字体 jetbrains 未应用 JetBrains Mono',
  );
  await sampleMatch(
    '.appearance-code-sample',
    'fontFamily',
    /monospace/i,
    'JetBrains Mono 样例缺少等宽回退字体',
  );
  const jetbrainsInstalled = await page.evaluate(async () => {
    if (typeof FontFace !== 'function') return false;
    try {
      await new FontFace('FriendProbe', 'local("JetBrains Mono")').load();
      return true;
    } catch {
      return false;
    }
  });
  if (!jetbrainsInstalled) {
    await eventually(
      async () => {
        const appearanceText = await page.locator('.appearance-settings').innerText();
        return /回退|未安装|未找到|不可用|fallback|替代|改用/i.test(appearanceText);
      },
      '系统缺少 JetBrains Mono 时未清楚说明回退',
      2000,
    );
  }
  console.log('JetBrains Mono installed:', jetbrainsInstalled);
  await choose('代码字体', 'system', 'codeFont');
  await expectRoot('appearanceCodeFont', 'system', 'data-appearance-code-font 未恢复为 system');
  await sampleEqual(
    '.appearance-code-sample',
    'fontFamily',
    defaultCodeFamily,
    '代码字体 system 未恢复默认视觉',
  );

  for (const [value, expected] of [
    ['13', '13px'],
    ['15', '15px'],
    ['16', '16px'],
    ['14', '14px'],
  ]) {
    await input('UI 字号').selectOption(value);
    await saved('fontSize', Number(value));
    await expectRoot('appearanceSize', value, 'data-appearance-size 未更新为 ' + value);
    await sampleEqual('.appearance-ui-sample', 'fontSize', expected, 'UI 样例字号未跟随 ' + value);
    await sampleEqual(
      '.appearance-code-sample',
      'fontSize',
      '13px',
      '修改 UI 字号不应改变代码样例字号 ' + value,
    );
  }
  for (const [value, expected] of [
    ['12', '12px'],
    ['14', '14px'],
    ['15', '15px'],
    ['16', '16px'],
    ['13', '13px'],
  ]) {
    await input('代码字号').selectOption(value);
    await saved('codeSize', Number(value));
    await expectRoot('appearanceCode', value, 'data-appearance-code 未更新为 ' + value);
    await sampleEqual('.appearance-code-sample', 'fontSize', expected, '代码样例字号未跟随 ' + value);
    await sampleEqual(
      '.appearance-ui-sample',
      'fontSize',
      '14px',
      '修改代码字号不应改变 UI 样例字号 ' + value,
    );
  }

  await choose('UI 字体', 'avenir', 'bodyFont');
  await choose('代码字体', 'jetbrains', 'codeFont');
  await input('UI 字号').selectOption('15');
  await saved('fontSize', 15);
  await input('代码字号').selectOption('16');
  await saved('codeSize', 16);
  await expectRoot('appearanceFont', 'avenir', 'data-appearance-font 未更新为 avenir');
  await expectRoot('appearanceCodeFont', 'jetbrains', 'data-appearance-code-font 未更新为 jetbrains');
  await expectRoot('appearanceSize', '15', 'data-appearance-size 未更新为 15');
  await expectRoot('appearanceCode', '16', 'data-appearance-code 未更新为 16');
  await sampleMatch('.appearance-ui-sample', 'fontFamily', /Avenir/i, '重启前 UI 样例未应用 Avenir');
  await sampleEqual('.appearance-ui-sample', 'fontSize', '15px', '重启前 UI 样例字号不是 15px');
  await sampleMatch(
    '.appearance-code-sample',
    'fontFamily',
    /JetBrains Mono/i,
    '重启前代码样例未应用 JetBrains Mono',
  );
  await sampleEqual('.appearance-code-sample', 'fontSize', '16px', '重启前代码样例字号不是 16px');
  await page.locator('.appearance-type-preview').scrollIntoViewIfNeeded();
  await shot('04-fonts');

  await app.closeWindow();
  await open();
  await page.locator('.appearance-type-preview').waitFor();
  assert.equal(await input('UI 字体').inputValue(), 'avenir');
  assert.equal(await input('代码字体').inputValue(), 'jetbrains');
  assert.equal(await input('UI 字号').inputValue(), '15');
  assert.equal(await input('代码字号').inputValue(), '16');
  await expectRoot('appearanceFont', 'avenir', '重启后 data-appearance-font 不是 avenir');
  await expectRoot('appearanceCodeFont', 'jetbrains', '重启后 data-appearance-code-font 不是 jetbrains');
  await expectRoot('appearanceSize', '15', '重启后 data-appearance-size 不是 15');
  await expectRoot('appearanceCode', '16', '重启后 data-appearance-code 不是 16');
  await sampleMatch('.appearance-ui-sample', 'fontFamily', /Avenir/i, '重启后 UI 样例未应用 Avenir');
  await sampleEqual('.appearance-ui-sample', 'fontSize', '15px', '重启后 UI 样例字号不是 15px');
  await sampleMatch(
    '.appearance-code-sample',
    'fontFamily',
    /JetBrains Mono/i,
    '重启后代码样例未应用 JetBrains Mono',
  );
  await sampleEqual('.appearance-code-sample', 'fontSize', '16px', '重启后代码样例字号不是 16px');

  await button('恢复默认外观').click();
  await saved('bodyFont', 'system');
  await saved('codeFont', 'system');
  await saved('fontSize', 14);
  await saved('codeSize', 13);
  await expectRoot('appearanceFont', 'system', '恢复默认后 data-appearance-font 不是 system');
  await expectRoot('appearanceCodeFont', 'system', '恢复默认后 data-appearance-code-font 不是 system');
  await expectRoot('appearanceSize', '14', '恢复默认后 data-appearance-size 不是 14');
  await expectRoot('appearanceCode', '13', '恢复默认后 data-appearance-code 不是 13');
  assert.equal(await input('UI 字体').inputValue(), 'system');
  assert.equal(await input('代码字体').inputValue(), 'system');
  assert.equal(await input('UI 字号').inputValue(), '14');
  assert.equal(await input('代码字号').inputValue(), '13');
  await sampleEqual('.appearance-ui-sample', 'fontSize', '14px', '恢复默认后 UI 样例字号不是 14px');
  await sampleEqual('.appearance-code-sample', 'fontSize', '13px', '恢复默认后代码样例字号不是 13px');
  await sampleEqual(
    '.appearance-ui-sample',
    'fontFamily',
    defaultUiFamily,
    '恢复默认后 UI 样例未恢复默认字体',
  );
  await sampleEqual(
    '.appearance-code-sample',
    'fontFamily',
    defaultCodeFamily,
    '恢复默认后代码样例未恢复默认字体',
  );
  console.log('PASS appearance fonts labels / samples / JetBrains fallback / restart persistence');
} finally {
  await app.close();
  await server.close();
}
