/** Ephemeral editor provenance. Only a host result can add a receipt. The
 * display label is editable text and carries no authority. The host checks
 * ownership, expiry and single consumption on an explicit send. */
export class DictationDraft {
  private ids:string[]=[];
  private restored=false;

  get active() {return this.restored || this.ids.length>0}
  get full() {return this.ids.length>=32}

  append(...receipts:string[]) {
    this.ids=[...new Set([...this.ids,...receipts])];
  }

  edit(text:string) {
    if(!text.trim()){this.ids=[];this.restored=false}
  }

  restore(text:string,receipts?:string[]) {
    this.restored=false;
    this.ids=text.trim() && receipts ? [...receipts] : [];
  }

  flagRestored() {
    this.restored=true;
  }

  snapshot() {
    return {...(this.ids.length>0 && {dictationIds:[...this.ids]}),
      ...(this.restored && {restoredDictation:true as const})};
  }

  sent(submitted?:readonly string[]) {
    // An acknowledgement consumes receipts, not the still-editable draft.
    // Clearing the editor resets provenance, including before a late reply.
    if(!submitted)return;
    const remaining=this.ids.filter(id=>!submitted.includes(id));
    if(remaining.length!==this.ids.length)this.restored=true;
    this.ids=remaining;
  }
}

/** An answer or file reply is a separate composer even under the same owner.
 * Draft objects survive view remounts, never a new app process. */
export class DictationDrafts {
  private main=new Map<string,{draft:DictationDraft;replies:WeakMap<object,DictationDraft>}>();

  get(owner:string, reply?:object) {
    let slots=this.main.get(owner);
    if(!slots) {
      slots={draft:new DictationDraft(),replies:new WeakMap()};
      this.main.set(owner,slots);
    }
    if(!reply)return slots.draft;
    const source=slots.replies.get(reply) ?? new DictationDraft();
    slots.replies.set(reply,source);
    return source;
  }

  forget(owner:string) {
    this.main.delete(owner);
  }
}
