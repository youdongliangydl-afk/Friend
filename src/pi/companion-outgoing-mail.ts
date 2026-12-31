import { outgoingEmail, outgoingSentScope, type CompanionOutgoingDraft } from './companion-outgoing-contract';
export { outgoingEmail } from './companion-outgoing-contract';
import { companionMailPermissionScript } from './companion-sources-mac';
import { callSourceProcess, sourceRecord } from './companion-sources-process';
import { mailTarget } from './companion-sources-scope';
import { outgoingFingerprint, outgoingSender, outgoingTarget, type OutgoingAttempt, type OutgoingTransport } from './companion-outgoing-transport';

type MailDraft = Extract<CompanionOutgoingDraft, { kind: 'mail' }>;
type MailRequest = ReturnType<typeof mailTarget> & (
  | { action: 'identity' }
  | { action: 'actor'; identity: string; from?: string }
  | { action: 'send'; identity: string; from: string; to: string; subject: string; body: string }
  | { action: 'verify'; identity: string; at: number; match?: OutgoingAttempt['mail']; candidate?: string }
);
export type OutgoingMailProcess = (request: MailRequest, signal: AbortSignal) => Promise<unknown>;

const mailError = 'Apple Mail 未返回可核对结果，请检查已连接的账户。';
const mailPermission = '当前没有 Apple Mail 自动化权限。请在已授权的客户端中使用。';
const mailClosed = '请先打开 Apple Mail，再核对这个账户。';
// The only external input is stdin JSON. The operation builds a fresh invisible
// message, checks the actual outgoing fields, and issues at most one send event.
export const companionOutgoingMailScript = `(function () {
  ObjC.import('Foundation');
  ${companionMailPermissionScript}
  ${String.raw`
  var draft = null, Mail = null, attempted = false;
  function unavailable(code) { return { ok: false, code: code }; }
  function address(value) {
    if (typeof value !== 'string' || /[\r\n]/.test(value)) return '';
    var bracket = /<([^<>]+)>\s*$/.exec(value);
    var raw = (bracket ? bracket[1] : value).trim(), at = raw.lastIndexOf('@');
    if (at < 1) return '';
    return raw.slice(0, at + 1) + raw.slice(at + 1).toLowerCase();
  }
  function body(value) { return String(value).replace(/\r\n?/g, '\n'); }
  function uniqueNamed(collection, name) {
    var match = null;
    for (var i = 0; i < collection.length; i++) {
      if (collection[i].name() !== name) continue;
      if (match) return null;
      match = collection[i];
    }
    return match;
  }
  function senderFor(account, requested) {
    var addresses = account.emailAddresses().map(address).filter(Boolean);
    var from = requested || (addresses.length === 1 && addresses[0]);
    if (!from || addresses.indexOf(from) < 0) return null;
    var accounts = Mail.accounts;
    for (var i = 0; i < accounts.length; i++) {
      var other = accounts[i];
      if (other.id() !== account.id() && other.enabled() && other.emailAddresses().map(address).indexOf(from) >= 0)
        return null;
    }
    return from;
  }
  function verify(mailbox, input, identity) {
    // Filter before reading a body. Legacy receipts have only hashes, so
    // return metadata first and let the host select the exact candidates.
    var messages = mailbox.messages, rows = [];
    for (var index = 0; index < Math.min(Number(messages.length), 24); index++) {
      var message = messages[index];
      var when = new Date(message.dateSent()).getTime();
      if (!isFinite(when) || when < input.at - 1000 || when > input.at + 120000) continue;
      var to = message.toRecipients;
      if (Number(to.length) !== 1 || Number(message.ccRecipients.length) !== 0 ||
          Number(message.bccRecipients.length) !== 0) continue;
      var from = address(message.sender()), recipient = address(to[0].address());
      if (!input.match) {
        rows.push({ from: from, to: recipient, candidate: String(message.id()) });
        continue;
      }
      if (from !== input.match.from || recipient !== input.match.to ||
          (input.candidate && String(message.id()) !== input.candidate)) continue;
      var subject = String(message.subject());
      if (!input.candidate && subject !== input.match.subject) continue;
      var content = body(message.content());
      if (content.length > 12000) continue;
      rows.push({ from: from, to: recipient, subject: subject, body: content });
    }
    return { ok: true, identity: identity, rows: rows };
  }
  function run(input) {
    // Wildcards require already-approved automation for all Mail events. This
    // includes create, readback, close and the Mail-specific send event.
    var permission = mailPermissionStatus(0x2a2a2a2a, 0x2a2a2a2a);
    if (permission === -600) return unavailable('closed');
    if (permission !== 0) return unavailable('permission');
    Mail = Application('com.apple.mail');
    if (!Mail.running()) return unavailable('closed');
    var account = uniqueNamed(Mail.accounts, input.account);
    if (!account || account.enabled() !== true) return unavailable('account');
    var identity = account.id(), mailbox = account;
    if (typeof identity !== 'string' || !identity || (input.action !== 'identity' && identity !== input.identity))
      return unavailable('account');
    for (var i = 0; i < input.mailboxes.length; i++) {
      mailbox = uniqueNamed(mailbox.mailboxes, input.mailboxes[i]);
      if (!mailbox) return unavailable('account');
    }
    if (input.action === 'identity') return { ok: true, identity: identity };
    if (input.action === 'verify') return verify(mailbox, input, identity);
    var from = senderFor(account, input.from);
    if (!from) return unavailable('sender');
    if (input.action === 'actor') return { ok: true, identity: identity, sender: from };
    if (input.action !== 'send' || input.from !== from || !input.to) return unavailable('draft');
    draft = Mail.OutgoingMessage({ sender: from, subject: input.subject, visible: false });
    Mail.outgoingMessages.push(draft);
    draft.messageSignature = null;
    draft.content = input.body;
    draft.toRecipients.push(Mail.ToRecipient({ address: input.to }));
    if (draft.toRecipients.length !== 1 || draft.ccRecipients.length !== 0 || draft.bccRecipients.length !== 0 ||
        address(draft.toRecipients[0].address()) !== input.to || address(draft.sender()) !== from ||
        draft.subject() !== input.subject || body(draft.content()) !== input.body || draft.messageSignature() != null ||
        !Mail.running() || mailPermissionStatus(0x2a2a2a2a, 0x2a2a2a2a) !== 0 || account.id() !== identity ||
        account.enabled() !== true || senderFor(account, from) !== from) return unavailable('draft');
    var localId = '';
    try { localId = String(draft.id()); } catch (_) { /* Some accounts do not expose a draft number. */ }
    attempted = true;
    if (Mail.send(draft) !== true) return { ok: true, status: 'unknown' };
    return { ok: true, status: 'queued', localId: localId };
  }
  try {
    var data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
    var input = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)));
    return JSON.stringify(run(input));
  } catch (error) {
    var code = Number(error.errorNumber);
    if (attempted) return JSON.stringify({ ok: true, status: 'unknown' });
    return JSON.stringify(unavailable(code === -1743 || code === -1744 ? 'permission' :
      code === -600 ? 'closed' : 'draft'));
  } finally {
    if (draft && !attempted) {
      try { Mail.close(draft, { saving: 'no' }); } catch (_) { /* Never send a failed draft. */ }
    }
  }
  `}
})()`;

const runMail: OutgoingMailProcess = (request, signal) => {
  if (process.platform !== 'darwin') throw Error('邮件发送需要 macOS。');
  return callSourceProcess('/usr/bin/osascript', ['-l', 'JavaScript', '-e', companionOutgoingMailScript], signal, {
    input: JSON.stringify(request), timeout: 18_000, maxBuffer: 2 * 1024 * 1024, failure: mailError,
  });
};

export function companionOutgoingMail(mail: OutgoingMailProcess = runMail): OutgoingTransport {
  async function identify(context: Parameters<OutgoingTransport['actor']>[1]) {
    const target = mailTarget(context.grant.scope);
    context.check();
    const result = sourceRecord(await mail({ action: 'identity', ...target }, context.signal));
    context.check();
    if (result.code === 'permission') throw Error(mailPermission);
    if (result.code === 'closed') throw Error(mailClosed);
    if (result.ok !== true || typeof result.identity !== 'string' || !result.identity || result.identity.length > 1024)
      throw Error(mailError);
    const identity = result.identity;
    context.checkActor({ identity, sender: '', label: target.account });
    return { target, identity };
  }

  return {
    async actor(draft, context) {
      if (draft.kind !== 'mail') throw Error(mailError);
      const { target, identity } = await identify(context);
      const result = sourceRecord(await mail({ action: 'actor', ...target, identity, from: draft.from }, context.signal));
      context.check();
      if (result.code === 'permission') throw Error(mailPermission);
      if (result.code === 'closed') throw Error(mailClosed);
      if (result.code === 'sender') throw Error('请输入已授权 Mail 账户中唯一的发件地址。');
      const sender = outgoingEmail(result.sender);
      if (result.ok !== true || !sender || result.identity !== identity ||
          (draft.from !== undefined && draft.from !== sender)) throw Error(mailError);
      const actor = { identity, sender, label: target.account };
      context.checkActor(actor);
      return actor;
    },
    async send(draft, actor, _id, context) {
      if (draft.kind !== 'mail') throw Error(mailError);
      context.checkActor(actor);
      const result = sourceRecord(await mail({
        action: 'send', ...mailTarget(context.grant.scope), identity: actor.identity,
        from: actor.sender, to: draft.to, subject: draft.subject, body: draft.body,
      }, context.signal));
      if (result.ok === false && ['permission', 'closed', 'account', 'sender', 'draft'].includes(String(result.code)))
        return { status: 'rejected' };
      if (result.ok !== true || result.status !== 'queued') return { status: 'unknown' };
      const providerId = typeof result.localId === 'string' && /^[1-9]\d{0,15}$/.test(result.localId)
        ? result.localId : undefined;
      return { status: 'queued', providerId };
    },
    async verify(attempt, context) {
      if (!outgoingSentScope(context.grant.scope)) return 'unavailable';
      const { target, identity } = await identify(context);
      const result = sourceRecord(await mail({
        action: 'verify', ...target, identity, at: attempt.at, match: attempt.mail,
      }, context.signal));
      if (result.ok !== true || !Array.isArray(result.rows) || result.identity !== identity)
        return 'unavailable';
      context.check();
      for (const item of result.rows.slice(0, 24)) {
        let row = sourceRecord(item);
        const sender = outgoingEmail(row.from);
        const to = outgoingEmail(row.to);
        if (!sender || !to || outgoingSender(sender) !== attempt.sender || outgoingTarget(to) !== attempt.target) continue;
        if (!attempt.mail && typeof row.candidate === 'string' && /^[1-9]\d{0,15}$/u.test(row.candidate)) {
          context.check();
          const found = sourceRecord(await mail({
            action: 'verify', ...target, identity, at: attempt.at, candidate: row.candidate,
            match: { from: sender, to, subject: '' },
          }, context.signal));
          context.check();
          if (found.ok !== true || found.identity !== identity || !Array.isArray(found.rows)) return 'unavailable';
          if (found.rows.length !== 1) continue;
          row = sourceRecord(found.rows[0]);
          if (outgoingEmail(row.from) !== sender || outgoingEmail(row.to) !== to) continue;
        }
        if (typeof row.subject !== 'string' || typeof row.body !== 'string') continue;
        const draft: MailDraft = { kind: 'mail', to, subject: row.subject, body: row.body };
        if (outgoingFingerprint(draft) === attempt.fingerprint) return 'matching';
      }
      return 'missing';
    },
  };
}
