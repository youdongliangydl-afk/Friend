import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { desktopPrefs } from '../../src/pi/preferences';
import type { Action, Profile, Session, Settings, View } from '../../src/pi/shared';
import { applyAppearance } from '../../src/pi/renderer/Appearance';
import { Composer } from '../../src/pi/renderer/Composer';
import type { Act } from '../../src/pi/renderer/Conversation';

export type PickerFixtureOptions = {
  personal?: boolean;
  permission?: 'chat' | 'apps' | 'pending' | 'wrong-owner';
  profileId?: string;
  otherProfiles?: number;
  duplicateModels?: boolean;
  shortModelNames?: boolean;
  noReasoning?: boolean;
  attachments?: string[];
  rejectNextSwitch?: boolean;
  rejectSend?: boolean;
  showContext?: boolean;
  running?: boolean;
  locked?: boolean;
};

const root = createRoot(document.getElementById('root')!);
const draft = '保留这份草稿';
const noop = () => {};
const primary: Profile = {
  id: 'primary', model: 'Fixture-Primary-With-A-Long-Model-Name', providerName: '服务甲',
  provider: 'fixture-first', baseUrl: 'https://first.invalid/v1', api: 'openai-completions',
  active: true, locked: false, thinkingMode: 'reasoning-effort', reasoningEffort: 'max',
  reasoningEffortLevels: ['low', 'medium', 'high', 'max'],
};
const same: Profile = { ...primary, active: false, id: 'same', model: 'Fixture-Same-Service' };
const other: Profile = {
  ...same, id: 'other', model: 'Fixture-Other-Service', providerName: '服务乙',
  provider: 'fixture-second', baseUrl: 'https://second.invalid/v1',
};
const options: PickerFixtureOptions = {};
export type PickerFixtureCall = Action | { type: 'sendFixture'; text: string; attachments: string[] } | { type: 'settings' };
const calls: PickerFixtureCall[] = [];
const confirmations: string[] = [];

// Record every native confirmation that is mounted, even if it is immediately dismissed.
new MutationObserver(records => {
  for (const record of records) {
    for (const node of record.addedNodes) {
      if (!(node instanceof HTMLElement)) continue;
      const elements = node.matches('dialog') ? [node] : Array.from(node.querySelectorAll('dialog'));
      for (const dialog of elements) confirmations.push(dialog.getAttribute('aria-label') ?? '');
    }
  }
}).observe(document.body, { subtree: true, childList: true });

const act: Act = async action => {
  calls.push(action);
  if (action.type === 'update' && action.patch.profileId) {
    if (options.rejectNextSwitch) {
      options.rejectNextSwitch = false;
      throw Error('Error invoking remote method \'friend:act\': Error: 测试连接已失效');
    }
    draw({ profileId: action.patch.profileId });
  }
  return {};
};

function draw(overrides: PickerFixtureOptions) {
  Object.assign(options, overrides);
  const work = !options.personal;
  const iris = options.shortModelNames ? { providerName: '鸢尾服务' } : undefined;
  const violet = options.shortModelNames ? { model: 'violet-plus', providerName: '紫罗兰服务' } : undefined;
  const profiles: Profile[] = [
    { ...primary, ...iris, ...(iris && { model: 'iris-main' }), locked: !!options.locked, ...(options.noReasoning && {
      thinkingMode: 'default', reasoningEffort: undefined, reasoningEffortLevels: undefined,
    }) }, { ...same, ...iris }, { ...other, ...violet },
    { ...other, id: 'locked', model: 'Fixture-Locked', locked: true },
    { ...other, id: 'recovering', model: 'Fixture-Recovering', locked: true, unlocking: true },
    ...Array.from({ length: options.otherProfiles ?? 0 }, (_, i) => ({ ...other,
      id: 'extra-' + i, model: 'Fixture-Extra-' + i,
    })),
    ...(!options.duplicateModels ? [] : ['a', 'b'].map(id => ({ ...same,
      id, model: 'shared-model', provider: 'openai-compatible', providerName: undefined,
      baseUrl: `https://fixture-user:fixture-password@${id}.invalid/private-models?access_token=fixture-token`,
    }))),
  ];
  const model = profiles.find(profile => profile.id === (options.profileId ?? primary.id))!;
  const session: Session = {
    id: work ? 'work' : 'personal', kind: work ? 'chat' : 'assistant', title: '测试会话', workspace: '/fixture',
    created: 1, updated: 1, pinned: false, archived: false, permission: 'ask',
    profileId: model.id, model: model.model, status: options.running ? 'running' : 'idle',
  };
  const view: View = {
    session, messages: [{ id: 'message', role: 'user', text: '历史消息', at: 1 }],
    pending: [], tools: [], queue: [], delta: '',
  };
  const settings: Settings = { profiles, defaultMode: 'steer', permission: 'ask', webProvider: '', webConfigured: false,
    desktop: { showContext: options.showContext ?? true, advisorEnabled: true, theme: 'system' },
  };
  const attachments = options.attachments ?? [];
  const permission = options.permission;
  applyAppearance(desktopPrefs(settings));
  flushSync(() => root.render(
    <div data-mode="development" data-workspace-mode={session.id}
      className={'pi-app pi-sidebar-hidden' + (work ? '' : ' pi-assistant-page')}>
      <main className="pi-content" data-work-studio={work || undefined}>
        <div className="pi-main-layout">
          <div className={'pi-chat-area ' + (work ? 'pi-ordinary-chat' : 'pi-manager-chat')}>
            <div className="pi-scroll-shell" />
            <Composer key={session.id} view={view} settings={settings} draft={draft} attachments={attachments}
              compactWork={work} workRoot={work} personalMain={!work} focusVersion={0} act={act}
              modelPermissions={work || permission === 'pending' ? undefined : {
                owner: permission === 'wrong-owner' ? 'another-owner' : session.id,
                revision: 42,
                profiles: profiles.map(profile => ({ id: profile.id, identity: 'destination-' + profile.id,
                  label: profile.model, active: profile.active })),
                grants: permission === 'chat' ? { 'destination-other': ['chat'] }
                  : { 'destination-other': ['apps'] },
              }}
              setDraft={noop} setAttachments={noop} onQuoteChange={noop}
              onSettings={() => { calls.push({ type: 'settings' }); }}
              onSend={async (text, _mode, paths) => {
                calls.push({ type: 'sendFixture', text, attachments: paths });
                if (options.rejectSend) throw Error('这次模型选择或附件已变化，请重新选择模型并核对本轮范围。');
              }} />
          </div>
        </div>
      </main>
    </div>,
  ));
}

Object.assign(window, {
  pickerFixture: { draw, calls, confirmations },
  friendPi: {
    changed: () => noop, companionChanged: () => noop, prepareSession: async () => {},
    conversationSources: async () => [], unavailableDraftFiles: async () => [],
  },
});
