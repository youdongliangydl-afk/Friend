import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, repo } from './pi-desktop-fixture.mjs';

// Usage: node test/pi-voice-desktop.mjs dev | /absolute/path/to/Friend.app/Contents/MacOS/Friend
const exe = process.argv[2] === 'dev' ? undefined : process.argv[2];
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'voice');
mkdirSync(output, { recursive: true });
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const existing = '原有草稿：先确认会议室';
const transcribed = '明天上午十点开会';
const result = {
  passed: false,
  sourceSha256: JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8')).sourceSha256,
  checks: [],
  screenshots: [],
};
const endpoint = await fixture(() => '已收到语音转写内容。');
const client = await isolatedApp(endpoint, exe, {hidden:true});
let page, app;
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true }).first();
const button = (name) => page.getByRole('button', { name, exact: true }).first();
const shot = async (name) => {
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled', scale: 'css' });
  result.screenshots.push(name + '.png');
};
const settle = (ms) => new Promise((done) => setTimeout(done, ms));
try {
  ({ page, app } = await client.launch());
  // Stub only this isolated main process's voice IPC. No real microphone, renderer or model changes.
  const isolated = await app.evaluate(({ ipcMain }) => {
    if (process.env.FRIEND_ISOLATED_TEST !== '1') return false;
    ipcMain.removeHandler('pi:doroVoice');
    let pending;
    ipcMain.handle('pi:doroVoice', async (_event, request) => {
      const action = typeof request === 'string' ? request : request?.action;
      if (action === 'start')
        return new Promise((resolve) => {
          pending = resolve;
        });
      if (action === 'stop') {
        const finish = pending;
        pending = undefined;
        finish?.({ text: '明天上午十点开会' });
        return { ok: true };
      }
      if (action === 'cancel') {
        const finish = pending;
        pending = undefined;
        finish?.({ text: '' });
        return { ok: true };
      }
    });
    return true;
  });
  assert.equal(isolated, true, '仅允许在 FRIEND_ISOLATED_TEST=1 的隔离进程替换语音 IPC');

  await input().waitFor();
  // Normal chat must not expose any voice entry point.
  assert.equal(await page.locator('.pi-manager-chat').isVisible(), false, '隔离新配置应处于普通模式');
  for (const name of ['开始语音输入', '停止语音输入', '取消语音输入'])
    assert.equal(await page.getByRole('button', { name, exact: true }).count(), 0, '普通模式出现 ' + name);
  await shot('01-normal-no-mic');
  result.checks.push('普通模式无麦克风或语音输入按钮');

  await button('Doro助理').click();
  await page.locator('.pi-manager-chat').waitFor();
  await input().waitFor();
  await button('开始语音输入').waitFor();

  await input().fill(existing);
  await button('开始语音输入').click();
  await button('停止语音输入').waitFor();
  await button('取消语音输入').waitFor();
  const checkLayout = async () => {
    const composer = page.locator('.pi-manager-chat .pi-composer');
    assert.equal(await composer.locator('.pi-model-button').count(), 1, '输入区只能有一个会话模型控件');
    const metrics = await composer.evaluate((root) => ({
      edit: root.querySelector('textarea').getBoundingClientRect().width,
      right: root.querySelector('.pi-send-button').getBoundingClientRect().right,
      edge: root.getBoundingClientRect().right,
    }));
    assert.ok(metrics.edit >= 150 && metrics.right <= metrics.edge, JSON.stringify(metrics));
  };
  await checkLayout();
  await page.locator('.doro-voice-time').filter({ hasText: '05:00' }).waitFor();
  await shot('02-voice-recording');
  assert.equal(await input().inputValue(), existing, '录音中不应改变草稿');
  result.checks.push('Doro 助理提供开始、停止、取消语音输入按钮');

  await button('取消语音输入').click();
  await button('开始语音输入').waitFor();
  assert.equal(await input().inputValue(), existing, '取消语音输入改变了草稿');
  await settle(800);
  assert.equal(endpoint.requests.length, 0, '取消语音输入不得发送消息');
  await shot('03-voice-cancelled');
  result.checks.push('取消语音输入不改变已有草稿');

  await button('开始语音输入').click();
  await button('停止语音输入').waitFor();
  await button('停止语音输入').click();
  const filled = await eventually(async () => {
    const value = await input().inputValue();
    return value.includes(existing) && value.includes(transcribed) && value;
  }, '语音转写未追加到已有草稿');
  assert.ok(filled.startsWith(existing), '原有文字应保留在草稿开头');
  assert.ok(filled.indexOf(existing) < filled.indexOf(transcribed), '转写应追加在原有文字之后');
  await button('开始语音输入').waitFor();
  await checkLayout();
  await shot('04-voice-appended');
  await settle(800);
  assert.equal(endpoint.requests.length, 0, '追加语音转写后不得自动发送');
  result.checks.push('停止语音输入后转写追加到已有草稿且不自动发送');

  assert.ok(filled.includes('【语音转写】'));
  await input().fill(filled.replace('【语音转写】', ''));
  await button('发送').click();
  const record = await endpoint.waitFor(
    (body) => JSON.stringify(body).includes(transcribed),
    '未收到含语音转写的模型请求',
  );
  const request = JSON.stringify(record.body);
  assert.ok(request.includes('【语音转写】'), '模型请求缺少【语音转写】');
  assert.ok(request.includes(transcribed), '模型请求缺少原转写');
  assert.ok(request.includes(existing), '模型请求缺少原有文字');
  await shot('05-sent');
  result.checks.push('真实发送后模型请求含【语音转写】、原转写与原有文字');

  // Simulate voice IPC only. The recording helper never opens the real microphone in this test.
  await eventually(async()=>await button('连续语音').isEnabled(), '语音入口不可用');
  await app.evaluate(({ipcMain})=>{
    if (process.env.FRIEND_ISOLATED_TEST!=='1')throw Error('isolated only');
    ipcMain.removeHandler('pi:doroVoice');
    const ids=new Set();let finish;
    globalThis.voiceCount=()=>ids.size;
    ipcMain.handle('pi:doroVoice',async(_e,r)=>{
      if(r.action==='stop'){finish?.({text:'立即核对剩余数量'});return {};}
      if(r.action==='cancel'){finish?.({text:'取消后不应发送'});return {};}
      if(r.action==='start'){
        if(!r.continuous||ids.has(r.token))throw Error('重复录音令牌');
        ids.add(r.token);
        if(ids.size<3){await new Promise(ok=>setTimeout(ok,450));return {text:ids.size===1?'先核对订单编号':'再列出跟进时间'};}
        return new Promise(ok=>{finish=ok;});
      }
      return {};
    });
  });
  // The hidden test window emulates foreground visibility for this mocked mic only.
  await page.evaluate(()=>{
    Object.defineProperty(document,'hidden',{value:false,configurable:true});
    Object.defineProperty(document,'hasFocus',{value:()=>true,configurable:true});
  });
  await button('连续语音').click();
  await button('退出连续语音').waitFor();
  await shot('06-continuous');
  for (const expected of ['先核对订单编号','再列出跟进时间']){
    await endpoint.waitFor(body=>JSON.stringify(body).includes('【语音转写】'+expected),'没有收到自动断句 '+expected);
  }
  const count = () => app.evaluate(()=>globalThis.voiceCount());
  await eventually(async()=>await count()===3,'等待第三段');
  await button('跳过本句').click();
  await eventually(async()=>await count()===4,'跳过后未继续录音');
  await button('下一句').click();
  await endpoint.waitFor(body=>JSON.stringify(body).includes('【语音转写】立即核对剩余数量'),'未立即提交');
  await eventually(async()=>await count()===5,'提交后未继续');
  result.checks.push('跳过本句忽略迟到内容，下一句立即提交并持续录音');
  await page.keyboard.press('Escape');
  await button('连续语音').waitFor();
  await settle(650);
  assert.ok(!endpoint.requests.some(r=>JSON.stringify(r.body).includes('取消后不应发送')));
  result.checks.push('模拟两段自动断句连续发送，模型接收来源标记，Esc 后忽略迟到结果');
  assert.deepEqual(endpoint.errors, []);
  result.passed = true;
  console.log('PASS voice', result.checks);
} catch (e) {
  result.error = e.name;
  result.line = e.stack
    ?.split('\n')
    .find((l) => l.includes('pi-voice-desktop.mjs:'))
    ?.split('mjs:')
    .at(-1);
  if (page) await shot('failure').catch(() => {});
  throw e;
} finally {
  writeFileSync(join(output, 'result.json'), JSON.stringify(result, null, 2));
  await client.close();
  await endpoint.close();
}
