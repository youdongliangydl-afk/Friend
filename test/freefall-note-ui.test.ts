// No browser, Electron, microphone or bridge. Render the product's React elements
// and exercise the callbacks for the three independent decisions.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Children, createElement, isValidElement, type ButtonHTMLAttributes, type MouseEvent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FreefallChoices, FreefallControls, FreefallRequestRow } from '../src/pi/renderer/FreefallControls';
import { FreefallPermission } from '../src/pi/renderer/FreefallPermission';
import type { FreefallActivity } from '../src/pi/doro-mac-types';
import type { CallModel } from '../src/pi/renderer/PersonalVoice';

const request: FreefallActivity = {
  app:'文稿', title:'清单.txt', bundle:'example.writer', token:'internal-ticket', phase:'confirm',
  action:'输入一行', input:'准备打印', similarAction:'输入文字', voice:true,
};
const call = (mode:string,subtitle='') => ({ active:true, state:{ mode, subtitle } } as unknown as CallModel);
const render = (change:Partial<FreefallActivity>, phone?:CallModel) =>
  renderToStaticMarkup(createElement(FreefallControls, { ownerId:'owner', activity:{...request,...change},call:phone }));

test('Q103 the call row has just one navigation action, never approval', () => {
  let jumps = 0;
  const row = FreefallRequestRow({target:request.title!,show:()=>jumps++});
  const html = renderToStaticMarkup(row);
  assert.match(html,/待确认操作.*清单.txt.*查看请求/s);
  assert.doesNotMatch(html,/允许|已提交|取消|尚未操作/);
  assert.equal(jumps,0);
  const buttons = Children.toArray(row.props.children).filter(el=>isValidElement(el)&&el.type==='button');
  assert.equal(buttons.length,1);
  const button = buttons[0];
  assert.ok(isValidElement<ButtonHTMLAttributes<HTMLButtonElement>>(button));
  button.props.onClick!({} as MouseEvent<HTMLButtonElement>);
  assert.equal(jumps,1);
});

test('Q105 a takeover fragment keeps stop available without a grant banner or a premature receipt', () => {
  const partial = render({phase:'active',reused:true},call('transcribing','我来接手。'));
  assert.match(partial,/清单.txt.*正在操作.*立即停止/s);
  assert.doesNotMatch(partial,/本会话已允许|键鼠已交还|已按本会话授权|操作已停止<\/strong>/);
  for (const caption of ['我来接手吗？', '我不打算接手', '', '这笔是多少钱']) {
    assert.equal(render({phase:'active',reused:true},call('transcribing',caption)),partial);
  }
  assert.doesNotMatch(render({phase:'active'},call('listening','我来接手。')),/立即停止/);
  assert.doesNotMatch(render({phase:'stopping'}),/已交还|通话继续/);
  const stopped = render({phase:'stopped'},call('listening'));
  assert.match(stopped,/操作已停止.*清单.txt.*关闭/s);
  assert.doesNotMatch(stopped,/键鼠已交还|通话继续|避免重复操作/);
  const permission=renderToStaticMarkup(createElement(FreefallPermission,{ownerId:'owner',compact:true,
    grant:{token:'unused-key',app:'文稿',title:'清单.txt',actions:['输入文字']}}));
  assert.match(permission,/撤销授权/);
  assert.doesNotMatch(permission,/本会话已允许|unused-key/);
});

test('Q106 a recheck binds the window and current action, with a separate microphone decision', () => {
  const next = { rechecked:true, input:undefined, action:'向上滚动一页', similarAction:'滚动' };
  const html = render(next,call('muted'));
  assert.match(html,/重新确认.*清单.txt.*向上滚动一页.*请先关闭私密内容/s);
  assert.match(html,/到此为止.*仅允许本次.*允许后续操作.*恢复通话/s);
  assert.equal(html.match(/向上滚动一页/g)?.length,1);
  assert.doesNotMatch(render(next,call('listening')),/恢复通话|仍关闭/);
  assert.doesNotMatch(render({phase:'private',uncertain:true}),/仅允许本次|允许后续操作|恢复通话/);
});

test('Q107 a single short decision row replaces the checkbox and extra confirmation', () => {
  const input = '头'+'核对'.repeat(399)+'尾';
  const html = render({input,voice:false});
  assert.equal(Array.from(input).length,800);
  assert.ok(html.includes(input));
  assert.match(html,/本次会话.*输入文字.*取消.*仅允许本次.*允许后续操作/s);
  assert.doesNotMatch(html,/checkbox|确认允许|同一窗口同类操作|后续仅限你再次要求|需本人点按|internal-ticket|example.writer/);
  assert.equal((html.match(/pa-freefall-allow/g)??[]).length,1);
  const once = render({similarAction:undefined});
  assert.match(once,/仅允许本次/);
  assert.doesNotMatch(once,/>允许后续操作<\/button>/);
});

test('only the intended button requests session scope and pending or ambiguous requests cannot approve', () => {
  const events:string[]=[];
  const draw=(blocked=false,pending=false)=>FreefallChoices({similarAction:'滚动',pending,blocked,
    description:'scope',choose:value=>events.push(value)});
  const buttons=(result:ReturnType<typeof draw>)=>Children.toArray(result.props.children).map(el=>{
    assert.ok(isValidElement<ButtonHTMLAttributes<HTMLButtonElement>>(el));
    return el.props;
  });
  const row=buttons(draw());
  assert.deepEqual(events,[]);
  assert.deepEqual(row.map(b=>b.children),['取消','仅允许本次','允许后续操作']);
  for (const b of row) b.onClick!({} as MouseEvent<HTMLButtonElement>);
  assert.deepEqual(events,['cancel','once','session']);
  assert.deepEqual(buttons(draw(true)).map(b=>b.disabled),[false,true,true]);
  assert.deepEqual(buttons(draw(false,true)).map(b=>b.disabled),[true,true,true]);
});
