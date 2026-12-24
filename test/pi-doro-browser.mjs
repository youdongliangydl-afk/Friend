import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, repo, tool, toolNames, toolText } from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'doro-browser');
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
mkdirSync(out, { recursive: true });
const proof = {
  sourceSha256: JSON.parse(readFileSync(join(build, 'build-info.json'))).sourceSha256,
  passed: false,
  checks: [],
};
const needle = 'FRIEND_DEMO_DESK_152';
const server = await fixture((body) => {
  const names = toolNames(body);
  if (!names.includes('task_create')) throw Error('Unexpected delegation');
  for (const n of ['browser_open', 'browser_read', 'browser_find', 'browser_click_link'])
    assert.ok(names.includes(n), n);
  const toolResults = toolText(body).map((c) => JSON.parse(c));
  if (toolResults.length === 0)
    return tool('browser_open', { url: 'https://www.iana.org/doro-test' }, 'open');
  const last = toolResults.at(-1);
  switch (toolResults.length) {
    case 1:
      assert.ok(last.text.includes(needle));
      return tool('browser_find', { query: needle }, 'find');
    case 2:
      assert.equal(last.matches, 1);
      return tool('browser_click_link', { index: 0 }, 'follow');
    case 3:
      assert.ok(last.text.includes('DETAIL_523'));
      return tool('browser_read', {}, 'read');
    case 4:
      assert.ok(last.text.includes('DETAIL_523'));
      return '核对完成，详情编号 523。';
    default:
      throw Error('Unexpected browser call');
  }
});
const client = await isolatedApp(server, exe);
let page;
try {
  const start = await client.launch();
  page = start.page;
  await page.getByRole('textbox', { name: '输入消息', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Doro助理', exact: true }).click();
  await page.locator('.doro-welcome').waitFor();
  // Fixture serves just two public-origin pages. Electron still uses the real session and request policy.
  await start.app.evaluate(({ app }, needle) => {
    app.once('session-created', (s) => {
      s.protocol.handle(
        'https',
        (req) =>
          new Response(
            new URL(req.url).pathname === '/doro-test'
              ? '<html><body><p>' +
                needle +
                '</p><a href="https://www.iana.org/doro-detail">Details</a></body></html>'
              : '<html><body>DETAIL_523</body></html>',
            { headers: { 'content-type': 'text/html;charset=UTF-8' } },
          ),
      );
    });
  }, needle);
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  await input.fill('用内置浏览器打开示例网站，定位指定文字，再查看详情中的编号。');
  await input.press('Enter');
  const result = await eventually(
    async () => {
      const x = await page.evaluate(async () => {
        const s = await window.friendPi.snapshot();
        return { view: await window.friendPi.view(s.assistantId), tasks: s.tasks.length };
      });
      assert.equal(x.tasks, 0);
      if (x.view.session.status === 'failed' || x.view.pending?.length || server.errors.length)
        throw Error('Doro 浏览器调用失败');
      return (
        x.view.session.status === 'idle' &&
        x.view.messages.some((m) => m.role === 'assistant' && m.text.includes('523')) &&
        x.view
      );
    },
    '浏览器未完成',
    45000,
  );
  assert.deepEqual(
    result.messages.filter((m) => m.role === 'tool' && !m.error).map((m) => m.tool),
    ['browser_open', 'browser_find', 'browser_click_link', 'browser_read'],
  );
  await page.screenshot({ path: join(out, '01-browser.png'), scale: 'css' });
  proof.checks.push(
    'Doro 在主会话直接打开网页、定位文字、进入链接、读回详情。独立 Electron 浏览器使用可控 HTTPS 测试页，全程未委派。',
  );
  proof.passed = true;
} catch (e) {
  console.error('Browser errors', server.errors.map(String).slice(0, 1));
  throw e;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
