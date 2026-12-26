import { isAbsolute, posix, relative } from 'node:path';
import type { Message } from './shared';
import { excerpt } from './trajectory-summary';

export interface BuildReceipt {
  id: string;
  command: string;
  cwd: string;
  exitCode: number;
  callId: string;
  timeoutMs?: number;
}

export interface BuildFailure extends BuildReceipt {
  locations: { path: string; line: number; code?: string }[];
  configuration: string[];
}

export interface FollowupPatch {
  path: string;
  oldText: string;
  newText: string;
}

const buildCommand = /^(?:(?:npm|pnpm|yarn|bun) run (?:build|check)|(?:pnpm|yarn|bun) (?:build|check)|(?:npx )?tsc(?: --noEmit)?|cargo build|go build(?: \.\/\.\.\.)?|make build)$/;
const sourceExtension = /\.(?:[cm]?[jt]sx?|vue|svelte|css|scss|rs|go|py|java|kt|swift|c|cc|cpp|h|hpp)$/i;
const pathPattern = /^[a-zA-Z0-9_@.-]+(?:\/[a-zA-Z0-9_@.-]+)*$/;
const restrictedPath = /(?:^|\/)(?:\.[^/]*|node_modules|credentials?|secrets?|private)(?:\/|\.|$)/i;

function safePath(path: string): boolean {
  return path.length <= 256 && pathPattern.test(path) && !restrictedPath.test(path);
}

export function buildCoordinates(message: Message): Pick<BuildReceipt, 'command' | 'cwd' | 'callId'> | undefined {
  if (
    message.role !== 'tool' || message.tool !== 'run_shell' || !message.callId || message.priorWorkspace ||
    !message.command || !buildCommand.test(message.command.trim())
  ) return;
  const cwd = message.cwd ?? '.';
  if (cwd !== '.' && !safePath(cwd)) return;
  return { command: message.command.trim(), cwd, callId: message.callId };
}

export function buildReceipt(message: Message): BuildReceipt | undefined {
  const coordinates = buildCoordinates(message);
  if (!coordinates || message.running || message.termination || !Number.isSafeInteger(message.exitCode)) return;
  const exitCode = message.exitCode!;
  if (exitCode === 0 ? message.error || message.outcome !== 'ok' : exitCode < 0 || message.error !== true || message.outcome !== 'error')
    return;
  const timeoutMs = message.timeoutMs;
  return { id: message.id, exitCode, ...coordinates,
    ...(typeof timeoutMs === 'number' && Number.isSafeInteger(timeoutMs) && timeoutMs >= 1000 && { timeoutMs }),
  };
}

function output(text: string): string {
  try {
    if (text.length > 200_000) return '';
    const data = JSON.parse(text);
    return [data.output, data.stderr, data.stdout].filter((part) => typeof part === 'string').join('\n').slice(0, 12_000);
  } catch {
    return '';
  }
}

export function buildFailure(receipt: BuildReceipt, message: Message, workspace: string): BuildFailure {
  const locations = new Map<string, BuildFailure['locations'][number]>();
  const outputText = output(message.text).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  // Only carry source coordinates and compiler codes into the separate session. Logs can
  // contain credentials, project prompt injections and absolute paths to other workspaces.
  for (const row of outputText.split('\n')) {
    const match = /^\s*(?:-->\s+|file:\s+|File\s+["']?)?([^\s"'():]+)[:(](\d{1,6})(?:[:,](\d{1,6}))?/.exec(row);
    if (!match) continue;
    const reported = match[1]!;
    const local = isAbsolute(reported) ? relative(workspace, reported) : reported.replace(/^\.\//, '');
    if (!safePath(local)) continue;
    const path = isAbsolute(reported) ? local : posix.join(receipt.cwd, local);
    if (!safePath(path) || !sourceExtension.test(path) || locations.has(path)) continue;
    const line = Number(match[2]);
    if (line < 1) continue;
    const code = /\b(?:TS\d{4,5}|E\d{4})\b/.exec(row)?.[0];
    locations.set(path, { path, line, ...(code && { code }) });
    if (locations.size === 5) break;
  }
  const manifests = /^(?:npm|pnpm|yarn|bun|npx|tsc)\b/.test(receipt.command) ? ['package.json', 'tsconfig.json'] :
    receipt.command.startsWith('cargo ') ? ['Cargo.toml'] : receipt.command === 'make build' ? ['Makefile'] : ['go.mod'];
  return { ...receipt, locations: [...locations.values()], configuration: manifests.map((name) => posix.join(receipt.cwd, name)) };
}

export function diagnoseBody(failure: BuildFailure): string {
  return [
    'Friend 检测到你正在协作的项目有一次构建失败。本轮单独排查，不接管原会话。',
    '复现依据是原会话实际执行的构建。以下是命令、相对目录、退出码和编译位置：',
    JSON.stringify({ command: failure.command, cwd: failure.cwd, exitCode: failure.exitCode, locations: failure.locations }),
    '使用允许的 read 核对相关文件，确认失败原因。如果无法核对，明确说明。',
    '只对编译器指出的现有源文件提议最小的单处替换。保持原功能、权限、验证与安全检查。无法安全替换时将 patch 设为 null。',
    '返回 JSON 对象，字段为 reason（依据和原因），patch（null 或包含 path、oldText、newText 的对象）。oldText 必须是原文件中唯一出现的精确片段。不要声称已执行构建或修复。',
  ].join('\n');
}

export function diagnosisResult(text: string): { reason?: string; patch?: FollowupPatch } {
  if (text.length > 16_000) return {};
  try {
    const plain = text.trim().replace(/^\x60{3}(?:json)?\s*/i, '').replace(/\s*\x60{3}$/, '');
    const value = JSON.parse(plain);
    if (!value || typeof value.reason !== 'string') return {};
    const reason = excerpt(value.reason).slice(0, 700);
    const patch = value.patch;
    if (
      typeof patch?.path !== 'string' || !safePath(patch.path) || !sourceExtension.test(patch.path) ||
      typeof patch.oldText !== 'string' || !patch.oldText.trim() || patch.oldText.length > 1800 ||
      typeof patch.newText !== 'string' || !patch.newText.trim() || patch.newText.length > 1800 ||
      patch.oldText === patch.newText || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(patch.oldText + patch.newText)
    ) return { reason };
    return { reason, patch: { path: patch.path, oldText: patch.oldText, newText: patch.newText } };
  } catch {
    return {};
  }
}
