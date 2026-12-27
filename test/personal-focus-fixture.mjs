// Only for an isolated, hidden Electron test COPY. Preserve all session,
// ownership, scope and busy checks. Never fall through to an audio device.
import assert from 'node:assert/strict';
export function injectTestAudio(main) {
  const patch = (needle, replacement) => {
    assert.equal(main.split(needle).length, 2, needle);
    main = main.replace(needle, replacement);
  };
  const hook = 'var calls = new PersonalVoiceService({';
  patch(hook, `
if (process.env.FRIEND_ISOLATED_TEST !== '1' || !process.argv.includes('--friend-hidden-test'))
  throw Error('isolated test only');
globalThis.voiceFixture = {tts:[], count:0, stops:0, closed:0};
doroVoice.change = async () => { throw Error('dictation not available') };
${hook}`);
  const allowed = 'win.isVisible() && !win.isMinimized() && !!coordinator && coordinator.assistantEnabled && owner === coordinator.manager.id';
  patch(allowed, allowed.replace('win.isVisible()', '!win.isVisible()'));
  patch('startAllowed: () => !!win?.isFocused()', 'startAllowed: () => !win?.isVisible()');
  const personal = main.match(/return new ContinuousAudio\((\w+)\);/);
  assert.ok(personal, 'Personal device not found');
  const emit = personal[1];
  patch(personal[0], `
const mock = globalThis.voiceFixture;
mock.count++;
let playing = false;
const device = {
 start: async () => {},
 close(){ playing=false; mock.closed++ },
 finish: async () => {}, mute(){ this.stopSpeaking() }, resume: async () => {},
 stopSpeaking(){ if(playing){mock.stops++; playing=false; ${emit}({type:'speaking',active:false})} },
 speak(text){mock.tts.push(text); playing=true; ${emit}({type:'speaking',active:true})}
};
mock.offer = e => { if(e.type==='speech')device.stopSpeaking(); ${emit}(e) };
return mock.device = device;`);
  // Work has its own input factory. This suite intentionally can't use it.
  main = main.replace(/device: \(\w+\) => new ContinuousAudio\(\w+\)/, 'device: () => { throw Error("No Work input in Personal replay") }');
  assert.ok(!main.includes('new ContinuousAudio('), 'unexpected voice constructor');
  return main;
}

/** Replace the sole native-window entry before it constructs or launches any
 * platform helper. All other native-window calls fail closed. */
export function injectTestWindow(main) {
  const signature = main.match(/function nativeWindow\((\w+), (\w+), (\w+), (\w+)\) \{/);
  assert.ok(signature && main.split(signature[0]).length === 2, 'missing window bridge');
  const revision = main.match(/var freefallRevision = "([a-f0-9]{40})";/);
  assert.ok(revision, 'missing revision');
  const [, action, args, signal, ready] = signature;
  return main.replace(signature[0], signature[0] + `
    if (process.env.FRIEND_ISOLATED_TEST !== '1' || !process.argv.includes('--friend-hidden-test')) throw Error('isolation required');
    return (async function testWindow(op, args, abort, ready) {
      abort.throwIfAborted();
      const s=globalThis.testDesk ??= {calls:[], active:false, sent:0};
      const revision='${revision[1]}';
      s.calls.push(op);
      if(op==='status')return {freefall:{revision,native:true,ready:true},accessibility:true,inputPosting:true,inputMonitoring:true,screenCapture:false};
      const app={name:s.name,bundleId:s.bundleId,pid:61,running:true};
      const target={pid:61,window:s.changed?'different':'synthetic-document',title:s.title,bundleId:s.bundleId};
      if(op==='apps')return {apps:[app]};
      if(op==='freefallTarget')return target;
      if(op==='focus')return app;
      if(op==='inspect'){
        if(s.protected){s.protected=false;return {freefallPrivacy:'protected',notPosted:true};}
        return {...target,app:s.name,frontmost:s.active,foregroundIdentity:true,
          bounds:{width:800,height:400},elements:[{id:'doc',label:'文稿',value:'',role:'AXTextArea'}]};
      }
      if(op==='watchInput'){
        ready?.();
        return new Promise((_,reject)=>abort.addEventListener('abort',()=>reject(Error('cancelled')),{once:true}));
      }
      if(op==='startForeground'){s.active=true;return {ok:true,prepared:true}}
      if(op==='foregroundInput'){s.sent++;throw Error('Unexpected input: synthetic target refused');}
      throw Error('Unsupported device operation '+op);
    })(${action},${args},${signal},${ready});`);
}
