// Run with node --import tsx test/work-web-compare.mjs. No Electron profile,
// files, approvals or external services are needed for this browser check.
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {comparisonPage, staticTemplate} from '../src/pi/renderer/static-work-page.ts';

const browser = await chromium.launch({channel:'chrome', headless:true});
try {
  const page = await browser.newPage({offline:true});
  const requests = [];
  await page.route('**/*', route => { requests.push(route.request().url()); return route.abort(); });
  await page.route('https://preview.invalid/', route => route.fulfill({contentType:'text/html', body:'<!doctype html>'}));
  await page.goto('https://preview.invalid/');
  const fixture = px => `<!doctype html><style>html{color:#333}body{margin:0} main {height:880px}
    button{width:100%;height:40px;} footer{padding:0 10px ${px}px}
    @media(max-width:380px){footer{color:blue}}</style>
    <main><h1>合成网页</h1><p>正文</p></main>
    <footer><button id="accept" onclick="alert('no')">确认报名</button></footer>
    <script>location.href='https://blocked.invalid/'</script><img src="https://blocked.invalid/bad.png">`;
  const srcDoc = await page.evaluate(`(() => {const __name = fn => fn;
    ${staticTemplate}
    ${comparisonPage}
    return comparisonPage(${JSON.stringify(fixture(12))},${JSON.stringify(fixture(34))});
  })()`);
  await page.setContent(`<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'none'; base-uri 'none'; object-src 'none'; frame-src friend-widget://local/card; font-src 'self' data:">
    <iframe title="compare" sandbox="" referrerpolicy="no-referrer" width="414" height="600"></iframe>`);
  await page.locator('iframe').evaluate((el, html) => el.srcdoc=html, srcDoc);
  const frame = page.frameLocator('iframe');
  const stage = frame.locator('.fr-stage');
  await stage.waitFor({timeout:3000});
  const position = () => stage.evaluate(s => [s.scrollTop, s.ownerDocument.defaultView.innerWidth]);
  await stage.evaluate(el => el.scrollTop = 10000);
  const initial = await position();
  assert.ok(initial[0] > 200);
  assert.equal(initial[1], 414);
  await frame.locator('.fr-view-1 button [data-fr-hit]').click({timeout:3000});
  for (const [version, label, padding] of [[1,'修改后','34px'],[0,'修改前','12px'],[1,'修改后','34px']]) {
    await frame.getByText(label,{exact:true}).click({timeout:3000});
    assert.deepEqual(await position(), initial);
    const visible = frame.locator('.fr-view-' + version);
    assert.equal(await visible.locator('footer').evaluate(el=>getComputedStyle(el).paddingBottom), padding);
    assert.equal(await visible.locator('button').evaluate(el=>getComputedStyle(el).outlineStyle), 'dashed');
    assert.equal(await visible.locator('button').evaluate(el=>getComputedStyle(el).outlineWidth), '2px');
  }
  assert.equal(await frame.locator('script,iframe,img[src],[onclick]').count(),0);
  assert.deepEqual(requests,[]);
  console.log('Verified isolated static comparison, shared scroll and selection at', initial);
} finally {
  await browser.close();
}
