import type { DatabaseSync } from 'node:sqlite';

export type MatterControlOp = 'pause' | 'resume' | 'cancel';
export type MatterControlPhase = 'active' | 'paused' | 'cancelled';
export type MatterControlState = { phase: MatterControlPhase; version: number };
type Record = MatterControlState & { schedules: string[] };

export class MatterControls {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pi_matter_control(
        owner TEXT NOT NULL, matter TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(owner,matter)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pi_matter_control_requests(
        owner TEXT NOT NULL, request TEXT NOT NULL, matter TEXT NOT NULL, op TEXT NOT NULL, PRIMARY KEY(owner,request)
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS pi_matter_control_owner_removed AFTER DELETE ON sessions BEGIN
        DELETE FROM pi_matter_control WHERE owner=OLD.id;
        DELETE FROM pi_matter_control_requests WHERE owner=OLD.id;
      END;
    `);
  }

  current(owner: string, matter: string): Record {
    const row = this.db.prepare('SELECT data FROM pi_matter_control WHERE owner=? AND matter=?').get(owner, matter);
    return row ? JSON.parse(String(row.data)) as Record : { phase: 'active', version: 0, schedules: [] };
  }

  seen(owner: string, request: string, matter: string, op: MatterControlOp) {
    const row = this.db.prepare('SELECT matter,op FROM pi_matter_control_requests WHERE owner=? AND request=?').get(owner, request);
    if (row && (row.matter !== matter || row.op !== op)) throw Error('本轮已经处理过一项事项操作。');
    return !!row;
  }

  write(owner: string, matter: string, state: Record, request?: {id: string; op: MatterControlOp}) {
    this.db.prepare('INSERT OR REPLACE INTO pi_matter_control VALUES(?,?,?)').run(owner, matter, JSON.stringify(state));
    if (request) this.db.prepare('INSERT INTO pi_matter_control_requests VALUES(?,?,?,?)')
      .run(owner, request.id, matter, request.op);
  }
}

// A model can propose the target, but the owner turn must contain an unambiguous
// operation. Quoted, hypothetical and multi-operation text is not authority.
export function authorizesMatterControl(input: string, op: MatterControlOp) {
  if (input.length > 600 || /[？?\n\r“”「」『』`]|例如|假如|如果|能否|是否|怎么|如何|请问|问一下|想了解|不|别|禁止|切勿|撤回|千万|取消了没|应该|建议|提及|说|解释|讨论|提醒|研究|有哪些|记录|原因|后果|\b(?:never|not|without|avoid|why|if|no|example|don.t)\b/u.test(input))
    return false;
  const actions = {
    pause: /暂停|暂缓|先停|\bpause\b/iu,
    resume: /恢复|继续跟进|\bresume\b/iu,
    cancel: /取消|终止|结束跟进|\bcancel\b/iu,
  };
  return actions[op].test(input) && !(Object.entries(actions) as [MatterControlOp, RegExp][])
    .some(([other, pattern]) => other !== op && pattern.test(input));
}
