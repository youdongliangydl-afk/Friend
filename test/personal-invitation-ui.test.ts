import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { PersonalInvitation } from '../src/pi/personal-invitation-contract';
import { PersonalInvitationCard, PersonalInvitationChanges } from '../src/pi/renderer/PersonalInvitation';

const at = (hours: number, minutes: number) => new Date(2027, 0, 9, hours, minutes).getTime();
const item: PersonalInvitation = {
  id: 'internal-id', anchor: 'invitation:internal-id', version: 1, at: at(9, 0),
  title: '周六看展 · 约小林碰面', status: 'needs_input',
  meetingAt: at(13, 30), admissionAt: at(14, 0), location: '东馆南门',
  summary: '日程和入场地点待定', privacy: ['omit_access_code'],
  evidence: [
    { key: 'private-sample-a', kind: 'mail', label: '周三预约确认', detail: '14:00 从东馆南门入场' },
    { key: 'private-sample-b', kind: 'mail', label: '周四入场须知', detail: '14:00 从东馆北门入场' },
    { key: 'private-sample-c', kind: 'calendar', label: '周六日历', detail: '13:40 前有安排' },
  ],
  issues: [
    { kind: 'source_conflict', field: 'location', label: '两封信的入口不一致', options: [
      { value: '东馆南门', label: '东馆南门', sourceKey: 'private-sample-a' },
      { value: '东馆北门', label: '东馆北门', sourceKey: 'private-sample-b' },
    ] },
    { kind: 'time_conflict', field: 'time', label: '13:40 前有安排', proposedAt: at(13, 45), delayMinutes: 10, gapMinutes: 5 },
  ],
};
const changes: NonNullable<PersonalInvitation['changes']> = [{ field: 'time', before: '13:30', after: '13:45' }];
const waiting: PersonalInvitation = {
  ...item, evidence: item.evidence.slice(0, 1),
  issues: [{ kind: 'missing_calendar', label: '周六 13:30 的忙闲还不能确定' }],
};

test('invitation surfaces preserve checked facts, hide raw identifiers and defer sending to the shared review', () => {
  function draw(source: PersonalInvitation) {
    return render(h(PersonalInvitationCard, {
      item: source, run: async () => assert.fail('rendering must be inert'),
      outgoing: h('p', null, '现有外发核对'),
    }));
  }
  const conflict = draw(item);
  assert.match(conflict, /日历.*13:40 前有安排.*入口.*东馆南门.*周三预约确认.*东馆北门.*周四入场须知/s);
  assert.match(conflict, /<del>13:30<\/del>.*13:45 待确认.*14:00 入场/);
  assert.doesNotMatch(conflict, /private-sample-|internal-id|现有外发核对|确认发送|离入场还有|距入场 5 分钟/);
  const missing = draw(waiting);
  assert.match(missing, /入场.*14:00.*东馆南门.*忙闲还不能确定.*核对日历.*先不查/s);
  const held = draw({ ...waiting, status: 'held' });
  assert.match(held, /草稿已保留.*东馆南门.*继续核对/s);
  assert.doesNotMatch(held, /核对日历|>补充<|>文字补充<|现有外发核对/);
  assert.match(draw({ ...item, status: 'review', issues: [] }), /现有外发核对/);
  const revisions = render(h(PersonalInvitationChanges, { changes, unchangedLocation: '东馆南门' }));
  assert.match(revisions, /碰面时间.*<del>13:30<\/del>.*<strong>13:45<\/strong>.*原地点.*东馆南门/s);
  assert.equal(render(h(PersonalInvitationChanges, { changes: [] })), '');
});

const executablePath = process.env.FRIEND_STYLE_BROWSER;
const evidenceDirectory = process.env.FRIEND_INVITATION_EVIDENCE;

test('invitation choices post one versioned command, preserve the draft on failure, and fit a narrow client', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER for offline browser checks', timeout: 30_000,
}, async t => {
  const bundle = await build({
    bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', write: false, outdir: 'out',
    stdin: { resolveDir: process.cwd() + '/src/pi/renderer', loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { useState } from 'react';
      import { PersonalInvitationCard, PersonalInvitationChanges } from './PersonalInvitation';
      import './companion-pages.css';
      import './personal-invitation.css';

      const initial = ${JSON.stringify(item)};
      const missing = ${JSON.stringify(waiting)};
      const changes = ${JSON.stringify(changes)};
      const calls = window.calls = [];
      function App() {
        const [item, setItem] = useState(initial);
        const [granted, grant] = useState(true);
        window.missing = () => setItem(missing);
        window.allowEvidence = grant;
        const run = async command => {
          calls.push(command);
          await new Promise(resolve => setTimeout(resolve, 20));
          if (command.op === 'invitationEvidence') {
            const source = item.evidence.find(row => row.kind === 'mail' && row.key === command.key);
            if (!source) throw Error('unavailable');
            return { invitationSource: { key: source.key, label: source.label + '原文',
              text: source.key === 'private-sample-b'
                ? source.detail + '。<a href="https://example.invalid">原始正文</a>'
                : '预约时间：周六 14:00。\\n入场地点：东馆南门。' } };
          }
          if (command.op === 'invitationCalendar') throw Error('offline private transport details');
          if (command.op === 'invitationReply') {
            setItem({ ...item, status: 'review', meetingAt: ${at(13, 45)},
              version: item.version + 1, issues: [], changes });
          }
          if (command.op === 'invitationHold' || command.op === 'invitationResume') {
            setItem({ ...item, version: item.version + 1, status: command.op === 'invitationHold' ? 'held' : 'needs_input' });
          }
          return {};
        };
        return <PersonalInvitationCard item={item} run={run} canInspectEvidence={granted}
          outgoing={<div className="companion-outgoing"><PersonalInvitationChanges changes={item.changes} unchangedLocation={item.location} />
            <button type="button" className="companion-button">现有外发核对</button></div>} />;
      }
      createRoot(document.getElementById('root')).render(<App />);
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 680, height: 700 }, locale: 'zh-CN' });
  await page.clock.install();
  await page.route('**/*', route => route.abort());
  await page.setContent(`<!doctype html><html lang="zh-CN"><main id="root"></main></html>`);
  await page.addStyleTag({ content: `
    :root { --pi-paper:#fff; --pi-line:#dededc; --pi-ink:#262628; --pi-secondary:#606069;
      --pi-surface:#f6f7fa; --pi-brand:#275bd8; --pi-action:#275bd8; --pi-onAction:#fff; --pi-danger:#a32b2b; }
    body { margin:16px; background:#fafafa; font:14px system-ui,sans-serif; }
    .companion-outgoing { margin-top:12px; padding:12px; --companion-edge:var(--pi-line); }
  ` });
  await page.addStyleTag({ content: bundle.outputFiles!.find(file => file.path.endsWith('.css'))!.text });
  await page.addScriptTag({ content: bundle.outputFiles!.find(file => file.path.endsWith('.js'))!.text });
  if (evidenceDirectory) {
    mkdirSync(evidenceDirectory, { recursive: true });
    await page.getByRole('heading', { name: item.title }).waitFor();
    await page.locator('#root').screenshot({ path: join(evidenceDirectory, 'conflict-wide.png') });
  }
  await page.setViewportSize({ width: 348, height: 700 });
  const card = page.getByRole('region', { name: item.title });
  await card.waitFor();
  assert.equal(await card.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  const firstMail = page.getByRole('button', { name: '查看原文，周三预约确认' });
  const secondMail = page.getByRole('button', { name: '查看原文，周四入场须知' });
  const original = card.getByRole('region', { name: '邮件正文' });
  await secondMail.click();
  await original.waitFor();
  assert.match(await original.textContent() ?? '', /东馆北门.*<a href=/);
  assert.equal(await original.locator('a').count(), 0);
  assert.equal(await secondMail.getAttribute('aria-expanded'), 'true');
  await firstMail.click();
  await card.getByRole('region', { name: '周三预约确认原文' }).waitFor();
  assert.match(await original.textContent() ?? '', /东馆南门/);
  assert.equal(await original.count(), 1);
  if (evidenceDirectory) await page.locator('#root').screenshot({ path: join(evidenceDirectory, 'original-narrow.png') });
  await page.getByRole('button', { name: '收起', exact: true }).click();
  await original.waitFor({ state: 'hidden' });
  assert.equal(await firstMail.evaluate(el => el === document.activeElement), true);
  await firstMail.click();
  await original.waitFor();
  await page.evaluate('window.allowEvidence(false)');
  await original.waitFor({ state: 'hidden' });
  await page.evaluate('window.allowEvidence(true)');
  await firstMail.waitFor();
  assert.equal(await original.count(), 0);
  await secondMail.click();
  await original.waitFor();
  await page.clock.fastForward(5 * 60_000 + 100);
  await original.waitFor({ state: 'hidden' });
  await secondMail.click();
  await original.waitFor();
  await page.getByRole('button', { name: '补充' }).click();
  const answer = page.getByRole('textbox', { name: '补充时间和地点' });
  await answer.fill('南门，一点四十五');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(await answer.count(), 0);
  await page.getByRole('button', { name: '补充' }).click();
  await answer.fill('南门，一点四十五');
  await page.getByRole('button', { name: '更新草稿' }).click();
  await page.getByRole('button', { name: '现有外发核对' }).waitFor();
  assert.equal(await original.count(), 0);
  assert.equal(await page.locator('del').textContent(), '13:30');
  assert.deepEqual(await page.evaluate('window.calls'), [
    { op: 'invitationEvidence', id: item.id, version: 1, key: 'private-sample-b' },
    { op: 'invitationEvidence', id: item.id, version: 1, key: 'private-sample-a' },
    { op: 'invitationEvidence', id: item.id, version: 1, key: 'private-sample-a' },
    { op: 'invitationEvidence', id: item.id, version: 1, key: 'private-sample-b' },
    { op: 'invitationEvidence', id: item.id, version: 1, key: 'private-sample-b' },
    { op: 'invitationReply', id: item.id, version: 1, text: '南门，一点四十五' },
  ]);
  if (evidenceDirectory) await page.locator('#root').screenshot({ path: join(evidenceDirectory, 'revision-narrow.png') });
  await page.evaluate('window.missing()');
  await firstMail.click();
  await original.waitFor();
  await page.getByRole('button', { name: '核对日历' }).click();
  await original.waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('alert').textContent(), '暂时无法核对日历');
  await page.getByRole('button', { name: '先不查' }).click();
  await page.getByText('草稿已保留').waitFor();
  assert.equal(await page.getByRole('button', { name: '现有外发核对' }).count(), 0);
  assert.equal(await card.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  if (evidenceDirectory) await page.locator('#root').screenshot({ path: join(evidenceDirectory, 'held-narrow.png') });
  await page.getByRole('button', { name: '继续核对' }).click();
  await page.getByRole('button', { name: '核对日历' }).waitFor();
  assert.deepEqual((await page.evaluate('window.calls') as { op: string; id: string; version: number }[]).slice(-3), [
    { op: 'invitationCalendar', id: item.id, version: 1 },
    { op: 'invitationHold', id: item.id, version: 1 },
    { op: 'invitationResume', id: item.id, version: 2 },
  ]);
});
