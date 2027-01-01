import { deepEqual, equal, rejects } from 'node:assert/strict';
import test from 'node:test';
import {
  readCompanionMac, type CalendarCoverage, type CompanionMacReader,
} from '../src/pi/companion-sources-mac';
import { personalCalendarSeparator } from '../src/pi/companion-calendar-scope';

const signal = new AbortController().signal;
const check = () => {};
const start = Date.now() + 3_600_000;
const end = start + 3_600_000;

test('the ordinary calendar preview stays capped at twelve rows', async () => {
  const rows = Array.from({ length: 16 }, (_, index) => ({
    id: String(index), title: '事项 ' + index, start: start + index * 60_000, end: end + index * 60_000,
  }));
  const read: CompanionMacReader = async request => {
    equal(request.coverage, undefined);
    return { ok: true, identity: 'calendar-id', rows };
  };
  const preview = await readCompanionMac('calendar', '个人', 'calendar-id', read, signal, check);
  equal(preview.length, 12);
  equal(preview[11].title, '事项 11');
});

test('an empty preview alone never certifies a calendar range', async () => {
  const read: CompanionMacReader = async request => {
    deepEqual(request.coverage, { start, end });
    return { ok: true, identity: 'calendar-id', rows: [] };
  };
  let observed: CalendarCoverage | undefined;
  const preview = await readCompanionMac('calendar', '个人', 'calendar-id', read, signal, check, undefined, {
    start, end, onCoverage: value => { observed = value; },
  });
  deepEqual(preview, []);
  equal(observed, undefined);
});

test('exact calendar completeness is independent of the preview row cap', async () => {
  const busy = Array.from({ length: 16 }, (_, index) => ({
    start: start + index * 60_000, end: start + (index + 1) * 60_000,
  }));
  const read: CompanionMacReader = async request => {
    deepEqual(request.coverage, { start, end });
    return { ok: true, identity: 'calendar-id', rows: [], coverage: { start, end, busy } };
  };
  let observed: CalendarCoverage | undefined;
  await readCompanionMac('calendar', '个人', 'calendar-id', read, signal, check, undefined, {
    start, end, onCoverage: value => { observed = value; },
  });
  deepEqual(observed, { start, end, busy });
});

test('coverage is withheld unless every calendar in the bound pair was checked', async () => {
  const name = ['工作', '私人'].join(personalCalendarSeparator);
  const binding = JSON.stringify(['work', 'home']);
  const read: CompanionMacReader = async request => {
    if (request.kind !== 'calendar') throw Error('unexpected app');
    const identity = request.name === '工作' ? 'work' : 'home';
    const coverage = request.coverage && request.name === '工作' ? { start, end, busy: [] } : undefined;
    return { ok: true, identity, rows: [], coverage };
  };
  let observed: CalendarCoverage | undefined;
  const evidence = { start, end, onCoverage: (value: CalendarCoverage) => { observed = value; } };
  await readCompanionMac('calendar', name, binding, read, signal, check, undefined, evidence);
  equal(observed, undefined);
  await readCompanionMac('calendar', name, binding, read, signal, check, ['工作'], evidence);
  equal(observed, undefined);
  await rejects(readCompanionMac('calendar', name, binding, async request => {
    if (request.kind === 'calendar' && request.name === '私人') return { ok: false, code: 'permission' };
    return read(request, signal);
  }, signal, check, undefined, evidence), /读取权限/u);
  equal(observed, undefined);
});

test('a different interval or malformed event prevents certification', async () => {
  for (const coverage of [
    { start: start + 1, end, busy: [] },
    { start, end, busy: [{ start: start - 1, end }] },
    { start, end, busy: [{ start, end: start }] },
  ]) {
    let called = false;
    const read: CompanionMacReader = async () => ({ ok: true, identity: 'calendar-id', rows: [], coverage });
    await readCompanionMac('calendar', '个人', 'calendar-id', read, signal, check, undefined, {
      start, end, onCoverage: () => { called = true; },
    });
    equal(called, false);
  }
});
