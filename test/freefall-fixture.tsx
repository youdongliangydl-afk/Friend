// A component fixture. Never load it into an application window.
import { useState } from 'react';
import { FreefallControls, FreefallMessageSlot, FreefallSessionDock } from '../src/pi/renderer/FreefallControls';
import { VoiceBar, type CallModel } from '../src/pi/renderer/PersonalVoice';
import type { FreefallActivity, MacSettingAction } from '../src/pi/doro-mac-types';
import type { Message } from '../src/pi/shared';

type Scene = 'Q103' | 'Q104' | 'Q105' | 'Q106' | 'Q107';
type Log = (event:string) => void;
let isolated: object | undefined;
export function installFreefallFixture(onEvent: Log) {
  if ('friendPi' in window) throw Error('Use an empty, isolated component page without a preload.');
  isolated = Object.freeze({
    doroMac: async (a: MacSettingAction) => {
      if (a.ownerId !== 'demo' || !a.token?.startsWith('fixture-')) throw Error('Unexpected request');
      if (a.action === 'freefallAllow') onEvent(a.allowSimilar ? 'allow-session' : 'allow-once');
      else if (a.action === 'freefallStop') onEvent('stop');
      else if (a.action === 'freefallRevoke') onEvent('revoke');
      else throw Error('Unexpected control action');
      return {};
    },
  });
  Object.defineProperty(window, 'friendPi', { value: isolated });
}

const note: Message = { role:'user', text:'核对本次操作', id:'original', at:1 };
const lines = Array.from({length:80}, (_,i) => '第' + (i+1) + '项核对当天的活动场地和材料清单').join('、');
const input = ('晨会纪要开头' + lines).slice(0, 792) + '末尾核对晨会场地';

export function FreefallFixture({ scene, onEvent }: { scene: Scene; onEvent: Log }) {
  if (!isolated || window.friendPi !== isolated) throw Error('Install the isolated bridge first.');
  const [focus, setFocus] = useState(scene === 'Q104');
  const [muted, mute] = useState(scene === 'Q106');
  const [ended, end] = useState(false);
  const rechecked = scene === 'Q106';
  const partial = scene === 'Q105';
  const spoken = scene !== 'Q107';
  const mode = ended ? 'ended' : muted ? 'muted' : partial ? 'transcribing' : 'waiting';
  const call = {
    active:spoken && !ended, focus, seconds:3, level:{current:.28},
    state:spoken ? {mode, label:ended ? '通话已结束' : muted ? '已静音' : partial ? '正在听你说' : '已听到你的请求',
      subtitle:partial ? '我来接手。' : ''} : undefined,
    call:async (op:string) => {
      if (op === 'mute' || op === 'resume') mute(op === 'mute');
      if (op === 'finish') { end(true); setFocus(false); }
      onEvent(op);
      return {};
    },
    setFocus, revealChat:()=>setFocus(false), dismiss:()=>onEvent('dismiss'),
  } as unknown as CallModel;
  const activity:FreefallActivity = {
    app:rechecked ? 'Safari' : '文本编辑', title:rechecked ? '活动日历' : '周一安排.txt',
    bundle:rechecked ? 'demo.calendar' : 'demo.writer', entryId:note.id,
    phase:partial ? 'active' : 'confirm', token:'fixture-'+scene, voice:spoken, rechecked,
    similarAction:rechecked ? '滚动' : '输入文字', action:rechecked ? '向下滚动一页' : '输入一行',
    input:rechecked ? undefined : spoken ? '明日备忘' : input,
  };
  return <div className="pi-manager-chat" data-freefall-example={scene}
    style={{display:'flex',flexDirection:'column',minWidth:0,height:'100%',position:'relative'}}>
    {partial && <FreefallSessionDock ownerId="demo"
      grant={{app:activity.app,title:activity.title,token:'fixture-session',actions:['输入文字']}}/>}
    <FreefallControls ownerId="demo" activity={activity} call={call} messages={[note]}/>
    <div className="pi-chat-scroll" style={{minHeight:0,flex:1,overflow:'auto',padding:0}}>
      {scene === 'Q103' && <div style={{height:'105%'}}/>}
      <div style={{paddingTop:16}}><FreefallMessageSlot message={note}/></div>
    </div>
    <VoiceBar call={call}/>
  </div>;
}
