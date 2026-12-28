import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createPiSettings } from '../src/pi/settings';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'friend-mcp-review-'));
  let changed = 0;
  const settings = createPiSettings(
    root,
    () => {
      changed++;
    },
    { env: {} },
  );
  t.after(async () => {
    await settings.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    settings,
    file: join(root, 'pi-settings', 'resources', 'mcp.json'),
    changed: () => changed,
    preview: async (value: string, replace = false) =>
      (await settings.act({ type: 'resource', op: 'previewMcp', value, replace })).review!,
    apply: (value: string, reviewId: string, confirmReplace?: boolean) =>
      settings.act({ type: 'resource', op: 'applyMcp', value, reviewId, confirmReplace }),
  };
}

const original = JSON.stringify({
  mcpServers: {
    reports: { command: 'reader', args: ['private-arg'], env: { PARAM: 'private-env' } },
    inactive: { command: 'inactive-program', enabled: false },
  },
  $note: 'local-only',
});
const addition = JSON.stringify({
  mcpServers: {
    docs: { url: 'https://example.com/path?code=private-query', headers: { Name: 'private-header' } },
  },
});

test('MCP preview parses only, returns a safe change list, and addition retains prior private and disabled services', async (t) => {
  const { preview, file, apply, changed, settings } = fixture(t);
  const first = await preview(original);
  assert.equal(existsSync(file), false);
  assert.equal(changed(), 0);
  assert.deepEqual(
    first.services.map((item) => item.change),
    ['add', 'add'],
  );
  assert.doesNotMatch(JSON.stringify(first), /private-|local-only|inactive-program/);
  await apply(original, first.id);
  const snapshot = readFileSync(file, 'utf8');
  const second = await preview(addition);
  assert.equal(readFileSync(file, 'utf8'), snapshot);
  assert.equal(changed(), 1);
  assert.deepEqual(second.services, [
    { name: 'docs', change: 'add', launch: 'https://example.com' },
    { name: 'reports', change: 'keep' },
    { name: 'inactive', change: 'keep' },
  ]);
  await apply(addition, second.id);
  assert.equal(changed(), 2);
  const result = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(result.mcpServers.reports, JSON.parse(original).mcpServers.reports);
  assert.equal(result.mcpServers.inactive.enabled, false);
  assert.equal(result.$note, 'local-only');
  assert.deepEqual(settings.get().resources?.servers, ['reports', 'docs']);
  assert.doesNotMatch(JSON.stringify(settings.get()), /private-/);
  await assert.rejects(apply(addition, second.id), /重新预览/);
  await assert.rejects(preview(original), /同名/);
  await assert.rejects(preview('{"mcpServers":{"inactive":{"command":"app"}}}'), /同名/);
});

test('Global replacement requires a second decision, including an explicit empty configuration', async (t) => {
  const { preview, file, apply, changed } = fixture(t);
  await apply(original, (await preview(original)).id);
  const next = '{"mcpServers":{"reports":{"command":"new"}}}';
  const confirm = await preview(next, true);
  assert.deepEqual(
    confirm.services.map((item) => item.change),
    ['replace', 'remove'],
  );
  await assert.rejects(apply(next, confirm.id), /单独确认/);
  assert.equal(changed(), 1);
  assert.equal(readFileSync(file, 'utf8').trim(), original);
  await apply(next, confirm.id, true);
  assert.equal(readFileSync(file, 'utf8').trim(), next);
  const empty = '{"mcpServers":{}}';
  await assert.rejects(preview(empty), /要添加的服务/);
  await assert.rejects(preview('{}', true), /检查/);
  const remove = await preview(empty, true);
  await assert.rejects(apply(empty, remove.id), /单独确认/);
  await apply(empty, remove.id, true);
  assert.equal(readFileSync(file, 'utf8').trim(), empty);
});

test('Reviews reject edited drafts, superseded requests, stale files, invalid imports and oversized input', async (t) => {
  const { preview, file, apply, changed } = fixture(t);
  const first = await preview(original);
  await assert.rejects(apply(addition, first.id), /重新预览/);
  const second = await preview(original);
  await assert.rejects(apply(original, first.id), /重新预览/);
  await apply(original, second.id);
  const stale = await preview(addition, true);
  writeFileSync(file, '{"mcpServers":{"other":{"command":"local"}}}');
  await assert.rejects(apply(addition, stale.id, true), /全局配置已变化/);
  assert.equal(changed(), 1);
  assert.match(readFileSync(file, 'utf8'), /other/);
  await assert.rejects(
    preview('{"mcpServers":{"bad":{"secret-field":"private-info"}}}'),
    (e) => e instanceof Error && !/private-info|secret-field/.test(e.message),
  );
  await assert.rejects(preview('字'.repeat(30000)), /64 KiB/);
});

test('A review cannot be committed after its ten minute window', async (t) => {
  const { preview, file, apply } = fixture(t);
  const first = await preview(original);
  const expired = Date.now() + 600_001;
  t.mock.method(Date, 'now', () => expired);
  await assert.rejects(apply(original, first.id), /预览过期/);
  assert.equal(existsSync(file), false);
});
