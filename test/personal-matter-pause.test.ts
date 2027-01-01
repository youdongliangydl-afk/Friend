import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CompanionView, MatterWatch } from '../src/pi/companion-contract';
import type { CompanionOutgoingView } from '../src/pi/companion-outgoing-contract';
import { createPersonalMatterPause } from '../src/pi/personal-matter-pause-adapter';
import { PersonalMatterPause, personalMatterPauseSpeech } from '../src/pi/personal-matter-pause';
import { personalMatterPauseIntent, type LegacyMatterPauseState, type PersonalMatterPauseTarget } from '../src/pi/personal-matter-pause-contract';
import { PersonalMatterPauseCards } from '../src/pi/renderer/PersonalMatterPause';

const owner = 'personal';
const matter: PersonalMatterPauseTarget = { kind: 'matter', id: 'weekend' };
const watch: PersonalMatterPauseTarget = { kind: 'watch', id: 'replies' };
const unrelated: PersonalMatterPauseTarget = { kind: 'watch', id: 'other' };
const sentInvitation: PersonalMatterPauseTarget = { kind: 'invitation', id: 'sent' };

function store(t: Pick<import('node:test').TestContext, 'after'>) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY) STRICT');
  t.after(() => db.close());
  return db;
}

function setup(t: Pick<import('node:test').TestContext, 'after'>, automatic = false, unknown = true) {
  const db = store(t);
  const legacy: LegacyMatterPauseState = {
    title: '周六看展', phase: 'active', version: 0, work: 'running', canResume: false, foreground: 'active',
  };
  const list = new Map([watch, unrelated].map(({ id }): [string, MatterWatch] => [id, {
    id, anchor: id, title: '周六看展', state: 'active', version: 1, created: 1, updated: 1, deadline: 1_000,
    targets: [{ kind: 'lark', object: 'show-project' }],
  }]));
  const changes: string[] = [];
  const previews = new Set(['weekend-outgoing', 'other-preview']);
  const outgoing: CompanionOutgoingView = { available: [], larkChats: [], receipts: [
    { id: 'sent', kind: 'mail', at: 1, status: 'accepted' },
    ...(unknown ? [{ id: 'unconfirmed', kind: 'lark', at: 2, status: 'unknown' } as const] : []),
    { id: 'unrelated', kind: 'mail', at: 3, status: 'accepted' },
  ], drafts: [
    { receipt: 'sent', anchor: 'weekend-outgoing', draft: { kind: 'mail', to: 'test@example.test', subject: '测试', body: '内容' }, version: 1, updated: 1 },
    { receipt: 'unconfirmed', anchor: 'weekend-outgoing', draft: { kind: 'lark', to: 'oc_test', body: '内容' }, version: 1, updated: 1 },
    { receipt: 'unrelated', anchor: 'other-preview', draft: { kind: 'mail', to: 'other@example.test', subject: '测试', body: '内容' }, version: 1, updated: 1 },
  ] };
  let revoked = false;
  let expired = false;
  const options: Parameters<typeof createPersonalMatterPause>[1] = {
    changed() {},
    automaticResume: () => automatic,
    manager: {
      personalMatterPauseState(user, id) { return user === owner && id === matter.id ? legacy : undefined; },
      controlMatter(user, id, op, expected) {
        assert.equal(user, owner);
        assert.equal(id, matter.id);
        assert.equal(expected, legacy.version++);
        legacy.phase = op === 'pause' ? 'paused' : 'active';
        legacy.work = op === 'pause' ? 'paused' : 'running';
        legacy.canResume = op === 'pause';
        legacy.foreground = 'released';
        changes.push('legacy:' + op);
      },
      macDeliveryViews: () => [],
    },
    watches: {
      pauseStatus(user, id) {
        const item = user === owner ? list.get(id) : undefined;
        if (item) return { item, ...(id === watch.id && expired ? { resumeIssue: 'expired' } :
          id === watch.id && revoked ? { resumeIssue: 'authorization' } : {}) };
      },
      act(user, command) {
        assert.equal(user, owner);
        assert.equal(command.op, 'watchUpdate');
        const item = list.get(command.id)!;
        assert.equal(item.version++, command.version);
        if (command.action === 'resume') assert.equal(revoked, false);
        item.state = command.action === 'pause' ? 'paused' : 'active';
        changes.push('watch:' + command.id + ':' + command.action);
        return item;
      },
    },
    scheduler: { watchChanged(_owner, id, scan) { changes.push('scheduler:' + id + ':' + scan); } },
    outgoing: {
      cancelReview(user, anchor) {
        assert.equal(user, owner);
        assert.ok(anchor);
        changes.push('preview:' + anchor);
        return previews.delete(anchor);
      },
      view() { return outgoing; },
    },
    invitation(user, id) {
      if (user !== owner || id !== sentInvitation.id) return;
      return { title:'周六看展', version:1, state:'finished', canResume:false, outgoingAnchors:['weekend-outgoing'],
        pause() { assert.fail('a submitted invitation cannot pause'); },
        resume() { assert.fail('a submitted invitation cannot resume'); } };
    },
    resolve(user, target) {
      if (user === owner && ((target.kind === matter.kind && target.id === matter.id) ||
        (target.kind === watch.kind && target.id === watch.id)))
        return { target: matter, related: [watch], outgoingAnchors: ['weekend-outgoing'] };
    },
  };
  return { service: createPersonalMatterPause(db, options), restart: () => createPersonalMatterPause(db, options),
    legacy, list, previews, changes, revoke() { revoked = true; list.get(watch.id)!.version++; },
    expire() { expired = true; } };
}

test('only an explicit whole-matter utterance enters the scoped shortcut', () => {
  for (const input of ['这件事先停一下。', '【语音转写】把这次邀约暂停吧', '暂停当前事项', '暂停整个事项']) {
    assert.equal(personalMatterPauseIntent(input), 'pause', input);
  }
  for (const input of ['继续这件事。', '这次邀约恢复', '这件事继续跟进']) {
    assert.equal(personalMatterPauseIntent(input), 'preview', input);
  }
  for (const input of ['别念了', '停止播报', '如果要暂停这件事？', '不要暂停这件事', '「暂停这件事」',
    '暂停这件事，然后给小张发邮件', '暂停周六事项', '暂停所有事项', '这件事暂停了吗']) {
    assert.equal(personalMatterPauseIntent(input), undefined, input);
  }
});

test('pause follows explicit linkage, preserves submissions and leaves a same-title watch untouched', async t => {
  const { service, list, previews, changes } = setup(t);
  assert.equal(service.controlTurn(owner, '这件事先停一下。'), 'select');
  assert.equal(service.controlTurn(owner, '别念了', matter), undefined);
  assert.deepEqual(changes, []);
  const result = await service.controlTurn(owner, '这件事先停一下。', watch);
  assert.ok(result && result !== 'select' && result !== 'empty');
  assert.deepEqual(result.target, matter);
  assert.equal(result.phase, 'paused');
  assert.deepEqual(changes, [
    'preview:weekend-outgoing', 'legacy:pause', 'watch:replies:pause', 'scheduler:replies:false',
  ]);
  assert.equal(list.get(unrelated.id)?.state, 'active');
  assert.deepEqual([...previews], ['other-preview']);
  assert.ok(result.steps.some(step => step.id === 'send:sent' && step.state === 'submitted'));
  assert.ok(result.steps.some(step => step.id === 'send:unconfirmed' && step.state === 'unknown'));
  assert.ok(result.steps.some(step => step.label === '发送核对' && step.state === 'cancelled'));
  assert.ok(!result.steps.some(step => step.id === 'send:unrelated'));
  assert.deepEqual(service.view('other-owner'), []);
});

test('resume requires reviewed current steps and can continue local work after follow-up authorization changes', async t => {
  const { service, list, legacy, revoke, changes, restart } = setup(t);
  const request = { op: 'matterPause', target: matter } as const;
  await service.command(owner, { ...request, action: 'pause' });
  const old = await service.command(owner, { ...request, action: 'preview' });
  const oldTicket = old.review!.ticket;
  assert.equal(old.steps.filter(step => step.state === 'ready').length, 2);
  revoke();
  await assert.rejects(service.command(owner, { ...request, action: 'resume', ticket: oldTicket, steps: ['matter:weekend'] }), /事项已变化/u);
  const afterRestart = restart();
  assert.equal(afterRestart.view(owner)[0]?.phase, 'paused');
  assert.equal(afterRestart.view(owner)[0]?.review, undefined);
  const checked = await afterRestart.command(owner, { ...request, action: 'preview' });
  const ticket = checked.review!.ticket;
  assert.deepEqual(checked.steps.filter(step => step.state === 'ready').map(step => step.id), ['matter:weekend']);
  assert.equal(checked.steps.find(step => step.id === 'watch:replies')?.state, 'authorization');
  await assert.rejects(afterRestart.command(owner, { ...request, action: 'resume', ticket, steps: ['send:unconfirmed'] }), /事项已变化/u);
  const result = await afterRestart.command(owner, { ...request, action: 'resume', ticket, steps: ['matter:weekend'] });
  assert.equal(result.phase, 'partial');
  assert.equal(legacy.phase, 'active');
  assert.equal(list.get(watch.id)?.state, 'paused');
  assert.equal(changes.filter(change => change === 'legacy:resume').length, 1);
  assert.ok(result.steps.some(step => step.id === 'send:unconfirmed' && step.state === 'unknown'));
  await assert.rejects(afterRestart.command(owner, { ...request, action: 'resume', ticket, steps: ['matter:weekend'] }), /事项已变化/u);
});

test('explicitly continuing an authorized matter resumes its linked tasks once without opening a review', async t => {
  const { service, list, legacy, changes } = setup(t, true, false);
  await service.controlTurn(owner, '暂停当前事项', matter);
  const resumed = await service.controlTurn(owner, '【语音转写】继续这件事', matter, () => true);
  assert.ok(resumed && typeof resumed === 'object');
  assert.equal(resumed.phase, 'resumed');
  assert.equal(resumed.review, undefined);
  assert.equal(legacy.phase, 'active');
  assert.equal(list.get(watch.id)?.state, 'active');
  assert.equal(list.get(unrelated.id)?.version, 1);
  assert.deepEqual(changes.filter(change => change.includes(':resume')), ['legacy:resume', 'watch:replies:resume']);
  await assert.rejects(service.controlTurn(owner, '继续这件事', matter) as Promise<unknown>, /事项已变化/u);
});

test('continuing with strict preference, changed authorization or an unknown receipt still shows the current review', async t => {
  for (const scenario of ['strict', 'authorization', 'unknown'] as const) {
    const { service, changes, revoke } = setup(t, scenario !== 'strict', scenario === 'unknown');
    await service.controlTurn(owner, '暂停当前事项', matter);
    if (scenario === 'authorization') revoke();
    const response = await service.controlTurn(owner, '继续这件事', matter);
    assert.ok(response && typeof response === 'object' && response.review, scenario);
    assert.ok(!changes.some(change => change.includes(':resume')), scenario);
    assert.throws(() => service.controlTurn(owner, '继续这件事', matter, () => false), /事项已变化/u);
  }
});

test('keep paused and a fresh preview never reopen a watch already paused on its own', async t => {
  const { service, list } = setup(t);
  list.get(watch.id)!.state = 'paused';
  const request = { op: 'matterPause', target: matter } as const;
  await service.command(owner, { ...request, action: 'pause' });
  const review = await service.command(owner, { ...request, action: 'preview' });
  assert.equal(review.steps.find(step => step.id === 'watch:replies')?.state, 'paused');
  const kept = await service.command(owner, { ...request, action: 'keep' });
  assert.equal(kept.review, undefined);
  await assert.rejects(service.command(owner, { ...request, action: 'resume', ticket: review.review!.ticket,
    steps: ['matter:weekend'] }), /事项已变化/u);
});

test('an in-flight or failed stop returns an honest status and only retries its original scope', async t => {
  const db = store(t);
  let release!: () => void;
  let calls = 0;
  let paused = false;
  const service = new PersonalMatterPause(db, {
    changed() {},
    scope: () => ({ target: matter, related: [], title: '展览', steps: [{
      id: 'matter:weekend', label: '后台整理', state: paused ? 'paused' : 'running', version: 1,
      ...(!paused && { pause: async () => {
        if (++calls === 1) {
          await new Promise<void>(done => { release = done; });
          throw Error('still running');
        }
        paused = true;
      } }),
    }] }),
  });
  const request = { op: 'matterPause', target: matter, action: 'pause' } as const;
  const pending = service.command(owner, request);
  await Promise.resolve();
  assert.equal(service.view(owner)[0]?.phase, 'pausing');
  assert.throws(() => service.command(owner, request), /正在更新/u);
  release();
  assert.equal((await pending).phase, 'partial');
  assert.equal((await service.command(owner, request)).phase, 'paused');
  assert.equal(calls, 2);
});

test('clear invalidates the selected pause anchor and a late result cannot restore it', async t => {
  const db = store(t);
  let finish!: () => void;
  const service = new PersonalMatterPause(db, {
    now: () => 40,
    changed() {},
    scope: () => ({ target: matter, related: [], title: '展览', steps: [{
      id: 'matter:weekend', label: '后台整理', state: 'running', version: 1,
      pause: () => new Promise<void>(done => { finish = done; }),
    }] }),
  });
  const pending = service.command(owner, { op: 'matterPause', action: 'pause', target: matter });
  await Promise.resolve();
  service.clear(owner, { since: 41 });
  assert.equal(service.held(owner, matter), true);
  service.clear(owner, { since: 40, until: 40 });
  assert.equal(service.held(owner, matter), false);
  finish();
  await assert.rejects(pending, /事项已变化/u);
  assert.deepEqual(service.view(owner), []);
});

test('real catalog owner deletion clears pause anchors while a bare database remains usable', async t => {
  const bare = new DatabaseSync(':memory:');
  t.after(() => bare.close());
  const options: ConstructorParameters<typeof PersonalMatterPause>[1] = {
    changed() {},
    scope: () => ({ target: matter, related: [], title: '展览', steps: [{
      id: 'matter:weekend', label: '后台整理', state: 'paused', version: 1, resume: () => {},
    }] }),
  };
  assert.deepEqual(new PersonalMatterPause(bare, options).view(owner), []);
  const db = store(t);
  db.prepare('INSERT INTO sessions VALUES(?)').run(owner);
  const service = new PersonalMatterPause(db, options);
  await service.command(owner, { op: 'matterPause', action: 'preview', target: matter });
  assert.equal(service.held(owner, matter), true);
  db.prepare('DELETE FROM sessions WHERE id=?').run(owner);
  assert.deepEqual(service.view(owner), []);
});

test('the review card presents the actionable steps without showing internal identifiers', async t => {
  const { service, revoke } = setup(t);
  await service.command(owner, { op: 'matterPause', action: 'pause', target: matter });
  revoke();
  const item = await service.command(owner, { op: 'matterPause', action: 'preview', target: matter });
  const text = renderToStaticMarkup(createElement(PersonalMatterPauseCards, {
    view: { matterPauses: [item] } as CompanionView,
    run: async () => { throw Error('unexpected during render'); },
    settings() {},
  }));
  assert.match(text, /周六看展.*待继续/u);
  assert.match(text, /只继续整理/u);
  assert.match(text, /核对权限/u);
  assert.match(text, /保持暂停/u);
  assert.match(text, /结果待核实/u);
  assert.doesNotMatch(text, /weekend|replies|unconfirmed|继续「周六看展」前/u);
});

test('a submitted invitation with no actionable steps never creates a pause receipt', async t => {
  const { service, previews } = setup(t);
  previews.delete('weekend-outgoing');
  const request = { op: 'matterPause', target: sentInvitation } as const;
  await assert.rejects(service.command(owner, { ...request, action: 'pause' }), /当前没有可暂停的步骤/u);
  const reply = await service.controlTurn(owner, '这件事先停一下', sentInvitation);
  assert.equal(reply, 'empty');
  assert.equal(personalMatterPauseSpeech(reply), '当前没有可暂停的步骤。');
  assert.deepEqual(service.view(owner), []);
  assert.equal(service.held(owner, sentInvitation), false);
  await assert.rejects(service.command(owner, { ...request, action: 'preview' }), /事项已变化/u);
  assert.deepEqual([...previews], ['other-preview']);
});

test('cancelling a known linked preview leaves no hold on an already submitted invitation', async t => {
  const { service, previews } = setup(t);
  const result = await service.command(owner, { op: 'matterPause', target: sentInvitation, action: 'pause' });
  assert.equal(result.phase, 'closed');
  assert.ok(result.steps.some(step => step.state === 'submitted'));
  assert.ok(result.steps.some(step => step.state === 'cancelled'));
  assert.equal(personalMatterPauseSpeech(result), '已取消发送核对。');
  assert.deepEqual([...previews], ['other-preview']);
  assert.equal(service.held(owner, sentInvitation), false);
  assert.deepEqual(service.view(owner), []);
});

test('the last held follow-up expiring closes the receipt and invalidates its review', async t => {
  const { service, legacy, expire, restart } = setup(t);
  legacy.phase = 'cancelled';
  legacy.foreground = 'none';
  const request = { op: 'matterPause', target: matter } as const;
  await service.command(owner, { ...request, action: 'pause' });
  const checked = await service.command(owner, { ...request, action: 'preview' });
  assert.deepEqual(checked.steps.filter(step => step.state === 'ready').map(step => step.id), ['watch:replies']);
  expire();
  assert.equal(service.held(owner, watch), false);
  const result = restart().view(owner)[0];
  assert.equal(result.phase, 'closed');
  assert.equal(result.review, undefined);
  assert.equal(result.steps.find(step => step.id === 'watch:replies')?.state, 'expired');
  const text = renderToStaticMarkup(createElement(PersonalMatterPauseCards, {
    view: { matterPauses: [result] } as CompanionView,
    run: async () => { throw Error('unexpected during render'); },
  }));
  assert.match(text, /已到期/u);
  assert.doesNotMatch(text, /核对后继续|保持暂停/u);
  await assert.rejects(service.command(owner, { ...request, action:'resume', ticket:checked.review!.ticket,
    steps:['watch:replies'] }), /事项已变化/u);
  await assert.rejects(service.command(owner, { ...request, action: 'preview', target: watch }), /事项已变化/u);
  await assert.rejects(service.command(owner, { ...request, action: 'pause' }), /当前没有可暂停的步骤/u);
});
