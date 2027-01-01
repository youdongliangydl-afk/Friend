import { compact, digest } from './companion-opportunities';
import { larkReplyAuthor } from './companion-sources-lark';
import type { WatchFact } from './companion-watch-results';

export type RosterDecision = 'tentative' | 'original' | 'undo';
export type PastedRosterReply = { name: string; source: string; quote: string; topic?: string };
type Withdrawal = { name: string; source: string; quote: string };
export type RosterDraft = {
  fingerprint: string;
  at: number;
  title: string;
  source: string;
  capacity: number;
  original: string[];
  withdrawals: Withdrawal[];
  decision?: Exclude<RosterDecision, 'undo'>;
};

const nameCell = /^(?:姓名|报名人|参与者|出席人|name|attendee)$/iu;
const idCell = /^(?:飞书 ?(?:open ?id|用户 ?ID)|open_?id)$/iu;
const tableMarker = /^:?-{3,}:?$/u;
const name = /^[\p{L}\p{M}][\p{L}\p{M} .·'’-]{0,49}$/u;

function cells(line: string) {
  if (line.startsWith('|') && line.endsWith('|')) return line.slice(1, -1).split('|').map(cell => cell.trim());
  if (line.includes('\t')) return line.split('\t').map(cell => cell.trim());
  // Refuse incomplete or escaped CSV records rather than infer missing names.
  if (!/^(?:"[^"]*"|[^",]*)(?:,(?:"[^"]*"|[^",]*))+$/u.test(line)) return [line];
  return (line.match(/(?:"[^"]*"|[^,]+)|(?<=,)(?=,|$)/gu) ?? [])
    .map(cell => cell.trim().replace(/^"|"$/gu, ''));
}

function registration(title: string, text: string, request: string, exact=false) {
  if (text.endsWith('…') || !/报名|名单|roster|registr/iu.test(title)) return;
  const lines = text.normalize('NFKC').split('\n').map(line => line.trim()).filter(Boolean);
  const topic = lines.map(line => /^(?:活动|事项|主题|event)\s*[:：]\s*(.{2,80})$/iu.exec(line)?.[1])
    .find(Boolean) ?? title.normalize('NFKC').replace(/\.(?:csv|tsv|txt|md|xlsx)$/iu, '')
      .replace(/[\s_-]*(?:报名表|报名名单|报名|出席名单|名单)$/u, '').trim();
  if (topic.length < 2 || (exact ? compact(request)!==compact(topic) : !compact(request).includes(compact(topic)))) return;
  const headerIndex = lines.findIndex(line => cells(line).some(cell => nameCell.test(cell)));
  if (headerIndex < 0) return;
  const header = cells(lines[headerIndex]);
  const nameIndex = header.findIndex(cell => nameCell.test(cell));
  const idIndex = header.findIndex(cell => idCell.test(cell));
  const onlyRows = lines.slice(headerIndex + 1).map(cells)
    .filter(row => !row.every(cell => tableMarker.test(cell)));
  if (onlyRows.length < 2 || onlyRows.length > 200 || onlyRows.some(row => row.length !== header.length ||
    !name.test(row[nameIndex]) || idIndex >= 0 && !/^ou_[A-Za-z0-9_-]{4,128}$/u.test(row[idIndex]))) return;
  const people = onlyRows.map(row => ({ name: row[nameIndex], id: idIndex >= 0 ? row[idIndex] : undefined }));
  if (new Set(people.map(person => compact(person.name))).size !== people.length ||
    idIndex >= 0 && new Set(people.map(person => person.id)).size !== people.length) return;
  return { topic, people };
}

function venueCapacity(facts: readonly WatchFact[], topic: string) {
  const candidates = facts.filter(({ sample, reply }) => !reply && ['files', 'lark', 'browser'].includes(sample.kind) &&
    compact(sample.title + ' ' + sample.text).includes(compact(topic))).flatMap(({ sample }) => {
    const text = sample.text.normalize('NFKC');
    return Array.from(text.matchAll(/(?:容量\s*(?:为|[:：])?|共有|仅有|座位(?:数|上限)?\s*[:：为]|可容纳|(?:场地|会场|会议室|[A-Z0-9]+\s*厅)\s*(?:有|最多|[:：]))\s*(\d{1,4})\s*(?:个)?\s*(?:座位|座|人)(?!\d)/gu),
      match => Number(match[1]));
  });
  const counts = [...new Set(candidates)];
  return counts.length === 1 && counts[0] > 0 ? counts[0] : undefined;
}

function withdraws(body: string, topic: string) {
  const clause = compact(body).replace(compact(topic), '').replace(/^[\s，,:：]+|[\s。！!]+$/gu, '');
  return /^(?:这次|此次|今天|明天)?\s*我(?:确认)?(?:退出(?:报名|活动)?|取消(?:我的)?报名|不(?:再)?参加了|不去了)$/u.test(clause);
}

export function buildRosterDraft(request: string, facts: readonly WatchFact[], at: number,
  pasted: readonly PastedRosterReply[] = [], once = false): RosterDraft | undefined {
  if (!/报名|名单/u.test(request) || !once && !/场地|座位|人数|候补|上限|容量/u.test(request) ||
      /(?:不要|不用|不必|别)(?:再)?(?:准备|整理|生成|做)(?:报名|出席)?名单/u.test(request)) return;
  return rosterFromEvidence(request, facts, at, pasted);
}

export function watchRosterDraft(item: Pick<import('./companion-contract').MatterWatch,'title'|'voice'>,
  facts: readonly WatchFact[], at: number) {
  if (!item.voice) return buildRosterDraft(item.title,facts,at);
  if (item.voice.rosterTopic) return rosterFromEvidence(item.voice.rosterTopic,facts,at,[],true);
}

export function rosterFromEvidence(request:string, facts:readonly WatchFact[], at:number,
  pasted:readonly PastedRosterReply[], exact=false): RosterDraft | undefined {
  const originals = facts.flatMap(({ sample, reply }) => {
    if (reply || !['files', 'lark'].includes(sample.kind)) return [];
    const list = registration(sample.title, sample.text, request, exact);
    return list ? [{ list, sample }] : [];
  });
  if (originals.length !== 1) return;
  const { list: { people, topic }, sample: source } = originals[0];
  const capacity = venueCapacity(facts, topic);
  if (!capacity || people.length <= capacity) return;
  const incoming = facts.flatMap(({ sample, reply }) => {
    if (!reply || sample.kind !== 'lark' || sample.at > at) return [];
    const author = larkReplyAuthor(sample);
    if (!author || !compact(author.body).includes(compact(topic))) return [];
    const suffix = ' · ' + author.body;
    const display = sample.text.endsWith(suffix) && sample.text.slice(0, -suffix.length);
    const person = people.find(row => row.id ? row.id === author.sender : display && compact(row.name) === compact(display));
    return person ? [{ sender: author.sender, person, body: author.body, source: sample.title, at: sample.at }] : [];
  });
  const manual = pasted.flatMap(({ name, source, quote, topic: labeled }) => {
    const person = people.find(row => compact(row.name) === compact(name));
    const scopeMatches = compact(quote).includes(compact(topic)) || labeled && compact(labeled) === compact(topic);
    return person && scopeMatches ? [{ sender: undefined, person, body: quote, source, at }] : [];
  });
  const replies = [...incoming, ...manual].sort((a, b) => b.at - a.at);
  const confirmed = new Set<string>();
  const withdrawals: Withdrawal[] = [];
  for (const { sender, person, body, source, at } of replies) {
    if (confirmed.has(person.name)) continue;
    const same = replies.filter(other => other.person === person);
    confirmed.add(person.name);
    if (new Set(same.flatMap(other => other.sender ? [other.sender] : [])).size > 1 ||
        same.some(other => (other.at === at || (sender === undefined) !== (other.sender === undefined)) &&
          compact(other.body) !== compact(body)) || !withdraws(body, topic)) continue;
    withdrawals.push({ name: person.name, source, quote: body });
  }
  if (!withdrawals.length || people.length - withdrawals.length > capacity) return;
  const original = people.map(person => person.name);
  return { fingerprint: digest(source.key, topic, original, capacity, withdrawals), at,
    title: topic, source: source.title, capacity, original, withdrawals };
}

export function selectRosterDraft(roster: RosterDraft, decision: RosterDecision): RosterDraft {
  const { decision: _previous, ...original } = roster;
  if (decision === 'undo') return original;
  if (decision === 'original' || decision === 'tentative') return { ...original, decision };
  throw Error('请重新选择名单。');
}
