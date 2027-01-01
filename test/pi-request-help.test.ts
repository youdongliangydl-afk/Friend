import assert from 'node:assert/strict';
import test from 'node:test';
import { validateToolArguments, type Tool, type SystemMessage } from '@earendil-works/pi-ai';
import { toToolDeclaration } from '@earendil-works/pi-ai/utils/transcript';
import { requestDescriptions } from '../src/pi/tool-descriptions';
import { requestHelp } from '../src/pi/request-help';
import { createPiTools } from '../src/pi/tools';

const original = createPiTools({workspace:process.cwd(),web:{provider:'duckduckgo'}});
const declarations=original.map(toToolDeclaration);
const row: SystemMessage = {role:'system',content:'test',timestamp:1,toolsAdded:declarations};
const active = requestDescriptions(original)(row,true).toolsAdded!;
const tool = (name:string,list:Tool[]=declarations) => list.find(t=>t.name===name)!;
const validate = (name:string, args:object) => validateToolArguments(tool(name),
  {type:'toolCall',name,id:'call',arguments: JSON.parse(JSON.stringify(args))});
const steps = [{id:'one',text:'check',status:'pending'}];

test('all names, order, original registration and permission boundaries stay stable',()=>{
  assert.equal(active.length,17);
  assert.deepEqual(active.map(t=>t.name),declarations.map(t=>t.name));
  assert.deepEqual(declarations,original.map(toToolDeclaration));
  assert.match(tool('run_tests',active).description,/host approval of the exact script/);
  assert.match(tool('update_plan',active).description,/no execution permission/);
  assert.match(tool('confirm_plan',active).description,/user approval.*publication.*project files.*permissions stay separate/);
  assert.match(tool('verify_deliverable',active).description,/each requiredText.*1-4096.*PDF.js.*unreadable.*Check visuals separately.*unverified/);
  assert.deepEqual(tool('ask_user',active),tool('ask_user'));
  for(const name of ['confirm_plan','verify_deliverable','update_plan']){
    const item=tool(name),input={...row,toolsAdded:[item]};
    assert.equal(requestDescriptions(original,[{name}])(input,true),input);
    for(const variant of [{...item,constrainedSampling:false as const},
      {...item,description:item.description+' custom'},{...item,parameters:{type:'object'}}]){
      const msg={...row,toolsAdded:[variant]};
      assert.equal(requestDescriptions(original)(msg,true),msg);
    }
    assert.deepEqual(requestDescriptions(original)(input,false).toolsAdded![0].parameters,item.parameters);
  }
});

test('plan lengths in model help agree with real Pi validation at both endpoints',()=>{
  for(const name of ['update_plan','confirm_plan']){
    assert.match(tool(name,active).description,/id 1-48 chars, text 1-240/);
    for(const [field,limit] of [['id',48],['text',240]] as const){
      for(const size of [0,1,limit,limit+1]){
        const check=()=>validate(name,{steps:[{...steps[0],[field]:'x'.repeat(size)}]});
        if(size>0&&size<=limit)assert.doesNotThrow(check);else assert.throws(check);
      }
    }
    assert.throws(()=>validate(name,{steps:[{...steps[0],status:'unapproved'}]}));
    assert.throws(()=>validate(name,{steps:[],extra:true}));
  }
  const name='confirm_plan';
  for(const [key,n] of Object.entries({title:100,summary:300,scope:1200,publication:500,approach:5000,verification:2000,risks:1200})){
    assert.match(tool(name,active).description,new RegExp(key+'(?: \\(send/publish intent\\)| criteria)? '+n+'\\b'));
    assert.doesNotThrow(()=>validate(name,{steps,[key]:'a'.repeat(n)}));
    assert.throws(()=>validate(name,{steps,[key]:'a'.repeat(n+1)}));
    assert.throws(()=>validate(name,{steps,[key]:''}));
  }
});

test('deliverable length aliases agree with path, text, array items and PDF footer validation',()=>{
  const name='verify_deliverable';
  for(const length of [0,1,4096,4097]){
    const text='x'.repeat(length);
    for(const args of [{path:text},{path:'a',requiredText:text},{path:'a',requiredText:[text]},
        {path:'a.pdf',pdf:{footers:[{page:1,text}]}}]){
      const check=()=>validate(name,args);
      if(length>0&&length<=4096)assert.doesNotThrow(check);else assert.throws(check);
    }
  }
  for(const args of [{path:'a',requiredText:[]},{path:'a.pdf',pdf:{footers:[{page:0}]}},{path:'a',expectedSha256:'bad'}])
    assert.throws(()=>validate(name,args));
  for (const name of ['verify_deliverable','update_plan','confirm_plan']){
    const item=structuredClone(tool(name));
    const props=Reflect.get(item.parameters,'properties');
    const field=name==='verify_deliverable'?props.path:props.steps.items.properties.id;
    field.maxLength=77;
    assert.equal(requestHelp(item),item);
  }
});
