import { useLayoutEffect, useRef } from 'react';
import { Icon } from '../../renderer/Icons';
import type { CompanionView } from '../companion-contract';
import type { ModelSelection } from '../model-turn';
import type { Profile } from '../shared';
import { aliasKey, modelGroupKey, modelProvider, providerLabel } from './profile-labels';

export type ModelBoundary = {
  owner?: string;
  personal?: Pick<CompanionView, 'owner' | 'revision' | 'profiles'> & {
    grants: CompanionView['prefs']['modelGrants'];
  };
  hasContent: boolean;
  attachments: string[];
  fileNames: string[];
};

export type ModelDifference = {
  profile: Profile;
  advisor: boolean;
  choice?: string;
  once?: Omit<ModelSelection, 'requestId'>;
  fileNames: string[];
  scope: string;
};

export function modelDifference(
  boundary: ModelBoundary | undefined, target: Profile, main: Profile | undefined,
  advisor: boolean, reviewer?: Profile,
): ModelDifference | undefined {
  if (!boundary) return;
  const { personal, owner, attachments, fileNames } = boundary;
  if (!owner && !advisor) return;

  let once: ModelDifference['once'];
  if (owner) {
    const identity = personal?.profiles.find(item => item.id === target.id)?.identity;
    if (!identity || !personal || personal.owner !== owner || advisor)
      throw Error('当前服务的权限状态尚未就绪，请在「外部模型」核对。');
    if (personal.grants[identity]?.includes('chat')) return;
    once = { identity, revision: personal.revision, attachments: [...attachments] };
  } else {
    // Confirm when a different service would receive existing material for review.
    const same = (profile?: Profile) => !!profile && modelGroupKey(profile) === modelGroupKey(target);
    if (!boundary.hasContent || same(main) || same(reviewer)) return;
  }
  return {
    profile: target, advisor, once, fileNames,
    scope: JSON.stringify([aliasKey(target), modelGroupKey(target), main && aliasKey(main),
      reviewer && aliasKey(reviewer), owner, once, attachments, fileNames]),
  };
}

export function ModelSwitchConfirmation({ change, retry, onCancel, onConfirm }: {
  change: ModelDifference;
  retry?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const modal = dialog.current;
    if (!modal) return;
    modal.showModal();
    modal.querySelector<HTMLButtonElement>('.pmp-outlined')?.focus();
    return () => modal.close();
  }, []);
  const { profile, advisor, once, fileNames } = change;
  const service = providerLabel(profile);
  const host = modelProvider(profile);
  const title = advisor ? '允许 ' + profile.model + ' 只读审阅当前会话？'
    : '允许 ' + profile.model + ' 处理下一轮？';
  return <dialog ref={dialog} className="pmp-confirm" aria-label={title}
    onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}
    onCancel={event => { event.preventDefault(); onCancel(); }}
    onClick={event => { if (event.target === dialog.current) onCancel(); }}>
    <div>
      <div className="pmp-pagehead">
        <strong>{title}</strong>
        <button type="button" aria-label="取消切换" onClick={onCancel}>×</button>
      </div>
      <p>{service}{service !== host && ' · ' + host} 将接收以下内容。</p>
      <div className="pmp-difference">
        <div><Icon name="chat" size={16} /><strong>当前对话与引用</strong></div>
        {advisor && <div><Icon name="context" size={16} /><strong>工具结果与支持的附件</strong><small>只读</small></div>}
        {!!fileNames.length && <div>
          <Icon name="file" size={16} /><strong>{fileNames.join('、')}</strong><small>{fileNames.length} 份</small>
        </div>}
      </div>
      <p>{advisor
        ? '用于本会话后续审阅，顾问用量另计。'
        : '仅限 5 分钟内在主对话主动发送的下一轮。附件变更需重新确认。'}
        {retry && '草稿已保留，确认后请再次发送。'}</p>
      <div className="pmp-actions">
        <button type="button" className="pmp-outlined" onClick={onCancel}>保留原模型</button>
        <button type="button" className="pmp-primary" onClick={onConfirm}>{once ? '仅本次允许' : '确认切换'}</button>
      </div>
    </div>
  </dialog>;
}
