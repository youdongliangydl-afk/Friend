import { useState } from 'react';
import type { Message, View } from '../shared';
import { Icon } from '../../renderer/Icons';
import { checkEvidence, type measuredRepair, type CheckResult } from './work-issue-model';
import './work-check-parts.css';

type Pair = NonNullable<CheckResult['comparison']>;
export function difference({ expected, actual }: Pair) {
  const n = Number((actual.value - expected.value).toPrecision(12));
  return (n > 0 ? '多 ' : n < 0 ? '少 ' : '相差 ') + Math.abs(n) + actual.unit;
}
export function quantity({ value, unit, operator }: Pair['actual']) {
  return operator + value + (unit ? ' ' + unit : '');
}

export function ReviewPause({ view, row, onOpen, verify }: {
  view: View;
  row: Message;
  onOpen: () => void;
  verify: () => Promise<void>;
}) {
  const [busy, wait] = useState(false);
  const evidence = checkEvidence(view, row);
  const pair = evidence.comparison;
  const place = evidence.locations.length === 1 ? evidence.locations[0] : undefined;
  return (
    <section className="wr-pause" aria-label="项目测试待核实">
      <header>
        <strong>项目测试未通过</strong>
        {place && <span>{place.path}{place.line && ':' + place.line}</span>}
        <time title={new Date(row.at).toLocaleString()}>{new Date(row.at).toLocaleTimeString()}</time>
        <button type="button" onClick={onOpen}>查看检查记录 ›</button>
      </header>
      {pair && !evidence.ambiguous && (
        <div>实测 <b>{quantity(pair.actual)}</b> 目标 <b>{quantity(pair.expected)}</b> <strong>{difference(pair)}</strong></div>
      )}
      <footer>
        <Icon name="shield" size={16} />
        <div>
          <b>待核实</b>　请核对这次测试的输出和文件变化
          <small>确认仅解除暂停，不会重跑测试，仍按原权限审批。{!evidence.changed && '可在检查中选「继续修复」，确认草稿后再发送。'}</small>
        </div>
        <button type="button" disabled={busy} onClick={async () => {
          if (busy) return;
          wait(true);
          try { await verify(); } finally { wait(false); }
        }}>{busy ? '正在确认…' : '已核实，解除暂停'}</button>
      </footer>
    </section>
  );
}

// Show readable output first. Geometry carried in JSON has its own labeled
// fields. The original text remains available unchanged for copying.
export function CheckOutput({ row, evidence }: { row: Message; evidence: CheckResult }) {
  const [copied, report] = useState('');
  const [full, show] = useState(false);
  const { output, region, exit, comparison } = evidence;
  const readable = output.slice(0, 12000).split(/\r?\n/).filter(line => {
    if (!region || !line.trimStart().startsWith('{')) return true;
    try {
      const obj = JSON.parse(line);
      return !(obj?.viewport && (obj.boundingBox || obj.rect));
    } catch { return true; }
  }).join('\n').trim();
  const text = readable || (comparison ? '目标 ' + quantity(comparison.expected) + '\n实测 ' + quantity(comparison.actual) : '');
  return (
    <div className="wr-output">
      <div>
        {Number.isSafeInteger(exit) && <b data-failed={exit !== 0}>退出码 {exit}</b>}
        <pre>{text || '未记录文本输出'}{output.length > 12000 && '…'}</pre>
      </div>
      {region && <>
        <dl>
          <div><dt>视口</dt><dd>{region.width} × {region.height} px</dd></div>
          <div><dt>左上角坐标</dt><dd>({region.x}, {region.y})</dd></div>
          <div><dt>检查区域</dt><dd>{region.w} × {region.h} px</dd></div>
        </dl>
        <p>按检查时的记录显示，当前页面可能已变化。</p>
      </>}
      <section>
        <button type="button" aria-expanded={full} onClick={() => show(!full)}>
          {full ? '⌄' : '›'}　{evidence.truncated ? '已记录原文（可能截断）' : '完整原文'}
        </button>
        <button type="button" onClick={async () => {
          try {
            await navigator.clipboard.writeText(row.text);
            report('已复制');
          } catch { report('复制失败，请手动选择原文'); }
        }}>复制原文</button>
        {copied && <small role="status">{copied}</small>}
        {full && <pre>{row.text}</pre>}
      </section>
    </div>
  );
}

export function MeasuredRepair({ pair }: { pair: NonNullable<ReturnType<typeof measuredRepair>> }) {
  return <section className="wr-repair" aria-label="同宽实测对照">
    <header>{pair.after.path} · 第 {pair.after.line} 行 · {pair.viewport.replace('x', ' × ')} px</header>
    <div>
      <span>修改前<b>{quantity(pair.before.actual)}</b></span>
      <span>修改后<b>{quantity(pair.after.actual)}</b></span>
      <span>目标<b>{quantity(pair.expected)}</b></span>
    </div>
    <strong data-passed={pair.after.status === 'passed'}>{pair.after.status === 'passed' ? '复验通过' : '复验未通过'}</strong>
    <details>
      <summary>原始记录</summary>
      {[pair.before, pair.after].map(({ row }, index) =>
        <div key={row.id}>
          <time>{index ? '修改后' : '修改前'}　{new Date(row.at).toLocaleString()}</time>
          <pre>{row.text}</pre>
        </div>)}
    </details>
  </section>;
}
