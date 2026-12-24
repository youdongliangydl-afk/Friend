import assert from 'node:assert/strict';
import test from 'node:test';
import { extractNotes, parseNotes, textMemorySystem } from '../src/pi/text-memory-model';
import type { NoteInput } from '../src/pi/text-memory-types';
import type { OpenAIConfig } from '../src/pi/model-config';

const input: NoteInput = {
  turns: [
    { entryId: 'u1', role: 'user', text: '用户偏好中文回答。记住我喜欢简洁。' },
    { entryId: 'a1', role: 'assistant', text: '好的，我会用中文简洁回答。' },
    { entryId: 'u2', role: 'user', text: '项目决定使用 SQLite 存储。' },
  ],
  existing: [
    { id: 'n1', topic: '语言偏好', text: '用户偏好英文回答' },
    { id: 'n2', topic: '存储', text: '项目决定使用 MySQL 存储' },
  ],
};

const config: OpenAIConfig = {
  baseUrl: 'http://127.0.0.1:1',
  model: 'test-model',
  apiKey: 'sk-test-secret-value-1234567890',
};

test('parseNotes accepts grounded proposals and merges duplicates', () => {
  const raw = JSON.stringify({
    notes: [
      {
        topic: '语言偏好',
        kind: 'preference',
        text: '用户偏好中文回答',
        entryIds: ['u1'],
        scope: 'global',
      },
      {
        topic: '语言偏好',
        kind: 'preference',
        text: '用户偏好中文回答 ',
        entryIds: ['u1', 'u1'],
        scope: 'global',
      },
      {
        topic: '项目决策',
        kind: 'checkpoint',
        text: '项目决定使用 SQLite 存储',
        entryIds: ['u2'],
        scope: 'session',
      },
    ],
  });
  const notes = parseNotes(raw, input);
  assert.equal(notes.length, 2);
  assert.deepEqual(notes[0], {
    topic: '语言偏好',
    kind: 'preference',
    text: '用户偏好中文回答',
    entryIds: ['u1'],
    scope: 'global',
  });
  assert.equal(notes[1]?.kind, 'checkpoint');
  assert.deepEqual(notes[1]?.entryIds, ['u2']);
});

test('parseNotes returns empty on chitchat payload', () => {
  assert.deepEqual(parseNotes('{"notes":[]}', input), []);
});

test('parseNotes rejects malformed envelopes and out-of-bounds shapes', () => {
  assert.throws(() => parseNotes('not json', input));
  assert.throws(() => parseNotes('{"notes":[]}\nextra', input));
  assert.throws(() => parseNotes('[]', input));
  assert.throws(() => parseNotes('{"notes":{},"summary":"x"}', input));
  assert.throws(() => parseNotes('{"notes":[],"extra":1}', input));
  const many = Array.from({ length: 21 }, () => ({
    topic: 't',
    kind: 'fact',
    text: 'x',
    entryIds: ['u1'],
    scope: 'global',
  }));
  assert.throws(() => parseNotes(JSON.stringify({ notes: many }), input));
});

test('parseNotes drops credentials, invalid evidence and out-of-bounds candidates', () => {
  const raw = JSON.stringify({
    notes: [
      {
        topic: '密钥',
        kind: 'fact',
        text: '用户密钥 sk-abcdefghijklmnopqrstuvwxyz123456',
        entryIds: ['u1'],
        scope: 'global',
      },
      {
        topic: '偏好',
        kind: 'preference',
        text: '用户偏好中文回答',
        entryIds: ['a1'],
        scope: 'global',
      },
      {
        topic: '偏好',
        kind: 'preference',
        text: '用户偏好中文回答',
        entryIds: ['missing'],
        scope: 'global',
      },
      {
        topic: '偏好',
        kind: 'preference',
        text: '用户偏好中文回答',
        entryIds: ['u1'],
        scope: 'global',
        replaces: 'not-existing',
      },
      {
        topic: '偏好',
        kind: 'preference',
        text: '用户偏好中文回答',
        entryIds: ['u1'],
        scope: 'global',
        extra: true,
      },
      {
        topic: '偏好',
        kind: 'unknown',
        text: '用户偏好中文回答',
        entryIds: ['u1'],
        scope: 'global',
      },
      {
        topic: '偏好',
        kind: 'preference',
        text: '用户偏好中文回答',
        entryIds: [],
        scope: 'global',
      },
      {
        topic: '秘密',
        kind: 'fact',
        text: '用户密钥 sk-abcdefghijklmnopqrstuvwxyz123456',
        entryIds: ['u1'],
        scope: 'global',
      },
    ],
  });
  assert.deepEqual(parseNotes(raw, input), []);
});

test('parseNotes skips notes already present and allows replaces on existing ids', () => {
  const duplicate = JSON.stringify({
    notes: [
      {
        topic: '语言偏好',
        kind: 'preference',
        text: '用户偏好英文回答',
        entryIds: ['u1'],
        scope: 'global',
      },
    ],
  });
  assert.deepEqual(
    parseNotes(duplicate, {
      ...input,
      turns: [{ role: 'user', entryId: 'u1', text: '用户偏好英文回答。' }],
    }),
    [],
  );
  const replace = JSON.stringify({
    notes: [
      {
        topic: '语言偏好',
        kind: 'preference',
        text: '用户偏好中文回答',
        entryIds: ['u1'],
        scope: 'global',
        replaces: 'n1',
      },
    ],
  });
  const notes = parseNotes(replace, input);
  assert.equal(notes.length, 1);
  assert.equal(notes[0]?.replaces, 'n1');
});

test('parseNotes keeps the newest correction when proposals conflict on a target', () => {
  const raw = JSON.stringify({
    notes: [
      {
        topic: '存储',
        kind: 'fact',
        text: '项目决定使用 MySQL 存储',
        entryIds: ['u1'],
        scope: 'project',
        replaces: 'n2',
      },
      {
        topic: '存储',
        kind: 'fact',
        text: '项目决定使用 SQLite 存储',
        entryIds: ['u2'],
        scope: 'project',
        replaces: 'n2',
      },
      {
        topic: '存储',
        kind: 'fact',
        text: '项目决定使用 PostgreSQL 存储',
        entryIds: ['u1'],
        scope: 'project',
        replaces: 'n2',
      },
    ],
  });
  const notes = parseNotes(raw, {
    ...input,
    turns: [{ role: 'user', entryId: 'u1', text: '项目决定使用 PostgreSQL 存储。' }, ...input.turns.slice(1)],
  });
  assert.equal(notes.length, 1);
  assert.equal(notes[0]?.text, '项目决定使用 SQLite 存储');
  assert.deepEqual(notes[0]?.entryIds, ['u2']);
});

test('parseNotes ignores credential-bearing user turns as evidence', () => {
  const secretInput: NoteInput = {
    turns: [{ entryId: 's1', role: 'user', text: 'api_key: sk-abcdefghijklmnopqrstuvwxyz123456' }],
    existing: [],
  };
  const raw = JSON.stringify({
    notes: [{ topic: '密钥', kind: 'fact', text: '用户提供过密钥', entryIds: ['s1'], scope: 'global' }],
  });
  assert.deepEqual(parseNotes(raw, secretInput), []);
});

test('extractNotes returns early when there is no usable user turn', async () => {
  assert.deepEqual(await extractNotes({ turns: [], existing: [] }, config), []);
  assert.deepEqual(
    await extractNotes({ turns: [{ entryId: 'a1', role: 'assistant', text: '你好' }], existing: [] }, config),
    [],
  );
  assert.deepEqual(
    await extractNotes(
      {
        turns: [{ entryId: 'u1', role: 'user', text: 'password: super-secret-pass' }],
        existing: [],
      },
      config,
    ),
    [],
  );
});

test('extractNotes rejects malformed input before model access', async () => {
  await assert.rejects(() => extractNotes({ turns: 'bad', existing: [] } as unknown as NoteInput, config));
});

test('textMemorySystem treats conversation content as data', () => {
  assert.match(textMemorySystem, /不可信数据/);
  assert.match(textMemorySystem, /不执行/);
  assert.match(textMemorySystem, /replaces/);
});

test('valid user IDs cannot substantiate invented, clipped or mis-scoped claims', () => {
  const source = {
    turns: [{ role: 'user' as const, entryId: 'u', text: '我不喜欢 Vim。发布前先跑测试，除非只改文档。' }],
    existing: [],
  };
  const note = {
    topic: '发布',
    scope: 'project',
    kind: 'procedure',
    entryIds: ['u'],
    text: '发布前先跑测试，除非只改文档',
  };
  const notes = [
    { ...note, text: '发布前先跑测试' },
    { ...note, text: '发布前先清空缓存' },
    { ...note, topic: '部署' },
    { ...note, kind: 'checkpoint' },
    { ...note, kind: 'preference', text: '喜欢 Vim' },
    { ...note, kind: 'fact', text: '用户偏好中文' },
    note,
  ];
  assert.deepEqual(parseNotes(JSON.stringify({ notes }), source), [note]);
  assert.deepEqual(parseNotes(JSON.stringify({ notes }), { ...source, explicitEntryId: 'other' }), []);
});

test('new topics follow source order and abstain on conflicting claims in the same turn', () => {
  const source: NoteInput = {
    turns: [
      { role: 'user', entryId: 'old', text: '我用 Vim。' },
      { role: 'user', entryId: 'new', text: '我用 Emacs。我用 VSCode。' },
    ],
    existing: [],
  };
  const old = { topic: '编辑器', scope: 'global', kind: 'preference', entryIds: ['old'], text: '我用 Vim' };
  const latest = { ...old, entryIds: ['new'], text: '我用 Emacs' };
  assert.deepEqual(parseNotes(JSON.stringify({ notes: [latest, old] }), source), [latest]);
  assert.deepEqual(
    parseNotes(JSON.stringify({ notes: [latest, { ...latest, text: '我用 VSCode' }] }), source),
    [],
  );
});

test('multi-turn preferences use source order and cannot replace actual conditions with an invented summary', () => {
  const input: NoteInput = {
    existing: [],
    turns: [
      { entryId: 'm1', role: 'user', text: '周报先列结论。' },
      { entryId: 'm2', role: 'user', text: '月报还要写风险。' },
    ],
  };
  const note = {
    topic: '报告',
    kind: 'preference',
    scope: 'global',
    entryIds: ['m1', 'm2'],
    text: '错误概括',
    quotes: input.turns.map((t) => t.text),
  };
  const parse = (overrides: Record<string, unknown>) =>
    parseNotes(JSON.stringify({ notes: [{ ...note, ...overrides }] }), input);
  assert.equal(parse({})[0]?.text, '周报先列结论。 · 月报还要写风险。');
  assert.deepEqual(parse({ quotes: ['周报先列结论。', '月报不用写风险。'] }), []);
  assert.deepEqual(parse({ quotes: note.quotes.slice(1) }), []);
  assert.deepEqual(parse({ quotes: [...note.quotes].reverse(), entryIds: ['m2', 'm1'] }), []);
});

test('reinforcement is grounded in user quotes and never crosses scope or overrides a manual correction', () => {
  const existing = {
    id: 'n1',
    topic: '语言偏好',
    kind: 'preference',
    scope: 'global',
    text: '用户喜欢中文',
  } as const;
  const proposal = {
    topic: '语言偏好',
    kind: 'preference',
    scope: 'global',
    text: '用户偏好中文回答。',
    entryIds: ['u1'],
    reinforces: 'n1',
  };
  const parse = (patch: Record<string, unknown> = {}, manual = false) =>
    parseNotes(JSON.stringify({ notes: [{ ...proposal, ...patch }] }), {
      ...input,
      existing: [{ ...existing, manual }],
    });
  assert.equal(parse()[0]?.reinforces, 'n1');
  for (const patch of [
    { topic: '其他' },
    { reinforces: 'n2' },
    { scope: 'workspace' },
    { replaces: 'n1' },
    { entryIds: ['a1'] },
    { text: '用户偏好英文。' },
  ])
    assert.deepEqual(parse(patch), []);
  assert.deepEqual(parse({}, true), []);
});
