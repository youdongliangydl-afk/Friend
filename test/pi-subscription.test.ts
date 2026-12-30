import assert from 'node:assert/strict';
import {test} from 'node:test';
import {miniMaxBalance, chatPlanBalance, freshBalance} from '../src/pi/subscription';
import {ProviderAttempts,type UsageEvent} from '../src/pi/provider-usage';
const now=1800000000000;
test('MiniMax only explicit percentages in unique shared pool, not usage counts',()=>{
 const row={model_name:'general',current_interval_usage_count:5,current_weekly_remaining_percent:51};
 assert.equal(miniMaxBalance([row]).five,undefined);
 assert.equal(miniMaxBalance([row]).week?.remaining,51);
 assert.equal(miniMaxBalance([row,row]).week,undefined);
 assert.equal(miniMaxBalance([{...row,current_interval_status:3}]).five?.remaining,'unlimited');
 assert.equal(miniMaxBalance([{...row,current_weekly_status:2}]).week?.remaining,0);
 assert.equal(miniMaxBalance([{...row,current_weekly_remaining_percent:105}]).week,undefined);
});
test('ChatGPT windows reversed, missing, invalid, expired and ordinary API headers',()=>{
 const headers=new Headers({'x-codex-primary-window-minutes':'10080','x-codex-primary-used-percent':'75','x-codex-secondary-window-minutes':'300','x-codex-secondary-used-percent':'100','x-codex-secondary-reset-at':String(now/1000+10)});
 const q=chatPlanBalance(headers,now)!;
 assert.equal(q.week?.remaining,25);assert.equal(q.five?.remaining,0);
 assert.equal(freshBalance(q,now+10001)?.five,undefined);assert.equal(freshBalance(q,now+300000),undefined);
 headers.set('x-codex-secondary-used-percent','-1');assert.equal(chatPlanBalance(headers)?.five,undefined);
 assert.equal(chatPlanBalance(new Headers({'x-ratelimit-remaining-tokens':'100'})),undefined);
});
test('429 carries the bounded values only to its own finish event',()=>{
 const events:UsageEvent[]=[];const a=new ProviderAttempts({requestId:'r',operationId:'o',revision:1},'agent',false,e=>events.push(e));
 a.start();a.response(429,{sampledAt:now,week:{remaining:0}});a.start();a.response(200);a.finish();
 assert.equal(events.length,4);assert.ok(events[1].phase==='finish'&&events[1].balance?.week?.remaining===0);assert.ok(events[3].phase==='finish'&&!events[3].balance);
});
