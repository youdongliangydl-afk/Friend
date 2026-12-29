import { randomUUID } from 'node:crypto';
import { realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, sep } from 'node:path';
import type { CompanionPrefs, SensePreview, SensePreviewCommand } from './companion-contract';
import { createCompanionSense, type SenseRecord, type SenseWindow } from './companion-sense';

type Options = {
  prefs: CompanionPrefs;
  check: () => void;
  onRecord: (record: SenseRecord) => void;
  pick?: (extension: 'txt'|'jpg') => Promise<string|undefined>;
  root: string;
};
type PreviewSession = {
  view: SensePreview;
  choices: Map<string, SenseWindow>;
  check: () => void;
  busy: boolean;
};
const invalid = () => Error('窗口、授权或预览已变化，请重新选择。');

/** A single short-lived local preview. Only the chosen snapshot can be exported. */
export class CompanionSensePreview {
  private session?: PreviewSession;
  private expiry?: ReturnType<typeof setTimeout>;
  constructor(private readonly sense = createCompanionSense(), private readonly now = Date.now) {}
  reset() {
    clearTimeout(this.expiry);
    this.session = undefined;
  }
  private current(session: PreviewSession) {
    session.check();
    if (this.session !== session || this.now() >= session.view.expires) throw invalid();
  }
  async command(c: SensePreviewCommand, options: Options): Promise<{sensePreview?:SensePreview;message?:string}> {
    if (c.action === 'discard') {
      if (this.session?.view.token === c.token) this.reset();
      return {};
    }
    options.check();
    const { prefs } = options;
    if (!prefs.sensing || prefs.suspended || (prefs.suspendedUntil ?? 0) > this.now()) throw invalid();
    if (c.action === 'list') {
      this.reset();
      const session: PreviewSession = {
        view:{token:randomUUID(), expires:this.now()+60_000, windows:[]},
        choices:new Map(), check:options.check, busy:true,
      };
      this.session = session;
      this.expiry = setTimeout(() => this.reset(), 60_000);
      this.expiry.unref();
      try {
        const check = () => this.current(session);
        const rows = await this.sense.listSenseWindows(prefs, {signal:AbortSignal.timeout(10_000),check});
        check();
        for (const row of rows) {
          const rule = prefs.apps.find(app => app.bundle.toLowerCase() === row.bundle.toLowerCase());
          if (!rule || (rule.level !== 'window' && rule.level !== 'content')) continue;
          const id = randomUUID();
          session.choices.set(id, row);
          session.view.windows.push({id,label:[row.name,row.title].filter(Boolean).join(' · '),
            content:rule.level === 'content',vision:rule.vision});
        }
        if (!session.choices.size) throw Error('没有可预览的已授权窗口。请检查窗口与系统权限。');
        session.busy = false;
        return {sensePreview:session.view};
      } catch (error) {
        if (this.session === session) this.reset();
        throw error;
      }
    }
    const session = this.session;
    if (!session || c.token !== session.view.token || session.busy) throw invalid();
    const check = () => { options.check(); this.current(session); };
    check();
    session.busy = true;
    try {
      if (c.action === 'read') {
        const target = session.choices.get(c.id);
        const item = session.view.windows.find(w => w.id === c.id);
        const picture = c.format === 'image';
        if (!item || !target || !(picture ? item.vision : c.format === 'text' && item.content)) throw invalid();
        const result = await this.sense.captureContext(prefs, {
          signal:AbortSignal.timeout(10_000), check, manual:true, target,
          previewVision:picture, textOnly:!picture, onRecord:options.onRecord,
        });
        check();
        const value = picture ? result?.image : result?.text;
        if (!value) throw Error('窗口不可用或内容受到保护，未读取资料。');
        // A fresh ticket binds the Save button to exactly what was shown.
        session.view = {token:randomUUID(),expires:session.view.expires,windows:[item],
          ...(picture ? {image:value} : {text:value})};
        session.choices.clear();
        return {sensePreview:session.view};
      }
      if (c.action !== 'save' || !options.pick) throw invalid();
      const { image, text } = session.view;
      if (!image && !text) throw invalid();
      const extension = image ? 'jpg' : 'txt';
      const file = await options.pick(extension);
      check();
      if (!file) return {sensePreview:session.view};
      const status = await this.sense.senseSystemStatus();
      check();
      if (status.locked || !status.window || !(image ? status.vision : status.content)) throw invalid();
      try {
        if (!isAbsolute(file) || extname(file).toLowerCase() !== '.'+extension) throw invalid();
        const root = realpathSync(options.root);
        const parent = realpathSync(dirname(file));
        if (parent === root || parent.startsWith(root+sep)) throw invalid();
        const bytes = image ? Buffer.from(image.slice('data:image/jpeg;base64,'.length),'base64') : text!;
        writeFileSync(join(parent,basename(file)), bytes, {flag:'wx',mode:0o600});
      } catch {
        throw Error('未保存。请在助理数据目录外选择新的 .'+extension+' 文件。');
      }
      this.reset();
      return {message:'已另存到本机，预览已关闭。'};
    } finally {
      session.busy = false;
    }
  }
}
