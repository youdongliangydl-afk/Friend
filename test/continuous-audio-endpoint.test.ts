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
  function push(id:number,count:number) {
    const b=Buffer.alloc(count*1024);
    for(let i=0;i<b.length;i+=2) b.writeInt16LE(id*1024,i);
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
