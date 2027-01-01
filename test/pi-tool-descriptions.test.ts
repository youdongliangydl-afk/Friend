import assert from 'node:assert/strict';
import test from 'node:test';
import type { SystemMessage, Tool } from '@earendil-works/pi-ai';
import { getCurrentTools, getToolStateChanges, toToolDeclaration } from '@earendil-works/pi-ai/utils/transcript';
import { createPiTools } from '../src/pi/tools';
import { requestDescriptions, toolDescriptions } from '../src/pi/tool-descriptions';

const builtins = createPiTools({workspace: process.cwd(), web: { provider: 'duckduckgo' }});
const input: SystemMessage = { role: 'system', content: 'base', timestamp: 1,
  toolsAdded: builtins.map(toToolDeclaration), toolsRemoved: [{name:'stale'}] };

test('only built-in descriptions change, preserving scope, schemas and persistent definitions', () => {
  const before = structuredClone(input);
  const project = requestDescriptions(builtins);
  const out = project(input);
  assert.equal(out.toolsRemoved, input.toolsRemoved);
  assert.equal(out.content, input.content);
  assert.equal(out.toolsAdded!.length, input.toolsAdded!.length);
  let changed=0;
  for (const [i, tool] of out.toolsAdded!.entries()) {
    const original = input.toolsAdded![i];
    assert.deepEqual({ ...tool, description: original.description }, original);
    assert.equal(tool.parameters, original.parameters);
    if (Object.hasOwn(toolDescriptions, original.name)) {
      changed++;
      assert.equal(tool.description, toolDescriptions[original.name as keyof typeof toolDescriptions].request);
    } else assert.equal(tool, original);
  }
  assert.equal(changed, 13);
  assert.deepEqual(input, before);
  assert.equal(project(out), out);
  assert.deepEqual(getToolStateChanges(getCurrentTools([input]), builtins),
    getToolStateChanges(getCurrentTools([before]), builtins));
  assert.deepEqual(builtins.map(toToolDeclaration), before.toolsAdded);
});

test('custom descriptions, managed commands, remote names and old schemas are left intact', () => {
  const original = input.toolsAdded!.find(t => t.name === 'run_shell')!;
  const project = requestDescriptions(builtins);
  const use = (tools:Tool[], remote = false) => {
    const row = {...input, toolsAdded:tools};
    const fn = remote ? requestDescriptions(builtins, [{name: 'run_shell'}]) : project;
    assert.equal(fn(row),row);
  };
  use([original],true);
  use([{...original, description: original.description + ' managed-only'}]);
  use([{...original, parameters:{type:'object',additionalProperties:true}}]);
  use([{...original, constrainedSampling:false}]);
  use([{...original, name:'custom'}, {...original, name:'constructor'}]);
  use([]);
  const row = {...input,toolsAdded:[original]};
  assert.equal(requestDescriptions([])(row),row);
  assert.equal(requestDescriptions([{...original,description:'custom'}])(row),row);
});

test('the model retains all operational constraints and the tool policy remains separate', () => {
  const out=requestDescriptions(builtins)(input);
  const tool=(name:string)=>out.toolsAdded!.find(x=>x.name===name)!;
  const shell=tool('run_shell');
  assert.match(shell.description,/approval.*relative cwd.*arbitrary host code.*30000/);
  assert.deepEqual(Reflect.get(shell.parameters,'properties').timeoutMs,{type:'integer',minimum:1000,maximum:86400000});
  assert.match(tool('write').description,/host approval policy.*relative paths.*edit/i);
  assert.match(tool('edit').description,/exact unique.*host approval policy.*existing files.*relative/i);
  assert.match(tool('read').description,/documentText.*2 MiB.*no OCR.*original bytes.*nextOffset.*expectedHash.*1-based inclusive/);
  assert.match(tool('verify_deliverable').description,/PDF.js.*extracted text.*unreadable.*pageCount.*footers.*1-based.*requiredText.*visuals.*unverified/);
  assert.match(tool('confirm_plan').description,/user approval.*pending steps.*out of project files.*permissions stay separate/);
  assert.match(tool('update_plan').description,/no execution permission/);
  for (const name of ['ask_user','web_search','academic_search','fetch_url'])
    assert.equal(tool(name),input.toolsAdded!.find(x=>x.name===name));
});
