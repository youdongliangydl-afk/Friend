// The desktop fixture owns a temporary profile and the loopback service. Keep both
// development builds and explicitly supplied signed candidates off the desktop.
import assert from 'node:assert/strict';
import { isolatedApp } from './pi-desktop-fixture.mjs';

export async function modelEditorClient(server) {
  const client = await isolatedApp(server, process.argv[2], { hidden: true });
  return {
    ...client,
    async launch() {
      const { app, page } = await client.launch();
      assert.ok(await app.evaluate(({ BrowserWindow }) => {
        const windows = BrowserWindow.getAllWindows();
        return windows.length > 0 && windows.every(w => !w.isVisible() && !w.isFocused());
      }), '模型验收只允许使用隐藏窗口');
      return page;
    },
  };
}

export async function openModelSettings(page) {
  const accounts = await page.evaluate(async () => !!(await window.friendPi.snapshot()).settings.modelAccounts);
  await page.getByRole('navigation', { name: '设置导航' })
    .getByRole('button', { name: accounts ? '模型服务' : '模型设置', exact: true }).click();
  if (accounts) {
    await page.getByRole('region', { name: '模型服务', exact: true })
      .getByRole('button', { name: /^高级设置/ }).click();
  }
  await page.locator('.pi-model-settings').getByRole('heading', { name: '模型服务', exact: true }).waitFor();
}

export async function addModelService(page) {
  await openModelSettings(page);
  await page.getByRole('button', { name: '添加服务', exact: true }).click();
  const form = page.locator('.pi-model-form');
  await form.getByRole('heading', { name: '添加供应商及首个模型' }).waitFor();
  return form;
}

export async function fillConnection(form, { provider, baseUrl, apiKey, model }) {
  assert.equal(new URL(baseUrl).hostname, '127.0.0.1', '只允许使用回环模型');
  if (provider) {
    await form.getByRole('button', { name: '供应商标识', exact: true }).click();
    await form.getByRole('textbox', { name: '供应商标识', exact: true }).fill(provider);
  }
  await form.getByLabel('服务地址', { exact: true }).fill(baseUrl);
  const password = form.getByLabel('API Key', { exact: true });
  assert.equal(await password.getAttribute('type'), 'password');
  await password.fill(apiKey);
  await form.getByLabel('型号 ID', { exact: true }).fill(model);
}

export async function savedModelRow(page, id) {
  const disclosure = page.getByRole('button', { name: '管理模型与代理', exact: true });
  if (await disclosure.getAttribute('aria-expanded') === 'false') await disclosure.click();
  await page.getByRole('heading', { name: '模型供应商', exact: true }).waitFor();
  const row = page.locator(`[data-pref-anchor="model-${id}"]`);
  await row.waitFor();
  return row;
}
