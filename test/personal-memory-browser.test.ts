// Offline component regression. Only the in-memory fixture handles textMemory calls.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const executablePath = process.env.FRIEND_STYLE_BROWSER;
const evidence = process.env.FRIEND_MEMORY_EVIDENCE;

test('D02 and P08 show the memory once without requesting its source, retain versioned edits and removal', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER for the isolated renderer', timeout: 30_000,
}, async t => {
  const bundle = await build({
    bundle: true, write: false, outdir: 'out', format: 'iife', platform: 'browser', jsx: 'automatic',
    loader: { '.svg': 'dataurl' },
    stdin: { resolveDir: join(process.cwd(), 'src/pi/renderer'), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { CompanionAbout } from './CompanionAbout';
      import { PreferenceReceipt } from './PreferenceReceipt';
      import './app.css';
      import './app-chat.css';
      import './personal-air.css';
      import './companion-shell.css';
      const calls = window.calls = [];
      const note = {id:'note', version:2, topic:'报名表', text:'读书会报名表需要标注人数。', state:'accepted',
        kind:'preference', origin:'corrected', scope:'session', updatedAt:1, sources:[{name:'旧会话'}],
        evidence:[{text:'隐藏的原话'}]};
      const inferred = {...note, id:'second', topic:'讲稿', text:'讲稿先列重点，再列细节。', origin:'inferred', scope:'global'};
      const result = {notes:[note, inferred], forbidden:[]};
      const prefs = {name:'小林', role:'', focus:['会议议程'], exclude:['购物优惠'],
        preferenceOrigins:[{field:'focus',index:0,at:1,quote:'隐藏的原话'}]};
      const never = () => { throw Error('unexpected navigation or action'); };
      window.friendPi = {
        companionChanged: () => () => {},
        textMemory: async action => {
          calls.push(action);
          if (action.id === 'pref') {
            if (action.op === 'edit') window.receipt(action.text, action.version + 1);
            else if (action.op === 'forget') root.render(null);
            else never();
          } else if (action.op === 'forget') result.notes = result.notes.filter(n => n.id !== action.id);
          else if (action.op === 'edit') result.notes = result.notes.map(n => n.id === action.id
            ? {...n, text:action.text, version:n.version+1, origin:'corrected'} : n);
          else if (action.op === 'previewForbid' && action.topic === '讲稿')
            return structuredClone({...result, restriction:{ids:['second'],preview:'confirmed-preview'}});
          else if (action.op === 'forbid' && action.preview === 'confirmed-preview') {
            result.notes = result.notes.filter(n => n.topic !== action.topic);
            result.forbidden = [{id:'blocked',topic:action.topic}];
          } else if (action.op === 'allow' && action.id === 'blocked') result.forbidden = [];
          else if (action.op !== 'list') never();
          return structuredClone(result);
        }
      };
      const root = createRoot(document.querySelector('main'));
      window.receipt = (text = '以后读书会尽量定在周六下午。', version = 1) =>
        root.render(<PreferenceReceipt key={version} id="card" alert={{text,
          preference:{id:'pref',version,topic:'读书会',corrected:version > 1}}}/>);
      window.about = () => root.render(<CompanionAbout view={{prefs,owner:'self'}} onChat={never} run={never}/>);
      window.about();
    ` },
  });
  const browser = await chromium.launch({executablePath, headless:true, args:[
    '--disable-background-networking', '--disable-sync', '--disable-component-update',
    '--host-resolver-rules=MAP * ~NOTFOUND', '--use-mock-keychain',
  ]});
  t.after(() => browser.close());
  const page = await browser.newPage({ offline:true, serviceWorkers:'block', deviceScaleFactor:2, viewport:{width:740,height:900} });
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(3500);
  await page.setContent('<html lang="zh-CN"><body><div class="pi-app pi-assistant-page" data-mode="light" data-workspace-mode="personal" style="display:block;min-width:0;overflow:auto"><main class="pi-message-column" style="padding:16px"></main></div></body></html>');
  for (const file of bundle.outputFiles) {
    if (file.path.endsWith('.css')) await page.addStyleTag({content:file.text});
    else if (file.path.endsWith('.js')) await page.addScriptTag({content:file.text});
  }
  const main = page.locator('main');
  const button = (name: string) => main.getByRole('button', {name, exact:true});
  async function check(id?: string) {
    assert.doesNotMatch(await main.innerHTML(), /来源|原句|原消息|助理推测|你已指定|明确说过|你已修正|助理观察|推测|主对话 ·|隐藏的原话|旧会话|data-origin|memory-source/);
    if (evidence && id) {
      await page.mouse.move(0,0);
      await main.screenshot({path:join(evidence,id+'-after.png'), animations:'disabled'});
    }
  }
  await button('管理记忆 报名表').waitFor();
  assert.equal(await main.getByText('读书会报名表需要标注人数。', {exact:true}).count(), 1);
  await check('D02');
  await button('关注偏好').click();
  await button('修改或删除 会议议程').waitFor();
  await check('D02-focus');
  await button('管理记忆 讲稿').click();
  await button('确认准确').click();
  await main.getByText('已确认', {exact:true}).waitFor();
  await button('记忆').click();
  await button('管理记忆 报名表').click();
  await main.getByLabel('记忆内容').fill('标注人数与日期。');
  await check();
  await button('保存修改').click();
  await main.getByText('标注人数与日期。', {exact:true}).waitFor();
  await button('管理记忆 报名表').click();
  await button('删除本条…').click();
  await button('删除本条').click();
  await button('管理记忆 报名表').waitFor({state:'detached'});
  await page.evaluate('window.receipt()');
  await main.getByText('已记住偏好', {exact:true}).waitFor();
  await check('P08');
  await button('更正').click();
  await main.getByLabel('更正偏好').fill('周日上午。');
  await button('保存').click();
  await main.getByText('已更正偏好', {exact:true}).waitFor();
  await main.getByText('周日上午。', {exact:true}).waitFor();
  assert.doesNotMatch(await main.innerHTML(), /周六下午/);
  await check();
  await button('只用于这次').click();
  await main.locator('.companion-timeline-entry').waitFor({state:'detached'});
  assert.deepEqual(await page.evaluate('window.calls'), [
    {op:'list'},
    {op:'edit',id:'second',version:2,text:'讲稿先列重点，再列细节。',confirmInference:true},
    {op:'edit',id:'note',version:2,text:'标注人数与日期。',confirmInference:true},
    {op:'forget',id:'note',version:3,preview:undefined},
    {op:'edit',id:'pref',version:1,text:'周日上午。'},
    {op:'forget',id:'pref',version:2},
  ]);
  await page.evaluate('window.about()');
  await button('不再学习').click();
  await main.getByLabel('禁记主题').fill('讲稿');
  await button('添加禁记主题').click();
  await main.getByText('全局 · 讲稿 · 讲稿先列重点，再列细节。', {exact:true}).waitFor();
  assert.match(await main.locator('.memory-confirm').innerText(), /1 条记忆及其历史版本.*个人资料和重点关注.*无法恢复/);
  assert.equal(await main.getByText('暂无禁记主题', {exact:true}).count(),0);
  await page.setViewportSize({width:420,height:780});
  await check('D02-forbid-review');
  await button('移除并停止学习').click();
  await button('解除限制').waitFor();
  assert.doesNotMatch(await main.innerText(), /无法恢复|已生效\s*解除限制/);
  await button('解除限制').click();
  await main.getByText('限制已解除', {exact:true}).waitFor();
  await button('记忆').click();
  assert.equal(await button('管理记忆 讲稿').count(),0);
  assert.deepEqual(await page.evaluate('window.calls.slice(-3)'), [
    {op:'previewForbid',topic:'讲稿'},
    {op:'forbid',topic:'讲稿',preview:'confirmed-preview'},
    {op:'allow',id:'blocked'},
  ]);
  assert.deepEqual(errors, []);
});
