import test from 'node:test';
import assert from 'node:assert/strict';
import { services,serviceCompany,companyKey,occupiedAccount } from '../src/pi/model-services';

test('five direct services share a company across regions and protocols', () => {
  assert.deepEqual(services.slice(0,5).map(x=>x.id),['openai','deepseek','minimax','glm','kimi']);
  for (const s of services) for (const r of s.routes) {
    assert.equal(companyKey(r.provider,r.baseUrl),s.id);
    assert.equal(serviceCompany(undefined,r.baseUrl+'/models'),s.id);
  }
  for (const name of ['KIMI','Kimi Code','Moonshot','moonshot-cn','月之暗面']) assert.equal(serviceCompany(name),'kimi');
  for (const name of ['Z.AI','zhipu','GLM','智谱']) assert.equal(serviceCompany(name),'glm');
});
test('endpoint operator wins over model branding and unrelated gateways do not merge',()=>{
  assert.equal(companyKey('deepseek','https://ark.cn-beijing.volces.com/api/v3'),'ark');
  assert.equal(companyKey('openai-compatible','https://api.deepseek.com/v1'),'deepseek');
  assert.equal(companyKey('openai-compatible','https://api.deepseek.com.invalid/v1'),'custom:https://api.deepseek.com.invalid');
  assert.notEqual(companyKey('other','https://a.invalid/v1'),companyKey('other','https://b.invalid/v1'));
});
test('one company binding can hold multiple models without sharing another company identity',()=>{
  const models=[{company:'kimi',accountId:'one',model:'x'},{company:'kimi',accountId:'one',model:'y'},{company:'glm',accountId:'two',model:'x'}];
  assert.equal(occupiedAccount(models,'kimi'),'one');
  assert.equal(occupiedAccount(models,'glm'),'two');
  assert.equal(occupiedAccount(models,'openai'),undefined);
  assert.throws(()=>occupiedAccount([...models,{company:'kimi',accountId:'two'}],'kimi'),/冲突/);
});
