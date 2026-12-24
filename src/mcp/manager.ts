import { McpClient } from './client';
import type { McpCallResult, McpServerConfig, McpServerStatus, McpToolDescriptor } from './types';

/** 一组 MCP 服务的连接、工具目录与调用入口（每个 worker 一份，随 worker 退出关闭）。 */
export class McpManager {
  private readonly clients = new Map<string, McpClient>();
  private statuses: McpServerStatus[] = [];
  private started?: Promise<void>;

  constructor(private readonly configs: McpServerConfig[]) {}

  start(): Promise<void> {
    this.started ??= this.connectAll();
    return this.started;
  }

  private async connectAll(): Promise<void> {
    this.statuses = await Promise.all(this.configs.map(async (config): Promise<McpServerStatus> => {
      const client = new McpClient(config);
      const base = { name: config.name, source: config.source, transport: config.transport.type, exposure: config.exposure } as const;
      try {
        await client.connect();
        this.clients.set(config.name, client);
        return { ...base, status: 'connected', toolCount: client.tools.length };
      } catch (error) {
        void client.close().catch(() => {});
        return { ...base, status: 'failed', toolCount: 0, error: error instanceof Error ? error.message : String(error) };
      }
    }));
  }

  async tools(): Promise<McpToolDescriptor[]> {
    await this.start();
    return [...this.clients.values()].flatMap(client => [...client.tools]);
  }

  listStatuses(): McpServerStatus[] {
    return this.statuses;
  }

  async call(server: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult> {
    await this.start();
    const client = this.clients.get(server);
    if (!client) {
      const status = this.statuses.find(item => item.name === server);
      throw new Error('MCP 服务「' + server + '」未连接' + (status?.error ? '：' + status.error : ''));
    }
    return client.callTool(tool, args, 30_000, signal);
  }

  async close(): Promise<void> {
    await Promise.all([...this.clients.values()].map(client => client.close().catch(() => {})));
    this.clients.clear();
  }
}
