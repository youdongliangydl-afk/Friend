// Isolated ordinary-session file-card acceptance; the application is launched only when this test is invoked.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fixture, isolatedApp, repo, tool } from './pi-desktop-fixture.mjs';

const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'file-cards');
mkdirSync(output, { recursive: true });
const executable = process.argv[2];
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json')));
const proof = { passed: false, sourceSha256, screenshots: [], errors: [] };
const server = await fixture((body) =>
  body.messages.at(-1).role === 'tool'
    ? '文件已完成。'
    : tool('write', { path: 'card-test.txt', content: 'file card test' }, 'card_write'),
);
const client = await isolatedApp(server, executable);
let page;
try {
  ({ page } = await client.launch());
  await page.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (value) => {
          window.copiedFilePath = value;
        },
      },
    }),
  );
  page.on('pageerror', (error) => proof.errors.push(error.message));
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  await input.fill('创建文件');
  await input.press('Enter');
  const approval = page.locator('.pi-pending-card').filter({ hasText: 'card-test.txt' });
  await approval.getByRole('button', { name: '批准本次', exact: true }).click();
  const card = page.locator('.pi-file-card').filter({ hasText: 'card-test.txt' }).first();
  await card.waitFor();
  const wrap = card.locator('..');
  await wrap.getByRole('button', { name: '更多文件操作' }).click();
  await page.getByRole('menuitem', { name: '看详情' }).click();
  await page.getByRole('dialog', { name: '文件详情' }).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('dialog', { name: '文件详情' }).count(), 0);
  await wrap.getByRole('button', { name: '更多文件操作' }).click();
  await page.getByRole('menuitem', { name: '复制相对路径' }).click();
  await wrap.getByRole('status').waitFor();
  assert.equal(await page.evaluate(() => window.copiedFilePath), 'card-test.txt');
  await wrap.getByRole('button', { name: '更多文件操作' }).click();
  await page.getByRole('menuitem', { name: '在文件夹中显示' }).waitFor();
  await page.screenshot({ path: join(output, 'file-menu.png'), animations: 'disabled' });
  proof.screenshots.push('file-menu.png');
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('menu').count(), 0);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
} finally {
  writeFileSync(join(output, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
