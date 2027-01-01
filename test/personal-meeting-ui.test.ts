import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { MeetingProposal } from '../src/pi/renderer/MeetingProposal';
import type { CompanionView, MatterWatch, Meeting } from '../src/pi/companion-contract';
import { previewMeeting } from '../src/pi/companion-meeting';
import { MeetingCard } from '../src/pi/renderer/MeetingCard';
import { watchCards, watchRequest, withWatchCards } from '../src/pi/renderer/personal-watch';
import { goalWhen } from '../src/pi/renderer/goal-proposal';

const title = '帮我对一下林岚、周宁和陈禾的时间，争取把周六读书会定下来。';
const now = Date.now();
const day = new Date(now + 3 * 86_400_000).toISOString().slice(0, 10);
const people = [
  { name: '林岚', role: '场地', quote: '14:00 至 16:00 有空' },
  { name: '周宁', role: '领读', quote: '14:30 至 16:30 可以' },
  { name: '陈禾', role: '签到', quote: '14:00 至 17:00 都在' },
];
const meeting = previewMeeting({ day, duration: 120, parties: people });
const watch: MatterWatch = { title, id: 'item', anchor: 'request', version: 1, created: now, updated: now,
  state: 'active', targets: [], deadline: now + 86_400_000, meeting };
function forbidden(): never { assert.fail('reading the card should be inert'); }

test('group scheduling is opt-in, replies update one stable entry and stay out of message text', () => {
  for (const text of [title, '帮我持续跟进读书会的多方时间', '请帮我协调大家的时间', '帮我约一下多方时间'])
    assert.equal(watchRequest('owner', text)?.meeting, true, text);
  for (const text of ['持续关注库存', '对一下我的日程时间', '帮我对一下林岚的时间', '不要跟进大家的时间',
    '“帮我对一下大家的时间”', '请帮我约一下大家的时间，只看一次', '如何跟进多方时间？'])
    assert.equal(watchRequest('owner', text)?.meeting, undefined, text);
  for (const version of [1, 2]) {
    const view = { owner: 'owner', watches: [{ ...watch, version }] } as CompanionView;
    const entries = watchCards(view);
    assert.deepEqual([...entries.keys()], ['watch-request']);
    assert.deepEqual(withWatchCards([], entries), [{ at: now, id: 'watch-request', role: 'assistant', text: title }]);
  }
});

const grant = { enabled: true, watch: true, updatedAt: 1 };
const contact = (name: string, label: string, object: string, sender: string) =>
  ({ name, label, target: { kind: 'lark' as const, object }, sender, direct: false });
const directory = [
  contact('林岚', '青禾场地群', 'oc_place', 'ou_place'),
  contact('林岚', '城南书友群', 'oc_other', 'ou_other'),
  contact('周宁', '读书会群', 'oc_group', 'ou_reader'),
  contact('陈禾', '不在授权内', 'oc_failed', 'ou_failed'),
  contact('陈禾', '不在跟进范围内', 'oc_offscope', 'ou_offscope'),
];
const fixture = {
  owner: 'owner', revision: 1, prefs: { proactive: true, modelGrants: { model: ['apps', 'chat'] }, grants: {
    mail: { ...grant, scope: '账户/收件箱' }, files: { ...grant, scope: '文件夹' },
    lark: { ...grant, scope: 'oc_place\noc_other\noc_group\n文档\noc_failed\noc_offscope',
      watchOnly: ['oc_place', 'oc_other', 'oc_group', '文档', 'oc_failed'] },
  } }, profiles: [{ id: 'profile', identity: 'model', active: true }], sourceChecks: { lark: { checked: [0, 1, 2], failed: [4] } },
} as unknown as CompanionView;
const spokenDay = (at: number) => new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' }).format(at);
const personalTitle = `【语音转写】帮我协调三人的时间，${spokenDay(now + 3 * 86_400_000)}青禾读书会，场地林岚、领读周宁、签到陈禾，两个小时，跟进到${spokenDay(now + 86_400_000)}下午六点。`;

test('named trusted binding remains inside current watch scope, ambiguity stays explicit, and unknown people can paste', () => {
  const request = watchRequest('owner', personalTitle)!;
  assert.ok(request?.meeting);
  const draw = (view: CompanionView) => render(h(MeetingProposal, { view, run: forbidden, request, close: forbidden, settings: forbidden }));
  const proposal = draw({ ...fixture, contactChoices: directory });
  assert.match(proposal, /青禾读书会|120 分钟/);
  assert.match(proposal, /哪位林岚？.*青禾场地群.*城南书友群/);
  assert.match(proposal, /周宁.*飞书 · 读书会群/s);
  assert.match(proposal, /陈禾.*粘贴原话/s);
  assert.doesNotMatch(proposal, /oc_|ou_|收件箱|不在授权内|不在跟进范围内|事项关键词|发件人 ID|允许跟进到/);
  assert.doesNotMatch(proposal, /checked=""/);
  const noEvidence = draw(fixture);
  assert.doesNotMatch(noEvidence, /青禾场地群|读书会群|允许跟进到/);
  assert.equal(noEvidence.match(/>粘贴原话<\/button>/g)?.length, 3);
});

test('revocation, missing sources and terminal states have no live send control', () => {
  const draw = (m: Meeting, patch: Partial<MatterWatch> = {}) => render(h(MeetingCard, {
    meeting: m, watch: { ...watch, meeting: m, ...patch }, view: {} as CompanionView,
    run: forbidden, onOpen: forbidden,
  }));
  const pending: Meeting = { day, duration: 120, status: 'pending', parties: [
    { ...meeting.parties[0], revoked: true, reply: undefined },
    { ...meeting.parties[1], unavailable: true, reply: undefined }, meeting.parties[2],
  ] };
  assert.match(draw(pending), /已撤权.*待核对.*读取失败.*待核对.*14:00 至 17:00/s);
  assert.doesNotMatch(draw(pending), /询问草稿|准备发送|确认发送|14:00 至 16:00/);
  for (const state of ['handled', 'expired', 'stopped'] as const)
    assert.doesNotMatch(draw(pending, { state }), /更新原话|停止跟进|我已处理/);
  assert.doesNotMatch(draw(pending, { deadline: now - 1 }), /更新原话|停止跟进|我已处理/);
  assert.doesNotMatch(draw(pending, { state: 'paused' }), /<textarea|>更新原话<|>准备发送</);
});

const executablePath = process.env.FRIEND_STYLE_BROWSER;
const evidence = process.env.FRIEND_MEETING_EVIDENCE;

// Real renderer, synthetic host projections. No connector, model, or transport.
test('meeting cards isolate the original quotes, one recipient, updated evidence and saved edits', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER for offline browser checks', timeout: 60_000,
}, async t => {
  const bundle = await build({
    bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', write: false, outdir: 'out',
    loader: { '.svg': 'dataurl' },
    stdin: { resolveDir: process.cwd() + '/src/pi/renderer', loader: 'tsx', contents: `
      import {createRoot} from 'react-dom/client';
      import {useState} from 'react';
      import {WatchConversation} from './WatchResult';
      import {watchRequest,watchCards} from './personal-watch';
      import {previewMeeting,alignMeeting,manualMeetingReply} from '../companion-meeting';
      import './app.css'; import './app-chat.css'; import './personal-air.css'; import './message-reading.css';
      import './personal-evolution.css'; import './companion-pages.css'; import './companion-outgoing.css';
      import './personal-watch.css';
      const calls = window.calls = [];
      const owner='assistant', request=watchRequest(owner,${JSON.stringify(title)});
      const initial = {owner,revision:1,prefs:{grants:{}},watches:[],
        outgoing:{available:[],receipts:[],drafts:[],larkChats:[]}};
      function App() {
        const [view,setView] = useState(initial);
        const [watch]=view.watches;
        const card = [...watchCards(view,[],request).values()][0];
        const update = replace => {
          const next=structuredClone(view);
          replace(next,next.watches[0],next.outgoing);
          setView(next); return next;
        };
        window.auto = () => update((v,w,o)=>{
          const p=w.meeting.parties[0];
          p.target={kind:'mail',object:'账户/Inbox',filter:'读书会'}; p.sender='reader@example.invalid';
          p.reply.source='mail';w.targets=[p.target];w.meeting.deliverable=true; o.available=['mail'];
          w.version++;o.drafts=[];
        });
        window.receipt = status => update((v,w,o)=>{
          delete o.preview;
          o.drafts[0].receipt='receipt';
          o.receipts=[{id:'receipt',kind:'mail',status,at:Date.now()}];
        });
        window.finish = () => update((v,w,o)=>{
          const p=w.meeting.parties[0];
          p.reply={...manualMeetingReply('已调整，14:30 至 16:30 有空',w.meeting.day,Date.now(),'reply'),source:'mail'};
          w.meeting=alignMeeting(w.meeting);w.version++;delete o.preview;
        });
        const run=async c=>{
          calls.push(c);
          return update((v,w,o)=>{
            if(c.op==='watchCreate') v.watches=[{...c,id:'item',created:Date.now(),state:'active',version:1,
              meeting:previewMeeting(c.meeting)}];
            if(c.op==='outgoingInquiry'){
              const draft={kind:'mail',to:'reader@example.invalid',subject:'时间',body:c.body};
              o.drafts=[{anchor:c.location.anchor,version:c.location.version+1,draft,inquiryRevision:c.revision}];
              if(c.review)o.preview={id:'preview',anchor:c.location.anchor,draft,expires:Date.now()+60000,
                senderLabel:'合成',sender:'me@example.invalid',addressee:'林岚'};
            }
            if(c.op==='outgoingCancel')delete o.preview;
            if(c.op==='watchUpdate' && c.action==='reply') {
              const p=w.meeting.parties.find(p=>p.id===c.partyId);
              p.reply=manualMeetingReply(c.quote,w.meeting.day,Date.now(),'manual');
              w.meeting=alignMeeting(w.meeting);w.version++;
            }
          });
        };
        return <WatchConversation card={card} view={view} run={run} close={()=>{}} onOpen={()=>{}}/>;
      }
      createRoot(document.querySelector('main')).render(<App/>);
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true, args: [
    '--disable-background-networking', '--disable-sync', '--disable-component-update',
    '--host-resolver-rules=MAP * ~NOTFOUND', '--use-mock-keychain',
  ] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block', viewport: { width: 684, height: 940 } });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(4000);
  await page.route('https://fixture.invalid/friend.svg', r => r.fulfill({ path: 'build/icon.svg', contentType: 'image/svg+xml' }));
  await page.route('https://fixture.invalid/', r => r.fulfill({ contentType: 'text/html', body: '<base href="https://fixture.invalid/"><div class="pi-app pi-assistant-page" style="display:block;min-width:0;overflow:auto"><main class="pi-message-column"></main></div>' }));
  await page.goto('https://fixture.invalid/');
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.css'))!.text });
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.js'))!.text });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const calls = () => page.evaluate(() => Reflect.get(window, 'calls').splice(0));
  const shot = async (name: string) => {
    const surface = page.locator('main');
    assert.ok(await surface.evaluate(el => el.scrollWidth <= el.clientWidth + 1), name);
    if (evidence) {
      mkdirSync(evidence, { recursive: true });
      await surface.screenshot({ path: join(evidence, name + '.png') });
    }
  };
  assert.deepEqual(errors, []);
  await button('修改安排').click();
  await page.getByLabel('活动日期').fill(day);
  await page.getByLabel('时长（分钟）').fill('120');
  for (const [i, p] of people.entries()) {
    const who = '第' + (i + 1) + '人';
    await page.getByLabel(who + '姓名').fill(p.name);
    await page.getByLabel(who + '角色').fill(p.role);
    await page.getByLabel(who + '原话').fill(p.quote);
  }
  await button('仅查这次').click();
  await page.getByText(/还差半小时/).waitFor();
  await button('返回修改').click();
  await page.getByLabel('跟进到', { exact: true }).fill(day + 'T14:00');
  await shot('scope');
  await page.setViewportSize({ width: 345, height: 790 });
  await shot('scope-narrow');
  await page.setViewportSize({ width: 684, height: 940 });
  await button('核对范围').click();
  await shot('review');
  assert.deepEqual(await calls(), []);
  await page.getByText(/^跟进到 /).waitFor();
  await button('允许跟进').click();
  await button('看三人回复').waitFor();
  const [created] = await calls();
  assert.equal(created.op, 'watchCreate');
  assert.deepEqual(created.targets, []);
  assert.deepEqual(created.meeting, { day, duration: 120, parties: people });
  assert.doesNotMatch(await page.locator('.meeting-card').innerText(), /仅手动更新原话|可以先问/);
  await shot('conflict');
  await button('看三人回复').click();
  for (const [i, p] of people.entries()) {
    const row = page.locator('.meeting-replies details').nth(i);
    await row.locator('summary').click();
    await row.locator('blockquote').filter({ hasText: p.quote }).waitFor();
    await row.locator('summary').click();
  }
  await button('看询问草稿').click();
  assert.equal(await button('准备发送').count(), 0);
  assert.doesNotMatch(await page.locator('.meeting-inquiry').innerText(), /周宁|陈禾|都在/);
  await shot('manual');
  await button('改一下').click();
  await page.getByLabel('询问正文').fill('林岚，能否顺延？');
  await button('保存修改').click();
  await page.getByText('林岚，能否顺延？').waitFor();
  assert.deepEqual(await calls(), [{ op:'outgoingInquiry', location:{ anchor:'meeting:item', version:0 },
    revision:'1', body:'林岚，能否顺延？', review:false }]);
  await page.evaluate(() => Reflect.get(window, 'auto')());
  await button('看询问草稿').click();
  await button('准备发送').click();
  await button('确认发送这一次').waitFor();
  await button('返回修改').click();
  await button('确认发送这一次').waitFor({ state:'hidden' });
  await shot('back-edit');
  await page.getByLabel('询问正文').waitFor();
  await page.getByLabel('询问正文').fill('可否改为 14:30 至 16:30？');
  await button('准备发送').click();
  await button('确认发送这一次').waitFor();
  await shot('review-send');
  const attempts = await calls();
  assert.deepEqual(attempts.map((c: { op: string }) => c.op), ['outgoingInquiry', 'outgoingCancel', 'outgoingInquiry']);
  assert.equal(attempts[2].review, true);
  assert.equal(attempts[2].body, '可否改为 14:30 至 16:30？');
  await page.evaluate(() => Reflect.get(window, 'finish')());
  await page.getByText(/三方都可以/).waitFor();
  assert.doesNotMatch(await page.locator('.meeting-card').innerText(), /时间可用，尚未预订/);
  assert.equal(await button('确认发送这一次').count(), 0);
  assert.equal(await button('看询问草稿').count(), 0);
  await page.getByText('查看原询问', { exact: true }).click();
  await page.getByText(attempts[2].body).waitFor();
  await shot('aligned');
  await page.setViewportSize({ width: 345, height: 790 });
  await shot('aligned-narrow');
  await page.locator('.meeting-replies summary').first().click();
  await page.getByLabel('林岚的新原话').fill('时间待定');
  await page.getByRole('button', { name: '更新原话' }).click();
  await page.getByText('还有时间待核对').waitFor();
  await button('我已处理').click();
  await button('停止跟进').click();
  const actions = await calls();
  assert.deepEqual(actions.map((c: { action: string }) => c.action), ['reply', 'handled', 'stop']);
  assert.equal(actions[0].partyId, meeting.parties[0].id);
  assert.equal(actions[0].version, 3);
  await page.evaluate(() => Reflect.get(window, 'receipt')('unknown'));
  await page.getByRole('status').filter({ hasText: '发送待核实' }).waitFor();
  await button('停止核对').waitFor();
  assert.equal(await button('允许核对一次').isDisabled(), true, 'no sent mailbox has been authorized');
  assert.equal(await button('准备发送').count(), 0);
  assert.equal(await button('确认发送这一次').count(), 0);
  assert.deepEqual(await calls(), []);
  assert.deepEqual(errors, []);
});

test('oral updates, source disambiguation, permission loss and authorization are visible in the proposal', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER for offline browser checks', timeout: 45_000,
}, async t => {
  const bundle = await build({
    bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', write: false, outdir: 'out',
    stdin: { resolveDir: process.cwd() + '/src/pi/renderer', loader: 'tsx', contents: `
      import {createRoot} from 'react-dom/client';
      import {useState} from 'react';
      import {WatchConversation} from './WatchResult';
      import {watchRequest} from './personal-watch';
      import {meetingSupplement} from './personal-meeting-draft';
      import './app.css'; import './app-chat.css'; import './personal-air.css'; import './message-reading.css';
      import './personal-evolution.css'; import './companion-pages.css'; import './personal-watch.css';
      const fixture = ${JSON.stringify(fixture)};
      const directory = ${JSON.stringify(directory)};
      window.calls = [];
      function App() {
        const [view, setView] = useState(fixture);
        const [request, setRequest] = useState(() => watchRequest('owner', ${JSON.stringify(personalTitle.replace(/，两个小时，跟进到.*。$/u, '。'))}));
        const [closed, close] = useState(false);
        window.supplement = input => {
          const answer = meetingSupplement(request, input);
          if (!answer) throw new Error('Supplement not recognized');
          setRequest({...request, supplemented:[...request.supplemented ?? [], answer]});
        };
        window.revoke = () => setView(current => ({ ...current, revision:current.revision+1, contactChoices:directory.slice(1) }));
        const run = async command => {
          window.calls.push(command);
          if (command.op === 'contactChoices') {
            const next = { ...view, revision:view.revision+1, contactChoices:directory };
            setView(next);
            return next;
          }
          if (command.op === 'watchCreate') {
            return {...view, watches:[{...command, id:'created', meeting:command.meeting}]};
          }
          throw new Error('Unexpected operation');
        };
        const card = { id: 'proposal', type:'ask', title:request.title, request, at:request.created };
        return closed ? <p>已关闭</p> : <WatchConversation view={view} card={card} run={run} close={() => close(true)} onOpen={() => {}}/>;
      }
      createRoot(document.querySelector('main')).render(<App/>);
    ` },
    loader: { '.svg': 'dataurl' },
  });
  const browser = await chromium.launch({ executablePath, headless: true, args: [
    '--disable-background-networking', '--disable-sync', '--disable-component-update',
    '--host-resolver-rules=MAP * ~NOTFOUND', '--use-mock-keychain',
  ] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block', viewport: { width: 680, height: 860 } });
  page.setDefaultTimeout(4000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('https://fixture.invalid/friend.svg', r => r.fulfill({ path: 'build/icon.svg', contentType: 'image/svg+xml' }));
  await page.route('https://fixture.invalid/', r => r.fulfill({ contentType: 'text/html', body: '<base href="https://fixture.invalid/"><div class="pi-app pi-assistant-page" style="display:block;min-width:0;overflow:auto"><main class="pi-message-column"></main></div>' }));
  await page.goto('https://fixture.invalid/');
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.css'))!.text });
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.js'))!.text });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const calls = () => page.evaluate(() => Reflect.get(window, 'calls'));
  const shot = async (name: string) => {
    const surface = page.locator('main');
    assert.ok(await surface.evaluate(el => el.scrollWidth <= el.clientWidth + 1), name);
    if (evidence) {
      mkdirSync(evidence, { recursive: true });
      await surface.screenshot({ path: join(evidence, name + '.png') });
    }
  };
  await page.getByLabel('时长（分钟）').waitFor();
  await page.getByLabel('跟进到').waitFor();
  await page.evaluate(() => Reflect.get(window, 'supplement')('两个小时，跟进到明天中午。'));
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(12, 0, 0, 0);
  const noon = page.getByText('跟进到 ' + goalWhen(+tomorrow), { exact: true });
  await page.getByText('120 分钟', { exact: true }).waitFor();
  await noon.waitFor();
  assert.equal(await page.getByLabel('跟进到').count(), 0);
  assert.equal(await page.getByLabel('活动日期').count(), 0);
  assert.equal(await page.getByLabel('第1人姓名').count(), 0);
  await shot('p12-prefilled');
  await page.setViewportSize({ width: 345, height: 820 });
  await noon.waitFor();
  await shot('p12-prefilled-narrow');
  await page.setViewportSize({ width: 680, height: 860 });
  assert.deepEqual(await calls(), []);
  await button('核对来源').click();
  const choice = page.getByRole('radio', { name: '林岚 · 青禾场地群' });
  await choice.waitFor();
  assert.equal(await choice.isChecked(), false);
  assert.deepEqual(await calls(), [{ op: 'contactChoices', objects: ['oc_place', 'oc_other', 'oc_group'] }]);
  assert.equal(await button('核对来源').isEnabled(), false);
  await shot('p13-disambiguation');
  await choice.click();
  await page.getByText('飞书 · 青禾场地群', { exact: true }).waitFor();
  await button('粘贴原话').click();
  await page.getByLabel('第3人原话').fill('14:00 到 16:00 有空');
  await button('核对来源').click();
  const allow = button('允许跟进');
  await allow.waitFor();
  const scope = page.getByRole('region', { name: '多方约时间' });
  assert.match(await scope.innerText(), /跟进到 .*关键词：/s);
  assert.doesNotMatch(await scope.innerText(), /关注「.*」的回复|允许跟进到/);
  await shot('p13-scope-review');
  await page.evaluate(() => Reflect.get(window, 'supplement')('等等，改成90分钟。'));
  await page.getByText('90 分钟', { exact: true }).waitFor();
  assert.equal(await allow.count(), 0);
  assert.equal(await page.getByLabel('第3人原话').inputValue(), '14:00 到 16:00 有空');
  await button('核对来源').click();
  await allow.waitFor();
  await page.evaluate(() => Reflect.get(window, 'revoke')());
  await page.getByText('来源已失效').waitFor();
  assert.equal(await allow.count(), 0);
  await shot('p13-stale-source');
  await page.getByRole('group', { name: '来源已失效' }).getByRole('radio', { name: '手动粘贴' }).click();
  await page.getByLabel('第1人原话').fill('14:00 到 16:00 都可以');
  await button('核对来源').click();
  await allow.click();
  await page.getByText('已关闭').waitFor();
  const [lookup, created] = await calls();
  assert.equal(lookup.op, 'contactChoices');
  assert.equal(created.op, 'watchCreate');
  assert.equal(created.meeting.duration, 90);
  assert.equal(created.deadline, +tomorrow);
  assert.deepEqual(created.targets, [{ kind: 'lark', object: 'oc_group', filter: '青禾读书会' }]);
  assert.equal(created.meeting.parties[1].sender, 'ou_reader');
  assert.equal(created.meeting.parties[0].sender, undefined);
  assert.equal(created.meeting.parties[2].sender, undefined);
  assert.deepEqual(errors, []);
});
