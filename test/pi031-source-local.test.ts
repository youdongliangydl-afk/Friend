import assert from 'node:assert/strict';
import {linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {companionSourceBinding} from '../src/pi/companion-sources';
import {sourceDirectory, sourceDirectoryIdentity} from '../src/pi/companion-sources-local';
import {deskQuoteSources} from '../src/pi/desk-quote-sources';
import {WorkspaceFiles} from '../src/tools/files';

const owner = 'personal-fixture';
const request = 'quote-entry';
const unavailable = {state: 'unavailable'};

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-031-source-')));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const dataRoot = join(root, 'friend-data');
  const scope = join(root, '资料');
  mkdirSync(dataRoot);
  mkdirSync(scope);
  const binding = (kind: 'files' | 'work', path = scope) => companionSourceBinding(owner, kind, path,
    sourceDirectoryIdentity(sourceDirectory(path, dataRoot)));
  let grant: {scope: string; binding: string; revision: number} | undefined = {scope, binding: binding('files'), revision: 1};
  let active = owner;
  const adapter = deskQuoteSources({root: dataRoot, current: id => id === active, filesGrant: () => grant});
  const add = (name: string, text: string | Buffer, directory = scope) => {
    const path = join(directory, name);
    mkdirSync(dirname(path), {recursive: true});
    writeFileSync(path, text);
    return path;
  };
  const opened: string[] = [];
  const originalRead = WorkspaceFiles.prototype.readVersionedSnapshot;
  t.mock.method(WorkspaceFiles.prototype, 'readVersionedSnapshot', function (
    this: WorkspaceFiles, ...args: Parameters<typeof originalRead>
  ) {
    opened.push(args[0]);
    return originalRead.apply(this, args);
  });
  return {adapter, root, dataRoot, scope, add, opened, binding, grant: () => grant!,
    setGrant: (value: typeof grant) => { grant = value; }, activate: (id: string) => { active = id; }};
}

test('W18 lists same-name quotation metadata and opens one selected snapshot', async t => {
  const {adapter, add, opened} = fixture(t);
  add('场地组/活动报价.csv', '\ufeff项目,金额\r\n照明,2400\r\n运输,480\r\n');
  add('设备组/活动报价.csv', '项目,金额\r\n照明,1900\r\n运输,400\r\n');
  add('场地组/活动合同.csv', 'unrelated');
  const offers = adapter.sources(owner, undefined, request);
  assert.deepEqual(offers.map(({title}) => title), ['活动报价', '活动报价']);
  assert.deepEqual(offers.map(({detail}) => detail).sort(), ['场地组 · csv', '设备组 · csv']);
  assert.notEqual(offers[0].id, offers[1].id);
  assert.deepEqual(adapter.sources(owner, undefined, request), offers);
  assert.deepEqual(opened, []);
  const selected = offers.find(({detail}) => detail?.startsWith('场地组'))!;
  const sibling = offers.find(candidate => candidate.id !== selected.id)!;
  assert.equal(adapter.sourceCurrent(owner, selected, request), true);
  assert.deepEqual(await adapter.read(owner, {...selected, version: 'wrong'}, request), unavailable);
  assert.deepEqual(await adapter.read(owner, selected, 'other-entry'), unavailable);
  assert.deepEqual(opened, []);
  const read = await adapter.read(owner, selected, request);
  assert.deepEqual(read, {state: 'read', text: '项目,金额\r\n照明,2400\r\n运输,480\r\n'});
  assert.equal(adapter.sourceCurrent(owner, selected, request), true);
  assert.equal(adapter.sourceCurrent(owner, sibling, request), false);
  assert.deepEqual(await adapter.read(owner, selected, request), unavailable);
  assert.deepEqual(await adapter.read(owner, sibling, request), unavailable);
  assert.deepEqual(adapter.sources(owner, undefined, request), []);
  assert.deepEqual(opened, ['场地组/活动报价.csv']);
});

test('W18 enforces live Personal owner, directory identity and policy revision', async t => {
  const {adapter, add, root, scope, grant, binding, setGrant, activate, opened} = fixture(t);
  add('活动报价.txt', '照明 2400 元');
  const [source] = adapter.sources(owner, '活动报价', request);
  assert.ok(source);
  activate('other-owner');
  assert.deepEqual(await adapter.read(owner, source, request), unavailable);
  assert.deepEqual(await adapter.read('other-owner', source, request), unavailable);
  assert.deepEqual(adapter.sources('other-owner', '活动报价', request), []);
  activate(owner);
  const original = grant();
  setGrant(undefined);
  assert.equal(adapter.sourceCurrent(owner, source, request), false);
  assert.deepEqual(await adapter.read(owner, source, request), unavailable);
  setGrant({scope, binding: binding('work'), revision: 2});
  assert.deepEqual(adapter.sources(owner, '活动报价', 'work'), []);
  setGrant({...original, revision: 3});
  assert.deepEqual(await adapter.read(owner, source, request), unavailable);
  const [reissued] = adapter.sources(owner, '活动报价', 'new-request');
  assert.ok(reissued);
  renameSync(scope, join(root, '备份'));
  add('活动报价.txt', 'new folder');
  assert.deepEqual(await adapter.read(owner, reissued, 'new-request'), unavailable);
  assert.deepEqual(adapter.sources(owner, '活动报价', 'after-replacement'), []);
  assert.deepEqual(opened, []);
});

test('W18 refuses links and unrelated file types; explicit filenames stay in the requested folder', async t => {
  const {adapter, add, root, dataRoot, scope, opened, setGrant, binding} = fixture(t);
  const outside = add('外部报价.csv', 'outside', join(root, '外部'));
  const good = add('设备组/活动报价.tsv', '名称\t金额\n灯光\t2400');
  add('场地组/活动报价.txt', '灯光 2400 元');
  add('设备组/旧活动报价.tsv', 'old');
  add('设备组/活动报价.xlsx', 'not a supported input');
  add('设备组/.hidden-报价.csv', 'hidden');
  add('设备组/secrets-报价.txt', 'sensitive fixture');
  add('设备组/非价格记录.txt', 'unrelated');
  add('超限报价.csv', Buffer.alloc(256 * 1024 + 1, 49));
  add('应用资料报价.txt', 'internal fixture', dataRoot);
  symlinkSync(outside, join(scope, '链接报价.csv'));
  symlinkSync(dirname(outside), join(scope, '外部报价目录'));
  linkSync(outside, join(scope, '硬链接报价.csv'));
  const [source] = adapter.sources(owner, '设备组/活动报价.tsv', request);
  assert.equal(source?.detail, '设备组 · tsv');
  assert.equal(adapter.sources(owner, '设备组/活动报价.tsv', request).length, 1);
  assert.deepEqual(adapter.sources(owner, '../外部/外部报价', 'traversal'), []);
  assert.deepEqual(adapter.sources(owner, good, 'absolute'), []);
  assert.deepEqual(adapter.sources(owner, '外部报价目录/外部报价.csv', 'symlink-folder'), []);
  assert.deepEqual(adapter.sources(owner, undefined, 'generic').map(offer => offer.title).sort(), ['旧活动报价', '活动报价', '活动报价']);
  setGrant({scope: root, binding: binding('files', root), revision: 2});
  assert.deepEqual(adapter.sources(owner, 'friend-data/应用资料报价.txt', 'app-data'), []);
  assert.deepEqual(opened, []);
});

test('W18 rejects a changed selected file before opening and revalidates after a completed read', async t => {
  const {adapter, add, opened, scope, grant, setGrant} = fixture(t);
  const path = add('主报价.txt', '灯光 120 元');
  const [old] = adapter.sources(owner, '主报价', request);
  renameSync(path, join(scope, '原件.txt'));
  add('主报价.txt', '运输 680 元');
  assert.equal(adapter.sourceCurrent(owner, old, request), false);
  assert.deepEqual(await adapter.read(owner, old, request), unavailable);
  assert.deepEqual(opened, []);
  const [fresh] = adapter.sources(owner, '主报价', 'fresh');
  assert.deepEqual(await adapter.read(owner, fresh, 'fresh'), {state: 'read', text: '运输 680 元'});
  assert.equal(adapter.sourceCurrent(owner, fresh, 'fresh'), true);
  setGrant({...grant(), revision: 2});
  assert.equal(adapter.sourceCurrent(owner, fresh, 'fresh'), false);
  const [latest] = adapter.sources(owner, '主报价', 'latest');
  assert.equal(adapter.sourceCurrent(owner, latest, 'latest'), true);
  add('主报价.txt', '运输 880 元');
  assert.equal(adapter.sourceCurrent(owner, latest, 'latest'), false);
  assert.deepEqual(opened, ['主报价.txt']);
});

test('W18 refuses binary and invalid UTF-8 after selecting the exact file', async t => {
  const {adapter, add, opened} = fixture(t);
  add('二进制报价.txt', Buffer.from([0x00, 0x41]));
  add('乱码报价.csv', Buffer.from([0xc3, 0x28]));
  for (const [id, title, path] of [
    ['binary', '二进制报价', '二进制报价.txt'],
    ['utf8', '乱码报价', '乱码报价.csv'],
  ]) {
    const [source] = adapter.sources(owner, title, id);
    assert.ok(source);
    assert.equal(adapter.sourceCurrent(owner, source, id), true);
    assert.deepEqual(await adapter.read(owner, source, id), unavailable);
    assert.equal(adapter.sourceCurrent(owner, source, id), false);
    assert.equal(opened.at(-1), path);
  }
  assert.equal(opened.length, 2);
});

test('W18 selection identity and its verification expire with the offer', async t => {
  let time = 1_000;
  t.mock.method(performance, 'now', () => time);
  const {adapter, add, opened} = fixture(t);
  add('活动报价.txt', '灯光 2400 元');
  const [expired] = adapter.sources(owner, '活动报价', request);
  time += 10 * 60_000;
  assert.equal(adapter.sourceCurrent(owner, expired, request), false);
  assert.deepEqual(await adapter.read(owner, expired, request), unavailable);
  assert.deepEqual(opened, []);
  const [source] = adapter.sources(owner, '活动报价', 'new-entry');
  assert.equal((await adapter.read(owner, source, 'new-entry')).state, 'read');
  assert.equal(adapter.sourceCurrent(owner, source, 'new-entry'), true);
  time += 10 * 60_000;
  assert.equal(adapter.sourceCurrent(owner, source, 'new-entry'), false);
  assert.deepEqual(opened, ['活动报价.txt']);
});
