import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { StoredSession } from './catalog';
import {
  projectMatters, preparationMatter, readPortableGoal, readPortableMatter,
  readPortableMemory, readPortableRule, type LegacyData,
} from './companion-data-archive';
import {
  exportConversation, inRange, planConversation, readConversation, readPortableMessage,
  stageConversation, transcriptSignature, type DataRange, type PortableMessage,
} from './companion-data-conversation';
import {
  invalidBackup, loadDataFile, portableText, record, rows, safeDirectory, saveDataFile,
  timestamp, type Redact,
} from './companion-data-format';
import {
  dataKinds, type CompanionDataPreview, type DataCommand, type DataKind, type Goal, type PortableMatter,
} from './companion-contract';
import type { CompanionPolicy } from './companion-policy';
import { readableCopy, type PersonalProfile } from './companion-readable';
import type { CompanionWatches } from './companion-watches';
import type { CompanionGoals } from './companion-goals';
import type { Preparations } from './companion-preparations';
import type { PiHost } from './host';
import type { ForbiddenTopicRule, TextNote } from './text-memory-types';

export interface CompanionDataFiles {
  save(kind: 'export'|'backup'|'readable'): Promise<string | undefined>;
  open(): Promise<string | undefined>;
}
interface LegacyMatters {
  read(owner: string): LegacyData;
  inventory(owner: string): {id: string; at: number; created?: number}[];
  blocked(owner: string, ids: readonly string[], full: boolean): string | undefined;
  remove(owner: string, ids: readonly string[], full: boolean): () => void;
}
export interface CompanionDataOptions {
  files?: CompanionDataFiles;
  policy?: Pick<CompanionPolicy,'revision'|'get'|'update'>;
  goals: Pick<CompanionGoals, 'list'|'get'|'hasClaim'|'remove'|'restore'>;
  preparations: Pick<Preparations, 'exportData'|'dataSessions'|'purgeData'|'cleanup'>;
  watches?: Pick<CompanionWatches, 'list'|'remove'|'portable'>;
  legacy?: LegacyMatters;
  current?(owner: string): boolean;
  blocked?(owner: string): string | undefined;
  beforeEraseConversation?(owner: string, range: DataRange): void;
  afterClear?(owner: string): void;
  cleanupPreparation?(owner: string, sessionId: string, matterId: string): boolean | Promise<boolean>;
  now?: () => number;
}
type Scope = DataRange & { kinds: DataKind[]; includeProfile?: true };
type Counts = Record<DataKind, number>;
type Tombstone = {kind: DataKind; hash: string};
type Cutoff = {kind: DataKind; at: number};
interface PortableData {
  format: 'friend-personal-backup'|'friend-personal-export';
  version: 1;
  created: number;
  memories: TextNote[];
  profile?: PersonalProfile;
  conversation: PortableMessage[];
  matters: PortableMatter[];
  goals: Goal[];
  forbidden: ForbiddenTopicRule[];
  deleted: Tombstone[];
  cutoffs: Cutoff[];
}
type WriteAction = CompanionDataPreview['action'];
type Ticket = {
  id: string; owner: string; action: WriteAction; scope: Scope; signature: string; expires: number;
  backup?: PortableData;
};
type Result = {message: string; dataPreview?: CompanionDataPreview};
const ticketLife = 5 * 60_000;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hashPattern = /^[a-f0-9]{64}$/;
const transcriptName = /^[A-Za-z0-9_.-]{1,240}\.jsonl$/;
const isKind = (value: unknown): value is DataKind => dataKinds.some(kind => kind === value);
const entireRange = (range: DataRange) => range.since === undefined && range.until === undefined;

const nativeFiles: CompanionDataFiles = {
  async save(kind) {
    const { BrowserWindow, dialog } = await import('electron');
    const readable = kind === 'readable';
    const options = {
      title: readable ? '导出可阅读副本' : kind === 'backup' ? '创建 Friend 助理备份' : '导出 Friend 助理数据',
      defaultPath: (kind === 'backup' ? 'Friend 助理备份 ' : 'Friend 助理副本 ') + new Date().toISOString().slice(0, 10) +
        (readable ? '.txt' : '.json'),
      filters: readable ? [{name:'纯文本', extensions:['txt']}] : [{name: 'Friend JSON 文件', extensions: ['json']}],
    };
    const window = BrowserWindow.getFocusedWindow();
    const result = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
    return result.canceled ? undefined : result.filePath;
  },
  async open() {
    const { BrowserWindow, dialog } = await import('electron');
    const options: Electron.OpenDialogOptions = {
      title: '选择 Friend 助理备份', properties: ['openFile'],
      filters: [{name: 'Friend JSON 备份', extensions: ['json']}],
    };
    const window = BrowserWindow.getFocusedWindow();
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    return result.canceled ? undefined : result.filePaths[0];
  },
};

function scopeOf(cmd: DataCommand, full = false): Scope {
  if (!Array.isArray(cmd.kinds) || cmd.kinds.length > dataKinds.length || !cmd.kinds.every(isKind) ||
      (!full && !cmd.kinds.length)) throw Error('请选择有效的数据类别。');
  const { since, until } = cmd;
  if ((since !== undefined && !timestamp(since)) || (until !== undefined && !timestamp(until)) ||
      (since !== undefined && until !== undefined && since > until) || (full && (since !== undefined || until !== undefined)))
    throw Error('请选择有效的时间范围。');
  if (cmd.includeProfile !== undefined && (cmd.includeProfile !== true || full || !entireRange(cmd) ||
    !cmd.kinds.includes('memories'))) throw Error('个人资料与关注规则只可随全部时间的记忆一起处理。');
  return { kinds: full ? [...dataKinds] : dataKinds.filter(kind => cmd.kinds.includes(kind)), since, until,
    ...(cmd.includeProfile && {includeProfile:true as const}) };
}

function readBackup(value: unknown, redact: Redact): PortableData {
  if (!record(value) || value.format !== 'friend-personal-backup' || value.version !== 1 || !timestamp(value.created))
    return invalidBackup();
  const backup: PortableData = {
    format: value.format, version: 1, created: value.created,
    memories: rows(value.memories, item => readPortableMemory(item, redact)),
    conversation: rows(value.conversation, item => readPortableMessage(item, redact)),
    matters: rows(value.matters, item => readPortableMatter(item, redact)),
    goals: rows(value.goals, item => readPortableGoal(item, redact)),
    forbidden: rows(value.forbidden, item => readPortableRule(item, redact)),
    deleted: rows(value.deleted, item => {
      if (!record(item) || !isKind(item.kind) || typeof item.hash !== 'string' || !hashPattern.test(item.hash))
        return invalidBackup();
      return {kind: item.kind, hash: item.hash};
    }),
    cutoffs: rows(value.cutoffs, item => {
      if (!record(item) || !isKind(item.kind) || !timestamp(item.at) || item.at > Number(value.created))
        return invalidBackup();
      return {kind: item.kind, at: item.at};
    }),
  };
  for (const list of [backup.memories, backup.conversation, backup.matters, backup.goals]) {
    if (new Set(list.map(item => item.id)).size !== list.length) invalidBackup();
  }
  return backup;
}

export class CompanionDataService {
  private readonly db;
  private readonly files: CompanionDataFiles;
  private readonly now: () => number;
  private ticket?: Ticket;
  private running = false;

  constructor(private readonly host: PiHost, private readonly options: CompanionDataOptions) {
    this.db = host.catalog.db;
    this.files = options.files ?? nativeFiles;
    this.now = options.now ?? Date.now;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pi_companion_data_archive(
        owner TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(owner,id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pi_companion_data_deleted(
        owner TEXT NOT NULL, kind TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(owner,kind,hash)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pi_companion_data_cutoffs(
        owner TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(owner,kind)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pi_companion_data_erase_files(
        owner TEXT NOT NULL, name TEXT NOT NULL, identity TEXT, PRIMARY KEY(owner,name)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS memory_forgotten(topic_hash TEXT PRIMARY KEY, at INTEGER NOT NULL) STRICT;
    `);
    this.finishErasingFiles();
  }

  restoredMatters(owner: string): PortableMatter[] {
    this.owner(owner);
    return this.db.prepare('SELECT body FROM pi_companion_data_archive WHERE owner=? ORDER BY rowid DESC')
      .all(owner).map(row => JSON.parse(String(row.body)) as PortableMatter);
  }

  async run(owner: string, cmd: DataCommand): Promise<Result> {
    this.owner(owner);
    if (this.running) throw Error('另一项数据操作正在处理，请稍后重试。');
    this.running = true;
    try {
      switch (cmd.action) {
        case 'preview':
          this.ticket = undefined;
          return this.previewDelete(owner, scopeOf(cmd, cmd.previewFor === 'clear'), cmd.previewFor === 'clear' ? 'clear' : 'delete');
        case 'export':
        case 'backup':
          this.ticket = undefined;
          return await this.save(owner, cmd.action, scopeOf(cmd, cmd.action === 'backup'), cmd.readable === true);
        case 'delete':
        case 'clear':
          return await this.erase(owner, scopeOf(cmd, cmd.action === 'clear'), cmd.action, cmd.ticket);
        case 'restore':
          if (cmd.ticket !== undefined) return await this.restore(owner, scopeOf(cmd, true), cmd.ticket);
          this.ticket = undefined;
          return await this.previewRestore(owner, scopeOf(cmd, true));
        default:
          throw Error('无效的数据操作。');
      }
    } finally {
      this.running = false;
    }
  }

  private owner(id: string) {
    if (this.options.current && !this.options.current(id))
      throw Error('助理已切换，请重新打开数据管理。');
    const session = this.host.catalog.get(id);
    if (session.kind !== 'assistant' || session.archived || session.parentId || session.isChild)
      throw Error('助理已切换，请重新打开数据管理。');
    return session;
  }

  private table(name: string) {
    return !!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
  }

  private memoryNotes(owner: StoredSession, scope: Scope) {
    const kinds = scope.kinds;
    return kinds.includes('memories') ? this.host.textMemory.list().filter(note =>
      (note.scope === 'global' || note.scope === 'session' && note.scopeId === owner.id) &&
      inRange(note.sourceAt ?? note.updatedAt, scope)
    ) : [];
  }

  private fullBlocked(session: StoredSession) {
    const blocked = this.options.blocked?.(session.id);
    if (blocked) return blocked;
    if (session.quota || this.host.pluginBusy(session.id) ||
        this.host.pending(session.id).length || this.host.catalog.queue(session.id).length ||
        this.host.catalog.unresolved(session.id).length ||
        this.table('mac_delivery_drafts') &&
        this.db.prepare("SELECT 1 FROM mac_delivery_drafts WHERE ownerId=? AND state IN ('review','sending','unknown')")
          .get(session.id))
      return '助理仍在执行，或有待确认、待核实的操作。处理完成后请重新预览。';
    if (session.goal?.status === 'active') return '请先暂停主对话中的目标，再管理数据。';
    return undefined;
  }

  private personalProfile(id: string, redact: Redact = text => text): PersonalProfile {
    if (!this.options.policy) throw Error('个人资料暂不可用，请重新打开设置。');
    const { name, role, recentGoal, focus, exclude } = this.options.policy.get(id);
    return { name:redact(name), role:redact(role), recentGoal:recentGoal && redact(recentGoal),
      focus:focus.map(redact), exclude:exclude.map(redact) };
  }

  private deletePlan(id: string, scope: Scope, action: 'delete'|'clear') {
    const owner = this.owner(id);
    const clear = action === 'clear';
    const profile = scope.includeProfile || (clear && this.options.policy) ? this.personalProfile(id) : undefined;
    const profileCounts = profile && {
      fields:[profile.name,profile.role,profile.recentGoal].filter(Boolean).length,
      rules:profile.focus.length + profile.exclude.length,
    };
    const notes = this.memoryNotes(owner, scope);
    const events = this.host.catalog.eventIds(id);
    const history = scope.kinds.includes('conversation') ? readConversation(this.host, owner) : undefined;
    const conversation = planConversation(history, events, scope);
    const reportIds = scope.kinds.includes('conversation') && this.table('pi_personal_delivery_reports')
      ? this.db.prepare(`
          SELECT delegation AS id FROM pi_personal_delivery_reports
          WHERE owner=? AND json_extract(data,'$.at') BETWEEN ? AND ? ORDER BY delegation
        `).all(id, scope.since ?? 0, scope.until ?? Number.MAX_SAFE_INTEGER).map(row => String(row.id))
      : [];
    const matters = scope.kinds.includes('matters');
    const legacy = matters ? this.options.legacy?.inventory(id).filter(item => inRange(item.created ?? item.at, scope)) ?? [] : [];
    const legacyIds = [...new Set(legacy.map(item => item.id))].sort();
    const archived = matters ? this.restoredMatters(id).filter(item => inRange(item.created, scope)) : [];
    const goals = matters ? this.options.goals.list(id).filter(item => inRange(item.created ?? item.updated, scope)) : [];
    const watches = matters ? this.options.watches?.list(id).filter(w => inRange(w.created, scope)) ?? [] : [];
    const goalIds = entireRange(scope) ? undefined : goals.map(goal => goal.id);
    const preparations = matters ? this.options.preparations.dataSessions(id, scope.since, scope.until, goalIds) : [];
    const counts = {
      memories: notes.length, conversation: conversation.count + reportIds.length,
      matters: new Set([...legacyIds, ...watches.map(item => item.id), ...archived.map(item => item.id), ...goals.map(item => item.id),
        ...preparations.filter(item => item.state === 'ready' || item.state === 'adopted').map(item => item.id)]).size,
    };
    const blocked = this.fullBlocked(owner) ??
      (matters ? this.options.legacy?.blocked(id, legacyIds, clear) : undefined) ??
      (goals.some(goal => this.options.goals.hasClaim(id, goal.id)) || preparations.some(item => item.state === 'pending')
        ? '有准备事项或长期目标正在执行，待本轮工作结束后请重新预览。' : undefined);
    const signature = digest({
      owner: [owner.id, owner.file, owner.updated], history: transcriptSignature(history),
      notes: notes.map(note => [note.id, note.version]), reports: reportIds, legacy, archived, goals, watches, preparations,
      profile, policyRevision: profile && this.options.policy?.revision(id),
    });
    return {owner, notes, history, conversation, reportIds, legacyIds, archived, goals, watches, goalIds, preparations, counts, profileCounts,
      removesExclusions: !!profile?.exclude.length, signature, blocked};
  }

  private issue(owner: string, action: WriteAction, scope: Scope, signature: string, counts: Counts,
    details: string[], blocked?: string, backup?: PortableData): Result {
    const id = randomUUID();
    this.ticket = blocked ? undefined : {id, owner, action, scope, signature, expires: this.now() + ticketLife, backup};
    return {message: '', dataPreview: {ticket: id, action, counts, details, blocked}};
  }

  private confirm(owner: string, action: WriteAction, scope: Scope, id?: string) {
    const ticket = this.ticket;
    if (!id || !ticket || ticket.id !== id || ticket.owner !== owner || ticket.action !== action ||
        ticket.expires <= this.now() || JSON.stringify(ticket.scope) !== JSON.stringify(scope))
      throw Error('确认信息已失效，请重新预览操作范围。');
    this.ticket = undefined;
    return ticket;
  }

  private previewDelete(owner: string, scope: Scope, action: 'delete'|'clear') {
    const plan = this.deletePlan(owner, scope, action);
    const details = [
      ...(scope.kinds.includes('memories') ? ['删除个人记忆、版本及其本机索引，保留禁记规则。'] : []),
      ...(plan.profileCounts ? ['清除称呼、身份、近期目标与重点关注、不推荐规则。此前排除的内容可能重新出现。'] : []),
      ...(scope.kinds.includes('conversation') ? ['按完整轮次删除主对话及相关附件、摘要和所选日期的主对话汇报。'] : []),
      ...(scope.kinds.includes('matters') ? ['按事项创建日期删除事项、准备成果和长期目标，保留原项目、Work 会话及用户文件。'] : []),
      ...(action === 'clear' ? ['同时重置本机个人助理设置与来源授权。'] : []),
    ];
    const result = this.issue(owner, action, scope, plan.signature, plan.counts, details, plan.blocked);
    if (result.dataPreview && plan.profileCounts) {
      result.dataPreview.profileCounts = plan.profileCounts;
      result.dataPreview.removesExclusions = plan.removesExclusions;
    }
    return result;
  }

  private async save(id: string, kind: 'backup'|'export', scope: Scope, readable: boolean) {
    if (readable && kind !== 'export') throw Error('可阅读副本不能用作备份。');
    const path = await this.files.save(readable ? 'readable' : kind);
    if (!path) return {message: kind === 'backup' ? '已取消创建备份。' : '已取消导出。'};
    const owner = this.owner(id);
    const redact = portableText(this.host);
    const selected = scope.kinds;
    const includeMatters = selected.includes('matters');
    const backup = kind === 'backup';
    const memory = selected.includes('memories');
    const legacy = includeMatters ? this.options.legacy?.read(id) : undefined;
    const matterItems = includeMatters ? [
      ...this.restoredMatters(id), ...(this.options.watches?.portable(id) ?? []), ...(legacy ? projectMatters(this.db, id, legacy, redact) : []),
      ...this.options.preparations.exportData(id).filter(item => !item.goalId).map(item => preparationMatter(item, redact)),
    ] : [];
    const matters = [...new Map(matterItems.map(item => [item.id, item])).values()]
      .filter(item => inRange(item.created, scope)).map(item => readPortableMatter(item, redact));
    const data: PortableData = {
      format: backup ? 'friend-personal-backup' : 'friend-personal-export',
      version: 1, created: this.now(),
      memories: this.memoryNotes(owner, scope).map(note => readPortableMemory(note, redact)),
      ...(scope.includeProfile && {profile:this.personalProfile(id, redact)}),
      conversation: selected.includes('conversation')
        ? exportConversation(readConversation(this.host, owner), this.host.catalog.eventIds(id), scope, redact)
        : [],
      matters,
      goals: includeMatters ? this.options.goals.list(id).filter(goal => inRange(goal.created ?? goal.updated, scope))
        .map(goal => readPortableGoal(goal, redact)) : [],
      forbidden: backup && memory ? this.host.textMemory.forbiddenRules().map(rule => readPortableRule(rule, redact)) : [],
      deleted: backup ? this.deleted(id) : [],
      cutoffs: backup ? this.cutoffs(id) : [],
    };
    saveDataFile(this.host.root, path, readable ? readableCopy(data, selected) : JSON.stringify(data, null, 2) + '\n');
    return {message: backup ? '助理备份已保存。' : '所选数据已导出。'};
  }

  private async erase(id: string, scope: Scope, action: 'delete'|'clear', ticketId?: string) {
    const ticket = this.confirm(id, action, scope, ticketId);
    const initial = this.deletePlan(id, scope, action);
    this.assertPlan(ticket, initial);
    if (scope.kinds.includes('conversation')) await this.host.release(id);
    const plan = this.deletePlan(id, scope, action);
    this.assertPlan(ticket, plan);
    const full = action === 'clear';
    const clearConversation = scope.kinds.includes('conversation') && entireRange(scope);
    const clearMemories = scope.kinds.includes('memories');
    const clearMatters = scope.kinds.includes('matters');
    let finishLegacy: (() => void) | undefined;
    const stage = plan.conversation.removed.size || clearConversation && plan.history
      ? this.stage(plan.owner, plan.history, plan.conversation.kept)
      : undefined;
    try {
      this.host.catalog.atomic(() => {
        if (scope.includeProfile) {
          // This policy shares the catalog DB. A failed preference update rolls back the entire erase.
          if (!this.options.policy) throw Error('个人资料暂不可用。');
          this.options.policy.update(id, {name:'', role:'', recentGoal:'', focus:[], exclude:[]});
        }
        for (const note of plan.notes) {
          this.host.textMemory.remove(note.id, note.version);
          this.rememberRemoval(id, 'memories', note.id);
          this.forgetTopic(note);
        }
        if (clearMemories && entireRange(scope))
          this.forgetTopic({id: 'forest_summary_v1', scope: 'global', scopeId: '*', topic: '个人偏好'});
        if (stage) this.installTranscript(plan.owner, stage);
        if (scope.kinds.includes('conversation')) {
          this.options.beforeEraseConversation?.(id, {since: scope.since, until: scope.until});
          this.eraseConversation(plan, clearConversation);
        }
        if (clearMatters) {
          for (const watch of plan.watches) {
            if (!this.options.watches?.remove(id, watch.id)) throw Error('跟进状态已改变，请重新预览。');
            this.rememberRemoval(id, 'matters', watch.id);
          }
          for (const goal of plan.goals) {
            if (!this.options.goals.remove(id, goal.id)) throw Error('目标状态已改变，请重新预览。');
            this.rememberRemoval(id, 'matters', goal.id);
          }
          this.options.preparations.purgeData(id, scope.since, scope.until, plan.goalIds, full);
          for (const item of plan.preparations) this.rememberRemoval(id, 'matters', item.id);
          for (const item of plan.archived) {
            this.db.prepare('DELETE FROM pi_companion_data_archive WHERE owner=? AND id=?').run(id, item.id);
            this.rememberRemoval(id, 'matters', item.id);
          }
          finishLegacy = this.options.legacy?.remove(id, plan.legacyIds, full);
          for (const legacyId of plan.legacyIds) this.rememberRemoval(id, 'matters', legacyId);
        }
        if (entireRange(scope)) {
          for (const kind of scope.kinds) this.recordCutoff(id, kind, this.now());
        }
      });
    } catch (error) {
      this.finishErasingFiles(id);
      throw error;
    }
    if (stage) this.host.catalog.sessions.set(id, stage.session);
    if (clearMemories || scope.kinds.includes('conversation')) {
      this.host.curation?.forget(id);
      this.host.textMemory.refreshMirror();
    }
    let remaining = !this.finishErasingFiles(id);
    try {
      finishLegacy?.();
    } catch {
      remaining = true;
    }
    let settingsCleared = true;
    if (full) {
      try { this.options.afterClear?.(id); }
      catch { settingsCleared = false; }
    }
    this.host.changed(id);
    if (clearMatters && this.options.cleanupPreparation)
      await this.options.preparations.cleanup(id, this.options.cleanupPreparation);
    const message = !settingsCleared ? '助理记录已清除，部分设置未能重置。' :
      full ? '助理数据已清空。' : '所选助理数据已删除。';
    return {message: remaining ? message + ' 部分本机文件仍待清理。' : message};
  }

  private assertPlan(ticket: Ticket, plan: {signature: string; blocked?: string}) {
    if (plan.blocked) throw Error(plan.blocked);
    if (ticket.signature !== plan.signature)
      throw Error('预览后的数据已有变化，请重新核对范围再确认。');
  }

  private forgetTopic(note: Pick<TextNote, 'id'|'scope'|'scopeId'|'topic'>) {
    const save = this.db.prepare(`
      INSERT INTO memory_forgotten VALUES(?,?)
      ON CONFLICT(topic_hash) DO UPDATE SET at=MAX(at,excluded.at)
    `);
    save.run(digest([note.scope, note.scopeId, note.topic.trim().replace(/\s+/g, ' ').toLowerCase()]), this.now());
    if (note.id === 'forest_summary_v1') save.run('legacy-summary', this.now());
  }

  private eraseConversation(plan: ReturnType<CompanionDataService['deletePlan']>, full: boolean) {
    const id = plan.owner.id;
    const selected = plan.conversation.removed;
    const requests = new Set<string>();
    for (const row of this.db.prepare('SELECT request_id,entry_id FROM pi_input_receipts WHERE sid=?').all(id)) {
      if (full || selected.has(String(row.entry_id))) requests.add(String(row.request_id));
    }
    for (const row of this.db.prepare('SELECT request_id,entry_id FROM assistant_events WHERE sid=?').all(id)) {
      if (full || selected.has(String(row.entry_id))) requests.add(String(row.request_id));
    }
    for (const row of this.db.prepare('SELECT request_id,entry_id FROM pi_input_handoffs WHERE sid=?').all(id)) {
      if (full || selected.has(String(row.entry_id))) requests.add(String(row.request_id));
    }
    for (const request of requests) {
      this.db.prepare('DELETE FROM pi_input_receipts WHERE sid=? AND request_id=?').run(id, request);
      this.db.prepare('DELETE FROM assistant_events WHERE sid=? AND request_id=?').run(id, request);
      this.db.prepare('DELETE FROM pi_input_handoffs WHERE sid=? AND request_id=?').run(id, request);
      this.db.prepare('DELETE FROM commands WHERE sid=? AND id=?').run(id, request);
      if (this.table('pi_personal_quiet_turns'))
        this.db.prepare('DELETE FROM pi_personal_quiet_turns WHERE owner=? AND request=?').run(id, request);
    }
    for (const entry of selected) {
      this.db.prepare('DELETE FROM message_annotations WHERE sid=? AND entry_id=?').run(id, entry);
      this.rememberRemoval(id, 'conversation', entry);
    }
    for (const report of plan.reportIds)
      this.db.prepare('DELETE FROM pi_personal_delivery_reports WHERE owner=? AND delegation=?').run(id, report);
    if (full) {
      this.db.prepare('DELETE FROM commands WHERE sid=?').run(id);
      this.db.prepare('DELETE FROM message_annotations WHERE sid=?').run(id);
      this.db.prepare('DELETE FROM decisions WHERE sid=?').run(id);
      this.host.draftMaterials.revoke(id);
      if (this.table('pi_personal_quiet_turns'))
        this.db.prepare('DELETE FROM pi_personal_quiet_turns WHERE owner=?').run(id);
      if (this.table('ptc_checkpoints'))
        this.db.prepare('DELETE FROM ptc_checkpoints WHERE sid=?').run(id);
    }
    if (selected.size || full) this.removeMemorySources(id, selected, full);
  }

  private removeMemorySources(owner: string, removed: Set<string>, full: boolean) {
    if (!this.table('text_memory_notes')) return;
    const belongs = (source: Record<string, unknown>) => source.sid === owner && (full || removed.has(String(source.entryId)));
    for (const table of ['text_memory_notes', 'text_memory_versions']) {
      const drop = this.db.prepare('UPDATE ' + table + ' SET evidence=?,sources=? WHERE id=? AND version=?');
      for (const row of this.db.prepare('SELECT id,version,evidence,sources FROM ' + table).all()) {
        const evidence = JSON.parse(String(row.evidence)) as Record<string, unknown>[];
        const sources = row.sources ? JSON.parse(String(row.sources)) as Record<string, unknown>[] : [];
        const kept = evidence.filter(item => !belongs(item));
        const next = sources.map(item => belongs(item)
          ? {name: item.name, at: item.at, unavailable: true}
          : item);
        if (kept.length === evidence.length && !sources.some(belongs)) continue;
        if (!sources.some(belongs)) next.push({name: '对话记录', unavailable: true});
        drop.run(JSON.stringify(kept), JSON.stringify(next), row.id, row.version);
      }
    }
    const drop = this.db.prepare('DELETE FROM text_memory_fragments WHERE sid=? AND entry_id=?');
    for (const entry of removed) drop.run(owner, entry);
    if (full) this.db.prepare('DELETE FROM text_memory_fragments WHERE sid=?').run(owner);
  }

  private deleted(owner: string): Tombstone[] {
    return this.db.prepare('SELECT kind,hash FROM pi_companion_data_deleted WHERE owner=? ORDER BY kind,hash')
      .all(owner) as unknown as Tombstone[];
  }

  private cutoffs(owner: string): Cutoff[] {
    return this.db.prepare('SELECT kind,at FROM pi_companion_data_cutoffs WHERE owner=? ORDER BY kind')
      .all(owner) as unknown as Cutoff[];
  }

  private rememberRemoval(owner: string, kind: DataKind, id: string) {
    this.db.prepare('INSERT OR IGNORE INTO pi_companion_data_deleted VALUES(?,?,?)').run(owner, kind, digest(id));
  }

  private recordCutoff(owner: string, kind: DataKind, at: number) {
    this.db.prepare(`
      INSERT INTO pi_companion_data_cutoffs VALUES(?,?,?)
      ON CONFLICT(owner,kind) DO UPDATE SET at=MAX(at,excluded.at)
    `).run(owner, kind, at);
  }

  private async previewRestore(owner: string, scope: Scope) {
    const path = await this.files.open();
    if (!path) return {message: '已取消导入备份。'};
    this.owner(owner);
    let parsed: unknown;
    try {
      parsed = JSON.parse(loadDataFile(this.host.root, path));
    } catch (error) {
      if (error instanceof SyntaxError) invalidBackup();
      throw error;
    }
    const backup = readBackup(parsed, portableText(this.host));
    const plan = this.restorePlan(owner, backup);
    const total = backup.memories.length + backup.conversation.length + backup.matters.length + backup.goals.length;
    const additions = Object.values(plan.counts).reduce((sum, value) => sum + value, 0);
    return this.issue(owner, 'restore', scope, plan.signature, plan.counts, [
      `预计新增 ${additions} 条，跳过 ${total - additions} 条已有、已删除或受禁记规则限制的记录。`,
      '导入可迁移的记忆、主对话文字、事项历史和可核对的文字成果。原项目文件与图片请通过原位置迁移。',
      '已有数据以本机记录为准。备份中的禁记与删除记录会继续生效。',
      '迁移后的事项归入只读历史。未结束的长期目标恢复为暂停，服务与执行权限需重新确认。',
    ], plan.blocked, backup);
  }

  private restorePlan(id: string, backup: PortableData) {
    const owner = this.owner(id);
    const history = readConversation(this.host, owner);
    const existingEntries = new Set(history?.entries.map(entry => entry.id));
    const existingNotes = this.db.prepare('SELECT id,version FROM text_memory_notes ORDER BY id').all();
    const noteIds = new Set(existingNotes.map(row => String(row.id)));
    const existingMatters = [
      ...this.restoredMatters(id), ...(this.options.legacy?.inventory(id) ?? []),
      ...this.options.preparations.dataSessions(id), ...this.options.goals.list(id), ...(this.options.watches?.list(id) ?? []),
    ];
    const matterIds = new Set(existingMatters.map(item => item.id));
    const localDeleted = this.deleted(id);
    const localCutoffs = this.cutoffs(id);
    const deleted = new Set([...localDeleted, ...backup.deleted].map(row => row.kind + ':' + row.hash));
    const cutoffs = new Map<DataKind, number>();
    for (const row of [...localCutoffs, ...backup.cutoffs])
      cutoffs.set(row.kind, Math.max(row.at, cutoffs.get(row.kind) ?? -1));
    const canImport = (kind: DataKind, key: string, at: number) =>
      !deleted.has(kind + ':' + digest(key)) && at > (cutoffs.get(kind) ?? -1);
    const notes = backup.memories.filter(item => {
      const sourceAt = item.sourceAt ?? item.updatedAt;
      if (noteIds.has(item.id) || !canImport('memories', item.id, sourceAt) || !this.host.textMemory.canStore(item))
        return false;
      const remembered = this.db.prepare('SELECT at FROM memory_forgotten WHERE topic_hash=?').get(
        digest([item.scope, item.scope === 'global' ? '*' : id, item.topic.trim().replace(/\s+/g, ' ').toLowerCase()]),
      );
      return !remembered || sourceAt > Number(remembered.at);
    });
    const goals = backup.goals.filter(item =>
      !matterIds.has(item.id) && canImport('matters', item.id, item.created ?? item.updated));
    const matters = backup.matters.filter(item =>
      !matterIds.has(item.id) && canImport('matters', item.id, item.created));
    const conversation = backup.conversation.filter(item =>
      !existingEntries.has(item.id) && canImport('conversation', item.id, item.at));
    return {
      owner, history, conversation, notes, goals, matters,
      counts: {memories: notes.length, conversation: conversation.length, matters: matters.length + goals.length},
      blocked: this.fullBlocked(owner),
      signature: digest({
        owner: [owner.id, owner.file, owner.updated], history: transcriptSignature(history), existingNotes,
        existingMatters, localDeleted, localCutoffs, forbidden: this.host.textMemory.forbiddenRules(),
      }),
    };
  }

  private async restore(id: string, scope: Scope, ticketId: string) {
    const ticket = this.confirm(id, 'restore', scope, ticketId);
    const backup = ticket.backup;
    if (!backup) throw Error('备份预览已失效，请重新选择备份。');
    const initial = this.restorePlan(id, backup);
    this.assertPlan(ticket, initial);
    if (initial.conversation.length) await this.host.release(id);
    const plan = this.restorePlan(id, backup);
    this.assertPlan(ticket, plan);
    const stage = plan.conversation.length
      ? this.stage(plan.owner, plan.history, plan.history?.entries ?? [], plan.conversation)
      : undefined;
    let memoryCount = 0;
    let matterCount = 0;
    try {
      this.host.catalog.atomic(() => {
        for (const row of backup.deleted)
          this.db.prepare('INSERT OR IGNORE INTO pi_companion_data_deleted VALUES(?,?,?)').run(id, row.kind, row.hash);
        for (const row of backup.cutoffs) this.recordCutoff(id, row.kind, row.at);
        this.host.textMemory.restoreForbiddenRules(backup.forbidden);
        for (const note of plan.notes) {
          if (!this.host.textMemory.canStore(note)) continue;
          const {version: _version, ...data} = note;
          this.host.textMemory.apply({
            ...data, scopeId: note.scope === 'global' ? '*' : id,
            sourceAt: note.sourceAt ?? note.updatedAt,
          });
          memoryCount++;
        }
        if (stage) this.installTranscript(plan.owner, stage);
        for (const goal of plan.goals) {
          if (this.options.goals.restore(id, goal)) matterCount++;
        }
        for (const matter of plan.matters) {
          matterCount += Number(this.db.prepare('INSERT OR IGNORE INTO pi_companion_data_archive VALUES(?,?,?)')
            .run(id, matter.id, JSON.stringify(matter)).changes);
        }
      });
    } catch (error) {
      this.finishErasingFiles(id);
      throw error;
    }
    if (stage) this.host.catalog.sessions.set(id, stage.session);
    this.host.textMemory.refreshMirror();
    this.host.changed(id);
    const erasedFiles = this.finishErasingFiles(id);
    const summary = '已恢复 ' + memoryCount + ' 条记忆、' + plan.conversation.length + ' 条对话记录和 ' + matterCount + ' 项事项或目标。';
    return {message: erasedFiles ? summary : summary + ' 部分本机文件等待清理。'};
  }

  private stage(
    owner: StoredSession, history: ReturnType<typeof readConversation>, kept: ReturnType<typeof planConversation>['kept'],
    imported: PortableMessage[] = [],
  ) {
    try {
      return stageConversation(this.host, owner, history, kept, imported, name => {
        this.db.prepare('INSERT INTO pi_companion_data_erase_files VALUES(?,?,NULL)').run(owner.id, name);
      });
    } catch (error) {
      this.finishErasingFiles(owner.id);
      throw error;
    }
  }

  private installTranscript(old: StoredSession, stage: ReturnType<typeof stageConversation>) {
    const owner = old.id;
    if (old.file) {
      const info = lstatSync(old.file, {bigint: true});
      const identity = [info.dev, info.ino, info.size, info.ctimeNs].join(':');
      this.db.prepare('INSERT INTO pi_companion_data_erase_files VALUES(?,?,?)')
        .run(owner, basename(old.file), identity);
    }
    this.db.prepare('UPDATE sessions SET data=? WHERE id=?').run(JSON.stringify(stage.session), owner);
    this.db.prepare('DELETE FROM pi_companion_data_erase_files WHERE owner=? AND name=?').run(owner, stage.name);
  }

  private finishErasingFiles(owner?: string) {
    const pending = owner
      ? this.db.prepare('SELECT * FROM pi_companion_data_erase_files WHERE owner=?').all(owner)
      : this.db.prepare('SELECT * FROM pi_companion_data_erase_files').all();
    let allErased = true;
    for (const { owner, name, identity } of pending) {
      try {
        if (typeof name !== 'string' || !transcriptName.test(name))
          throw Error('会话文件名无效。');
        const dir = this.host.catalog.dir(String(owner));
        const path = join(dir, name);
        if ([...this.host.catalog.sessions.values()].some(session => session.file === path))
          throw Error('会话文件仍在使用。');
        const dirInfo = lstatSync(dir, {throwIfNoEntry: false});
        if (dirInfo && !safeDirectory(dir)) throw Error('会话文件目录已变化。');
        const info = dirInfo && lstatSync(path, {bigint: true, throwIfNoEntry: false});
        if (info) {
          const current = [info.dev, info.ino, info.size, info.ctimeNs].join(':');
          if (!info.isFile() || info.nlink !== 1n || identity !== null && identity !== current)
            throw Error('会话文件已变化。');
          unlinkSync(path);
        }
        this.db.prepare('DELETE FROM pi_companion_data_erase_files WHERE owner=? AND name=?').run(owner, name);
      } catch {
        allErased = false;
      }
    }
    return allErased;
  }
}
