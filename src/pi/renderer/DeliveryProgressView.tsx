import type { DeliveryProgress, SyncState } from '../delivery-journal';
import type { PersonalBoardActivity, PersonalBoardReportFile } from '../personal-board-contract';
import { formatDeskTime } from './local-desk-model';

const receipt: Record<SyncState, string> = {
  pending: '等待投递',
  sent: '已发送，待收件',
  received: '已收件，待采用',
  adopted: '已采用',
  verified: '已核验',
  unknown: '结果待核对',
  failed: '投递失败',
  suspended: '已暂停',
};

type OpenFile = (sourceId: string, path: string, version: string, name: string) => void;

function SavedFiles({ label, files, onOpen }: {
  label: string;
  files?: PersonalBoardReportFile[];
  onOpen: OpenFile;
}) {
  if (!files?.length) return null;
  return (
    <div className="pi-progress-files">
      <span>{label}</span>
      {files.map(({ path, sessionId, version }) => (
        <button type="button" className="pi-progress-link" key={sessionId + version + path}
          aria-label={'查看' + label + '：' + path}
          onClick={() => onOpen(sessionId, path, version, path.split('/').at(-1) ?? path)}>
          {path}
        </button>
      ))}
    </div>
  );
}

export function DeliveryProgressView({ delivery, onOpenFile }: {
  delivery: DeliveryProgress;
  onOpenFile: OpenFile;
}) {
  const { priority, excluded, required, changes, verified } = delivery;
  const change = changes.find((item) => item.version === delivery.version);
  const facts = verified && [
    verified.files + ' 份文件',
    verified.tests + ' 条独立核验记录',
    verified.pages ? 'PDF 共 ' + verified.pages + ' 页' : '',
    verified.footers.length ? '第 ' + verified.footers.join('、') + ' 页已检查页脚' : '',
  ].filter(Boolean);
  return (
    <section className="pi-delivery-progress" aria-label="本版交付与验收">
      <div className="pi-progress-heading">
        <span className="pi-progress-number">第 {delivery.version} 版</span>
        <h3>本版交付 {required.join('、')}</h3>
      </div>
      {!!priority.length && <p>{priority.join('、')} 优先，其他交付项仍需验收。</p>}
      {!!excluded.length && <p>{excluded.join('、')} 已移出本版，已有工作保留。</p>}
      {delivery.version > 1 && change && <p className="pi-progress-source">最新要求　{change.text}</p>}
      <SavedFiles label="阶段成果" files={delivery.partial} onOpen={onOpenFile} />
      <SavedFiles label="保留副本" files={delivery.preserved} onOpen={onOpenFile} />
      <ol className="pi-progress-roles" aria-label="分工同步状态">
        {delivery.roles.map(({ role, state, plan, issue }) => (
          <li key={role} data-receipt={state}>
            <span className="pi-progress-role">{role === 'check' ? '独立测试' : '开发'}</span>
            <span className="pi-progress-state">{receipt[state]}</span>
            {(issue || plan) && <span className="pi-progress-plan">{issue || plan}</span>}
          </li>
        ))}
      </ol>
      {facts && <p className="pi-progress-facts">{facts.join(' · ')}</p>}
      {delivery.issues.map((problem, index) =>
        <p className="pi-progress-issue" key={index}>{problem}</p>)}
      <details className="pi-progress-history">
        <summary>原始委托{delivery.version > 1 ? '与版本记录' : ''}</summary>
        <ol>
          {changes.map((item) => (
            <li key={item.version}>
              <time>{formatDeskTime(item.at)}</time>
              <span>第 {item.version} 版</span>
              <span>{item.text}</span>
            </li>
          ))}
          {!changes.some((item) => item.version === 1) &&
            <li><span>原始委托</span><span>{delivery.initialGoal}</span></li>}
        </ol>
      </details>
    </section>
  );
}

export function DeliveryActivities({ activities, onOpenReport }: {
  activities: PersonalBoardActivity[];
  onOpenReport?: (report: string) => void;
}) {
  return (
    <section className="pi-board-block" aria-label="电脑操作与本地代办">
      <h3>电脑操作与本地代办</h3>
      <ol className="pi-progress-activities">
        {activities.map(({ state, at, label, detail, reportId }, index) =>
          <li key={state + at + '-' + index}>
            <time>{formatDeskTime(at)}</time>
            <strong>{label}</strong>
            {detail && <span>{detail}</span>}
            {reportId && onOpenReport && (
              <button type="button" className="pi-progress-link" onClick={() => onOpenReport(reportId)}>
                查看回执
              </button>
            )}
          </li>)}
      </ol>
    </section>
  );
}
