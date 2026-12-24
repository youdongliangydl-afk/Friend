import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { nativeWindow } from './doro-native';
import type { InboxMessage, InboxWatch } from './secretary-types';

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const normalize = (s: string) =>
  s
    .normalize('NFC')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim();
type Cli = (args: string[], signal: AbortSignal) => Promise<unknown>;
export interface Sample {
  identity: string;
  messages: InboxMessage[];
  gap?: boolean;
}
export interface SecretarySources {
  read(watch: InboxWatch, signal: AbortSignal, since?: number): Promise<Sample>;
  reply(
    watch: InboxWatch,
    identity: string,
    messageId: string,
    text: string,
    key: string,
    signal: AbortSignal,
  ): Promise<string>;
}

function record(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
const runCli: Cli = async (args, signal) => {
  const executable = ['/opt/homebrew/bin/lark-cli', '/usr/local/bin/lark-cli'].find((path) =>
    existsSync(path),
  );
  if (!executable) throw Error('请先安装飞书官方 lark-cli 并登录用户身份。');
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      args,
      {
        encoding: 'utf8',
        timeout: 18_000,
        maxBuffer: 1_500_000,
        signal,
        cwd: homedir(),
        shell: false,
        env: { HOME: homedir(), PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', LANG: 'zh_CN.UTF-8' },
      },
      (err, stdout) => {
        if (!err)
          try {
            resolve(JSON.parse(stdout));
            return;
          } catch {
            /* never expose the CLI response */
          }
        reject(Error('飞书访问未完成，请检查 lark-cli 的用户登录、会话权限和网络。'));
      },
    ).stdin?.end();
  });
};
async function identity(cli: Cli, signal: AbortSignal) {
  const result = record(await cli(['auth', 'status', '--json'], signal));
  const user = record(record(result.identities).user);
  if (
    user.available !== true ||
    typeof user.openId !== 'string' ||
    !/^ou_[a-zA-Z0-9_-]+$/.test(user.openId) ||
    typeof result.appId !== 'string' ||
    !result.appId
  )
    throw Error('请先在 lark-cli 登录飞书用户身份。不会改用机器人。');
  return { account: digest([result.brand, result.appId, user.openId]), self: user.openId };
}
function envelope(value: unknown) {
  const r = record(value);
  if (r.ok !== true || (typeof r.identity === 'string' && r.identity !== 'user'))
    throw Error('飞书未确认请求结果。');
  return record(r.data);
}
/** No message fetch or watch is started by browsing chat names. */
export async function recentChats(
  signal: AbortSignal,
  cli: Cli = runCli,
): Promise<import('./secretary-types').InboxChats> {
  signal.throwIfAborted();
  const { account } = await identity(cli, signal);
  const data = envelope(
    await cli(
      [
        'im',
        '+chat-list',
        '--as',
        'user',
        '--types=p2p,group',
        '--sort',
        'active_time',
        '--page-size',
        '100',
        '--format',
        'json',
      ],
      signal,
    ),
  );
  const rows = data.chats ?? data.items;
  if (!Array.isArray(rows)) throw Error('未能核对最近会话列表。');
  if ((await identity(cli, signal)).account !== account) throw Error('飞书账号已切换，请重新选择。');
  signal.throwIfAborted();
  const chats: import('./secretary-types').InboxChats['chats'] = [];
  const ids = new Set<string>();
  for (const raw of rows.slice(0, 100)) {
    const row = record(raw),
      id = row.chat_id;
    if (
      typeof id !== 'string' ||
      !/^oc_[a-zA-Z0-9_-]{4,125}$/.test(id) ||
      ids.has(id) ||
      (row.chat_status && row.chat_status !== 'normal') ||
      !['p2p', 'group', 'topic'].includes(String(row.chat_mode))
    )
      continue;
    const name = typeof row.name === 'string' ? normalize(row.name).replace(/\s+/g, ' ').slice(0, 80) : '';
    ids.add(id);
    chats.push({ id, name: name || id.slice(0, 80), kind: row.chat_mode === 'p2p' ? 'p2p' : 'group' });
  }
  return { chats, more: data.has_more === true || rows.length > 100 };
}
export function createSources(cli: Cli = runCli, ax = nativeWindow): SecretarySources {
  return {
    async read(w, signal, since) {
      signal.throwIfAborted();
      if (w.channel === 'wechat' || w.channel === 'feishuWindow') {
        const wx = w.channel === 'wechat';
        const app = wx ? '微信' : '飞书';
        const response = await ax(wx ? 'wechatRead' : 'feishuRead', { title: w.target }, signal);
        if (!Array.isArray(response.texts) || !response.texts.every((s) => typeof s === 'string'))
          throw Error('无法核对' + app + '独立聊天窗口。');
        const messages: InboxMessage[] = [];
        for (const t of response.texts.slice(-24)) {
          const body = normalize(t).slice(0, 1200);
          if (body)
            messages.push({ id: digest(body), sender: app + '可见消息（方向待核对）', body, at: Date.now() });
        }
        return { identity: digest([w.channel, w.target]), messages };
      }
      if (w.channel !== 'feishu' || !/^oc_[a-zA-Z0-9_-]{4,128}$/.test(w.target))
        throw Error('请输入有效的飞书会话 ID。');
      const { account, self } = await identity(cli, signal);
      const batch: InboxMessage[] = [];
      let token = '',
        gap = false;
      const start = since ? new Date(Math.max(since - 90_000, Date.now() - 7 * 86400000)).toISOString() : '';
      for (let page = 0; page < 3; page++) {
        const data = envelope(
          await cli(
            [
              'im',
              '+chat-messages-list',
              '--as',
              'user',
              '--chat-id',
              w.target,
              '--page-size',
              '50',
              '--order',
              'desc',
              '--no-reactions',
              '--format',
              'json',
              ...(start ? ['--start', start] : []),
              ...(token ? ['--page-token', token] : []),
            ],
            signal,
          ),
        );
        if (!Array.isArray(data.messages)) throw Error('无法识别飞书消息格式。');
        for (const raw of data.messages) {
          const m = record(raw),
            sender = record(m.sender);
          if (m.deleted === true || (m.msg_type !== 'text' && m.msg_type !== 'post')) continue;
          if (m.chat_id !== undefined && m.chat_id !== w.target) throw Error('飞书会话范围变化。');
          if (typeof m.message_id !== 'string' || !/^om_[a-zA-Z0-9_-]+$/.test(m.message_id)) continue;
          const sid = sender.open_id ?? sender.id;
          if (
            typeof sid !== 'string' ||
            !sid.startsWith('ou_') ||
            sid === self ||
            sender.sender_type === 'app'
          )
            continue;
          let body = m.content;
          if (typeof body === 'object') body = record(body).text;
          if (typeof body !== 'string' || !body.trim()) continue;
          const rawTime = String(m.create_time);
          const at = /^\d{10,13}$/.test(rawTime)
            ? Number(rawTime) * (rawTime.length === 10 ? 1000 : 1)
            : Date.parse(rawTime);
          if (!Number.isFinite(at)) throw Error('无法核对飞书消息时间。');
          batch.push({
            id: m.message_id,
            actor: sid,
            at,
            body: normalize(body).slice(0, 3000),
            sender: typeof sender.name === 'string' ? normalize(sender.name).slice(0, 80) : '飞书成员',
          });
        }
        if (!since || data.has_more !== true) break;
        if (typeof data.page_token !== 'string' || !data.page_token || page === 2) {
          gap = true;
          break;
        }
        token = data.page_token;
      }
      if ((await identity(cli, signal)).account !== account) throw Error('飞书账号已切换，请重新连接。');
      return { identity: account, messages: batch.sort((a, b) => a.at - b.at), gap };
    },
    async reply(w, bound, id, text, key, signal) {
      if (
        w.channel !== 'feishu' ||
        !/^om_[A-Za-z0-9_-]+$/.test(id) ||
        !text.trim() ||
        (await identity(cli, signal)).account !== bound
      )
        throw Error('飞书身份或回复目标已变化。');
      signal.throwIfAborted();
      const data = envelope(
        await cli(
          [
            'im',
            '+messages-reply',
            '--as',
            'user',
            '--message-id',
            id,
            '--text=' + text,
            '--idempotency-key',
            key,
            '--format',
            'json',
          ],
          signal,
        ),
      );
      const sent = record(data.message);
      const receipt = data.message_id ?? sent.message_id;
      if (
        (data.chat_id ?? sent.chat_id) !== w.target ||
        typeof receipt !== 'string' ||
        !/^om_[a-zA-Z0-9_-]+$/.test(receipt)
      )
        throw Error('无法核对飞书回执。');
      return receipt;
    },
  };
}
