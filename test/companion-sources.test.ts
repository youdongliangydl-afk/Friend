import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import { strToU8, zipSync } from 'fflate';
import type { StoredSession } from '../src/pi/catalog';
import type { PiHost } from '../src/pi/host';
import { bindCompanionSource, createCompanionSourceReader, readCompanionSource, type CompanionSourceArgs } from '../src/pi/companion-sources';
import { companionMailPermissionScript, type CompanionMacReader } from '../src/pi/companion-sources-mac';
import { larkTargets, validateSourceScope } from '../src/pi/companion-sources-scope';
import type { CompanionLarkCli } from '../src/pi/companion-sources-lark';

const owner = 'synthetic-owner';
const other = 'other-owner';
const noChange = () => {};
const hostFixture = (t: TestContext) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'companion-sources-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, 'app-data');
  mkdirSync(data);
  const sessions = new Map<string, StoredSession>();
  for (const id of [owner, other]) sessions.set(id, { id, kind: 'assistant', archived: false } as StoredSession);
  const evidence: string[] = [];
  const host = {
    root: data, catalog: { sessions, effects: {
      pending: (id: string) => {
        evidence.push(id);
        return id === 'current' ? [{ id: 'build-1', target: 'run_shell', at: 1100 }] : [];
      },
      completedBuild: (session: StoredSession, id: string) => session.id === 'current' && id === 'build-1',
    } },
  } as unknown as PiHost;
  const args = (kind: CompanionSourceArgs['kind'], scope: string): CompanionSourceArgs =>
    ({ kind, scope, owner, host, signal: new AbortController().signal, check: noChange });
  return { root, data, sessions, evidence, args };
};

test('scope validation accepts exact normalized selections only', () => {
  const doc = 'https://tenant.feishu.cn/docx/DocAb123';
  assert.equal(validateSourceScope('lark', ' oc_chat123\r\n' + doc + '?from=tab#share-ab_1'),
    'oc_chat123\n' + doc + '#share-ab_1');
  assert.equal(larkTargets(doc + '#blk-12')[0]?.type, 'document');
  assert.throws(() => validateSourceScope('lark', 'https://feishu.cn.invalid/docx/DocAb123'), /文档链接/);
  assert.throws(() => validateSourceScope('lark', 'https://tenant.larksuite.com/wiki/DocAb123'), /文档链接/);
  assert.throws(() => validateSourceScope('browser', 'https://name:secret@host.invalid/'), /内置浏览器/);
  assert.throws(() => validateSourceScope('browser', 'file:///tmp/fixture'), /内置浏览器/);
  assert.equal(validateSourceScope('browser', ' HTTPS://Host.invalid/route?q=1#choices '),
    'https://host.invalid/route?q=1#choices');
  assert.equal(validateSourceScope('mail', 'Example/Archive / Reviews'), 'Example / Archive / Reviews');
  assert.throws(() => validateSourceScope('mail', 'All mail'), /邮箱名称/);
  assert.equal(validateSourceScope('calendar', ' Test work calendar '), 'Test work calendar');
  assert.throws(() => validateSourceScope('calendar', 'Work\nPersonal'), /读取范围/);
  assert.throws(() => validateSourceScope('work', 'A project'), /项目目录/);
  assert.throws(() => validateSourceScope('files', '/'), /本机目录/);
});

test('files read only the bound directory, with credential and link filtering', async (t) => {
  const { root, data, args } = hostFixture(t);
  const selected = join(root, 'selected');
  const outside = join(root, 'outside');
  mkdirSync(selected);
  mkdirSync(outside);
  mkdirSync(join(selected, 'changes'));
  writeFileSync(join(outside, 'private.md'), 'outside fixture');
  writeFileSync(join(data, 'secret.md'), 'profile fixture');
  writeFileSync(join(selected, '.env'), 'leave this unread');
  writeFileSync(join(selected, 'credentials.txt'), 'also leave this unread');
  writeFileSync(join(selected, 'summary.md'), 'version one\r\npassword=hidden-fixture');
  writeFileSync(join(selected, 'changes', 'revision.csv'), 'source,changes\nstatus,new');
  writeFileSync(join(selected, 'release.docx'), zipSync({
    'word/document.xml': strToU8('<w:document><w:body><w:p><w:r><w:t>合成验收说明</w:t></w:r></w:p></w:body></w:document>'),
  }));
  symlinkSync(outside, join(selected, 'unexpected-dir'));
  symlinkSync(join(outside, 'private.md'), join(selected, 'unexpected.md'));
  linkSync(join(outside, 'private.md'), join(selected, 'hardlink.md'));
  const input = args('files', selected);
  const binding = await bindCompanionSource(input);
  const samples = await readCompanionSource({ ...input, binding });
  assert.deepEqual(samples.map((s) => s.title).sort(), ['changes/revision.csv', 'release.docx', 'summary.md']);
  assert.match(samples.find((s) => s.title === 'summary.md')?.text ?? '', /version one\npassword=\[已脱敏\]/);
  assert.match(samples.find((s) => s.title === 'release.docx')?.text ?? '', /合成验收说明/);
  assert.ok(samples.every((s) => s.categories?.includes('chat')));
  assert.ok(samples.every((s) => !s.text.includes('outside fixture')));
  await assert.rejects(bindCompanionSource(args('files', data)), /目录不可用/);
  renameSync(selected, selected + '-original');
  mkdirSync(selected);
  writeFileSync(join(selected, 'replacement.md'), 'never read a replacement folder');
  await assert.rejects(readCompanionSource({ ...input, binding }), /来源身份.*变化/);
});

test('Work uses exact root and visible ordinary sessions, including recorded build failures', async (t) => {
  const { root, sessions, evidence, args } = hostFixture(t);
  const scope = join(root, 'first', 'same');
  const otherScope = join(root, 'second', 'same');
  mkdirSync(scope, { recursive: true });
  mkdirSync(otherScope, { recursive: true });
  function add(id: string, workspace: string, extra: Partial<StoredSession> = {}) {
    sessions.set(id, { id, kind: 'chat', workspace, title: id, status: 'idle', updated: 1000, ...extra } as StoredSession);
  }
  add('current', scope);
  add('excluded', scope);
  add('private', scope, { privateAssignmentHistory: true });
  add('child', scope, { isChild: true });
  add('second project', otherScope);
  const input = { ...args('work', scope), workVisible: (id: string) => id !== 'excluded' };
  const binding = await bindCompanionSource(input);
  const samples = await readCompanionSource({ ...input, binding });
  assert.deepEqual(evidence, ['current']);
  assert.deepEqual(samples.map((s) => s.title), ['current']);
  assert.match(samples[0].text, /已有明确记录的构建错误/);
  await assert.rejects(readCompanionSource({ ...input, scope: otherScope, binding }), /来源身份.*变化/);
  sessions.delete('current');
  await assert.rejects(readCompanionSource({ ...input, binding }), /Work 项目/);
});

test('Lark reads exact chat and document separately using the bound user identity', async (t) => {
  const { args } = hostFixture(t);
  const chat = 'oc_fixture';
  const docId = 'DocAb123';
  const url = 'https://tenant.larkoffice.com/docx/' + docId;
  const reads: string[][] = [];
  let signedIn = 'ou_person1';
  let denyDocument = true;
  let switchDuringRead = false;
  const lark: CompanionLarkCli = async (command) => {
    if (command[0] === 'auth') return { identities: { user: { available: true, openId: signedIn } }, appId: 'cli_fixture', brand: 'feishu' };
    reads.push(command);
    if (command[0] === 'docs') {
      if (denyDocument) return { ok: false, identity: 'user' };
      return { ok: true, identity: 'user', data: { document: { document_id: docId, content: '# 评审\n已获准篇章' } } };
    }
    if (switchDuringRead) signedIn = 'ou_person2';
    return { ok: true, identity: 'user', data: { messages: [
      { chat_id: chat, msg_type: 'text', content: { text: '本次迭代通过测试' }, create_time: '2026-12-28T10:10:00Z' },
      { chat_id: chat, msg_type: 'text', deleted: true, content: 'hidden delete', create_time: '2026-12-28T10:11:00Z' },
    ] } };
  };
  const reader = createCompanionSourceReader({ lark });
  const issues: string[] = [];
  const input = { ...args('lark', chat + '\n' + url + '#blkA'), onIssue: (error: string) => issues.push(error) };
  const binding = await reader.bindCompanionSource(input);
  assert.equal(reads.length, 0);
  const partial = await reader.readCompanionSource({ ...input, binding });
  assert.deepEqual(partial.map((sample) => sample.text), ['本次迭代通过测试']);
  assert.match(issues.join(' '), /文档读取失败/);
  assert.ok(reads.every((command) => command[command.indexOf('--as') + 1] === 'user'));
  assert.equal(reads[0][reads[0].indexOf('--chat-id') + 1], chat);
  assert.equal(reads[1][reads[1].indexOf('--doc') + 1], url);
  assert.deepEqual(reads[1].slice(-6), ['--scope', 'range', '--start-block-id', 'blkA', '--end-block-id', 'blkA']);
  denyDocument = false;
  const complete = await reader.readCompanionSource({ ...input, binding });
  assert.equal(complete.length, 2);
  assert.equal(complete[1].title, '评审');
  signedIn = 'ou_person2';
  await assert.rejects(reader.readCompanionSource({ ...input, binding }), /来源身份.*变化/);
  assert.equal(reads.length, 4);
  signedIn = 'ou_person1';
  switchDuringRead = true;
  await assert.rejects(reader.readCompanionSource({ ...input, binding }), /登录账号已变化/);
  assert.equal(reads.length, 5);
});

test('browser only reads the Personal page and discards an in-flight navigation or revoked result', async (t) => {
  const { args } = hostFixture(t);
  const scope = 'https://page.invalid/route?q=4#panel';
  let openUrl = scope;
  let valid = true;
  let readPage = () => {};
  const browser = {
    target(id: string) {
      assert.equal(id, owner);
      return openUrl;
    },
    async readCompanionPage(id: string, url: string, check: () => void) {
      assert.equal(id, owner);
      assert.equal(url, scope);
      check();
      readPage();
      return { url, title: 'a'.repeat(400), text: 'text'.repeat(10_000) };
    },
  };
  const input = { ...args('browser', scope), browser, check: () => { if (!valid) throw Error('范围已撤回'); } };
  const binding = await bindCompanionSource(input);
  const [page] = await readCompanionSource({ ...input, binding });
  assert.equal(page.title.length, 160);
  assert.equal(page.text.length, 8000);
  assert.equal(page.url, undefined);
  readPage = () => { openUrl = 'https://page.invalid/another'; };
  await assert.rejects(readCompanionSource({ ...input, binding }), /确切页面/);
  openUrl = scope;
  readPage = () => { valid = false; };
  await assert.rejects(readCompanionSource({ ...input, binding }), /范围已撤回/);
});

test('calendar and Apple Mail enforce preexisting permission and stable source identity', async (t) => {
  const { args } = hostFixture(t);
  let mailId = 'account-A';
  let permission = true;
  let bodyReads = 0;
  let active = true;
  const requests: Parameters<CompanionMacReader>[0][] = [];
  const mac: CompanionMacReader = async (input) => {
    requests.push(input);
    if (!permission) return { ok: false, code: 'permission' };
    const identity = input.kind === 'calendar' ? 'calendar-A' : mailId;
    if (!input.expected) return { ok: true, identity };
    bodyReads++;
    if (input.kind === 'calendar') {
      const now = Date.now();
      return { ok: true, identity, rows: [{ id: 'event-A', title: '评审', start: now + 6000, end: now + 16_000 }] };
    }
    if (!active) return { ok: false, code: 'not_running' };
    return { ok: true, identity, rows: [{
      id: 'mail-A', title: '项目变更', sender: 'Tester', at: '2026-12-28T10:00:00Z',
      text: '验收推迟一天\napi_key=fake-credential',
    }] };
  };
  const reader = createCompanionSourceReader({ mac });
  const cal = args('calendar', '办公日历');
  const mail = args('mail', 'Example Account / Project Mailbox');
  const calendar = await reader.bindCompanionSource(cal);
  const binding = await reader.bindCompanionSource(mail);
  assert.equal(bodyReads, 0);
  assert.deepEqual(requests[1], { kind: 'mail', account: 'Example Account', mailboxes: ['Project Mailbox'] });
  const [event] = await reader.readCompanionSource({ ...cal, binding: calendar });
  assert.equal(event.title, '评审');
  assert.ok(event.validUntil! > event.at);
  const [message] = await reader.readCompanionSource({ ...mail, binding });
  assert.match(message.text, /验收推迟一天\napi_key=\[已脱敏\]/);
  assert.equal(bodyReads, 2);
  mailId = 'account-B';
  await assert.rejects(reader.readCompanionSource({ ...mail, binding }), /来源身份.*变化/);
  assert.equal(bodyReads, 2);
  await assert.rejects(reader.readCompanionSource({ ...mail, owner: other, binding }), /来源身份.*变化/);
  mailId = 'account-A';
  active = false;
  await assert.rejects(reader.readCompanionSource({ ...mail, binding }), /先打开 Apple Mail/);
  permission = false;
  await assert.rejects(reader.readCompanionSource({ ...cal, binding: calendar }), /隐私与安全性 → 日历/);
});

test('missing, aborted or revoked grants fail before calling a provider', async (t) => {
  const { args, sessions } = hostFixture(t);
  let calls = 0;
  const reader = createCompanionSourceReader({ lark: async () => { calls++; return {}; } });
  const input = args('lark', 'oc_fixture');
  await assert.rejects(reader.readCompanionSource(input), /重新确认范围/);
  const abort = new AbortController();
  abort.abort(Error('本次读取已停止'));
  await assert.rejects(reader.readCompanionSource({ ...input, signal: abort.signal, binding: 'f'.repeat(64) }), /已停止/);
  await assert.rejects(reader.bindCompanionSource({ ...input, check: () => { throw Error('已撤回'); } }), /已撤回/);
  sessions.delete(owner);
  await assert.rejects(reader.bindCompanionSource(input), /当前个人助理/);
  assert.equal(calls, 0);
});

test('Apple Events preflight uses the selected Apple Mail bundle and turns prompts off', () => {
  const calls: unknown[][] = [];
  const permission = runInNewContext(companionMailPermissionScript + '\nmailPermissionStatus(7, 11)', {
    ObjC: { import: () => {}, bindFunction: () => {} }, $: {
      NSAppleEventDescriptor: { descriptorWithBundleIdentifier: (id: string) => ({ aeDesc: id }) },
      AEDeterminePermissionToAutomateTarget: (...args: unknown[]) => { calls.push(args); return -1744; },
    },
  });
  assert.equal(permission, -1744);
  assert.deepEqual(calls, [['com.apple.mail', 7, 11, false]]);
});

test('macOS can preflight a nonexistent synthetic bundle without automation consent', { skip: process.platform !== 'darwin' }, () => {
  const fixture = companionMailPermissionScript.replace("'com.apple.mail'", "'invalid.friend.companion-source-fixture'");
  const status = execFileSync('/usr/bin/osascript', [
    '-l', 'JavaScript', '-e', fixture + '\nmailPermissionStatus(0x636f7265, 0x67657464);',
  ], { encoding: 'utf8', timeout: 3000 }).trim();
  assert.equal(status, '-600');
});
