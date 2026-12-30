// Native summary, history retention and continuation on the main model only.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  eventually,
  fixture,
  isolatedApp,
  lastUser,
  model,
  repo,
  textOf,
  toolNames,
} from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const buildInfo = join(build, 'build-info.json');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'compression');
mkdirSync(out, { recursive: true });
const proof = {
  sourceSha256: JSON.parse(readFileSync(buildInfo)).sourceSha256,
  checks: [],
  screenshots: [],
  passed: false,
  errors: [],
  evidence: [],
};

const autoSummary = 'FRIEND_AUTO_NATIVE_SUMMARY_2194';
const summaryText = (body) => body.messages.map(textOf).join('\n');
const isSummary = (body) =>
  body.messages.some(
    (message) => message.role === 'system' && textOf(message).includes('context summarization assistant'),
  );
const summaryRequests = (endpoint) => endpoint.requests.filter(({ body }) => isSummary(body));
const probe = (body) => lastUser(body) === 'Reply with OK.';
const reply = (text) => `主模型已处理 ${text.split(' ')[0]}。`;
const normal = await fixture((body) => {
  if (probe(body)) return 'OK';
  if (isSummary(body)) {
    assert.deepEqual(toolNames(body), []);
    return `## Goal\n${autoSummary}`;
  }
  return reply(lastUser(body));
});
let client;
let page;
const act = (action) => page.evaluate((value) => window.friendPi.act(value), action);
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((value) => window.friendPi.view(value), id);
const button = (name) => page.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const transcript = (value) => value.messages.map(({ id, role, text }) => ({ id, role, text }));
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css' });
  proof.screenshots.push(name + '.png');
};
async function launch() {
  ({ page } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await input().waitFor();
}
async function settled(id) {
  return eventually(
    async () => {
      const current = await view(id);
      if (current.session.status === 'failed') throw new Error(current.session.error || '会话操作失败');
      return current.session.status === 'idle' && current;
    },
    '普通会话未恢复空闲',
    30000,
  );
}
async function send(id, text) {
  await input().fill(text);
  await input().press('Enter');
  const request = await normal.waitFor((body) => lastUser(body) === text, '主模型没有收到普通会话消息');
  await eventually(
    async () =>
      (await view(id)).messages.some(
        (message) => message.role === 'assistant' && message.text === reply(text),
      ),
    '普通会话没有实际回复',
  );
  await settled(id);
  return request.body;
}
function nativeEntries(id) {
  const dir = join(client.data, 'pi-sessions', id);
  const files = readdirSync(dir, { recursive: true }).filter((filename) => filename.endsWith('.jsonl'));
  assert.equal(files.length, 1, '手动压缩应使用原始 Pi 会话文件');
  return readFileSync(join(dir, files[0]), 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
}
try {
  client = await isolatedApp(normal, exe, { hidden: true });
  await launch();
  page.setDefaultTimeout(7000);
  await page.locator('.pi-product-mode button').filter({hasText:'Work'}).first().click();
  await act({type:'settings',patch:{desktop:{compressionProfileId:'retired',compactionThreshold:2,nextSentence:false,nextStepCard:false}}});
  await page.getByRole('textbox',{name:'输入消息',exact:true}).waitFor();
  const original = 'PRIMARY_BEGIN' + ' long'.repeat(4600);
  await input().fill(original);
  await page.locator('.pi-ordinary-chat .pi-send-button').click();
  const session = await eventually(async()=>{
    for(const s of (await snapshot()).sessions){
      if((await view(s.id)).messages.some(m=>m.role==='user'&&m.text===original))return s;
    }
  },'未匹配到发送长文本的 Work 会话');
  const id = session.id;
  await eventually(async()=> (await view(id)).messages.some(m=>m.role==='assistant'&&m.text===reply(original)),'没有收到首轮结果');
  await settled(id);
  await send(id,'PRIMARY_RECENT'+' long'.repeat(4600));
  const before=transcript(await settled(id));
  assert.equal(summaryRequests(normal).length,0);
  await input().fill('/compact');
  await input().press('Enter');
  assert.equal(summaryRequests(normal).length,0);
  await input().press('Enter');
  const request=await eventually(()=>summaryRequests(normal).find(r=>summaryText(r.body).includes('PRIMARY_BEGIN')),'未收到原生摘要请求',15000);
  assert.equal(request.body.model,model);
  assert.deepEqual(toolNames(request.body),[]);
  const summary=autoSummary;
  await eventually(()=>nativeEntries(id).some(e=>e.type==='compaction'&&e.summary.includes(summary)),'原生摘要未持久化');
  const after=transcript(await settled(id));
  assert.deepEqual(after,before);
  const prefix='PRIMARY',profileId=session.profileId,screenshot='primary-continuation';
  const entries = nativeEntries(id);
  const entry = entries.find((entry) => entry.type === 'compaction' && entry.summary.includes(summary));
  assert.ok(entry.firstKeptEntryId && entries.some((record) => record.id === entry.firstKeptEntryId));
  assert.ok(
    entries.some(
      (record) =>
        record.type === 'message' && record.message.role === 'user' && textOf(record.message) === original,
    ),
  );
  const continued = await send(id, `${prefix}_CONTINUE`);
  assert.ok(summaryText(continued).includes(summary), '压缩后的下一轮主模型没有收到已生成摘要');
  assert.ok(!summaryText(continued).includes(original), '原始旧消息仍占用主模型完整上下文');
  assert.equal((await view(id)).session.profileId, profileId);
  await shot(screenshot);
  proof.evidence.push({
    sessionId: id,
    summaryModel: request.body.model,
    summary,
    summaryTools: toolNames(request.body),
    nativeEntry: entry.id,
    firstKeptEntryId: entry.firstKeptEntryId,
    messagesBefore: before.length,
    messagesAfter: after.length,
    continuedModel: continued.model,
    continuationContainsSummary: true,
  });
  assert.deepEqual(normal.errors,[]);
  assert.deepEqual(normal.blocked,[]);
  assert.deepEqual(proof.errors,[]);
  proof.checks.push('旧选择已忽略，主模型完成无工具压缩、原文保留与后续接续');
  proof.passed=true;
  console.log('PASS',proof.checks);
} catch(error) {
  proof.errors.push(String(error.stack??error));
  throw error;
} finally {
  writeFileSync(join(out,'result.json'),JSON.stringify(proof,null,2));
  await client?.close();
  await normal.close();
}
