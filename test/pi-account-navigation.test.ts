import { registerHooks } from 'node:module';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
const css=registerHooks({load(url,c,n){return url.endsWith('.css')?{format:'module',source:'',shortCircuit:true}:n(url,c);}});
const {settingsNavigation,sections}=await import('../src/pi/renderer/SettingsPanel');
const {AccountServices}=await import('../src/pi/renderer/AccountServices');
css.deregister();

test('settings exposes one account entry and preserves the manual editor in clients without accounts',()=>{
  assert.deepEqual(settingsNavigation(sections,true).filter(i=>i.section==='模型').map(i=>i.label),['模型服务']);
  assert.deepEqual(settingsNavigation(sections,false).filter(i=>i.section==='模型').map(i=>i.label),['模型设置']);
  const settings={defaultMode:'steer' as const,permission:'ask' as const,webConfigured:true,webProvider:'duckduckgo' as const,
    profiles:[],modelAccounts:{defaults:{},services:[]}};
  const screen=render(h(AccountServices,{settings}));
  assert.doesNotMatch(screen,/<h1>模型服务/);
  const initial=render(h(AccountServices,{settings,done:async()=>{}}));
  for(const label of ['OpenAI','DeepSeek','MiniMax','智谱 GLM','Kimi','火山方舟','自定义连接','稍后设置'])assert.ok(initial.includes(label));
  assert.doesNotMatch(initial,/模拟授权|示例密钥|虚拟账号/);
});
