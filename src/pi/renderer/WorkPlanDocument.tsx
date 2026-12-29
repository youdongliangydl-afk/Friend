import { createContext, useContext, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import { Markdown } from '../../renderer/ui';
import type { Message, PlanDocument, View } from '../shared';
import './work-plan-document.css';

export const OpenWorkPlan = createContext<((id: string) => void) | undefined>(undefined);

function decision(message: Message) {
  if (message.role === 'assistant') return '草稿 · 尚未提交审批';
  if (message.outcome === 'superseded') return '已撤回';
  if (message.outcome === 'rejected') return '未批准';
  return !message.error && message.outcome === 'ok' ? '计划已批准' : '未确认';
}

export function PlanSummary({ document, receipt }: { document: PlanDocument; receipt?: Message }) {
  const open = useContext(OpenWorkPlan);
  const heading = receipt ? decision(receipt) : 'Markdown';
  // Outside a Work chat there is no eligible right panel. Never hide an approval's details.
  if (!open) return <details className="work-plan-inline"><summary>{document.title}</summary>
    <Markdown text={document.markdown} />
  </details>;
  return (
    <button type="button" className="work-plan-summary" data-plan-id={document.id}
      aria-label="查看完整计划" aria-description={document.title + ' · ' + heading}
      onClick={() => open(document.id)}>
      <Icon name="file" size={19} />
      <span className="work-plan-description">
        <strong>{document.title}</strong>
        <span>{heading}{document.stepCount > 0 && ' · ' + document.stepCount + ' 步'}</span>
        <span className="work-plan-abstract">{document.summary}</span>
      </span>
      <span className="work-plan-link">查看完整计划 <Icon name="forward" size={14} /></span>
    </button>
  );
}

/** Resolve only the requested version in the visible session. Opening, dismissing
 * and copying never invoke the permission action or read a path from the model. */
export function WorkPlanDocument({ view, id, back }: { view: View; id: string; back?: () => void }) {
  const [source, setSource] = useState(false);
  const [copyStatus, setCopyStatus] = useState('');
  const pending = view.pending.find(item => item.risk === 'plan' && item.tool === 'confirm_plan' &&
    item.planDocument?.id === id);
  const receipt = view.messages.find(item => !item.running && item.planDocument?.id === id &&
    (item.tool === 'confirm_plan' || item.role === 'assistant'));
  const document = pending?.planDocument ?? receipt?.planDocument;
  if (!document || view.session.kind !== 'chat') return (
    <p role="status">这版计划暂时不可用。请回到原会话查看。</p>
  );
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(document.markdown);
      setCopyStatus('已复制');
    } catch {
      setCopyStatus('复制失败，请选择原文复制');
    }
  };
  return (
    <article className="work-plan-document" data-plan-view={id} aria-label="完整计划" tabIndex={-1}>
      <header>
        <span><Icon name="file" size={16} />计划.md</span>
        {back && <button type="button" onClick={back}>返回对话</button>}
        <button type="button" onClick={() => setSource(value => !value)} aria-pressed={source}>
          {source ? '查看排版' : '查看原文'}
        </button>
        <button type="button" onClick={() => void copy()} title="复制 Markdown 原文">复制</button>
      </header>
      <div className="work-plan-status">
        <span>{pending ? '等待你在对话中批准' : receipt && decision(receipt)}</span>
        <span>{document.stored ? '会话文档' : '仅会话快照'} · 只读</span>
        <span role="status">{copyStatus}</span>
      </div>
      {source ? <pre>{document.markdown}</pre> : <Markdown text={document.markdown} />}
      {!document.stepCount && <p>本轮没有可审批的步骤。可在规划模式下继续补充要求。</p>}
      <details className="work-plan-version">
        <summary>文档信息</summary>
        {document.stored && <code>plan-{document.id}.md</code>}
        <code>SHA-256 {document.hash}</code>
      </details>
    </article>
  );
}

// Use only the submitted version. Omitted sections in older proposals stay
// unknown. Free text about publication is intent, never an authorization.
export function PlanScope({ document }: { document?: PlanDocument }) {
  function section(title: string) {
    const blocks = document?.markdown.split(/^## /m).filter(part => part.startsWith(title + '\n'));
    return blocks?.length === 1 ? blocks[0].slice(title.length).trim() : undefined;
  }
  const scope = section('目标与范围');
  const verification = section('验收方法');
  const publication = section('发布与外发');
  return <dl className="work-plan-scope">
    <div><dt>修改范围</dt><dd>{scope || '未单列范围，请核对完整步骤。'}</dd></div>
    <div><dt>如何验收</dt><dd>{verification || '未列明验收方法，可先要求补充。'}</dd></div>
    <div><dt>发布与外发</dt><dd>{publication || '未单列发布安排，请核对范围。'}</dd></div>
    <div><dt>授权范围</dt><dd>确认计划不会授予发布或外发权限。文件与命令仍按当前权限处理。</dd></div>
  </dl>;
}
