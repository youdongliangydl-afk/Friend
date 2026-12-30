// The trigger opens either the effort sheet or the list directly (no adjustable levels).
import assert from 'node:assert/strict';

export async function openModelList(page, trigger = page.locator('.pi-model-button:visible')) {
  await trigger.click();
  const panel = page.locator('.pmp-panel');
  await panel.waitFor();
  const row = panel.locator('.pi-choose-profile');
  if (await row.isVisible()) await row.click();
  const search = panel.getByRole('combobox', { name: '搜索模型或供应商', exact: true });
  await search.waitFor();
  await panel.getByRole('listbox', { name: '可选模型', exact: true }).waitFor();
  return search;
}

// Only for primary and task model choices. Never dismiss a permission dialog on behalf of the test.
export async function expectDirectSelection(page) {
  const panel = page.locator('.pmp-panel');
  await page.waitForFunction(() =>
    !document.querySelector('.pmp-panel') || !!document.querySelector('.pmp-confirm[open], .pmp-error'));
  assert.equal(await page.locator('.pmp-confirm[open]').count(), 0, '选择主模型不应弹出二次确认');
  assert.equal(await panel.getByRole('alert').count(), 0, '切换模型失败');
  await panel.waitFor({ state: 'hidden' });
}

export async function openAdvisorList(page) {
  await page.locator('.pi-model-button:visible').click();
  await page.locator('.pi-advisor-entry').click();
  const panel = page.getByRole('dialog', { name: '顾问选项', exact: true });
  await panel.getByRole('combobox', { name: '搜索顾问模型', exact: true }).waitFor();
  const list = panel.getByRole('listbox', { name: '可选顾问', exact: true });
  await list.waitFor();
  return list;
}

// On a fresh isolated profile the Work project called 个人助理 is not a mode switch.
export async function enterPersonal(page) {
  await page.getByRole('button', { name: 'Personal Agent', exact: true }).click();
  await page.getByRole('button', { name: '跳过', exact: true }).click();
  await page.locator('.pi-manager-chat .pi-model-button:visible').waitFor();
  return page.getByRole('complementary', { name: '个人助理导航', exact: true });
}
