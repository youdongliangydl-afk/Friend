import { fixture, isolatedApp, eventually } from './pi-desktop-fixture.mjs';
import assert from 'node:assert/strict';

// A hidden macOS window can receive activate or second-instance while a first quit
// is draining the host. A window shown during that interval has no live IPC host.
const server = await fixture(() => 'unused');
const harness = await isolatedApp(server, process.argv[2], { environmentModel: false });
try {
  const { app, page } = await harness.launch();
  await page.getByRole('button', { name: '测试连接并开始', exact: true }).waitFor();
  const proc = app.process();
  const visible = () =>
    app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isVisible()));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await eventually(async () => !(await visible()), '关窗后应隐藏');
  await app.evaluate(({ app }) => app.emit('activate'));
  await eventually(visible, '正常运行时应当能够重新打开');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await eventually(async () => !(await visible()), '退出前应隐藏');
  const shown = await app.evaluate(({ app, BrowserWindow }) => {
    const reopened = [];
    app.once('before-quit', () => {
      for (const event of ['activate', 'second-instance']) {
        app.emit(event);
        if (BrowserWindow.getAllWindows().some((window) => window.isVisible())) reopened.push(event);
      }
    });
    app.quit();
    return reopened;
  });
  console.log('Activation while exiting:', JSON.stringify(shown));
  await eventually(() => proc.exitCode !== null, '退出请求后，空闲进程未及时结束', 8000);
  assert.equal(proc.exitCode, 0);
  assert.deepEqual(shown, [], '退出中的宿主不得再打开失效窗口');
  console.log('PASS hide, reactivate, quit with late activation, no stale window');
} finally {
  await harness.close();
  await server.close();
}
