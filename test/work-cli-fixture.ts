import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';

export const entry = fileURLToPath(new URL('../scripts/friend.mjs', import.meta.url));
type Request = {
  model: string;
  messages: { role: string; content?: unknown }[];
  tools?: { function: { name: string } }[];
};
type Action = string | { tool: string; args: object } | { hold: () => void } | { status: number };

export async function cliFixture(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), 'friend-work-cli-'));
  const workspace = join(temp, 'project');
  const dataDir = join(temp, 'state');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'memo.txt'), 'LOCAL-READ-EVIDENCE');
  writeFileSync(join(workspace, 'AGENTS.md'), 'PRIVATE-PROJECT-INSTRUCTIONS');
  const requests: Request[] = [];
  const actions: Action[] = [];
  const children = new Set<ReturnType<typeof spawn>>();
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const input: Request = JSON.parse(raw);
    requests.push(input);
    const action = actions.shift() ?? 'fixture-already-finished';
    if (typeof action !== 'string' && 'status' in action)
      return res.writeHead(action.status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'fixture-key' } }));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = (delta: object, finish_reason: string | null = null) => {
      res.write(`data: ${JSON.stringify({ id: 'sample', model: input.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    };
    if (typeof action === 'string') {
      chunk({ role: 'assistant', content: action });
      chunk({}, 'stop');
    } else if ('hold' in action) {
      chunk({ role: 'assistant', content: 'partial' });
      action.hold();
      return;
    } else {
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${requests.length}`, type: 'function',
        function: { name: action.tool, arguments: JSON.stringify(action.args) } }] });
      chunk({}, 'tool_calls');
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const child of children) child.kill('SIGKILL');
    server.closeAllConnections();
    server.close();
    rmSync(temp, { recursive: true, force: true });
  });
  const env = {
    PATH: process.env.PATH,
    HOME: temp,
    FRIEND_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    FRIEND_MODEL: 'test-model',
    FRIEND_API_KEY: 'fixture-key',
    FRIEND_DATA_DIR: dataDir,
  };
  function start(args: string[], input: string | Buffer = '', overrides: NodeJS.ProcessEnv = {}) {
    const child = spawn(process.execPath, [entry, ...args], { cwd: workspace, env: { ...env, ...overrides }, stdio: ['pipe', 'pipe', 'pipe'] });
    children.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', value => { stdout += value; });
    child.stderr.setEncoding('utf8').on('data', value => { stderr += value; });
    child.stdin.end(input);
    const result = once(child, 'close').then(([code, signal]) => {
      children.delete(child);
      return { code, signal, stdout, stderr };
    });
    return { child, result };
  }
  const run = (args: string[], input?: string) => start(args, input).result;
  return { actions, requests, workspace, run, start, env };
}
