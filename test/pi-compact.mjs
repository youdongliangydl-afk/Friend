import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fixture, isolatedApp, eventually } from './pi-desktop-fixture.mjs';
const end = await fixture(() => {
  throw Error('unexpected model request');
});
const h = await isolatedApp(end, process.argv[2]);
const dir = join(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'compact');
mkdirSync(dir, { recursive: true });
const result = { views: [], passed: false, errors: [] };
let p;
try {
  const { app, page } = await h.launch();
  p = page;
  p.on('pageerror', (e) => result.errors.push(e.message));
  const b = (name, root = p) => root.getByRole('button', { name, exact: true });
  const name = '周会资料与后续核对';
  const capture = async (label, loc) => {
    await p.mouse.move(7, 7);
    const sizes = await loc.evaluate((e) => ({
      width: innerWidth,
      height: innerHeight,
      left: e.getBoundingClientRect().left,
      right: e.getBoundingClientRect().right,
      scroll: e.scrollWidth - e.clientWidth,
      page: document.documentElement.scrollWidth - innerWidth,
    }));
    result.views.push({ label, ...sizes });
    assert.ok(
      sizes.page <= 1 && sizes.scroll <= 1 && sizes.left >= -1 && sizes.right <= sizes.width + 1,
      JSON.stringify(sizes),
    );
    await p.screenshot({ path: join(dir, label + '.png'), scale: 'css', animations: 'disabled' });
  };
  await b('Doro助理').click();
  await b('新建事项').waitFor();
  for (const [width, height, mode] of [
    [640, 520, 'light'],
    [850, 670, 'dark'],
    [1280, 800, 'dark'],
  ]) {
    await app.evaluate(
      ({ BrowserWindow }, s) => BrowserWindow.getAllWindows()[0].setContentSize(...s),
      [width, height],
    );
    await p.waitForFunction((w) => innerWidth === w, width);
    await p.emulateMedia({ colorScheme: mode });
    if (!(await b('新建事项').isVisible())) await p.locator('.pi-titlebar [aria-label="我的事项"]').click();
    await b('新建事项').click();
    const m = p.getByRole('dialog', { name: '新建事项' });
    await m.getByLabel('事项名称').fill(name);
    await m.getByLabel('事项目标').fill('核实项目进度，生成一份简报。');
    await b('新建事项', m).scrollIntoViewIfNeeded();
    await capture('modal-' + width, m);
    if (width === 640) await b('新建事项', m).click();
    else await b('取消', m).click();
    await m.waitFor({ state: 'hidden' });
    await b('事项操作：' + name).click();
    await p.getByRole('menuitem', { name: '详情', exact: true }).click();
    await b('编辑事项').waitFor();
    await capture('detail-' + width, p.locator('.pia-matter-detail'));
    await b('返回我的事项').click();
  }
  assert.equal(end.requests.length, 0);
  assert.deepEqual(result.errors, []);
  result.passed = true;
  console.log('PASS 640, 850 and 1280 px matter modal and detail, light and dark, no model request');
} catch (e) {
  await p?.screenshot({ path: join(dir, 'failure.png'), scale: 'css' }).catch(() => {});
  throw e;
} finally {
  writeFileSync(join(dir, 'result.json'), JSON.stringify(result, null, 2));
  await h.close();
  await end.close();
}
