import { randomUUID } from 'node:crypto';
import { isAbsolute, normalize } from 'node:path';
import { buildLocalProgress } from './local-progress';
import { LocalReviewStore, type LocalReviewOp } from './local-review-store';
import type { LocalDeskRequest, LocalDeskView, ObservedProjectPage } from './local-desk-contract';
import type { Message, Session, Snapshot } from './shared';

type DeskSnapshot = Pick<Snapshot, 'sessions' | 'tasks' | 'assistantId'>;
type DeskHost = {
  enabled(): boolean;
  snapshot(): DeskSnapshot;
  messages(id: string): readonly Message[];
  changed(): void;
  checkProject?(workspace: string): void;
  revokeWorkParticipation?(ownerId: string, scope: { sessionId: string } | { workspace: string }): void;
  beforeScopeChange?(owner: string, source: { workspace: string } | { sessionId: string }): void;
};
const fields = {
  read: [], project: ['enabled'], exclude: ['excluded'], add: ['text'], check: ['itemId', 'checked'],
  remove: ['itemId'], bind: ['sourceId', 'bound'], locate: ['sourceId'], openFile: ['sourceId', 'version'],
} as const;
function id(v: unknown) { return typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\s\x00-\x1f\x7f]/.test(v); }
function parse(raw: unknown): LocalDeskRequest {
  const invalid = () => { throw Error('工作台操作无效，请刷新后重试。'); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid();
  const record = raw as Record<string, unknown>;
  const op = record.op;
  if (typeof op !== 'string' || !Object.hasOwn(fields, op) || !id(record.sessionId)) return invalid();
  const allowed: readonly string[] = ['op', 'sessionId', ...(op === 'read' ? [] : ['ownerId']), ...fields[op as keyof typeof fields]];
  if (Object.keys(record).length !== allowed.length || !allowed.every(k => Object.hasOwn(record, k))) return invalid();
  if (op !== 'read' && !id(record.ownerId)) return invalid();
  for (const k of ['sourceId','itemId','version']) if (Object.hasOwn(record,k) && !id(record[k])) return invalid();
  for (const k of ['enabled','excluded','bound','checked']) if (Object.hasOwn(record,k) && typeof record[k] !== 'boolean') return invalid();
  if (op === 'add' && typeof record.text !== 'string') return invalid();
  return raw as LocalDeskRequest;
}
const empty = (): LocalDeskView => ({ownerId:null,canObserveProject:false,projectAllowed:false,sessionExcluded:false,rows:[],items:[],sources:[]});
function eligible(s: Session | undefined): s is Session {
  return !!s && (s.kind === 'chat' || s.kind === 'task') && !s.archived && !s.isChild && !s.parentId;
}
const PREVIEW_LIMIT = 64 * 1024;

/** Synchronous handler: scope check, source lookup and commit/return share a main-process turn. */
export class LocalDeskService {
  constructor(private readonly store: LocalReviewStore, private readonly host: DeskHost) {}
  /** Model-facing observation is deliberately narrower than the human board. Never return draft/goal text, files, writable IDs or checklist data. */
  observedStatuses(owner: string, offset = 0): ObservedProjectPage {
    if (!this.host.enabled()) throw Error('项目只读观察未启用。');
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) throw Error('偏移量无效。');
    const snap = this.host.snapshot();
    if (snap.assistantId !== owner || !snap.sessions.some(s => s.id === owner && s.kind === 'assistant' && !s.archived))
      throw Error('助理已切换，未返回任何状态。');
    const sessions = buildLocalProgress(snap, this.store.scope(owner)).filter(r => r.relation === 'observed');
    const page = sessions.slice(offset, offset + 20).map(({title,statusLabel,updated,owner:role}) => ({ title, status:statusLabel, updated, role }));
    return { scope:'仅已授权项目中的可见状态；不是所有会话。查看不构成交办。', untrusted:true, sessions:page,
      ...(offset+page.length<sessions.length && { nextOffset:offset+page.length }) };
  }
  handle(raw: unknown): LocalDeskView {
    const a = parse(raw);
    if (!this.host.enabled()) {
      if (a.op === 'read') return empty();
      throw Error('个人助理已关闭，未执行此操作。');
    }
    const snap = this.host.snapshot();
    const owner = snap.assistantId;
    const activeOwner = !!owner && snap.sessions.some(s => s.id === owner && s.kind === 'assistant' && !s.archived);
    const session = snap.sessions.find(s => s.id === a.sessionId);
    const assistantBoard = activeOwner && a.sessionId === owner && !!session && session.kind === 'assistant' && !session.archived;
    if (!session || (!eligible(session) && !assistantBoard)) throw Error('请从当前有效的普通或任务会话打开进度。');
    if (!activeOwner) {
      if (a.op === 'read') return empty();
      throw Error('请先打开当前个人助理。');
    }
    if (a.op !== 'read' && a.ownerId !== owner) throw Error('助理已切换，请重新打开工作台。');
    // The active owner may use the review board itself, but never as a project or excluded session.
    if (assistantBoard && (a.op === 'project' || a.op === 'exclude'))
      throw Error('不能在个人助理上直接设置项目观察或排除会话。');
    const workspace = session.workspace;
    const canObserveProject = !assistantBoard && !session.temporary && isAbsolute(workspace) && workspace !== '/' && normalize(workspace) === workspace;
    if (a.op === 'project' && !canObserveProject) throw Error('临时会话不能授予项目观察权限。');
    let scope = this.store.scope(owner);
    // Reconcile the old scope first as well as the new one: a stale binding cannot be revived by re-granting.
    let rows = buildLocalProgress(snap,scope);
    let keys = rows.map(r => r.id);
    let board = this.store.view(owner,keys);
    let mutated = false;
    if (a.op === 'project' || a.op === 'exclude') {
      if (a.op === 'project') {
        if (a.enabled) this.host.checkProject?.(workspace);
        if (scope.projects.includes(workspace) !== a.enabled)
          this.host.beforeScopeChange?.(owner, { workspace });
        scope = this.store.project(owner,workspace,a.enabled);
      } else {
        if (scope.excluded.includes(session.id) !== a.excluded)
          this.host.beforeScopeChange?.(owner, { sessionId: session.id });
        scope = this.store.exclude(owner,session.id,a.excluded);
        if (a.excluded) this.host.revokeWorkParticipation?.(owner,{sessionId:session.id});
      }
      rows = buildLocalProgress(snap,scope);
      keys = rows.map(r=>r.id);
      board = this.store.view(owner,keys);
      mutated = true;
    }
    let operation: LocalReviewOp | undefined;
    let preview: LocalDeskView['preview'];
    const opId = randomUUID();
    switch(a.op) {
      case 'add': operation = {type:'item.add',opId,text:a.text}; break;
      case 'check': operation = {type:'item.setChecked',opId,itemId:a.itemId,checked:a.checked}; break;
      case 'remove': operation = {type:'item.remove',opId,itemId:a.itemId}; break;
      case 'bind': {
        const exists = board.bindings.find(b => b.sourceId === a.sourceId);
        if (!keys.includes(a.sourceId)) throw Error('来源已不可见，未更改绑定。');
        if (a.bound && !exists) operation = {type:'source.bind',opId,sourceId:a.sourceId};
        if (!a.bound && exists) operation = {type:'source.unbind',opId,bindingId:exists.id};
        break;
      }
      case 'locate':
        if (!keys.includes(a.sourceId)) throw Error('事项已不可见，无法打开。');
        break;
      case 'openFile': {
        const row = rows.find(r => r.id === a.sourceId && r.relation === 'managed');
        const candidates = row?.files.filter(f => f.version === a.version && f.snapshotAvailable === true && f.sessionId === row.sessionId) ?? [];
        if (!row || candidates.length !== 1) throw Error('此成果不属于当前可见轮次或已失效。');
        const file = candidates[0]!;
        const hits = this.host.messages(row.sessionId).filter(m => m.id === a.version && m.file === file.path && m.role === 'tool' &&
          (m.tool === 'write' || m.tool === 'edit') && m.applied === true && !m.running && !m.error && !m.priorWorkspace && typeof m.after === 'string');
        if (hits.length !== 1 || typeof hits[0]!.after !== 'string') throw Error('指定版本的历史快照不可用；未打开同名文件。');
        const text=hits[0]!.after!;
        preview={path:file.path,version:a.version,text:text.slice(0,PREVIEW_LIMIT),truncated:text.length>PREVIEW_LIMIT || hits[0]!.truncated===true};
        break;
      }
    }
    if (operation) {board=this.store.apply(owner,operation,keys); mutated=true;}
    if (mutated) this.host.changed();
    return {ownerId:owner,canObserveProject,projectAllowed:!assistantBoard && canObserveProject && scope.projects.includes(workspace),
      sessionExcluded:!assistantBoard && scope.excluded.includes(session.id),rows,items:board.items.map(({id,text,checked})=>({id,text,checked})),
      sources:board.bindings.map(b=>b.sourceId),...(preview&&{preview})};
  }
}
