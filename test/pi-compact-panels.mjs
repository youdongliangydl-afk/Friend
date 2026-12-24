import { strict as assert } from 'node:assert';
import { resolve, dirname, join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fixture, isolatedApp, tool, eventually } from './pi-desktop-fixture.mjs';
const server = await fixture((body) =>
  body.messages.at(-1).role === 'tool'
    ? '已完成一版草稿。'
    : tool('write', { path: '记录.md', content: '# 读书会\n\n核对书目\n' }, 'write'),
);
const exe = process.argv[2],
  dir = join(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'compact-panels');
mkdirSync(dir, { recursive: true });
const profile = await isolatedApp(server, exe);
let page, app;
const proof = {
  sourceSha256: JSON.parse(readFileSync(resolve(dirname(exe), '../Resources/app/dist-pi/build-info.json')))
    .sourceSha256,
  passed: false,
  checks: [],
  errors: [],
};
const b = (name) => page.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
async function check(label, selector, vertical = false) {
  const target = page.locator(selector).first();
  await target.waitFor();
  const v = await target.evaluate((e) => {
    const r = e.getBoundingClientRect();
    return {
      x: r.x,
      y: r.y,
      w: r.width,
      h: r.height,
      right: r.right,
      bottom: r.bottom,
      overflow: e.scrollWidth - e.clientWidth,
      width: innerWidth,
      height: innerHeight,
      pageOverflow: document.documentElement.scrollWidth - innerWidth,
    };
  });
  proof.checks.push({ label, ...v });
  await page.screenshot({ path: join(dir, label + '.png'), animations: 'disabled', scale: 'css' });
  assert.ok(
    v.w > 80 && v.h > 25 && v.pageOverflow <= 1 && v.overflow <= 2 && v.x >= -1 && v.right <= v.width + 1,
    JSON.stringify(v),
  );
  if (vertical) assert.ok(v.y >= 0 && v.bottom <= v.height + 1, JSON.stringify(v));
}
try {
  ({ page, app } = await profile.launch());
  page.on('pageerror', (e) => proof.errors.push(e.message));
  await input().waitFor();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(640, 520));
  await page.emulateMedia({ colorScheme: 'dark' });
  await input().fill('/');
  await check('01-commands', '.pi-slash-menu', true);
  await input().press('Escape');
  await page.keyboard.press('Meta+Comma');
  await b('Agents').click();
  await check('02-agents', '.pref-agents');
  await b('输入与快捷键').click();
  await check('03-input', '[data-pref-anchor="跟进消息行为"]');
  await b('返回会话').click();
  await input().fill('写一份读书会记录');
  await input().press('Enter');
  await b('批准本次').click();
  await page.getByText('已完成一版草稿。', { exact: true }).waitFor();
  // The streaming text can appear before /handoff is enabled by the idle event.
  const source = await page
    .locator('.pi-ordinary-chat[data-visible-session]')
    .first()
    .getAttribute('data-visible-session');
  await eventually(
    async () =>
      page.evaluate(async (id) => (await window.friendPi.view(id)).session.status === 'idle', source),
    '等待会话允许交接',
  );
  await input().fill('/handoff');
  // The main process can return idle before the renderer applies the same snapshot.
  // Keep the keyboard path under test and wait for the visible option to accept Enter.
  const handoff = page.getByRole('option', { name: '转至新会话继续', exact: true });
  await handoff.waitFor();
  await eventually(
    async () => (await handoff.isEnabled()) && (await handoff.getAttribute('aria-selected')) === 'true',
    '等待交接命令处于可执行和选中状态',
  );
  await input().press('Enter');
  await check('04-handoff', '.pi-handoff-dialog', true);
  await b('关闭交接').click();
  await page.locator('.pi-handoff-dialog').waitFor({ state: 'hidden' });
  await input().focus();
  await page.keyboard.press('Meta+KeyP');
  await page.screenshot({ path: join(dir, '04b-opening.png'), scale: 'css' });
  await b('添加标签页').click();
  await page.getByRole('menuitem', { name: '变更', exact: true }).click();
  await b('双栏').click();
  await b('显示文件树').click();
  await check('05-changes', '.pwd-root');
  const raw = page.locator('.pwd-card-body details').last();
  await raw.locator('summary').click();
  await raw.locator('pre').scrollIntoViewIfNeeded();
  assert.ok((await raw.innerText()).includes('核对书目'));
  const box = await raw.locator('pre').boundingBox();
  assert.ok(box && box.y + box.height <= 521 && box.y >= 0);
  proof.bottomReachable = true;
  await page.screenshot({ path: join(dir, '06-bottom.png'), scale: 'css', animations: 'disabled' });
  assert.deepEqual(server.errors, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log(
    'PASS narrow 640x520 controls',
    proof.checks.map((x) => x.label),
  );
} finally {
  writeFileSync(join(dir, 'result.json'), JSON.stringify(proof, null, 2));
  await profile.close();
  await server.close();
}
