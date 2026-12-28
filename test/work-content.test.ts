import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Message, View } from '../src/pi/shared';
import { workRoute, contentForWork } from '../src/pi/renderer/work-content';
import { chatTab, workTab, type WorkspaceTab } from '../src/pi/renderer/workspace-tabs';
import type { ReadingState } from '../src/pi/renderer/Workbench';

const owner='project';
const files=workTab(owner,{tab:'files'});
const changes=workTab(owner,{tab:'changes'});
const delivered=workTab(owner,{tab:'delivery'});
const blank=workTab(owner,{tab:'browser'});
const url=workTab(owner,{tab:'browser',url:'https://example.invalid'});
const write={role:'tool',file:'a.html',applied:true} as Message;
const actions:string[]=[];
const cards=(tabs:WorkspaceTab[], messages:Message[]=[], terminal:'open'|'hidden'|'closed'='closed',
  memory:ReadingState={})=>{
  const deck={tabs,history:tabs.map(t=>t.id)};
  const view={session:{id:owner},messages} as View;
  return contentForWork({view,deck,current:workRoute(deck,owner,messages.length>0),
    memory:()=>memory,terminal,showTerminal:()=>actions.push('shell'),
    visit:t=>actions.push(t.id),close:id=>actions.push('close:'+id)});
};

test('empty and old workbench routes never manufacture content or start a terminal',()=>{
  const empty=[blank,delivered,changes,workTab(owner,{tab:'activity'}),workTab(owner,{tab:'render'}),files];
  assert.deepEqual(cards(empty),[]);
  assert.deepEqual(cards(empty,[{...write,priorWorkspace:true},{...write,error:'failed'},{...write,running:true}]),[]);
  assert.deepEqual(cards([blank],[],'closed',{url:'https://example.invalid'}).map(c=>c.kind),['browser']);
  assert.deepEqual(cards([files],[],'closed',{directoryHasFiles:true}).map(c=>c.kind),['files']);
  assert.deepEqual(actions,[]);
});

test('select only live content and preserve the selected file or reply identity',()=>{
  const a=workTab(owner,{tab:'files',path:'one/a.txt'}), b=workTab(owner,{tab:'files',path:'two/a.txt'});
  const chat=chatTab('fork',false);
  const row=cards([chat,changes,url,a,b,delivered],[write],'hidden');
  assert.deepEqual(row.map(c=>c.kind),['browser','terminal','files','files','changes','side']);
  assert.deepEqual(row.filter(c=>c.selected).map(c=>c.id),[b.id]);
  row[2].onSelect();row[3].onClose?.();row[1].onSelect();
  assert.deepEqual(actions.splice(0),[a.id,'close:'+b.id,'shell']);
  assert.deepEqual(cards([url,chat],[write],'open').filter(c=>c.selected).map(c=>c.kind),['terminal']);
});

test('renders and plans keep their own routes without adding tool categories',()=>{
  const preview=workTab(owner,{tab:'render',previewPath:'site/test.html'});
  const plan=workTab(owner,{tab:'plan',messageId:'version-a'});
  const turns=workTab(owner,{tab:'changes',turnId:'12'});
  const parts=cards([plan,preview,turns],[write]);
  assert.deepEqual(parts.map(c=>c.kind),['browser','files','changes']);
  parts.forEach(c=>c.onSelect());
  assert.deepEqual(actions.splice(0),[preview.id,plan.id,turns.id]);
  const legacy={tabs:[delivered],history:[delivered.id]};
  assert.deepEqual(workRoute(legacy,owner,false),files);
  assert.deepEqual(legacy.tabs,[delivered]);
});
