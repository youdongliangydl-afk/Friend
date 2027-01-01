import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import type { Pending } from '../src/pi/shared';

const source = resolve(import.meta.dirname, '..');
const { PiHost } = await import(join(source, 'src/pi/host.ts'));
const { Coordinator } = await import(join(source, 'src/pi/coordinator.ts'));
const { createPiTools } = await import(join(source, 'src/pi/tools.ts'));
const { captureDeliveryVersion, recordDeliveryCheck, assessJointDelivery } = await import(join(source, 'src/pi/delivery-evidence.ts'));
const { projectVersion } = await import(join(source, 'src/tools/project-integration.ts'));
const skip = process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec');
const initial = '给报表助手加 PDF 和 Excel 导出，做好告诉我';
const scopeChange = '这版只做 PDF';
const builder = '开发报表导出';
const userContent = 'existing user line\n';
type Call = { key: string; name: string; args: Record<string, unknown> };
type Input = {
  tools: { function: { name: string } }[];
  model: string;
  messages: { role: string; content: string | { type: string; text?: string }[]; tool_call_id?: string }[];
};
const textOf = (message: Input['messages'][number] | undefined) => {
  const content = message?.content;
  return typeof content === 'string' ? content : (content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('\n');
};
const tool = (key: string, name: string, args: Record<string, unknown>): Call => ({ key, name, args });
const viewVersion = (receipt?: Record<string, unknown>) => Number(receipt?.version ?? 0);
const parse = (value?: string) => { try { return value ? JSON.parse(value) : undefined; } catch { return undefined; } };

function folder(t: TestContext, standalone = true) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), '.r3-replay-')));
  const workspace = join(base, 'workspace', '报表助手');
  mkdirSync(workspace, { recursive: true });
  if (standalone) t.after(() => rmSync(base, { recursive: true, force: true }));
  return { base, workspace };
}
async function until<T>(read: () => T | undefined, label: string, timeout = 40000): Promise<T> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = read();
    if (value !== undefined) return value;
    await delay(15);
  }
  throw Error('Missing expected fixture event ' + label);
}

async function callTool(base: string, workspace: string, name: string, args: Record<string, unknown> = {}) {
  const tools = createPiTools({ workspace, projectExecution: { recoveryRoot: join(base, 'recovery') }, authorize: async () => true });
  return tools.find((item: { name: string }) => item.name === name).execute('audit-' + name, args, undefined, undefined, undefined);
}

async function serving(t: TestContext, base: string, workspace: string,
  provider: (input: Input) => Promise<Call | string>, stages: string[]) {
  let count = 0;
  const server = createServer(async (request, response) => {
    try {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw) as Input;
      const choice = await provider(body);
      const message = typeof choice === 'string' ? { content: choice } : {
        tool_calls: [{ index: 0, id: choice.key + '-' + ++count, type: 'function',
          function: { name: choice.name, arguments: JSON.stringify(choice.args) } }],
      };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const choices = [{ delta: { role: 'assistant', ...message }, finish_reason: null },
        { delta: {}, finish_reason: typeof choice === 'string' ? 'stop' : 'tool_calls' }];
      for (const item of choices) response.write('data: ' + JSON.stringify({ id: 'r3-audit', model: body.model, choices: [{ index: 0, ...item }] }) + '\n\n');
      response.end('data: [DONE]\n\n');
    } catch (reason) {
      stages.push('provider-failed ' + String(reason));
      response.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const api = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1/chat/completions';
  const worker = join(base, 'audit-worker.mjs');
  writeFileSync(worker, `import ${JSON.stringify(import.meta.resolve('tsx/esm'))}; await import(${JSON.stringify(pathToFileURL(join(source, 'src/pi/worker.ts')).href)});`);
  const host = new PiHost(join(base, 'data'), worker, {
    get: () => ({ profiles: [{ id: 'default', active: true, locked: false, model: 'fixture', baseUrl: api }], permission: 'ask', defaultMode: 'steer' }),
    model: () => ({ model: 'fixture', baseUrl: api, apiKey: 'fixture-key' }), web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  const coordinator = new Coordinator(host, { tools: () => [] });
  t.after(async () => {
    coordinator.close();
    try { await host.close(); } finally {
      server.closeAllConnections();
      server.close();
      rmSync(base, { recursive: true, force: true });
    }
  });
  const manager = coordinator.manager;
  const owner = host.catalog.get(manager.ensure());
  owner.delegationRoot = workspace;
  host.catalog.save(owner);
  return {host,manager,owner};
}

async function paired(t: TestContext, scenario: 'read-only' | 'retention' | 'old-job' | 'long-draft' | 'background-replacement') {
  const { base, workspace } = folder(t, false);
  const common = join(workspace, 'common.txt');
  writeFileSync(common, userContent);
  // The checker deliberately executes a test with a side-effect in the isolated project.
  const testScript = 'printf test-side-effect > test-created.txt';
  const overwrite = 'printf checker-overwrite > common.txt';
  const sharedEdit = "printf 'shared PDF and Excel change\\n' >> common.txt; printf 'Excel draft' > excel-draft.txt";
  const background = scenario === 'background-replacement' ? 'printf replacement > common.txt' :
    'printf obsolete > old-excel.txt; printf waiting-for-scope; sleep 2';
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({ scripts: { test: testScript } }));
  const stages: string[] = [];
  let blocked = false;
  const provider = async ({ tools, messages }: Input): Promise<Call | string> => {
    const last = messages.findLastIndex((message) => message.role === 'user');
    const input = textOf(messages[last]);
    const receipt = messages.slice(last + 1).findLast((message) => message.role === 'tool');
    const key = receipt?.tool_call_id?.split('-')[0];
    const result = parse(textOf(receipt));
    const personal = tools?.some((candidate) => candidate.function.name === 'task_create');
    if (scenario === 'long-draft') {
      const notice = messages.filter(m=>['system','developer'].includes(m.role))
        .map(textOf).join('\n').includes('本轮已有多次尝试');
      if (notice && personal) stages.push('unexpected-personal');
      if (key?.startsWith('draft')) {
        const i = Number(key.slice(5));
        if (i === 0 && result?.status !== 'applied')
          t.diagnostic('Draft write receipt: ' + textOf(receipt).slice(0, 1000));
        stages.push('draft' + i + (notice?' advice':' clear'));
        return i<7 ? tool('draft'+(i+1),'read',{path:'draft.txt'}) :
          tool('checked','verify_deliverable',{path:'draft.txt'});
      }
      if (key==='checked') {
        const verified = result?.verified === true && result?.path === 'draft.txt' &&
          result?.size === Buffer.byteLength('small draft');
        if (!verified) t.diagnostic('Unexpected verification receipt: ' + textOf(receipt).slice(0, 1000));
        stages.push(notice ? 'stale-notice' : verified ? 'resolved' : 'unverified');
      }
    }
    if (personal) {
      if (!key && input.includes(initial)) return tool('pair', 'task_create', {
        title: builder, topic: '报表导出', goal: '开发版实现本轮 PDF 和 Excel 导出', projectQuote: '报表助手',
        agentMode: 'standard', deliverables: ['PDF', 'Excel'], verificationGoal: '独立核对当前交付版本',
      });
      if (key === 'pair') stages.push(result?.verification ? 'pair-created' : 'pair-failed ' + receipt?.content);
      return '个人助理执行台账。';
    }
    if (!tools?.some((candidate) => candidate.function.name === 'delivery_progress')) return '会话无独立交付。';
    if (!key) return tool('scope', 'delivery_progress', { op: 'status' });
    if (key === 'scope') {
      if (!result?.version) { stages.push('scope-failed ' + receipt?.content); return '当前交付范围不可用。'; }
      return tool('adopt', 'delivery_progress', { op: 'adopt', version: result.version, items: result.required, plan: '核对该版全部必要范围' });
    }
    if (key === 'adopt') {
      if (viewVersion(result) !== 1) return '已采用新版，等待独立复核。';
      if (result?.role === 'build') {
        if (scenario === 'long-draft') return tool('draft0','write',{path:'draft.txt',content:'small draft'});
        if (scenario === 'read-only') return tool('conflict', 'delivery_progress', {
          op: 'conflict', version: 1, files: [{ path: 'common.txt', items: ['PDF', 'Excel'] }], plan: '用户已有编辑，请保留共用文件',
        });
        if (scenario === 'retention') return tool('prepare', 'run_shell', { command: sharedEdit });
        return tool('oldjob', 'start_job', { command: background });
      }
      if (result?.role === 'check' && scenario === 'read-only') {
        await until(() => blocked || undefined, 'builder hold');
        return tool('overwrite', 'run_shell', { command: overwrite });
      }
      return '此轮只准备测试。';
    }
    if (key === 'conflict') { blocked = result?.blocked === true; stages.push('hold ' + blocked); }
    if (key === 'overwrite') return tool('runtest', 'run_tests', {});
    if (key === 'runtest') return tool('startjob', 'start_job', { command: 'printf background-side-effect > job-created.txt' });
    if (key && ['overwrite', 'runtest', 'startjob', 'prepare', 'oldjob'].includes(key))
      stages.push(key + ' ' + String(result?.projectChange?.status ?? result?.status ?? receipt?.content).slice(0, 190));
    return '执行结束。';
  };
  const {host,manager,owner}=await serving(t,base,workspace,provider,stages);
  manager.input({ type: 'send', id: owner.id, text: initial, mode: 'steer' });
  const row = () => parse(host.catalog.db.prepare('SELECT data FROM pi_delivery_revisions ORDER BY revision DESC LIMIT 1').get()?.data as string | undefined);
  let roles;
  try { roles = await until(() => row()?.members, 'real paired appointments'); }
  catch (error) { throw Error(String(error) + ' ' + stages.join(' / ')); }
  const dev = roles.find((role: { role: string }) => role.role === 'build');
  const check = roles.find((role: { role: string }) => role.role === 'check');
  assert.ok(dev?.sessionId && check?.sessionId && dev.sessionId !== check.sessionId);
  // The original owner must approve each specific operation under 'ask'.
  // An isolated execution is not the later request to publish its changes.
  async function approve(sessionId: string, tool: 'write' | 'run_shell' | 'run_tests' | 'start_job', content: string) {
    const card = await until<Pending>(() => host.view(owner.id).pending[0], 'owner approval for ' + tool);
    const original = host.pending(sessionId).find((item: Pending) => item.id === card.id);
    assert.ok(original?.callId, 'the decision must belong to the expected worker call');
    assert.equal(card.kind, 'approval');
    assert.notEqual(card.critical, true);
    assert.equal(card.tool, tool);
    assert.equal(card.risk, tool === 'write' ? 'write' : 'execute');
    assert.equal(card.target, tool === 'write' ? join(workspace, 'draft.txt') : workspace);
    if (tool === 'write') {
      assert.equal(card.before, '');
      assert.equal(card.after, content);
      assert.equal(existsSync(join(workspace, 'draft.txt')), false);
    } else assert.equal(card.detail, content);
    manager.answer({ type: 'answer', id: owner.id, requestId: card.id, value: true });
    const decision = host.catalog.db.prepare('SELECT actor,approved FROM decisions WHERE id=?').get(card.id);
    assert.equal(decision?.actor, 'user');
    assert.equal(decision?.approved, 1);
  }
  if (scenario === 'long-draft') await approve(dev.sessionId, 'write', 'small draft');
  else if (scenario === 'read-only') {
    await approve(check.sessionId, 'run_shell', overwrite);
    await approve(check.sessionId, 'run_tests', testScript);
  } else if (scenario === 'retention') await approve(dev.sessionId, 'run_shell', sharedEdit);
  else await approve(dev.sessionId, 'start_job', background);
  return { base, workspace, common, dev, check, row, stages, host, manager, owner };
}

test('a paired worker checks its draft without injected retry advice in either role or history', {skip,timeout:60000},async t=>{
  const {stages,host,dev,workspace}=await paired(t,'long-draft');
  await until(()=>stages.find(x=>['resolved','stale-notice','unverified'].includes(x)),'delivery verification');
  assert.deepEqual(stages.filter(stage=>stage.startsWith('draft')),Array.from({ length: 8 },(_,i)=>'draft'+i+' clear'));
  const receipts = host.view(dev.sessionId).messages.filter((m: {tool?:string})=>m.tool==='verify_deliverable');
  assert.equal(receipts.length,1);
  const local = parse(receipts[0].text);
  assert.equal(local?.verified, true, receipts[0].text);
  assert.equal(local.path, 'draft.txt');
  assert.equal(local.size, Buffer.byteLength('small draft'));
  assert.ok(stages.includes('resolved') && !stages.includes('unexpected-personal'), JSON.stringify(stages));
  assert.equal(readFileSync(join(workspace,'draft.txt'),'utf8'),'small draft');
  assert.doesNotMatch(JSON.stringify(host.view(dev.sessionId).messages),/本轮已有多次尝试/);
});

test('A06 checker Shell and test scripts respect the frozen shared project', { skip, timeout: 60000 }, async (t) => {
  const { workspace, common, check, row, host, stages } = await paired(t, 'read-only');
  const live = () => host.view(check.sessionId);
  await until(() => live().messages.find((message: { tool?: string; running?: boolean }) => message.tool === 'start_job' && !message.running), 'checker background receipt');
  await until(() => !host.jobs.active(check.sessionId) || undefined, 'checker background settlement');
  assert.ok(row().hold?.paths.includes('common.txt'), JSON.stringify(row()));
  for (const tool of ['run_shell', 'run_tests']) {
    const receipt = live().messages.find((m: { tool?: string }) => m.tool === tool);
    assert.equal(receipt?.projectChange?.status, 'conflict', tool);
  }
  assert.equal(host.jobs.list(check.sessionId).length, 0);
  const result = {
    common: readFileSync(common, 'utf8'),
    testWrite: existsSync(join(workspace, 'test-created.txt')),
    jobWrite: existsSync(join(workspace, 'job-created.txt')),
  };
  t.diagnostic(JSON.stringify({ result, stages, shell: live().messages.filter((item: { tool?: string }) => ['run_shell', 'run_tests'].includes(item.tool ?? '')).map((item: { tool: string; projectChange?: { status: string } }) => [item.tool, item.projectChange?.status]) }));
  assert.deepEqual(result, { common: userContent, testWrite: false, jobWrite: false });
});

async function reviewSharedWrite(f: Awaited<ReturnType<typeof paired>>, accept: boolean, beforeAnswer?: () => void) {
  const { owner, host, dev, common, workspace, manager } = f;
  const pending = await until(() => {
    const card = host.view(owner.id).pending.find((item: { target?: string }) => item.target === common);
    if (card) return card;
    const completed = host.view(dev.sessionId).messages.find((item: { tool?: string; running?: boolean }) =>
      item.tool === 'run_shell' && !item.running);
    if (completed) throw Error('Missing owner confirmation before Shell publication ' +
      JSON.stringify(completed.projectChange ?? completed.text));
  }, 'wait for shared original preview');
  assert.equal(pending.tool, 'project_publish');
  assert.equal(pending.before, userContent);
  assert.equal(pending.after, userContent + 'shared PDF and Excel change\n');
  assert.equal(readFileSync(common,'utf8'), userContent);
  assert.equal(existsSync(join(workspace,'excel-draft.txt')), false);
  beforeAnswer?.();
  const answer = { type:'answer', id:owner.id, requestId:pending.id, value:accept };
  manager.answer(answer);
  assert.throws(() => manager.answer(answer));
  const decision = host.catalog.db.prepare('SELECT actor,approved FROM decisions WHERE id=?').get(pending.id);
  assert.equal(decision?.actor,'user');
  assert.equal(decision?.approved,Number(accept));
}

test('declining a shared Shell publication preserves the entire original project', { skip, timeout:60000 }, async t => {
  const f = await paired(t, 'retention');
  await reviewSharedWrite(f,false);
  const completed = await until(() => f.host.view(f.dev.sessionId).messages.find(
    (item:{tool?:string;running?:boolean}) => item.tool==='run_shell' && !item.running), 'declined project receipt');
  assert.equal(completed.projectChange.status,'conflict');
  assert.equal(readFileSync(f.common,'utf8'),userContent);
  assert.equal(existsSync(join(f.workspace,'excel-draft.txt')),false);
});

test('a live project change during owner review invalidates the entire staged Shell batch', { skip, timeout:60000 }, async t => {
  const f = await paired(t,'retention');
  await reviewSharedWrite(f,true,()=>writeFileSync(f.common,'concurrent user version'));
  const completed = await until(() => f.host.view(f.dev.sessionId).messages.find(
    (item:{tool?:string;running?:boolean}) => item.tool==='run_shell' && !item.running), 'project conflict receipt');
  assert.equal(completed.projectChange.status,'conflict');
  assert.equal(readFileSync(f.common,'utf8'),'concurrent user version');
  assert.equal(existsSync(join(f.workspace,'excel-draft.txt')),false);
});

test('a background job cannot substitute for approval of a shared replacement', { skip, timeout:60000 }, async t => {
  const { host,dev,common } = await paired(t,'background-replacement');
  const completed = await until(() => {
    const job = host.jobs.list(dev.sessionId)[0];
    if (job && job.status !== 'running') return host.jobs.read(dev.sessionId,job.jobId);
  },'background replacement held');
  assert.equal(completed.exitCode,0);
  assert.equal(completed.projectChange?.status,'conflict');
  assert.equal(readFileSync(common,'utf8'),userContent);
});

test('A05/A06 a scope reduction accounts for already integrated Shell changes to shared files', { skip, timeout: 60000 }, async (t) => {
  const f = await paired(t,'retention');
  const { common, dev, row, host, manager, stages } = f;
  await reviewSharedWrite(f,true);
  const previous = await until(() => host.view(dev.sessionId).messages.find((item: { tool?: string; projectChange?: { status: string } }) => item.tool === 'run_shell' && item.projectChange?.status === 'integrated'), 'completed Shell write before narrowing');
  assert.match(readFileSync(common, 'utf8'), /existing user line\nshared PDF and Excel change/);
  manager.input({ type: 'send', id: dev.sessionId, text: scopeChange, mode: 'steer' });
  const changed = await until(() => row()?.version === 2 ? row() : undefined, 'the same work input created revision 2',12000)
    .catch((error) => {
      const id=dev.sessionId;
      const work=host.view(id);
      t.diagnostic(JSON.stringify({stages,entry:work.messages.map((m: {id:string;role:string;text:string})=>[m.id,m.role,m.text.slice(0,70)]),
        status:work.session.status,queue:host.catalog.queue(id),row:row(),
        commands:host.catalog.db.prepare('select * from pi_delivery_commands').all(),receipts:host.catalog.db.prepare('select * from pi_input_receipts').all()}));
      throw error;
    });
  t.diagnostic(JSON.stringify({ hold: changed.hold ?? null, retained: changed.retained, excluded: changed.excluded,
    shellPaths: previous.projectChange.changes.map((item: { path: string }) => item.path), stages }));
  assert.deepEqual(changed.excluded, ['Excel']);
  assert.ok(changed.hold?.paths.includes('common.txt'), 'An unattributed Shell change to existing shared source needs a decision');
});

test('A05/A06 an approved old background job cannot publish after the requirement changes', { skip, timeout: 60000 }, async (t) => {
  const { workspace, dev, row, host, manager } = await paired(t, 'old-job');
  const job = await until(() => {
    const activeJob = host.jobs.list(dev.sessionId)[0];
    if (activeJob && host.jobs.read(dev.sessionId, activeJob.jobId).output === 'waiting-for-scope') return activeJob;
  }, 'actual isolated old job');
  assert.equal(existsSync(join(workspace, 'old-excel.txt')), false);
  manager.input({ type: 'send', id: dev.sessionId, text: scopeChange, mode: 'steer' });
  const changed = await until(() => row()?.version === 2 ? row() : undefined, 'requirement changed before the job completes');
  const observed = await until(() => {
    let item;
    try { item = host.jobs.read(dev.sessionId, job.jobId); } catch { return { status: 'invalidated' }; }
    return item.status !== 'running' ? item : undefined;
  }, 'old background completion');
  t.diagnostic(JSON.stringify({ requirement: changed.required, oldJob: observed.status, projectChange: observed.projectChange?.status,
    oldFileExists: existsSync(join(workspace, 'old-excel.txt')) }));
  assert.equal(existsSync(join(workspace, 'old-excel.txt')), false);
});

test('A10/R3 source changed after a real integrated project test cannot pass with identical deliverable bytes', { skip }, async (t) => {
  const { base, workspace } = folder(t);
  writeFileSync(join(workspace, 'report.txt'), 'stable report');
  writeFileSync(join(workspace, 'source.txt'), 'enabled');
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({ scripts: { test: 'grep -qx enabled source.txt' } }));
  const before = captureDeliveryVersion(workspace, ['report.txt']);
  const result = await callTool(base, workspace, 'run_tests');
  assert.equal(result.details.status, 'ok', result.content[0]?.text);
  assert.equal(result.details.projectTestVersion, await projectVersion(workspace));
  writeFileSync(join(workspace, 'source.txt'), 'broken');
  assert.notEqual(result.details.projectTestVersion, await projectVersion(workspace));
  const repeat = await callTool(base, workspace, 'run_tests');
  assert.equal(repeat.details.testStatus, 'failed');
  const scope = { deliveryId: 'report', version: 2, requirement: 'Review the current release' };
  const checker = { taskId: 'checker', sessionId: 'checker-session', runId: 'checker-run' };
  const producer = { taskId: 'builder', sessionId: 'builder-session', runId: 'builder-run' };
  const check = await recordDeliveryCheck({ scope, checker, before, messages: [{ id: 'real-test', callId: 'audit-run_tests',
    role: 'tool', tool: 'run_tests', at: Date.now(), text: result.content[0].text, error: false,
    projectTestVersion: result.details.projectTestVersion, projectChange: result.details.projectChange }] });
  const verdict = assessJointDelivery({ scope, producer, expected: before, expectedChecker: checker, check });
  t.diagnostic(JSON.stringify({ verdict: verdict.ok, realRerun: repeat.details.testStatus, identicalArtifacts: before.key === check.version.key, problems: verdict.problems }));
  assert.equal(verdict.ok, false, 'the former test receipt is stale even when artifact hashes match');
});

test('R3 a linked Git worktree cannot claim the former branch after an equal-content switch', { skip }, async (t) => {
  const { base, workspace } = folder(t);
  const git = (root: string, ...args: string[]) => execFileSync('/usr/bin/git', ['-C', root, ...args], { stdio: 'ignore' });
  git(workspace, 'init', '--quiet');
  writeFileSync(join(workspace, 'same.txt'), 'same in both branches');
  git(workspace, 'add', 'same.txt');
  git(workspace, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'baseline');
  const linked = join(base, 'linked');
  git(workspace, 'worktree', 'add', '-qb', 'fixture-first', linked);
  const version = await projectVersion(linked);
  const first = await callTool(base, linked, 'run_shell', { command: 'printf changed > same.txt' });
  git(linked, 'switch', '-qc', 'fixture-second');
  const observed = await projectVersion(linked);
  t.diagnostic(JSON.stringify({ before: version, after: observed, cleanFileChange: first.details.projectChange?.status, rootGitFile: readFileSync(join(linked, '.git'), 'utf8').trim().startsWith('gitdir:') }));
  assert.notEqual(observed, version, 'linked worktree githash must rebind when the actual HEAD changes');
  assert.equal(first.details.status, 'ok', 'clean linked-worktree changes should integrate');
});
