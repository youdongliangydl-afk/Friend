import { Icon } from '../../renderer/Icons';
import { Markdown } from '../../renderer/ui';
import { createContext, useContext, type ComponentProps } from 'react';
import type { Task } from '../shared';
import type { PersonalDeliveryReport } from '../personal-delivery';
import { unacceptedSteps } from '../joint-delivery-result';
import { reviewPresentation } from '../personal-failure';
import type { ReceiptCard } from './assistant-desk';
import type { PersonalDeliveryPresentation } from './personal-delivery-report';

export const PersonalReceiptContext = createContext(false);

export function ReportSources({ card, openSource }: {
  card: Pick<ReceiptCard, 'files' | 'readSources'>;
  openSource: (url: string) => void;
}) {
  const personal = useContext(PersonalReceiptContext);
  return card.readSources?.map((source) => {
    const cited = card.files.filter((file) =>
      file.version && file.snapshotAvailable && source.citedBy.includes(file.version),
    );
    return (
      <button type="button" key={source.version} title={source.url} onClick={() => openSource(source.url)}>
        <strong>{source.title || new URL(source.url).hostname}</strong>
        <span>{source.url}</span>
        {cited.length > 0 && <small>
          {!personal && '原链接见 '}{cited.map((file) => file.path.split(/[\\/]/).at(-1)).join('、')}
        </small>}
        {!personal && card.files.length > 0 && !cited.length && <small>未在本次文件中匹配到原链接</small>}
      </button>
    );
  });
}

export function ReviewNotes({ report }: { report: PersonalDeliveryReport }) {
  // The main conversation already shows the published outcome and confirmed
  // changes. Diagnostic payloads and rejected execution notes are not results.
  if (useContext(PersonalReceiptContext)) return null;
  const blocked = unacceptedSteps(report);
  return report.items.map(item => {
    const note = blocked.has(item) ? item.summary : reviewPresentation(item).note;
    if (!note?.trim()) return null;
    return (
      <details className="pia-delivery-disclosure pia-delivery-note" key={item.taskId}>
        <summary>
          {report.items.length > 1 ? item.title + ' · ' : ''}
          {item.status === 'failed' && item.failureEvidence === 'system' ? '查看服务错误原文' : '查看原始说明（验收未通过）'}
        </summary>
        <p>{note}</p>
      </details>
    );
  });
}

type MarkdownProps = Omit<ComponentProps<typeof Markdown>, 'text'>;

export function PersonalDeliveryReceipt({ delivery, ...links }: MarkdownProps & {
  delivery: PersonalDeliveryPresentation;
}) {
  const personal = useContext(PersonalReceiptContext);
  const { build, check, version, required, priority, priorityDelivered, excluded, retained, verified } = delivery;
  const { onOpenUrl } = links;
  const hasSources = !!onOpenUrl && !!(build.readSources?.length || check.readSources?.length);
  const metrics = [
    `${verified.files} 份文件`,
    !personal && `${verified.tests} 条独立核验记录`,
    verified.pages ? `PDF 共 ${verified.pages} 页` : '',
    !personal && verified.footers.length ? `核对 ${verified.footers.length} 个 PDF 页脚` : '',
  ].filter(Boolean);
  return (
    <section className="markdown pia-delivery-receipt" data-delivery-version={version} aria-label={`第 ${version} 版交付结果`}>
      {personal && delivery.summary && <Markdown text={delivery.summary} {...links} />}
      <div className="pia-delivery-receipt-heading">
        <strong>第 {version} 版交付</strong>
        <span>{!personal && <Icon name="check" size={14} />} {
          !personal ? '独立核验通过' : delivery.limitations.length ? '部分已核对' : '核验通过'
        }</span>
      </div>
      <div className="pia-delivery-scope" data-delivery-scope>
        <span><b>交付范围</b> {required.join('、')}</span>
        {priority.length > 0 && <span><b>{priorityDelivered ? '已优先交付' : '优先要求'}</b> {priority.join('、')}</span>}
        {excluded.length > 0 && <span><b>本版不交付</b> {excluded.join('、')}</span>}
        {retained > 0 && <span>{personal ? '已保留' : '任务面板保留'} {retained} 份副本</span>}
      </div>
      {!personal && delivery.summary && <Markdown text={delivery.summary} {...links} />}
      {delivery.limitations.length > 0 && (
        <div className="pia-delivery-limitations" data-delivery-limitations>
          <strong>核验限制</strong>
          {delivery.limitations.map((limitation, index) => <Markdown key={index} text={limitation} {...links} />)}
        </div>
      )}
      <div className="pia-delivery-metrics" data-delivery-metrics>{metrics.join(' · ')}</div>
      {(!personal || hasSources) && (
        <details className="pia-delivery-disclosure pia-delivery-evidence" data-delivery-evidence>
          <summary>{personal ? '核对来源' : '独立核验原文与证据'}</summary>
          {!personal && <Markdown text={delivery.independentSummary} {...links} />}
          {onOpenUrl && [build, check].map((card) => card.readSources?.length ? (
            <div className="pia-source-receipt" key={card.task.id}>
              <strong>{personal ? (card === build ? '交付依据' : '核对依据') :
                (card === build ? '实施方读取来源' : '独立核验读取来源')}</strong>
              <ReportSources card={card} openSource={onOpenUrl} />
            </div>
          ) : null)}
        </details>
      )}
    </section>
  );
}

export function PersonalDeliveryTaskLinks({ delivery, inspect }: {
  delivery: PersonalDeliveryPresentation;
  inspect: (task: Task) => void;
}) {
  if (useContext(PersonalReceiptContext)) return null;
  const links = [
    { role: 'build', title: '实施分工', card: delivery.build },
    { role: 'check', title: '独立核验分工', card: delivery.check },
  ];
  const scope = `第 ${delivery.version} 版 ${delivery.required.join('、')}`;
  return (
    <div className="pia-report-pair-links">
      {links.map(({ role, title, card }) => (
        <button
          type="button"
          key={role}
          className="pia-report-task"
          data-delivery-role={role}
          onClick={() => inspect(card.task)}
        >
          <span>{title} · {scope}</span>
          <Icon name="forward" size={12} />
        </button>
      ))}
    </div>
  );
}
