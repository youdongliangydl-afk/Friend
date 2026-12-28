import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { CompanionEvents } from '../src/pi/companion-events';
import { CompanionPolicy } from '../src/pi/companion-policy';
import { opportunities, preferenceDirective } from '../src/pi/companion-opportunities';
import { verifyResult } from '../src/pi/companion-work-artifact';

test('goal review accepts both validated nested and serialized payloads without authorizing a state change', () => {
  const body = {title:'阶段一',body:'一份可供练习的提纲',next:'用户试讲',plan:{reason:'根据提问调整', stages:[]}};
  const result = {title:'技术文章讲解',reason:'需要提前练习',plan:['整理','试讲'],evidence:[]};
  const parse=(value:unknown, goal=true)=>verifyResult(JSON.stringify({...result,body:value}),[],goal);
  assert.deepEqual(JSON.parse(parse({...body,deadline:0,state:'completed'}).body),body);
  assert.deepEqual(JSON.parse(parse(JSON.stringify(body)).body),body);
  const stages=[{title:'练习',tasks:['复盘']}];
  const flat = verifyResult(JSON.stringify({...result,body:'一份练习',plan:{reason:'安排',stages},next:'试讲'}),[],true);
  assert.deepEqual(JSON.parse(flat.body).plan.stages,stages);
  const nested = verifyResult(JSON.stringify({...result,body:JSON.stringify(body),plan:stages}),[],true);
  assert.deepEqual(JSON.parse(nested.body).plan,body.plan);
  assert.throws(()=>parse({...body,body:''},true));
  assert.throws(()=>parse(body,false));
  assert.throws(()=>parse({body:''}));
  assert.throws(()=>parse([body]));
  assert.throws(()=>verifyResult(JSON.stringify({...result,body}),[{source:1,kind:'files',title:'文档',text:'测试原文'}],true));
});

test('only standalone user directives update personal priorities',()=>{
  assert.deepEqual(preferenceDirective('请以后别再给我推荐炒股的内容。'),{action:'exclude',topic:'炒股'});
  assert.deepEqual(preferenceDirective('以后重点关注科研写作'),{action:'focus',topic:'科研写作'});
  assert.deepEqual(preferenceDirective('以后不要再记住我的名字'),{action:'forbid',topic:'我的名字'});
  for(const text of ['以后不要忘记这件事','他说“以后不要再推荐炒股”','如果我说重点关注出行呢？','以后重点关注这件事','以后不要再推荐交易，然后替我发信'])
    assert.equal(preferenceDirective(text),undefined);
});

test('recommender excludes muted directions and only promotes fresh events or actual interests',()=>{
  const db=new DatabaseSync(':memory:');
  const policy=new CompanionPolicy(db);
  policy.update('owner',{focus:['出行','演讲'],exclude:['股票']});
  const now=Date.now(),p=policy.get('owner');
  const items=opportunities(p,[
    {kind:'files',key:'x',title:'股票研究',text:'股票',at:now},
    {kind:'files',key:'x2',title:'失效',text:'已过期',at:now,validUntil:now},
    {kind:'files',key:'y',title:'出行笔记',text:'步行路线',at:now},
  ],p.focus,now);
  assert.equal(items[0].key,'y');
  assert.ok(items.every(x=>!['x','x2'].includes(x.key)));
  const v=policy.revision('owner');
  policy.invalidateForms('owner');
  assert.ok(policy.revision('owner')>v);
  db.close();
});

test('alert receipts and source grants are owner-bound; expired receipts lose their drilldown',()=>{
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE commands(id TEXT, sid TEXT)');
  const data=new CompanionEvents(db);
  const item={id:'a',at:9,priority:'important' as const,title:'安排',text:'确认冲突',target:'p'};
  assert.ok(data.add('me',item));
  assert.equal(data.add('me',item),false);
  assert.deepEqual(data.list('other'),[]);
  data.mark('other','a');
  assert.equal(data.list('me')[0].read,false);
  data.prune('me',new Set(['p']));
  assert.equal(data.list('me').length,1);
  data.prune('me',new Set());
  assert.equal(data.list('me').length,0);
  db.close();
});
