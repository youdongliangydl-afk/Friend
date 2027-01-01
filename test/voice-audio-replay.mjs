// Run explicitly with node --import tsx test/voice-audio-replay.mjs <synthetic-wav-dir>.
// Optional --synthesize creates a new directory using file-only macOS speech.
// Offline intent fixture only. No Electron, physical audio, profile discovery, model installation or tool execution.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import { ContinuousAudio } from '../src/pi/continuous-audio.ts';
import { SpeechEndpoint } from '../src/pi/continuous-audio-endpoint.ts';
import { voiceFixture } from './voice-model-fixture.ts';
import { voiceDesktopPlan } from '../src/pi/freefall-voice.ts';
import { PersonalVoiceService } from '../src/pi/personal-voice-service.ts';
import { voicePrefix } from '../src/pi/personal-voice-contract.ts';
import { openVoiceModels } from '../src/pi/sensevoice.ts';
import { voiceAssetsInstalled } from '../src/pi/voice-assets.ts';

// Mirror the public, pinned files from voice-assets.ts. getVoiceAssets can write
// into a live profile, so use only the read-only validator with an explicit root.
const assets = {
  model: { file: 'sensevoice-onnx/model.int8.onnx', size: 239233841,
    sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51' },
  tokens: { file: 'sensevoice-onnx/tokens.txt', size: 315894,
    sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc' },
  vad: { file: 'silero/silero_vad.onnx', size: 1807522,
    sha256: 'a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28' },
};
const [directory, option] = process.argv.slice(2);
assert(directory && (!option || option === '--synthesize'), '请指定合成样本目录，可选 --synthesize');
const prompts = {
  initial: '在计算器点击数字三', half: '分三组', correction: '等等，四组',
  echo: '计算器显示数字三，已核对。', interrupt: '别念了', cancel: '取消', forbid: '别点',
};
const file = key => join(directory, key + '.wav');
if (option) {
  mkdirSync(directory, {mode: 0o700});
  for (const [key, prompt] of Object.entries(prompts)) {
    execFileSync('/usr/bin/say', ['-v', 'Tingting', '-o', file(key), '--file-format=WAVE',
      '--data-format=LEI16@16000', prompt], {timeout: 90000});
  }
}

function pcm(wav) {
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt32LE(4) + 8, wav.length);
  let format;
  for (let i = 12; i + 8 <= wav.length;) {
    const id = wav.toString('ascii', i, i + 4);
    const size = wav.readUInt32LE(i + 4);
    const data = wav.subarray(i + 8, i + 8 + size);
    assert.equal(data.length, size);
    if (id === 'fmt ') format = [data.readUInt16LE(0), data.readUInt16LE(2),
      data.readUInt32LE(4), data.readUInt16LE(14)];
    if (id === 'data') {
      assert.deepEqual(format, [1, 1, 16000, 16], '需要 16kHz 单声道 16-bit PCM WAV');
      assert(size > 0 && size % 2 === 0 && size <= 32000 * 10);
      return data;
    }
    i += 8 + size + size % 2;
  }
  throw Error('缺少 PCM 音频');
}

const report = {
  revision: execFileSync('git', ['rev-parse', 'HEAD'], {encoding:'utf8'}).trim(),
  mode: 'offline synthetic audio, local ASR, simulated intent tool, recorded requests only', confidence: null,
  node: process.version, sherpa: createRequire(import.meta.url)('sherpa-onnx-node/package.json').version,
  assets, sampleRate: 16000, language: 'zh-CN', inputs: {}, cases: [],
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const samples = {};
for (const [key, prompt] of Object.entries(prompts)) {
  const wav = readFileSync(file(key));
  samples[key] = pcm(wav);
  report.inputs[key] = {prompt, wavSha256: hash(wav), durationMs: samples[key].length / 32};
}
samples.silence = Buffer.alloc(samples.initial.length);
report.inputs.silence = {pcmSha256: hash(samples.silence), durationMs: samples.silence.length / 32};
const root = join(homedir(), '.dsh/speech-to-text/sensevoice/models');
assert(await voiceAssetsInstalled(root, assets), '缺少经过验证的本机语音资源，未运行识别');
const models = openVoiceModels(Object.fromEntries(Object.entries(assets)
  .map(([key, spec]) => [key, join(root, spec.file)])));

// The microphone and child transport are in-memory streams. All partials and
// finals come from the real speech detector and decoder, never the prompts.
class Pipe extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode = null;
  signalCode = null;
  kill(signal) { this.signalCode = signal; }
  event(value) { this.stdout.write(JSON.stringify(value) + '\n'); }
}
async function replay(name, parts, simulatedIntent, playback = false) {
  const model = voiceFixture(simulatedIntent);
  const keys = {ownerId: randomUUID(), token: randomUUID()};
  const mic = new Pipe(), decoder = new Pipe();
  const events = [], turns = [], segments = [];
  let bytes = 0, audio;
  const started = performance.now();
  const log = (stage, event) => {
    if (event.type !== 'level') events.push({stage, audioMs: bytes / 32,
      elapsedMs: Math.round(performance.now() - started), ...event});
  };
  const endpoint = new SpeechEndpoint(models, event => {
    log('recognizer', event);
    decoder.event(event);
    if (event.type === 'final') decoder.event(event); // duplicate worker callback
  });
  decoder.stdin.on('data', data => endpoint.accept(data));
  mic.stdin.on('data', command => {
    const id = /^speak (\d+) /u.exec(String(command))?.[1];
    if (id) mic.stderr.write('friend:speaking:' + id + '\n');
    if (String(command) === 'silence\n') log('device', {type: 'stopPlayback'});
  });
  const voice = new PersonalVoiceService({
    allowed: owner => owner === keys.ownerId, startAllowed: () => true, messages: () => [],
    device: emit => audio = new ContinuousAudio(event => {
      log('filtered', event);
      emit(event);
      if (event.type === 'final') emit(event); // duplicate service callback
    }, {openDecoder: () => decoder, openDevice: () => mic}),
    interpret: input => {
      log('intentFixture', {type: 'interpret', utterance: input.utterance, segments: input.segments});
      return model.interpret(input);
    },
    actionTurn: async () => undefined,
    send: ({requestId, text, intent}) => {
      // No desktop is opened. Only the correction case has a simulated prior total.
      const previous = intent.args?.followup ? {bundle:'com.apple.calculator',previous:120,total:120} : {};
      const plan = voiceDesktopPlan(text.slice(voicePrefix.length), intent, previous);
      turns.push({requestId, text, intent, plan});
      log('host', {type: 'request', requestId});
    },
    emit: ({type, mode, label, requestId}) => log('service', {type, mode, label, requestId}),
  });
  try {
    const ready = voice.command({...keys, op: 'start'});
    decoder.event({type: 'ready'});
    mic.stderr.write('friend:ready\n');
    await ready;
    assert(voice.active);
    if (playback) audio.speak(prompts.echo);
    const input = parts.map(part => {
      const chunk = typeof part === 'number' ? Buffer.alloc(32 * part) : samples[part];
      segments.push({source: part, startMs: bytes / 32, durationMs: chunk.length / 32});
      bytes += chunk.length;
      return chunk;
    });
    const data = Buffer.concat(input);
    bytes = 0;
    // Let service timers run between frames, including inside the pause.
    const origin = performance.now();
    for (let offset = 0; offset < data.length; offset += 1024) {
      const chunk = data.subarray(offset, offset + 1024);
      bytes += chunk.length;
      const due = origin + bytes / 32 - performance.now();
      if (due > 0) await wait(due);
      mic.stdout.write(chunk);
    }
    endpoint.finish();
    endpoint.finish();
    await wait(830); // keep the production service's default settle window
    assert(voice.active);
    const result = {name, pcmSha256: hash(data), playback, segments, events: [...events], turns,
      requestCount: turns.length, intentCount: turns.filter(turn => turn.plan).length,
      interpretationCount: model.inputs.length, simulatedIntent};
    report.cases.push(result);
    return result;
  } finally { voice.close(); }
}

const finals = (c, stage) => c.events.filter(e => e.stage === stage && e.type === 'final');
const check = (c, ok, expectation) => {
  c.expectation = expectation;
  const lastFinal = c.events.findLastIndex(e => e.stage === 'filtered' && e.type === 'final');
  const submission = c.events.findIndex(e => e.type === 'request');
  const decisions = c.events.filter(e => e.type === 'interpret');
  const speech = finals(c, 'filtered').map(e => e.text.trim());
  const intact = !speech.length ? !decisions.length : decisions.length === 1 &&
    c.events.indexOf(decisions[0]) > lastFinal &&
    JSON.stringify(decisions[0].segments) === JSON.stringify(speech) &&
    decisions[0].utterance === speech.join('，');
  c.passed = !!ok && intact && (submission < 0 || (lastFinal >= 0 && submission > c.events.indexOf(decisions[0])));
  if (!c.passed) process.exitCode = 1;
};
const silent = await replay('V01-silence', ['silence']);
check(silent, !silent.turns.length && !finals(silent, 'recognizer').length, '静音无定稿或请求');
const click = await replay('V01-click', [100, 'initial', 2000],
  {kind:'task',route:'desktop',args:{operation:'operate',app:'计算器',steps:[{kind:'click',input:'3'}]}});
check(click, finals(click, 'recognizer').length === 1 && finals(click, 'filtered').length === 1 &&
  click.turns.length === 1 && click.turns[0].intent.route === 'desktop' &&
  click.turns[0].plan?.steps.length === 1 && click.turns[0].plan.steps[0].input === '3' &&
  /^【语音转写】在计算器点击数字\s*[三3][。.]?$/u.test(click.turns[0].text),
  '重复结束事件只提交一次点击数字三的意图');
const corrected = await replay('V02-correction', [100, 'half', 420, 'correction', 2000],
  {kind:'task',route:'desktop',args:{operation:'calculate',followup:true,
    calculation:{left:'total',operator:'÷',right:4,share:'组'}}});
check(corrected, corrected.events.some(e => e.type === 'partial' && /[三3]组/u.test(e.text)) &&
  finals(corrected, 'recognizer').length === 1 && corrected.turns.length === 1 &&
  /[三3]组.*[四4]组/u.test(finals(corrected,'filtered')[0]?.text ?? '') &&
  corrected.turns[0].text === '【语音转写】' + finals(corrected,'filtered')[0].text &&
  corrected.turns[0].plan?.calculation?.right === 4 && corrected.turns[0].plan.calculation.expected === 30,
  '原话完整保留，半句不提交，模拟模型的分摊意图仅传递一次');
const echo = await replay('V02-echo', [100, 'echo', 2000], undefined, true);
check(echo, finals(echo, 'recognizer').length === 1 && !finals(echo, 'filtered').length &&
  !echo.turns.length && echo.events.some(e => e.type === 'stopPlayback'), '播报回声已识别，过滤后无请求');
const interruption = await replay('V02-interrupt', [100, 'interrupt', 2000], {kind:'interrupt'}, true);
check(interruption, finals(interruption, 'filtered').length === 1 &&
  finals(interruption, 'filtered')[0].text.includes(prompts.interrupt) && !interruption.turns.length &&
  interruption.events.some(e => e.type === 'stopPlayback'), '本人插话停播，未提交任务');
for (const [suffix, gap] of [['cancel', 420], ['forbid', 420], ['cancel', 1600]]) {
  const cancelled = await replay('V02-' + suffix + '-' + gap, [100, 'initial', gap, suffix, 2000], {kind:'discard'});
  const heard = finals(cancelled, 'filtered');
  check(cancelled, heard.length === (gap === 420 ? 1 : 2) && /数字\s*[三3]/u.test(heard[0].text) &&
    heard.at(-1).text.includes(prompts[suffix]) &&
    !cancelled.turns.length, '改口撤销后不提交先前指令');
}
console.log(JSON.stringify(report, null, 2));
