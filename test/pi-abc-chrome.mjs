// Run with node --import tsx test/pi-abc-chrome.mjs. Uses an isolated headless profile and local fixture.
import { chromium } from 'playwright-core';
import { listFormFields, fillFormField } from '../src/pi/browser-form.ts';
import assert from 'node:assert/strict';
const b = await chromium.launch({
  channel: 'chrome',
  headless: true,
  args: ['--disable-background-networking', '--no-first-run'],
});
try {
  const context = await b.newContext({ serviceWorkers: 'block', javaScriptEnabled: false }),
    page = await context.newPage();
  const url = 'https://example.org/friend-local-test';
  let remote = 0;
  await page.route('**/*', (route) => {
    if (route.request().url() !== url) {
      remote++;
      return route.abort();
    }
    return route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: '<!DOCTYPE html><html lang="zh"><body><label>主题<input type=text name="subject" aria-label="主题"></label><input aria-label="密码" type=password><div style="height:1400px"></div><select aria-label="主题" name="topic"><option value="green">绿</option><option value="blue">蓝</option></select></body></html>',
    });
  });
  await page.goto(url);
  const cdp = await context.newCDPSession(page);
  let bound = false;
  const focused = await page.evaluate(() => document.hasFocus());
  console.log('focused', focused);
  const w = {
    isFocused: () => focused,
    getLastWebPreferences: () => ({ javascript: false }),
    getURL: () => page.url(),
    isDestroyed: () => false,
    debugger: {
      isAttached: () => bound,
      attach() {
        bound = true;
      },
      detach() {
        bound = false;
      },
      sendCommand: async (m, p) => {
        try {
          let v = await cdp.send(m, p);
          if (m.startsWith('Runtime.')) console.log(m, JSON.stringify(v).slice(0, 240));
          return v;
        } catch (e) {
          console.log(m, e.message);
          throw e;
        }
      },
    },
  };
  const fields = await listFormFields(w, url);
  console.log(
    'fields',
    fields.map((f) => [f.label, f.kind, f.options]),
  );
  assert.equal(fields.length, 2);
  const s = fields.find((f) => f.kind === 'select');
  assert(s);
  const result = await fillFormField(w, url, s.id, '蓝', () => {});
  console.log('filled', result);
  assert.equal(result.filled, true);
  assert.equal(await page.locator('select').inputValue(), 'blue');
  const read = await listFormFields(w, url, { dynamic: true });
  assert.equal(read.length, 2);
  assert.equal(remote, 0);
  console.log('PASS Chrome', b.version(), 'local-only, hidden credentials, checked select');
} finally {
  await b.close();
}
