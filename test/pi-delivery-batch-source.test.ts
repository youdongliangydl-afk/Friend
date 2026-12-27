import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { batchSources, recheckBatchSource } from '../src/pi/delivery-batch-source';
import { friendCodemodeExtension } from '../src/pi/codemode';
import { PiEngine } from '../src/pi/engine';
import { displayMessage, readHistory } from '../src/pi/engine-history';
import { builtinMode } from '../src/pi/mode-types';
import type { Message } from '../src/pi/shared';

// No provider, client or network. Use the native QuickJS extension and real
// Friend read implementation, with deterministic Pi lifecycle events.
function fixture(t: TestContext, delegated = true) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-nested-source-')));
  const workspace = join(root, 'work');
  mkdirSync(workspace);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const save = (path: string, text: string) => writeFileSync(join(workspace, path), text);
  const secret = 'only-a-local-credential-for-tests';
  const init = {
    id: 'work',
    kind: 'task',
    workspace,
    dataDir: root,
    agentMode: builtinMode('ptc'),
    config: { apiKey: secret },
    allowTaskBatch: delegated,
    web: {},
  };
  const engine = Reflect.construct(PiEngine, [init, () => {}]) as {
    tools: ToolDefinition[];
    onEvent(event: unknown): void;
  };
  const read = engine.tools.find((tool) => tool.name === 'read')!;
  assert.ok(read);
  let program: ToolDefinition;
  const api = {
    on: () => {},
    registerTool: (tool: ToolDefinition) => {
      program = tool;
    },
    getAllTools: () => [read],
    getPendingNamespaces: () => [],
  };
  friendCodemodeExtension()(api as unknown as ExtensionAPI);
  const parent = 'p1';
  const run = async (code: string, complete = true) => {
    const calls: { id: string; name: string; status: string; arguments: unknown }[] = [];
    engine.onEvent({ type: 'tool_execution_start', toolName: 'codemode', toolCallId: parent });
    const context = {
      tools: [read],
      sessionManager: { getBranch: () => [] },
      async executeTool(name: string, args: object, options: { signal: AbortSignal }) {
        assert.equal(name, 'read');
        const id = parent + '/' + (calls.length + 1);
        const call = { id, name, status: 'unfinished', arguments: args };
        calls.push(call);
        engine.onEvent({
          type: 'tool_execution_start',
          toolName: name,
          toolCallId: id,
          parentToolCallId: parent,
        });
        const result = await read.execute(id, args, options.signal, undefined, {} as never);
        assert.doesNotMatch(JSON.stringify(result), /identityHash|batchEvidence/);
        call.status = result.isError ? 'error' : 'ok';
        return { result, toolCall: { id }, isError: result.isError };
      },
    };
    const result = await program.execute(
      parent,
      { code },
      AbortSignal.timeout(10_000),
      undefined,
      context as never,
    );
    const message = {
      role: 'toolResult',
      toolCallId: parent,
      toolName: 'codemode',
      content: result.content,
      details: result.details,
      timestamp: 1234,
      nestedCalls: { complete, calls },
      isError: !!result.isError,
    };
    engine.onEvent({ type: 'message_end', message });
    const entry = {
      type: 'message',
      id: 'entry1',
      parentId: null,
      timestamp: new Date().toISOString(),
      message,
    };
    const projected = displayMessage(entry as never)!;
    assert.ok(projected);
    return { projected, entry, calls, output: JSON.stringify(result.content) };
  };
  return { root, workspace, save, secret, run };
}

test('Promise.all(tools.read) pins exact full inputs without copying contents to Pi or script output', async (t) => {
  const { root, workspace, save, run } = fixture(t);
  const first = '编号,件数\nALPHA-SAMPLE,7\n';
  save('a.csv', first);
  save('b.tsv', '数量\t单价\n12\t4');
  const { projected, entry, output } = await run(`
    const data = await Promise.all(["a.csv", "b.tsv"].map(path => tools.read({path})));
    return data.length;
  `);
  assert.equal(projected.error, false, projected.text);
  assert.doesNotMatch(output, /ALPHA-SAMPLE|identityHash|batchEvidence/);
  assert.doesNotMatch(JSON.stringify(entry), /ALPHA-SAMPLE/);
  const pins = batchSources(projected);
  assert.deepEqual(
    pins.map((pin) => pin.path),
    ['a.csv', 'b.tsv'],
  );
  assert.deepEqual(Object.keys(pins[0]).sort(), ['identityHash', 'path', 'sha256', 'size']);
  assert.equal(pins[0].size, Buffer.byteLength(first));
  const file = join(root, 'history_session.jsonl');
  writeFileSync(
    file,
    [JSON.stringify({ type: 'session', id: 'session', cwd: workspace }), JSON.stringify(entry), ''].join(
      '\n',
    ),
  );
  const [reloaded] = readHistory(file, root, workspace, 'session');
  assert.deepEqual(batchSources(reloaded), pins);
  assert.equal(recheckBatchSource(workspace, reloaded, pins[0]), first);
  assert.equal(recheckBatchSource(workspace, reloaded, { ...pins[0], path: 'other.csv' }), undefined);
  assert.equal(
    recheckBatchSource(workspace, reloaded, { ...pins[0], identityHash: 'a'.repeat(64) }),
    undefined,
  );
  assert.equal(recheckBatchSource(workspace, reloaded, { ...pins[0], sha256: 'a'.repeat(64) }), undefined);
  save('replace.csv', first);
  renameSync(join(workspace, 'replace.csv'), join(workspace, 'a.csv'));
  assert.equal(recheckBatchSource(workspace, reloaded, pins[0]), undefined);
  assert.equal(readFileSync(join(workspace, 'a.csv'), 'utf8'), first);
  save('b.tsv', '数量\t单价\n15\t4');
  assert.equal(recheckBatchSource(workspace, reloaded, pins[1]), undefined);
});

test('readTextBatch correlates pages by file and hash, ignores repetitions and refuses sliced reads', async (t) => {
  const { workspace, run, save } = fixture(t);
  const long = '你好，世界！\n'.repeat(9000);
  save('rows.txt', long);
  save('two.txt', '一行\n两行');
  const { projected, calls } = await run(`
    const result = await readTextBatch(['rows.txt','two.txt','rows.txt']);
    return result.length;
  `);
  assert.equal(projected.error, false, projected.text);
  assert.equal(calls.length, 3);
  const pins = batchSources(projected);
  assert.deepEqual(
    pins.map((pin) => pin.path),
    ['rows.txt', 'two.txt'],
  );
  assert.ok(recheckBatchSource(workspace, projected, pins[0]) === long);
  const sliced = await run('await tools.read({path:"two.txt",endLine:1}); return 1');
  assert.deepEqual(batchSources(sliced.projected), []);
  const partial = await run('await tools.read({path:"rows.txt"}); return 2');
  assert.deepEqual(batchSources(partial.projected), []);
  const gap = await run('await tools.read({path:"two.txt", offset:1}); return 3');
  assert.deepEqual(batchSources(gap.projected), []);
});

test('a script, checkpoint, stale branch, error or incomplete native call list cannot manufacture a read', async (t) => {
  const { run, save } = fixture(t);
  save('a.csv', 'item,units\nsample,3');
  const good = await run('await tools.read({path:"a.csv"}); return 1');
  const original = good.projected;
  assert.equal(batchSources(original).length, 1);
  const fabricated = await run('return ' + JSON.stringify(original.batchEvidence));
  assert.deepEqual(batchSources(fabricated.projected), []);
  const incomplete = await run('await tools.read({path:"a.csv"}); return 2', false);
  assert.deepEqual(batchSources(incomplete.projected), []);
  const failed = await run('await tools.read({path:"a.csv"}); throw Error("stop")');
  assert.deepEqual(batchSources(failed.projected), []);
  for (const update of [
    { role: 'assistant' },
    { tool: 'read' },
    { tool: 'ptc_checkpoint' },
    { priorWorkspace: true },
    { running: true },
    { error: true },
    { callId: 'other' },
    { entryId: 'other' },
    { outcome: 'cancelled' },
    { batchEvidence: undefined, text: JSON.stringify(original.batchEvidence) },
  ] as Partial<Message>[])
    assert.deepEqual(batchSources({ ...original, ...update }), []);
});

test('sensitive paths, secret text, cancelled grants, symlinks and replaced workspace cannot supply sources', async (t) => {
  const { workspace, root, run, save, secret } = fixture(t);
  save('credentials.json', '{"ok":true}');
  save('notes.txt', '资料一。\n'.repeat(1300) + 'password=synthetic');
  save('customer.md', '资料\n' + secret);
  save('values.csv', 'key,value\nA,9');
  const result = await run(
    "await readTextBatch(['credentials.json', 'notes.txt','customer.md','values.csv']); return 4",
  );
  const pins = batchSources(result.projected);
  assert.deepEqual(
    pins.map((pin) => pin.path),
    ['values.csv'],
  );
  const other = join(root, 'other');
  mkdirSync(other);
  writeFileSync(join(other, 'values.csv'), 'key,value\nA,9');
  assert.equal(recheckBatchSource(other, result.projected, pins[0]), undefined);
  renameSync(join(workspace, 'values.csv'), join(workspace, 'old.csv'));
  symlinkSync(join(workspace, 'old.csv'), join(workspace, 'values.csv'));
  assert.equal(recheckBatchSource(workspace, result.projected, pins[0]), undefined);
  const disabled = fixture(t, false);
  disabled.save('x.txt', 'abc');
  assert.deepEqual(
    batchSources((await disabled.run("await tools.read({path:'x.txt'}); return 1")).projected),
    [],
  );
});
