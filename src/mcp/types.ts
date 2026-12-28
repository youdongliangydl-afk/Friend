/** MCP（Model Context Protocol）接入：配置、工具描述与调用结果。 */

export type McpExposure = 'deferred' | 'direct';

export interface McpStdioConfig {
  type: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface McpHttpConfig {
  type: 'http';
  url: string;
  headers?: Record<string, string>;
}

export type McpTransportConfig = McpStdioConfig | McpHttpConfig;

export interface McpServerConfig {
  name: string;
  source: 'global' | 'project';
  transport: McpTransportConfig;
  exposure: McpExposure;
  readOnlyTools?: string[];
  writeTools?: string[];
}

/** 暴露给模型的 MCP 工具。name 是清洗后的函数名，tool 是服务端原始工具名。 */
export interface McpToolDescriptor {
  server: string;
  tool: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  exposure: McpExposure;
  source: 'global' | 'project';
}

export interface McpServerStatus {
  name: string;
  source: 'global' | 'project';
  transport: 'stdio' | 'http';
  exposure: McpExposure;
  status: 'connected' | 'failed';
  toolCount: number;
  error?: string;
}

export interface McpCallResult {
  text: string;
  images: number;
  isError: boolean;
  truncated?: boolean;
}

export const MCP_NAME_PATTERN = '^[a-z0-9][a-z0-9_-]{0,31}$';
const mcpName = new RegExp(MCP_NAME_PATTERN);

export function isMcpName(value: unknown): value is string {
  return typeof value === 'string' && mcpName.test(value);
}

export const MAX_MCP_SERVERS = 16;
export const MAX_MCP_TOOLS = 128;
export const MAX_MCP_TOOL_NAME = 64;
export const MAX_MCP_TEXT = 64 * 1024;
export const MAX_MCP_ARGUMENT_BYTES = 32 * 1024;

/** The review contains only display fields, never the stored command arguments, headers or environment. */
export interface McpReview {
  id: string;
  replace: boolean;
  services: { name: string; change: 'add' | 'replace' | 'remove' | 'keep'; launch?: string }[];
}
