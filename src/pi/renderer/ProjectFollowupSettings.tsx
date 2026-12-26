import { useEffect, useRef, useState } from 'react';
import type { FollowupAction, FollowupStatus, ProjectFollowupCase, ProjectFollowupRequest, ProjectFollowupView } from '../project-followup-contract';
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
  declined: '已停止本次跟进',
  conflict: '文件已变化，待核对',
  interrupted: '已中断，待核对',
  cancelled: '已撤销',
};

const actionLabels: Record<FollowupAction, string> = {
  check: '核对文件版本',
  retry: '重新只读排查',
  stop: '停止本次跟进',
};

const advice: Partial<Record<FollowupStatus, string>> = {
  waiting: '等待同一项目的会话、终端和后台任务空闲后继续，不会中断原工作。',
  approval: '请在面板上方的「待我处理」中核对修改内容。',
  conflict: '请在「待我处理」选择重新排查或保留现状。',
  applied: '在原 Work 会话的同一目录重新执行上方命令，收到有效回执后自动更新。核对文件不会运行构建。',
  'verification-failed': '未再次自动修复。可重新排查，或在原 Work 会话修改并重新构建。',
  recovered: '原命令已有新的成功回执，无法据此确认是哪次修改解决了问题。',
};

const checkedLabels = {
  before: '与修改前一致', after: '与拟改版本一致', other: '版本已变化', unknown: '暂时无法读取',
};

export function ProjectFollowupSettings({ ownerId, onOpenSource }: {
  ownerId: string;
  onOpenSource?: (sessionId: string, workspace: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<ProjectFollowupView>();
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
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
  }, [api, open, ownerId, refresh]);

  async function submit(input: ProjectFollowupRequest, source?: ProjectFollowupCase) {
    if (!api || pending.current || input.ownerId !== ownerId) return;
    pending.current = true;
    setBusy(true);
    setNotice('');
    const ticket = ++request.current;
    try {
      const result = await api(input);
      if (ticket !== request.current || result.ownerId !== ownerId) return;
      if (source) {
        const fresh = result.cases.find((row) => row.id === source.id);
        if (!fresh?.controls || fresh.controls.token !== source.controls?.token || fresh.sourceId !== source.sourceId ||
          fresh.workspace !== source.workspace) throw Error('原会话或跟进权限已变化，请重新核对。');
        onOpenSource?.(fresh.sourceId, fresh.workspace);
      } else if (input.op !== 'case') setView(result);
    } catch (error) {
      if (ticket === request.current) {
        setView(undefined);
        setNotice(errorText(error));
      }
    } finally {
      pending.current = false;
      setBusy(false);
      setRefresh((value) => value + 1);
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
      {notice && <p role="alert" className="pi-aux-notice">{notice}</p>}
      {!!current?.cases.length && (
        <section className="pi-board-block" aria-label="来自 Work 的构建跟进">
          <h3>来自 Work 的构建跟进</h3>
          <ul aria-label="构建跟进记录" className="pi-followup-history">
            {current.cases.map((item) => {
              const controls = item.controls;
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
                      {item.latestFailure && <p>原会话累计失败 {item.latestFailure.count} 次，最近退出码 {item.latestFailure.exitCode}</p>}
                      {item.note && <p>{item.note}</p>}
                      {item.previousRepairs?.map((repair, index) => <p key={index}>此前修订　<code>{repair.path}</code>
                        {' · '}<code>{repair.afterHash.slice(0,12)}</code>
                        {repair.isolatedVerification?.exitCode !== undefined && ' · 隔离复验退出码 ' + repair.isolatedVerification.exitCode}</p>)}
                      {item.repair && <p>{item.repair.observedOnly ? '回读匹配' :
                        item.repair.mode === 'automatic' ? '自动修复' : '已批准修复'}{'　'}
                        <code>{item.repair.path}</code> · 版本 <code>{item.repair.afterHash.slice(0,12)}</code></p>}
                      {item.isolatedVerification?.retainedId && (
                        <p>隔离项目版本 <code>{item.isolatedVerification.version.slice(0,12)}</code>
                          {item.isolatedVerification.exitCode !== undefined && ' · 复验退出码 ' + item.isolatedVerification.exitCode}</p>
                      )}
                      {item.checked && <p role="status">上次核对　<code>{item.checked.path}</code> · {checkedLabels[item.checked.matches]}
                        {item.checked.hash && <code> {item.checked.hash.slice(0,12)}</code>}</p>}
                      {advice[item.status] && <p>{advice[item.status]}</p>}
                      {controls && <div className="pi-board-input-actions">
                        {controls.actions.map((action) => (
                          <button type="button" className="pi-button" key={action} disabled={busy}
                            onClick={() => void submit({ op: 'case', ownerId, caseId: item.id, token: controls.token, action })}>
                            {actionLabels[action]}
                          </button>
                        ))}
                        {onOpenSource && <button type="button" className="pi-button" disabled={busy}
                          onClick={() => void submit({ op: 'read', ownerId }, item)}>在 Work 打开原会话</button>}
                      </div>}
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
          <p className="pi-aux-hint">仅跟进启用后新建的 Work 会话。构建失败时可另开只读排查，沿用原会话权限修复。仅在已有持续权限且项目可隔离时，自动复验原命令 make build、npm run build 或 npm run check。npm 限单一 JS 入口，无外部依赖和额外生命周期钩子。</p>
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
                        onChange={(event) => void submit({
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
                          onChange={(event) => void submit({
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
