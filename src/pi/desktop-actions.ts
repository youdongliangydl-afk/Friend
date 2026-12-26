import type { Action, Message, Session } from './shared';
import { PiHost } from './host';
import { active } from './catalog';
import { ToolFailure } from './tool-execution';
import { applyRewind, previewRewind, type RewindItem } from './rewind';
import {
  interactiveBrowserTools,
  parseRenderUrl,
  type createInteractivePiBrowser,
} from './interactive-browser';

type Browser = ReturnType<typeof createInteractivePiBrowser>;
export class DesktopActions {
  readonly previews = new Map<
    string,
    { id: string; cursor: string; list: RewindItem[]; workspace: string }
  >();
  private readonly rewinding = new Set<string>();
  constructor(
    private host: PiHost,
    private browser: Browser,
    private agentBrowserEnabled: () => boolean = () => true,
    private switching: (id: string) => boolean = () => false,
  ) {}
  /** A rewind or project switch must never overlap on the same session. */
  busy(id: string) {
    return this.rewinding.has(id);
  }
  tools(_s: Session) {
    return this.agentBrowserEnabled() ? interactiveBrowserTools : [];
  }
  async call(
    s: Session,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    revision?: number,
    callId?: string,
  ) {
    const request = name === 'browser_fill' ? this.host.currentRequestId(s.id) : undefined;
    const check = () => {
      if (name === 'browser_fill' && (!request || this.host.currentRequestId(s.id) !== request))
        throw Error('请在当前对话中请求预填表单。');
      if (!this.agentBrowserEnabled())
        throw new ToolFailure('已在浏览器设置中停用应用的内置浏览器操作', 'rejected');
      if (!this.tools(s).some((t) => t.name === name)) throw Error('没有此工具');
      if (this.switching(s.id)) throw new ToolFailure('会话正在切换，请稍后重试', 'rejected');
      signal.throwIfAborted();
    };
    check();
    if (name === 'browser_open' && args.render !== undefined && typeof args.render !== 'boolean')
      throw new Error('render 参数无效');
    const render = name === 'browser_open' && args.render === true;
    if (render) parseRenderUrl(String(args.url));
    const destination = () =>
      name === 'browser_open'
        ? String(args.url)
        : this.browser.target(s.id, name === 'browser_click_link' ? Number(args.index) : undefined);
    const target = destination();
    const allowed = await this.host.confirm(
      s.id,
      {
        title:
          name === 'browser_fields'
            ? '查看可预填的网页字段'
            : name === 'browser_fill'
              ? '预填一个网页字段（不提交）'
              : name === 'browser_find'
                ? '定位网页文字'
                : name === 'browser_read'
                  ? '读取浏览器页面'
                  : render
                    ? '打开动态网页（运行网页脚本）'
                    : '浏览器导航',
        tool: name,
        callId,
        detail: target,
        target,
        risk: 'external',
      },
      signal,
      revision,
    );
    signal.throwIfAborted();
    if (!allowed) throw new ToolFailure('用户拒绝浏览器操作', 'rejected');
    check();
    if (destination() !== target) throw Error('页面或目标链接已变化，请重新授权。');
    if (name === 'browser_fields') return this.browser.form(s.id, check);
    if (name === 'browser_fill') {
      if (typeof args.id !== 'string' || typeof args.value !== 'string')
        throw Error('请指定网页字段和预填内容。');
      return this.browser.form(s.id, check, { id: args.id, value: args.value });
    }
    if (name === 'browser_find') {
      const q = args.query;
      if (typeof q !== 'string' || !q.trim() || q.length > 180) throw Error('请输入要在网页中查找的短文本');
      return this.browser.find(s.id, q, check);
    }
    if (name === 'browser_open') await this.browser.open(s.id, String(args.url), check, render);
    if (name === 'browser_click_link') await this.browser.clickLink(s.id, Number(args.index), check);
    check();
    const result = await this.browser.snapshot(s.id);
    check();
    return result;
  }
  private history(id: string) {
    if (this.switching(id)) throw Error('会话正在切换项目，请稍后重试');
    const view = this.host.view(id),
      s = view.session;
    if (s.kind !== 'chat' || s.archived || active(s) || s.taskId) throw Error('请在独立的空闲会话中回退');
    return view;
  }
  /** A rewind must not cross a project switch marker, from its target to the end. */
  private crossesWorkspace(messages: Message[], index: number) {
    return index < 0 || messages.slice(index).some((m) => m.priorWorkspace);
  }
  async preview(id: string, messageId: string) {
    if (this.rewinding.has(id)) throw Error('会话正在回退，请稍后重试');
    const { session, messages } = this.history(id);
    const index = messages.findIndex((m) => m.role === 'user' && m.id === messageId);
    if (this.crossesWorkspace(messages, index)) throw Error('切换项目前的记录不支持回退');
    const workspace = session.workspace;
    const cursor = messages.at(-1)?.id;
    if (!cursor) throw Error('回退目标已变化');
    const list = await previewRewind(workspace, messages, messageId);
    const current = this.history(id);
    if (current.session.workspace !== workspace || current.messages.at(-1)?.id !== cursor)
      throw Error('会话已更新，请重新预览');
    const at = current.messages.findIndex((m) => m.role === 'user' && m.id === messageId);
    if (this.crossesWorkspace(current.messages, at)) throw Error('回退目标已变化');
    this.previews.set(id, { id: messageId, cursor, list, workspace });
    return list;
  }
  async rewind(a: Extract<Action, { type: 'rewind' }>) {
    const { session: s, messages } = this.history(a.id);
    if (this.rewinding.has(s.id)) throw Error('会话正在回退，请稍后重试');
    const preview = this.previews.get(s.id),
      workspace = s.workspace;
    if (
      !preview ||
      preview.id !== a.messageId ||
      preview.cursor !== messages.at(-1)?.id ||
      preview.workspace !== workspace
    )
      throw Error('请重新查看回退预览');
    this.previews.delete(s.id);
    const i = messages.findIndex((m) => m.role === 'user' && m.id === a.messageId);
    if (this.crossesWorkspace(messages, i)) throw Error('切换项目前的记录不支持回退');
    const previous = messages.slice(0, i).findLast((m) => m.entryId && m.role === 'assistant' && !m.error);
    this.rewinding.add(s.id);
    try {
      const id = previous?.entryId
        ? await this.host.fork(s.id, previous.entryId)
        : this.host.create({
            workspace,
            parentId: s.id,
            profileId: s.profileId,
            title: s.title + ' · 回退',
          }).id;
      const current = this.history(s.id);
      const at = current.messages.findIndex((m) => m.role === 'user' && m.id === a.messageId);
      if (
        current.session.workspace !== workspace ||
        current.messages.at(-1)?.id !== preview.cursor ||
        this.crossesWorkspace(current.messages, at)
      )
        throw Error('会话已更新，请重新预览');
      const results = await applyRewind(workspace, messages, a.messageId, preview.list);
      const settled = this.history(s.id);
      if (settled.session.workspace !== workspace || settled.messages.at(-1)?.id !== preview.cursor)
        throw Error('会话已更新，请重新预览');
      this.host.update(id, { draft: messages[i].text, permission: s.permission });
      this.host.update(s.id, { archived: true });
      const skipped = results.filter((r) => r.action === 'skip');
      return {
        id,
        message: skipped.length
          ? '已保留冲突文件 ' + skipped.map((r) => r.path).join('、')
          : '原会话已归档，待修改的消息已放回草稿。',
      };
    } finally {
      this.rewinding.delete(s.id);
    }
  }
}
