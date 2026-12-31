import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, join, relative, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { WorkspaceFiles, FileWriteNotApplied, versionedFileIdentity } from '../tools/files';
import type { PiCatalog } from './catalog';
import type { RunnerEffects } from './runner-effects';
import { effectSpec, effectDigest } from './tool-effect-contract';
import type { PersonalDecisionService } from './personal-decision-service';
import { safeReadTargetPath, type Pending } from './shared';

const stale = '文件或授权已变化，请重新核对。';
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const maxBytes = 2 * 1024 * 1024;

function version(files: WorkspaceFiles, path: string) {
  const absolute = files.target(path);
  const root = lstatSync(files.root, { bigint: true });
  const parent = lstatSync(dirname(absolute), { bigint: true });
  const stat = lstatSync(absolute, { bigint: true });
  if (absolute !== join(files.root, path) || !stat.isFile() || stat.nlink !== 1n) throw Error(stale);
  const identity = versionedFileIdentity(root.dev + ':' + root.ino, stat);
  return { stat, identity, revision:sha([root.birthtimeNs, parent.dev, parent.ino, parent.birthtimeNs,
    identity, stat.birthtimeNs, stat.size].join(':')) };
}

export interface PersonalFileReview {
  path: string;
  revision: string;
  modified: number;
  destination?: string;
}

/** One host-chosen, unused sibling. A later collision never changes the name the user saw. */
export function reviewPersonalFile(workspace: string, request: Pending, allowed: (path: string) => boolean): PersonalFileReview {
  if (!request.target || request.before === undefined || request.after === undefined ||
      (request.tool !== 'edit' && request.tool !== 'project_publish')) throw Error(stale);
  const files = new WorkspaceFiles(workspace, { canonicalRoot:true });
  const path = relative(workspace, request.target);
  if (!safeReadTargetPath(path) || join(workspace, path) !== request.target) throw Error(stale);
  const { revision, stat, identity } = version(files, path);
  if (files.readVersionedSnapshot(path, maxBytes, { identityHash:sha(identity) }).hash !== sha(request.before))
    throw Error(stale);
  const review: PersonalFileReview = { path, revision, modified:Number(stat.mtimeMs) };
  const ext = extname(path), stem = basename(path, ext);
  for (let i = 1; i <= 100; i++) {
    const name = stem + ' - 副本' + (i === 1 ? '' : ' ' + i) + ext;
    const copy = join(dirname(path), name);
    if (Buffer.byteLength(name) > 255 || !safeReadTargetPath(copy) || !allowed(copy)) break;
    if (!lstatSync(join(workspace, copy), { throwIfNoEntry:false })) {
      review.destination = copy;
      break;
    }
  }
  return review;
}

export function currentPersonalFile(workspace: string, review: PersonalFileReview) {
  try {
    return version(new WorkspaceFiles(workspace, { canonicalRoot:true }), review.path).revision === review.revision;
  } catch { return false; }
}

type Source = { owner:string; session:string; workspace:string };
type CopyRow = Source & { id:string; path:string; original:string; identity:string; hash:string };
type TrashContext = {
  owner: string;
  workspace: string;
  request: string;
  localRoot: string;
  matterId?: string;
  allowed(session: string, path: string): boolean;
  trash(absolute: string): Promise<void>;
};

export function requestsCopyCleanup(text: string) {
  // This admits a local review only. No wording is itself an approval.
  if (/不|别|勿|暂缓|取消|永久|彻底|清空|能否|是否|怎么|如何|[?？]|原件|原文件|共享|最新/u.test(text)) return false;
  return /清理/u.test(text) || (/移走|删掉|删除|移到.{0,3}废纸篓/u.test(text) &&
    /旧|副本|早期|以前|上次/u.test(text));
}

/** A receipt is evidence of a copy, never a grant. No directory enumeration or filename inference. */
export class PersonalFileCopies {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS pi_personal_copies(
      id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, workspace TEXT NOT NULL,
      original TEXT NOT NULL, path TEXT NOT NULL, identity TEXT NOT NULL, hash TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('saved','moving','trashed'))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS pi_copy_source ON pi_personal_copies(owner,workspace,original);`);
  }

  async save(source: Source, request: Pending, review: PersonalFileReview, allowed: () => boolean,
    journal: { catalog: PiCatalog; effects: RunnerEffects; revision: number }) {
    const destination = review.destination;
    const { workspace, owner, session } = source;
    if (!destination || request.after === undefined || !allowed() || !currentPersonalFile(workspace, review))
      throw Error(stale);
    const files = new WorkspaceFiles(workspace, { canonicalRoot:true });
    const id = randomUUID();
    let proposal: Awaited<ReturnType<WorkspaceFiles['propose']>>;
    try {
      proposal = await files.propose({ name:'create_file', id, path:destination, content:request.after });
    } catch { throw Error('副本位置不可用或已存在同名文件，未写入。请重新核对。'); }
    const check = () => {
      if (proposal.path !== destination || !allowed() || !currentPersonalFile(workspace, review))
        throw Error(stale);
    };
    check();
    const { catalog, effects, revision } = journal;
    const spec = effectSpec('write',id,{ path:destination, content:request.after });
    const reservation = effects.local({phase:'reserve', ...spec},revision);
    if (reservation.kind !== 'reserved') throw Error('副本写入未获准，请核对上次操作和当前授权。');
    const { operationId } = reservation;
    const decision: Pending = { id:randomUUID(), kind:'approval', tool:'write', target:join(workspace,destination),
      risk:'write', title:'另存副本', detail:'', callId:id, before:'', after:request.after };
    const finish = (status:'ok'|'unknown'|'conflict', notApplied?:true) =>
      effects.local({phase:'receipt', operationId, tool:'write', callId:id, status,
        digest:effectDigest([status,operationId,proposal.afterHash]), notApplied},revision);
    let identity: string | undefined;
    let started = false, finished = false;
    try {
      const claim = effects.approval(decision,true);
      if (!claim || claim.operationId !== operationId) throw Error(stale);
      catalog.record(session,decision,'user',true,claim);
      started = true;
      const { hash } = await files.execute(proposal, new AbortController().signal, async proof => {
        check();
        if (effects.local({phase:'staged',operationId,proof},revision).kind !== 'recorded') throw Error(stale);
      }, value => { identity = sha(value); });
      const receipt = finish('ok');
      finished = true;
      if (!identity || hash !== proposal.afterHash || receipt.kind !== 'recorded') throw Error(stale);
      this.db.prepare("INSERT INTO pi_personal_copies VALUES(?,?,?,?,?,?,?,?,'saved')")
        .run(id,owner,session,workspace,review.path,destination,identity,hash);
      return '已另存至 ' + join(workspace,destination) + '，原文件未改动。';
    } catch (error) {
      const notApplied = !started || error instanceof FileWriteNotApplied;
      if (!finished) finish(notApplied ? 'conflict' : 'unknown', notApplied || undefined);
      if (notApplied) throw Error('文件、位置或授权已变化，未另存。请重新核对。');
      // The exclusive publication may already have happened. Retire the overwrite request, never retry.
      return '无法确认是否已另存，请核对 ' + join(workspace,destination) + '。未覆盖原文件。';
    }
  }

  offerTrash(service: PersonalDecisionService, context: TrashContext) {
    const { owner, workspace, request, localRoot, matterId } = context;
    const files = new WorkspaceFiles(workspace, { canonicalRoot:true });
    const valid = (item: CopyRow) => {
      if (!workspace.startsWith(localRoot + sep) || /[\p{Cc}\p{Cf}\p{Zp}\p{Zl}]/u.test(workspace) ||
          !context.allowed(item.session,item.path) || realpathSync.native(localRoot) !== localRoot ||
          !safeReadTargetPath(item.path) ||
          /\/(?:CloudStorage|Mobile Documents|Dropbox|OneDrive|Google Drive|Shared)(?:\/|$)/iu.test(join(workspace,item.path)))
        throw Error(stale);
      const { stat, identity } = version(files, item.path);
      if (stat.dev !== lstatSync(localRoot, { bigint:true }).dev || stat.uid !== BigInt(process.getuid!()) ||
          (stat.mode & 0o077n) !== 0n || sha(identity) !== item.identity) throw Error(stale);
      return stat;
    };
    const rows = this.db.prepare(`SELECT * FROM pi_personal_copies WHERE owner=? AND workspace=?
      AND state='saved' ORDER BY rowid DESC`).all(owner,workspace) as unknown as CopyRow[];
    const latest = new Map<string,CopyRow>();
    const choices: {id:string; label:string; detail:string}[] = [];
    const previews: Record<string,string> = {};
    const candidates = new Map<string, { row:CopyRow; current:() => boolean }>();
    for (const row of rows) {
      const newer = latest.get(row.original);
      if (!newer) { latest.set(row.original,row); continue; }
      try {
        const stat = valid(row);
        valid(newer);
        if (!context.allowed(row.session,row.original)) continue;
        const original = version(files,row.original);
        const snapshot = files.readVersionedSnapshot(row.path,maxBytes,{identityHash:row.identity});
        if (snapshot.hash !== row.hash) continue;
        const id = randomUUID();
        const description = new Date(Number(stat.mtimeMs)).toLocaleString('zh-CN') +
          ' · 旧副本 · ' + stat.size + ' 字节';
        const label = join(workspace,row.path);
        if (label.length > 500) continue;
        choices.push({ id, label, detail:description });
        if (choices.length > 64) break;
        const text = snapshot.bytes.toString('utf8');
        previews[id] = text.length > 1600 ? text.slice(0,1600) + '…' : text;
        candidates.set(id,{row,current:() => {
          try {
            valid(row);
            valid(newer);
            return context.allowed(row.session,row.original) &&
              version(files,row.original).revision === original.revision &&
              !!this.db.prepare("SELECT 1 FROM pi_personal_copies WHERE id=? AND state='saved'").get(row.id);
          } catch { return false; }
        }});
      } catch { /* An unverifiable version never becomes a cleanup candidate. */ }
    }
    if (!choices.length) throw Error('没有可确认的本机旧副本。未移走文件。');
    if (choices.length > 64) throw Error('旧副本较多，请先缩小范围。未移走文件。');
    let message = '';
    const ticket = service.publish({
      ownerId:owner, matterId, key:'trash-copy:' + request,
      title:choices.length === 1 ? '只移走这个旧副本？' : '要移走哪个旧副本？',
      detail:'原文件和最新副本都会保留。选中的旧副本将移到本机废纸篓，清空前可以还原。',
      choices, allowReject:true, impact:() => ({kind:'trash',blockedSteps:[],trashPreviews:previews}),
      current:() => [...candidates.values()].every(candidate => candidate.current()),
      receipt:() => message,
      resolve:async response => {
        if (response.kind === 'reject') { message = '已取消，文件未改动。'; return; }
        const candidate = response.kind === 'choice' && candidates.get(response.choiceId);
        if (!candidate || !candidate.current()) throw Error(stale);
        const { row } = candidate;
        const absolute = join(workspace,row.path);
        if (files.readVersionedSnapshot(row.path,maxBytes,{identityHash:row.identity}).hash !== row.hash ||
            !candidate.current()) throw Error(stale);
        // Claim once before invoking the OS. Interrupted moves never become replayable on restart.
        if (!this.db.prepare("UPDATE pi_personal_copies SET state='moving' WHERE id=? AND state='saved'").run(row.id).changes)
          throw Error(stale);
        try {
          await context.trash(absolute);
          if (lstatSync(absolute,{throwIfNoEntry:false})) throw Error(stale);
          this.db.prepare("UPDATE pi_personal_copies SET state='trashed' WHERE id=?").run(row.id);
          message = '已将 ' + absolute + ' 移到本机废纸篓，清空前可以还原。';
        } catch {
          message = '未能确认移到废纸篓，已停止。请核对原位置和本机废纸篓。';
          try {
            valid(row);
            this.db.prepare("UPDATE pi_personal_copies SET state='saved' WHERE id=? AND state='moving'").run(row.id);
            message = '无法移到本机废纸篓，旧副本仍在原位置。';
          } catch { /* Outcome unknown. Never permanently delete or issue another move. */ }
        }
      },
    });
    if (!ticket) throw Error('这次核对已结束或已失效，未再次操作。');
    return { status:'waitingForUser', count:choices.length };
  }
}
