import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const executablePath = process.env.FRIEND_STYLE_BROWSER;
const evidence = process.env.FRIEND_REPLY_WATCH_EVIDENCE;

test('reschedule actions stay on one line and keep original reply folded and commands independent', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER for the isolated renderer', timeout: 30_000,
}, async t => {
  const bundle = await build({
    bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', write: false, outdir: 'out',
    stdin: { resolveDir: process.cwd() + '/src/pi/renderer', loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { PersonalReplyWatch } from './PersonalReplyWatch';
      import './companion-pages.css';
      const view = { owner: 'synthetic', replyWatches: [{
        id: 'watch', receiptId: 'receipt', version: 4, title: '东馆邀约', state: 'reschedule',
        recipient: '林晓', kind: 'lark', deadline: Date.now() + 60000,
        inquiryAnchor: 'inquiry:visit', inquiryRevision: '2', oldDraftStopped: true,
        quote: '我们改到 14:25 可以吗？',
        correction: { time: '14:25', body: '可以换到 14:25。', cutoff: { label: '14:30', action: '入场', gap: 5 } },
      }] };
      window.calls = [];
      const run = async command => { window.calls.push(command); return view; };
      const root = createRoot(document.querySelector('main'));
      window.draw = key => root.render(<PersonalReplyWatch key={key} view={view} run={run} receiptId="receipt"/>);
      window.draw(0);
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 650, height: 500 }, locale: 'zh-CN' });
  await page.route('**/*', route => route.abort());
  await page.setContent('<!doctype html><html lang="zh-CN"><main class="companion-chat"></main></html>');
  await page.addStyleTag({ content: `
    :root { --pi-paper:#fff; --pi-line:#d8dfe8; --pi-ink:#172c49; --pi-secondary:#546784;
      --pi-surface:#f6f7fa; --pi-brand:#275bd8; --pi-action:#303437; --pi-onAction:#fff; }
    body { margin:16px; color:var(--pi-ink); background:var(--pi-paper); font:14px system-ui,sans-serif; }
    main { display:block !important; }
  ` });
  for (const file of bundle.outputFiles) {
    if (file.path.endsWith('.css')) await page.addStyleTag({ content: file.text });
    if (file.path.endsWith('.js')) await page.addScriptTag({ content: file.text });
  }
  const card = page.getByRole('region', { name: '邀约跟进' });
  const buttons = card.getByRole('button');
  const quote = card.locator('blockquote');
  await card.waitFor();
  for (const width of [650, 348, 300]) {
    await page.setViewportSize({ width, height: 500 });
    assert.deepEqual(await buttons.allTextContents(), ['看新草稿', '换个时间', '暂不回复', '停止跟进']);
    const boxes = await buttons.evaluateAll(elements => elements.map(element => {
      const rect = element.getBoundingClientRect();
      return { x: rect.left, right: rect.right, y: rect.top, fits: element.scrollWidth <= element.clientWidth };
    }));
    assert.equal(new Set(boxes.map(box => box.y)).size, 1);
    assert.equal(boxes.every((box, index) => box.fits && (!index || box.x >= boxes[index - 1].right)), true);
    assert.equal(await card.evaluate(element => element.scrollWidth <= element.clientWidth), true);
    assert.equal(await quote.isVisible(), false);
    if (evidence) {
      mkdirSync(evidence, { recursive: true });
      await card.screenshot({ path: join(evidence, `reschedule-${width}.png`) });
    }
  }
  await card.getByText('对方原话').focus();
  await page.keyboard.press('Enter');
  assert.equal(await quote.isVisible(), true);
  assert.equal(await quote.textContent(), '我们改到 14:25 可以吗？');
  await card.getByRole('button', { name: '看新草稿' }).click();
  await card.getByText('可以换到 14:25。').waitFor();
  await page.evaluate('window.draw(1)');
  await card.getByRole('button', { name: '换个时间' }).click();
  await card.getByRole('textbox', { name: '改约消息' }).waitFor();
  await card.getByRole('button', { name: '暂不回复' }).click();
  await card.getByRole('button', { name: '看新草稿' }).waitFor();
  await card.getByRole('button', { name: '停止跟进' }).click();
  assert.deepEqual(await page.evaluate('window.calls'), [
    { op: 'replyWatch', id: 'watch', version: 4, action: 'skip' },
    { op: 'replyWatch', id: 'watch', version: 4, action: 'stop' },
  ]);
});
