import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  collaborationKinds,
  collaborationLayouts,
  collaborationSections,
  collaborationSectionLimits,
  isCollaborationSections,
  type CollaborationKind,
  type CollaborationLayout,
  type CollaborationRequest,
  type CollaborationTemplate,
  type CollaborationView,
} from '../personal-collaboration-contract';
import { formatDeskTime } from './local-desk-model';
import { errorText, onHostChanged } from './personal-bridge';
import './personal-collaboration.css';

type Props = {
  ownerId: string;
  onOpenMatter(itemId: string): void;
};
type Format = Pick<CollaborationTemplate, 'layout' | 'verify' | 'sections'>;
const defaultFormat: Format = { layout: 'summary-first', verify: true };

function TemplateForm({
  format,
  kind,
  busy,
  children,
  disabled,
  save,
  cancel,
}: {
  format: Format;
  kind: CollaborationKind;
  busy: boolean;
  children?: ReactNode;
  disabled?: boolean;
  save(format: Format): void;
  cancel?(): void;
}) {
  const [layout, setLayout] = useState(format.layout);
  const [verify, setVerify] = useState(format.verify);
  const [sectionText, setSectionText] = useState(format.sections?.join('\n') ?? '');
  const [sectionError, setSectionError] = useState(false);
  const sectionHelp = useId();
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || disabled) return;
    const sections = sectionText.split('\n').map((label) => label.trim()).filter(Boolean);
    if (sections.length && !isCollaborationSections(sections)) {
      setSectionError(true);
      return;
    }
    save({ layout, verify, ...(sections.length && { sections }) });
  };
  return (
    <form className="pi-collaboration-form" onSubmit={submit}>
      {children}
      <label>
        交付结构
        <select value={layout} onChange={(event) => setLayout(event.target.value as CollaborationLayout)}>
          {Object.entries(collaborationLayouts).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </label>
      <label>
        自定义栏目
        <textarea rows={4} value={sectionText} disabled={busy} aria-describedby={sectionHelp} aria-invalid={sectionError}
          onChange={(event) => {
            setSectionText(event.target.value);
            setSectionError(false);
          }} />
      </label>
      <p className="pi-board-hint" id={sectionHelp}>
        每行一个中英文标题，最多 {collaborationSectionLimits.count} 个，每个最多 {collaborationSectionLimits.characters} 个字符。留空使用默认栏目。
      </p>
      {!sectionText.trim() && <small>默认栏目 {collaborationSections[layout][kind].join(' → ')}</small>}
      {sectionError && <p className="pi-board-error" role="alert">请检查栏目名，填写互不重复的简短标题。</p>}
      <label className="pi-collaboration-check">
        <input type="checkbox" checked={verify} onChange={(event) => setVerify(event.target.checked)} />
        复用核验步骤
      </label>
      <div className="pi-board-toolbar">
        <button className="pi-button" type="submit" disabled={disabled || busy}>保存范本</button>
        {cancel && <button className="pi-button" type="button" onClick={cancel}>取消</button>}
      </div>
    </form>
  );
}

export function PersonalCollaborationPanel(props: Props) {
  return <CollaborationContent key={props.ownerId} {...props} />;
}

function CollaborationContent({ ownerId, onOpenMatter }: Props) {
  const [view, setView] = useState<CollaborationView>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string>();
  const [forgetting, setForgetting] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [selectedSource, setSelectedSource] = useState('');
  const [kind, setKind] = useState<CollaborationKind>('report');
  const sequence = useRef(0);
  const mutating = useRef(false);
  const pendingRead = useRef(false);
  const api = typeof window === 'undefined' ? undefined : window.friendPi?.personalCollaboration;

  const run = useCallback(async (request: CollaborationRequest) => {
    if (!api) return false;
    if (mutating.current) {
      if (request.op === 'read') pendingRead.current = true;
      return false;
    }
    const write = request.op !== 'read';
    const sequenceId = ++sequence.current;
    if (write) {
      mutating.current = true;
      setBusy(true);
    }
    try {
      const next = await api(request);
      if (sequence.current !== sequenceId) return false;
      setView(next);
      setNotice('');
      return true;
    } catch (error) {
      if (sequence.current !== sequenceId) return false;
      setView(undefined);
      setNotice(errorText(error));
      return false;
    } finally {
      if (write) {
        mutating.current = false;
        setBusy(false);
        if (pendingRead.current && sequence.current === sequenceId) {
          pendingRead.current = false;
          void run({ op: 'read', ownerId: request.ownerId });
        }
      }
    }
  }, [api]);

  const refresh = useCallback(() => run({ op: 'read', ownerId }), [ownerId, run]);
  useEffect(() => {
    if (!api) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void refresh();
    const stop = onHostChanged(() => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void refresh();
      }, 650);
    });
    return () => {
      sequence.current++;
      clearTimeout(timer);
      stop();
    };
  }, [api, refresh]);

  const chosen = view?.sources.find((source) => source.token === selectedSource);
  useEffect(() => {
    if (creating && selectedSource && !chosen) {
      setCreating(false);
      setSelectedSource('');
    }
  }, [creating, selectedSource, chosen]);
  if (!api) return null;
  const uses = new Map<string, Set<CollaborationTemplate>>();
  for (const template of view?.templates ?? []) {
    for (const use of template.uses) {
      const group = uses.get(use.matterId) ?? new Set<CollaborationTemplate>();
      group.add(template);
      uses.set(use.matterId, group);
    }
  }
  return (
    <details className="pi-collaboration">
      <summary>长期协作{view && view.changes.length > 0 && <span className="pi-board-count">{view.changes.length} 项变化</span>}</summary>
      <div className="pi-collaboration-content">
        {notice ? (
          <div className="pi-board-error" role="alert">
            {notice}
            <button type="button" className="pi-button" onClick={() => void refresh()}>重新读取</button>
          </div>
        ) : !view ? (
          <p className="pi-board-hint">正在读取…</p>
        ) : (
          <>
            <section className="pi-board-block" aria-label="上次查看后的变化">
              <h3>上次查看后的变化</h3>
              {view.lastSeen === null ? (
                <p className="pi-board-hint">标记已查看后，下次可以从这里看到有变化的事项。</p>
              ) : (
                <p className="pi-board-hint">上次查看 {formatDeskTime(view.lastSeen)}{view.changes.length === 0 && '，暂无变化'}</p>
              )}
              {view.changes.length > 0 && <ul className="pi-board-rows">
                {view.changes.map((change) => (
                  <li key={change.id}>
                    <button type="button" className="pi-board-row" onClick={() => onOpenMatter(change.id)}>
                      <span>{change.title}</span>
                      <small>{change.kind === 'new' ? '新增' : '更新'} · {change.statusLabel}</small>
                      {change.kind === 'updated' && <small>{change.reasons.join(' · ')}</small>}
                      {change.scopeSummary && <small>{change.scopeSummary}</small>}
                    </button>
                    {[...(uses.get(change.id) ?? [])].map(template => (
                      <button key={template.id} type="button" className="pi-button"
                        onClick={() => onOpenMatter(template.source.matterId)}>
                        分工曾收到的{collaborationKinds[template.kind]}范本来自「{template.source.matterTitle}」
                      </button>
                    ))}
                  </li>
                ))}
              </ul>}
              {(view.lastSeen === null || view.changes.length > 0) && (
                <div className="pi-board-toolbar">
                  <button type="button" className="pi-button" disabled={busy}
                    onClick={() => void run({ op: 'markSeen', ownerId, token: view.token })}>
                    标记已查看
                  </button>
                </div>
              )}
            </section>
            <section className="pi-board-block" aria-label="办事范本">
              <h3>办事范本</h3>
              <p className="pi-board-hint">只在同一项目的同类任务中复用已确认的格式。本次要求优先，事实、收件人和权限均需重新核对。</p>
              {!view.templates.length && <p className="pi-board-hint">从已授权项目的已完成工作中确认可复用的格式。</p>}
              {view.templates.map((template) => (
                <div key={template.id} className="pi-collaboration-card">
                  <strong>{collaborationKinds[template.kind]} · {collaborationLayouts[template.layout]} · {template.enabled ? '已启用' : '已停用'}</strong>
                  <p className="pi-board-hint">范本第 {template.revision} 版 · {(template.sections ??
                    collaborationSections[template.layout][template.kind]).join(' → ')}</p>
                  <div className="pi-collaboration-source">{template.source.workspace}</div>
                  <div>{template.source.executionTitle} · {template.source.role}{template.source.deliveryVersion !== undefined && ' · 交付第 ' + template.source.deliveryVersion + ' 版'}{template.source.at !== undefined && ' · ' + formatDeskTime(template.source.at)}</div>
                  <div className="pi-board-toolbar">
                    <button type="button" className="pi-button" onClick={() => onOpenMatter(template.source.matterId)}>
                      查看来源「{template.source.matterTitle}」
                    </button>
                    <button type="button" className="pi-button" disabled={busy} onClick={() => {
                      setForgetting(undefined);
                      setEditing(template.id + ':' + template.revision);
                    }}>修改范本</button>
                    <button type="button" className="pi-button" disabled={busy}
                      onClick={() => void run({ op: 'setEnabled', ownerId, id: template.id, revision: template.revision, enabled: !template.enabled })}>
                      {template.enabled ? '停用范本' : '恢复复用'}
                    </button>
                    <button type="button" className="pi-button" disabled={busy} onClick={() => {
                      setEditing(undefined);
                      setForgetting(template.id + ':' + template.revision);
                    }}>忘记范本</button>
                  </div>
                  {forgetting === template.id + ':' + template.revision && (
                    <div className="pi-collaboration-confirm" role="group" aria-label="忘记此范本">
                      <p>将删除此范本及其复用记录，无法恢复。原事项、会话和已发送的任务保持不变。</p>
                      <div className="pi-board-toolbar">
                        <button type="button" className="pi-button" disabled={busy}
                          onClick={() => void run({ op: 'forget', ownerId, id: template.id, revision: template.revision })
                            .then(ok => { if (ok) setForgetting(undefined); })}>确认忘记</button>
                        <button type="button" className="pi-button" disabled={busy}
                          onClick={() => setForgetting(undefined)}>取消</button>
                      </div>
                    </div>
                  )}
                  {template.lastRead && (
                    <p className="pi-board-hint">
                      最近读取 {formatDeskTime(template.lastRead.at)}。读取后是否送达分工，以收件记录为准。
                      {template.lastRead.matterId &&
                        <button type="button" className="pi-button" onClick={() => onOpenMatter(template.lastRead!.matterId!)}>
                          查看读取事项
                        </button>}
                    </p>
                  )}
                  {template.uses.length > 0 && (
                    <details className="pi-collaboration-uses">
                      <summary>已收件的分工 · {template.uses.length}</summary>
                      <p className="pi-board-hint">派工时项目和任务类型与此范本匹配。这里只确认分工收到格式，成品请到对应事项核对。</p>
                      {template.uses.map(use => (
                        <button key={use.runId} className="pi-board-row" type="button" onClick={() => onOpenMatter(use.matterId)}>
                          <span>{use.matterTitle} · {use.executionTitle}</span>
                          <small>派工于 {formatDeskTime(use.at)} · 范本第 {use.revision} 版 · {collaborationLayouts[use.layout]}</small>
                          <small>{use.sections.join(' → ')}{use.verify && ' · 附核验步骤'}</small>
                        </button>
                      ))}
                    </details>
                  )}
                  {template.verify && <small>核对本次产物、证据版本与待核实项</small>}
                  {editing === template.id + ':' + template.revision && (
                    <TemplateForm key={template.id + ':' + template.revision} format={template} kind={template.kind} busy={busy}
                      save={(format) => void run({
                        op: 'edit', ownerId, id: template.id, revision: template.revision, ...format,
                      }).then((ok) => { if (ok) setEditing(undefined); })}
                      cancel={() => setEditing(undefined)} />
                  )}
                </div>
              ))}
              {view.templates.length > 0 && <p className="pi-board-hint">修改、停用只影响之后的派工。停用后可恢复。</p>}
              {view.sources.length > 0 && (
                creating ? (
                  <TemplateForm format={defaultFormat} kind={kind} busy={busy} disabled={!chosen}
                    save={(format) => {
                      if (!chosen) return;
                      void run({
                        op: 'create', ownerId, sourceTaskId: chosen.taskId, sourceRunId: chosen.runId,
                        sourceToken: chosen.token, kind, ...format,
                      }).then((ok) => { if (ok) setCreating(false); });
                    }}
                    cancel={() => setCreating(false)}>
                    <label>
                      已完成的来源
                      <select value={selectedSource} onChange={(event) => setSelectedSource(event.target.value)}>
                        <option value="">请选择</option>
                        {view.sources.map((source) => (
                          <option key={source.token} value={source.token}>
                            {source.matterTitle} · {source.executionTitle} · {source.workspace}
                            {source.deliveryVersion !== undefined && ' · 第 ' + source.deliveryVersion + ' 版'}
                            {source.at !== undefined && ' · ' + formatDeskTime(source.at)}
                          </option>
                        ))}
                      </select>
                      {chosen && <small className="pi-collaboration-source">{chosen.workspace}</small>}
                    </label>
                    <label>
                      任务类型
                      <select value={kind} onChange={(event) => setKind(event.target.value as CollaborationKind)}>
                        {Object.entries(collaborationKinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                      </select>
                    </label>
                  </TemplateForm>
                ) : (
                  <div className="pi-board-toolbar">
                    <button type="button" className="pi-button" onClick={() => {
                      setSelectedSource('');
                      setCreating(true);
                    }}>新建范本</button>
                  </div>
                )
              )}
            </section>
          </>
        )}
      </div>
    </details>
  );
}
