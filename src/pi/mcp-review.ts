import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { globalMcpConfigPath, parseMcpConfig } from '../mcp/config';
import type { McpReview, McpServerConfig } from '../mcp/types';

export const MAX_MCP_SETTINGS_BYTES = 64 * 1024;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

function currentConfig(dir: string) {
  try {
    return readFileSync(globalMcpConfigPath(dir), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw Error('无法读取全局 MCP 配置');
    return undefined;
  }
}

function launch(server?: McpServerConfig) {
  if (!server) return '已停用';
  const t = server.transport;
  if (t.type === 'http') return new URL(t.url).origin;
  const command = basename(t.command);
  const label = /^[a-zA-Z0-9_.-]{1,64}$/.test(command) ? command : '本地命令';
  return [label, `${t.args?.length ?? 0} 个参数`, t.env && '含环境变量'].filter(Boolean).join(' · ');
}

type Config = { mcpServers: Record<string, unknown> };
function prepare(text: string, base: string | undefined, replace: boolean) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_MCP_SETTINGS_BYTES)
    throw Error('请输入不超过 64 KiB 的 MCP JSON 配置');
  let input: Config;
  let stored: Config;
  let services: McpServerConfig[];
  try {
    services = parseMcpConfig(text);
    input = JSON.parse(text);
    if (!input.mcpServers) throw Error();
    if (base !== undefined) parseMcpConfig(base);
    stored = base === undefined ? { mcpServers: {} } : JSON.parse(base);
  } catch {
    // The parser may include user-supplied values in its error messages.
    throw Error('请检查 MCP 配置的 JSON 格式、mcpServers、名称和启动参数');
  }
  const previous = stored.mcpServers ?? {};
  const names = Object.keys(input.mcpServers);
  if (!replace && !names.length) throw Error('请先填写要添加的服务');
  if (!replace && names.some((name) => Object.hasOwn(previous, name)))
    throw Error('存在同名服务。请改名，或在高级设置中审阅完整替换。');
  const output =
    replace || base === undefined
      ? text
      : JSON.stringify(
          {
            ...stored,
            mcpServers: { ...previous, ...input.mcpServers },
          },
          null,
          2,
        );
  if (Buffer.byteLength(output) > MAX_MCP_SETTINGS_BYTES) throw Error('合并后的配置超过 64 KiB');
  try {
    parseMcpConfig(output);
  } catch {
    throw Error('合并后服务数量或配置超出限制');
  }
  const changes: McpReview['services'] = names.map((name) => ({
    name,
    change: Object.hasOwn(previous, name) ? 'replace' : 'add',
    launch: launch(services.find((item) => item.name === name)),
  }));
  for (const name of Object.keys(previous)) {
    if (!Object.hasOwn(input.mcpServers, name)) changes.push({ name, change: replace ? 'remove' : 'keep' });
  }
  return { output, changes };
}

export function createMcpReview(dir: string, save: (value: string) => void) {
  // Keep only a short-lived binding. The editor owns the draft, including any private parameters.
  let pending: { id: string; draft: string; base: string; replace: boolean; expires: number } | undefined;
  function previewMcp(text: string, replace: boolean): McpReview {
    pending = undefined;
    if (typeof replace !== 'boolean') throw Error('请选择变更范围');
    const base = currentConfig(dir);
    const { changes } = prepare(text, base, replace);
    const id = randomUUID();
    pending = {
      id,
      draft: digest(text),
      base: digest(JSON.stringify([base])),
      replace,
      expires: Date.now() + 600_000,
    };
    return { id, replace, services: changes };
  }
  function applyMcp(text: string, id: string, confirmReplace?: boolean) {
    const review = pending;
    if (
      !review ||
      review.id !== id ||
      review.expires <= Date.now() ||
      typeof text !== 'string' ||
      digest(text) !== review.draft
    )
      throw Error('配置已变更或预览过期，请重新预览');
    if (review.replace && confirmReplace !== true) throw Error('请单独确认替换全局配置');
    pending = undefined;
    const base = currentConfig(dir);
    if (digest(JSON.stringify([base])) !== review.base) throw Error('全局配置已变化，请重新预览');
    save(prepare(text, base, review.replace).output);
  }
  return { previewMcp, applyMcp };
}
