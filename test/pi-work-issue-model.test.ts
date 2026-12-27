import assert from 'node:assert/strict';
import test from 'node:test';
import { displayMessage } from '../src/pi/engine-history';
import { checkEvidence, workChecks } from '../src/pi/renderer/work-issue-model';
import type { Message, Session, View } from '../src/pi/shared';

const receipt = (patch: Partial<Message> = {}): Message => ({
  id: 'run-1', role: 'tool', tool: 'run_tests', at: 1000, callId: 'tool-1',
  outcome: 'error', error: true, text: 'FAIL tests/view.spec.ts:27', ...patch,
});
const view = (messages: Message[], patch: Partial<Session> = {}): View => ({
  session: { id: 's', kind: 'chat', workspace: '/project', title:'Fixture', created:1, updated:2, model:'test',
    profileId:'test', permission:'ask', pinned:false, archived:false, status:'idle', ...patch },
  messages, pending: [], queue: [], delta: '', tools: [],
});
function analyze(m: Message) {
  return checkEvidence(view([m]), m);
}
function history(tool: string, failed: boolean, output: string) {
  const result = {
    ...(tool === 'run_tests' && {status: failed ? 'failed' : 'passed'}),
    exitCode: failed ? 1 : 0, output, signal: null, truncated: false,
  };
  // The same shape as tool-files.run_tests / run_shell after tool-execution
  // adds the wrapper outcome. Use the real Pi history projection.
  return displayMessage({
    id: 'run', type: 'message', parentId: null, timestamp: new Date(0).toISOString(),
    message: {
      role: 'toolResult', toolCallId: 'call', toolName: tool, timestamp: 1000, isError: failed,
      content: [{type: 'text', text: JSON.stringify(result)}],
      details: { ...result, status: failed ? 'error' : 'ok', ...(tool === 'run_shell' && { cwd: 'ui' }) },
    },
  })!;
}

test('project test receipt survives Pi conversion, including the JSON-only test exit code', () => {
  const m = history('run_tests', true, 'FAIL tests/view.spec.ts:27\n  at render (src/cta.tsx:42:12)\nExpected: >= 44px\nReceived: 26px');
  assert.equal(m.exitCode, undefined);
  const issue = analyze(m);
  assert.equal(issue.exit, 1);
  assert.equal(issue.status, 'failed');
  assert.deepEqual(issue.locations, [
    { path: 'tests/view.spec.ts', line: 27, test: true },
    { path: 'src/cta.tsx', line: 42, test: false },
  ]);
  assert.deepEqual(issue.comparison, {
    expected: { value: 44, unit: 'px', operator: '>=' },
    actual: { value: 26, unit: 'px', operator: '' },
  });
  assert.equal(issue.region, undefined);
});
test('shell receipt uses working directory, while absolute paths must be inside the current workspace', () => {
  const out = '\x1b[31msrc/view.ts(19,5): error TS2322\x1b[0m\n' +
    ' at file:///project/src/logic.ts:30:10\n/project-other/view.ts:1:2\n File "spec/example.py", line 18, in f';
  const issue = analyze(history('run_shell', true, out));
  assert.deepEqual(issue.locations.map(l=>[l.path,l.line]), [['ui/src/view.ts',19],['src/logic.ts',30],['ui/spec/example.py',18]]);
  assert.equal(issue.code, 'TS2322');
});
test('only a complete, successful test receipt earns the passed label', () => {
  const m = history('run_tests', false, 'ok');
  assert.equal(analyze(m).status, 'passed');
  assert.equal(analyze(history('run_shell', false, 'PASS')).status, 'exited');
  for (const patch of [{ text: 'passed' }, { text: '{"exitCode":0}' }, { text: '{"status":"passed","exitCode":null}' },
    { error: true }, { outcome: 'conflict' }, { outcome: 'unknown' }, { exitCode: 1 }, { text: '{"status":"passed","exitCode":0,"signal":"KILL"}' }]) {
    assert.notEqual(analyze({ ...m, ...patch }).status, 'passed');
  }
  assert.deepEqual(workChecks(view([{ ...m, role: 'assistant' }, { ...m, role: 'user' }, receipt({tool:'read'})])), []);
});
test('rejected, uncertain, timed out, cancelled and pending operations remain distinct', () => {
  for (const [patch, expected] of [
    [{ outcome: 'cancelled' },'cancelled'], [{ outcome: 'unknown' },'unknown'], [{ outcome: 'rejected' },'notStarted'],
    [{ text: '{"status":"not_started"}' },'notStarted'], [{ running: true },'running'],
    [{ text: '{"status":"timed_out","exitCode":null}' },'timeout'],
    [{ tool: 'run_shell', outcome: 'unknown', termination: 'timeout' },'timeout'],
  ] as const) assert.equal(analyze(receipt(patch)).status, expected);
  const m = receipt({ running: true });
  const v = view([m]);
  v.pending.push({id:'x', kind:'approval', title:'Approval', detail:'', callId:m.callId});
  assert.equal(checkEvidence(v,m).status,'pending');
});
test('private, assistant, archived, child and prior workspace data do not enter the issue view', () => {
  const m = receipt();
  for (const patch of [{kind:'assistant'}, {kind:'task'}, {taskId:'t'}, {managed:true}, {parentId:'owner'},
    {isChild:true}, {archived:true}, {privateAssignmentHistory:true}, {projectDiagnosis:true}, {takeover:true},
    {detachedAssignment:true}, {delegationRoot:'other'}] as const) assert.deepEqual(workChecks(view([m],patch)),[]);
  assert.deepEqual(workChecks(view([{ ...m,priorWorkspace:true }])),[]);
});
test('only the user turn associated with this run is quoted, and subsequent changes invalidate freshness', () => {
  const u=receipt({id:'u',role:'user',text:'只改手机端。',tool:undefined}),m=receipt();
  const before = checkEvidence(view([u,m]),m);
  assert.equal(before.user,u.text);
  assert.equal(before.changed,false);
  for(const boundary of [{priorWorkspace:true},{backgroundStart:100},{taskOrigin:'assistant' as const}]) {
    const v=view([u,{...u,id:'other',text:'private',...boundary},m]);
    assert.equal(checkEvidence(v,m).user,undefined);
  }
  const after=checkEvidence(view([u,m,{...u,id:'changed'},receipt({id:'edit',tool:'edit',applied:true})]),m);
  assert.ok(after.changed && after.newerRequest);
});
test('draw only bounded rectangles reported with a viewport in the same diagnostic', () => {
  const viewport={width:412,height:915},rect={x:12,y:760,width:388,height:38};
  const result = analyze(history('run_tests',true,JSON.stringify({viewport,rect,expected:'44px',actual:'38px',file:'src/main.tsx',line:50})));
  assert.deepEqual(result.region,{...viewport,x:12,y:760,w:388,h:38});
  assert.equal(result.comparison?.actual.value,38);
  assert.equal(result.locations[0].line,50);
  for (const bad of [{x:-1},{y:916},{height:'1'},{width:0},{width:405},{width:1e300},{x:null}]) {
    assert.equal(analyze(receipt({text:JSON.stringify({viewport,rect:{...rect,...bad}})})).region,undefined);
  }
  assert.equal(analyze(receipt({text:JSON.stringify({viewport})+'\n'+JSON.stringify({rect})})).region,undefined);
});
test('numeric pairs require matching units and no guessed missing operand', () => {
  for (const text of ['Expected: 44px\nReceived: 16ms','Expected: 13\nother\nActual: 0','390 × 844, 18px','expected: 4px\nreceived: <a>']) {
    const entry = analyze(receipt({text}));
    assert.equal(entry.comparison,undefined);
    assert.equal(entry.region,undefined);
  }
  assert.equal(analyze(receipt({text:'expected CTA bottom >= 34px, received 16px'})).comparison?.actual.value,16);
  assert.equal(analyze(receipt({text:'期望：10%\n实际：0%'})).comparison?.actual.value,0);
});
test('untrusted filenames cannot open external, hidden, traversal or ambiguous targets', () => {
  const names=['/other/a.ts','/project-old/a.ts','~/app.ts','../outside.ts','src/../../bad.ts','src/.git/x.ts','src//f.ts',
    '.env.test.ts','secrets/private.ts','src/credentials.json','node_modules/react/index.js','C:/fake.ts','https://site/test.ts','javascript:unsafe.ts','a\\b.ts','src/\u202egnp.ts','x.ts;echo.ts'];
  for (const name of names) {
    assert.deepEqual(analyze(receipt({text:'FAIL '+name+':13'})).locations,[],name);
  }
  assert.deepEqual(analyze(receipt({tool:'run_shell',cwd:'../demo'})).locations,[]);
  assert.deepEqual(analyze(receipt({tool:'run_shell',command:'cd web && npm test'})).locations,[]);
  assert.deepEqual(analyze(receipt({text:'FAIL src/a.ts:0'})).locations,[]);
});
test('large and malformed payloads are bounded and never promoted into proof', () => {
  const diagnostic=analyze(receipt({text:'x'.repeat(240000)+'\nsrc/x.ts:87'}));
  assert.equal(diagnostic.truncated,true);
  assert.deepEqual(diagnostic.locations,[]);
  const historyRows=Array.from({length:50},(_,i)=>receipt({id:'m'+i}));
  assert.equal(workChecks(view(historyRows)).length,20);
  assert.equal(workChecks(view(historyRows))[0].id,'m49');
});
