import { constants, closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { SourceSample } from './companion-contract';
import type { OpenAIConfig } from './model-config';

export const ownerFile = 'owner.json';
export const artifactFile = 'result.json';
export const transcriptLimit = 8 * 1024 * 1024;
export type PrivateTranscript = { file: string; id: string; leaf: string };
export type PrivateMaterial = { source: number; kind: SourceSample['kind']; title: string; text: string };
type Evidence = { source: number; title: string; quote: string };
export type PrivateResult = {
  title: string;
  body: string;
  reason: string;
  plan: string[];
  evidence: Evidence[];
};
export type PrivateArtifact = { version: 1; transcript: PrivateTranscript; result: PrivateResult };

export function containsModelCredential(text: string, config: OpenAIConfig) {
  const decoded = text.replace(/\\+u([\da-f]{4})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return [config.apiKey, ...Object.values(config.headers ?? {})].some((value) => {
    const secret = value.replace(/^(?:Bearer|Basic)\s+/i, '');
    return secret.length >= 8 &&
      (text.includes(secret) || decoded.includes(secret) || text.includes(JSON.stringify(secret).slice(1, -1)));
  });
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('结构无效');
  return value as Record<string, unknown>;
}

export function boundedText(value: unknown, limit: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0'))
    throw new Error('文本无效');
  return value.trim();
}

export function regularText(path: string, max: number): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > max) throw new Error('私有文件无效');
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

export function transcriptReference(value: unknown): PrivateTranscript {
  const row = object(value);
  const file = boundedText(row.file, 160);
  const id = boundedText(row.id, 36);
  const leaf = boundedText(row.leaf, 64);
  if (basename(file) !== file || !/^[\w.-]+$/.test(file) ||
    !/^[a-f\d-]{36}$/i.test(id) || !file.endsWith('_' + id + '.jsonl') || !/^[\w-]+$/.test(leaf))
    throw new Error('原私有 Work 会话无效');
  return { file, id, leaf };
}

export function compactMaterials(samples: SourceSample[]): PrivateMaterial[] {
  if (!Array.isArray(samples) || samples.length > 32) throw new Error('来源材料过多');
  const materials = samples.map((sample, index) => ({
    source: index + 1,
    kind: sample.kind,
    title: boundedText(sample.title, 800),
    text: boundedText(sample.text, 64_000),
  }));
  if (Buffer.byteLength(JSON.stringify(materials)) > 192_000) throw new Error('来源材料过长');
  return materials;
}

function decodeResult(value: unknown): PrivateResult {
  const row = object(value);
  const title = boundedText(row.title, 160);
  const reason = boundedText(row.reason, 800);
  const body = boundedText(row.body, 32_000);
  if (!Array.isArray(row.plan) || row.plan.length < 1 || row.plan.length > 6 ||
    !Array.isArray(row.evidence) || row.evidence.length > 12)
    throw new Error('成果缺少计划或依据');
  const plan = row.plan.map((step) => boundedText(step, 360));
  const evidence = row.evidence.map((value): Evidence => {
    const item = object(value);
    if (typeof item.source !== 'number' || !Number.isSafeInteger(item.source) || item.source < 1)
      throw new Error('依据编号无效');
    return {
      source: item.source,
      title: boundedText(item.title, 800),
      quote: boundedText(item.quote, 420),
    };
  });
  return { title, reason, body, plan, evidence };
}

export function readArtifact(path: string): PrivateArtifact {
  const value = object(JSON.parse(regularText(path, 512_000)));
  if (value.version !== 1) throw new Error('成果版本无效');
  return { version: 1, transcript: transcriptReference(value.transcript), result: decodeResult(value.result) };
}

function unfoldJson(value: string) {
  return value.replace(/^\x60{3}(?:json)?[ \t]*\n([\s\S]+)\n\x60{3}$/i, '$1');
}

export function skippedPreparation(text: string): boolean {
  const row = object(JSON.parse(unfoldJson(boundedText(text, 60_000))));
  return row.skip === true && Object.keys(row).length === 1;
}

export function verifyResult(text: string, materials: PrivateMaterial[], goal = false): PrivateResult {
  const row = object(JSON.parse(unfoldJson(boundedText(text, 60_000))));
  if (!Array.isArray(row.evidence)) throw new Error('成果缺少依据');
  const evidence = row.evidence.map((value) => {
    const item = object(value);
    const material = materials.find((entry) => entry.source === item.source);
    const quote = boundedText(item.quote, 420);
    if (!material || quote.length < Math.min(4, material.text.length) || !material.text.includes(quote))
      throw new Error('无法核对成果引用');
    return { source: material.source, title: material.title, quote };
  });
  if (materials.length && !evidence.length) throw new Error('无法核对成果依据');
  if (goal) {
    // Global Work plans are short labels, while a goal plan contains stages.
    // Keep these separate so a replan can never write user progress or a deadline.
    let review = row;
    if (typeof row.body === 'object') review = object(row.body);
    else if (typeof row.body === 'string' && row.body.trim().startsWith('{')) {
      const nested = object(JSON.parse(row.body));
      if (Object.hasOwn(nested, 'body')) review = nested;
    }
    const title = boundedText(review.title ?? row.title, 160);
    const body = boundedText(review.body, 24_000);
    const next = review.next === undefined ? undefined : boundedText(review.next, 600);
    const candidate = review.plan;
    const structured = candidate && !Array.isArray(candidate) ? object(candidate) : undefined;
    const stages = structured?.stages ?? (Array.isArray(candidate) && candidate.every(x => x && typeof x === 'object') ? candidate : undefined);
    const plan = Array.isArray(stages) ? { reason: structured?.reason ?? row.reason, stages } : undefined;
    const projected = JSON.stringify({title,body,next,plan});
    const labels = Array.isArray(row.plan) && row.plan.length && row.plan.every(x=>typeof x==='string') ?
      row.plan : [title];
    return decodeResult({title:row.title ?? title,reason:row.reason ?? structured?.reason,body:projected,plan:labels,evidence});
  }
  return decodeResult({ ...row, evidence });
}

export function displayBody({ body, evidence }: PrivateResult): string {
  try {
    // A requested JSON deliverable stays machine-readable. Its verified quotations
    // are still available in the artifact metadata.
    const exactJson = unfoldJson(body);
    const decoded: unknown = JSON.parse(exactJson);
    if (typeof decoded === 'object' && decoded !== null) return exactJson;
  } catch {
    // A human-readable preparation includes the exact source excerpts in its preview.
  }
  if (!evidence.length) return body;
  return [body, '原文摘录', ...evidence.map((item) => '[' + item.source + '] ' + item.title + ' · ' + item.quote)].join('\n\n');
}
