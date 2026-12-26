import { useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Bridge } from '../shared';
import type { WaitPeek, WaitResultInput, WaitStatus } from '../wait-view';
import { draftScope } from './draft-buffer';
import { isWaitOwner, type WaitView } from './work-wait';

type Target = WaitStatus['targets'][number];
const states: Record<WaitStatus['state'], string> = {
  waiting: '等待子任务',
  pending: '子任务待处理',
  timeout: '等待已超时',
  cancelled: '等待已取消',
  invalid: '原等待已失效',
  ready: '结果已就绪',
  interrupted: '等待已中断',
  received: '已收到子任务结果',
  held: '只读汇总已暂停',
  summarizing: '正在只读汇总',
};
const policies = { single: '等待指定子任务', any: '任一项返回', all: '全部返回', spawn: '核对原派工' };
const targets: Record<Target['state'], string> = {
  running: '执行中',
  pending: '待处理',
  ready: '已返回',
  failed: '失败',
  interrupted: '已中断',
  received: '已收件',
  invalid: '不可用',
};

function nextStep(wait: WaitStatus) {
  if (wait.state === 'received' && wait.summaryIncomplete)
    return '已保留子任务结果。你可以查看原结果，不会自动重试。';
  if (wait.policy === 'spawn') return '保留原派工记录，不会重新派发。';
  switch (wait.state) {
    case 'waiting':
      return wait.authorized ? '本轮已允许重开后只读汇总，不会重跑子任务。' : '本轮未允许重开后自动汇总。';
    case 'pending':
      return '请在原会话核对待处理项。';
    case 'timeout':
    case 'cancelled':
    case 'invalid':
    case 'interrupted':
      return '等待已结束，迟到的结果不会重启本轮。';
    case 'held':
      return '请核对原结果，不会自动重试。';
    case 'summarizing':
      return '只使用本轮已有结果，不重跑子任务。';
    case 'ready':
    case 'received':
      return '查看原结果不会发送消息。';
  }
}

function label(target: Target) {
  return target.title.trim() && target.title !== target.child && target.title !== target.request
    ? target.title
    : '子任务';
}

function matches(a: Target | undefined, b: Target) {
  return a?.child === b.child && a.request === b.request;
}

type Preview = {
  target: Target;
  loading?: boolean;
  error?: boolean;
  result?: WaitPeek;
};

function WaitRow({ id, wait }: { id: string; wait: WaitStatus }) {
  const [expanded, setExpanded] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const generation = useRef(0);
  const readable = wait.targets.filter((t) => t.readable);
  const shortcut = readable.length === 1 && !expanded ? readable[0] : undefined;
  const due = wait.deadline && Number.isFinite(wait.deadline) ? new Date(wait.deadline) : undefined;
  useLayoutEffect(
    () => () => {
      generation.current++;
    },
    [],
  );

  function dismiss() {
    generation.current++;
    setPreview(undefined);
  }
  async function read(target: Target, previous?: WaitPeek) {
    if (!target.readable) return;
    const epoch = ++generation.current;
    const offset = previous?.next;
    setExpanded(true);
    setPreview({ target, result: previous, loading: true });
    try {
      const bridge: Bridge & { waitResult?(input: WaitResultInput): Promise<WaitPeek> } = window.friendPi;
      if (!bridge.waitResult) throw Error();
      const page = await bridge.waitResult({
        id,
        waitId: wait.id,
        child: target.child,
        request: target.request,
        ...(offset !== undefined && { offset }),
      });
      if (generation.current !== epoch) return;
      if (
        !page ||
        typeof page.text !== 'string' ||
        !['idle', 'failed', 'interrupted'].includes(page.status) ||
        (previous && previous.status !== page.status) ||
        (page.next !== undefined && (!Number.isSafeInteger(page.next) || page.next <= (offset ?? 0)))
      )
        throw Error();
      setPreview({ target, result: { ...page, text: (previous?.text ?? '') + page.text } });
    } catch {
      // A failed subsequent read can mean that access was revoked. Discard all earlier pages.
      if (generation.current === epoch) setPreview({ target, error: true });
    }
  }
  function open(target: Target) {
    return (
      <button
        type="button"
        aria-label="查看原结果"
        aria-description={label(target)}
        onClick={() => void read(target)}
      >
        查看原结果
      </button>
    );
  }
  const incomplete = wait.state === 'received' && wait.summaryIncomplete;
  const title = incomplete
    ? '已收件，汇总未完成'
    : wait.policy === 'spawn'
      ? '原派工待核对'
      : wait.state === 'held' && !wait.authorized
        ? '本轮未自动汇总'
        : states[wait.state];
  const description =
    wait.targets.length > 1 ? policies[wait.policy] + ' · ' + wait.targets.length + ' 项' : label(wait.targets[0]);
  return (
    <div className="pi-wait-row">
      <details
        data-wait-status={wait.state}
        data-wait-policy={wait.policy}
        data-wait-summary-incomplete={incomplete || undefined}
        open={expanded}
        onToggle={(e) => {
          const next = e.currentTarget.open;
          setExpanded(next);
          if (!next) dismiss();
        }}
      >
        <summary>
          <Icon name="swarm" size={15} />
          <strong>{title}</strong>
          <span>{description}</span>
        </summary>
        {expanded && (
          <div className="pi-wait-body">
            <p>
              {nextStep(wait)}
              {due && Number.isFinite(due.getTime()) && (
                <time dateTime={due.toISOString()}>截止 {due.toLocaleString('zh-CN', { hour12: false })}</time>
              )}
            </p>
            {wait.targets.map((target) => (
              <div key={JSON.stringify([target.child, target.request])} data-wait-target={target.state}>
                <div className="pi-wait-line">
                  <span dir="auto">{label(target)}</span>
                  <span>{targets[target.state]}</span>
                  {target.readable &&
                    (!matches(preview?.target, target) || preview?.error ? (
                      open(target)
                    ) : (
                      <button type="button" onClick={dismiss}>
                        收起原结果
                      </button>
                    ))}
                </div>
                {preview && matches(preview.target, target) && (
                  <div className="pi-wait-preview">
                    {preview.loading && <span role="status">正在读取原结果…</span>}
                    {preview.error && <span role="status">当前无法读取，请核对原会话和访问权限。</span>}
                    {preview.result && (
                      <>
                        <pre data-wait-result={preview.result.status} aria-label="原结果" dir="auto" tabIndex={0}>
                          {preview.result.text || '原结果没有正文。'}
                        </pre>
                        {preview.result.next !== undefined && (
                          <button
                            type="button"
                            disabled={preview.loading}
                            onClick={() => void read(target, preview.result)}
                          >
                            继续读取原结果
                          </button>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </details>
      {shortcut && open(shortcut)}
    </div>
  );
}

/** No IPC on render, refresh, expand or collapse. A changed binding unmounts all cached pages. */
export function WaitResults({ view }: { view: WaitView }) {
  if (!isWaitOwner(view.session)) return null;
  const rows = view.waitStatus?.filter(
    (wait) =>
      wait.targets.length &&
      (wait.state !== 'received' || wait.summaryIncomplete || wait.targets.some((target) => target.readable)),
  );
  if (!rows?.length) return null;
  const id = view.session.id;
  const scope = draftScope(view.session);
  return (
    <section aria-label="子任务等待与结果" className="pi-wait-results">
      {rows.map((wait) => (
        <WaitRow key={JSON.stringify([id, scope, wait])} id={id} wait={wait} />
      ))}
    </section>
  );
}
