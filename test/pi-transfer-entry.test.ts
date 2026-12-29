import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { assertTransferPair } from '../src/pi/work-transfer-policy';
import type { Session, View } from '../src/pi/shared';
import { contextReadings } from '../src/pi/renderer/ContextDetails';

const source: Session = {
  id: 'source', kind: 'chat', title: '活动报名', workspace: '/projects/original',
  model: 'example', created: 1, updated: 2, pinned: false, archived: false, status: 'idle', permission: 'ask',
};
const target = { ...source, id: 'target', workspace: '/projects/other' };
const data = '/private/example/Friend';
const moved = { ...source, previousWorkspace: '/projects/other' };
const styles = registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
  },
});
const { PendingRequests } = await import('../src/pi/renderer/Conversation');
const { WorkUsage } = await import('../src/pi/renderer/WorkUsage');
const { ContextUsage } = await import('../src/pi/renderer/ContextUsage');
styles.deregister();

test('drag requires two current ordinary Work projects, not an arbitrary folder or a private task', () => {
  assert.doesNotThrow(() => assertTransferPair(source, target.workspace, [source,target], data));
  assert.throws(() => assertTransferPair(source, target.workspace, [source], data));
  assert.throws(() => assertTransferPair(source, null, [source,target], data));
  for (const change of [
    { kind: 'task' as const }, { kind: 'assistant' as const }, { taskId: 'desk' }, { isChild: true },
    { privateAssignmentHistory: true as const }, { detachedAssignment: true as const }, { temporary: true },
    { takeover: true }, { reclaimedFork: true as const }, { parentId:'source' }, { managed: true }, { delegationRoot: '/another' }, { archived: true },
    { projectDiagnosis: true as const },
  ]) {
    assert.throws(() => assertTransferPair({ ...source, ...change }, target.workspace, [source,target], data));
    assert.throws(() => assertTransferPair(source, target.workspace, [source,{ ...target, ...change }], data));
  }
  assert.throws(() => assertTransferPair({ ...source, parentId: 'origin' }, target.workspace, [source,target], data));
});

test('cross-project drag refuses overlaps, app profiles, assistant folders and implicit temporary roots', () => {
  for (const workspace of [data, data + '/workspaces/temp', data + ' Projects/a/个人助理',
    '/private/example', '/', '/projects', source.workspace, source.workspace + '/sub', 'relative']) {
    assert.throws(() => assertTransferPair(source, workspace, [source,{ ...target, workspace }], data));
    assert.throws(() => assertTransferPair({ ...source, workspace }, source.workspace, [source,target], data));
  }
  const neighbor = source.workspace + '-old';
  assert.doesNotThrow(() => assertTransferPair(source, neighbor, [{ ...target, workspace: neighbor }], data));
});

test('old project write must show its actual destination and never offer blanket approval', () => {
  for (const tool of ['write', 'edit']) {
    const request = { kind:'approval', id:'pending', tool, risk:'write', title:'写入原项目「other」',
      target:'/projects/other/data.txt', before:'a', after:'b', detail:'核对内容' } as const;
    const view: View = { session:moved, pending:[{ ...request, previousProject: true }],
      queue:[], tools:[], messages:[], delta:'' };
    const render = () => renderToStaticMarkup(createElement(PendingRequests, { view, act:async () => ({}) }));
    const old = render();
    assert.match(old,/other.*批准本次/s);
    assert.doesNotMatch(old,/其他授权|始终允许/);
    view.pending=[{ ...request, title:'写入 data.txt',target:source.workspace + '/data.txt' }];
    assert.doesNotMatch(render(),/其他授权|始终允许/);
    if (tool === 'write') {
      view.pending=[{ ...request, title:'创建 data.txt', before:undefined, target:source.workspace + '/data.txt' }];
      assert.match(render(),/其他授权/);
    }
  }
});

test('ring fixes one decimal while the Work footer preserves its compact extremes and missing state', () => {
  for (const [read, input, center, compact] of [
    [497, 1000, '49.7', '49.7%'],
    [0, 1000, '0.0', '0%'],
    [1, 10000, '0.0', '<0.1%'],
    [9999, 10000, '100.0', '>99.9%'],
    [100, 100, '100.0', '100%'],
    [0, 0, '—', undefined],
    [120, 100, '—', undefined],
  ] as const) {
    const view: View = {
      session: source, pending: [], queue: [], tools: [], messages: [], delta: '',
      contextUsage: { cache: { read, input, samples: 1, missing: 0 } },
      // Session-wide metrics include auxiliary usage. They are never a fallback for the main model.
      metrics: { cacheHitPercent: 98, contextPercent: 64 },
    };
    const expected = center === '—' ? '未知' : center + '%';
    assert.equal(contextReadings(view.contextUsage).hit, expected);
    const ring = renderToStaticMarkup(createElement(ContextUsage, { view }));
    const footer = renderToStaticMarkup(createElement(WorkUsage, { view }));
    assert.ok(ring.includes('aria-label="上下文窗口 未知，缓存命中率 ' + expected + '"'));
    assert.equal(ring.replace(/<[^>]+>/g, ''), center);
    if (!compact) assert.doesNotMatch(footer, /缓存命中/);
    else assert.ok(footer.includes('缓存命中 ' + compact.replace('<', '&lt;').replace('>', '&gt;')));
  }
});
