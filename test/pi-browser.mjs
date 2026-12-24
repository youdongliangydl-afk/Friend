// Standalone Electron browser acceptance; never launches Friend or uses its profile.
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';
import electron from 'electron';

const root = await mkdtemp(join(tmpdir(), 'friend-pi-browser-test-'));
try {
  await build({
    entryPoints: [resolve('src/pi/interactive-browser.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
    outfile: join(root, 'browser.cjs'),
  });
  await writeFile(
    join(root, 'main.cjs'),
    `
const {app,BrowserWindow}=require('electron'); const assert=require('node:assert/strict');
app.setPath('userData', ${JSON.stringify(join(root, 'profile'))});
app.on('window-all-closed',()=>{});
app.whenReady().then(async()=>{
 const b=require('./browser.cjs').createInteractivePiBrowser();
 // Give a timed-out public navigation a trace without logging the page body.
 app.on('web-contents-created', (_e, contents) => {
   contents.on('did-start-loading', () => console.log('loading'));
   contents.on('dom-ready', () => console.log('ready', contents.getURL()));
   contents.on('did-stop-loading', () => console.log('stopped', contents.getURL()));
   contents.on('did-fail-load', (_event, code, message) => console.log('failed', code, message));
 });
 try {
  await b.open('one','https://www.iana.org/domains/reserved');
  assert.equal(BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences().javascript, false);
  assert.equal(BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences().nodeIntegration, false);
  const first=await b.snapshot('one'); assert.match(first.text,/iana|domain/i); assert.ok(first.links.length);
  await b.clickLink('one',first.links[0].index);
  const next=await b.snapshot('one'); assert.ok(next.url.startsWith('https://'));
  await b.open('two','https://www.iana.org/domains/reserved');
  assert.equal((await b.snapshot('two')).url,first.url);
  assert.equal((await b.snapshot('one')).url,next.url);
  await assert.rejects(b.open('one','file:///etc/passwd'));
  await assert.rejects(b.open('one','http://127.0.0.1/'));
  b.close('one'); await assert.rejects(b.snapshot('one')); assert.ok((await b.snapshot('two')).text);
  // Retain the real public-URL policy, but serve a deterministic HTML response in a fresh
  // ephemeral Electron partition to verify JS rendering without depending on a live SPA.
  let fixture;
  app.once('session-created',session=>{
    fixture=session;
    session.protocol.handle('https',()=>new Response('<title>动态引用测试</title><body>加载中<script>setTimeout(()=>document.body.innerText="FIR_PUBLIC_READY_4391",220)</script></body>',{headers:{'content-type':'text/html;charset=utf-8'}}));
  });
  await b.open('two','https://www.iana.org/dynamic-fixture',undefined,true);
  const rendered=await b.snapshot('two');
  assert.equal(rendered.finalUrl,'https://www.iana.org/dynamic-fixture');
  assert.equal(rendered.rendered,true);
  assert.match(rendered.text,/FIR_PUBLIC_READY_4391/);
  const dynamic=BrowserWindow.getAllWindows().find(x=>x.webContents.session===fixture);
  assert.ok(dynamic);
  const found=await b.find('two','FIR_PUBLIC_READY_4391',()=>{});
  assert.equal(found.matches,1);
  assert.equal((await b.find('two','NO_MATCH_4321',()=>{})).matches,0);
  await assert.rejects(b.form('two',()=>{}));
  let visits=0;
  app.once('session-created',session=>{
    session.protocol.handle('https',()=>{
      visits++;
      return new Response('<title>预约</title><form><label for="search">预约项目</label><input type="search" name="q" id="search" placeholder="搜索"><label>密码<input type="password"></label><input name="otp" placeholder="验证码"><button>提交</button></form>',{headers:{'content-type':'text/html;charset=utf-8'}});
    });
  });
  await b.open('forms','https://www.iana.org/example');
  await b.snapshot('forms');
  const fields=await b.form('forms',()=>{});
  assert.equal(fields.fields.length,1);
  const input={id:fields.fields[0].id,value:'FRIEND_EXAMPLE'};
  const result=await b.form('forms',()=>{},input);
  assert.equal(result.filled,true);
  assert.equal(result.submitted,false);
  assert.ok(!JSON.stringify(result).includes(input.value));
  await assert.rejects(b.form('forms',()=>{},input));
  assert.equal(visits,1);
  b.close('forms');
  console.log('PASS static field prefill, sensitive fields omitted, no submission or replay');
  const prefs=dynamic.webContents.getLastWebPreferences();
  assert.ok(prefs.sandbox&&prefs.contextIsolation&&prefs.javascript&&!prefs.nodeIntegration);
  await assert.rejects(b.open('two','http://www.iana.org/',undefined,true));
  await assert.rejects(b.open('two','https://127.0.0.1/',undefined,true));
  await b.open('two','https://www.iana.org/domains/reserved');
  assert.ok(dynamic.isDestroyed());
  assert.equal((await b.snapshot('two')).rendered,false);
  console.log('PASS public read, navigation, dynamic DOM, final URL and sandbox partition isolation');
 } finally {b.dispose();}
 app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
`,
  );
  const result = await new Promise((resolvePromise, reject) => {
    const child = spawn(electron, [join(root, 'main.cjs')], {
      stdio: 'inherit',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Electron test timed out'));
    }, 60000);
    child.on('error', reject);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolvePromise(code);
    });
  });
  if (result !== 0) process.exitCode = 1;
} finally {
  await rm(root, { recursive: true, force: true });
}
