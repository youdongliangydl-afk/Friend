import { randomUUID } from 'node:crypto';
import { joinText } from './sensevoice';

export type EndpointEvent =
  | {type:'level'; level:number}
  | {type:'speech'} | {type:'silence'}
  | {type:'partial'; text:string}
  | {type:'final'; id:string; text:string};

type Models = { speech(samples: Float32Array): boolean; decode(samples: Float32Array): string };
const frameSamples = 512; // Silero, 32 ms at 16 kHz
const lead = 12; // keep the beginning while VAD establishes confidence
const endFrames = 44; // 1.408 s in addition to Silero's release interval
const windowFrames = 560; // bound decoder memory without submitting half a thought

/** PCM byte alignment is independent of OS pipe reads. All timings are in
 * samples, so delayed worker scheduling cannot create artificial pauses. */
export class SpeechEndpoint {
  private readonly frame = Buffer.alloc(frameSamples * 2);
  private readonly samples = new Float32Array(windowFrames * frameSamples);
  private readonly recent: Float32Array[] = [];
  private bytes = 0;
  private size = 0;
  private quiet = 0;
  private meter = 0;
  private lastDecode = 0;
  private lastText = '';
  private prefix = '';
  private ended = false;

  constructor(private readonly models: Models, private readonly emit: (event: EndpointEvent) => void) {}

  accept(bytes: Buffer) {
    if (this.ended) return;
    for (let start = 0; start < bytes.length;) {
      const count = bytes.copy(this.frame, this.bytes, start, start + this.frame.length - this.bytes);
      start += count;
      this.bytes += count;
      if (this.bytes === this.frame.length) {
        this.process();
        this.bytes = 0;
      }
    }
  }

  private process() {
    const frame = new Float32Array(frameSamples);
    let power = 0;
    for (let i = 0; i < frame.length; i++) {
      const value = this.frame.readInt16LE(2*i) / 32768;
      frame[i] = value;
      power += value*value;
    }
    if (++this.meter % 3 === 0) {
      this.emit({ type:'level', level: Math.min(1, Math.sqrt(power/frameSamples)*6) });
    }
    const voice = this.models.speech(frame);
    if (!this.size && !this.prefix) {
      if (!voice) {
        if (this.recent.length === lead) this.recent.shift()?.fill(0);
        this.recent.push(frame);
        return;
      }
      this.emit({type:'speech'});
      for (const block of this.recent) {
        this.samples.set(block, this.size);
        this.size += block.length;
        block.fill(0);
      }
      this.recent.length = 0;
    }
    this.samples.set(frame,this.size);
    this.size += frameSamples;
    this.quiet = voice ? 0 : this.quiet + 1;
    if (this.quiet >= endFrames) {
      this.commit();
      return;
    }
    if (this.size >= this.samples.length) {
      this.prefix = this.text();
      this.samples.fill(0);
      this.size = this.lastDecode = 0;
      // A bounded failure is safer than turning a long monologue into commands.
      if (!this.prefix || this.prefix.length > 6000) throw Error('语音过长或未听清，请分句重试。');
      this.partial(this.prefix);
    } else if ((this.quiet === 6 && this.size - this.lastDecode >= 8 * frameSamples) ||
               (voice && this.size - this.lastDecode >= (this.lastDecode ? 36 : 26) * frameSamples)) {
      this.lastDecode = this.size;
      this.partial(this.text());
    }
  }

  private text() {
    // Keep context after the last word without decoding long trailing silence.
    const end = this.size - Math.max(0,this.quiet - 6) * frameSamples;
    return end > 0 ? joinText(this.prefix,this.models.decode(this.samples.subarray(0,end))) : this.prefix;
  }

  private partial(text: string) {
    if (!text || text === this.lastText) return;
    this.lastText = text;
    this.emit({type:'partial',text});
  }

  private commit() {
    const text = this.text().trim();
    this.size = this.quiet = this.lastDecode = 0;
    this.lastText = this.prefix = '';
    this.samples.fill(0);
    if (/[\p{L}\p{N}]/u.test(text)) this.emit({type:'final',id:randomUUID(),text});
    else this.emit({type:'silence'});
  }

  /** Called only on deliberate EOF. Disconnects kill the worker instead. */
  finish() {
    if (this.ended) return;
    this.ended = true;
    if (this.bytes % 2) throw Error('音频数据不完整。');
    if (this.bytes) {
      this.frame.fill(0,this.bytes);
      this.process();
    }
    this.frame.fill(0);
    for (let i=0;i<6;i++) this.process();
    if (this.size || this.prefix) this.commit();
    this.recent.forEach(frame => frame.fill(0));
    this.recent.length = 0;
  }
}
