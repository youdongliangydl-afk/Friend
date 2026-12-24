// Synthetic transport, real secretary pipeline. No CLI, AX, or reply operation.
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { Secretary } from '../src/pi/secretary.ts';
import { createSources } from '../src/pi/secretary-sources.ts';
import { analyzeInbox } from '../src/pi/secretary-analysis.ts';
import { configFromEnv } from '../src/pi/model-config.ts';

const config = configFromEnv();
assert.ok(config && process.argv.includes('--live'));
async function run(channel) {
  const db = new DatabaseSync(':memory:');
  const ownerId = 'fixture';
  const source = channel === 'feishu' ? 'oc_demo1' : '模拟独立窗口';
  const lines = ['这是关注之前的基线'];
  const log = [];
  const adapter = createSources(
    async (args) => {
      assert.equal(channel, 'feishu');
      if (args[0] === 'auth')
        return { appId: 'demo', identities: { user: { available: true, openId: 'ou_me' } } };
      assert.equal(args[1], '+chat-messages-list');
      assert.ok(args.includes('--as') && args.includes('user'));
      return {
        ok: true,
        identity: 'user',
        data: {
          messages: lines.map((s, i) => ({
            message_id: 'om_' + i,
            chat_id: source,
            create_time: dates[i],
            content: s,
            msg_type: i === 1 ? 'post' : 'text',
            sender: { id: 'ou_demo1', name: '测试同事' },
          })),
        },
      };
    },
    async (action, { title }) => {
      assert.equal(action, channel === 'wechat' ? 'wechatRead' : 'feishuRead');
      assert.equal(title, source);
      return { texts: lines.slice() };
    },
  );
  const dates = [Date.now()];
  let sends = 0;
  const init = () =>
    new Secretary(
      db,
      {
        available: (s) => s === ownerId,
        paused: () => false,
        wechat: () => true,
        changed() {},
        analyze: async (_id, input) => {
          const parsed = JSON.parse(input);
          assert.doesNotMatch(input, /关注之前的基线/);
          const advice = await analyzeInbox(input, config);
          log.push({
            batch: parsed.messages.length,
            prior: parsed.prior?.length,
            relation: advice.relation,
            summary: advice.summary,
          });
          return advice;
        },
        prepare() {
          throw Error('unexpected handoff');
        },
      },
      {
        read: adapter.read,
        reply: async () => {
          sends++;
          throw Error('disallowed');
        },
      },
    );
  let inbox = init();
  const call = (arg) => inbox.change({ ownerId, ...arg }, async () => false);
  await call({
    op: 'watch',
    channel,
    target: source,
    label: '模拟交付项目',
    goal: '关注交付与改期，不能擅自承诺。',
  });
  assert.equal(log.length, 0);
  lines.push('项目编号 FO-808，请准备中文交付表。', '请在 2027 年 3 月 2 日下午五点之前发给我。');
  dates.push(Date.now(), Date.now());
  const first = (await call({ op: 'refresh' })).items[0];
  assert.ok(first);
  assert.equal(first.evidence.length, 2);
  const after = Date.parse('2027-02-28T09:00:00+08:00');
  await call({ op: 'snooze', id: first.id, version: first.version, until: after });
  inbox = init();
  lines.push('更正，FO-808 交付表改到 2027 年 3 月 5 日上午十点前交。3 月 2 日旧日期作废。');
  dates.push(Date.now());
  const result = await call({ op: 'refresh' });
  const final = await call({ op: 'refresh' });
  const latest = result.items[0];
  console.log(
    JSON.stringify({
      channel,
      fixture: true,
      batches: log,
      deadline: latest?.deadline,
      due: latest?.due,
      state: latest?.state,
      sends,
    }),
  );
  assert.equal(result.items.length, 1);
  assert.equal(latest.id, first.id);
  assert.equal(latest.deadline, Date.parse('2027-03-05T10:00:00+08:00'));
  assert.equal(latest.history[0].deadline, Date.parse('2027-03-02T17:00:00+08:00'));
  assert.equal(latest.due, after);
  assert.equal(latest.delivery, 'none');
  assert.equal(sends, 0);
  assert.equal(log.length, 2);
  assert.equal(final.items[0].version, latest.version);
  db.close();
}
const results = await Promise.allSettled(['feishu', 'feishuWindow', 'wechat'].map(run));
for (const r of results)
  if (r.status === 'rejected') {
    console.log(String(r.reason?.message).replaceAll(config.apiKey, '[redacted]').slice(0, 200));
    process.exitCode = 1;
  }
