import { writeSync } from 'node:fs';
import { PiHost } from '../../src/pi/host';
import type { QueueItem, Settings } from '../../src/pi/shared';

export const token = 'friend-attachment:36c8975c-2a6c-43d6-bb56-f839ff25ce37/report.txt';
export const quote = { id: 'original', role: 'assistant' as const, text: '引用原文' };
export const requestId = 'queued-request';

export function draftHost(home: string) {
  const settings: Settings = {
    profiles: [],
    defaultMode: 'steer',
    permission: 'ask',
    webProvider: 'duckduckgo',
    webConfigured: false,
  };
  const host = new PiHost(
    home,
    'no-worker',
    {
      get: () => settings,
      model() {
        throw Error('drafts must never resolve a model');
      },
      web() {
        throw Error('drafts must never use the web');
      },
    },
    () => {},
  );
  // Simulate the material verifier, not the handoff. The latter uses the real PiHost and SQLite.
  return Object.assign(host, {
    recoverDraftMaterials(_s: unknown, item: Pick<QueueItem, 'replyTo' | 'attachments'>) {
      const attachments = item.attachments.filter((value) => value === token);
      return { attachments, replyTo: item.replyTo, missing: item.attachments.length - attachments.length };
    },
  });
}

export function queuedDraft(host: PiHost, options: Partial<QueueItem> = {}, assistant = false) {
  const s = host.create({ kind: assistant ? 'assistant' : 'chat' });
  host.update(s.id, { draft: '原草稿' });
  host.catalog.admit(s, {
    id: requestId,
    text: '取回正文',
    mode: 'followUp',
    status: 'queued',
    attachments: [token],
    replyTo: quote,
    ...options,
  });
  host.catalog.interrupted(s.id);
  const revision = host.catalog.queueItem(requestId, s.id)?.revision ?? 0;
  const request = {
    opId: 'restore-1',
    requestId,
    queueRevision: revision,
    draftRevision: s.draftRevision ?? 0,
    draft: '未保存内容',
  };
  return { s, request };
}

if (process.argv[2] === 'draft-crash-fixture') {
  const [, , , stage, home, id] = process.argv;
  const host = draftHost(home);
  const catalog = host.catalog;
  const print = (row: unknown) => writeSync(1, JSON.stringify(row) + '\n');
  if (stage === 'restart') {
    const s = catalog.get(id);
    print({
      id,
      draft: host.readDraft(id, 'restore-1'),
      queue: catalog.queue(id),
      receipts: catalog.db.prepare('SELECT count(*) AS n FROM pi_draft_restores').get()?.n,
      state: catalog.db
        .prepare('SELECT state,payload IS NULL AS cleared FROM commands WHERE id=?')
        .get(requestId),
      permission: s.permission,
    });
    await host.close();
  } else if (stage === 'before' || stage === 'after') {
    const { s, request } = queuedDraft(host);
    const kill = () => {
      print({ id: s.id, stage, transaction: catalog.db.isTransaction, request });
      process.kill(process.pid, 'SIGKILL');
    };
    if (stage === 'before') {
      const mark = catalog.mark.bind(catalog);
      catalog.mark = (...args: Parameters<typeof mark>) => {
        const ok = mark(...args);
        if (ok) kill();
        return ok;
      };
    }
    host.restoreDraft(s.id, request);
    if (stage === 'after') kill();
    throw Error('expected a crash');
  } else throw Error('invalid fixture mode');
}
