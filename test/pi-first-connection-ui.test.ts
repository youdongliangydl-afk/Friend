import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import type { Profile, Settings } from '../src/pi/shared';

const styles = registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    return next(url, context);
  },
});
const { hasSavedConnection } = await import('../src/pi/renderer/FirstConnection').finally(() => styles.deregister());

test('a saved first model requires the matching active, tested service, not just a nonempty list', () => {
  const profile: Profile = {
    id: 'saved', model: 'example', active: true, locked: false, status: 'passed',
    baseUrl: 'http://localhost:9812/v1/chat/completions',
  };
  const settings: Settings = {
    profiles: [profile], permission: 'ask', defaultMode: 'steer', webProvider: 'duckduckgo', webConfigured: false,
  };
  const saved = {
    baseUrl: 'http://LOCALHOST:9812/v1/chat/completions/', model: 'example',
    provider: 'openai-compatible', api: 'openai-completions',
  } as const;
  assert.ok(hasSavedConnection(settings, saved));
  assert.equal(hasSavedConnection({ ...settings, profiles: [] }, saved), false);
  for (const patch of [
    { active: false }, { locked: true }, { unlocking: true }, { status: 'failed' }, { status: 'untested' },
    { id: 'environment' }, { api: 'openai-responses' }, { provider: 'other' },
    { model: 'other' }, { baseUrl: 'http://localhost:9812/v1' },
  ] as const) {
    assert.equal(hasSavedConnection({ ...settings, profiles: [{ ...profile, ...patch }] }, saved), false);
  }
});

const executablePath = process.env.FRIEND_STYLE_BROWSER;
test('App confirms first connection against the latest snapshot and only retries the read', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER for the offline renderer',
}, async t => {
  // Run the real App, including its changed subscription, snapshot sequencing and navigation.
  const pkg = JSON.parse(await readFile('package.json', 'utf8'));
  const built = await build({
    entryPoints: { renderer: 'src/pi/renderer/main.tsx' }, bundle: true, minify: true, write: false,
    outdir: 'virtual', platform: 'browser', target: 'chrome138', format: 'esm', jsx: 'automatic',
    define: {
      'process.env.NODE_ENV': '"production"', __FRIEND_VERSION__: JSON.stringify(pkg.version),
      __PI_VERSION__: JSON.stringify(pkg.dependencies['@earendil-works/pi-coding-agent']),
    },
    loader: { '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl' },
  });
  const files = new Map(built.outputFiles.map(file => ['/' + file.path.split('/').at(-1), file.text]));
  files.set('/', await readFile('src/pi/renderer/index.html', 'utf8'));
  files.set('/friend.svg', await readFile('build/icon.svg', 'utf8'));
  const browser = await chromium.launch({ headless: true, executablePath,
    args: ['--disable-background-networking', '--disable-sync', '--disable-component-update', '--use-mock-keychain'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block', locale: 'zh-CN' });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.name));
  page.setDefaultTimeout(5000);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const body = files.get(url.pathname);
    if (url.origin !== 'https://first.invalid' || !body) {
      errors.push('unexpected network request');
      return route.abort();
    }
    const contentType = url.pathname.endsWith('.js') ? 'text/javascript' :
      url.pathname.endsWith('.css') ? 'text/css' : url.pathname.endsWith('.svg') ? 'image/svg+xml' : 'text/html';
    return route.fulfill({ body, contentType });
  });
  await page.addInitScript({ content: `
    const session = {id:'work',kind:'chat',title:'新会话',status:'idle',permission:'ask',model:'',
      workspace:'/synthetic/work',temporary:true,created:1,updated:1,archived:false,pinned:false};
    const state = {sessions:[session],tasks:[],settings:{profiles:[],defaultMode:'steer',permission:'ask',
      webProvider:'duckduckgo',webConfigured:false,desktop:{assistantEnabled:false,nextStepCard:false,nextSentence:false}}};
    const profile = {id:'saved',model:'sample',active:true,locked:false,status:'passed',baseUrl:'http://localhost:9812/v1'};
    const reads = [], changes = new Set();
    window.test = {
      calls:0, reads, notify:()=>changes.forEach(fn=>fn()),
      reply(i, mode) {
        if(mode==='fail') return reads[i].reject(Error('unavailable snapshot'));
        const profiles = mode==='empty'?[]:[mode==='wrong'?{...profile,model:'other'}:profile];
        reads[i].resolve(structuredClone({...state,settings:{...state.settings,profiles}}));
      }
    };
    window.friendPi = {
      changed:fn=>{changes.add(fn);return ()=>changes.delete(fn)},
      navigate:()=>()=>{}, openSession:()=>()=>{}, workVoiceEvent:()=>()=>{}, companionChanged:()=>()=>{},
      syncCaptures:async()=>({}), wallpaper:async()=>({current:null,draft:null}), prepareSession:async()=>{},
      workVoice:async()=>{}, conversationSources:async()=>[],
      snapshot:async()=>!window.test.calls ? structuredClone(state) :
        new Promise((resolve,reject)=>reads.push({resolve,reject})),
      view:async()=>structuredClone({session,messages:[],queue:[],delta:'',pending:[],tools:[]}),
      saveDraft:async(id,input)=>{
        Object.assign(session,{draft:input.draft,draftRevision:input.revision+1,draftEditId:input.editId});
        return {...input,status:'current',revision:input.revision+1,missing:0,attachments:[]};
      },
      act:async action=>{
        if(action.type!=='model'||action.op!=='connect'||!action.apiKey) throw Error('unexpected command');
        window.test.calls++;
        window.test.notify();
        await new Promise(resolve=>window.test.saved=resolve);
        return {message:'连接成功，已保存为默认模型'};
      }
    };
  ` });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const chat = page.getByRole('textbox', { name: '输入消息', exact: true });
  const retry = button('重新进入');
  const frame = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  await page.goto('https://first.invalid/');
  await button('稍后设置').click();
  await chat.fill('保留草稿');
  await chat.press('Enter');
  await button('测试连接并开始').waitFor();
  assert.equal(await page.evaluate('window.test.calls'), 0);
  await page.locator('[name=baseUrl]').fill('http://LOCALHOST:9812/v1/');
  await page.locator('[name=model]').fill('sample');
  await page.locator('[name=apiKey]').fill('fixture-only');
  await button('测试连接并开始').click();
  await page.waitForFunction('window.test.reads.length === 1');
  // A profile appearing before the acknowledgement must not dismiss the form.
  await page.evaluate("window.test.reply(0,'wrong')");
  await frame();
  assert.ok(await page.locator('.pi-connect [type=submit]').isDisabled());
  await page.evaluate('window.test.saved()');
  await page.waitForFunction('window.test.reads.length === 2');
  await page.evaluate("window.test.reply(1,'fail')");
  await retry.waitFor();
  assert.equal(await page.locator('[name=apiKey]').count(), 0);
  assert.ok(!await page.evaluate("document.body.innerText.includes('fixture-only')"));
  await retry.click();
  await page.waitForFunction('window.test.reads.length === 3');
  await page.evaluate("window.test.notify(); window.test.reply(2,'ok')");
  await frame();
  assert.ok(await page.locator('.pi-connect-saved[aria-busy=true]').isVisible());
  await page.evaluate("window.test.reply(3,'empty')");
  await retry.waitFor();
  await retry.click();
  await page.waitForFunction('window.test.reads.length === 5');
  await page.evaluate("window.test.reply(4,'wrong')");
  await retry.waitFor();
  await retry.click();
  await page.waitForFunction('window.test.reads.length === 6');
  await page.evaluate("window.test.notify(); window.test.notify(); window.test.reply(7,'ok')");
  await chat.waitFor();
  await page.evaluate("window.test.reply(5,'fail'); window.test.reply(6,'empty')");
  await frame();
  assert.equal(await chat.inputValue(), '保留草稿');
  assert.equal(await page.locator('.pi-connect').count(), 0);
  assert.equal(await page.getByText('unavailable snapshot', { exact:false }).count(), 0);
  assert.equal(await page.evaluate('window.test.calls'), 1);
  assert.deepEqual(errors, []);
});
