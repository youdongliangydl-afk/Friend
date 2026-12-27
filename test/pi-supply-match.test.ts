import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  matchSupply,
  supplyPairs,
} from '../src/pi/renderer/personal-supply';

type PersonalDecision = Parameters<typeof matchSupply>[0][number];

function makeDecision(
  overrides: Partial<PersonalDecision> = {},
): PersonalDecision {
  return {
    id: 'decision',
    token: 'token',
    title: 'Missing material',
    detail: '',
    choices: [],
    kind: 'missing',
    paths: ['/project/report.txt'],
    state: 'pending',
    canCheck: true,
    ...overrides,
  };
}

function pairKeys(pairs: ReturnType<typeof supplyPairs>): string[] {
  return (pairs ?? [])
    .map(({ source, target }) => `${source}\0${target}`)
    .sort();
}

test('supplyPairs matches absolute basenames regardless of order and NFC form', () => {
  const decomposedTarget = '/project/cafe\u0301.txt';
  const notesTarget = '/project/notes.txt';
  const composedSource = '/downloads/caf\u00e9.txt';
  const notesSource = '/downloads/notes.txt';

  const pairs = supplyPairs(
    makeDecision({ paths: [decomposedTarget, notesTarget] }),
    [notesSource, composedSource],
  );

  assert.deepEqual(pairKeys(pairs), pairKeys([
    { source: composedSource, target: decomposedTarget },
    { source: notesSource, target: notesTarget },
  ]));
});

test('supplyPairs requires absolute paths and a source for every target', () => {
  const decision = makeDecision({
    paths: ['/project/a.txt', '/project/b.txt'],
  });

  assert.equal(supplyPairs(decision, ['/incoming/a.txt']), undefined);
  assert.equal(
    supplyPairs(decision, ['/incoming/a.txt', 'b.txt']),
    undefined,
  );
  assert.equal(
    supplyPairs(
      makeDecision({ paths: ['relative/a.txt'] }),
      ['/incoming/a.txt','/incoming/extra.txt'],
    ),
    undefined,
  );
});

test('supplyPairs rejects non-pending, and non-missing decisions', () => {
  const invalidDecisions = [
    makeDecision({ state: 'submitting' }),
    makeDecision({ state: 'uncertain' }),
    makeDecision({ kind: 'project' }),
    makeDecision({ kind: 'conflict' }),
  ];

  for (const decision of invalidDecisions) {
    assert.equal(supplyPairs(decision, ['/incoming/report.txt']), undefined);
  }
});

test('matchSupply returns only fully supplied actionable decisions', () => {
  const valid = makeDecision({
    id: 'valid',
    paths: ['/project/a.txt', '/project/b.txt'],
  });
  const candidates = [
    valid,
    makeDecision({
      id: 'incomplete',
      paths: ['/project/a.txt', '/project/missing.txt'],
    }),
    makeDecision({ id: 'stale', paths: ['/other/a.txt'], updated: true }),
    makeDecision({ id: 'submitting', paths: ['/other/a.txt'], state: 'submitting' }),
    makeDecision({ id: 'project', paths: ['/other/a.txt'], kind: 'project' }),
  ];
  const attachments = ['/incoming/b.txt', '/incoming/a.txt'];

  assert.deepEqual(
    matchSupply(candidates, attachments).map(({ id }) => id),
    ['valid'],
  );
});

test('matchSupply keeps all ambiguous candidates and narrows them by matter', () => {
  const first = makeDecision({
    id: 'first',
    matterId: 'matter-a',
    paths: ['/project-a/report.txt'],
  });
  const second = makeDecision({
    id: 'second',
    matterId: 'matter-b',
    paths: ['/project-b/report.txt'],
  });
  const attachments = ['/incoming/report.txt'];

  assert.deepEqual(
    matchSupply([second, first], attachments).map(({ id }) => id).sort(),
    ['first', 'second'],
  );
  assert.deepEqual(
    matchSupply([first, second], attachments, 'matter-a').map(({ id }) => id),
    ['first'],
  );
  assert.deepEqual(matchSupply([first, second], attachments, 'unknown'), []);
});

test('the latest pending token still works after siblings join, duplicate names and extras never auto-submit', () => {
  const decision = makeDecision({updated:true, paths:['a/report.txt']});
  assert.equal(matchSupply([decision],['/new/report.txt']).length,1);
  assert.equal(matchSupply([decision],['/new/report.txt','/extra.md']).length,0);
  const same = makeDecision({paths:['a/report.txt','b/report.txt']});
  assert.equal(matchSupply([same],['/new/report.txt','/old/report.txt']).length,0);
});
