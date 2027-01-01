import type { Grant, SourceSample } from './companion-contract';
import { sourceRecord, sourceText, sourceTime } from './companion-sources-process';
import { sourceObjects } from './companion-source-access';

export type ContactChoice = {
  name: string;
  label: string;
  target: { kind: 'lark'; object: string };
  sender: string;
  direct: boolean;
};

export type ContactAccess = { owner: string; binding: string; grant: Grant };

const chatId = /^oc_[A-Za-z0-9_-]{4,125}$/;
const userId = /^ou_[A-Za-z0-9_-]{4,128}$/;
const messageId = /^om_[A-Za-z0-9_-]{4,128}$/;
const maxAge = 5 * 60 * 1_000;

export function authorizedLarkContactChats(grant: Grant): string[] {
  return grant.enabled ? sourceObjects('lark', grant.scope).filter(object => chatId.test(object)) : [];
}

function displayName(value: unknown) {
  if (typeof value !== 'string' || value.length > 960 || /[\p{Cc}\p{Cf}]/u.test(value) ||
      /(?:^|[^\p{L}\d])(?:ou|oc|on|om)_[\w…-]+/iu.test(value)) return undefined;
  const name = sourceText(value, 80).replace(/\s+/gu, ' ');
  return name && !name.endsWith('…') && !name.includes('[已脱敏]') ? name : undefined;
}

// Keep provider metadata out of transcripts, materials, model input and persistence.
const larkContacts = new WeakMap<SourceSample, ContactChoice[]>();
type ContactPeers = { object: string; peers: Map<string, Set<string>> };
const pending = new WeakMap<SourceSample, ContactPeers>();

export function recordLarkChatContacts(sample: SourceSample, object: string, self: string, data: Record<string, unknown>) {
  if (!chatId.test(object) || !Array.isArray(data.messages) || (data.chat_id !== undefined && data.chat_id !== object)) return;

  const peers = new Map<string, Set<string>>();
  for (const item of data.messages.slice(0, 12)) {
    const message = sourceRecord(item);
    if ((message.chat_id !== undefined && message.chat_id !== object) || message.deleted === true ||
        typeof message.message_id !== 'string' || !messageId.test(message.message_id) || !sourceTime(message.create_time)) continue;
    const person = sourceRecord(message.sender);
    const sender = person.open_id ?? person.id;
    if (typeof sender !== 'string' || sender === self || !userId.test(sender) || person.sender_type === 'app') continue;
    // An unexpected additional peer blocks single-chat proof even when its name is missing.
    const names = peers.get(sender) ?? new Set<string>();
    peers.set(sender, names);
    if (person.sender_type !== 'user' || (person.id !== undefined && person.id !== sender)) continue;
    const name = displayName(person.name);
    if (name) names.add(name);
  }
  if (![...peers.values()].some(names => names.size === 1)) return;
  const evidence = { object, peers };
  if (data.chat_id === object && setChoices(sample, evidence, data.chat_mode, data.chat_name)) return;
  pending.set(sample, evidence);
}

export function larkContactMetadataTarget(sample: SourceSample) {
  return pending.get(sample)?.object;
}

export function larkChatDirectContact(sample: SourceSample): ContactChoice | undefined {
  return larkContacts.get(sample)?.find(choice => choice.direct);
}

export function applyLarkContactMetadata(sample: SourceSample, metadata: Record<string, unknown>) {
  const evidence = pending.get(sample);
  if (!evidence || metadata.chat_id !== evidence.object) return;
  // A direct relationship must be corroborated by the recipient returned for this exact chat.
  if (metadata.chat_mode === 'p2p' &&
      (typeof metadata.p2p_target_id !== 'string' || !evidence.peers.has(metadata.p2p_target_id))) return;
  if (setChoices(sample, evidence, metadata.chat_mode, metadata.name)) pending.delete(sample);
}

function setChoices(sample: SourceSample, { object, peers }: ContactPeers, mode: unknown, title: unknown) {
  const direct = mode === 'p2p';
  if (!direct && mode !== 'group' && mode !== 'topic') return false;
  const label = displayName(title) ?? (direct ? '飞书单聊' : undefined);
  if (!label || (direct && peers.size !== 1)) return false;

  const choices: ContactChoice[] = [];
  for (const [sender, names] of peers) {
    if (names.size !== 1) continue;
    const [name] = names;
    choices.push({ name, label: direct && label === name ? '飞书单聊' : label, target: { kind: 'lark', object }, sender, direct });
  }
  larkContacts.set(sample, choices);
  return true;
}

function authority({ owner, binding, grant }: ContactAccess) {
  return owner && binding && grant.enabled ? JSON.stringify([owner, binding, grant.scope, grant.updatedAt]) : undefined;
}

export class CompanionContacts {
  private current?: string;
  private readonly byChat = new Map<string, { until: number; choices: ContactChoice[] }>();

  constructor(private readonly now = Date.now) {}

  clear() {
    this.current = undefined;
    this.byChat.clear();
  }

  record(access: ContactAccess, requested: readonly string[], samples: readonly SourceSample[]) {
    const key = authority(access);
    if (key !== this.current) this.clear();
    if (!key) return;
    this.current = key;

    const allowed = new Set(authorizedLarkContactChats(access.grant));
    const checked = new Set(requested.filter(object => allowed.has(object)));
    for (const object of checked) this.byChat.delete(object);
    const until = this.now() + maxAge;
    for (const sample of samples) {
      const choices = larkContacts.get(sample);
      const object = choices?.[0]?.target.object;
      if (choices && object && checked.has(object)) this.byChat.set(object, { until, choices });
    }
  }

  choices(access: ContactAccess): ContactChoice[] {
    // Do not resurrect snapshots across revoked or replaced grants.
    const key = authority(access);
    if (!key || key !== this.current) {
      this.clear();
      return [];
    }
    const now = this.now();
    const visible = authorizedLarkContactChats(access.grant).flatMap(object => {
      const cached = this.byChat.get(object);
      if (cached && cached.until > now) return cached.choices;
      this.byChat.delete(object);
      return [];
    });
    const displayKeys = visible.map(({ name, label }) => JSON.stringify([name, label]));
    return visible.flatMap((choice, index) =>
      // Distinct identities with identical display evidence cannot be picked safely.
      displayKeys.indexOf(displayKeys[index]) === displayKeys.lastIndexOf(displayKeys[index])
        ? [{ ...choice, target: { ...choice.target } }]
        : []);
  }

  find(access: ContactAccess, object: string, sender: string): ContactChoice | undefined {
    return this.choices(access).find(choice => choice.target.object === object && choice.sender === sender);
  }

  direct(access: ContactAccess, object: string, sender?: string): ContactChoice | undefined {
    return this.choices(access).find(choice => choice.direct && choice.target.object === object &&
      (sender === undefined || choice.sender === sender));
  }
}
