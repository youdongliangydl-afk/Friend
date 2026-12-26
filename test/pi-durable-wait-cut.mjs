// Development-only fault injection. Hook precisely one committed SQLite fact in
// the hidden process launched by this probe. Use the original statements, no DDL,
// no fabricated messages and no write to a product table by the injector.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export async function armWaitCut(app, { parent, data, scenario, dest, child, check }) {
  const proc = app.process();
  const marker = join(dest, 'cut.json');
  const exited = once(proc, 'exit');
  await app.evaluate(({ app, BrowserWindow }, opts) => {
    if (app.isPackaged || process.pid !== opts.pid || app.getPath('userData') !== opts.data ||
        process.env.FRIEND_ISOLATED_TEST !== '1' || process.env.FRIEND_PI_DATA_DIR !== opts.data ||
        !process.argv.includes('--friend-hidden-test') ||
        BrowserWindow.getAllWindows().some(w => w.isVisible() || w.isFocused()))
      throw Error('Mid-commit cuts are restricted to the isolated hidden development client.');
    const { DatabaseSync, StatementSync } = process.getBuiltinModule('node:sqlite');
    const fs = process.getBuiltinModule('node:fs');
    const inspect = db => {
      if (db.isTransaction || !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='pi_delegations'").get()) return;
      const row = db.prepare(`SELECT d.owner, d.child, c.id, c.state, h.phase,
        r.entry, r.phase AS receipt, a.request AS checkpoint, b.request AS report
        FROM pi_delegations d
        LEFT JOIN commands c ON c.sid=d.child
        LEFT JOIN pi_input_handoffs h ON h.sid=d.child AND h.request_id=c.id
        LEFT JOIN pi_agent_checkpoints a ON a.child=d.child AND a.owner=d.owner
        LEFT JOIN pi_child_reports b ON b.child=d.child AND b.owner=d.owner
        LEFT JOIN pi_child_receipts r ON r.child=d.child AND r.request=c.id AND r.owner=d.owner
        WHERE d.owner=? AND (? IS NULL OR d.child=?)`).get(opts.parent,opts.child,opts.child);
      if (!row) return;
      const matched = {
        'C05-created': !row.id,
        'C05-admit': row.state === 'queued' && row.phase === 'admitted' && !row.checkpoint,
        'C05-bound': row.id && row.checkpoint === row.id && row.report === row.id,
        'C05-dispatch': row.phase === 'dispatching' && row.state === 'queued',
        'frozen': row.phase === 'received' && row.entry && row.receipt === 'pending',
      };
      if (!matched[opts.child ? 'frozen' : opts.scenario]) return;
      fs.writeFileSync(opts.marker, JSON.stringify({ at:Date.now(), pid:process.pid, phase:opts.scenario, row }), {flag:'wx'});
      process.kill(process.pid,'SIGKILL');
    };
    const {exec, prepare}=DatabaseSync.prototype;
    const connection=new WeakMap();
    DatabaseSync.prototype.exec=function(sql,...rest){
      const result=exec.call(this,sql,...rest);
      if (/^\s*COMMIT\s*;?\s*$/i.test(sql)) inspect(this);
      return result;
    };
    DatabaseSync.prototype.prepare=function(sql,...rest){
      const statement=prepare.call(this,sql,...rest);
      if (/^\s*(INSERT|UPDATE|REPLACE)\b[\s\S]*?\bpi_(?:delegations|input_handoffs|child_receipts|child_reports|spawn_ledger)\b/i.test(sql))
        connection.set(statement,this);
      return statement;
    };
    for (const method of ['run','get']) {
      const original=StatementSync.prototype[method];
      StatementSync.prototype[method]=function(...args){
        const result=original.apply(this,args);
        const db=connection.get(this);
        if (db) inspect(db);
        return result;
      };
    }
  }, {pid:proc.pid, marker, parent, data, child:child??null, scenario});
  return async () => {
    await check(() => existsSync(marker) || proc.signalCode || proc.exitCode!==null, 'Requested committed boundary was never observed');
    const [code,signal] = await exited;
    assert.equal(signal,'SIGKILL');
    const trap=JSON.parse(readFileSync(marker));
    assert.equal(trap.pid,proc.pid);
    assert.equal(trap.row.owner,parent);
    return {code,signal,trap};
  };
}
