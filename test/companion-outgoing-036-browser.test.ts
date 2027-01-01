import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const executablePath = process.env.FRIEND_STYLE_BROWSER;
const evidence = process.env.FRIEND_OUTGOING_EVIDENCE;

test('036 verified ordinary draft sends in one action and the uncertain direct receipt stays recoverable in a narrow view', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER for the isolated renderer', timeout: 45_000,
}, async t => {
  const bundle = await build({
    bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', write: false, outdir: 'out',
    stdin: { resolveDir: process.cwd() + '/src/pi/renderer', loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { CompanionOutgoing } from './CompanionOutgoing';
      import './companion-outgoing.css';
      import './companion-pages.css';
      const at = Date.now();
      const draft = { kind: 'lark', to: 'oc_sample_recipient', body: '周六 13:30 东馆南门碰面。' };
      const saved = { anchor: 'fixture', draft, version: 2, updated: at, recipient: { label: '林晓' } };
      const receipt = { id: 'receipt', kind: 'lark', status: 'unknown', at, submission: {
        anchor: 'direct-outgoing:fixture', draft, recipient: '林晓', sender: 'ou_sample_sender', senderLabel: '许宁',
      } };
      const root = createRoot(document.querySelector('main'));
      window.calls = [];
      window.draw = state => {
        const view = { owner: 'mock', outgoing: { automatic: true, available: ['lark'], larkChats: [draft.to], receipts: [] } };
        if (state === 'unknown') view.outgoing.receipts = [receipt];
        const card = state === 'unknown' ? { id: receipt.submission.anchor, at, draft, receipt } : { id: saved.anchor, at, draft, saved };
        const run = async command => { window.calls.push(command); return view; };
        root.render(<CompanionOutgoing key={state} view={view} run={run} card={card}/>);
      };
      window.draw('draft');
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 340, height: 530 }, locale: 'zh-CN' });
  await page.route('**/*', route => route.abort());
  await page.setContent('<!doctype html><html lang="zh-CN"><main class="companion-chat"></main></html>');
  await page.addStyleTag({ content: `:root { --pi-paper:#fff; --pi-line:#d8dfe8; --pi-ink:#172c49; --pi-secondary:#546784;
    --pi-muted:#546784; --pi-surface:#f6f7fa; --pi-brand:#275bd8; --companion-card:#fff; --companion-edge:#d8dfe8; }
    body { margin:16px; background:var(--pi-paper); font:14px system-ui,sans-serif; } main { display:block !important; }` });
  for (const file of bundle.outputFiles) {
    if (file.path.endsWith('.js')) await page.addScriptTag({ content: file.text });
    if (file.path.endsWith('.css')) await page.addStyleTag({ content: file.text });
  }
  const send = page.getByRole('button', { name: '发送', exact: true });
  await send.waitFor();
  if (evidence) { mkdirSync(evidence, { recursive: true }); await page.locator('main').screenshot({ path: join(evidence, 'direct-draft-340.png') }); }
  await send.click();
  assert.deepEqual(await page.evaluate('window.calls.map(command => command.op)'), ['outgoingSend']);
  await page.evaluate('window.draw("unknown")');
  const card = page.getByRole('region', { name: '本次发送回执' });
  await card.waitFor();
  assert.match(await card.innerText(), /林晓.*发送待核实/s);
  assert.doesNotMatch(await card.innerText(), /oc_sample|ou_sample|重试发送|确认发送/);
  assert.equal(await card.evaluate(node => node.scrollWidth <= node.clientWidth), true);
  if (evidence) await page.locator('main').screenshot({ path: join(evidence, 'unknown-340.png') });
  await card.getByText('提交原文').focus();
  await page.keyboard.press('Enter');
  await card.getByRole('region', { name: '完整正文' }).waitFor();
  await card.getByRole('button', { name: '核对发送记录' }).click();
  assert.deepEqual(await page.evaluate('window.calls.map(command => command.op)'), ['outgoingSend', 'outgoingVerify']);
});
