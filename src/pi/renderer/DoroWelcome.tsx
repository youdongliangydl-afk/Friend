import { FriendMark } from './FriendMark';
import './doro-welcome.css';

const examples: { label: string; draft: string; ariaLabel?: string }[] = [
  {
    label: '查看任务进展',
    // This entry navigates to the standalone task board, so it never fills the composer.
    ariaLabel: '查看任务进展',
    draft:
      '请查询并汇总当前任务的进展，包括需要我处理、进行中、接下来和已完成的事项。只读查询，不要新建或修改任务。',
  },
  {
    label: '安排周期任务',
    draft: '请帮我安排一个周期任务。先和我确认要做什么、多久一次、几点执行。',
  },
  {
    label: '做个小工具',
    draft: '我想做一个简单实用的小工具。请先和我确认用途与使用方式，再给出精简的实现方案。',
  },
];

export function DoroWelcome({
  onDraft,
  workspace,
}: {
  onDraft?: (text: string) => void;
  workspace?: string;
}) {
  const workspaceName = workspace?.trim();

  return (
    <div className="doro-welcome">
      <div className="doro-welcome__identity">
        <FriendMark size={64} />
        <h1 className="doro-welcome__title">个人助理</h1>
        <p className="doro-welcome__intro">今天有什么事想交给我？</p>
        {workspaceName && (
          <p className="doro-welcome__workspace">
            <svg
              className="doro-welcome__workspace-icon"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M3.75 6.75h5.5l2 2h9a1.5 1.5 0 0 1 1.5 1.5v8A1.75 1.75 0 0 1 20 20H4a1.75 1.75 0 0 1-1.75-1.75V8.25a1.5 1.5 0 0 1 1.5-1.5Z" />
            </svg>
            <span title={workspaceName}>{workspaceName}</span>
          </p>
        )}
      </div>
      <div className="doro-welcome__examples" aria-label="试试这样开始">
        {examples.map(({ label, draft, ariaLabel }) => (
          <button
            className="doro-welcome__example"
            type="button"
            key={label}
            disabled={!onDraft}
            onClick={() => onDraft?.(draft)}
            aria-label={ariaLabel ?? `${label}，填入输入框`}
          >
            <span>{label}</span>
            <svg
              className="doro-welcome__example-icon"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M5.5 12h13m-5-5 5 5-5 5" />
            </svg>
          </button>
        ))}
      </div>
    </div>
  );
}
