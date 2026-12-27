import assert from 'node:assert/strict';

// Used only against a throw-away copy of the generated main entry, before
// launch. This transform is deliberately not imported by any product module.
export function instrumentVoice(source) {
  let main=source;
  function once(from,to) {
    assert.equal(main.split(from).length,2,'expected exactly one: '+from);
    main=main.replace(from,to);
  }
  const factories=/new ContinuousAudio\((\w+)\)/g;
  assert.equal([...main.matchAll(factories)].length,2,'Work and Personal must BOTH use the isolated device');
  main=main.replace(factories,(_,callback)=>'globalThis.voiceFixture.open('+callback+')');
  once('var doroVoice = new DoroVoiceService();',`
if(process.env.FRIEND_ISOLATED_TEST!=='1'||!process.argv.includes('--friend-hidden-test')||
   !process.env.FRIEND_PI_DATA_DIR||!process.env.HOME||
   require('node:path').dirname(process.env.HOME)!==require('node:path').dirname(process.env.FRIEND_PI_DATA_DIR)||
   require('node:path').basename(process.env.HOME)!=='home')
  throw Error('Requires isolated hidden profile with sibling home');
var doroVoice = new DoroVoiceService();
doroVoice.change=async()=>{throw Error('No microphone permitted in this fixture')};
globalThis.voiceFixture={
  count:0,closed:0,stops:0,tts:[],events:[],devices:[],deny:false,
  open(callback){
    const f=this;
    let speaking=false,closed=false;
    const d={
      id:++f.count,tail:null,
      async start(){if(f.deny)throw Object.assign(Error('合成设备权限已拒绝'),{code:'permission'})},
      close(){if(!closed)f.closed++;closed=true;speaking=false},
      mute(){this.stopSpeaking()},
      async resume(){},
      async finish(){this.stopSpeaking();if(this.tail)this.offer(this.tail);this.close()},
      stopSpeaking(){if(speaking){speaking=false;f.stops++;callback({type:'speaking',active:false})}},
      speak(text){if(!closed){f.tts.push(text);speaking=true;callback({type:'speaking',active:true})}},
      // Deliberately deliver a requested stale callback too. The real
      // service, not this fixture, must filter stale generations.
      offer(event){if(event.type==='speech')this.stopSpeaking();f.events.push({device:this.id,type:event.type});callback(event)},
    };
    f.device=d;f.devices.push(d);f.offer=e=>d.offer(e);return d;
  },
};
`);
  once('function audioVisible() {\n  return !closing && !quitWait && !screenLocked && !!win && !win.isDestroyed() && !win.webContents.isDestroyed() && win.isVisible() && !win.isMinimized();',
    'function audioVisible() {\n  return !closing && !quitWait && !screenLocked && !!win && !win.isDestroyed() && !win.webContents.isDestroyed() && !win.isVisible() && !win.isMinimized();');
  once('available: () => audioVisible() && !!win?.isFocused() && !calls.active && !doroVoice.active,',
    'available: () => audioVisible() && !win?.isVisible() && !calls.active && !doroVoice.active,');
  once('win.isVisible() && !win.isMinimized() && !!coordinator && coordinator.assistantEnabled && owner === coordinator.manager.id',
    '!win.isVisible() && !win.isMinimized() && !!coordinator && coordinator.assistantEnabled && owner === coordinator.manager.id');
  once('startAllowed: () => !!win?.isFocused(),','startAllowed: () => !win?.isVisible(),');
  assert.equal([...main.matchAll(/globalThis\.voiceFixture\.open\(/g)].length,2);
  assert.ok(!main.includes('new ContinuousAudio('));
  return main;
}
