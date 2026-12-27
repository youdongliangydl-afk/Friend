import { test } from 'node:test';
import assert from 'node:assert/strict';
import { type PersonalDecisionResponse } from '../src/pi/personal-board-contract';
import { parseDecisionResponse, PersonalDecisionService } from '../src/pi/personal-decision-service';

const ready = (attachments: string[]): PersonalDecisionResponse => ({ kind: 'choice', choiceId: 'ready', attachments });

test('accepts 1-8 unique absolute paths and returns raw', () => {
  const raw = ready(['/a', '/b']);
  assert.deepStrictEqual(parseDecisionResponse(raw), raw);
});

test('rejects invalid ready attachments', () => {
  const bad = [[], ['/a', '/a'], ['a'], ['/a\nb'], ['/a','/b','/c','/d','/e','/f','/g','/h','/i']];
  for (const attachments of bad) assert.throws(() => parseDecisionResponse(ready(attachments)));
});

test('rejects attachments for other choiceIds', () => {
  assert.throws(() => parseDecisionResponse({ kind: 'choice', choiceId: 'other', attachments: ['/a'] }));
});

test('rejects extra fields', () => {
  assert.throws(() => parseDecisionResponse({ ...ready(['/a']), extra: true }));
});

test('attachment handling requires a current owner, current binding, and an opted-in file request', async () => {
  const service = new PersonalDecisionService(id => id === 'owner');
  let admitted = 0, epoch = 1;
  const base = {ownerId:'owner',key:'other',title:'继续',detail:'',current:() => true,
    binding:() => String(epoch), choices:[{id:'ready',label:'继续'}],resolve:() => { admitted++; }};
  const ordinary = service.publish(base)!;
  const input = service.publish({...base,key:'inputs',allowInputFiles:true})!;
  const reply = ready(['/test/input.csv']);
  await assert.rejects(service.resolve('owner',ordinary.id,ordinary.token,reply));
  await assert.rejects(service.resolve('other',input.id,input.token,reply));
  epoch++;
  await assert.rejects(service.resolve('owner',input.id,input.token,reply));
  assert.equal(admitted,0);
  const current = service.pending('owner').find(d => d.id === input.id)!;
  await service.resolve('owner',input.id,current.token,reply);
  await assert.rejects(service.resolve('owner',input.id,current.token,reply));
  assert.equal(admitted,1);
});
