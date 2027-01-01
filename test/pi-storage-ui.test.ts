import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { DatabaseSync } from 'node:sqlite';
import { CompanionPolicy } from '../src/pi/companion-policy';

// Only the renderer runs here. No Electron profile, filesystem, live project or user permission is used.
const executablePath = process.env.FRIEND_STYLE_BROWSER;
function storedPrefs() {
  using db = new DatabaseSync(':memory:');
  const policy = new CompanionPolicy(db);
  policy.update('fixture', {name:'小林',focus:['活动'],exclude:['购物']});
  return policy.get('fixture');
}

for (const variant of ['partial','stored','missing'] as const) test(
  'archive recovery, storage, migration and erasure use distinct settings paths · '+variant,
  {skip: !executablePath}, async t => {
  const prefs = variant==='stored' ? storedPrefs() : variant==='partial' ? {} : undefined;
  const fixture = await build({
    write:false, bundle:true, platform:'browser', outdir:'output', jsx:'automatic', loader:{'.svg':'dataurl'},
    define:{'process.env.NODE_ENV':'"production"'},
    stdin:{resolveDir:process.cwd() + '/src/pi/renderer', loader:'tsx', contents:`
      import { createRoot } from 'react-dom/client';
      import './app.css';
      import { SettingsPanel } from './SettingsPanel';
      const sessions = ['original','missing','target'].map((id,i) => ({
        id,title:['普通归档','失效目录','可选项目'][i],archived:i!==2,workspace:'/fixture/'+id,
        status:'idle',kind:'chat',updated:1,created:1
      }));
      const report = {
        categories:{conversations:3000,browser:2000,cache:1500,other:800,files:200},totalBytes:7500,
        details:{conversations:[],browser:[{name:'网页资源',count:3,bytes:800}],cache:[],other:[],files:[]},
        sessionBytes:{original:1024},calculatedAt:Date.now(),errorCount:0,previewBytes:800
      };
      const calls = window.recorded = [];
      window.friendPi = {
        archivedUnavailable:async()=>['missing'],
        pickHandoffProject:async()=>'/fixture/target',
        storage:async()=>({...report}),
        captureInfo:async()=>({copy:false,count:0,bytes:0,kept:0,removableBytes:0}),
        clearPreviewCache:async bytes=>{ calls.push({clear:bytes}); report.previewBytes=0; },
      };
      const run = async command => {
        calls.push(command);
        if(command.action==='preview' || command.action==='restore' && !command.ticket) {
          const action = command.action==='restore' ? 'restore' : command.previewFor || 'delete';
          const cleared = action==='clear' && ${variant==='stored'};
          return {dataPreview:{action,ticket:'fixture',counts:{memories:cleared?0:4,conversation:0,matters:0},
            details:['请确认范围。'],blocked:window.blocked,
            profileCounts: command.includeProfile ? {fields:1,rules:2} : cleared ? {fields:0,rules:0} : undefined,
            // The host's preview can be newer than the still-mounted profile view.
            removesExclusions: cleared ? false : command.includeProfile && ${variant!=='partial'} ? true : undefined}};
        }
        return {message:'完成'};
      };
      createRoot(document.querySelector('#root')).render(<SettingsPanel
        target={{section:'已归档任务'}}
        settings={{permission:'ask',defaultMode:'steer',profiles:[],webProvider:'duckduckgo',webConfigured:false}}
        companionAvailable companion={{view:{owner:'fixture',prefs:${JSON.stringify(prefs)}},run}}
        sessions={sessions} act={async command=>{calls.push(command); return {}}} />);
    `},
  });
  const browser = await chromium.launch({executablePath, headless:true});
  t.after(() => browser.close());
  const page = await browser.newPage({offline:true, viewport:{width:900,height:680}, reducedMotion:'reduce'});
  const errors: string[] = [];
  page.on('pageerror', error => { errors.push(error.message); });
  page.setDefaultTimeout(4000);
  await page.setContent('<html lang="zh-CN"><body><div id="root"></div></body></html>');
  for (const asset of fixture.outputFiles) {
    if (asset.path.endsWith('.css')) await page.addStyleTag({ content:asset.text });
    else await page.addScriptTag({ content:asset.text });
  }
  const button = (name:string|RegExp) => page.getByRole('button', { name, exact:typeof name==='string' });
  const calls = ():Promise<Record<string,unknown>[]> => page.evaluate('window.recorded');
  const nav = page.getByRole('navigation', {name:'设置导航'});
  async function shot(name:string) {
    const fits = await page.locator('.pref-center').evaluate(el => el.scrollWidth <= el.clientWidth + 1);
    assert.equal(fits,true, name);
    if (process.env.FRIEND_STYLE_OUTPUT)
      await page.screenshot({path:process.env.FRIEND_STYLE_OUTPUT + '/data-' + (variant==='partial'?'':variant+'-') + name + '.png'});
  }
  await button('选择位置 失效目录').waitFor();
  assert.equal(await button('永久删除 普通归档').count(),0);
  await button('更多操作 普通归档').click();
  await button('永久删除 普通归档').click();
  await button('取消').click();
  assert.equal((await calls()).length,0);
  await button('恢复 普通归档').click();
  await button('选择位置 失效目录').click();
  await page.getByLabel('恢复位置',{exact:true}).selectOption('/fixture/target');
  await shot('archive');
  await button('确认恢复').click();
  assert.deepEqual((await calls()).at(-1),{
    type:'switchProject',id:'missing',from:'/fixture/missing',workspace:'/fixture/target',restoreArchived:true,
  });
  await button('存储空间').click();
  await button('重新统计').waitFor();
  await button('浏览器与预览缓存 · 查看明细').click();
  await button('清理预览缓存…').click();
  await shot('space');
  await button('取消').click();
  assert.equal((await calls()).filter(e=>'clear' in e).length,0);
  await button('清理预览缓存…').click();
  await button('确认清理').click();
  await button('重新统计').waitFor();
  assert.deepEqual((await calls()).at(-1),{clear:800});
  await button('查看对话').click();
  await page.locator('.pi-storage-settings').getByRole('button',{name:'导出与迁移'}).click();
  await button('导出可阅读副本').waitFor();
  assert.deepEqual(errors,[]);
  await shot('transfer');
  await button(/导出可阅读副本/).click();
  await button('导出副本').click();
  assert.equal((await calls()).at(-1)?.readable,true);
  await button(/备份或恢复/).click();
  await button('查看恢复差异').click();
  await button('确认恢复').waitFor();
  await button('取消').click();
  assert.equal((await calls()).at(-1)?.ticket,undefined);
  const search = nav.getByRole('combobox',{name:'搜索设置'});
  await search.fill('清除个人数据');
  await search.press('Enter');
  const review = button('复核删除范围');
  const warning = '清除不推荐规则后，相关内容可能再次出现';
  const profile = page.getByRole('dialog',{name:'清除范围'});
  await profile.getByText(warning).waitFor();
  await profile.getByText('保留主对话、事项及禁记规则').waitFor();
  const beforeReview=await calls();
  assert.deepEqual(beforeReview.at(-1),{op:'data',action:'preview',kinds:['memories'],includeProfile:true,previewFor:'delete'});
  assert.equal(await button('确认清除').count(),0);
  await review.click();
  const final=page.getByRole('alertdialog',{name:'确认清除个人数据？'});
  await final.getByText('永久删除',{exact:true}).waitFor();
  await final.getByText(warning).waitFor();
  await shot('erase');
  await button('取消').click();
  await profile.waitFor();
  assert.deepEqual(await calls(),beforeReview);
  await review.click();
  await final.getByRole('button',{name:'确认清除',exact:true}).click();
  const confirmed=await calls();
  assert.equal(confirmed.length,beforeReview.length+1);
  assert.deepEqual(confirmed.at(-1),{
    op:'data',action:'delete',ticket:'fixture',kinds:['memories'],includeProfile:true,since:undefined,until:undefined,
  });
  await button('按类别').click();
  await button('预览影响').click();
  await review.click();
  const targeted=page.getByRole('alertdialog',{name:'确认永久删除所选记录？'});
  await targeted.getByRole('button',{name:'确认删除'}).waitFor();
  assert.equal(await targeted.getByText(warning).count(),0);
  assert.equal((await calls()).at(-1)?.includeProfile,undefined);
  await button('取消').click();
  await button('取消').click();
  assert.equal((await calls()).at(-1)?.action,'preview');
  await button('核对全部…').click();
  await review.click();
  const clear=page.getByRole('alertdialog',{name:'确认清空全部助理数据？'});
  await clear.getByText('重置助理设置与来源授权，保留 Work 和禁记规则').waitFor();
  if(variant==='stored')assert.equal(await clear.getByText(warning).count(),0);
  else await clear.getByText(warning).waitFor();
  await clear.getByRole('button',{name:'确认清空'}).waitFor();
  const beforeCancel=await calls();
  assert.deepEqual(beforeCancel.at(-1),{op:'data',action:'preview',previewFor:'clear',kinds:['memories','conversation','matters']});
  await button('取消').click();
  assert.deepEqual(await calls(),beforeCancel);
  await button('先导出副本').click();
  await button('导出副本').waitFor();
  assert.deepEqual(await calls(),beforeCancel);
  await button('取消').click();
  await page.evaluate("window.blocked='仍有进行中的事项'");
  await button('核对全部…').click();
  await page.getByText('仍有进行中的事项').waitFor();
  assert.equal(await review.isDisabled(),true);
  assert.equal(await button('确认清空').count(),0);
  assert.equal((await calls()).filter(c=>c.action==='clear').length,0);
  await button('取消').click();
  await page.setViewportSize({width:640,height:535});
  await button('存储空间').click();
  await button('重新统计').waitFor();
  await button('附件与图片缓存 · 查看明细').click();
  await button('清理图片缓存').waitFor();
  assert.ok(await page.locator('.pi-capture-settings div.pref-row > span').first().evaluate(el => el.clientWidth>=154));
  await shot('narrow');
  assert.deepEqual(errors,[]);
});
