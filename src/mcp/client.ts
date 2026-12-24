import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  MAX_MCP_TEXT, MAX_MCP_TOOLS, MAX_MCP_TOOL_NAME, type McpCallResult, type McpServerConfig, type McpToolDescriptor,
} from './types';

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

interface RawTool {
  name?: unknown;
  description?: unknown;
  inputSchema?: unknown;
  annotations?: Record<string, unknown>;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

const CLIENT_INFO = { name: 'friend', version: '0.6.0' };
const PROTOCOL_VERSION = '2025-03-26';

/** Match the worker environment whitelist: MCP children must not inherit main-process secrets. */
function childEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ELECTRON_RUN_AS_NODE: '1', PI_OFFLINE: '1' };
  for (const name of [
    'PATH',
    'HOME',
    'USER',
    'SHELL',
    'LOGNAME',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'TERM',
    'SSL_CERT_FILE',
    'NODE_EXTRA_CA_CERTS',
  ]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

/** 把 MCP 工具名清洗为模型函数名：仅字母数字下划线连字符，超长截断并加哈希。 */
export function mcpFunctionName(server: string, tool: string, used: Set<string>): string {
  const clean = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, '_');
  let name = ('mcp__' + clean(server) + '__' + clean(tool)).slice(0, MAX_MCP_TOOL_NAME);
  if (used.has(name)) {
    let index = 2;
    while (used.has(name + '_' + index)) index++;
    name = (name.slice(0, MAX_MCP_TOOL_NAME - 4) + '_' + index);
  }
  used.add(name);
  return name;
}

const READ_ONLY_PREFIX = /^(?:get|list|search|read|fetch|query|describe|find|show|view|count|stat|head|lookup|resolve|inspect|ping|check|whoami|version)(?:_|-|$)/i;

/** 读写判定：显式配置 > MCP annotations > 工具名前缀启发式。保守地默认写入。 */
export function inferReadOnly(tool: { name: string; annotations?: Record<string, unknown> }, config: Pick<McpServerConfig, 'readOnlyTools' | 'writeTools'>): boolean {
  if (config.readOnlyTools?.includes(tool.name)) return true;
  if (config.writeTools?.includes(tool.name)) return false;
  const annotations = tool.annotations ?? {};
  if (annotations.readOnlyHint === true) return true;
  if (annotations.readOnlyHint === false || annotations.destructiveHint === true) return false;
  return READ_ONLY_PREFIX.test(tool.name);
}

function flattenContent(result: unknown): McpCallResult {
  const record = result && typeof result === 'object' ? result as Record<string, unknown> : {};
  const content = Array.isArray(record.content) ? record.content : [];
  const parts: string[] = [];
  let images = 0;
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    if (entry.type === 'text' && typeof entry.text === 'string') parts.push(entry.text);
    else if (entry.type === 'image') images++;
    else if (entry.type === 'resource' && entry.resource && typeof entry.resource === 'object') {
      const resource = entry.resource as Record<string, unknown>;
      if (typeof resource.text === 'string') parts.push(resource.text);
      else if (typeof resource.uri === 'string') parts.push('[resource] ' + resource.uri);
    } else if (typeof entry.type === 'string') parts.push('[' + entry.type + ']');
  }
  let text = parts.join('\n');
  let truncated = false;
  if (Buffer.byteLength(text) > MAX_MCP_TEXT) {
    text = Buffer.from(text).subarray(0, MAX_MCP_TEXT).toString('utf8') + '\n[truncated]';
    truncated = true;
  }
  if (typeof record.structuredContent === 'object' && record.structuredContent !== null && !text) {
    text = JSON.stringify(record.structuredContent);
  }
  return { text, images, isError: record.isError === true, ...(truncated && { truncated }) };
}

/**
 * 单个 MCP 服务客户端：stdio（换行分隔 JSON-RPC）与 Streamable HTTP 两种传输。
 * 只实现工具能力：initialize → tools/list → tools/call。
 */
export class McpClient {
  readonly config: McpServerConfig;
  private child?: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, Pending>();
  private buffer = '';
  private stderr = '';
  private sessionId?: string;
  private nextId = 1;
  private closed = false;
  private descriptors: McpToolDescriptor[] = [];

  constructor(config: McpServerConfig) {
    this.config = config;
  }

  get tools(): readonly McpToolDescriptor[] { return this.descriptors; }

  async connect(): Promise<void> {
    await this.request('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO }, 10_000);
    await this.notify('notifications/initialized', {});
    await this.refreshTools();
  }

  private async refreshTools(): Promise<void> {
    const raw: RawTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const result = await this.request('tools/list', cursor ? { cursor } : {}, 15_000) as { tools?: unknown; nextCursor?: unknown };
      if (Array.isArray(result?.tools)) raw.push(...result.tools as RawTool[]);
      const next = typeof result?.nextCursor === 'string' ? result.nextCursor : undefined;
      if (!next || next === cursor || raw.length >= MAX_MCP_TOOLS) break;
      cursor = next;
    }
    const used = new Set<string>();
    this.descriptors = raw.slice(0, MAX_MCP_TOOLS).flatMap((tool) => {
      if (typeof tool?.name !== 'string' || !tool.name.trim() || tool.name.length > 128) return [];
      const schema = tool.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema)
        ? tool.inputSchema as Record<string, unknown> : { type: 'object', properties: {} };
      const description = typeof tool.description === 'string' ? tool.description.trim().slice(0, 2000) : '';
      return [{
        server: this.config.name, tool: tool.name, name: mcpFunctionName(this.config.name, tool.name, used),
        description, inputSchema: schema, readOnly: inferReadOnly({ name: tool.name, annotations: tool.annotations }, this.config),
        exposure: this.config.exposure, source: this.config.source,
      }];
    });
  }

  async callTool(tool: string, args: Record<string, unknown>, timeoutMs = 30_000, signal?: AbortSignal): Promise<McpCallResult> {
    const result = await this.request('tools/call', { name: tool, arguments: args }, timeoutMs, signal);
    return flattenContent(result);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const error = new Error('MCP 服务连接已关闭：' + this.config.name);
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
    const child = this.child;
    this.child = undefined;
    if (child && child.exitCode === null) {
      child.stdin.end();
      child.kill('SIGTERM');
      const timer = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 1500);
      timer.unref();
    }
  }

  private async notify(method: string, params: Record<string, unknown>): Promise<void> {
    if (this.config.transport.type === 'http') {
      await this.httpPost({ jsonrpc: '2.0', method, params }, 10_000);
      return;
    }
    this.child?.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('MCP 服务连接已关闭：' + this.config.name));
    return this.config.transport.type === 'http'
      ? this.httpRequest(method, params, timeoutMs, signal)
      : this.stdioRequest(method, params, timeoutMs, signal);
  }

  private stdioRequest(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const child = this.ensureChild();
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const finish = (fn: () => void) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.pending.delete(id);
        fn();
      };
      const onAbort = () => finish(() => reject(new Error('MCP 请求已取消')));
      const timer = setTimeout(() => finish(() => reject(new Error('MCP 请求超时：' + method + '（' + timeoutMs + 'ms）'))), timeoutMs);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: value => finish(() => resolve(value)),
        reject: error => finish(() => reject(error)),
      });
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (error) {
        finish(() => reject(error instanceof Error ? error : new Error(String(error))));
      }
    });
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child) return this.child;
    const transport = this.config.transport;
    if (transport.type !== 'stdio') throw new Error('MCP 传输类型不匹配');
    const env: NodeJS.ProcessEnv = { ...childEnvironment(), ...transport.env };
    const child = spawn(transport.command, transport.args ?? [], {
      cwd: transport.cwd, env, stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      let index: number;
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        if (line) this.handleLine(line);
      }
      if (this.buffer.length > 4 * 1024 * 1024) this.buffer = '';
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (this.stderr.length < 2048) this.stderr = (this.stderr + chunk).slice(0, 2048);
    });
    const fail = (error: Error) => {
      if (this.child !== child) return;
      this.child = undefined;
      const wrapped = this.stderr.trim() ? new Error(error.message + ' · ' + this.stderr.trim().split('\n').slice(-3).join(' ')) : error;
      for (const entry of this.pending.values()) entry.reject(wrapped);
      this.pending.clear();
    };
    child.on('error', error => fail(new Error('MCP 服务「' + this.config.name + '」启动失败：' + error.message)));
    child.on('exit', (code, signal) => {
      if (!this.closed) fail(new Error('MCP 服务「' + this.config.name + '」已退出（' + (signal ?? 'code ' + code) + '）'));
    });
    return child;
  }

  private handleLine(line: string): void {
    let message: JsonRpcMessage;
    try { message = JSON.parse(line) as JsonRpcMessage; } catch { return; }
    if (message.id === undefined || message.id === null || typeof message.id !== 'number') return;
    const entry = this.pending.get(message.id);
    if (!entry) return;
    if (message.error) entry.reject(new Error(message.error.message ?? 'MCP 服务返回错误'));
    else entry.resolve(message.result);
  }

  private async httpRequest(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const id = this.nextId++;
    const response = await this.httpPost({ jsonrpc: '2.0', id, method, params }, timeoutMs, signal);
    if (!response) throw new Error('MCP 服务未返回响应：' + method);
    const message = response.find(item => item.id === id) ?? response[0];
    if (!message) throw new Error('MCP 服务返回空响应：' + method);
    if (message.error) throw new Error(message.error.message ?? 'MCP 服务返回错误');
    return message.result;
  }

  private async httpPost(body: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<JsonRpcMessage[] | undefined> {
    const transport = this.config.transport;
    if (transport.type !== 'http') throw new Error('MCP 传输类型不匹配');
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await fetch(transport.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json', accept: 'application/json, text/event-stream',
          ...(this.sessionId && { 'mcp-session-id': this.sessionId }), ...transport.headers,
        },
        body: JSON.stringify(body), signal: combined, redirect: 'error',
      });
    } catch (error) {
      if (signal?.aborted) throw new Error('MCP 请求已取消');
      if (timeout.aborted) throw new Error('MCP 请求超时：' + String(body.method ?? '') + '（' + timeoutMs + 'ms）');
      throw new Error('MCP 服务「' + this.config.name + '」连接失败：' + (error instanceof Error ? error.message : String(error)));
    }
    const session = response.headers.get('mcp-session-id');
    if (session) this.sessionId = session;
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300);
      throw new Error('MCP 服务「' + this.config.name + '」HTTP ' + response.status + (detail ? '：' + detail : ''));
    }
    if (typeof body.method === 'string' && body.method.startsWith('notifications/')) return undefined;
    const type = response.headers.get('content-type') ?? '';
    if (type.includes('text/event-stream')) {
      const text = await response.text();
      const messages: JsonRpcMessage[] = [];
      for (const block of text.split(/\r?\n\r?\n/)) {
        const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (!data) continue;
        try { messages.push(JSON.parse(data) as JsonRpcMessage); } catch { /* ignore non-JSON events */ }
      }
      return messages;
    }
    const parsed = await response.json().catch(() => undefined);
    return parsed && typeof parsed === 'object' ? [parsed as JsonRpcMessage] : [];
  }
}
