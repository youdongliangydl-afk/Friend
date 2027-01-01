import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, lstatSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { unzipSync } from 'fflate';
import type { BotContent, BotFile, BotGroup } from '../src/pi/bots-contract';
import { BotFiles } from '../src/pi/bots-files';

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-bots-files-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = new BotFiles(root);
  const first = randomUUID();
  const second = randomUUID();
  files.createProject(first);
  files.createProject(second);
  const group = (members = [first, second]): BotGroup => ({
    id: randomUUID(), name: '春日读书会', members,
    created: 1, updated: 1, revision: 0, status: 'idle', messages: [], files: [],
  });
  const artifact = (file: BotFile) => join(root, 'bots-work', '.shared', file.groupId, file.id, file.name);
  return { root, files, first, second, group, artifact };
}

test('creates one private project per Bot and an empty directory for every group execution', t => {
  const { root, files, first, second, group } = fixture(t);
  const room = group().id;
  const another = group().id;
  files.createProject(first);
  const a = files.turn(first, room);
  const b = files.turn(first, room);
  const c = files.turn(first, another);
  const d = files.turn(second, room);

  assert.notEqual(a, b);
  assert.equal(dirname(a), dirname(b));
  assert.equal(dirname(c), join(root, 'bots-work', first, another));
  assert.equal(dirname(d), join(root, 'bots-work', second, room));
  assert.deepEqual(readdirSync(a), []);
  writeFileSync(join(a, '草稿.md'), '只在这轮保存');
  for (const empty of [b, c, d]) assert.deepEqual(readdirSync(empty), []);
  assert.equal(lstatSync(a).mode & 0o777, 0o700);
  assert.throws(() => files.turn(first, '../../out'), /标识/);
  assert.throws(() => files.turn(randomUUID(), room), /ENOENT/);
});

test('publishes immutable readable versions and checks latest version, author, and group', t => {
  const { files, first, second, group, artifact, root } = fixture(t);
  const room = group();
  const original: BotContent = { name: '主题.txt', format: 'txt', text: '独立书店' };
  const firstVersion = files.publish(room, first, original);
  assert.throws(() => files.read(room, firstVersion.id), /已分享/);
  room.files.push(firstVersion);
  assert.deepEqual(files.read(room, firstVersion.id), original);

  const edited = { ...original, text: '春日读书会' };
  assert.throws(() => files.publish(room, first, edited), /最新成果/);
  assert.throws(() => files.publish(room, second, edited, firstVersion.id), /最新成果/);
  assert.throws(() => files.publish(room, first, { ...edited, name: '另一个主题.txt' }, firstVersion.id), /可续改/);
  const secondVersion = files.publish(room, first, edited, firstVersion.id);
  room.files.push(secondVersion);
  assert.equal(secondVersion.version, 2);
  assert.equal(secondVersion.basedOn, firstVersion.id);
  assert.notEqual(firstVersion.id, secondVersion.id);
  assert.throws(() => files.publish(room, first, edited, firstVersion.id), /最新成果/);
  assert.equal(readFileSync(artifact(firstVersion), 'utf8'), original.text);
  assert.deepEqual(files.read(room, secondVersion.id), edited);
  assert.equal(createHash('sha256').update(files.bytes(room, secondVersion.id)).digest('hex'), secondVersion.digest);
  assert.deepEqual(new BotFiles(root).read(room, firstVersion.id), original);

  const otherRoom = group();
  assert.throws(() => files.bytes(otherRoom, firstVersion.id), /已分享/);
  otherRoom.files = [firstVersion];
  assert.throws(() => files.bytes(otherRoom, firstVersion.id), /已分享/);
  assert.throws(() => files.publish(group([second]), first, original), /未加入/);
});

test('rejects cross-group receipts, substituted data, and unlinked orphan versions', t => {
  const { files, first, group, artifact } = fixture(t);
  const room = group();
  const content: BotContent = { name: '名单.txt', format: 'txt', text: 'abcd' };
  const orphan = files.publish(room, first, content);
  const trusted = files.publish(room, first, content);
  room.files.push(trusted);
  assert.throws(() => files.bytes(room, orphan.id), /已分享/);
  assert.throws(() => files.bytes({ ...room, files: [{ ...trusted, at: trusted.at + 1 }] }, trusted.id), /已变化/);
  assert.throws(() => files.bytes({ ...room, members: [] }, trusted.id), /已分享/);
  const leaf = artifact(trusted);
  chmodSync(leaf, 0o600);
  writeFileSync(leaf, 'wxyz');
  assert.throws(() => files.bytes(room, trusted.id), /校验失败/);
  assert.throws(() => files.read(room, trusted.id), /校验失败/);
  assert.throws(() => files.publish(room, first, content, trusted.id), /校验失败/);
});

test('exports a real OOXML workbook and preserves text, numbers, and literal formulas', t => {
  const { files, first, group, artifact } = fixture(t);
  const room = group();
  const content: BotContent = {
    name: '费用表.xlsx', format: 'xlsx',
    rows: [['项目', '金额', '备注'], ['场地', 1200, '=1+1'], ['物料', 0, '<A> & _x1234_']],
  };
  const file = files.publish(room, first, content);
  room.files.push(file);
  const archive = unzipSync(files.bytes(room, file.id));
  assert.ok(archive['[Content_Types].xml']);
  assert.ok(archive['xl/workbook.xml']);
  assert.ok(archive['xl/_rels/workbook.xml.rels']);
  const sheet = Buffer.from(archive['xl/worksheets/sheet1.xml']).toString();
  assert.match(sheet, /<c r="B2"><v>1200<\/v><\/c>/);
  assert.match(sheet, /<c r="B3"><v>0<\/v><\/c>/);
  assert.match(sheet, /t="inlineStr"><is><t xml:space="preserve">=1\+1/);
  assert.match(sheet, /&lt;A&gt; &amp; _x005F_x1234_/);
  assert.doesNotMatch(sheet, /<f(?:\s|>)/);
  assert.deepEqual(files.read(room, file.id), content);

  const metadata = join(dirname(artifact(file)), 'metadata.json');
  const data = JSON.parse(readFileSync(metadata, 'utf8'));
  data.source.rows[1][1] = 200;
  chmodSync(metadata, 0o600);
  writeFileSync(metadata, JSON.stringify(data));
  assert.throws(() => files.read(room, file.id), /校验失败/);
});

test('writes static HTML and plain CSV while rejecting active content and invalid inputs', t => {
  const { files, first, group } = fixture(t);
  const room = group();
  const page = '<main><section class="card"><h1>春日读书会</h1><span class="badge">24 人</span></section></main>';
  const html = files.publish(room, first, { name: '报名页.html', format: 'html', text: page });
  room.files.push(html);
  const htmlText = files.bytes(room, html.id).toString();
  assert.match(htmlText, /^<!doctype html>/);
  assert.match(htmlText, /default-src 'none'/);
  assert.match(htmlText, /<h1>春日读书会<\/h1>/);
  assert.equal(files.read(room, html.id).text, htmlText);
  assert.equal(files.source(room, html.id).text, page);

  for (const text of [
    '<script>alert(1)</script>', '<img src="https://invalid.test/p.png">', '<link rel="prefetch">',
    '<p onclick="alert(1)">点击</p>', '<form action="https://invalid.test/">报名</form>',
    '<style>@import "https://invalid.test/a.css"</style>', '<p class="bad">文字</p>',
    '<svg><foreignObject></foreignObject></svg>', '<p><strong>未闭合</p>',
  ]) assert.throws(() => files.publish(room, first, { name: '危险.html', format: 'html', text }), /HTML/);

  const csv = files.publish(room, first, {
    name: '记录.csv', format: 'csv', text: '姓名,备注\n"林,一","换\n行""引号"""',
  });
  room.files.push(csv);
  const expected = '"姓名","备注"\r\n"林,一","换\n行""引号"""\r\n';
  assert.equal(files.bytes(room, csv.id).toString(), '\ufeff' + expected);
  assert.equal(files.read(room, csv.id).text, expected);
  for (const formula of ['=1+1', '  @LINK()', '＝1+1', '\u200b=1+1', '"+a"', '"\t=1+1"'])
    assert.throws(() => files.publish(room, first, { name: '危险.csv', format: 'csv', text: formula }), /包含公式/);
  assert.throws(() => files.publish(room, first, { name: '危险.csv', format: 'csv', text: '"x"oops' }), /CSV 内容/);
  const signed = files.publish(room, first, { name: '金额.csv', format: 'csv', rows: [['-30', 10]] });
  room.files.push(signed);
  assert.equal(files.read(room, signed.id).text, '"-30",10\r\n');

  for (const name of ['../逃逸.txt', '子/资料.txt', 'C:\\资料.txt', 'CON.txt', ' 资料.txt', '😀'.repeat(41) + '.txt'])
    assert.throws(() => files.publish(room, first, { name, format: 'txt', text: '值' }), /名称/);
  assert.throws(() => files.publish(room, first, { name: '错配.txt', format: 'html', text: page }), /格式不符/);
  assert.throws(() => files.publish(room, first, { name: '过长.txt', format: 'txt', text: '数据'.repeat(20_000) }), /过长/);
  assert.throws(() => files.publish(room, first, { name: '无效.xlsx', format: 'xlsx', rows: [[NaN]] }), /单元格/);
  assert.throws(() => files.publish(room, first, { name: '文稿.md', format: 'md', text: '![图](https://invalid.test/)' }), /Markdown/);
});

test('refuses directory symlinks and non-regular, hard-linked, or symbolic published files', t => {
  const { root, files, first, second, group, artifact } = fixture(t);
  const room = group();
  const target = join(root, 'outside');
  mkdirSync(target);
  const work = join(root, 'bots-work');
  symlinkSync(target, join(work, first, room.id));
  assert.throws(() => files.turn(first, room.id), /目录无效/);
  assert.deepEqual(readdirSync(target), []);

  const file = files.publish(room, second, { name: '纪要.txt', format: 'txt', text: '同样的内容' });
  room.files.push(file);
  const leaf = artifact(file);
  const outside = join(target, basename(leaf));
  writeFileSync(outside, files.bytes(room, file.id));
  unlinkSync(leaf);
  linkSync(outside, leaf);
  assert.throws(() => files.bytes(room, file.id), /文件无效/);
  unlinkSync(leaf);
  symlinkSync(outside, leaf);
  assert.throws(() => files.read(room, file.id), /ELOOP|no such file/i);
  unlinkSync(leaf);
  mkdirSync(leaf);
  assert.throws(() => files.read(room, file.id), /文件无效/);

  const shared = join(work, '.shared');
  renameSync(shared, join(work, 'old-shared'));
  symlinkSync(target, shared);
  assert.throws(() => files.bytes(room, file.id), /目录无效/);
});

test('stores private reference text separately from group turns and other Bots', t => {
  const { root, files, first, second, group } = fixture(t);
  assert.deepEqual(files.references(first), []);
  files.saveReference(first, '春日资料.md', '活动地点是临溪书店');
  files.saveReference(first, '春日资料.md', '活动地点是临溪书店');
  assert.deepEqual(new BotFiles(root).references(first), [{ name: '春日资料.md', text: '活动地点是临溪书店' }]);
  assert.deepEqual(files.references(second), []);
  assert.deepEqual(readdirSync(files.turn(first, group().id)), []);
  assert.throws(() => files.saveReference(first, '春日资料.md', '覆盖旧资料'), /名称重复/);
  assert.throws(() => files.saveReference(first, '../资料.md', '输入'), /名称无效/);
  assert.throws(() => files.saveReference(first, '内容.bin', '二进制\x00'), /纯文本/);
  const folder = join(root, 'bots-work', first, 'references');
  const leaf = join(folder, readdirSync(folder)[0]);
  const outside = join(root, 'outside-reference.json');
  writeFileSync(outside, readFileSync(leaf));
  unlinkSync(leaf);
  symlinkSync(outside, leaf);
  assert.throws(() => files.references(first), /ELOOP|no such file/i);
});
