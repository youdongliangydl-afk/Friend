import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';

const SAMPLE_RATE = 16000;
const VAD_WINDOW = 512;
const PAD_SAMPLES = Math.round(SAMPLE_RATE * 0.32);
const MAX_BYTES = SAMPLE_RATE * 2 * 300;

interface OfflineStream {
  acceptWaveform(waveform: { sampleRate: number; samples: Float32Array }): void;
}

interface OfflineRecognizerResult {
  text?: string;
}

interface OfflineRecognizer {
  createStream(): OfflineStream;
  decode(stream: OfflineStream): void;
  getResult(stream: OfflineStream): OfflineRecognizerResult;
}

interface VadChunk {
  start: number;
  samples: Float32Array;
}

interface Vad {
  isDetected(): boolean;
  acceptWaveform(samples: Float32Array): void;
  flush(): void;
  isEmpty(): boolean;
  front(returnSamples?: boolean): VadChunk;
  pop(): void;
}

interface SherpaModule {
  OfflineRecognizer: new (config: unknown) => OfflineRecognizer;
  Vad: new (config: unknown, bufferSizeInSeconds: number) => Vad;
}

const nodeRequire = createRequire(import.meta.url);
let sherpa: SherpaModule | undefined;
function loadSherpa(): SherpaModule {
  if (!sherpa) sherpa = nodeRequire('sherpa-onnx-node') as SherpaModule;
  return sherpa;
}

const CJK_CHAR = /[\u3400-\u9fff\uf900-\ufaff]/;
const LATIN_WORD = /[A-Za-z0-9]/;
const LATIN_PUNCT = /[.,!?;:]/;
const CLOSING_CHAR = /[)"”’\]]/;
const OPENING_CHAR = /[(\["]/;
const TRAILING_SYMBOL = /[%‰]/;

/** 清理 SenseVoice 的语言/情绪/事件等特殊 token 与多余空白 */
export function cleanText(text: string): string {
  return text
    .replace(/<\|[^|]*\|>/g, ' ')
    .replace(/<\/?s>/g, ' ')
    .replace(/<unk>/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/\s*([，。！？；：、…])\s*/g, '$1')
    .replace(/([\u3400-\u9fff\uf900-\ufaff])\s+(?=[\u3400-\u9fff\uf900-\ufaff])/g, '$1')
    .trim();
}

/** 分段拼接：英文/数字之间补空格，中文与英文衔接补一个空格，中文标点附近不补空格 */
export function joinText(acc: string, next: string): string {
  const left = acc.trimEnd();
  const right = next.trimStart();
  if (!left) return right;
  if (!right) return left;
  const a = left.charAt(left.length - 1);
  const b = right.charAt(0);
  const latinA = LATIN_WORD.test(a);
  const latinB = LATIN_WORD.test(b);
  const cjkA = CJK_CHAR.test(a);
  const cjkB = CJK_CHAR.test(b);
  const openingB = OPENING_CHAR.test(b);
  const prev = left.charAt(left.length - 2);
  const numericJoin = (a === '.' || a === ',') && /\d/.test(prev) && /\d/.test(b);
  const needSpace =
    !numericJoin &&
    ((latinA && (latinB || cjkB || openingB)) ||
      (cjkA && latinB) ||
      ((LATIN_PUNCT.test(a) || CLOSING_CHAR.test(a) || TRAILING_SYMBOL.test(a)) &&
        (latinB || openingB)));
  return needSpace ? `${left} ${right}` : left + right;
}

export interface DecodeSpan {
  start: number;
  end: number;
}

/**
 * 计算 VAD 片段的安全解码区间：向前补充少量上下文，且不与上一段重叠。
 * 返回 null 表示该片段没有可解码的新音频（避免解码无意义间隔或重复内容）。
 */
export function planSegment(
  start: number,
  length: number,
  prevEnd: number,
  totalSamples: number,
  pad = PAD_SAMPLES,
): DecodeSpan | null {
  if (!Number.isFinite(start) || !Number.isFinite(length) || totalSamples <= 0) return null;
  const rawStart = Math.max(0, Math.floor(start));
  const rawEnd = Math.min(totalSamples, Math.floor(start + Math.max(0, length)));
  if (rawEnd <= rawStart) return null;
  const begin = Math.max(0, Math.floor(prevEnd), rawStart - Math.max(0, pad));
  if (begin >= rawEnd) return null;
  return { start: begin, end: rawEnd };
}

function decodeChunk(recognizer: OfflineRecognizer, samples: Float32Array): string {
  const stream = recognizer.createStream();
  stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples });
  recognizer.decode(stream);
  const result = recognizer.getResult(stream);
  return result && typeof result.text === 'string' ? result.text : '';
}

type VoiceFiles = { model: string; tokens: string; vad: string };

function createModels(assets: VoiceFiles, continuous: boolean) {
  const sherpa = loadSherpa();
  const vad = new sherpa.Vad(
    {
      sileroVad: {
        model: assets.vad,
        threshold: 0.5,
        minSilenceDuration: continuous ? 0.16 : 0.45,
        minSpeechDuration: continuous ? 0.096 : 0.16,
        maxSpeechDuration: 18,
        windowSize: VAD_WINDOW,
      },
      sampleRate: SAMPLE_RATE,
      numThreads: 1,
      provider: 'cpu',
      debug: 0,
    },
    25,
  );

  const recognizer = new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      senseVoice: {
        model: assets.model,
        language: 'auto',
        useInverseTextNormalization: 1,
      },
      tokens: assets.tokens,
      numThreads: 3,
      provider: 'cpu',
      debug: 0,
    },
  });

  return { vad, recognizer };
}

/** Reuse one recognizer and one Silero detector for the lifetime of the
 * local worker. No PCM, transcription or recognizer is shared between calls. */
export function openVoiceModels(assets: VoiceFiles) {
  const { vad, recognizer } = createModels(assets, true);
  return {
    speech(samples: Float32Array) {
      vad.acceptWaveform(samples);
      const active = vad.isDetected();
      // Segmentation belongs to the call endpoint. Never retain a duplicate
      // VAD queue, particularly across a short silence in a self-correction.
      while (!vad.isEmpty()) vad.pop();
      return active;
    },
    decode(samples: Float32Array) {
      const text = decodeChunk(recognizer, samples);
      if (/<\|(?:nospeech|BGM|Applause|Laughter|Cry|Cough|Sneeze)\|>/iu.test(text) && !/<\|Speech\|>/iu.test(text)) return '';
      return cleanText(text);
    },
  };
}

/**
 * 纯本地 SenseVoice 解码。
 * @param pcm 16kHz 单声道 16-bit LE PCM，最长 300 秒
 * @param assets 本地 model / tokens / vad 模型路径
 */
export function transcribePCM(pcm: Buffer, assets: { model: string; tokens: string; vad: string }): string {
  if (!Buffer.isBuffer(pcm)) {
    throw new TypeError('pcm 必须为 Buffer');
  }
  if (pcm.length === 0) {
    throw new RangeError('PCM 数据为空');
  }
  if (pcm.length % 2 !== 0) {
    throw new RangeError('PCM 字节长度必须为偶数（16-bit LE）');
  }
  if (pcm.length > MAX_BYTES) {
    throw new RangeError('PCM 时长超过 300 秒上限');
  }

  const raw = new Float32Array(pcm.length / 2);
  for (let i = 0; i < raw.length; i += 1) {
    raw[i] = pcm.readInt16LE(i * 2) / 32768;
  }

  const { vad, recognizer } = createModels(assets, false);
  let output = '';
  let prevEnd = 0;

  function drain() {
    while (!vad.isEmpty()) {
      // Use copied samples so the segment stays valid after the VAD queue advances.
      const part = vad.front(false);
      const span = planSegment(part.start, part.samples.length, prevEnd, raw.length);
      vad.pop();
      if (!span) continue;
      prevEnd = span.end;
      const text = cleanText(decodeChunk(recognizer, raw.slice(span.start, span.end)));
      if (text) output = joinText(output, text);
    }
  }
  const frame = new Float32Array(VAD_WINDOW);
  for (let i = 0; i < raw.length; i += VAD_WINDOW) {
    frame.fill(0);
    frame.set(raw.subarray(i, i + VAD_WINDOW));
    vad.acceptWaveform(frame);
    drain();
  }
  vad.flush();
  drain();
  return output;
}
