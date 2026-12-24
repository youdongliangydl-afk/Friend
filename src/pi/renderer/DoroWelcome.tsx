import './doro-welcome.css';

export function DoroMark({ size = 22 }: { size?: number }) {
  return (
    <svg
      className="doro-mark"
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        className="doro-mark__leaf doro-mark__leaf--left"
        d="M31 23C27 13 21 7 13 9c-1 8 5 15 16 16l2-2Z"
      />
      <path
        className="doro-mark__leaf doro-mark__leaf--right"
        d="M32 24V10C42 4 53 8 53 19c-7 0-14 3-19 9l-2-4Z"
      />
      <path className="doro-mark__vein" d="m18 13 11 8M36 13l10-2" />
      <path
        className="doro-mark__body"
        d="M31.8 19.4C17.5 19.4 10 29.2 10 41.2 10 52 18.6 58 31.8 58S54 52.3 54 41.4C54 29.2 46.1 19.4 31.8 19.4Z"
      />
      <path className="doro-mark__shine" d="M17.5 31.2c1.7-3.2 4.5-5.3 8-6.1" />
      <path className="doro-mark__cheeks" d="M16.5 43.4h3M44.5 43.4h3" />
      <ellipse className="doro-mark__eye" cx="23.3" cy="36.2" rx="2.45" ry="3.05" />
      <ellipse className="doro-mark__eye" cx="40.7" cy="36.2" rx="2.45" ry="3.05" />
      <path className="doro-mark__mouth" d="M29.5 44.2c1.5 1.8 3.5 1.8 5 0" />
    </svg>
  );
}

const examples = [
  {
    label: '整理今日简报',
    draft:
      '请根据已有任务和已连接的日历整理今日简报，列出需要我处理的事、今天已完成的事和接下来的安排。只做汇总。',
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
        <DoroMark size={64} />
        <h1 className="doro-welcome__title">Doro助理</h1>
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
        {examples.map(({ label, draft }) => (
          <button
            className="doro-welcome__example"
            type="button"
            key={label}
            disabled={!onDraft}
            onClick={() => onDraft?.(draft)}
            aria-label={`${label}，填入输入框`}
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
