import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import type { BotAct, BotsSnapshot } from '../bots-contract';
import { SidebarChrome } from './SidebarChrome';

export const botsEntryKey = 'friend-pi-bots-open';

export function restoreBotsEntry(saved: unknown, startup: string | undefined, available: boolean): boolean {
  return available && saved === true && (startup === undefined || startup === 'last');
}

type BotChanges = (refresh: () => void) => () => void;

/** One active view subscription. Old reads and actions cannot publish into the next visit. */
export function subscribeBots(call: BotAct, subscribe: BotChanges,
  publish: (state: BotsSnapshot) => void, onReadError: (failed: boolean) => void) {
  let active = true;
  let latestRead = 0;
  let revision: number | undefined;

  const act: BotAct = async action => {
    // Room editors serialize autosaves themselves. An already queued draft can
    // reach the host after the user leaves, without reopening the subscription.
    if (!active && action.type !== 'draft') throw Error('请重新打开 Bots。');
    const reply = await call(action);
    if (active && (revision === undefined || reply.state.revision > revision)) {
      revision = reply.state.revision;
      publish(reply.state);
    }
    return reply;
  };

  async function reload() {
    if (!active) return;
    const read = ++latestRead;
    try {
      await act({ type: 'snapshot' });
      if (active && read === latestRead) onReadError(false);
    } catch {
      if (active && read === latestRead) onReadError(true);
    }
  }

  const stop = subscribe(() => void reload());
  void reload();
  return {
    act,
    reload,
    close() {
      if (!active) return;
      active = false;
      stop();
    },
  };
}

type Props = {
  call: BotAct;
  subscribe: BotChanges;
  modeSwitch: ReactNode;
  collapsed: boolean;
  onCollapse: () => void;
  children: (state: BotsSnapshot, act: BotAct) => ReactNode;
};

export function BotsEntry({ call, subscribe, modeSwitch, collapsed, onCollapse, children }: Props) {
  const [snapshot, setSnapshot] = useState<BotsSnapshot>();
  const [failed, setFailed] = useState(false);
  const client = useRef<ReturnType<typeof subscribeBots>>(undefined);
  useEffect(() => {
    const current = subscribeBots(call, subscribe, setSnapshot, setFailed);
    client.current = current;
    return () => {
      client.current = undefined;
      current.close();
    };
  }, [call, subscribe]);
  const retry = <button type="button" className="pi-button" onClick={() => void client.current?.reload()}>重试</button>;
  if (snapshot && client.current) return <>
    {children(snapshot, client.current.act)}
    {failed && <div className="pi-session-notice" role="status">更新失败　{retry}</div>}
  </>;
  return <>
    {!collapsed && <aside className="pi-sidebar" aria-label="Bots 导航">
      <SidebarChrome title="收起侧栏" onCollapse={onCollapse}>{modeSwitch}</SidebarChrome>
    </aside>}
    <main className="pi-content">
      <header className="pi-titlebar">
        {collapsed && <>
          <button type="button" className="pi-icon-button" aria-label="展开侧栏" onClick={onCollapse}>
            <Icon name="sidebar" size={17} />
          </button>
          {modeSwitch}
        </>}
      </header>
      <div className="pi-empty" role="status">
        <div>{failed ? <>无法载入 Bots　{retry}</> : '正在载入 Bots…'}</div>
      </div>
    </main>
  </>;
}
