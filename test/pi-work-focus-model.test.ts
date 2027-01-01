import assert from 'node:assert/strict';
import test from 'node:test';
import type { Message, View } from '../src/pi/shared';
import {
  focusReceipt,
  locationSource,
  focusLines,
  dictatedLocation,
} from '../src/pi/renderer/work-focus-model';
import { workReceiptTracker } from '../src/pi/renderer/useWorkCall';
import { checkEvidence } from '../src/pi/renderer/work-issue-model';
import { changeTurns } from '../src/pi/renderer/workbench-diff-model';

const user: Message = { id: 'user', role: 'user', at: 1, text: 'review' };
const text = Array.from({ length: 15 }, (_, i) => 'value ' + i).join('\n');
const edit: Message = {
  id: 'file',
  role: 'tool',
  tool: 'edit',
  at: 2,
  text: 'ok',
  outcome: 'ok',
  applied: true,
  before: 'original',
  after: text,
  beforeHash: 'previous',
  afterHash: 'version',
  hash: 'version',
  file: 'ui/page.html',
};
const failed: Message = {
  id: 'run',
  role: 'tool',
  tool: 'run_tests',
  error: true,
  outcome: 'error',
  at: 3,
  text: 'FAIL ui/page.html:9',
};
const point = { path: 'ui/page.html', line: 9, test: false };
const disk = { path: point.path, hash: 'version', text };
function view(...messages: Message[]): View {
  return {
    session: {
      id: 'session',
      workspace: '/root',
      kind: 'chat',
      title: 'demo',
      profileId: 'profile',
      model: 'test',
      permission: 'ask',
      created: 1,
      updated: 2,
      pinned: false,
      archived: false,
      status: 'idle',
    },
    messages,
    pending: [],
    queue: [],
    delta: '',
    tools: [],
  };
}
test('a real turn groups one complete edit, never a proposal or competing write', () => {
  const group = (...messages: Message[]) => focusReceipt(changeTurns([user, ...messages])[0]);
  assert.equal(group(edit), edit);
  assert.equal(group(edit, { ...edit, id: 'next' }), undefined);
  assert.equal(group(edit, { ...edit, id: 'pending', applied: false }), undefined);
  assert.equal(focusReceipt(changeTurns([edit])[0]), undefined);
  for (const patch of [
    { hash: 'other' },
    { truncated: true },
    { priorWorkspace: true },
    { after: undefined },
    { running: true },
    { error: true },
  ]) {
    assert.equal(group({ ...edit, ...patch }), undefined);
  }
});
test('line context stays bound to the exact tested file and hash', () => {
  const source = locationSource(view(user, edit, failed), failed, point);
  assert(source);
  assert.deepEqual(
    focusLines(source, disk)?.map((l) => l.line),
    [6, 7, 8, 9, 10, 11],
  );
  assert.equal(focusLines({ ...source, line: 16 }, disk), undefined);
  for (const patch of [
    { path: 'archive/page.html' },
    { text: 'replaced' },
    { hash: 'other' },
    { hash: undefined },
  ]) {
    assert.equal(focusLines(source, { ...disk, ...patch }), undefined);
  }
});
test('no read target for an older run, a changed workspace, or invented location', () => {
  for (const messages of [
    [failed],
    [edit, failed, { ...edit, id: 'later' }],
    [edit, failed, { ...failed, id: 'retry' }],
    [{ ...edit, priorWorkspace: true }, failed],
    [edit, { ...failed, id: 'step', tool: 'run_shell' }, failed],
    [{ ...edit, truncated: true }, failed],
  ])
    assert.equal(locationSource(view(...messages), failed, point), undefined);
  const current = view(edit, failed);
  for (const patch of [{ path: '../page.html' }, { path: 'page.html' }, { line: 7 }, { line: undefined }]) {
    assert.equal(locationSource(current, failed, { ...point, ...patch }), undefined);
  }
});
test('ambiguous speech or multiple candidate locations leave the choice to the user', () => {
  const code = {view:'code'} as const;
  assert.equal(dictatedLocation(code, [point]), point);
  assert.equal(dictatedLocation({view:'choose'}, [point]), undefined);
  assert.equal(dictatedLocation({view:'region'}, [point]), undefined);
  assert.equal(dictatedLocation({...code,line:2}, [point]), undefined);
  assert.equal(dictatedLocation({...code,path:'src/form.ts'}, [point]), undefined);
  assert.equal(dictatedLocation({...code,line:point.line,path:point.path}, [point]),point);
  assert.equal(dictatedLocation(code, [point, { ...point, line: 10 }]), undefined);
  assert.equal(dictatedLocation(code, []), undefined);
});
test('a viewport refers only to a path and line from that diagnostic', () => {
  const region = { viewport: { width: 420, height: 740 }, rect: { x: 56, y: 34, width: 32, height: 32 } };
  const run = (props: object) => {
    const row = { ...failed, text: JSON.stringify({ ...region, ...props }) + '\n' + failed.text };
    return checkEvidence(view(edit, row), row);
  };
  assert.equal(run({}).regionLocation, undefined);
  assert.equal(run({ file: point.path, line: { toString: null } }).regionLocation?.line, undefined);
  assert.deepEqual(run({ file: point.path, line: 9 }).regionLocation, point);
});

function delivery(turnId: string, requestId: string, status: 'queued' | 'received' | 'unknown') {
  return { type: 'receipt' as const, sessionId: 'session', callId: 'call', turnId, requestId, status };
}

test('the current submission alone can progress from queued to received, without duplicates', () => {
  const live = workReceiptTracker();
  live.submit('one', 'adjust');
  assert(live.accept(delivery('one', 'original', 'queued'))?.visible);
  assert.equal(live.accept(delivery('one', 'substitute', 'received')), undefined);
  assert.equal(live.accept(delivery('other', 'original', 'received')), undefined);
  assert(live.accept(delivery('one', 'original', 'received'))?.visible);
  assert.equal(live.accept(delivery('one', 'original', 'received')), undefined);
  assert.equal(live.accept(delivery('one', 'original', 'queued')), undefined);
});

test('a new utterance or local lookup retires success even before an old receipt first arrives', () => {
  const live = workReceiptTracker();
  live.submit('one', 'adjust');
  live.retire(true);
  assert.equal(live.accept(delivery('one', 'original', 'queued')), undefined);
  assert.equal(live.accept(delivery('one', 'original', 'received')), undefined);
  assert.equal(live.accept(delivery('unbound', 'other', 'received')), undefined);
  assert(live.accept(delivery('question', 'read-only', 'queued'))?.visible);
  live.retire();
  assert.equal(live.accept(delivery('question', 'read-only', 'received')), undefined);
});

test('older delivery uncertainty keeps its own attribution without disturbing another turn', () => {
  const live = workReceiptTracker();
  live.submit('one', 'first adjustment');
  live.accept(delivery('one', 'original', 'queued'));
  live.retire(true);
  live.submit('two', 'newer adjustment');
  const issue = live.accept(delivery('one', 'original', 'unknown'));
  assert.deepEqual(issue, {
    visible: false,
    issue: { turnId: 'one', requestId: 'original', excerpt: 'first adjustment' },
  });
  assert.equal(live.accept(delivery('one', 'original', 'unknown')), undefined);
  assert.equal(live.accept(delivery('one', 'original', 'received')), undefined);
  assert(live.accept(delivery('two', 'new', 'received'))?.visible);
});
