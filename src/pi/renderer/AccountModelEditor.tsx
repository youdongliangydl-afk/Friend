// AccountModelEditor.tsx
import { useRef } from 'react';
import type { CatalogItem } from '../model-catalog';
import type { AccountModel, ModelRoute } from '../account-contract';
import { configurableReasoningEfforts } from '../session-thinking';
import './account-editor.css';

type ReasoningMode = 'default' | 'effort' | 'switch';
type ImageChoice = 'unknown' | 'supported' | 'unsupported';

const effortLabels = new Map<string, string>([
  ['none', '不推理（none）'],
  ['minimal', '极低（minimal）'],
  ['low', '低（low）'],
  ['medium', '中（medium）'],
  ['high', '高（high）'],
  ['xhigh', '很高（xhigh）'],
  ['max', '最高（max）'],
]);

function NumberField({
  label,
  value,
  placeholder,
  onChange,
}: {
  label: string;
  value: number | undefined;
  placeholder: string;
  onChange: (value: number | undefined) => void;
}) {
  return (
    <label className="ae-field">
      <span>{label}</span>
      <input
        type="number"
        inputMode="numeric"
        min={1}
        step={1}
        value={value ?? ''}
        placeholder={placeholder}
        onChange={({ currentTarget: input }) => {
          if (input.validity.badInput) return;
          if (input.value === '') {
            onChange(undefined);
          } else if (Number.isSafeInteger(input.valueAsNumber) && input.valueAsNumber > 0) {
            onChange(input.valueAsNumber);
          }
        }}
      />
    </label>
  );
}

export function AccountModelEditor({
  value,
  onChange,
  route,
  subscription,
  manual,
  catalog,
}: {
  value: AccountModel;
  onChange: (value: AccountModel) => void;
  route: ModelRoute;
  subscription: boolean;
  manual: boolean;
  catalog?:CatalogItem;
}) {
  const methodSelect = useRef<HTMLSelectElement>(null);
  const levelSelect = useRef<HTMLSelectElement>(null);
  const source=(key:'contextWindow'|'maxOutputTokens'|'supportsImages'|'reasoningEffortLevels')=>
    value[key]===undefined?'未指定':catalog&&JSON.stringify(catalog[key])===JSON.stringify(value[key])?'服务商目录':'手动设置';
  const editableId = manual && value.source !== 'catalog';
  const chatCompletions = route.api === 'openai-completions';
  const thinkingMode = value.thinkingMode;
  const explicitOn = thinkingMode === 'enable-thinking' || thinkingMode === 'thinking-enabled';
  const explicitOff = thinkingMode === 'disable-thinking' || thinkingMode === 'thinking-disabled';
  const legacyOff = thinkingMode === undefined && value.disableThinking === true;

  const enabled = [...new Set(value.reasoningEffortLevels ?? [])];
  const currentEffort = value.reasoningEffort ?? '';
  const mode: ReasoningMode =
    chatCompletions && (explicitOn || explicitOff || legacyOff)
      ? 'switch'
      : thinkingMode === 'reasoning-effort' ||
          (thinkingMode === undefined && (enabled.length > 0 || currentEffort !== ''))
        ? 'effort'
        : 'default';

  const available = [...new Set([
    ...(catalog?.reasoningEffortLevels?.length?catalog.reasoningEffortLevels:configurableReasoningEfforts(route.api, enabled)),
  ])];
  const addable = available.filter((level) => !enabled.includes(level));
  const defaultChoices = [...new Set([
    ...(enabled.length ? enabled : available),
    ...(currentEffort ? [currentEffort] : []),
  ])];

  const imageChoice: ImageChoice =
    value.supportsImages === undefined ? 'unknown' : value.supportsImages ? 'supported' : 'unsupported';

  function change<K extends keyof AccountModel>(key: K, field: AccountModel[K]) {
    const next = { ...value };
    if(key==='reasoningEffort'){
      next.thinkingMode=field?'reasoning-effort':'default';
      if(!field) delete next.reasoningEffortLevels;
    }
    if (field === undefined) delete next[key];
    else next[key] = field;
    onChange(next);
  }

  function setMode(nextMode: ReasoningMode, turnOn = true) {
    const next = { ...value };
    delete next.disableThinking;

    if (nextMode === 'effort') {
      next.thinkingMode = 'reasoning-effort';
      next.reasoningEffortLevels ||= catalog?.reasoningEffortLevels||available.filter(v=>!['ultra','persistent'].includes(v));
      next.reasoningEffort ||= next.reasoningEffortLevels.includes('medium')?'medium':next.reasoningEffortLevels[0];
    } else {
      delete next.reasoningEffort;
      delete next.reasoningEffortLevels;
      if (nextMode === 'default') {
        next.thinkingMode = 'default';
      } else {
        const useEnableThinking =
          thinkingMode === 'enable-thinking' || thinkingMode === 'disable-thinking';
        next.thinkingMode = useEnableThinking
          ? turnOn ? 'enable-thinking' : 'disable-thinking'
          : turnOn ? 'thinking-enabled' : 'thinking-disabled';
      }
    }
    onChange(next);
  }

  function toggleEffort(level: string, trigger: HTMLButtonElement) {
    const removing = enabled.includes(level);
    const levels = removing ? enabled.filter((item) => item !== level) : [...enabled, level];
    const next = { ...value };
    if (levels.length) next.reasoningEffortLevels = levels;
    else delete next.reasoningEffortLevels;
    if(!next.reasoningEffort || !levels.includes(next.reasoningEffort)) next.reasoningEffort=levels[0];
    next.thinkingMode=levels.length?'reasoning-effort':'default';
    // Moving a chip to the other list unmounts its button. Prefer the next
    // available chip, then the previous one, then the surviving select.
    const neighbor = trigger.nextElementSibling ?? trigger.previousElementSibling;
    if (neighbor instanceof HTMLButtonElement) neighbor.focus();
    else if (levels.length || subscription) levelSelect.current?.focus();
    else methodSelect.current?.focus();
    onChange(next);
  }

  return (
    <div className="account-editor">
      <fieldset className="ae-section">
        <legend>模型信息</legend>
        <div className="ae-grid">
          <label className="ae-field">
            <span>型号</span>
            <input
              type="text"
              value={value.model}
              readOnly={!editableId}
              spellCheck={false}
              placeholder="输入服务商提供的模型 ID"
              onChange={(event) => change('model', event.currentTarget.value)}
            />
          </label>
          <label className="ae-field">
            <span>显示名</span>
            <input
              type="text"
              value={value.name ?? ''}
              placeholder="留空时使用型号"
              onChange={(event) => change('name', event.currentTarget.value || undefined)}
            />
          </label>
        </div>
      </fieldset>

      <fieldset className="ae-section">
        <legend>会话预算</legend>
        <div className="ae-grid ae-token-pair">
          <NumberField
            label={'上下文窗口 · '+(value.contextWindow?source('contextWindow'):'会话默认')}
            value={value.contextWindow}
            placeholder="32768"
            onChange={(n) => change('contextWindow', n)}
          />
          <NumberField
            label={'最大输出 · '+(value.maxOutputTokens?source('maxOutputTokens'):'会话默认')}
            value={value.maxOutputTokens}
            placeholder="4096"
            onChange={(n) => change('maxOutputTokens', n)}
          />
        </div>
      </fieldset>

      <fieldset className="ae-section">
        <legend>推理等级 · {source('reasoningEffortLevels')}</legend>
        {!subscription && (
          <label className="ae-field">
            <span>推理方式</span>
            <select
              ref={methodSelect}
              value={mode}
              onChange={({ currentTarget }) => {
                if (currentTarget.value === 'effort') setMode('effort');
                else if (currentTarget.value === 'switch') setMode('switch');
                else setMode('default');
              }}
            >
              <option value="default">服务商默认</option>
              <option value="effort">使用推理等级</option>
              {chatCompletions && <option value="switch">使用思考开关</option>}
            </select>
          </label>
        )}

        {!subscription && mode === 'switch' && (
          <div className="ae-switch-row">
            <span>启用思考</span>
            <button
              type="button"
              role="switch"
              aria-label="启用思考"
              aria-checked={explicitOn}
              className="ae-switch"
              onClick={() => setMode('switch', !explicitOn)}
            >
              <span className="ae-track" aria-hidden="true"><span /></span>
              {explicitOn ? '已开启' : '已关闭'}
            </button>
          </div>
        )}

        {(subscription || mode === 'effort') && (
          <div className="ae-efforts">
            <div role="group" aria-label="已启用档位">
              <div className="ae-label">已启用档位</div>
              <div className="ae-chips">
                {enabled.length === 0 && <span className="ae-hint">未指定档位。</span>}
                {enabled.map((level) => (
                  <button
                    key={level}
                    type="button"
                    className="ae-chip ae-selected"
                    aria-label={`取消${effortLabels.get(level) ?? level}档位`}
                    onClick={event => toggleEffort(level, event.currentTarget)}
                  >
                    {effortLabels.get(level) ?? level}<span aria-hidden="true">×</span>
                  </button>
                ))}
              </div>
            </div>
            {addable.length > 0 && (
              <div role="group" aria-label="补加档位">
                <div className="ae-label">补加档位</div>
                <div className="ae-chips">
                  {addable.map((level) => (
                    <button
                      key={level}
                      type="button"
                      className="ae-chip"
                      aria-label={`添加${effortLabels.get(level) ?? level}档位`}
                      onClick={event => toggleEffort(level, event.currentTarget)}
                    >
                      <span aria-hidden="true">+</span>{effortLabels.get(level) ?? level}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <label className="ae-field">
              <span>默认等级</span>
              <select
                ref={levelSelect}
                value={currentEffort}
                onChange={(event) => {
                  const level = event.currentTarget.value || undefined;
                  // The default option removes this field. Keep Escape inside the editor.
                  if (!level && !subscription) methodSelect.current?.focus();
                  change('reasoningEffort', level);
                }}
              >
                <option value="">服务商默认</option>
                {defaultChoices.map((level) => (
                  <option key={level} value={level}>{effortLabels.get(level) ?? level}</option>
                ))}
              </select>
            </label>
          </div>
        )}
      </fieldset>

      <fieldset className="ae-section">
        <legend>图片附件 · {source('supportsImages')}</legend>
        <div className="ae-chips" role="group" aria-label="图片输入支持情况">
          {([
            ['unknown', '未指定'],
            ['supported', '支持'],
            ['unsupported', '不支持'],
          ] as const).map(([choice, label]) => (
            <button
              key={choice}
              type="button"
              className="ae-chip"
              aria-pressed={imageChoice === choice}
              onClick={() => change('supportsImages', choice === 'unknown' ? undefined : choice === 'supported')}
            >
              {label}
            </button>
          ))}
        </div>
      </fieldset>

      <fieldset className="ae-section">
        <legend>更多设置</legend>
        <div className="ae-grid">
          <NumberField
            label="请求超时（毫秒）"
            value={value.timeoutMs}
            placeholder="使用默认超时"
            onChange={(n) => change('timeoutMs', n)}
          />
          {chatCompletions && !subscription && (
            <label className="ae-field">
              <span>Chat Completions 输出参数</span>
              <select
                value={value.outputTokenField ?? ''}
                onChange={({ currentTarget }) => {
                  const field = currentTarget.value;
                  change('outputTokenField',
                    field === 'max_tokens' || field === 'max_completion_tokens' ? field : undefined);
                }}
              >
                <option value="">使用默认参数</option>
                <option value="max_tokens">max_tokens</option>
                <option value="max_completion_tokens">max_completion_tokens</option>
              </select>
            </label>
          )}
        </div>
      </fieldset>
    </div>
  );
}
