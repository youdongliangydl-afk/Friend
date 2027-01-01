import assert from 'node:assert/strict';
import test from 'node:test';
import { SpeechEndpoint, type EndpointEvent } from '../src/pi/continuous-audio-endpoint';

function fixture() {
  const events: EndpointEvent[]=[];
  const endpoint=new SpeechEndpoint({
    speech: samples=>samples[0]>0.01,
    decode(samples) {
      // Resolve each distinct non-silent section, including one ending at EOF.
      const heard:number[]=[];
      for (let i=0;i<samples.length;i+=512) {
        const id=Math.round(samples[i]*32);
        if (id && heard.at(-1)!==id) heard.push(id);
      }
      return heard.join(' ');
    },
  },e=>events.push(e));
  function push(id:number,count:number,playbackId?:number,endMs=Date.now()) {
    const b=Buffer.alloc(count*1024);
    for(let i=0;i<b.length;i+=2) b.writeInt16LE(id*1024,i);
    if (playbackId !== undefined) {
      for (let start=0;start<b.length;start+=8192) {
        const pcm=b.subarray(start,start+8192);
        const header=Buffer.alloc(16);
        header.writeUInt32LE(pcm.length);
        header.writeUInt32LE(playbackId,4);
        header.writeDoubleLE(endMs,8);
        const packet=Buffer.concat([header,pcm]);
        endpoint.acceptFramed(packet.subarray(0,3));
        endpoint.acceptFramed(packet.subarray(3,513));
        endpoint.acceptFramed(packet.subarray(513));
      }
      return;
    }
    // Pipe reads need not align with samples or detector frames.
    endpoint.accept(b.subarray(0,1));
    endpoint.accept(b.subarray(1,1301));
    endpoint.accept(b.subarray(1301));
  }
  return {events,push,endpoint,finals:()=>events.filter(e=>e.type==='final')};
}

test('a 1.216 s pause and a spoken change yield temporary captions, then just one stable utterance',()=>{
  const f=fixture();
  f.push(0,60);f.push(1,32);f.push(0,38);
  assert.equal(f.finals().length,0);
  assert.ok(f.events.some(e=>e.type==='partial'&&e.text==='1'));
  f.push(2,40);f.push(0,55);
  assert.equal(f.events.filter(e=>e.type==='speech').length,1);
  assert.equal(f.finals().length,1);
  assert.equal(f.finals()[0].text,'1 2');
  f.endpoint.finish();
  assert.equal(f.finals().length,1);
});

test('metering cannot trigger text. Final valid speech drains only once, even without trailing silence',()=>{
  const f=fixture();
  f.push(0,80);
  assert.ok(f.events.length>0 && f.events.every(e=>e.type==='level'&&e.level===0));
  f.push(1,46);f.push(0,55);f.push(2,15);
  assert.equal(f.finals().length,1);
  f.endpoint.finish();f.endpoint.finish();f.push(3,100);
  assert.deepEqual(f.finals().map(e=>e.text),['1','2']);
  assert.notEqual(f.finals()[0].id,f.finals()[1].id);
});

test('a rolling recognition window never dispatches a partial command',()=>{
  const f=fixture();
  f.push(1,560);f.push(2,80);
  assert.equal(f.finals().length,0);
  f.endpoint.finish();
  assert.deepEqual(f.finals().map(e=>e.text),['1 2']);
});

test('broken sample at shutdown cannot confirm even a previously transcribed draft',()=>{
  const f=fixture();f.push(1,30);
  f.endpoint.accept(Buffer.of(1));
  assert.throws(()=>f.endpoint.finish(),/完整/u);
  assert.equal(f.finals().length,0);
});

test('approval provenance follows a complete decoder utterance through split packet reads',()=>{
  const f=fixture(),endMs=Date.now();
  f.push(0,14,6,endMs);f.push(1,28,6,endMs);f.push(0,55,6,endMs);
  assert.equal(f.finals().length,1);
  assert.deepEqual(f.finals()[0].capture,{playbackId:6,endMs});
});

test('external output, readout replacement, stale PCM and deliberate EOF preserve dictation without approval provenance',()=>{
  for (const [reason,head,speech,tail,stale,drain] of [
    ['output overlaps lead',0,4,4,false,false],
    ['output overlaps voice',4,0,4,false,false],
    ['output overlaps tail',4,4,0,false,false],
    ['readout replaced',4,4,5,false,false],
    ['old buffer',4,4,4,true,false],
    ['hang-up before ordinary endpoint',4,4,4,false,true],
  ] as const) {
    const f=fixture();
    f.push(0,14,head);
    f.push(1,28,speech,Date.now()-(stale?10_000:0));
    if (drain) f.endpoint.finish();
    else f.push(0,55,tail);
    assert.deepEqual(f.finals().map(event=>[event.text,event.capture]),[['1',undefined]],reason);
  }
});

test('framed capture rejects a truncated or invalid native packet',()=>{
  const truncated=fixture();
  truncated.endpoint.acceptFramed(Buffer.of(2,0));
  assert.throws(()=>truncated.endpoint.finish(),/完整/u);
  const bad=Buffer.alloc(16);
  bad.writeUInt32LE(1);
  assert.throws(()=>fixture().endpoint.acceptFramed(bad),/格式/u);
});
