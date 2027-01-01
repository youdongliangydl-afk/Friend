import type { SourceSample } from './companion-contract';
import { callSourceProcess, sourceDigest, sourceRecord, sourceText, sourceTime, type CheckSource } from './companion-sources-process';
import { calendarNames } from './companion-calendar-scope';
import { mailTarget } from './companion-sources-scope';
import { outgoingEmail } from './companion-outgoing-contract';

// Never infer an address from a subject, a display name, or a forwarded body.
const senders=new WeakMap<SourceSample,{object:string;sender:string;body:string;direct:true}>();
export const mailReplyAuthor=(sample:SourceSample)=>senders.get(sample);
function singleSender(raw:unknown) {
  if (typeof raw!=='string'||raw.length>=180||/[\p{Cc}\p{Cf}]/u.test(raw)) return;
  const text=raw.trim();
  return outgoingEmail(text)??outgoingEmail(/^[^<>@,;:]*<([^<>]+)>$/u.exec(text)?.[1]);
}

type MacTarget = { kind: 'calendar'; name: string } | { kind: 'mail'; account: string; mailboxes: string[] };
export type CalendarRange = { start: number; end: number };
export type CalendarCoverage = CalendarRange & { busy: CalendarRange[] };
export type CalendarEvidenceRequest = CalendarRange & {
  onCoverage: (coverage: CalendarCoverage) => void;
};
type MacRequest = MacTarget & { expected?: string; coverage?: CalendarRange };
export type CompanionMacReader = (request: MacRequest, signal: AbortSignal) => Promise<unknown>;

const calendarPermission = '当前客户端没有 macOS 日历读取权限，请检查系统设置的「隐私与安全性 → 日历」。';
const mailPermission = '当前客户端没有访问 Apple Mail 的自动化权限，请检查系统设置的「隐私与安全性 → 自动化」。';
const calendarMissing = '找不到这个日历，或存在同名日历。请核对 macOS 日历中的唯一名称。';
const mailboxMissing = '找不到这个账户或邮箱，或存在同名项目。请核对 Apple Mail 中的账户和邮箱路径。';

export const companionMailPermissionScript = `function mailPermissionStatus(eventClass, eventId) {
  ObjC.import('Foundation');
  ObjC.import('CoreServices');
  // The descriptor owns a const AEDesc*. JXA's CoreServices signature rejects
  // that Ref unless the read-only native call accepts the same address as void*.
  ObjC.bindFunction('AEDeterminePermissionToAutomateTarget', ['int', ['void*', 'unsigned int', 'unsigned int', 'bool']]);
  var descriptor = $.NSAppleEventDescriptor.descriptorWithBundleIdentifier('com.apple.mail');
  return Number($.AEDeterminePermissionToAutomateTarget(descriptor.aeDesc, eventClass, eventId, false));
}`;

// Parameters are passed separately on stdin. The script never requests system authorization.
const MAC_SOURCE_SCRIPT = `(function () {
  ObjC.import('Foundation');
  ${companionMailPermissionScript}
  function text(value) {
    if (value === null || value === undefined || (value.isNil && value.isNil())) return '';
    return typeof value === 'string' ? value : String(ObjC.unwrap(value));
  }
  function reject(code) { return { ok: false, code: code }; }
  function validDate(value) {
    if (!value) return null;
    var date = value instanceof Date ? value : new Date(value);
    return isNaN(date.getTime()) ? null : date.toISOString();
  }
  function busyCoverage(input, store, selected, identity) {
    var start = input.start, end = input.end, now = Date.now();
    var day = 86400000;
    if (!isFinite(start) || !isFinite(end) || end <= start || start < now - day || end > now + 14 * day) return null;
    var predicate = store.predicateForEventsWithStartDateEndDateCalendars(
      $.NSDate.dateWithTimeIntervalSince1970(start / 1000),
      $.NSDate.dateWithTimeIntervalSince1970(end / 1000), $.NSArray.arrayWithObject(selected)
    );
    var matching = store.eventsMatchingPredicate(predicate);
    if (!matching || (matching.isNil && matching.isNil()) || !isFinite(Number(matching.count)) || Number(matching.count) > 500) return null;
    var busy = [];
    for (var index = 0; index < Number(matching.count); index++) {
      var event = matching.objectAtIndex(index);
      if (text(event.calendar.calendarIdentifier) !== identity) return null;
      // EventKit marks tentative events separately; they still reserve time here.
      if (Number(event.status) === 3 || Number(event.availability) === 1) continue;
      var eventStart = Number(event.startDate.timeIntervalSince1970) * 1000;
      var eventEnd = Number(event.endDate.timeIntervalSince1970) * 1000;
      if (!isFinite(eventStart) || !isFinite(eventEnd) || eventEnd < eventStart) return null;
      var from = Math.max(start, Math.floor(eventStart)), until = Math.min(end, Math.ceil(eventEnd));
      if (until > from) busy.push({ start: from, end: until });
    }
    return { start: start, end: end, busy: busy };
  }
  function calendar(input) {
    ObjC.import('EventKit');
    // 3 is full access (also the legacy authorized status). Write-only cannot read events.
    if (Number($.EKEventStore.authorizationStatusForEntityType(0)) !== 3) return reject('permission');
    var store = $.EKEventStore.alloc.init;
    var all = store.calendarsForEntityType(0), selected = null;
    for (var i = 0; i < Number(all.count); i++) {
      var item = all.objectAtIndex(i);
      if (text(item.title) !== input.name) continue;
      if (selected) return reject('missing');
      selected = item;
    }
    if (!selected) return reject('missing');
    var identity = text(selected.calendarIdentifier);
    if (!identity) return reject('missing');
    if (input.expected === undefined) return { ok: true, identity: identity };
    if (input.expected !== identity) return reject('changed');
    if (input.coverage) {
      var covered = busyCoverage(input.coverage, store, selected, identity);
      if (Number($.EKEventStore.authorizationStatusForEntityType(0)) !== 3) return reject('permission');
      return { ok: true, identity: identity, rows: [], coverage: covered };
    }
    var now = Date.now(), day = 86400000;
    var from = $.NSDate.dateWithTimeIntervalSince1970(now / 1000);
    var until = $.NSDate.dateWithTimeIntervalSince1970((now + 14 * day) / 1000);
    var predicate = store.predicateForEventsWithStartDateEndDateCalendars(
      from, until, $.NSArray.arrayWithObject(selected)
    );
    var matching = store.eventsMatchingPredicate(predicate);
    var rows = [];
    for (var index = 0; index < Math.min(Number(matching.count), 500); index++) {
      var event = matching.objectAtIndex(index);
      if (text(event.calendar.calendarIdentifier) !== identity) continue;
      if (Number(event.status) === 2 || Number(event.status) === 3 || Number(event.availability) === 1) continue;
      var start = Number(event.startDate.timeIntervalSince1970) * 1000;
      var end = Number(event.endDate.timeIntervalSince1970) * 1000;
      if (!isFinite(start) || !isFinite(end) || end <= now || start >= now + 14 * day) continue;
      rows.push({ id: text(event.eventIdentifier).slice(0, 400), title: text(event.title).slice(0, 200),
        start: Math.round(start), end: Math.round(end), allDay: Boolean(event.isAllDay) });
    }
    rows.sort(function (a, b) { return a.start - b.start; });
    if (Number($.EKEventStore.authorizationStatusForEntityType(0)) !== 3) return reject('permission');
    return { ok: true, identity: identity, rows: rows.slice(0, 12) };
  }
  function uniqueNamed(collection, name) {
    var match = null;
    for (var i = 0; i < collection.length; i++) {
      var item = collection[i];
      if (item.name() !== name) continue;
      if (match) return null;
      match = item;
    }
    return match;
  }
  function mail(input) {
    // Ask=false queries existing permission. The event type is core/getd (read property).
    var status = mailPermissionStatus(0x636f7265, 0x67657464);
    if (status === -600) return reject('not_running');
    if (status !== 0) return reject('permission');
    var Mail = Application('com.apple.mail');
    if (!Mail.running()) return reject('not_running');
    var account = uniqueNamed(Mail.accounts, input.account);
    if (!account) return reject('missing');
    var identity = account.id();
    if (typeof identity !== 'string' || !identity) return reject('missing');
    if (input.expected !== undefined && input.expected !== identity) return reject('changed');
    account = Mail.accounts.byId(identity);
    if (account.name() !== input.account || account.enabled() !== true) return reject('changed');
    var mailbox = account;
    for (var i = 0; i < input.mailboxes.length; i++) {
      var name = input.mailboxes[i], collection = mailbox.mailboxes;
      if (!uniqueNamed(collection, name)) return reject('missing');
      mailbox = collection.byName(name);
      if (mailbox.name() !== name) return reject('changed');
    }
    if (input.expected === undefined) return { ok: true, identity: identity };
    var messages = mailbox.messages, rows = [];
    for (var index = 0; index < Math.min(Number(messages.length), 12); index++) {
      var messageId = messages[index].id(), message = messages.byId(messageId);
      if (message.deletedStatus()) continue;
      var received = validDate(message.dateReceived()) || validDate(message.dateSent());
      if (!received) continue;
      var subject = String(message.subject() || '').slice(0, 200);
      var sender = String(message.sender() || '').slice(0, 180);
      var body = String(message.content() || '').slice(0, 6000);
      rows.push({ id: String(messageId), title: subject, sender: sender, at: received, text: body });
    }
    if (account.id() !== identity || account.name() !== input.account || account.enabled() !== true) return reject('changed');
    if (mailPermissionStatus(0x636f7265, 0x67657464) !== 0) return reject('permission');
    return { ok: true, identity: identity, rows: rows };
  }
  try {
    var data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
    var input = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)));
    return JSON.stringify(input.kind === 'calendar' ? calendar(input) : mail(input));
  } catch (error) {
    var code = Number(error.errorNumber);
    return JSON.stringify(reject(code === -1743 || code === -1744 ? 'permission' :
      code === -600 ? 'not_running' : 'failed'));
  }
})()`;

export const runCompanionMac: CompanionMacReader = (request, signal) => {
  if (process.platform !== 'darwin') throw Error('此来源需要 macOS。');
  return callSourceProcess('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_SOURCE_SCRIPT], signal, {
    input: JSON.stringify(request), timeout: 18_000, maxBuffer: 512 * 1024,
    failure: request.kind === 'calendar'
      ? '系统日历未返回结果，请检查日历读取权限后重试。'
      : 'Apple Mail 未返回结果，请确认 Mail 已打开、邮箱可读后重试。',
  });
};

function target(kind: MacTarget['kind'], scope: string): MacTarget {
  return kind === 'calendar' ? { kind, name: scope } : { kind, ...mailTarget(scope) };
}

async function macResponse(
  request: MacRequest, read: CompanionMacReader, signal: AbortSignal, check: CheckSource,
) {
  check();
  const result = sourceRecord(await read(request, signal));
  check();
  if (result.ok !== true) {
    const isCalendar = request.kind === 'calendar';
    if (result.code === 'permission') throw Error(isCalendar ? calendarPermission : mailPermission);
    if (result.code === 'missing') throw Error(isCalendar ? calendarMissing : mailboxMissing);
    if (result.code === 'changed') throw Error('来源已变化，请重新确认读取范围。');
    if (result.code === 'not_running' && !isCalendar) throw Error('请先打开 Apple Mail，再核对这个邮箱。');
    throw Error(isCalendar ? '无法读取系统日历，请核对日历名称和系统权限。' :
      '无法读取 Apple Mail，请核对邮箱状态和系统自动化权限。');
  }
  if (typeof result.identity !== 'string' || !result.identity || result.identity.length > 1024 ||
      (request.expected !== undefined && request.expected !== result.identity))
    throw Error('无法核对来源身份，请重新确认读取范围。');
  return { identity: result.identity, rows: result.rows, coverage: result.coverage };
}

function verifiedCoverage(raw: unknown, range: CalendarRange): CalendarCoverage | undefined {
  const value = sourceRecord(raw);
  if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.end <= range.start ||
      value.start !== range.start || value.end !== range.end || !Array.isArray(value.busy) || value.busy.length > 500) return;
  const busy: CalendarRange[] = [];
  for (const rawSlot of value.busy) {
    const { start, end } = sourceRecord(rawSlot);
    if (typeof start !== 'number' || typeof end !== 'number' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start < range.start || end > range.end || end <= start) return;
    busy.push({ start, end });
  }
  return { start: range.start, end: range.end, busy };
}

export async function companionMacIdentity(
  kind: MacTarget['kind'], scope: string, read: CompanionMacReader, signal: AbortSignal, check: CheckSource,
): Promise<string> {
  if (kind === 'calendar') {
    const names = calendarNames(scope);
    if (names.length === 2) {
      const identities = [];
      for (const name of names) identities.push((await macResponse({ kind, name }, read, signal, check)).identity);
      if (identities[0] === identities[1]) throw Error(calendarMissing);
      return JSON.stringify(identities);
    }
  }
  return (await macResponse(target(kind, scope), read, signal, check)).identity;
}

export async function readCompanionMac(
  kind: MacTarget['kind'], scope: string, identity: string, read: CompanionMacReader,
  signal: AbortSignal, check: CheckSource, watchOnly?: readonly string[], evidence?: CalendarEvidenceRequest,
): Promise<SourceSample[]> {
  if (kind === 'calendar') {
    const names = calendarNames(scope);
    if (names.length === 2) {
      // Bind the pair atomically. Do not return partial results if either
      // calendar disappears, changes identity or loses permission mid-read.
      const identities: unknown = JSON.parse(identity);
      if (!Array.isArray(identities) || identities.length !== 2 || identities[0] === identities[1] ||
          identities.some(value => typeof value !== 'string' || !value)) throw Error(calendarMissing);
      const combined: SourceSample[] = [];
      const coverage: CalendarCoverage[] = [];
      for (const [index, name] of names.entries()) {
        if (watchOnly && !watchOnly.includes(name)) continue;
        const records = await readCompanionMac('calendar', name, identities[index], read, signal, check, undefined,
          evidence && { start: evidence.start, end: evidence.end, onCoverage: item => coverage.push(item) });
        for (const item of records) {
          // Keep titles local for duplicate and cancellation checks. Both model
          // paths convert calendar entries into time-only facts.
          combined.push({ ...item, scene: index ? 'life' : 'work' });
        }
      }
      if (await companionMacIdentity(kind, scope, read, signal, check) !== identity) throw Error(calendarMissing);
      check();
      if (evidence && coverage.length === names.length)
        evidence.onCoverage({ start: evidence.start, end: evidence.end, busy: coverage.flatMap(item => item.busy) });
      return combined;
    }
  }
  const range = kind === 'calendar' && evidence ? { start: evidence.start, end: evidence.end } : undefined;
  const { rows, coverage } = await macResponse({ ...target(kind, scope), expected: identity, ...(range && { coverage: range }) }, read, signal, check);
  if (range && evidence) {
    const verified = verifiedCoverage(coverage, range);
    check();
    if (verified) evidence.onCoverage(verified);
    return [];
  }
  if (!Array.isArray(rows)) throw Error('系统应用返回的读取结果无法核对，请重试。');
  const samples: SourceSample[] = [];
  for (const raw of rows.slice(0, 12)) {
    const row = sourceRecord(raw);
    if (typeof row.id !== 'string' || !row.id || row.id.length > 1000) continue;
    if (kind === 'calendar') {
      const start = sourceTime(row.start), end = sourceTime(row.end);
      if (start === undefined || end === undefined || end <= Date.now() || end < start) continue;
      const allDay = row.allDay === true ? '全天事项。' : '';
      const formatter = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
      const when = formatter.formatRange(start, end);
      samples.push({
        kind, key: sourceDigest('calendar', identity, row.id, start),
        title: sourceText(row.title, 160) || '日历事项', text: allDay + when, at: start, validUntil: end, categories: ['apps'],
      });
    } else {
      const at = sourceTime(row.at);
      if (at === undefined) continue;
      const sender = sourceText(row.sender, 160).replace(/\s+/g, ' ');
      const subject = sourceText(row.title, 160) || '无主题邮件';
      const body = sourceText(row.text, 6_000);
      const sample:SourceSample={
        kind, key: sourceDigest('mail', identity, scope, row.id), title: subject,
        text: [sender && '发件人 · ' + sender, body || subject].filter(Boolean).join('\n'),
        at, categories: ['apps'],
      };
      const address=singleSender(row.sender);
      if (address && body && body.length<6000 && !body.endsWith('…')) {
        senders.set(sample,{object:scope,sender:address,body,direct:true});
      }
      samples.push(sample);
    }
  }
  check();
  return samples;
}
