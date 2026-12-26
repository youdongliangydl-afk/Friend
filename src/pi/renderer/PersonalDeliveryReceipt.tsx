import { Icon } from '../../renderer/Icons';
import { Markdown } from '../../renderer/ui';
import type { ComponentProps } from 'react';
import type { Task } from '../shared';
import type { PersonalDeliveryReport } from '../personal-delivery';
import { unacceptedSteps } from '../joint-delivery-result';
import { reviewPresentation } from '../personal-failure';
import type { ReceiptCard } from './assistant-desk';
import type { PersonalDeliveryPresentation } from './personal-delivery-report';

export function ReportSources({ card, openSource }: {
  card: Pick<ReceiptCard, 'files' | 'readSources'>;
  openSource: (url: string) => void;
}) {
  return card.readSources?.map((source) => {
    const cited = card.files.filter((file) =>
      file.version && file.snapshotAvailable && source.citedBy.includes(file.version),
    );
    return (
      <button type="button" key={source.version} title={source.url} onClick={() => openSource(source.url)}>
        <strong>{source.title || new URL(source.url).hostname}</strong>
        <span>{source.url}</span>
        {card.files.length > 0 && (
          <small>
            {cited.length
              ? '原链接见 ' + cited.map((file) => file.path.split(/[\\/]/).at(-1)).join('、')
              : '未在本次文件中匹配到原链接'}
          </small>
        )}
      </button>
    );
  });
}

export function ReviewNotes({ report }: { report: PersonalDeliveryReport }) {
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
  const { build, check, version, required, priority, priorityDelivered, excluded, retained, verified } = delivery;
  const { onOpenUrl } = links;
  const metrics = [
    `${verified.files} 份文件`,
    `${verified.tests} 条独立核验记录`,
    verified.pages ? `PDF 共 ${verified.pages} 页` : '',
    verified.footers.length ? `核对 ${verified.footers.length} 个 PDF 页脚` : '',
  ].filter(Boolean);
  return (
    <section className="markdown pia-delivery-receipt" data-delivery-version={version} aria-label={`第 ${version} 版交付结果`}>
      <div className="pia-delivery-receipt-heading">
        <strong>第 {version} 版交付</strong>
        <span><Icon name="check" size={14} /> 独立核验通过</span>
      </div>
      <div className="pia-delivery-scope" data-delivery-scope>
        <span><b>交付范围</b> {required.join('、')}</span>
        {priority.length > 0 && <span><b>{priorityDelivered ? '已优先交付' : '优先要求'}</b> {priority.join('、')}</span>}
        {excluded.length > 0 && <span><b>本版不交付</b> {excluded.join('、')}</span>}
        {retained > 0 && <span>任务面板保留 {retained} 份副本</span>}
      </div>
      {delivery.summary && <Markdown text={delivery.summary} {...links} />}
      {delivery.limitations.length > 0 && (
        <div className="pia-delivery-limitations" data-delivery-limitations>
          <strong>核验限制</strong>
          {delivery.limitations.map((limitation, index) => <Markdown key={index} text={limitation} {...links} />)}
        </div>
      )}
      <div className="pia-delivery-metrics" data-delivery-metrics>{metrics.join(' · ')}</div>
      <details className="pia-delivery-disclosure pia-delivery-evidence" data-delivery-evidence>
        <summary>独立核验原文与证据</summary>
        <Markdown text={delivery.independentSummary} {...links} />
        {onOpenUrl && [build, check].map((card) => card.readSources?.length ? (
          <div className="pia-source-receipt" key={card.task.id}>
            <strong>{card === build ? '实施方读取来源' : '独立核验读取来源'}</strong>
            <ReportSources card={card} openSource={onOpenUrl} />
          </div>
        ) : null)}
      </details>
    </section>
  );
}

export function PersonalDeliveryTaskLinks({ delivery, inspect }: {
  delivery: PersonalDeliveryPresentation;
  inspect: (task: Task) => void;
}) {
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
