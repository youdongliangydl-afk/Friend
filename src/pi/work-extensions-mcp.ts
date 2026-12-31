import { parseMcpConfig } from '../mcp/config';
import { isMcpName } from '../mcp/types';
import {
  EXTENSION_NAME, objectRecord, type WorkExtensionEntry, type WorkExtensionFiles,
} from './work-extensions-files';
import { projectToml } from './work-extensions-toml';

interface FriendTransport {
  type: 'stdio' | 'http';
  command?: string;
  args?: string[];
  url?: string;
}

interface McpPreview {
  config?: { mcpServers: Record<string, FriendTransport> };
  review: string[];
}

interface DiscoveredMcp {
  entry: WorkExtensionEntry;
  preview: McpPreview;
}

const jsonPath = '.mcp.json';
const tomlPath = '.codex/config.toml';
const MAX_DECLARATIONS = 64;
const PACKAGE = /^(?:@[a-z0-9][a-z0-9_.-]{0,49}\/)?[a-z0-9][a-z0-9_.-]{0,63}(?:@\d+(?:\.\d+){0,2})?$/u;
const PY_PROJECT = /^[a-z0-9][a-z0-9_.-]{0,63}(?:==\d+(?:\.\d+){0,2})?$/u;
const SAFE_MCP_PATHS = new Set(['/', '/mcp', '/api/mcp', '/v1/mcp', '/api/v1/mcp', '/rpc']);
const supportedKeys = new Set([
  'type', 'command', 'args', 'url', 'enabled', 'cwd', 'env', 'env_vars', 'headers', 'http_headers',
  'env_http_headers', 'bearer_token_env_var', 'startup_timeout_sec', 'tool_timeout_sec', 'exposure',
]);

function stdioConfig(fields: Record<string, unknown>): FriendTransport | undefined {
  const { command } = fields;
  const args = fields.args;
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) return;
  if (command === 'npx') {
    const [packageName, ...remaining] = args[0] === '-y' || args[0] === '--yes' ? args.slice(1) : args;
    if (typeof packageName !== 'string' || !PACKAGE.test(packageName) || remaining.length) return;
  } else if (command === 'uvx') {
    if (args.length !== 1 || !PY_PROJECT.test(args[0])) return;
  } else {
    return;
  }
  return { type: 'stdio', command, args: [...args] };
}

function httpConfig(raw: string, review: string[]): FriendTransport | undefined {
  let endpoint: URL;
  try {
    endpoint = new URL(raw);
  } catch {
    return;
  }
  if (!['https:', 'http:'].includes(endpoint.protocol) || !SAFE_MCP_PATHS.has(endpoint.pathname) ||
      /[$\x7b\x7d%]/u.test(raw.split(/[?#]/u, 1)[0].split('@').at(-1) ?? '')) return;
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
    review.push('已移除 URL 用户信息、查询参数和片段。请在设置中补全所需字段。');
  return { type: 'http', url: endpoint.origin + endpoint.pathname };
}

function configPreview(name: string, fields: Record<string, unknown>): McpPreview {
  const review: string[] = [];
  if (!isMcpName(name)) return { review: ['此名称不符合 Friend MCP 服务命名规则。请在设置中另取名称。'] };
  if (Object.keys(fields).some(key => !supportedKeys.has(key)))
    return { review: ['配置含额外字段，可能声明了工具范围或授权策略。请在设置中手动配置并核对权限。'] };
  if (['env', 'env_vars', 'headers', 'http_headers', 'env_http_headers', 'bearer_token_env_var'].some(key => Object.hasOwn(fields, key)))
    review.push('环境变量及认证请求头未复制。请在设置中补全所需字段。');
  if (Object.hasOwn(fields, 'cwd')) {
    review.push('配置指定了工作目录。请在设置中手动核对启动目录及脚本来源。');
    return { review };
  }
  if (['startup_timeout_sec', 'tool_timeout_sec', 'exposure'].some(key => Object.hasOwn(fields, key)))
    review.push('请在设置中核对超时或工具展示策略。');
  const { command, url, type } = fields;
  const stdio = typeof command === 'string' && url === undefined && (type === undefined || type === 'stdio');
  const http = typeof url === 'string' && command === undefined && fields.args === undefined && (type === undefined || type === 'http' || type === 'streamable-http');
  const transport = stdio ? stdioConfig(fields) : http ? httpConfig(url, review) : undefined;
  if (!transport) {
    review.push('启动参数或服务地址需在设置中手动填写。当前支持预览常见的 npx、uvx 命令与固定路径的 HTTP MCP。');
    return { review };
  }
  const config = { mcpServers: { [name]: transport } };
  // Keep the output aligned with the normal Friend settings parser.
  try {
    parseMcpConfig(JSON.stringify(config));
    return { config, review };
  } catch {
    return { review: ['转换结果不符合 Friend MCP 设置格式。请在设置中手动配置。'] };
  }
}

function declaration(files: WorkExtensionFiles, format: 'project' | 'codex', name: string, fields: Record<string, unknown> | undefined): DiscoveredMcp {
  const path = format === 'project' ? jsonPath : tomlPath;
  const entry: WorkExtensionEntry = {
    id: [files.scope, format, 'mcp', name].join('/'),
    name, kind: 'mcp', scope: files.scope, path, support: 'config-preview',
  };
  if (!fields || (fields.enabled !== undefined && typeof fields.enabled !== 'boolean')) {
    const detail = 'MCP 服务定义格式无效或无法安全解析。';
    return { entry: { ...entry, support: 'invalid', detail }, preview: { review: [detail] } };
  }
  if (fields.enabled === false) {
    const detail = '源配置已禁用此服务。';
    return { entry: { ...entry, support: 'disabled', detail }, preview: { review: [detail] } };
  }
  if (fields.type === 'sse') {
    const detail = '检测到旧版 SSE。请在设置中指定支持的 MCP 传输。';
    return { entry: { ...entry, support: 'inspect-only', detail }, preview: { review: [detail] } };
  }
  const preview = configPreview(name, fields);
  return preview.config
    ? { entry: { ...entry, detail: '可预览 Friend MCP 设置片段。' }, preview }
    : { entry: { ...entry, support: 'inspect-only', detail: preview.review[0] }, preview };
}

export function discoverWorkMcp(files: WorkExtensionFiles): DiscoveredMcp[] {
  const servers: DiscoveredMcp[] = [];
  const json = files.json(jsonPath);
  const jsonServers = objectRecord(json?.mcpServers);
  if (json && !jsonServers && Object.hasOwn(json, 'mcpServers')) files.issue(jsonPath, 'mcpServers 应为对象。');
  if (jsonServers) {
    const entries = Object.entries(jsonServers);
    if (entries.length > MAX_DECLARATIONS) files.issue(jsonPath, 'MCP 声明数量超过发现上限。');
    else for (const [name, value] of entries) {
      if (EXTENSION_NAME.test(name)) servers.push(declaration(files, 'project', name, objectRecord(value)));
      else files.issue(jsonPath, '发现无法安全展示的 MCP 服务名称。');
    }
  }
  const file = files.read(tomlPath);
  if (file) {
    const tables = projectToml(file.content);
    const entries = [...tables].flatMap(([key, table]) => {
      const name = /^mcp_servers\.([A-Za-z0-9_-]{1,64})$/u.exec(key)?.[1];
      return name && EXTENSION_NAME.test(name) ? [[name, table] as const] : [];
    });
    if (tables.get('')?.fields.has('mcp_servers') || tables.get('mcp_servers')?.fields.size)
      files.issue(tomlPath, '仅识别 [mcp_servers.<名称>] 表形式的 MCP 声明。');
    if (entries.length > MAX_DECLARATIONS) files.issue(tomlPath, 'MCP 声明数量超过发现上限。');
    else for (const [name, table] of entries) {
      const fields = Object.fromEntries(table.fields);
      const nested = 'mcp_servers.' + name + '.';
      for (const key of tables.keys()) {
        if (!key.startsWith(nested)) continue;
        const field = key.slice(nested.length);
        if (['env', 'headers', 'http_headers', 'env_http_headers'].includes(field)) fields[field] = true;
        else fields.unsupported_nested_table = true;
      }
      servers.push(declaration(files, 'codex', name, table.valid ? fields : undefined));
    }
  }
  return servers;
}
