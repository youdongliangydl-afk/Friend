import type { ChildProcessWithoutNullStreams as Child } from 'node:child_process';
import type { Readable } from 'node:stream';
import type { EndpointEvent } from './continuous-audio-endpoint';
import { openContinuousVoice, openVoiceDecoder } from './doro-native';

export type ContinuousAudioEvent =
  | Exclude<EndpointEvent,{type:'final'}>
  | { type: 'final'; id: string; text: string; approvalSafe?: boolean }
  | { type: 'speaking'; active: boolean; completed?: boolean }
  | { type: 'error'; message: string }
  | { type: 'ended' };

/** Inject process boundaries in offline tests only. No device selector, file
 * input, command line or executable path is accepted from a renderer. */
export interface AudioProcesses {
  openDecoder(): Child;
  openDevice(): Child;
}

const local: AudioProcesses = {
  openDecoder: () => openVoiceDecoder(true),
  openDevice: openContinuousVoice,
};

type Failure = 'device' | 'permission' | 'assets';
const reasons = {
  permission: '没有获得麦克风权限。',
  assets: '请检查本机语音模型与词表。',
  device: '音频设备或本机识别已断开，请重新开始。',
};
const failure = (code:Failure) => Object.assign(Error(reasons[code]),{code});

function lines(stream: Readable, line: (value:string)=>void, overflow:()=>void) {
  let pending = '';
  stream.setEncoding('utf8');
  stream.on('data',(chunk:string)=>{
    pending += chunk;
    let split: number;
    while ((split = pending.indexOf('\n')) >= 0) {
      if (split > 48_000) return overflow();
      const value = pending.slice(0,split).trim();
      pending = pending.slice(split+1);
      if (value) line(value);
    }
    if (pending.length > 48_000) overflow();
  });
}

function destroy(child?:Child) {
  if (!child) return;
  child.stdin.destroy();
  child.stdout.destroy();
  child.stderr.destroy();
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
}

function normalize(text:string) {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
}

/** VoiceProcessingIO is the primary acoustic canceller. During actual
 * playback and its short decay, veto a residual transcription of that audio.
 * Do not trim a partly matching sentence into a new command. */
function residual(text:string, reference:string) {
  if (!reference) return false;
  const input = normalize(text);
  if (!input) return true;
  if (reference.includes(input)) return true;
  // Approximate substring matching handles homophones and words dropped by
  // ASR. A short unrelated interruption must not match on a word or two.
  const allowance = Math.min(12,Math.floor(input.length/5));
  if (input.length < 7 || input.length > reference.length + allowance) return false;
  let prev = new Uint16Array(reference.length + 1);
  let next = new Uint16Array(reference.length + 1);
  for (let i=1; i<=input.length; i++) {
    next[0]=i;
    let best=i;
    for (let j=1; j<=reference.length; j++) {
      const substitution=prev[j-1]+Number(input[i-1]!==reference[j-1]);
      next[j]=Math.min(substitution,prev[j]+1,next[j-1]+1);
      best=Math.min(best,next[j]);
    }
    if (best>allowance) return false;
    [prev,next]=[next,prev];
  }
  return true;
}

type Call = {
  decoder: Child;
  mic?: Child;
  state: 'loading' | 'opening' | 'live' | 'draining';
  ready: () => void;
  reject: (error:Error) => void;
  timer?: NodeJS.Timeout;
  ending?: { promise:Promise<void>; resolve:()=>void };
  captionsOnly?: boolean;
  permissionDenied?: boolean;
  micClosed?: boolean;
  speech?: boolean;
  playback?: { id: number; reference: string; timer: NodeJS.Timeout; active: boolean; approval: boolean };
  approvalPlayback?: { id: number; reference: string };
  decay?: { reference:string; until:number };
  echo?: string;
};

/** One instance per explicit call. Each resume gets fresh microphone,
 * converter, detector and ASR state. Late pipe events cannot cross calls. */
export class ContinuousAudio {
  private call?: Call;
  private closed = false;
  private muted = false;
  private sequence = 0;

  constructor(private readonly emit: (event:ContinuousAudioEvent)=>void,
              private readonly processes: AudioProcesses = local) {}

  start(): Promise<void> {
    if (this.call || this.closed || this.muted) return Promise.reject(failure('device'));
    return new Promise<void>((resolve,reject) => {
      let decoder:Child;
      try { decoder = this.processes.openDecoder(); }
      catch { reject(failure('assets')); return; }
      const call:Call = {decoder,state:'loading',ready:resolve,reject};
      this.call = call;
      const broken = () => this.fail(call,call.state === 'loading' ? 'assets' : 'device');
      this.deadline(call,45_000);
      decoder.on('error',broken);
      decoder.stdin.on('error',broken);
      decoder.stdout.on('error',broken);
      decoder.stderr.on('error',broken);
      decoder.stderr.resume(); // Discard native diagnostics, never log speech.
      lines(decoder.stdout, value => this.read(call,value),broken);
      decoder.once('close',broken);
    });
  }

  private deadline(call:Call, delay:number) {
    clearTimeout(call.timer);
    call.timer = setTimeout(() => this.fail(call,call.state==='loading' ? 'assets' : 'device'),delay);
    call.timer.unref();
  }

  private open(call:Call) {
    if (call.state!=='loading') return;
    call.state='opening';
    this.deadline(call,65_000);
    let mic:Child;
    try { mic = call.mic = this.processes.openDevice(); }
    catch { this.fail(call,'device');return; }
    const broken = () => this.fail(call,call.permissionDenied ? 'permission' : 'device');
    mic.on('error',broken);
    mic.stdin.on('error',broken);
    mic.stdout.on('error',broken);
    mic.stderr.on('error',broken);
    lines(mic.stderr,value=>{
      if (call!==this.call) return;
      if (/未获得麦克风权限|等待权限超时/u.test(value)) call.permissionDenied=true;
      if (call.state==='opening' && (value==='friend:ready' || value==='friend:ready:captions')) {
        call.captionsOnly=value.endsWith(':captions');
        call.state='live';
        this.deadline(call,8_000);
        call.ready();
        return;
      }
      const marker=/^friend:(speaking|spoken|playback-failed):(\d+)$/u.exec(value);
      if (!marker || call.state!=='live' || !call.playback || call.playback.id!==Number(marker[2])) return;
      if (marker[1]!=='speaking') this.endPlayback(call,marker[1]==='spoken' && call.playback.active ? 'completed' : 'failed');
      else if (!call.playback.active) {
        call.playback.active=true;
        this.emit({type:'speaking',active:true});
      }
    },broken);
    // Keep EOF private to the service. A device crash must never be seen as
    // an intentional hang-up that submits a truncated command.
    mic.stdout.pipe(call.decoder.stdin,{end:false});
    mic.once('close',code=>{
      if (call!==this.call) return;
      if (code===0 && call.state==='draining') {
        call.micClosed=true;
        call.decoder.stdin.end();
      } else if (code===0 && call.state==='live') {
        this.release();
        this.emit({type:'ended'});
      } else broken();
    });
  }

  private read(call:Call, line:string) {
    if (call!==this.call) return;
    let event: EndpointEvent | {type:'ready'} | {type:'end'} | {type:'error';code:Failure};
    try { event=JSON.parse(line); }
    catch { this.fail(call,'device'); return; }
    if (!event || typeof event!=='object') return this.fail(call,'device');
    if (event.type==='ready') return this.open(call);
    if (event.type==='error') return this.fail(call,event.code==='assets' ? 'assets' : 'device');
    if (event.type==='end') {
      if (!call.micClosed || call.state!=='draining') return this.fail(call,'device');
      this.release();
      return;
    }
    if (call.state!=='live' && call.state!=='draining') return;
    const live = call.state==='live';
    if (event.type==='level') {
      // The decoder meters the stream even during complete silence. This
      // watchdog covers a stalled capture device and a stalled recognizer.
      if (live && Number.isFinite(event.level)) {
        this.deadline(call,8_000);
        this.emit({type:'level',level: Math.min(1,Math.max(0,event.level))});
      }
      return;
    }
    if (event.type==='speech') {
      call.speech=true;
      call.echo = call.playback?.active ? call.playback.reference :
        call.decay && call.decay.until >= performance.now() ? call.decay.reference : undefined;
      if (live) {
        if (call.playback) this.endPlayback(call,'interrupted');
        if (call===this.call) this.emit({type:'speech'});
      }
      return;
    }
    if (!call.speech) return;
    if (event.type==='partial') {
      if (live && typeof event.text==='string' && !residual(event.text,call.echo ?? ''))
        this.emit({type:'partial',text:event.text});
      return;
    }
    call.speech=false;
    const reference=call.echo;
    call.echo=undefined;
    if (event.type==='final' && typeof event.id==='string' && event.id && typeof event.text==='string' &&
        event.text.trim() && !residual(event.text,reference ?? '')) {
      const capture = event.capture;
      const age = Date.now() - (capture?.endMs ?? 0);
      const approval = call.approvalPlayback;
      const approvalSafe = live && !call.playback && !reference && capture && approval &&
        capture.playbackId === approval.id && age >= -50 && age <= 2_000 && !residual(event.text,approval.reference);
      this.emit({type:'final',id:event.id,text:event.text,...(approvalSafe && {approvalSafe:true})});
    } else if (live) this.emit({type:'silence'});
  }

  speak(text:string,approval = false):void {
    const call=this.call;
    if (!call?.mic || call.state!=='live' || call.speech || !text.trim()) return;
    this.stopSpeaking();
    if (this.call!==call) return;
    if (call.captionsOnly || text.length>1800 || text.includes('\0')) {
      this.emit({type:'speaking',active:false,completed:false});
      return;
    }
    const id=++this.sequence;
    const timer=setTimeout(()=>{
      if (this.call===call && call.playback?.id===id) this.stopSpeaking();
    },Math.min(180_000,10_000+text.length*600));
    timer.unref();
    call.playback={id,reference:normalize(text),timer,active:false,approval};
    // Text travels only over the child's private pipe, never in process argv.
    call.mic.stdin.write('speak '+id+' '+Buffer.from(text,'utf8').toString('base64')+(approval?' approval':'')+'\n');
  }

  private endPlayback(call:Call,outcome:'completed'|'failed'|'interrupted') {
    const playing=call.playback;
    if (!playing) return;
    clearTimeout(playing.timer);
    call.playback=undefined;
    if (playing.active) call.decay={reference:playing.reference,until:performance.now()+650};
    const completed = outcome==='completed';
    call.approvalPlayback = completed && playing.approval ? {id:playing.id,reference:playing.reference} : undefined;
    if (outcome==='interrupted' && call.mic?.stdin.writable) call.mic.stdin.write('silence\n');
    if (call.state==='live') this.emit({type:'speaking',active:false,completed});
  }

  stopSpeaking():void {
    if (!this.call) return;
    if (this.call.approvalPlayback !== undefined && this.call.mic?.stdin.writable) this.call.mic.stdin.write('silence\n');
    this.call.approvalPlayback=undefined;
    this.endPlayback(this.call,'interrupted');
  }

  private fail(call:Call,code:Failure) {
    if (this.call!==call) return;
    const live=call.state==='live';
    this.release(failure(code));
    if (live) this.emit({type:'error',message:reasons[code]});
  }

  private release(error?:Error) {
    const call=this.call;
    if (!call) return;
    this.call=undefined;
    clearTimeout(call.timer);
    clearTimeout(call.playback?.timer);
    const wasPlaying = call.state==='live' && !!call.playback;
    call.playback=call.echo=call.decay=undefined;
    call.mic?.stdout.unpipe(call.decoder.stdin);
    destroy(call.mic);
    destroy(call.decoder);
    if (call.state==='loading' || call.state==='opening') call.reject(error ?? failure('device'));
    call.ending?.resolve();
    if (wasPlaying) this.emit({type:'speaking',active:false,completed:false});
  }

  mute():void {
    if (this.closed) return;
    this.muted=true;
    this.release();
  }

  resume():Promise<void> {
    if (!this.muted || this.closed) return Promise.reject(failure('device'));
    this.muted=false;
    return this.start().catch(error=>{ this.muted=true; throw error; });
  }

  close():void {
    this.closed=true;
    this.release();
  }

  finish():Promise<void> {
    const call=this.call;
    if (call?.ending) return call.ending.promise;
    if (!call || call.state!=='live' || !call.mic) {
      this.close();
      return Promise.resolve();
    }
    this.closed=true;
    const wasPlaying = !!call.playback;
    call.state='draining';
    this.endPlayback(call,'interrupted');
    call.approvalPlayback=undefined;
    let resolve!:()=>void;
    const promise=new Promise<void>(done=>{resolve=done;});
    call.ending={promise,resolve};
    this.deadline(call,8_000);
    // Native stop halts the graph before flushing its last converter frames.
    // A jammed device gets a shorter deadline than a draining decoder.
    const deviceDeadline=setTimeout(()=>{
      if (this.call===call && !call.micClosed) this.fail(call,'device');
    },1_200);
    deviceDeadline.unref();
    void promise.then(()=>clearTimeout(deviceDeadline));
    call.mic.stdin.write('stop\n');
    if (wasPlaying) this.emit({type:'speaking',active:false,completed:false});
    return promise;
  }
}
