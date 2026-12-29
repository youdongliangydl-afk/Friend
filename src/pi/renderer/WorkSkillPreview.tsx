import { useState } from 'react';
import { Icon } from '../../renderer/Icons';
import { workPreview, type WorkDraft, type WorkPreview } from '../work-skill';
import type { View } from '../shared';
import { skillError } from './SkillLibrary';
import './capability-sources.css';

type Props = { view: View; onLibrary: () => void };
type DraftProps = { id: string; reply: string; initial: WorkPreview; onLibrary: () => void };

export function WorkSkillPreview({ view, onLibrary }: Props) {
  const preview = workPreview(view);
  if (!preview) return null;
  const reply = view.messages.at(-1)!.id;
  return <WorkDraftCard key={reply} id={view.session.id} reply={reply} initial={preview} onLibrary={onLibrary} />;
}

function alreadyHandled(key: string) {
  try { return window.localStorage.getItem(key) === '1'; }
  catch { return false; }
}

export function WorkDraftCard({ id, reply, initial, onLibrary }: DraftProps) {
  const key = 'friend:work-skill:' + id + ':' + reply;
  const [dismissed, dismiss] = useState(() => alreadyHandled(key));
  const [draft, change] = useState(initial);
  const [trial, remember] = useState<{ ticket: string; output: string }>();
  const [saved, finish] = useState('');
  const [edit, start] = useState<string>();
  const [sample, setSample] = useState('');
  const [busy, wait] = useState(false);
  const [error, report] = useState('');
  function handled() {
    try { window.localStorage.setItem(key, '1'); } catch { /* keep local state */ }
  }
  async function perform(action: () => Promise<void>) {
    if (busy) return;
    wait(true);
    report('');
    try { await action(); }
    catch (reason) { report(skillError(reason)); }
    finally { wait(false); }
  }
  if (dismissed) return null;
  if (saved) return <div role="status" className="ws-note"><Icon name="check" size={16} />{saved}
    <button className="ws-link" onClick={onLibrary}>前往技能库</button>
  </div>;
  if (draft.kind === 'suggestion') return <div className="ws-note">
    <Icon name="skills" size={18} /><span>{draft.reason}</span>
    <button disabled={busy} className="ws-link" onClick={() => { handled(); dismiss(true); }}>忽略</button>
    <button className="pi-button" disabled={busy} onClick={() => void perform(async () => {
      // Never inject the model's reason or the user's unsent draft into this instruction.
      await window.friendPi.act({
        type: 'send', id, requestId: crypto.randomUUID(),
        text: '确认将刚才重复的工作流程整理为技能。只保留通用规则，用合成样例，在原对话中给我预览草稿。',
      });
      handled();
      dismiss(true);
    })}>确认创建技能</button>
    {error && <span role="alert" className="pi-danger">{error}</span>}
  </div>;
  const recipe = draft.kind === 'skill' ? draft.recipe : undefined;
  const tool = draft.kind === 'tool' ? draft.tool : undefined;
  const modifying = !!(recipe?.expectedHash || tool?.expectedVersion);
  const title = recipe ? '技能' : '工具';
  function update(next: WorkDraft) {
    change(next);
    start(undefined);
    remember(undefined);
    report('');
  }
  const editing = edit !== undefined;
  const rules = recipe?.instructions ?? tool?.code ?? '';
  const examples = recipe?.sample ?? JSON.stringify(tool?.tests, null, 2);
  return <section className="ws-card" aria-label={title + '草稿'}>
    <header><b>{recipe?.name ?? tool?.name}</b><span>{title}草稿</span></header>
    <p>{recipe?.description ?? tool?.description}</p>
    {editing ? <>
      <label>规则<textarea value={edit} rows={4} onChange={e => start(e.target.value)} /></label>
      <label>{recipe ? '试跑样例' : '测试用例（JSON）'}
        <textarea rows={3} value={sample} onChange={e => setSample(e.target.value)} /></label>
    </> : <>
      <h3>{recipe ? '使用规则' : '函数体'}</h3>
      <pre>{rules}</pre>
      <h3>{recipe ? '试跑样例' : '测试用例'}</h3>
      <pre>{examples}</pre>
      {tool?.panel && <details><summary>工具面板</summary><pre>{JSON.stringify(tool.panel, null, 2)}</pre></details>}
      <small>{recipe ? '仅将以上规则和样例交给当前模型试跑，不调用工具。保存时仅保留名称、用途与规则。' :
        '在隔离环境运行测试，无文件和网络访问。保存时一并保留用例。'}</small>
    </>}
    {!editing && trial && <div className="ws-note" role="status">
      <strong>试跑结果</strong><pre>{trial.output}</pre>
      <small>核对结果后再保存。{modifying ? '将更新现有版本。' : '保存后将在 Work 中启用。'}</small>
    </div>}
    {error && <p role="alert" className="pi-danger">{error}</p>}
    <footer className="ws-actions">{editing ?
      <>
        <button className="pi-button" onClick={() => { start(undefined); report(''); }}>取消</button>
        <button className="pi-button pi-primary" onClick={() => {
          if (recipe) update({ kind: 'skill', recipe: { ...recipe, instructions: edit, sample } });
          else if (tool) {
            try {
              const tests = JSON.parse(sample);
              if (!Array.isArray(tests)) throw Error();
              update({ kind: 'tool', tool: { ...tool, code: edit, tests } });
            } catch { report('请填写包含 input 和 expected 的 JSON 数组。'); }
          }
        }}>更新规则</button>
      </> :
      <>
        <button className="ws-link" disabled={busy} onClick={() => { start(rules); setSample(examples); report(''); }}>修改规则</button>
        <button className="pi-button" disabled={busy} onClick={() => void perform(async () => {
          remember(undefined);
          const result = await window.friendPi.workSkill({ op: 'trial', id, reply, draft });
          if (result.status === 'trial') remember(result);
        })}>{busy && !trial ? '试跑中…' : trial ? '重新试跑' : '试跑'}</button>
        {trial && <button className="pi-button pi-primary" disabled={busy} onClick={() => void perform(async () => {
          try {
            const result = await window.friendPi.workSkill({ op: 'save', id, reply, ticket: trial.ticket });
            if (result.status === 'saved') {
              handled();
              finish(result.name + (modifying ? ' 已保存修改' : ' 已加入技能库') + (result.enabled ? '' : ' · 已停用'));
            }
          } catch (reason) { remember(undefined); throw reason; }
        })}>{busy ? '保存中…' : modifying ? '保存修改' : '保存' + title}</button>}
      </>}
    </footer>
  </section>;
}
