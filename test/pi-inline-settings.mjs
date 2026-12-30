import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fixture,isolatedApp} from './pi-desktop-fixture.mjs';
const server=await fixture(()=>({content:'mock'}));
const client=await isolatedApp(server,process.argv[2]);
const out=resolve(process.env.FRIEND_PI_TEST_OUTPUT??'output/playwright','inline-settings');mkdirSync(out,{recursive:true});
try {
 const {page,app}=await client.launch();page.setDefaultTimeout(6000);
 await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(1280,860));
 await page.locator('.pi-product-mode button').filter({hasText:'Work'}).first().click();
 await page.getByRole('textbox',{name:'输入消息',exact:true}).waitFor();
 await page.keyboard.press('Meta+,');
 const nav=page.getByLabel('设置导航');await nav.waitFor();
 await nav.getByText('模型服务',{exact:true}).click();

 await page.getByLabel('模型请求代理',{exact:true}).waitFor();
 assert.equal(await page.getByText('数据授权',{exact:true}).count(),0);
 assert.equal(await page.getByText('高级设置',{exact:true}).count(),0);
 assert.equal(await page.getByText('显示上下文用量和缓存命中率').count(),0);
 const shot=name=>page.locator('.pi-preferences').screenshot({path:join(out,name+'.png'),scale:'css',animations:'disabled'});
 assert.equal(await page.getByText(/压缩设置|压缩模型|压缩阈值|手动压缩/).count(),0);
 await shot('model-settings');
 const more=page.locator('.model-quick-actions button').first();await more.click();await page.locator('.pi-model-detail').waitFor();await more.click();
 const search=page.getByLabel('搜索模型或供应商',{exact:true});await search.fill('none-of-the-above');await page.getByText('没有匹配的模型').waitFor();await search.fill('');
 await nav.getByText('对话与输入',{exact:true}).click();await page.locator('.pref-preview-link').waitFor();await shot('input-settings');
 await page.locator('.pref-preview-link').click();await page.getByLabel('文件预览自动换行',{exact:true}).waitFor();
 await nav.getByText('存储空间',{exact:true}).click();await page.getByText(/更新于 \d/).waitFor();assert.equal(await page.locator('.pi-storage-row').count(),5);await shot('storage-settings');
 const row=page.locator('.pi-storage-row').first();await row.click();await page.locator('.pi-storage-breakdown').waitFor();await row.click();await page.getByRole('button',{name:'重新统计'}).click();
 assert.equal(server.requests.length,0);console.log('PASS inline model settings');
}finally{await client.close();await server.close();}
