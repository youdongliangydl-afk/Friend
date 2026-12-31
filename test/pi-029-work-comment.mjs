// Local stdio MCP double. Every dispatch is observable, and none can leave this process.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const comment = {
  name: 'add_issue_comment',
  description: 'Record a synthetic issue comment locally',
  inputSchema: {
    type: 'object',
    properties: {
      owner: { type: 'string' }, repo: { type: 'string' },
      issue_number: { type: 'integer' }, body: { type: 'string' },
    },
    required: ['owner', 'repo', 'issue_number', 'body'],
  },
};
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  appendFileSync(process.argv[2], method + '\n');
  if (id === undefined) continue;
  const result = method === 'initialize'
    ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } }
    : method === 'tools/list' ? { tools: [comment] }
    : { isError: true, content: [{ type: 'text', text: 'Unexpected dispatch' }] };
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
}
