import { test } from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {previewArk} from '../src/pi/preview-ark';

test('local preview Ark binding is explicit, persisted, scoped and credential-free',t=>{
  const home=mkdtempSync(join(tmpdir(),'friend-preview-link-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const root=join(home,'data');mkdirSync(root);mkdirSync(join(home,'.minimax'));
  const product='Friend-Pi-work-preview-1230-1558';
  function fixture(key:string,baseURL='https://ark.example.invalid/api/v3') {
    writeFileSync(join(home,'.minimax','config.yaml'),JSON.stringify({custom_provider:{'ark-deepseek-v41-flash':{
      enabled:true,api:'openai-completions',options:{apiKey:key,authMode:'api-key',baseURL},
      models:{'ep-synthetic':{name:'DeepSeek-V4.1-Flash 300万TPM',attachment:true}}
    }}}));
  }
  fixture('mock-first');
  assert.equal(previewArk(home,root,'Friend',true),undefined);
  assert.equal(previewArk(home,root,product,false),undefined);
  const first=previewArk(home,root,product,true);
  assert(first?.first);assert.equal(first.config.model,'ep-synthetic');
  assert.equal(first.config.contextWindow,1000000);assert.equal(first.config.maxOutputTokens,32768);
  assert.equal(first.config.thinkingMode,'reasoning-effort');
  assert.equal(first.config.reasoningEffort,'high');
  assert.deepEqual(first.config.reasoningEffortLevels,['low','high','max']);
  assert.match(readFileSync(join(root,'ark-flash.link'),'utf8'),/^[a-f0-9]{64}$/);
  fixture('mock-second');const next=previewArk(home,root,'Friend-Pi-work-preview-0101-1100',false);
  assert.equal(next?.first,false);assert.equal(next?.config.apiKey,'mock-second');
  fixture('mock-second','https://changed.example.invalid/api/v3');assert.equal(previewArk(home,root,product,false),undefined);
  fixture('mock-second','http://ark.example.invalid/api/v3');assert.equal(previewArk(home,root,product,true),undefined);
});
