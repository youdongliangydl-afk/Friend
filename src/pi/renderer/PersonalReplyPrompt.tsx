import type { PersonalDecision } from '../personal-board-contract';
import type { PersonalReply } from './personal-reply';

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
  return (
    <section className="pa-reply" aria-label={file ? '引用文件追问' : '在主对话处理待办'}>
      <div className="pa-reply__heading">
        <strong>{unavailable ? '暂时无法发送' : file ? '追问这版文件' : question?.title}</strong>
        <button type="button" onClick={close}>{hasDraft ? '回到原稿' : file ? '取消追问' : '稍后决定'}</button>
      </div>
      {unavailable ? <p role="status">{unavailable}</p> : file ?
        <small>仅引用这版快照，可先问问题。</small> : question && <>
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
