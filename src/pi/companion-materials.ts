import { randomUUID } from 'node:crypto';
import {
  sources, sourceLabels, type DataClass, type MaterialPreview, type MaterialSelection,
  type SourceKind, type SourceSample,
} from './companion-contract';
import { fileCurrent } from './companion-sources-local';
import { materialTime } from './companion-conflicts';

type Ticket = {
  owner: string;
  revision: number;
  token: string;
  model: string;
  expires: number;
  current: () => boolean;
};
type Excerpt = { read: () => string; current: () => boolean };
type Item = MaterialPreview['items'][number] & {
  categories: DataClass[]; until?: number; excerpt?: Excerpt; current?: () => boolean;
  rosterSample?: SourceSample;
};
type Preview = Ticket & { items: Item[] };
type Selection = Ticket & { text: string; categories: DataClass[]; rosterSamples: SourceSample[] };

const outdated = () => Error('本次资料已失效。请重新核对来源、授权和当前模型。');
const rangeError = () => Error('请从当前预览中选择 1 到 8 条资料。');

/** One active preview and one pending selection. Neither goes into a chat draft or a saved view. */
export class CompanionMaterials {
  private preview?: Preview;
  private selected?: Selection;
  private generation = 0;
  private latest = 0;

  async list(owner: string, revision: number, model: string, kinds: SourceKind[], busyOnly: boolean,
    valid: () => boolean, read: (kind: SourceKind, check: () => void) => Promise<SourceSample[]>,
    excerpt?: (sample: SourceSample) => Excerpt | undefined): Promise<MaterialPreview> {
    if (!Array.isArray(kinds) || !kinds.length || kinds.length > sources.length ||
        new Set(kinds).size !== kinds.length || !Array.from(kinds).every(kind => sources.includes(kind)) ||
        typeof busyOnly !== 'boolean') throw Error('请选择要在本机查看的来源。');
    if (!model) throw Error('请先为主对话选择模型。');
    const generation = this.generation;
    const latest = ++this.latest;
    const expires = Date.now() + 5 * 60_000;
    const current = () => generation === this.generation && Date.now() < expires && valid();
    const check = () => {
      if (latest !== this.latest || !current()) throw outdated();
    };
    this.preview = undefined;
    const items: Item[] = [];
    for (const kind of kinds) {
      check();
      const samples = await read(kind, check);
      check();
      for (const sample of samples) {
        const now = Date.now();
        if (sample.kind !== kind || (sample.validUntil !== undefined && sample.validUntil <= now)) continue;
        // Calendar data never exposes event titles, locations, notes, attendees or source identifiers.
        const fact = busyOnly || kind === 'calendar' ? materialTime(sample, now) : sample;
        if (!fact?.text.trim()) continue;
        const session = kind === 'work' ? excerpt?.(sample) : undefined;
        items.push({
          id: randomUUID(), kind, title: fact.title.slice(0, 160), summary: fact.text.slice(0, 800),
          categories: sample.categories ?? [], until: sample.validUntil,
          current: session?.current ?? fileCurrent(sample),
          excerpt: busyOnly ? undefined : session,
          rosterSample: !busyOnly && ['files', 'lark', 'browser'].includes(kind) && fact === sample &&
            sample.title.length <= 160 && sample.text.length <= 800 && !sample.text.endsWith('…') ? sample : undefined,
        });
      }
    }
    const token = randomUUID();
    this.preview = { owner, revision, model, expires, token, current, items };
    return this.display(this.preview);
  }

  private display({ token, expires, model, items }: Preview): MaterialPreview {
    return { token, expires, model, items: items.map(({ id, kind, title, summary, excerpt, workExcerpt }) => ({
      id, kind, title, summary, ...(excerpt && { canExcerpt: true as const }), ...(workExcerpt && { workExcerpt }),
    })) };
  }

  excerpt(owner: string, token: string, id: string): MaterialPreview {
    const preview = this.preview;
    if (!preview || preview.owner !== owner || preview.token !== token || !preview.current()) throw outdated();
    const item = preview.items.find(row => row.id === id);
    if (!item?.excerpt || (item.until !== undefined && item.until <= Date.now())) throw outdated();
    const { read, current } = item.excerpt;
    const summary = read();
    if (!preview.current() || !current()) throw outdated();
    // Old selections, including a checked metadata row, must never authorize new content.
    const expanded = { ...item, id: randomUUID(), summary, current, excerpt: undefined, workExcerpt:true as const };
    this.preview = { ...preview, token: randomUUID(), items: preview.items.map(row => row === item ? expanded : row) };
    return this.display(this.preview);
  }

  select(owner: string, token: string, ids: string[], permits: (categories: DataClass[]) => boolean,
    onceFor?: string): MaterialSelection {
    const preview = this.preview;
    if (!preview || preview.owner !== owner || preview.token !== token || !preview.current()) throw outdated();
    if (!Array.isArray(ids) || !ids.length || ids.length > 8 || new Set(ids).size !== ids.length) throw rangeError();
    const picks = preview.items.filter(item => ids.includes(item.id));
    if (picks.length !== ids.length) throw rangeError();
    if (onceFor !== undefined && onceFor !== preview.model) throw outdated();
    // Only this immutable, previewed text has its own apps consent. Keep every
    // other requirement on the normal model path, including conversation access.
    // Neither tools nor other references receive or consult this ticket.
    const required = new Set<DataClass>(['chat', 'apps', ...picks.flatMap(item => item.categories)]);
    if (onceFor !== undefined) required.delete('apps');
    const categories = [...required];
    if (!permits(categories)) throw Error('请先在「外部模型」确认主对话模型可以使用对话与附件、应用信息及所选资料。');
    const { revision, model, current: active } = preview;
    const checks = picks.map(item => item.current);
    const current = () => active() && checks.every(check => !check || check());
    if (!current()) throw outdated();
    const expires = Math.min(preview.expires, ...picks.map(item => item.until ?? preview.expires));
    if (expires <= Date.now()) throw outdated();
    const selection = {
      owner, revision, model, expires, token: randomUUID(),
      labels: picks.map(item => item.kind === 'calendar' ? item.summary :
        item.workExcerpt ? item.title + ' · 用户摘录' : item.title),
    };
    // Only the exact displayed text of the selected rows may reach the model.
    this.selected = {
      ...selection, current, categories,
      text: JSON.stringify(picks.map(({ kind, title, summary }) => ({ source: sourceLabels[kind], title, summary }))),
      rosterSamples: picks.flatMap(item => item.rosterSample ? [item.rosterSample] : []),
    };
    this.preview = undefined;
    return selection;
  }

  claim(owner: string, token: string) {
    const item = this.selected;
    if (!item || item.owner !== owner || item.token !== token) throw outdated();
    this.selected = undefined;
    const current = () => item.current() && item.expires > Date.now();
    if (!current()) throw outdated();
    return { text: item.text, categories: item.categories, current };
  }

  rosterEvidence(owner: string, token: string) {
    const item = this.selected;
    if (!item || item.owner !== owner || item.token !== token) throw outdated();
    const current = () => item.current() && item.expires > Date.now();
    if (!current()) throw outdated();
    return { samples: item.rosterSamples, current, expires: item.expires };
  }

  discard(owner: string, token: string) {
    if (this.selected?.owner === owner && this.selected.token === token) this.selected = undefined;
    if (this.preview?.owner === owner && this.preview.token === token) this.preview = undefined;
  }

  prune() {
    if (this.selected && this.selected.expires <= Date.now()) this.selected = undefined;
    if (this.preview && this.preview.expires <= Date.now()) this.preview = undefined;
  }

  reset() {
    this.generation++;
    this.selected = undefined;
    this.preview = undefined;
  }
}
