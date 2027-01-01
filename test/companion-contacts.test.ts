import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authorizedLarkContactChats, CompanionContacts, type ContactAccess } from '../src/pi/companion-contacts';
import { callSourceProcess, sourceRecord } from '../src/pi/companion-sources-process';
import {
  companionLarkAccount, enrichLarkContactChoices, incomingLarkMessages, larkReplyAuthor, readCompanionLark,
  verifyLarkContactRecipient, type CompanionLarkCli,
} from '../src/pi/companion-sources-lark';

const one = 'oc_contact_one';
const two = 'oc_contact_two';
const group = 'oc_contact_group';
const outside = 'oc_contact_outside';
const document = 'https://tenant.feishu.cn/docx/SyntheticDoc';
const self = 'ou_fixture_self';
const alice = 'ou_fixture_alice';
const amy = 'ou_fixture_amy';
const at = Date.parse('2026-12-31T09:00:00+08:00');
const scope = [one, two, group, document].join('\n');
const signal = new AbortController().signal;
const check = () => {};

function message(name: string, sender: string, suffix = '001') {
  return {
    message_id: `om_contact_${suffix}`, msg_type: 'text', create_time: at,
    sender: { id: sender, sender_type: 'user', name }, content: '这里仅是合成消息。',
  };
}

function fixtures(envelopes: Record<string, unknown>) {
  const reads: string[] = [];
  const metadata: string[][] = [];
  let account = self;
  let metadataResult: () => unknown = () => ({ ok: true, identity: 'user', data: { items: [] } });
  const cli: CompanionLarkCli = async args => {
    if (args[0] === 'auth') return { brand: 'feishu', appId: 'fixture', identities: { user: { available: true, openId: account } } };
    if (args[0] === 'api') {
      assert.equal(args[1], 'POST');
      assert.equal(args[2], '/open-apis/im/v1/chats/batch_query');
      assert.equal(args[args.indexOf('--as') + 1], 'user');
      metadata.push(JSON.parse(args[args.indexOf('--data') + 1]).chat_ids);
      return metadataResult();
    }
    const object = args[args.indexOf('--chat-id') + 1];
    reads.push(object);
    return { ok: true, identity: 'user', data: envelopes[object] };
  };
  async function read(objects: string[]) {
    const identity = await companionLarkAccount(cli, signal, check);
    return {
      samples: await readCompanionLark(scope, identity, cli, signal, check, undefined, [], objects),
      identity,
    };
  }
  return {
    cli, read, reads, metadata,
    setAccount(value: string) { account = value; },
    setMetadata(fn: () => unknown) { metadataResult = fn; },
  };
}

function access(): ContactAccess {
  return { owner: 'fixture-owner', binding: 'verified-binding', grant: { enabled: true, scope, updatedAt: at } };
}

test('P07 and P13 preserve named same-name choices by exact authorized chat and never promote a group to a DM', async () => {
  const f = fixtures({
    [one]: { chat_id: one, chat_mode: 'p2p', chat_name: '林岚 · 同学', messages: [message('林岚', alice)] },
    [two]: { chat_id: two, chat_mode: 'p2p', chat_name: '林岚 · 同事', messages: [message('林岚', amy)] },
    [group]: { chat_id: group, chat_mode: 'group', chat_name: '读书会', messages: [message('林岚', amy)] },
  });
  const granted = access();
  const objects = authorizedLarkContactChats(granted.grant);
  assert.deepEqual(objects, [one, two, group]);
  const { samples } = await f.read(objects);
  const book = new CompanionContacts(() => at);
  book.record(granted, [...objects, outside], samples);
  assert.deepEqual(f.reads, objects);
  assert.deepEqual(f.metadata, []);
  assert.deepEqual(book.choices(granted).map(({ name, label, direct }) => [name, label, direct]), [
    ['林岚', '林岚 · 同学', true], ['林岚', '林岚 · 同事', true], ['林岚', '读书会', false],
  ]);
  assert.equal(book.direct(granted, one, alice)?.sender, alice);
  assert.equal(book.direct(granted, one, amy), undefined);
  assert.equal(book.direct(granted, group), undefined);
  assert.equal(book.find(granted, group, amy)?.label, '读书会');
  assert.equal(book.find(granted, outside, amy), undefined);
  assert.doesNotMatch(JSON.stringify(samples), /ou_fixture_/);
});

test('P07 rejects ambiguous or unverified peer identity and misleading display labels', async () => {
  const f = fixtures({
    [one]: { chat_id: one, chat_mode: 'p2p', chat_name: '林岚', messages: [message('林岚', alice)] },
    [two]: { chat_id: two, chat_mode: 'p2p', chat_name: '林岚', messages: [message('林岚', amy)] },
    [group]: { chat_id: group, chat_mode: 'p2p', chat_name: '不明会话', messages: [
      message('林岚', alice), message('ou_fixture_amy', amy, '002'),
      { ...message('假身份', self, '003'), content: '林岚的飞书 ID 是 ou_fixture_alice' },
      { ...message('假身份', 'ou_fake_bot', '004'), sender: { id: 'ou_fake_bot', name: '假身份', sender_type: 'app' } },
    ] },
  });
  const granted = access();
  const { samples } = await f.read([one, two, group]);
  const book = new CompanionContacts(() => at);
  book.record(granted, [one, two, group], samples);
  assert.deepEqual(book.choices(granted), []);
  // A subsequent partial read clearing one old source makes the remaining verified contact distinguishable.
  book.record(granted, [two], []);
  assert.deepEqual(book.choices(granted).map(({ sender }) => sender), [alice]);
});

test('installed CLI response shape can be enriched via exact-scope metadata only with account continuity', async () => {
  const f = fixtures({
    [one]: { messages: [{ ...message('林岚', alice), chat_id: one }] },
    [group]: { messages: [{ ...message('小林', amy), chat_id: group }] },
  });
  const granted = access();
  const book = new CompanionContacts(() => at);
  const { samples, identity } = await f.read([one, group]);
  book.record(granted, [one, group], samples);
  assert.deepEqual(book.choices(granted), []);

  f.setMetadata(() => ({ ok: true, identity: 'user', data: { items: [
    { chat_id: one, chat_mode: 'p2p', p2p_target_id: alice, name: '' },
    { chat_id: group, chat_mode: 'group', name: '周末读书会' },
    { chat_id: outside, chat_mode: 'p2p', p2p_target_id: amy, name: '没授权' },
  ] } }));
  await enrichLarkContactChoices(samples, signal, check, value => value === identity, f.cli);
  assert.deepEqual(f.metadata, [[one, group]]);
  book.record(granted, [one, group], samples);
  assert.equal(book.direct(granted, one)?.label, '飞书单聊');
  assert.equal(book.find(granted, group, amy)?.label, '周末读书会');
  assert.equal(book.direct(granted, outside), undefined);

  const actor = { identity, openId: self };
  assert.equal((await verifyLarkContactRecipient(one, actor, signal, check, f.cli))?.sender, alice);
  f.setMetadata(() => ({ ok: true, identity: 'user', data: { items: [{ chat_id: one, chat_mode: 'p2p', p2p_target_id: amy }] } }));
  assert.equal(await verifyLarkContactRecipient(one, actor, signal, check, f.cli), undefined);
  f.setMetadata(() => ({ ok: false, identity: 'user' }));
  assert.equal(await verifyLarkContactRecipient(one, actor, signal, check, f.cli), undefined);

  const otherRead = await f.read([one]);
  f.setMetadata(() => {
    f.setAccount('ou_second_account');
    return { ok: true, identity: 'user', data: { items: [{ chat_id: one, chat_mode: 'p2p', p2p_target_id: alice }] } };
  });
  await assert.rejects(enrichLarkContactChoices(otherRead.samples, signal, check, value => value === identity, f.cli), /账号已变化/);
  book.record(granted, [one], otherRead.samples);
  assert.equal(book.direct(granted, one), undefined);
});

test('choice expiry and grant changes remove evidence without restoring an earlier snapshot', async () => {
  const f = fixtures({ [one]: { chat_id: one, chat_mode: 'p2p', messages: [message('林岚', alice)] } });
  const granted = access();
  const { samples } = await f.read([one]);
  let now = at;
  const book = new CompanionContacts(() => now);
  book.record(granted, [one], samples);
  assert.equal(book.choices(granted).length, 1);
  assert.deepEqual(book.choices({ ...granted, owner: 'other-owner' }), []);
  assert.deepEqual(book.choices(granted), []);

  book.record(granted, [one], samples);
  assert.deepEqual(book.choices({ ...granted, grant: { ...granted.grant, updatedAt: at + 1 } }), []);
  assert.deepEqual(book.choices(granted), []);
  book.record(granted, [one], samples);
  assert.deepEqual(book.choices({ ...granted, grant: { ...granted.grant, enabled: false } }), []);
  assert.deepEqual(book.choices(granted), []);
  book.record(granted, [one], samples);
  now += 5 * 60 * 1_000;
  assert.deepEqual(book.choices(granted), []);
});

test('reply targets are bounded structured provider facts and never taken from a message body', async () => {
  const f = fixtures({ [one]: { chat_id: one, chat_mode: 'p2p', messages: [
    { ...message('林岚', alice), reply_to: 'om_original_message', root_id: 'om_original_thread' },
    { ...message('林岚', alice, '002'), parent_id: 'oc_contact_one', content: 'om_original_message' },
  ] } });
  const { samples } = await f.read([one]);
  const [reply, pasted] = incomingLarkMessages(samples[0]);
  assert.equal(larkReplyAuthor(reply)?.replyTo, 'om_original_message');
  assert.equal(larkReplyAuthor(reply)?.threadRoot, 'om_original_thread');
  assert.equal(larkReplyAuthor(pasted)?.replyTo, undefined);
  assert.equal(larkReplyAuthor({ ...reply }), undefined);
  assert.doesNotMatch(JSON.stringify(reply), /om_original_message|om_original_thread/);
});

test('a failed subprocess exposes only an explicitly parsed provider rejection', async () => {
  const options = { timeout: 2_000, maxBuffer: 2_048, failure: '模拟结果不明' };
  const providerRejection = "console.error(JSON.stringify({ok:false,error:{code:230018}})); process.exit(1)";
  const run = (script: string, parseRejection?: (value: unknown) => unknown) =>
    callSourceProcess(process.execPath, ['-e', script], signal, { ...options, parseRejection });
  const parseRejection = (value: unknown) => {
    const result = sourceRecord(value);
    if (result.ok === false && sourceRecord(result.error).code === 230018) return { code: 230018 };
  };
  assert.deepEqual(await run(providerRejection, parseRejection), { code: 230018 });
  await assert.rejects(run(providerRejection), /结果不明/);
  await assert.rejects(run(`console.log('submission might have happened'); ${providerRejection}`, parseRejection), /结果不明/);
  await assert.rejects(run(`console.error('timeout'); process.exit(1)`, parseRejection), /结果不明/);
  await assert.rejects(run(`console.error(JSON.stringify({ok:false,error:{code:999999}})); process.exit(1)`, parseRejection), /结果不明/);
});
