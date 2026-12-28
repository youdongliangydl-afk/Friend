import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isMcpName, MAX_MCP_SERVERS, type McpExposure, type McpServerConfig, type McpTransportConfig } from './types';

const GLOBAL_MCP_FILE = 'mcp.json';

export function globalMcpConfigPath(dataDir: string): string {
  return join(dataDir, GLOBAL_MCP_FILE);
}

function stringRecord(value: unknown, field: string, limit = 64): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(field + ' 必须是字符串键值对象');
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > limit) throw new Error(field + ' 条目过多（最多 ' + limit + ' 项）');
  const out: Record<string, string> = {};
  for (const [key, item] of entries) {
    if (typeof key !== 'string' || !key || key.length > 128 || /[\r\n\0]/.test(key)) throw new Error(field + ' 含非法键名');
    if (typeof item !== 'string' || item.length > 8192 || item.includes('\0')) throw new Error(field + '.' + key + ' 必须是字符串');
    out[key] = item;
  }
  return out;
}

function stringList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim() || item.length > 128)) {
    throw new Error(field + ' 必须是非空字符串数组');
  }
  return [...new Set(value.map(item => item.trim()))];
}

function parseServer(name: string, raw: unknown): McpServerConfig | undefined {
  if (!isMcpName(name)) throw new Error('MCP 服务名「' + name + '」不合法：小写字母或数字开头，仅含小写字母、数字、下划线和连字符，最多 32 个字符');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('MCP 服务「' + name + '」必须是对象');
  const item = raw as Record<string, unknown>;
  const allowed = new Set(['type', 'command', 'args', 'env', 'cwd', 'url', 'headers', 'exposure', 'readOnlyTools', 'writeTools', 'enabled']);
  for (const key of Object.keys(item)) if (!allowed.has(key)) throw new Error('MCP 服务「' + name + '」含未知字段 ' + key);
  if (item.enabled === false) return;
  if (item.enabled !== undefined && typeof item.enabled !== 'boolean') throw new Error('MCP 服务「' + name + '」的 enabled 必须是布尔值');
  const exposure: McpExposure = item.exposure === undefined ? 'deferred' : item.exposure as McpExposure;
  if (exposure !== 'deferred' && exposure !== 'direct') throw new Error('MCP 服务「' + name + '」的 exposure 只能是 deferred 或 direct');
  let transport: McpTransportConfig;
  if (item.url !== undefined) {
    if (item.command !== undefined || item.args !== undefined) throw new Error('MCP 服务「' + name + '」不能同时配置 command 与 url');
    if (typeof item.url !== 'string') throw new Error('MCP 服务「' + name + '」的 url 必须是字符串');
    let url: URL;
    try { url = new URL(item.url); } catch { throw new Error('MCP 服务「' + name + '」的 url 不合法'); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('MCP 服务「' + name + '」的 url 只支持 http 或 https');
    if (item.type !== undefined && item.type !== 'http' && item.type !== 'streamable-http') throw new Error('MCP 服务「' + name + '」的 type 与 url 不匹配');
    transport = { type: 'http', url: url.href, ...(item.headers !== undefined && { headers: stringRecord(item.headers, 'headers.' + name) }) };
  } else {
    if (typeof item.command !== 'string' || !item.command.trim() || item.command.length > 512 || /[\0\r\n]/.test(item.command)) {
      throw new Error('MCP 服务「' + name + '」需要 command（字符串）或 url');
    }
    if (item.type !== undefined && item.type !== 'stdio') throw new Error('MCP 服务「' + name + '」的 type 只能是 stdio 或 http');
    let args: string[] | undefined;
    if (item.args !== undefined) {
      if (!Array.isArray(item.args) || item.args.length > 64 || item.args.some(arg => typeof arg !== 'string' || arg.includes('\0') || arg.length > 4096)) {
        throw new Error('MCP 服务「' + name + '」的 args 必须是字符串数组（最多 64 项）');
      }
      args = item.args as string[];
    }
    if (item.cwd !== undefined && (typeof item.cwd !== 'string' || !item.cwd.trim() || item.cwd.length > 1024 || item.cwd.includes('\0'))) {
      throw new Error('MCP 服务「' + name + '」的 cwd 必须是字符串');
    }
    transport = {
      type: 'stdio', command: item.command.trim(),
      ...(args && { args }), ...(item.env !== undefined && { env: stringRecord(item.env, 'env.' + name) }),
      ...(item.cwd !== undefined && { cwd: (item.cwd as string).trim() }),
    };
  }
  return {
    name, source: 'global', transport, exposure,
    ...(item.readOnlyTools !== undefined && { readOnlyTools: stringList(item.readOnlyTools, 'readOnlyTools.' + name) }),
    ...(item.writeTools !== undefined && { writeTools: stringList(item.writeTools, 'writeTools.' + name) }),
  };
}

/** 解析 mcp.json 文本；格式：{ "mcpServers": { "<name>": { command|url, ... } } } */
export function parseMcpConfig(text: string): McpServerConfig[] {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (error) {
    throw new Error('MCP 配置不是合法 JSON：' + (error instanceof Error ? error.message : String(error)));
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('MCP 配置必须是 JSON 对象');
  const root = parsed as Record<string, unknown>;
  for (const key of Object.keys(root)) if (key !== 'mcpServers' && !key.startsWith('$')) throw new Error('MCP 配置含未知顶层字段 ' + key + '（只支持 mcpServers）');
  const servers = root.mcpServers;
  if (servers === undefined) return [];
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('mcpServers 必须是对象');
  const entries = Object.entries(servers as Record<string, unknown>);
  if (entries.length > MAX_MCP_SERVERS) throw new Error('MCP 服务最多 ' + MAX_MCP_SERVERS + ' 个');
  const out: McpServerConfig[] = [];
  for (const [name, raw] of entries) {
    const parsedServer = parseServer(name, raw);
    if (parsedServer) out.push(parsedServer);
  }
  return out;
}

function readIfExists(file: string): McpServerConfig[] {
  if (!existsSync(file)) return [];
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch (error) {
    throw new Error('无法读取 ' + file + '：' + (error instanceof Error ? error.message : String(error)));
  }
  return parseMcpConfig(text);
}

/** 仅加载设置页保存的全局配置。 */
export function loadMcpServers(dataDir: string): { servers: McpServerConfig[]; errors: string[] } {
  try {
    return { servers: readIfExists(globalMcpConfigPath(dataDir)), errors: [] };
  } catch (error) {
    return { servers: [], errors: [error instanceof Error ? error.message : String(error)] };
  }
}

/** 原子写入全局 mcp.json（0600）。返回写入后的配置摘要。 */
export function writeGlobalMcpConfig(dataDir: string, text: string): McpServerConfig[] {
  const servers = parseMcpConfig(text);
  const file = globalMcpConfigPath(dataDir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.tmp-' + process.pid;
  writeFileSync(temporary, text.endsWith('\n') ? text : text + '\n', { mode: 0o600 });
  renameSync(temporary, file);
  return servers;
}
