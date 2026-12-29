import type { Pending } from './shared';

/** Only the host decides whether an existing permission also needs a one-off decision.
 * A create-only write is enforced by WorkspaceFiles. An edit includes empty originals. */
export function approvalImpact(request: Pending) {
  if (request.kind !== 'approval') return;
  if (request.risk === 'delete') return 'delete';
  if (request.risk === 'write' && (request.tool === 'edit' || request.tool === 'project_publish' || !!request.before)) return 'replace';
  if (request.risk === 'external' && request.tool === 'mcp_call') return 'external';
}

/** Render only data present in the exact approved arguments. The full arguments remain
 * visible even when the connector uses an unfamiliar schema. Never infer delivery. */
export function externalSummary(detail: string) {
  let args: unknown;
  try { args = JSON.parse(detail); } catch { return []; }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return [];
  const fields: { key: string; label: string; text: string }[] = [];
  for (const [key, value] of Object.entries(args)) {
    const field = key.toLowerCase().replace(/[_-]/g, '');
    const label = /^(to|recipient|recipients|receiver|recipientid|receiveid|receiverid|chatid|channel|channelid|email)$/.test(field)
      ? '接收对象' : field === 'cc' ? '抄送' : field === 'bcc' ? '密送'
      : /^(file|files|attachment|attachments|filename|filepath|fileid)$/.test(field) ? '文件'
      : field === 'subject' ? '主题' : /^(body|content|message|text)$/.test(field) ? '内容' : undefined;
    if (label) fields.push({ key, label, text: typeof value === 'string' ? value : JSON.stringify(value) });
  }
  return fields;
}

/** A concrete overwrite reviewed in chat is scoped to that exact proposal.
 * A create-only tool has no existing contents and may retain its session option. */
export function singleUseApproval(request: Pending) {
  return request.kind === 'approval' && (request.previousProject === true ||
    request.risk === 'delete' || request.risk === 'external' || request.tool === 'project_publish' ||
    (approvalImpact(request) === 'replace' && request.after !== undefined));
}
