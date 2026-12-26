import { useEffect, useRef, useState } from 'react';
import type { FollowupStatus, ProjectFollowupRequest, ProjectFollowupView } from '../project-followup-contract';
import { errorText, onHostChanged, projectFollowupApi } from './personal-bridge';

const statusLabels: Record<FollowupStatus, string> = {
  queued: '排队中',
  diagnosing: '正在排查',
  waiting: '等待项目空闲',
  approval: '待决定修复',
  applying: '正在编辑',
  verifying: '隔离构建复验中',
  diagnosed: '排查已结束',
  applied: '已修改，待构建复验',
  verified: '构建复验通过',
  'verification-failed': '构建复验仍失败',
  recovered: '原会话构建已恢复',
  declined: '已保留诊断',
  conflict: '文件已变化，待核对',
  interrupted: '已中断，待核对',
  cancelled: '已撤销',
};

export function ProjectFollowupSettings({ ownerId }: { ownerId: string }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<ProjectFollowupView>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const pending = useRef(false);
  const request = useRef(0);
  const api = projectFollowupApi();
  const current = view?.ownerId === ownerId ? view : undefined;
  const visible = open ? current : undefined;

  useEffect(() => {
    if (!api) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      if (pending.current) return;
      const ticket = ++request.current;
      try {
        const result = await api({ op: open ? 'read' : 'recent', ownerId });
        if (ticket === request.current && result.ownerId === ownerId) setView(result);
      } catch (error) {
        if (ticket === request.current) {
          setView(undefined);
          setNotice(errorText(error));
        }
      }
    };
    void read();
    const unsubscribe = onHostChanged(() => {
      if (!timer) timer = setTimeout(() => {
        timer = undefined;
        void read();
      }, open ? 250 : 1000);
    });
    return () => {
      request.current++;
      clearTimeout(timer);
      unsubscribe();
    };
  }, [api, open, ownerId]);

  async function mutate(input: ProjectFollowupRequest) {
    if (!api || pending.current || input.ownerId !== ownerId) return;
    pending.current = true;
    setBusy(true);
    setNotice('');
    const ticket = ++request.current;
    try {
      const result = await api(input);
      if (ticket === request.current && result.ownerId === ownerId) setView(result);
    } catch (error) {
      if (ticket === request.current) {
        setView(undefined);
        setNotice(errorText(error));
        try {
          const result = await api({ op: 'read', ownerId });
          if (ticket === request.current && result.ownerId === ownerId) setView(result);
        } catch { /* Keep the authorization list closed until it can be verified. */ }
      }
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  if (!api) return null;
  const projects = new Map(visible?.projects.map((path) => [path, [] as ProjectFollowupView['targets']]));
  for (const target of visible?.targets ?? []) {
    const group = projects.get(target.workspace) ?? [];
    group.push(target);
    projects.set(target.workspace, group);
  }
  const paused = new Map(visible?.sources.map(({ id, paused }) => [id, paused]));

  return (
    <div className="pi-project-watch">
      {!!current?.cases.length && (
        <section className="pi-board-block" aria-label="来自 Work 的构建跟进">
          <h3>来自 Work 的构建跟进</h3>
          <ul aria-label="构建跟进记录" className="pi-followup-history">
            {current.cases.map((item) => {
              const isolated = item.status === 'verified' && !!item.isolatedVerification &&
                item.isolatedVerification.id === item.verificationId;
              const label = isolated ? '隔离构建复验通过' : statusLabels[item.status];
              return (
                <li key={item.id}>
                  <details>
                    <summary>
                      <span>{item.sourceTitle} · {label}</span>
                      <code>{item.command}</code>
                    </summary>
                    <div className="pi-followup-detail">
                      <p>项目　{item.workspace}{item.cwd !== '.' && ' / ' + item.cwd}</p>
                      <p>首次构建退出码 {item.exitCode}{item.reason && ' · ' + item.reason}</p>
                      {item.note && <p>{item.note}</p>}
                      {item.repair && <p>{item.repair.mode === 'automatic' ? '自动修复' : '已批准修复'}{'　'}
                        <code>{item.repair.path}</code> · 版本 <code>{item.repair.afterHash.slice(0,12)}</code></p>}
                      {item.isolatedVerification?.retainedId && (
                        <p>隔离项目版本 <code>{item.isolatedVerification.version.slice(0,12)}</code>
                          {item.isolatedVerification.exitCode !== undefined && ' · 复验退出码 ' + item.isolatedVerification.exitCode}</p>
                      )}
                    </div>
                  </details>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      <details className="pi-aux-section pi-project-grants" onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary>项目主动跟进</summary>
        {open && <div className="pi-aux-body">
          <p className="pi-aux-hint">仅跟进启用后新建的 Work 会话。构建失败时可另开只读排查，沿用原会话权限修复。仅在已有持续权限且项目可隔离时自动复验 make build。</p>
          {notice && <p role="alert" className="pi-aux-notice">{notice}</p>}
          {visible && (
            <>
              <ul className="pi-aux-targets">
                {[...projects.entries()].map(([workspace, targets]) => (
                  <li key={workspace}>
                    <p className="pi-aux-workspace"><strong>{workspace.split('/').at(-1)}</strong>　{workspace}</p>
                    <label className="pi-aux-switch">
                      <input
                        type="checkbox"
                        role="switch"
                        aria-label={'允许主动跟进 ' + workspace}
                        checked={visible.projects.includes(workspace)}
                        disabled={busy}
                        onChange={(event) => void mutate({
                          ownerId, op: 'project', workspace, enabled: event.target.checked, sessionId: targets[0]?.id,
                        })}
                      />
                      <span>允许主动跟进新会话</span>
                    </label>
                    {targets.filter((target) => paused.has(target.id)).map((target) => (
                      <label className="pi-aux-switch" key={target.id}>
                        <input
                          type="checkbox"
                          checked={paused.get(target.id) === true}
                          disabled={busy}
                          onChange={(event) => void mutate({
                            ownerId, op: 'pause', workspace, sessionId: target.id, paused: event.target.checked,
                          })}
                        />
                        <span>暂停跟进 · {target.title}</span>
                      </label>
                    ))}
                  </li>
                ))}
              </ul>
              {!projects.size && <p className="pi-aux-empty">打开一个本机项目后可在这里启用跟进。</p>}
            </>
          )}
          {!visible && !notice && <p className="pi-aux-empty">正在读取项目授权…</p>}
        </div>}
      </details>
    </div>
  );
}
