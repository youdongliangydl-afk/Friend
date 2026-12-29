/** Moving a conversation, archiving it or changing its owner must never
 * implicitly end a terminal, even before a new subprocess has been sampled. */
export class TerminalTransition {
  private readonly changing = new Set<string>();

  constructor(private readonly attached: (id: string) => boolean) {}

  assertStable(id: string) {
    if (this.changing.has(id)) throw Error('会话正在变更，请稍后再打开终端。');
  }

  assertDetached(id: string) {
    this.assertStable(id);
    if (this.attached(id))
      throw Error('此会话还有打开的终端。请回到原会话，在终端中明确终止进程后再试。');
  }

  async run<T>(id: string, change: () => Promise<T>): Promise<T> {
    this.assertDetached(id);
    this.changing.add(id);
    try {
      return await change();
    } finally {
      this.changing.delete(id);
    }
  }
}
