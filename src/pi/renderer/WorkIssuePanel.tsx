import { htmlPath } from './work-preview-model';
import { Crop, WorkIssueFocus } from './WorkIssueFocus';
import type { WorkCall } from './useWorkCall';
import { useLayoutEffect, useMemo, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Message, View } from '../shared';
import { CheckOutput, difference, quantity, MeasuredRepair } from './WorkCheckParts';
import { checkEvidence, checkedSnapshot, retest, workChecks, measuredRepair, repairAdvice, workCheckCaption, workCheckScope } from './work-issue-model';
import { useWorkCheckVersion } from './useWorkCheckVersion';
import './work-issue-panel.css';

interface Props {
  view: View;
  voice?: WorkCall;
  request?: { id: string };
  onRequestShown?: () => void;
  onSnapshot?: (path: string, line: number, messageId: string) => void;
  onLocate: (path: string, line?: number) => void;
  onContinue: (text: string) => void;
  onTrace: (message: Message) => void;
}
type Evidence = ReturnType<typeof checkEvidence>;

type Pair = NonNullable<Evidence['comparison']>;
type RegionData = NonNullable<Evidence['region']>;
function Comparison(pair: Pair) {
  const { expected, actual } = pair;
  return (
    <div className="wi-values" role="group" aria-label="检查数值对照">
      <div>
        <span>目标</span>
        <b>
          {expected.operator}
          {expected.value}
          {expected.unit}
        </b>
      </div>
      <div>
        <span>实测</span>
        <b>
          {actual.value}
          {actual.unit}
        </b>
      </div>
      <div>
        <span>差额</span>
        <strong>{difference(pair)}</strong>
      </div>
    </div>
  );
}

// Magnify only the rectangle and the part of the reported viewport around
// it. A numeric assertion alone does not establish a device or safe area.
function Region({ width, height, x, y, w, h }: RegionData) {
  const zoomW = Math.min(width, Math.max(w * 1.3, h * 2.7, width * 0.15));
  const zoomH = Math.min(height, Math.max(h * 1.8, zoomW * 0.43));
  const left = Math.max(0, Math.min(width - zoomW, x + (w - zoomW) / 2));
  const top = Math.max(0, Math.min(height - zoomH, y + (h - zoomH) / 2));
  const bottom = Number((height - y - h).toPrecision(10));
  const label = y + h / 2 > height * 0.66 ? '下方' : y + h / 2 < height * 0.33 ? '上方' : '中部';
  return (
    <figure
      className="wi-region"
      aria-label={`视口 ${width} × ${height}，左上角 (${x}, ${y})，区域 ${w} × ${h}`}
    >
      <div className="wi-map">
        <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
          <rect
            width={width}
            height={height}
            rx={Math.min(width, height) * 0.04}
            fill="var(--pi-paper)"
            stroke="var(--pi-muted)"
            vectorEffect="non-scaling-stroke"
          />
          <rect
            x={x}
            y={y}
            width={w}
            height={h}
            fill="var(--wi-danger)"
            stroke="var(--wi-danger)"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
        <span>
          {width} × {height}
        </span>
      </div>
      <div className="wi-magnify">
        <div
          className="wi-crop"
          style={{ aspectRatio: zoomW / zoomH, maxWidth: (176 * zoomW) / zoomH + 'px' }}
        >
          <div
            className="wi-box"
            style={{
              left: (100 * (x - left)) / zoomW + '%',
              top: (100 * (y - top)) / zoomH + '%',
              width: (100 * w) / zoomW + '%',
              height: (100 * h) / zoomH + '%',
            }}
          >
            {w / zoomW > 0.5 && h / zoomH > 0.22 && <span>检查区域</span>}
          </div>
          {top + zoomH >= height && (
            <div className="wi-edge" style={{ height: (100 * bottom) / zoomH + '%' }} />
          )}
        </div>
        <figcaption>
          {label}区域 · {w} × {h}
          {top + zoomH >= height && '　距底边 ' + bottom + ' px'}
        </figcaption>
      </div>
    </figure>
  );
}

const captions = {
  pending: ['等待确认', '请回到对话确认。'],
  running: ['正在运行', ''],
  failed: ['检查未完成', ''],
  timeout: ['运行超时', '请核对进度与改动。'],
  cancelled: ['已取消', ''],
  unknown: ['结果待核实', '请核对原记录。'],
  notStarted: ['未开始', '请查看原记录。'],
  passed: ['本次项目测试通过', ''],
  exited: ['命令已正常退出', ''],
};

function label(m: Message) {
  const time = new Date(m.at);
  const clock = Number.isNaN(time.getTime())
    ? ''
    : time.toLocaleString('zh-CN', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
  return [m.tool === 'run_tests' ? '项目测试' : '终端命令', clock].filter(Boolean).join(' · ');
}

// Only an explicit click can place a request in the composer. Never copy a command,
// an exception, stack text, or an inferred user instruction into a model request.
function requestFor(row: Message, evidence: Evidence) {
  const where = evidence.locations.find((l) => !l.test) ?? evidence.locations[0];
  const place = where ? `，涉及「${where.path}」${where.line ? '第 ' + where.line + ' 行附近' : ''}` : '';
  return `请先核实本会话这次检查（${label(row)}）的失败原因${place}。按我最新确认的范围修复仍存在的问题，并在原权限内复验。请说明改动和未验证的部分。`;
}

function Check({
  view,
  onLocate,
  onContinue,
  onTrace,
  row,
  latest,
  next,
  previous,
  snapshot,
  revisit,
}: Props & { row: Message; latest: boolean; next?: Message; previous?: Message; snapshot?: ReturnType<typeof checkedSnapshot>; revisit: (m: Message) => void }) {
  const evidence = useMemo(
    () => checkEvidence(view, row),
    [view.messages, view.pending, view.session.workspace, row],
  );
  const { status, locations, code, comparison, region, problem, changed, user, truncated } = evidence;
  const test = row.tool === 'run_tests';
  const version = useWorkCheckVersion(view, row);
  const historical = test ? version?.status !== 'current' && version?.status !== 'failed' : !latest || changed;
  const match = next && retest(view, row, next);
  const [caption, note] = captions[status];
  const failed = status === 'failed';
  const current = test && workCheckCaption(status, version);
  const scope = test && workCheckScope(version);
  const repair = previous && measuredRepair(view, previous, row);
  const advice = repairAdvice(evidence);
  const source = failed && region && region.width <= 4096 && region.height <= 8192 &&
    snapshot && htmlPath(snapshot.path) && evidence.regionLocation?.path === snapshot.path &&
    evidence.regionLocation.line === snapshot.line && typeof document !== 'undefined' && typeof document.createElement === 'function'
      ? view.messages.find(m => m.id === snapshot.messageId)?.after : undefined;
  const needsReview = latest && !!view.unresolved?.length;
  const canContinue = latest && !changed && failed && !needsReview;
  return (
    <div className="wi-detail" data-issue-status={current ? current.state : status}>
      <div className="wi-head">
        <span className="wi-symbol">
          <Icon name={version?.status === 'current' ? 'check' : problem ? 'goal' : 'terminal'} size={17} />
        </span>
        <h3>
          {current ? current.text : (historical ? '当时' : '') + (failed ? '命令执行失败' : caption)}
          {failed && comparison && !evidence.ambiguous && '，比目标' + difference(comparison)}
        </h3>
      </div>
      {scope && <p className="work-test-scope">{scope}</p>}
      {!test && note && <p>{note}</p>}
      {needsReview && <p className="wi-history">会话中仍有待核实的操作。查看技术详情后，请回到对话核实。</p>}
      {historical && (!test || locations.length === 1 || (match && comparison)) && <p className="wi-history">
        {locations.length === 1 && <>{locations[0].path}{locations[0].line && ' · 第 ' + locations[0].line + ' 行'}　</>}
        {match && comparison ? '当时 ' + quantity(comparison.actual) + '　目标 ' + quantity(comparison.expected)
          : !test && '已有更新记录'}
      </p>}
      {match && (
        <button className="wr-retest" data-passed={match.after.status === 'passed'} type="button" onClick={() => revisit(match.after.row)}>
          {new Date(match.after.row.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
          {match.after.status === 'passed' ? ' 复验通过' : ' 复验未通过'}，实测 {quantity(match.after.actual)}　查看复验 ›
        </button>
      )}
      {repair && <MeasuredRepair pair={repair} />}
      {region && <div className="wi-recorded-area">
        {source ? <div className="wf-location"><Crop rect={region} text={source} /></div> : <Region {...region} />}
        {advice && <p className="wi-fix-advice">{advice}</p>}
      </div>}
      {!region && advice && <p className="wi-fix-advice">{advice}</p>}
      {comparison && !evidence.ambiguous && !(scope && version?.measurement) && <Comparison {...comparison} />}
      {problem && !region && !comparison && (
        <p>
          {locations.length
            ? '可按回执位置检查当前文件。没有可用的视口坐标。'
            : '未找到可定位的项目文件或测量值，请先查看原始输出。'}
        </p>
      )}
      {code && (
        <p>
          诊断编号　<code>{code}</code>
        </p>
      )}
      {truncated && <p>输出已截断，部分诊断可能没有显示。</p>}
      {!!locations.length && (
        <section className="wi-related" aria-label="关联位置">
          {locations.map(({ path, line, test: spec }) => (
            <button
              key={JSON.stringify([path, line])}
              type="button"
              data-issue-action="locate"
              onClick={() => onLocate(path, line)}
              title="打开当前项目文件，行号来自当时的回执"
            >
              <Icon name={spec ? 'plan' : 'source'} size={15} />
              <span>{historical && '当前'}{spec ? '测试' : '文件'}</span>
              <code>
                {path}
                {line && ':' + line}
              </code>
              <Icon name="forward" size={15} />
            </button>
          ))}
        </section>
      )}
      {problem && user && (
        <section className="wi-request">
          <h4>你的要求</h4>
          <blockquote>
            {user}
            {user.length === 300 && '…'}
          </blockquote>
          {evidence.newerRequest && <small>之后还有用户留言，请核对最新要求。</small>}
        </section>
      )}
      <details className="wi-more" key={row.id}>
        <summary>技术详情与输出</summary>
        <CheckOutput row={row} evidence={evidence} />
        <button type="button" data-issue-action="trace" onClick={() => onTrace(row)}>
          <Icon name="history" size={15} />
          在轨迹中查看原始记录
        </button>
      </details>
      {canContinue && (
        <div className="wi-actions">
          <button
            type="button"
            data-issue-action="continue"
            title="将修复要求加入草稿，确认后再发送"
            onClick={() => onContinue(requestFor(row, evidence))}
          >
            <Icon name="compose" size={15} />
            继续修复
          </button>
        </div>
      )}
    </div>
  );
}

export function WorkIssuePanel(props: Props) {
  const { view } = props;
  const [selected, select] = useState<string>();
  const rows = useMemo(() => workChecks(view, true), [view.messages, view.session]);
  const key = (m: Message) => JSON.stringify([view.session.id, m.id]);
  const { request, onRequestShown } = props;
  const target = request && rows.find(m => m.id === request.id);
  const picked = request ? target : rows.find((m) => key(m) === selected);
  const row = picked || (selected || request ? undefined : rows[0]);
  const snapshot = useMemo(() => row && checkedSnapshot(view, row), [row, view.messages, view.session, view.pending]);
  const options = useMemo(() => rows.map(m =>
    m.running ? ' · 进行中' : m.error ? ' · 异常' :
    m.tool === 'run_tests' && checkEvidence(view, m).status === 'passed' ? ' · 当时通过' : ''),
    [rows, view.pending]);
  useLayoutEffect(() => {
    if (!request) return;
    select(JSON.stringify([view.session.id, request.id]));
    onRequestShown?.();
  }, [request]);
  const { voice } = props;
  const changed = useMemo(
    () => !!row && checkEvidence(view, row).changed,
    [row, view.messages],
  );
  // Short opaque handle. Never send file paths, evidence, or a transcript
  // to the voice bridge. Invalidate when this diagnostic or run changes.
  const record = useMemo(
    () => (row && voice ? crypto.randomUUID() : undefined),
    [
      !!voice,
      view.session.id,
      view.session.workspace,
      row?.id,
      row?.running,
      row?.error,
      row?.text,
      row?.truncated,
      row?.outcome,
      row?.exitCode,
      rows[0]?.id,
      changed,
    ],
  );
  const bind = voice?.bind;
  useLayoutEffect(() => {
    bind?.(record);
    return () => bind?.(undefined);
  }, [bind, record]);
  const focus = voice?.locate;
  if (voice && focus && focus.checkId && row && record === focus.checkId)
    return (
      <section className="work-issue" data-work-issue="" aria-label="项目检查">
        <WorkIssueFocus
          {...{ voice }}
          key={focus.turnId}
          view={view}
          row={row}
          locate={focus}
          back={voice.back}
          open={props.onLocate}
          compare={Comparison}
          region={Region}
        />
      </section>
    );
  return (
    <section className="work-issue" data-work-issue="" aria-label="项目检查">
      {row ? (
        <>
          <div className="wi-bar">
            {(row !== rows[0] || changed) && <b>历史检查</b>}
            {rows.length > 1 ? (
              <select aria-label="切换检查记录" value={key(row)} onChange={(e) => select(e.target.value)}>
                {rows.map((m, i) => (
                  <option key={key(m)} value={key(m)}>
                    {!i && '最近 · '}
                    {label(m)}
                    {options[i]}
                  </option>
                ))}
              </select>
            ) : (
              <span>{label(row)}</span>
            )}
            <button type="button" className="wr-locate"
              title={snapshot && props.onSnapshot ? '打开本次检查前的编辑快照 · ' + snapshot.path + ':' + snapshot.line : '查看这次检查的轨迹原文'}
              onClick={() => snapshot && props.onSnapshot
                ? props.onSnapshot(snapshot.path, snapshot.line, snapshot.messageId)
                : props.onTrace(row)}>
              {snapshot && props.onSnapshot ? '定位快照 · 第 ' + snapshot.line + ' 行' : '定位检查记录'}
            </button>
          </div>
          <Check key={key(row)} {...props} row={row} latest={row === rows[0]} next={rows[rows.indexOf(row) - 1]}
            snapshot={snapshot} previous={rows[rows.indexOf(row) + 1]} revisit={m => select(key(m))} />
        </>
      ) : (
        <div className="wi-empty">
          <Icon name="terminal" size={24} />
          {rows.length ? (
            <>
              <h3>这次检查不在最近记录中</h3>
              <button onClick={() => select(undefined)}>查看最新检查</button>
            </>
          ) : (
            <>
              <h3>还没有检查记录</h3>
            </>
          )}
        </div>
      )}
    </section>
  );
}
