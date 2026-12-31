import { accessSync, constants, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { SourceSample } from './companion-contract';
import { larkTargets } from './companion-sources-scope';
import { callSourceProcess, sourceDigest, sourceRecord, sourceText, sourceTime, type CheckSource } from './companion-sources-process';

export type CompanionLarkCli = (args: string[], signal: AbortSignal, failure: string) => Promise<unknown>;
const signIn = '请先安装飞书官方 lark-cli 并确认已登录用户身份。';
const chatDenied = '飞书会话读取失败，请核对会话 ID、当前账号的成员权限和 lark-cli 消息读取权限。';
const docDenied = '飞书文档读取失败，请核对链接、当前账号的文档权限和 lark-cli 文档读取权限。';

export const runCompanionLarkCli: CompanionLarkCli = (args, signal, failure) => {
  let executable: string | undefined;
  for (const prefix of ['/opt/homebrew', '/usr/local']) {
    try {
      const launcher = realpathSync.native(join(prefix, 'bin', 'lark-cli'));
      // This npm launcher can auto-install a missing binary and doesn't forward
      // process cancellation. Run its installed native executable directly.
      const file = /\/node_modules\/@larksuite\/cli\/scripts\/run\.js$/.test(launcher)
        ? join(dirname(launcher), '..', 'bin', 'lark-cli') : launcher;
      accessSync(file, constants.X_OK);
      executable = file;
      break;
    } catch { /* Try the next standard installation location. */ }
  }
  if (!executable) throw Error(signIn);
  return callSourceProcess(executable, args, signal, { timeout: 18_000, maxBuffer: 2 * 1024 * 1024, failure });
};

export async function companionLarkUser(cli: CompanionLarkCli, signal: AbortSignal, check: CheckSource) {
  check();
  const result = sourceRecord(await cli(['auth', 'status', '--json'], signal, signIn));
  check();
  const user = sourceRecord(sourceRecord(result.identities).user);
  if (result.ok === false || user.available !== true || typeof user.openId !== 'string' ||
      !/^ou_[A-Za-z0-9_-]{4,128}$/.test(user.openId) || typeof result.appId !== 'string' || !result.appId)
    throw Error(signIn);
  return {
    identity: sourceDigest(result.brand, result.appId, user.openId),
    openId: user.openId,
    name: sourceText(user.userName, 160),
  };
}

export async function companionLarkAccount(cli: CompanionLarkCli, signal: AbortSignal, check: CheckSource) {
  return (await companionLarkUser(cli, signal, check)).identity;
}

function larkData(value: unknown, failure: string) {
  const result = sourceRecord(value);
  if (result.ok !== true || result.identity !== 'user') throw Error(failure);
  return sourceRecord(result.data);
}

function messageContent(value: unknown): string {
  if (typeof value !== 'string') return sourceText(sourceRecord(value).text, 900);
  if (value.startsWith('{')) {
    try {
      const parsed = sourceRecord(JSON.parse(value));
      if (typeof parsed.text === 'string') return sourceText(parsed.text, 900);
    } catch { /* Recent CLI versions already render plain text. */ }
  }
  return sourceText(value, 900);
}

// These facts stay local. A rolling chat transcript alone cannot prove that a
// particular line is new, or that it came from somebody other than the owner.
const incoming = new WeakMap<SourceSample, SourceSample[]>();
export function incomingLarkMessages(sample: SourceSample) {
  return incoming.get(sample) ?? [];
}
// Sender names in rendered transcripts are untrusted. Keep structured author
// and one-to-one evidence on the original message, outside model materials.
const authors = new WeakMap<SourceSample,{object:string;sender:string;body:string;direct:boolean}>();
export const larkReplyAuthor=(sample:SourceSample)=>authors.get(sample);

async function readChat(id: string, self: string, cli: CompanionLarkCli, signal: AbortSignal, check: CheckSource): Promise<SourceSample | undefined> {
  check();
  const data = larkData(await cli([
    'im', '+chat-messages-list', '--as', 'user', '--chat-id', id, '--order', 'desc',
    '--page-size', '12', '--no-reactions', '--format', 'json',
  ], signal, chatDenied), chatDenied);
  check();
  if ((data.chat_id !== undefined && data.chat_id !== id) || !Array.isArray(data.messages)) throw Error(chatDenied);
  const lines: string[] = [];
  const replies: SourceSample[] = [];
  const peers = new Set<string>();
  let latest = 0;
  for (const item of data.messages.slice(0, 12)) {
    const message = sourceRecord(item);
    if (message.chat_id !== undefined && message.chat_id !== id) throw Error(chatDenied);
    if (message.deleted === true || !['text', 'post'].includes(String(message.msg_type))) continue;
    const at = sourceTime(message.update_time) ?? sourceTime(message.create_time);
    const text = messageContent(message.content);
    if (!at || !text) continue;
    const sender = sourceText(sourceRecord(message.sender).name, 80).replace(/\s+/g, ' ');
    const line = (sender && !/^ou_/.test(sender) ? sender + ' · ' : '') + text;
    lines.push(line);
    const person = sourceRecord(message.sender);
    const author = person.open_id ?? person.id;
    const sent = sourceTime(message.create_time);
    if (sent && typeof author === 'string' && /^ou_[A-Za-z0-9_-]+$/.test(author) &&
        author !== self && person.sender_type !== 'app' &&
        typeof message.message_id === 'string' && /^om_[A-Za-z0-9_-]+$/.test(message.message_id)) {
      const reply:SourceSample = {
        kind:'lark', key:sourceDigest('reply', id, message.message_id), title:sourceText(data.chat_name, 150) || '飞书会话',
        text: line, at: sent, categories: ['apps'],
      };
      replies.push(reply);
      peers.add(author);
      if (message.msg_type==='text' && (person.sender_type===undefined || person.sender_type==='user') &&
          (person.id===undefined || person.id===author) && !text.endsWith('…')) {
        authors.set(reply,{object:id,sender:author,body:text,
          direct:data.chat_id===id && data.chat_mode==='p2p' && person.sender_type==='user'});
      }
    }
    latest = Math.max(latest, at);
  }
  if (!lines.length) return;
  if (peers.size!==1) for (const reply of replies) {
    const info=authors.get(reply);
    if (info) info.direct=false;
  }
  const sample: SourceSample = {
    kind: 'lark', key: sourceDigest('chat', id), title: sourceText(data.chat_name, 150) || '飞书会话 · ' + id.slice(-8),
    text: lines.reverse().join('\n'), at: latest, categories: ['apps'],
  };
  incoming.set(sample, replies);
  return sample;
}

type DocumentTarget = Extract<ReturnType<typeof larkTargets>[number], { type: 'document' }>;

async function readDocument(target: DocumentTarget, cli: CompanionLarkCli, signal: AbortSignal, check: CheckSource): Promise<SourceSample | undefined> {
  check();
  const requestUrl = target.block ? target.url.split('#')[0] : target.url;
  const data = larkData(await cli([
    'docs', '+fetch', '--as', 'user', '--doc', requestUrl, '--doc-format', 'markdown',
    '--detail', 'simple', '--format', 'json',
    ...(target.block ? ['--scope', 'range', '--start-block-id', target.block, '--end-block-id', target.block] : []),
  ], signal, docDenied), docDenied);
  check();
  const document = sourceRecord(data.document);
  if (document.document_id !== target.id || typeof document.content !== 'string') throw Error(docDenied);
  const text = sourceText(document.content, 6_000);
  if (!text) return;
  const heading = text.match(/^\s*#\s+([^\n]+)/)?.[1];
  return {
    kind: 'lark', key: sourceDigest('document', target.url), title: sourceText(document.title ?? heading, 150) || '飞书文档',
    text, at: sourceTime(document.updated_at) ?? Date.now(), url: target.url, categories: ['apps'],
  };
}

export async function readCompanionLark(
  scope: string,
  bound: string,
  cli: CompanionLarkCli,
  signal: AbortSignal,
  check: CheckSource,
  onIssue?: (message: string, failed: number[]) => void,
  paused: readonly ('document'|'chat')[] = [],
  watchOnly?: readonly string[],
): Promise<SourceSample[]> {
  const verifyAccount = async () => {
    const account = await companionLarkUser(cli, signal, check);
    if (account.identity !== bound)
      throw Error('飞书登录账号已变化，请重新确认读取范围。');
    check();
    return account.openId;
  };
  const samples: SourceSample[] = [];
  const issues = new Set<string>();
  const self = await verifyAccount();
  const failed: number[] = [];
  let checked = 0;
  for (const [index, target] of larkTargets(scope).entries()) {
    if (paused.includes(target.type) || (watchOnly && !watchOnly.includes(target.type === 'chat' ? target.id : target.url))) continue;
    check();
    try {
      const sample = target.type === 'chat' ? await readChat(target.id, self, cli, signal, check)
        : await readDocument(target, cli, signal, check);
      checked++;
      if (sample) samples.push(sample);
    } catch {
      check();
      failed.push(index);
      issues.add(target.type === 'chat' ? chatDenied : docDenied);
    }
    await verifyAccount();
  }
  check();
  if (issues.size && !checked) throw Error([...issues].join(' '));
  if (issues.size) onIssue?.([...issues].join(' '), failed);
  return samples;
}
