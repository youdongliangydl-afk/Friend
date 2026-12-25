// Local fixtures only. Run live/model-backed checks explicitly and independently.
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifySource, sha256 } from '../scripts/pi-runtime.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const all = [
  'doro-desktop',
  'doro-modes-desktop',
  'doro-mac-desktop',
  'computer-use-desktop',
  'voice-desktop',
  'doro-automation-desktop',
  'doro-browser',
  'capability-panel-desktop',
  'bunny-create-desktop',
  'capabilities-desktop',
  'ptc-batch-desktop',
  'child-report-desktop',
  'goal-progress-desktop',
  'trajectory-desktop',
  'create-mode-desktop',
  'session-goal-desktop',
  'team-jobs-desktop',
  'queue-edit-desktop',
  'subagent-followup-desktop',
  'note-workflow-desktop',
  'memory-delay-desktop',
  'document-preview-desktop',
  'questions-desktop',
  'model-library-desktop',
  'submission-desktop',
  'matter-labels-desktop',
  'quota-desktop',
  'desktop',
  'bunny-quota-desktop',
  'suggestions-desktop',
  'bunny-deliveries-desktop',
  'diff-desktop',
  'finder-desktop',
  'preferences',
  'background',
  'compact-panels',
  'reading-desktop',
  'citations-desktop',
  'matter-status-desktop',
  'appearance-rows-desktop',
  'model-picker-desktop',
  'model-headers-desktop',
  'model-gemini-desktop',
  'terminal-tasks-desktop',
  'mcp-probe-desktop',
  'plugin-filter-desktop',
  'model-levels-desktop',
  'trace-actions-desktop',
  'generated-ui-desktop',
  '084-living-desktop',
  '086-images-desktop',
  '087-checkpoint-desktop',
  '087-delivery-desktop',
  '087-visual-desktop',
  '085-widget-audit-desktop',
  '085-warm-prefix-desktop',
  'bunny-recovery-desktop',
  'codemode-desktop',
  'advisor-desktop',
  'compression-desktop',
  'reactions-desktop',
  'scope-desktop',
  'assistant-pause-desktop',
  'activity-desktop',
  'wallpaper-desktop',
  'review-chain-desktop',
  'suggestion-scroll-desktop',
  'live-run-desktop',
  'activity-list-desktop',
  'turn-files-desktop',
  'bunny-cards-desktop',
  'captures-desktop',
  'file-cards-desktop',
  'materials-desktop',
  'bulk-archive-desktop',
  'graph-assets-desktop',
  'browser-settings-desktop',
  'storage-desktop',
  'reply-desktop',
  'slash-desktop',
  'excerpt-desktop',
  'handoff-desktop',
  'agents-desktop',
  'input-desktop',
  'pdf-attachment-desktop',
  'office-attachment-desktop',
  'retry-desktop',
  'terminal-overview-desktop',
  'image-retry-desktop',
  'early-compaction-desktop',
  'project-instructions-desktop',
  'long-paste-desktop',
  'model-proxy-desktop',
  '413-auto-desktop',
  'draft-attachment-restore-desktop',
  'read-image-desktop',
  'read-image-413-desktop',
  'bunny-round-budget-desktop',
  'archived-delete-desktop',
  'session-tool-trust-desktop',
  'bunny-export-desktop',
  'compaction-visibility-desktop',
  'session-export-desktop',
  'keys-and-terminal',
  'search-desktop',
  'plugin-desktop',
  'edit-desktop',
  'assistant-desktop',
  'assistant-settings',
  'interaction',
  'shortcut-desktop',
  'trace-desktop',
  'session-navigation',
  'presence-desktop',
  'startup',
  'sidebar',
  'organization-desktop',
  'switch-project-desktop',
  'layout',
  'onboarding',
  'appearance-desktop',
  'adopt',
  'matter-desktop',
  'exit',
  'model-import',
  'browser',
  'startup-dev',
  'turn-rail-desktop',
  'compact',
  'prepare-desktop',
  'workspace-restart',
];
const [exe, ...raw] = process.argv.slice(2);
if (!exe || exe.startsWith('-')) throw Error('请传入打包后的 Friend 可执行文件路径。');
const executable = resolve(exe);
const dist = resolve(dirname(executable), '../Resources/app/dist-pi');
const manifest = JSON.parse(readFileSync(join(dist, 'build-info.json')));
await verifySource(root, manifest);
for (const [name, hash] of Object.entries(manifest.files)) {
  if (sha256(readFileSync(join(dist, name))) !== hash) throw Error('打包产物与清单不符 ' + name);
}
const timing = ['launch-stages', 'first-response-desktop', 'compose-response'];
const selectable = [...all, ...timing];
let timingRun = false,
  failedFrom = null;
const options = [];
for (let i = 0; i < raw.length; i++) {
  const arg = raw[i];
  if (arg === '--timing') {
    timingRun = true;
    continue;
  }
  if (arg === '--failed-from') {
    const value = raw[++i];
    if (!value || value.startsWith('--')) throw Error('--failed-from 需要传入上次的 batch.json 路径。');
    if (failedFrom) throw Error('--failed-from 只能指定一次。');
    failedFrom = value;
    continue;
  }
  if (arg.startsWith('--')) throw Error('不支持的选项 ' + arg);
  options.push(arg);
}
// The previous record may live in an evidence directory next to the repository,
// so the path is taken as given (relative to cwd or absolute). Its contents are
// never turned into paths or commands: every name must be a known group.
function readFailed(file) {
  const resolved = resolve(file);
  if (!resolved.endsWith('.json')) throw Error('--failed-from 需要传入 batch.json 文件。');
  if (!existsSync(resolved)) throw Error('找不到上次的验收记录 ' + resolved);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(resolved, 'utf8'));
  } catch {
    throw Error('无法解析上次的验收记录 ' + resolved);
  }
  if (!parsed || !Array.isArray(parsed.checks)) throw Error('上次的验收记录缺少 checks 列表 ' + resolved);
  const names = [];
  for (const check of parsed.checks) {
    const name = check && check.name;
    if (typeof name !== 'string' || !selectable.includes(name))
      throw Error('上次记录包含未知验收组 ' + String(name));
    if ((check.exit || check.signal) && !names.includes(name)) names.push(name);
  }
  return names;
}
const selected = new Set(options);
for (const name of selected) if (!selectable.includes(name)) throw Error('未知本地验收组 ' + name);
if (failedFrom && selected.size) throw Error('--failed-from 不能与组名同时使用。');
if (failedFrom) {
  for (const name of readFailed(failedFrom)) selected.add(name);
  if (!selected.size) {
    console.log('上次记录中没有失败的组，无需复测。');
    process.exit(0);
  }
}
const queue = all.filter((name) => !selected.size || selected.has(name));
// Timing groups stay on the wall clock, so they only run when asked for, or when
// a previous failure (or explicit selection) names them for a focused re-check.
const timingQueue = timingRun ? timing : selected.size ? timing.filter((name) => selected.has(name)) : [];
if (failedFrom) console.log('复测上次失败组', [...selected].join(' '));
const concurrency = Number(process.env.FRIEND_TEST_JOBS || 4);
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 6)
  throw Error('并发数请选择 1 到 6。');
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT || join(root, 'output', 'desktop-' + Date.now()));
mkdirSync(output, { recursive: true, mode: 0o700 });
const summary = join(output, 'suite.json');
if (existsSync(summary) || existsSync(join(output, 'batch.json')))
  throw Error('请为本次验收指定新的输出目录，保留之前的记录。');
const results = {};
const audit = {
  sourceSha256: manifest.sourceSha256,
  executable,
  concurrency,
  startedAt: new Date().toISOString(),
  planned: queue.length + timingQueue.length,
  checks: [],
  passed: false,
};
const persist = () => writeFileSync(join(output, 'batch.json'), JSON.stringify(audit, null, 2));
persist();
async function run(name) {
  const start = Date.now();
  const target =
    name === 'startup-dev' ? 'startup' : name === 'compose-response' ? 'first-response-desktop' : name;
  const args = ['test/pi-' + target + '.mjs'];
  if (!['startup-dev', 'browser'].includes(name)) args.push(executable);
  if (name === 'compose-response') args.push('--compose');
  const log = createWriteStream(join(output, name + '.log'), { mode: 0o600 });
  await new Promise((ok, bad) => {
    log.once('open', ok);
    log.once('error', bad);
  });
  let signal;
  const exit = await new Promise((ok, bad) => {
    const child = spawn(process.execPath, args, {
      cwd: root,
      env: { ...process.env, FRIEND_PI_TEST_OUTPUT: output },
      stdio: ['ignore', log, log],
    });
    child.once('error', bad);
    child.once('exit', (code, sig) => {
      signal = sig;
      ok(code ?? 1);
    });
  });
  log.end();
  const elapsedMs = Date.now() - start;
  results[name] = exit;
  audit.checks.push({ name, exit, signal, elapsedMs, args });
  persist();
  console.log(new Date().toTimeString().slice(0, 8), name, exit, (elapsedMs / 1000).toFixed(1));
}
// Keep wall-clock samples separate from concurrent load. Session preparation and workspace restoration use the focused window.
for (const name of timingQueue) await run(name);
// The turn preview deliberately closes on window blur. Keep other Electron windows from stealing focus.
const foreground = ['prepare-desktop', 'workspace-restart', 'slash-desktop', 'turn-rail-desktop'];
const normal = queue.filter((name) => !foreground.includes(name));
await Promise.all(
  Array.from({ length: Math.min(concurrency, normal.length) }, async () => {
    while (normal.length) await run(normal.shift());
  }),
);
for (const name of foreground) if (queue.includes(name)) await run(name);
const failed = Object.keys(results).filter((name) => results[name]);
audit.passed = !failed.length;
audit.finishedAt = new Date().toISOString();
persist();
writeFileSync(summary, JSON.stringify(results, null, 2));
console.log('通过', audit.checks.length - failed.length, '/', audit.checks.length, output);
if (failed.length) {
  console.error('未通过', failed.join(' '));
  process.exitCode = 1;
}
