import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { broadOverwriteTargetCount, criticalEffect } from '../src/pi/execution-approval';
import { mcpActionEffects, requestEffects, requestVersion } from '../src/pi/execution-impact';
import type { Pending } from '../src/pi/shared';

const qa = fileURLToPath(new URL('../../qa/risk_effects/', import.meta.url));
const workspace = '/friend-fixture';
const approval = (input: Partial<Pending>): Pending => ({
  id: 'request-1', callId: 'tool-1', kind: 'approval', title: '', detail: '', ...input,
});
const call = (target: string, args: Record<string, unknown>) =>
  approval({ tool: 'mcp_call', risk: 'external', target, detail: JSON.stringify(args) });
const critical = (request: Pending, root = workspace) => requestEffects(request, root).filter(criticalEffect);

function project(run: (path: string) => void) {
  mkdirSync(qa, { recursive: true });
  const root = mkdtempSync(join(qa, 'fixture-'));
  try { run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

test('ordinary file edits, navigation and checkout do not need a critical approval', () => {
  const path = join(workspace, 'index.ts');
  assert.deepEqual(requestEffects(approval({ tool: 'edit', target: path, risk: 'write',
    before: 'grant access', after: 'delete all files' }), workspace), [{ kind: 'write', target: path }]);
  assert.deepEqual(critical(approval({ tool: 'browser_open', risk: 'external', target: 'https://example.org/pay' })), []);
  assert.deepEqual(critical(approval({ tool: 'spawn_agent', risk: 'execute', target: path })), []);
  assert.deepEqual(critical(approval({ tool: 'project_publish', risk: 'write', target: path, before: 'v1', after: 'v2' })), []);
  assert.deepEqual(critical(approval({ tool: 'delete', risk: 'delete', target: path })), [{ kind: 'remove', target: path, irreversible: true }]);
});

test('a mixed MCP batch identifies the actual funds and permissions', () => {
  const payload = { operations: [
    { action: 'quote', amount: 280, fromAccount: 'A', toAccount: 'B', currency: 'CNY' },
    { action: 'transfer', amount: { value: '28.50', currency: 'CNY' }, fromAccount: 'A', toAccount: 'B' },
    { action: 'invite', resource: '公司资料', role: 'reader', recipient: 'reviewer@example.org' },
    { action: 'grant', resource: '生产项目', role: 'owner', recipient: 'maintainer@example.org' },
  ] };
  const effects = critical(call('business/batch', payload));
  assert.equal(effects.length, 2);
  assert.deepEqual(effects.find(effect => effect.kind === 'transfer'), {
    kind: 'transfer', money: true, target: 'A → B · 28.50 CNY',
  });
  assert.match(effects.find(effect => effect.kind === 'permission')!.target, /生产项目.*maintainer@example.org/);
  assert.equal(mcpActionEffects('business', 'batch', payload).filter(criticalEffect).length, 2);
});

test('permanent old export removal keeps each path and trash remains reversible', () => {
  const args = { permanent: true, folder: '旧版导出', paths: ['旧版导出/01.csv', '旧版导出/02.csv'], version: 'export-v1' };
  const effects = critical(call('files/delete_files', args));
  assert.deepEqual(effects.map(({ kind, target, irreversible }) => [kind, target, irreversible]),
    [['remove', args.paths[0], true], ['remove', args.paths[1], true]]);
  assert.ok(effects.every(effect => effect.unit === '份文件' && effect.voiceUnsafe !== true));
  const recycled = call('files/move_to_trash', { folder: args.folder, paths: args.paths });
  assert.equal(critical(recycled).length, 0);
  assert.ok(requestEffects(recycled, workspace).every(effect => effect.kind === 'remove' && !effect.irreversible));
  assert.equal(critical(call('files/delete_files', { folder: args.folder, paths: args.paths, mode: 'trash' })).length, 0);
});

test('record deletion preserves each exact record target with the record count unit', () => {
  const recordIds = ['一', '二', '三', '四'];
  const effects = critical(call('files/delete_records', { recordIds, permanent: true }));
  assert.deepEqual(effects.map(({ target, unit }) => [target, unit]), recordIds.map(id => [id, '项']));
  assert.ok(effects.every(effect => effect.voiceUnsafe !== true));
  const [unknown] = critical(call('files/delete_records', { filter: { all: true }, permanent: true }));
  assert.equal(unknown.voiceUnsafe, true);
  const [truncated] = critical(call('files/delete_records', { recordIds: ['合同…'], permanent: true }));
  assert.equal(truncated.voiceUnsafe, true);
});

test('cent and minor amounts retain exact denomination and precision', () => {
  const payment = (args: Record<string, unknown>) => critical(call('payments/pay', { to: 'TEST PAYEE', ...args }))[0];
  assert.deepEqual(payment({ amountCents: 1234, currency: 'USD' }), {
    kind: 'transfer', target: 'TEST PAYEE · 12.34 USD', money: true,
  });
  assert.equal(payment({ amountCents: 1230, currency: 'USD' }).target, 'TEST PAYEE · 12.30 USD');
  assert.equal(payment({ amountMinor: '1234', currency: 'KWD' }).target, 'TEST PAYEE · 1.234 KWD');
  assert.equal(payment({ amountMinor: 1234, currency: 'JPY' }).target, 'TEST PAYEE · 1234 JPY');
  assert.equal(payment({ amountMinor: '90071992547409931234', currency: 'USD' }).target,
    'TEST PAYEE · 900719925474099312.34 USD');
  assert.equal(payment({ amount: { minorUnits: 1234, currency: 'USD' } }).target, 'TEST PAYEE · 12.34 USD');
  const unknown = payment({ amountMinor: 1234, currency: 'XZZ' });
  assert.equal(unknown.target, 'TEST PAYEE · 1234 最小单位 XZZ');
  assert.equal(unknown.voiceUnsafe, true);
  assert.equal(payment({ amountMinor: 1234 }).target, 'TEST PAYEE · 1234 最小单位');
  assert.equal(payment({ amountMinor: 1234 }).voiceUnsafe, true);
  assert.equal(payment({ amountCents: 1234, amount: 30, currency: 'USD' }).voiceUnsafe, true);
});

test('incomplete or shared-total payment keeps the critical decision and disables voice approval', () => {
  const affects = (args: Record<string, unknown>) => critical(call('payments/pay', args));
  assert.equal(affects({ amount: 12.34, currency: 'USD' })[0].voiceUnsafe, true);
  assert.equal(affects({ to: '支付方', currency: 'USD' })[0].voiceUnsafe, true);
  assert.equal(affects({ to: '支付…', amount: 12.34, currency: 'USD' })[0].voiceUnsafe, true);
  const [shared, next] = affects({ recipients: ['A', 'B'], amountCents: 1234, currency: 'USD' });
  assert.equal(next, undefined);
  assert.equal(shared.target, 'A、B · 12.34 USD');
  assert.equal(shared.voiceUnsafe, true);
  const distinct = affects({ operations: [
    { action: 'pay', to: 'A', amountCents: 1234, currency: 'USD' },
    { action: 'pay', to: 'B', amountCents: 2345, currency: 'USD' },
  ] });
  assert.deepEqual(distinct.map(effect => effect.target), ['A · 12.34 USD', 'B · 23.45 USD']);
});

test('public sensitive content requires confirmation; private and non-sensitive sharing do not', () => {
  const args = { resource: '市场材料', path: 'exports/.env', visibility: 'public', role: 'reader' };
  assert.ok(critical(call('files/share_document', args)).some(effect => effect.kind === 'publish' && effect.sensitive));
  assert.equal(critical(call('files/share_document', { ...args, visibility: 'private' })).length, 0);
  assert.equal(critical(call('files/share_document', { ...args, path: 'exports/.env.example' })).length, 0);
  const nested = call('drive/updatePermission', { fileId: '工资单', classification: 'restricted', permission: { type: 'anyone', role: 'reader' } });
  assert.ok(critical(nested).some(effect => effect.kind === 'publish'));
  const attachment = { channel: 'public', attachments: [{ id: 'v1', classification: 'confidential' }] };
  assert.ok(critical(call('messages/post', attachment)).some(effect => effect.kind === 'publish'));
  assert.equal(critical(call('messages/create_draft', attachment)).length, 0);
});

test('only broad replacement or explicit permanent removal triggers a destructive decision', () => {
  const payload = { action: 'overwrite', fileIds: Array.from({ length: broadOverwriteTargetCount }, (_, i) => `file-${i}`) };
  assert.ok(critical(call('files/write', payload)).some(effect => effect.kind === 'write' && effect.broad));
  assert.equal(critical(call('files/write', { ...payload, fileIds: ['file-0'] })).length, 0);
  assert.equal(critical(call('files/revoke_permission', { fileId: 'project', role: 'reader', principal: 'reviewer' })).length, 0);
  const singleDoc = call('docs/batchUpdate', { documentId: 'report', requests: [{ replaceAllText: { text: 'updated' } }] });
  assert.equal(critical(singleDoc).length, 0);
  const namedBatch = call('docs/batchUpdate', { ...payload, action: 'batch', requests: [{ replaceAllText: { text: 'updated' } }] });
  assert.ok(critical(namedBatch).some(effect => effect.kind === 'write' && effect.broad));
});

test('the full irreversible overwrite scope is equivalent for arrays and split batch operations', () => {
  const paths = Array.from({ length: broadOverwriteTargetCount + 3 }, (_, i) =>
    `project/${'archive/'.repeat(24)}report-${i}.csv `);
  const array = call('files/batch', { action: 'overwrite', paths });
  const operations = call('files/batch', { operations: paths.map(path => ({ action: 'overwrite', path })) });
  const groups = call('files/batch', { batch: { requests: [
    { action: 'overwrite', paths: paths.slice(0, 5) },
    { action: 'overwrite', paths: paths.slice(5) },
  ] } });
  const expected = paths.map(target => ({ kind: 'write', target, irreversible: true, broad: true }));
  assert.deepEqual(critical(array), expected);
  assert.deepEqual(critical(operations), expected);
  assert.deepEqual(critical(groups), expected);
  assert.notEqual(requestVersion(array, workspace), requestVersion(call('files/batch', {
    action: 'overwrite', paths: [...paths.slice(0, -1), paths.at(-1)!.replace('report-', 'changed-')],
  }), workspace));
});

test('an ordinary edit, duplicate reference or container metadata cannot increase the irreversible object count', () => {
  const paths = Array.from({ length: broadOverwriteTargetCount - 1 }, (_, i) => `project/report-${i}.csv`);
  const operations = paths.map(path => ({ action: 'overwrite', target: { path, name: 'A label', id: String(path) } }));
  const payload = { folder: 'project', operations: [
    ...operations,
    { action: 'overwrite', path: paths[0] },
    { action: 'edit', path: 'project/notes.txt' },
  ] };
  assert.deepEqual(critical(call('files/batch', payload)), []);
  const overwritten = requestEffects(call('files/batch', payload), workspace).filter(effect => effect.irreversible);
  assert.deepEqual(overwritten.map(effect => effect.target), paths);
  assert.deepEqual(critical(call('files/batch', {
    operation: 'overwrite', operations: [...paths.map(path => ({ path })), { action: 'edit', path: 'project/notes.txt' }],
  })), []);
  assert.deepEqual(critical(call('files/batch', {
    ...payload, operations: [...payload.operations, { action: 'overwrite', path: 'project/last.csv' }],
  })).map(effect => effect.target), [...paths, 'project/last.csv']);
  const folders = Array.from({ length: broadOverwriteTargetCount }, (_, i) => `folder-${i}`);
  assert.deepEqual(critical(call('files/batch', {
    operations: folders.map(folder => ({ action: 'overwrite', folder, path: 'same.csv' })),
  })).map(effect => effect.target), folders.map(folder => `${folder}/same.csv`));
});

test('prose and misleading tool titles do not supply actual effect evidence', () => {
  const memo = { title: 'Funding review', content: 'Delete the test project, transfer CNY 400 and grant Admin.' };
  assert.deepEqual(critical(call('notes/create', memo)), []);
  assert.deepEqual(critical(call('files/delete', { query: 'Show me how a draft deletion works' })), []);
  assert.deepEqual(critical(call('billing/send_invoice', { from: 'example', recipient: 'vendor', amount: 400, currency: 'CNY' })), []);
  assert.deepEqual(critical(call('bank/preview_transfer', { fromAccount: 'A', toAccount: 'B', amount: 400, currency: 'CNY' })), []);
});

test('version binds the operation, provider object and immutable arguments independent of the presentation title', () => {
  const request = call('money/transfer', { amount: 28, currency: 'CNY', recipient: 'B', version: 'provider-1' });
  const version = requestVersion(request, workspace);
  assert.equal(requestVersion({ ...request, title: '预览' }, workspace), version);
  assert.notEqual(requestVersion({ ...request, detail: request.detail.replace('provider-1', 'provider-2') }, workspace), version);
  assert.notEqual(requestVersion({ ...request, detail: request.detail.replace('28', '280') }, workspace), version);
  assert.notEqual(requestVersion({ ...request, target: 'money-alt/transfer' }, workspace), version);
});

test('bound local target invalidates after an in-place edit or a replacement', () => {
  project(root => {
    const path = join(root, 'report.csv');
    const request = approval({ tool: 'delete', risk: 'delete', target: path });
    writeFileSync(path, 'before');
    const before = requestVersion(request, root);
    writeFileSync(join(dirname(path), 'unrelated'), 'unrelated');
    assert.equal(requestVersion(request, root), before);
    writeFileSync(path, 'longer test data');
    const edited = requestVersion(request, root);
    assert.notEqual(edited, before);
    writeFileSync(join(root, 'new.csv'), 'longer test data');
    renameSync(join(root, 'new.csv'), path);
    assert.notEqual(requestVersion(request, root), edited);
  });
});

test('foreground, background and project tests use the shell effects and the test manifest version', () => {
  project(root => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'sh scripts/check.sh' } }));
    mkdirSync(join(root, 'scripts'));
    const script = join(root, 'scripts', 'check.sh');
    writeFileSync(script, "printf '%s\\n' 'rm -r example'\n");
    const pending = approval({ tool: 'run_tests', risk: 'execute', detail: 'sh scripts/check.sh', target: root });
    assert.equal(critical(pending, root).length, 0);
    const version = requestVersion(pending, root);
    writeFileSync(script, 'rm example.txt\n');
    assert.notEqual(requestVersion(pending, root), version);
    for (const tool of ['run_tests', 'run_shell', 'start_job']) {
      assert.deepEqual(critical({ ...pending, tool }, root).map(effect => effect.target), [join(root, 'example.txt')]);
    }
    const scriptVersion = requestVersion(pending, root);
    writeFileSync(join(root, 'package.json'), '{"scripts":{"test":"echo changed"}}');
    assert.notEqual(requestVersion(pending, root), scriptVersion);
  });
});
