import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MatterReplies } from '../src/pi/matter-replies';
import { PersonalDecisionService } from '../src/pi/personal-decision-service';

test('only an original excerpt from this turn can answer a referenced Work question, never a permission',async()=>{
  const replies = new MatterReplies(), service = new PersonalDecisionService(id=>id==='owner');
  const answers:unknown[]=[];
  for (const key of ['business','approval','other']) service.publish({
    ownerId:'owner',key,matterId:key==='other'?'b':'a',title:'准备多少份？',detail:'请给出人数。',
    ...(key!=='approval' && {chatReply:'answer' as const}),allowSupplement:true,
    current:()=>true,choices:[],resolve:r=>{answers.push(r);},
  });
  const text='按 20 人，还有两位候补。';
  const turn = replies.prepare({type:'send',id:'owner',text,matterId:'a'},'msg',service.pending('owner'),()=>false,()=>'-')!;
  turn.bind();
  assert.deepEqual(turn.context.pendingDecisions.map(d=>d.action),['answer','panelOnly']);
  const reply=(index:number,quote:string,request='msg')=>replies.apply(service,'owner',request,text,'task_reply',{index,quote});
  await assert.rejects(reply(1,'100 人'));
  await assert.rejects(reply(2,text));
  await assert.rejects(reply(1,text,'older'));
  assert.equal(answers.length,0);
  await reply(1,'按 20 人');
  assert.deepEqual(answers,[{kind:'supplement',text:'按 20 人'}]);
  await assert.rejects(reply(1,text));
  assert.equal(service.count('owner'),2);
});

test('model cannot choose attachment paths, borrow another turn or send changed files',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'reply-'));
  try {
    const file=join(dir,'list.csv');
    writeFileSync(file,'one');
    const replies=new MatterReplies(),service=new PersonalDecisionService(()=>true);
    let count=0;
    const binding=service.publish({ownerId:'owner',key:'files',matterId:'a',title:'缺少 list.csv',detail:'',
      choices:[{id:'ready',label:'继续'}],current:()=>true,allowInputFiles:true,chatReply:'files',
      impact:()=>({kind:'missing',paths:['list.csv'],blockedSteps:[]}),resolve:()=>{count++;}})!;
    const turn=replies.prepare({id:'owner',type:'send',text:'',matterId:'a',
      attachments:[file],supply:{decisionId:binding.id,token:binding.token}},
      'msg',service.pending('owner'),p=>p===file,()=>'scope')!;
    turn.bind();
    assert.ok(turn.context.pendingSupply);
    assert.ok(!JSON.stringify(turn.context).includes(binding.token));
    assert.ok(!JSON.stringify(turn.context).includes(file));
    const send=(request:string,args={})=>replies.apply(service,'owner',request,'','task_supply_files',args);
    await assert.rejects(send('other'));
    await assert.rejects(send('msg',{paths:[file]}));
    writeFileSync(file,'changed');
    await assert.rejects(send('msg'));
    assert.equal(count,0);
    assert.equal(service.count('owner'),1);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
