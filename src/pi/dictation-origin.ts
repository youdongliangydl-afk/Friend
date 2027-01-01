import { randomUUID } from 'node:crypto';

// A receipt records the origin of an editable draft. It is never evidence
// for an approval and it contains no recording or copy of the transcript.
type Receipt = { scope:string; expires:number; sending:boolean };
export class DictationOrigins {
  private readonly receipts = new Map<string,Receipt>();
  constructor(private readonly scope:(owner:string)=>string|undefined, private readonly now=Date.now) {}

  issue(owner:string, text:string) {
    const scope = this.scope(owner);
    if (!text.trim() || !scope) return;
    const now = this.now();
    for (const [id,item] of this.receipts) if (now>=item.expires) this.receipts.delete(id);
    if (this.receipts.size >= 512) this.receipts.delete(this.receipts.keys().next().value!);
    const id = randomUUID();
    this.receipts.set(id,{scope,expires:now+3600_000,sending:false});
    return id;
  }
  clear() { this.receipts.clear(); }

  async submit<T>(owner:string, ids:readonly string[], current:()=>boolean,
      send:(valid:()=>boolean)=>Promise<T>):Promise<T> {
    const invalid = () => Error('本次听写已失效。');
    if (!Array.isArray(ids) || ids.length<1 || ids.length>32 || new Set(ids).size!==ids.length) throw invalid();
    const scope = this.scope(owner);
    const entries = ids.map(id => {
      const item = this.receipts.get(id);
      if (!item || item.sending || item.scope!==scope || item.expires<=this.now()) throw invalid();
      return {item,id};
    });
    const valid = () => this.scope(owner)===scope && current() &&
      entries.every(({id,item})=>this.receipts.get(id)===item && this.now()<item.expires);
    if (!valid()) throw invalid();
    for (const {item} of entries) item.sending=true;
    try {
      const result = await send(valid);
      for (const {id} of entries) this.receipts.delete(id);
      return result;
    } finally {
      for (const {item} of entries) item.sending=false;
    }
  }
}
