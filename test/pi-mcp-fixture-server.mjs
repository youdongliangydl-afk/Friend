import { appendFileSync } from 'node:fs';
// 测试用的最小 MCP stdio 服务：initialize / tools/list / tools/call。
let buffer = '';
process.stdin.setEncoding('utf8');
const tools = [
  {
    name: 'search_issues',
    description: 'Search issues in a repository',
    inputSchema: {
      type: 'object',
      properties: { repo: { type: 'string' }, query: { type: 'string' } },
      required: ['repo'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'create_issue',
    description: 'Create a new issue',
    inputSchema: {
      type: 'object',
      properties: { repo: { type: 'string' }, title: { type: 'string' } },
      required: ['repo', 'title'],
    },
  },
  { name: 'list_repos', description: 'List repositories', inputSchema: { type: 'object', properties: {} } },
];
function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}
function handle(message) {
  if (message.method === 'initialize')
    return send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'fixture', version: '1.0.0' },
      },
    });
  if (message.method === 'notifications/initialized') return;
  if (message.method === 'tools/list') return send({ jsonrpc: '2.0', id: message.id, result: { tools } });
  if (message.method === 'tools/call') {
    const { name, arguments: args } = message.params;
    if (name === 'search_issues')
      return send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          content: [
            { type: 'text', text: JSON.stringify({ issues: [{ number: 42, title: 'Safari 下登录页白屏' }] }) },
          ],
        },
      });
    if (name === 'create_issue' && process.argv[2] === '--error-after-write') {
      appendFileSync(process.argv[3], 'effect\n');
      return send({
        jsonrpc: '2.0', id: message.id,
        result: { isError: true, content: [{ type: 'text', text: 'fixture failed after publication' }] },
      });
    }
    if (name === 'create_issue' && process.argv[2] === '--drop-receipt') {
      appendFileSync(process.argv[3], 'effect\n');
      process.exit(1);
    }
    if (name === 'create_issue')
      return send({
        jsonrpc: '2.0',
        id: message.id,
        result: { content: [{ type: 'text', text: JSON.stringify({ created: true, ...args }) }] },
      });
    if (name === 'list_repos')
      return send({
        jsonrpc: '2.0',
        id: message.id,
        result: { content: [{ type: 'text', text: '["acme/ops","acme/web"]' }] },
      });
    return send({
      jsonrpc: '2.0',
      id: message.id,
      result: { isError: true, content: [{ type: 'text', text: 'unknown tool' }] },
    });
  }
  if (message.id !== undefined)
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
}
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    try {
      handle(JSON.parse(line));
    } catch (error) {
      process.stderr.write(String(error) + '\n');
    }
  }
});
