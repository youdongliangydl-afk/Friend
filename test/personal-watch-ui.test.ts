import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { CompanionView, MatterWatch, Preparation } from '../src/pi/companion-contract';
import type { PersonalContinuityView } from '../src/pi/personal-continuity-contract';
import type { Message } from '../src/pi/shared';
import { CompanionMatters, companionMatterCount } from '../src/pi/renderer/CompanionPages';
import { WatchProposal, watchUpdate } from '../src/pi/renderer/PersonalWatch';
import { ChangeHeadline, WatchRevision } from '../src/pi/renderer/WatchResult';
import { visiblePreparations } from '../src/pi/renderer/preparation-gallery';
import { anchoredOnce, watchCards, watchDraft, watchOptions, watchRequest, withWatchCards } from '../src/pi/renderer/personal-watch';

const now = Date.now();
const day = 86_400_000;
const grant = { enabled: true, watch: true, scope: '合成日历', updatedAt: 1 };
const disabled = { enabled: false, scope: '', updatedAt: 1 };
const draft = {
  id: 'draft-id', watchId: 'watch-id', title: '材料清单', body: '合成结果正文', sessionId: 'private-session',
  source: '合成资料', reason: '状态变化', published: now, created: now, version: 2,
  expires: now + day, priority: 'normal', state: 'ready',
} as const satisfies Preparation;
const ordinary: Preparation = { ...draft, watchId: undefined, id: 'normal', title: '周末观影推荐' };
const watch: MatterWatch = {
  id: draft.watchId, version: 3, title: '持续关注材料库存', anchor: 'request-id', state: 'active',
  created: now - 1000, updated: now, deadline: now + day, targets: [{ kind: 'calendar', object: grant.scope }],
  result: { id: 'result', at: now, kind: 'change', summary: '库存不足', evidence: [], drafts: [draft],
    comparison: { current: 17, limit: 13, unit: '套', label: '周五设备需求', details: '调配时间待确认', kind: 'count' } },
};
const view: CompanionView = {
  owner: 'assistant', revision: 1, watches: [watch], used: 60, reserved: 4, resetAt: now + day, busy: false,
  prefs: { welcome: 'complete', name: '', role: '', focus: [], exclude: [], proactive: true, modelId: 'p',
    important: false, urgent: false, sensing: false, suspended: false, autoContext: false, apps: [], monthlyLimit: 100,
    grants: { lark: disabled, files: disabled, browser: disabled, calendar: grant, mail: disabled, work: grant },
    modelGrants: { identity: ['apps', 'chat'] }, shortcut: '', login: false },
  profiles: [{ id: 'p', label: '本次模型', identity: 'identity', active: true }], goals: [], alerts: [], preparations: [ordinary],
};
function forbidden(): never { assert.fail('Merely displaying a proposal, preview or scope must never issue a command'); }

test('only explicit ongoing requests receive a local review, and unknown times cannot silently become a schedule', () => {
  const at = new Date(2026, 11, 30, 10).getTime();
  for (const text of ['帮我查一次大家的回复', '“帮我盯着库存”是什么意思？', '不用持续关注这件事', '能否帮我盯着收件箱',
    '持续关注这个项目', '请帮我盯着报名表，只查一次', '关注录取结果', '创建一个长期目标，每周跟进一次',
    '帮我盯着报价吗？', '帮我盯着报价，假如有变化请告诉我', '帮我盯着变化，每隔两小时核对一次'])
    assert.equal(watchRequest('assistant', text, at), undefined, text);
  const request = watchRequest('assistant', '【语音转写】请帮我盯着库存，到明天 14:08。', at)!;
  assert.equal(request.title, '请帮我盯着库存，到明天 14:08。');
  assert.equal(request.deadline, +new Date(2026, 11, 31, 14, 8));
  assert.equal(watchRequest('assistant', '请帮我持续关注报价，到周六 14:00。', at)?.deadline, +new Date(2027, 0, 2, 14));
  for (const phrase of ['活动开始', '今天 08:00', '明天 25:30', '周末', '周六下午', '今天晚上或明天上午']) {
    const review = watchRequest('assistant', '帮我盯着报价，到' + phrase, at);
    assert.ok(review);
    assert.equal(review.deadline, undefined);
  }
});

test('P09 uses only currently watched objects, honors exclusions, and never turns on proactive work on its own', () => {
  const lark = { ...grant, scope: 'oc_paused\n可用资料\n未选资料', watchOnly: ['oc_paused', '可用资料'], pausedLark: ['chat' as const] };
  const scoped = { ...view, prefs: { ...view.prefs, grants: { ...view.prefs.grants, lark } } };
  assert.deepEqual(watchOptions(scoped), [{ kind: 'lark', object: '可用资料' }, ...watch.targets]);
  assert.deepEqual(watchOptions({ ...scoped, sourceChecks: { lark: { checked: [], failed: [1] } } }), watch.targets);
  const request = { anchor: 'test', owner: view.owner, title: '请帮我持续关注日历变动', created: now, deadline: now + day };
  const draw = (data: CompanionView) => render(h(WatchProposal, { view: data, request, run: forbidden, close: forbidden, once: forbidden }));
  assert.match(draw(view), /持续跟进.*来源.*合成日历.*跟进到.*授权：整理、起草.*允许持续跟进.*修改范围.*仅查这次/s);
  assert.doesNotMatch(draw(view), /我只跟进|仅整理资料和起草|发送、预订、付费|允许跟进到|前会先问你|在线|额度|预算|Work|未选资料|oc_paused/);
  assert.match(draw(scoped), /checkbox.*核对范围/s);
  assert.doesNotMatch(draw(scoped), /允许持续跟进|未选资料|oc_paused/);
  const blocked = draw({ ...view, prefs: { ...view.prefs, proactive: false } });
  assert.match(blocked, /主动工作未开启.*仅查这次/s);
  assert.doesNotMatch(blocked, /允许持续跟进/);
  assert.match(draw({ ...view, used: 96 }), /预算不足/);
  assert.match(draw({ ...view, prefs: { ...view.prefs, modelGrants: {} } }), /待授权 · 对话与应用/);
});

test('main conversation merges only authorized matter changes and stable one-shot cards without touching host messages', () => {
  const once: PersonalContinuityView = { id: 'proposal', token: 'private-token', matterId: 'matter', project: '资料',
    title: '周末核对', at: now + 2000, createdAt: now - 100, expiresAt: now + 5000, sources: [], status: 'proposed', comparisons: [] };
  const plans = [once, { ...once, id: 'legacy', createdAt: undefined }, { ...once, id: 'periodic', repeatMinutes: 15 }];
  assert.deepEqual(plans.map(anchoredOnce), [true, false, false]);
  const cards = watchCards(view, plans, watchRequest('other', '帮我盯着其他事'));
  const raw: Message[] = [{ role: 'user', at: now - 500, id: 'user', text: '合成消息' }];
  const chat = withWatchCards(raw, cards);
  assert.deepEqual(chat.map(m => m.id), ['watch-request-id', 'user', 'personal-once-proposal', 'watch-result-watch-id']);
  assert.equal(raw.length, 1);
  assert.doesNotMatch(JSON.stringify(chat), /private-token|其他事|周末观影推荐|合成结果正文/);
  assert.deepEqual(visiblePreparations([ordinary, draft], now), [ordinary]);
  const refresh = { ...watch, result: { ...watch.result!, summary: '同一事项有了更新', at: now + 1500 } };
  assert.deepEqual([...watchCards({ ...view, watches: [refresh] }, [{ ...once, status: 'scheduled', token: 'new' }]).keys()], [...cards.keys()]);
  refresh.result.dismissed = true;
  assert.deepEqual([...watchCards({ ...view, watches: [refresh] }).keys()], ['watch-request-id']);
});

test('P10 presents the actual gap once, uses a bounded chart, and avoids seat assumptions for other quantities', () => {
  const result = watch.result!;
  const draw = (current: number, limit: number) => render(h(ChangeHeadline,
    { result: { ...result, comparison: { ...result.comparison!, current, limit } } }));
  const text = draw(17, 13);
  assert.match(text, /超出 <b>4<\/b> 套.*当前 17，上限 13/);
  assert.doesNotMatch(text, /库存不足|座位|场地/);
  assert.equal(text.match(/data-excess="true"/gu)?.length, 4);
  assert.equal(text.match(/viewBox="0 0 13 15"/gu)?.length, 17);
  assert.match(draw(1000000, 400000), /watch-chart/);
  for (const [current, limit] of [[10, 10], [1, -1], [NaN, 5], [1.6, 1]])
    assert.doesNotMatch(draw(current, limit), /watch-chart|watch-units|超出/);
});

test('P11 verifies exact version and owner before editing, and P16 groups archives with only the original matter', () => {
  const ref = { owner: view.owner, id: draft.id, watchId: watch.id, version: draft.version, title: draft.title };
  assert.equal(watchDraft(view, ref), draft);
  for (const invalid of [{ owner: 'other' }, { id: 'other' }, { watchId: 'other' }, { version: 1 }])
    assert.equal(watchDraft(view, { ...ref, ...invalid }), undefined);
  assert.equal(watchDraft(view, ref, draft.expires), undefined);
  assert.equal(watchDraft({ ...view, watches: [{ ...watch, result: { ...watch.result!, dismissed: true } }] }, ref), undefined);
  const draw = (text: string) => render(h(WatchRevision,
    { view, run: forbidden, edit: { ...ref, text: '换个格式' }, text, close: forbidden, back: forbidden }));
  assert.match(draw('换个格式'), /确认修改/);
  assert.doesNotMatch(draw('换个格式，补充标题'), /确认修改/);
  const active = { ...watch, state: 'paused' as const, reason: '本机离线', lastChecked: now,
    archived: [{ ...draft, version: 1, title: '上一版清单', state: 'adopted' as const }] };
  const next = { ...view, watches: [active] };
  assert.equal(companionMatterCount(next, '上一版清单'), 1);
  assert.match(render(h(CompanionMatters, { view: next, run: forbidden, onChat: forbidden, onSettings: forbidden,
    focusedId: watch.id })), /本机离线.*最后核对时间.*范围.*合成日历.*期限.*授权.*整理、起草.*核对后继续.*修改范围.*结束跟进.*剩余 36%.*查看用量.*上一版清单/s);
  assert.deepEqual(watchUpdate(active, 'resume'), { op: 'watchUpdate', id: watch.id, version: watch.version, action: 'resume' });
});
