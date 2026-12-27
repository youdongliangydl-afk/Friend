// Additive read-back for existing Personal scenarios. No interpolation
// from approval mocks: every coordinate, label and count comes from the UI.
export async function measurePersonal(q, frame) {
  const data = await q.page.evaluate(frame => {
    const visible = sel => [...document.querySelectorAll(sel)].filter(el => el.getClientRects().length);
    const bounds = (el) => {
      const {x,y,width,height}=el.getBoundingClientRect();
      return {x,y,width,height,font:getComputedStyle(el).fontSize,overflow:el.scrollWidth-el.clientWidth};
    };
    const selectors = frame.startsWith('P04') ?
      ['.pa-verification','.pa-verification summary','.pa-materials > summary','.pa-materials .fr-body','.pa-review-row'] :
      ['.pa-detail','.pa-detail .pa-files','.pa-detail .pa-edition','.pa-detail .pa-report','.pa-detail .pa-file','.pi-composer'];
    const rail = visible('.pa-detail')[0], name=rail?.querySelector('.pa-file__name')?.innerText;
    const count = name ? rail.innerText.split(name).length-1 : undefined;
    const review = new Set([...visible('.pa-verification summary'),...visible('.pa-materials > summary')]);
    const {appearanceStyle,appearancePeriod}=document.documentElement.dataset;
    return {width:innerWidth,height:innerHeight,appearanceStyle,appearancePeriod,
      elements:Object.fromEntries(selectors.map(sel=>[sel,visible(sel).map(bounds)])),
      fileOccurrences:count,reviewEntrances:review.size,
      bodies:visible('.pa-materials [data-delivery-body]').length,
      title:visible('.pa-verification .pa-conclusion')[0]?.innerText};
  },frame);
  q.save(frame,data);
  if(process.argv.includes('--baseline'))return;
  if(frame==='P04-summary')q.check('P04 一处展开入口和完整结论',data.reviewEntrances===1&&!!data.title,data);
  if(frame==='P04-open')q.check('P04 一次展开两份材料',data.reviewEntrances===1&&data.bodies===2,data);
  if(frame==='P05-detail'){
    q.check('P05 同一文件名只显示一次，仍有文件和原报告',data.fileOccurrences===1&&
      data.elements['.pa-detail .pa-file'].length===1&&data.elements['.pa-detail .pa-report'].length===1,data);
    const details=q.page.locator('.pa-detail .pa-edition details').first();
    const draft=await q.input().inputValue();
    await details.locator('summary').click();
    await q.shot('P05-open');
    q.check('P05 展开原摘要不会改草稿',!!(await details.locator('p').innerText())&&await q.input().inputValue()===draft);
    await details.locator('summary').click();
  }
}
