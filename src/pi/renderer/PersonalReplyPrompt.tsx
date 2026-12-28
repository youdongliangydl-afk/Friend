import type { PersonalDecision } from '../personal-board-contract';
import type { PersonalReply } from './personal-reply';

export function ChoiceReminder({ question, fill, later, busy, selected }: {
  question: PersonalDecision;
  fill: (label: string) => void;
  later: () => void;
  busy?: boolean;
  selected?: string;
}) {
  return <section className="pa-reply pa-choice-reminder" aria-label={question.title}>
    <div className="pa-answer-options">
      {question.choices.map(choice => <button type="button" key={choice.id} disabled={busy}
        aria-pressed={selected === undefined ? undefined : selected === choice.label}
        title={choice.detail || '填入草稿'} onClick={() => fill(choice.label)}>{choice.label}</button>)}
      <button type="button" className="pa-defer" onClick={later}>稍后决定</button>
    </div>
    <small>选择只会填入草稿，可修改，确认发送后才生效。</small>
  </section>;
}

export function PersonalReplyPrompt({ reply, question, unavailable, hasDraft, fill, close }: {
  reply: PersonalReply;
  question?: PersonalDecision;
  unavailable?: string;
  hasDraft: boolean;
  fill: (text: string) => void;
  close: () => void;
}) {
  const recommended = question?.choices.find(c => c.id === question.recommendedChoiceId);
  const file = reply.target.kind === 'file';
  if (file && !unavailable) return null;
  if (!unavailable && reply.fromChoice && question?.choices.length)
    return <ChoiceReminder question={question} selected={reply.text} fill={fill} later={close}/>;
  return (
    <section className="pa-reply" aria-label={file ? '引用文件追问' : '在主对话处理待办'}>
      <div className="pa-reply__heading">
        <strong>{unavailable ? '暂时无法发送' : file ? '追问这版文件' : question?.title}</strong>
        <button type="button" onClick={close}>{hasDraft ? '回到原稿' : file ? '取消追问' : '稍后决定'}</button>
      </div>
      {unavailable ? <p role="status">{unavailable}</p> : question && <>
        {question.detail && question.detail !== question.title && <p>{question.detail}</p>}
        {recommended && question.recommendation && question.recommendation !== question.detail &&
          <p className="pa-recommendation">{question.recommendation}</p>}
        {!!question.choices.length && <div className="pa-answer-options">
          {question.choices.map(c => (
            <button type="button" key={c.id} onClick={() => fill(c.label)}
              title={c.detail || '填入输入框'} aria-pressed={reply.text === c.label}>
              {c.label}{recommended === c && <small>建议</small>}
            </button>
          ))}
        </div>}
        <small>{question.choices.length ? '选择后填入输入框，可修改或先提问。发送后再处理。' :
          '可直接答复、补充资料或先提问。'}</small>
      </>}
    </section>
  );
}
