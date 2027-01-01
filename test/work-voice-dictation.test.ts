import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {draftHost,queuedDraft} from './fixtures/pi-draft-restore';
import {DraftBuffer,type PendingDraft} from '../src/pi/renderer/draft-buffer';
import type {Bridge,DraftSave} from '../src/pi/shared';

import { randomUUID } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Goal } from '../src/pi/companion-contract';
import { DictationDraft, DictationDrafts } from '../src/pi/renderer/dictation-draft';
import { GoalProposalCard } from '../src/pi/renderer/GoalProposalCard';
import { dictatedGoalRequest } from '../src/pi/renderer/goal-proposal';

test('037 editable labels cannot forge, remove, duplicate or transfer trusted provenance to another draft',()=>{
  const drafts=new DictationDrafts();
  const owner=randomUUID(), other=randomUUID();
  const main=drafts.get(owner), reply={};
  const first=randomUUID(),second=randomUUID();
  main.edit('【语音转写】手工粘贴的前缀');
  assert.equal(main.active,false);
  main.append(first);
  main.edit('已删除展示标签，并手工改过内容');
  assert.deepEqual(drafts.get(owner).snapshot(),{dictationIds:[first]});
  assert.equal(drafts.get(other).active,false);
  drafts.get(owner,reply).append(second);
  assert.equal(drafts.get(other,reply).active,false);
  assert.equal(drafts.get(owner,{}).active,false);
  const attempted=main.snapshot();
  assert.deepEqual(attempted,{dictationIds:[first]});
  main.append(first,second);
  assert.deepEqual(main.snapshot(),{dictationIds:[first,second]});
  main.sent(attempted.dictationIds);
  assert.deepEqual(main.snapshot(),{dictationIds:[second],restoredDictation:true});
  main.edit(' \n ');
  main.edit('清空后键入');
  main.sent(attempted.dictationIds);
  assert.equal(main.active,false);
  main.append(second);
  main.sent(attempted.dictationIds);
  assert.deepEqual(main.snapshot(),{dictationIds:[second]});
  assert.equal(drafts.get(owner,reply).active,true);
  drafts.forget(owner);
  assert.equal(drafts.get(owner,reply).active,false);
  assert.equal(new DictationDrafts().get(owner).active,false);
});

test('037 transferring a re-opened overlay preserves each issued id in order, without retaining edited text',()=>{
  const overlay=new DictationDraft(),main=new DictationDraft();
  const ids=[randomUUID(),randomUUID()];
  overlay.append(...ids);
  const view=overlay.snapshot();
  overlay.restore('');
  assert.equal(overlay.active,false);
  overlay.restore('旧稿改了',view.dictationIds);
  const prior=randomUUID();
  main.append(prior,...overlay.snapshot().dictationIds!);
  main.edit('合并后再修改');
  assert.deepEqual(main.snapshot(),{dictationIds:[prior,...ids]});
  main.append(...Array.from({length:29},()=>randomUUID()));
  assert.equal(main.full,true);
  main.restore('【语音转写】新输入');
  assert.equal(main.active,false);
});

test('037 only structured fields enter a dictated goal card, no parsing of the displayed transcript or auto-creation',()=>{
  const text='【语音转写】每周五检查，完成三次复盘';
  const proposal=dictatedGoalRequest('owner',text,{operation:'create',title:'复盘',followup:'progress',targetCount:3});
  assert.ok(proposal);
  assert.equal(proposal.preview?.fields.mode,'progress');
  assert.equal(proposal.preview?.fields.due,'');
  assert.deepEqual(proposal.preview?.issues,{});
  const html=renderToStaticMarkup(createElement(GoalProposalCard,{
    initial:proposal,pending:false,dismiss:()=>assert.fail(),confirm:()=>assert.fail(),
  }));
  assert.match(html,/待确认.*复盘.*共 3 次.*更新实际进展后跟进.*确认建立/s);
  const incomplete=dictatedGoalRequest('owner',text,{operation:'create',title:'复盘'});
  assert.ok(incomplete?.preview?.issues.mode);
  assert.ok(incomplete?.preview?.issues.due);
  assert.equal(incomplete?.preview?.fields.cadence,'');
  assert.equal(incomplete?.preview?.fields.due,'');
});

test('037 changing a goal requires a bound editable version and preserves all unspecified fields',()=>{
  const goal={id:randomUUID(),version:83,state:'paused',title:'原计划',followup:'periodic',
    cadenceDays:14,repetitions:{target:8,completed:6},due:Date.now()+7*86_400_000} as Goal;
  const text='不动原节奏，只增加次数';
  assert.equal(dictatedGoalRequest('owner',text,{operation:'change'}),undefined);
  assert.equal(dictatedGoalRequest('owner',text,{operation:'create'},goal),undefined);
  assert.equal(dictatedGoalRequest('owner',text,{operation:'change'},{...goal,state:'completed'}),undefined);
  const next=dictatedGoalRequest('owner',text,{operation:'change',targetCount:10},goal);
  assert.deepEqual(next?.target,{id:goal.id,version:83});
  assert.equal(next?.preview?.fields.title,'原计划');
  assert.equal(next?.preview?.fields.cadence,'14');
  assert.equal(next?.preview?.fields.count,'10');
  assert.equal(goal.repetitions?.target,8);
  assert.equal(goal.state,'paused');
  const invalid=dictatedGoalRequest('owner',text,{operation:'change',targetCount:5,due:'2027-02-30T12:30'},goal);
  assert.ok(invalid?.preview?.issues.count);
  assert.ok(invalid?.preview?.issues.due);
});

test('037 SQLite, queued restore and restart retain only a restrictive source flag, never call or recording credentials',async t=>{
  const home=mkdtempSync(join(tmpdir(),'dictated-restart-'));
  let host=draftHost(home);
  t.after(async()=>{await host.close();rmSync(home,{recursive:true,force:true})});
  const {s,request}=queuedDraft(host,{},true);
  const bridge:Pick<Bridge,'readDraft'|'saveDraft'|'restoreDraft'>={
    readDraft:async (id,op)=>host.readDraft(id,op),
    saveDraft:async (id,save)=>host.saveDraft(id,save),
    restoreDraft:async(id,input)=>host.restoreDraft(id,input),
  };
  const ticket=randomUUID();
  const old=new DictationDraft();
  let cache:PendingDraft|undefined;
  const events=(dictations:DictationDraft)=>({dictations,cache:(value?:PendingDraft)=>{cache=value},update(){},error:(error:unknown)=>assert.fail(String(error))});
  const editor=(await DraftBuffer.open(bridge,s,events(old),undefined))();
  old.append(ticket);
  editor.edit('用户删去前缀并修改后的内容');
  const pending=cache!;
  assert.equal(pending.draftDictated,true);
  assert.ok(!JSON.stringify(pending).includes(ticket));
  const crash=new DictationDraft();
  const reloaded=(await DraftBuffer.open(bridge,s,events(crash),undefined,pending))();
  assert.deepEqual(crash.snapshot(),{restoredDictation:true});
  reloaded.close();
  await editor.flush();
  editor.close();
  const persisted=host.readDraft(s.id);
  assert.equal(persisted.draftDictated,true);
  assert.ok(!String(host.catalog.db.prepare('SELECT data FROM sessions WHERE id=?').get(s.id)?.data).includes(ticket));
  assert.deepEqual(old.snapshot(),{dictationIds:[ticket]});
  const recovered=host.restoreDraft(s.id,{...request,draft:persisted.draft,draftDictated:true,draftRevision:persisted.revision});
  assert.equal(recovered.draftDictated,true);
  assert.match(recovered.draft,/取回正文/);
  await host.close();
  host=draftHost(home);
  const reopened=new DictationDraft();
  const fresh=(await DraftBuffer.open(bridge,host.describe(host.catalog.get(s.id)),events(reopened),undefined))();
  assert.equal(fresh.text,recovered.draft);
  assert.deepEqual(reopened.snapshot(),{restoredDictation:true});
  const next=randomUUID();
  reopened.append(next);
  fresh.edit('又补充了一段听写');
  assert.deepEqual(reopened.snapshot(),{dictationIds:[next],restoredDictation:true});
  reopened.sent(undefined);
  assert.deepEqual(reopened.snapshot(),{dictationIds:[next],restoredDictation:true});
  await fresh.flush();
  assert.ok(!JSON.stringify(host.readDraft(s.id)).includes(next));
  fresh.edit('');
  fresh.edit('【语音转写】纯键盘输入');
  await fresh.flush();
  fresh.close();
  assert.equal(host.readDraft(s.id).draftDictated,undefined);
  assert.deepEqual(reopened.snapshot(),{});
});

test('037 edits awaiting a Personal send retain provenance across resubmission and reload', {
  skip: !process.env.FRIEND_STYLE_BROWSER && 'set FRIEND_STYLE_BROWSER to run the offline renderer', timeout: 45000,
}, async t=>{
  const {build}=await import('esbuild');
  const {chromium}=await import('playwright-core');
  const bundle=await build({
    entryPoints:{renderer:'src/pi/renderer/main.tsx'},bundle:true,write:false,outdir:'in-memory',
    platform:'browser',jsx:'automatic',minify:true,target:'chrome138',
    define:{'process.env.NODE_ENV':'"production"',__FRIEND_VERSION__:'"fixture"',__PI_VERSION__:'"fixture"'},
    loader:{'.svg':'dataurl','.png':'dataurl','.jpg':'dataurl','.woff':'dataurl','.woff2':'dataurl'},
  });
  const browser=await chromium.launch({executablePath:process.env.FRIEND_STYLE_BROWSER,headless:true,
    args:['--disable-background-networking','--disable-sync','--disable-component-update','--use-mock-keychain']});
  t.after(()=>browser.close());
  const page=await browser.newPage({offline:true,serviceWorkers:'block'});
  page.setDefaultTimeout(5000);
  const errors:string[]=[];
  page.on('pageerror',e=>{errors.push(e.message);t.diagnostic(e.message)});
  const origin='https://dictation.invalid/';
  await page.route('**/*', route=>route.request().url()===origin ?
    route.fulfill({contentType:'text/html',body:'<!doctype html><div id="root"></div>'}) : route.abort());
  const ticket=randomUUID();
  const home=mkdtempSync(join(tmpdir(),'dictated-await-'));
  const host=draftHost(home);
  t.after(async()=>{await host.close();rmSync(home,{recursive:true,force:true})});
  const owner=host.create({kind:'assistant'}).id;
  await page.exposeFunction('loadDraft',()=>host.readDraft(owner));
  await page.exposeFunction('persistDraft',(input:DraftSave)=>host.saveDraft(owner,input));
  await page.addInitScript({content:`
    localStorage.setItem('friend-pi-session','P');
    localStorage.setItem('friend-pi-product-mode',JSON.stringify({mode:'personal'}));
    const session={id:'P',kind:'assistant',title:'个人主对话',workspace:'/fixture/P',profileId:'fixture',model:'fixture',
      permission:'ask',created:1,updated:1,status:'idle',archived:false,pinned:false};
    const settings={defaultMode:'steer',permission:'ask',webProvider:'none',webConfigured:false,
      profiles:[{id:'fixture',model:'fixture',active:true,locked:false,baseUrl:location.origin}]};
    window.sent=[];
    window.friendPi={
      snapshot:async()=>{
        const record=await window.loadDraft();
        Object.assign(session,{draft:record.draft,draftRevision:record.revision,draftEditId:record.editId,draftDictated:record.draftDictated});
        return structuredClone({sessions:[session],assistantId:'P',tasks:[],settings});
      },
      view:async()=>structuredClone({session,messages:[],queue:[],delta:'',pending:[],tools:[]}),
      openSession:()=>()=>{},navigate:()=>()=>{},companionChanged:()=>()=>{},changed:()=>()=>{},workVoiceEvent:()=>()=>{},
      workVoice:async()=>({}),wallpaper:async()=>undefined,syncCaptures:async()=>({}),prepareSession:async()=>{},
      conversationSources:async()=>[],personalTasks:async()=>({count:0,decisions:[]}),
      companion:async()=>({owner:'P',revision:1,profiles:[],used:0,goals:[],alerts:[],preparations:[],
        prefs:{welcome:'skipped',focus:[],exclude:[],modelGrants:{},apps:[],grants:{}}}),
      doroVoice:async req=>req.action==='start'?{text:'用飞书给小周：三点见',dictationId:'${ticket}'}:{},
      act:async a=>{
        if(a.type!=='send')throw Error('Unexpected action');
        window.sent.push(a);
        if(window.sent.length===1 || (window.sent.length===2 && !window.reopened))
          await new Promise(resolve=>window.release=resolve);
        return {id:'P'};
      },
      saveDraft:async (id,input)=>{
        const record=await window.persistDraft(input);
        window.saved=record.draft;
        return record;
      }
    };
  `});
  const input=page.getByRole('textbox',{name:'输入消息',exact:true});
  const send=page.getByRole('button',{name:'发送',exact:true});
  for(const [index,revised] of ['四','五'].entries()){
    await page.goto(origin);
    await page.addStyleTag({content:bundle.outputFiles.find(asset=>asset.path.endsWith('renderer.css'))!.text});
    await page.addScriptTag({content:bundle.outputFiles.find(asset=>asset.path.endsWith('renderer.js'))!.text});
    await input.waitFor();
    if(index)await page.evaluate('window.reopened=true');
    if(!index){
      await page.getByRole('button',{name:'语音输入或持续通话'}).click();
      await page.getByRole('button',{name:'按住听写'}).press('Enter');
    }
    await send.click();
    await page.waitForFunction('!!window.release');
    const first=await page.evaluate('sent[0]') as {dictationIds?:string[];restoredDictation?:true;text:string};
    assert.deepEqual(first.dictationIds,index?undefined:[ticket]);
    assert.equal(first.restoredDictation,index?true:undefined);
    assert.ok(first.text.endsWith('用飞书给小周：'+(index?'四点见。':'三点见')));
    const edited='用飞书给小周：'+revised+'点见';
    await input.fill(edited);
    await page.evaluate('release()');
    await page.waitForFunction('!document.querySelector(".pi-send-button").disabled');
    assert.equal(await input.inputValue(),edited);
    await page.waitForFunction('window.saved===document.querySelector("textarea[aria-label=输入消息]").value');
    const saved=host.readDraft(owner);
    assert.equal(saved.draft,edited);
    assert.equal(saved.draftDictated,true);
    assert.ok(!JSON.stringify(saved).includes(ticket));
    await send.click();
    await page.waitForFunction('sent.length===2');
    assert.deepEqual(await page.evaluate('[sent[1].restoredDictation,"dictationIds" in sent[1],sent[1].text]'),
      [true,false,'【语音转写】'+edited]);
    if(!index){
      // A second successful send while still editing also keeps only the flag.
      await input.fill(edited+'。');
      await page.evaluate('release()');
      await page.waitForFunction('!document.querySelector(".pi-send-button").disabled');
      await page.waitForFunction('window.saved===document.querySelector("textarea[aria-label=输入消息]").value');
      assert.equal(host.readDraft(owner).draftDictated,true);
      continue;
    }
    await page.waitForFunction('document.querySelector("textarea[aria-label=输入消息]").value===""');
    await input.fill(edited);
    await send.click();
    await page.waitForFunction('sent.length===3');
    assert.deepEqual(await page.evaluate('["restoredDictation" in sent[2],"dictationIds" in sent[2],sent[2].text]'),
      [false,false,edited]);
  }
  assert.deepEqual(errors,[]);
});
