import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadLocalWorkPlugins, LocalWorkHookBlocked, runLocalAfterHooks, runLocalBeforeHooks } from '../src/cli/local-plugin';
import { prepareWorkExtension } from '../src/pi/work-extensions';

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'friend-work-plugin-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'work');
  const local = join(root, 'local');
  mkdirSync(project);
  mkdirSync(local);
  const manifest = (overrides: Record<string, unknown> = {}, filename = 'plugin.json') => {
    const path = join(local, filename);
    writeFileSync(path, JSON.stringify({ version: 1, name: 'review-kit', projectRoot: project, ...overrides }));
    return path;
  };
  return { root, project, local, manifest };
}

test('explicit local kit bundles multiple text commands and roles with before and after hooks', t => {
  const { project, manifest } = setup(t);
  const path = manifest({
    commands: [
      { name: 'review', body: 'Review this change.\nList concrete findings.', description: 'Review a change' },
      { name: 'verify', body: 'Verify the local evidence.' },
    ],
    roles: [
      { name: 'reviewer', body: 'Write concise observations.' },
      { name: 'auditor', body: 'Separate observed facts and assumptions.' },
    ],
    hooks: [
      { name: 'release', event: 'beforeRun', action: 'deny', inputContains: 'publish now', text: 'Use the release workflow.' },
      { name: 'scope', event: 'beforeRun', action: 'addContext', text: 'Check the agreed project scope.' },
      { name: 'check', event: 'afterRun', action: 'notice', status: 'success', resultContains: 'FOLLOW_UP', text: 'Inspect the reported follow-up.' },
      { name: 'failed', event: 'afterRun', action: 'notice', status: 'error', text: 'Check local diagnostics.' },
    ],
  });
  const loaded = loadLocalWorkPlugins([path], project);
  assert.equal(loaded.entries.length, 9);
  assert.equal(loaded.entries[0].id, 'local/plugin/review-kit');
  assert.equal(loaded.entries[0].path, realpathSync(path));
  assert.equal(loaded.entries[1].support, 'prompt');
  assert.equal(loaded.entries[5].support, 'declarative');
  assert.equal(loaded.prompts[0].body, 'Review this change.\nList concrete findings.');
  assert.deepEqual(loaded.prompts.map(({ entry }) => entry.id), [
    'local/plugin/review-kit/command/review',
    'local/plugin/review-kit/command/verify',
    'local/plugin/review-kit/role/reviewer',
    'local/plugin/review-kit/role/auditor',
  ]);
  assert.deepEqual(loaded.prompts[0].entry.revision, loaded.entries[0].revision);
  assert.throws(() => runLocalBeforeHooks(loaded.hooks, 'expanded prompt', '/review publish now'), {
    name: LocalWorkHookBlocked.name,
    message: /已阻止运行.*Use the release workflow/,
  });
  assert.match(runLocalBeforeHooks(loaded.hooks, 'expanded prompt', '/review'), /Check the agreed project scope\.\n\nexpanded prompt$/u);
  assert.deepEqual(runLocalAfterHooks(loaded.hooks, { status: 'success', text: 'No findings.' }), []);
  assert.deepEqual(runLocalAfterHooks(loaded.hooks, { status: 'success', text: 'FOLLOW_UP secret result' }), [
    '[Work hook review-kit/check] Inspect the reported follow-up.',
  ]);
  assert.deepEqual(runLocalAfterHooks(loaded.hooks, { status: 'error', text: 'FOLLOW_UP secret result' }), [
    '[Work hook review-kit/failed] Check local diagnostics.',
  ]);
});

test('explicit plugin command and role use the normal Work prompt preparation path', async t => {
  const { project, manifest } = setup(t);
  const path = manifest({
    commands: [{ name: 'review', body: 'Review $1 with $ARGUMENTS.' }],
    roles: [{ name: 'reviewer', body: 'State $1 literally in the role.' }],
    hooks: [{ name: 'context', event: 'beforeRun', action: 'addContext', text: 'Project convention.' }],
  });
  const loaded = loadLocalWorkPlugins([path], project);
  const options = { workspace: project, pluginPrompts: loaded.prompts };
  const command = await prepareWorkExtension(options, loaded.prompts[0].entry.id, ['report.pdf']);
  const role = await prepareWorkExtension(options, loaded.prompts[1].entry.id, ['report.pdf']);
  assert.match(command.prompt, /Review report\.pdf with report\.pdf\./u);
  assert.match(role.prompt, /State \$1 literally in the role\./u);
  assert.match(runLocalBeforeHooks(loaded.hooks, command.prompt, 'report.pdf'), /Project convention\.\n\n[\s\S]*Review report\.pdf/u);
  await assert.rejects(prepareWorkExtension({ workspace: project }, loaded.prompts[0].entry.id), /未找到可用的文本扩展/);
});

test('omission, disabled manifest and disabled hook do not affect input or output', t => {
  const { project, manifest } = setup(t);
  const disabled = manifest({ enabled: false, hooks: [{ name: 'always-block', event: 'beforeRun', action: 'deny', text: 'Blocked.' }] });
  assert.deepEqual(loadLocalWorkPlugins([], project), { entries: [], prompts: [], hooks: [] });
  const retired = loadLocalWorkPlugins([disabled], project);
  assert.deepEqual(retired.entries.map(entry => entry.support), ['disabled']);
  assert.deepEqual(retired.hooks, []);
  const path = manifest({
    hooks: [
      { name: 'before', enabled: false, event: 'beforeRun', action: 'deny', text: 'Blocked.' },
      { name: 'after', enabled: false, event: 'afterRun', action: 'notice', text: 'Notice.' },
    ],
  });
  const loaded = loadLocalWorkPlugins([path], project);
  assert.deepEqual(loaded.entries.map(entry => entry.support), ['declarative', 'disabled', 'disabled']);
  assert.equal(runLocalBeforeHooks(loaded.hooks, 'same input'), 'same input');
  assert.deepEqual(runLocalAfterHooks(loaded.hooks, { status: 'success', text: 'same output' }), []);
});

test('a selected local plugin cannot turn shell interpolation into a model prompt', async t => {
  const { project, manifest } = setup(t);
  const path = manifest({ commands: [{ name: 'check', body: '检查：!`echo example`' }] });
  const loaded = loadLocalWorkPlugins([path], project);
  assert.equal(loaded.prompts[0].entry.support, 'inspect-only');
  await assert.rejects(prepareWorkExtension({ workspace: project, pluginPrompts: loaded.prompts },
    loaded.prompts[0].entry.id), /Shell 插值/);
});

test('manifest is bound to the canonical directory of the selected project', t => {
  const { root, project, manifest } = setup(t);
  const path = manifest();
  const other = join(root, 'other');
  const alias = join(root, 'alias');
  mkdirSync(other);
  symlinkSync(project, alias);
  assert.equal(loadLocalWorkPlugins([path], alias).entries.length, 1);
  assert.throws(() => loadLocalWorkPlugins([path], other), /与当前 Work 项目不匹配/);
  assert.throws(() => loadLocalWorkPlugins([manifest({ projectRoot: '.' })], project), /应为项目的绝对目录/);
});

test('linked, oversized, malformed, script-based, and malformed policy inputs fail without executing code', t => {
  const { project, local, manifest } = setup(t);
  const path = manifest();
  const link = join(local, 'link.json');
  symlinkSync(path, link);
  assert.throws(() => loadLocalWorkPlugins([link], project), /无法读取 UTF-8 普通文件/);
  writeFileSync(path, Buffer.alloc(129 * 1024, 32));
  assert.throws(() => loadLocalWorkPlugins([path], project), /文件超出容量上限/);
  writeFileSync(path, '{"secret":"do-not-log",');
  assert.throws(() => loadLocalWorkPlugins([path], project), error => {
    assert.match(String(error), /JSON 格式无效/);
    assert.doesNotMatch(String(error), /do-not-log/);
    return true;
  });
  const marker = join(project, 'script-ran');
  const script = join(local, 'script.mjs');
  writeFileSync(script, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'should never run');`);
  assert.throws(
    () => loadLocalWorkPlugins([manifest({ hooks: [{ name: 'script', event: 'beforeRun', action: 'script', text: script }] })], project),
    /不支持的事件或动作/,
  );
  assert.equal(existsSync(marker), false);
  assert.throws(
    () => loadLocalWorkPlugins([manifest({ hooks: [{ name: 'after', event: 'afterRun', action: 'notice', inputContains: 'wrong phase', text: 'Check.' }] })], project),
    /仅适用于 beforeRun/,
  );
  assert.throws(
    () => loadLocalWorkPlugins([manifest({ hooks: [{ name: 'after', event: 'afterRun', action: 'notice', text: 'Escape\x1b[2J' }] })], project),
    /不支持的控制字符/,
  );
  assert.throws(() => loadLocalWorkPlugins([manifest({ exec: script })], project), /含不支持的字段/);
});

test('plugin sets are deterministic and fail before prompt use on duplicate names or excessive context', t => {
  const { project, manifest } = setup(t);
  const before = (name: string, text: string) => ({ name, event: 'beforeRun', action: 'addContext', text });
  const first = manifest({ commands: [{ name: 'review', body: 'First.' }], hooks: [before('first', 'Context one.')] }, 'first.json');
  const second = manifest({ name: 'other', commands: [{ name: 'inspect', body: 'Second.' }], hooks: [before('second', 'Context two.')] }, 'second.json');
  const loaded = loadLocalWorkPlugins([first, second], project);
  assert.match(runLocalBeforeHooks(loaded.hooks, 'Task'), /Context one\.[\s\S]*Context two\.[\s\S]*Task$/u);
  assert.throws(() => loadLocalWorkPlugins([first, first], project), /与另一项重名/);
  const duplicateCommand = manifest({ name: 'other', commands: [{ name: 'Review', body: 'Second.' }] }, 'second.json');
  assert.throws(() => loadLocalWorkPlugins([first, duplicateCommand], project), /commands\[0\]\.name 与另一项重名/);
  const oversizedContext = manifest({ hooks: Array.from({ length: 9 }, (_, index) => before(`more-${index}`, 'x'.repeat(2048))) });
  assert.throws(() => runLocalBeforeHooks(loadLocalWorkPlugins([oversizedContext], project).hooks, 'Task'), /项目约定超出 16 KiB/);
});
