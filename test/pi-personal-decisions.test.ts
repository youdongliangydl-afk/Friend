import assert from 'node:assert/strict';
import test from 'node:test';
import { PersonalDecisionService, type PersonalDecisionRegistration } from '../src/pi/personal-decision-service';

const owner = 'personal-owner';
const accept = { kind: 'choice', choiceId: 'preserve' } as const;
const reject = { kind: 'reject' } as const;

function fixture() {
  let currentOwner = owner;
  const changes: string[] = [];
  const decisions = new PersonalDecisionService((id) => id === currentOwner, (id) => changes.push(id));
  function publish(overrides: Partial<PersonalDecisionRegistration> = {}) {
    return decisions.publish({
      ownerId: owner,
      key: 'report:v2:shared-component',
      matterId: 'report',
      title: '保留共用组件',
      detail: '开发和测试正在等待同一个选择。',
      choices: [{ id: 'preserve', label: '保留共用部分', detail: '继续核验 PDF。' }],
      allowReject: true,
      allowSupplement: true,
      current: () => true,
      resolve: () => {},
      ...overrides,
    })!;
  }
  return { decisions, publish, changes, switchTo: (id: string) => { currentOwner = id; } };
}

test('one logical decision counts once across workers, opens without dismissal, and settles independently', async () => {
  const { decisions, publish, changes } = fixture();
  let deliveries = 0;
  const first = publish({ resolve: () => { deliveries++; } });
  const duplicate = publish({ resolve: () => assert.fail('a duplicate registration cannot replace the binding') });
  assert.deepEqual(duplicate, first);
  const second = publish({ key: 'report:v2:receipt-format', matterId: undefined });
  assert.equal(decisions.count(owner), 2);
  assert.equal(decisions.pending(owner).length, 2);
  assert.equal(decisions.count(owner), 2);
  assert.ok(changes.length >= 2);
  assert.deepEqual(await decisions.resolve(owner, first.id, first.token, accept), { status: 'resolved' });
  assert.equal(deliveries, 1);
  assert.equal(decisions.count(owner), 1);
  assert.equal(decisions.pending(owner)[0].id, second.id);
  assert.equal(publish(), undefined, 'late duplicate may not recreate the resolved issue');
});

test('reveal an authorized input folder without choosing an answer or reusing an old capability',async()=>{
  const {decisions,publish}=fixture();
  let count=0,visible=true;
  const ticket=publish({revealProject:()=>{count++},current:()=>visible});
  const reveal=(token=ticket.token)=>decisions.revealProject(owner,ticket.id,token);
  assert.equal(decisions.pending(owner)[0].canRevealProject,true);
  await assert.rejects(reveal('stale'));
  assert.equal(count,0);
  assert.deepEqual(await reveal(),{status:'pending'});
  assert.equal(count,1);
  assert.equal(decisions.count(owner),1);
  visible=false;
  await assert.rejects(reveal());
  assert.equal(count,1);
  assert.equal(decisions.count(owner),0);
  const ordinary=publish({key:'another'});
  await assert.rejects(decisions.revealProject(owner,ordinary.id,ordinary.token));
});

test('double submission between windows operates once; owner, opaque token and offered choices are verified', async () => {
  const { decisions, publish } = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let deliveries = 0;
  const ticket = publish({ resolve: async () => { deliveries++; await gate; } });
  await assert.rejects(decisions.resolve('another-owner', ticket.id, ticket.token, accept));
  await assert.rejects(decisions.resolve(owner, ticket.id, 'stale-token', accept));
  await assert.rejects(decisions.resolve(owner, ticket.id, ticket.token, { kind: 'choice', choiceId: 'invented' }));
  const submitted = decisions.resolve(owner, ticket.id, ticket.token, accept);
  await assert.rejects(decisions.resolve(owner, ticket.id, ticket.token, reject));
  assert.equal(deliveries, 1);
  assert.equal(decisions.pending(owner)[0].state, 'submitting');
  release();
  await submitted;
  await assert.rejects(decisions.resolve(owner, ticket.id, ticket.token, accept));
  assert.equal(deliveries, 1);
});

test('new version, privacy revocation and owner change invalidate the exact old card', async () => {
  const { decisions, publish, switchTo } = fixture();
  let version = 2;
  const old = publish({ current: () => version === 2 });
  version = 3;
  const latest = publish({ key: 'report:v3:shared-component', current: () => version === 3 });
  assert.equal(decisions.count(owner), 1);
  await assert.rejects(decisions.resolve(owner, old.id, old.token, accept));
  assert.equal(decisions.pending(owner)[0].id, latest.id);
  version = 0;
  assert.equal(decisions.count(owner), 0);
  version = 3;
  await assert.rejects(decisions.resolve(owner, latest.id, latest.token, accept));
  assert.equal(decisions.count(owner), 0, 'restoring access does not reactivate the stale card');
  const another = publish({ key: 'report:v4:choice' });
  switchTo('new-owner');
  assert.equal(decisions.count('new-owner'), 0);
  assert.deepEqual(decisions.pending('new-owner'), []);
  await assert.rejects(decisions.resolve(owner, another.id, another.token, accept));
});

test('confirmed failure keeps the card, unknown delivery can only be checked, and custom instructions stay bound', async () => {
  const { decisions, publish } = fixture();
  let attempts = 0;
  let verificationPasses = false;
  const ticket = publish({
    resolve: (response) => {
      assert.deepEqual(response, { kind: 'supplement', text: '保留既有接口' });
      attempts++;
      if (attempts === 1) throw Error('没有提交成功');
      return 'uncertain';
    },
    reconcile: () => verificationPasses ? 'resolved' : 'uncertain',
  });
  const response = { kind: 'supplement', text: '  保留既有接口  ' } as const;
  await assert.rejects(decisions.resolve(owner, ticket.id, ticket.token, response), /没有提交成功/);
  assert.equal(decisions.count(owner), 1);
  assert.deepEqual(await decisions.resolve(owner, ticket.id, ticket.token, response), { status: 'uncertain' });
  assert.equal(decisions.pending(owner)[0].state, 'uncertain');
  await assert.rejects(decisions.resolve(owner, ticket.id, ticket.token, response));
  assert.deepEqual(await decisions.check(owner, ticket.id, ticket.token), { status: 'uncertain' });
  verificationPasses = true;
  assert.deepEqual(await decisions.check(owner, ticket.id, ticket.token), { status: 'resolved' });
  assert.equal(decisions.count(owner), 0);
  assert.equal(attempts, 2);
});

test('a changed set of blocked steps invalidates the old window and exposes only the live effects', async () => {
  const {decisions,publish} = fixture();
  const steps = [{title:'核验',statusLabel:'等待资料'}];
  let answers = 0;
  const first = publish({
    choices:[{id:'preserve',label:'继续',effect:'仅恢复列出的分工。'}],
    binding:() => JSON.stringify(steps),
    impact:() => ({kind:'missing',blockedSteps:steps}),
    resolve:() => { answers++; },
  });
  steps.push({title:'整理',statusLabel:'等待资料'});
  await assert.rejects(decisions.resolve(owner,first.id,first.token,accept), /失效|变化/);
  assert.equal(answers,0);
  const [latest] = decisions.pending(owner);
  assert.equal(latest.kind,'missing');
  assert.notEqual(latest.token,first.token);
  assert.equal(latest.updated,true);
  assert.deepEqual(latest.blockedSteps,steps);
  assert.match(latest.choices[0].effect!,/仅恢复/);
  latest.blockedSteps!.pop();
  assert.equal(decisions.pending(owner)[0].blockedSteps?.length,2);
  await decisions.resolve(owner,latest.id,latest.token,accept);
  assert.equal(answers,1);
});

test('an expired registration can be rebound explicitly but cannot revive its old token or a settled issue', async () => {
  const {decisions,publish} = fixture();
  let live = true;
  const first = publish({current:() => live});
  live = false;
  assert.equal(decisions.count(owner),0);
  const second = publish();
  assert.ok(second);
  await assert.rejects(decisions.resolve(owner,first.id,first.token,accept), /失效/);
  await decisions.resolve(owner,second.id,second.token,accept);
  assert.equal(publish(),undefined);
});
