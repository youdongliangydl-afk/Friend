import { createRoot } from 'react-dom/client';
import { desktopPrefs } from '../src/pi/preferences';
import { applyAppearance } from '../src/pi/renderer/Appearance';
import { FirstConnection } from '../src/pi/renderer/FirstConnection';
import { SettingsPanel } from '../src/pi/renderer/SettingsPanel';
import type { Bridge, Settings } from '../src/pi/shared';

// Only these synthetic, in-memory responses reach the renderer. No host, storage or provider.
const settings: Settings = {
  profiles: [{
    id: 'sample', active: true, locked: false, status: 'passed',
    provider: 'example', providerName: '示例服务 Example', model: 'example-chat', baseUrl: 'https://api.example.invalid/v1',
    api: 'openai-completions', supportsImages: true, contextWindow: 131072, maxOutputTokens: 8192,
    thinkingMode: 'reasoning-effort', reasoningEffort: 'max', reasoningEffortLevels: ['none', 'low', 'high', 'max'],
  }],
  desktop: { theme: 'system' },
  defaultMode: 'steer', permission: 'ask', webProvider: 'duckduckgo', webConfigured: false,
};

const state = document.body.dataset;
const act: Bridge['act'] = async action => {
  if (action.type !== 'model') throw new Error('Unexpected non-model action');
  const { op, model, profileId, providerName, api, thinkingMode, reasoningEffort, reasoningEffortLevels, supportsImages } = action;
  // Do not expose the key or the header payload to the test output, including on failure.
  state.calls = JSON.stringify([...JSON.parse(state.calls || '[]'), {
    op, model, profileId, providerName, api, thinkingMode, reasoningEffort, reasoningEffortLevels, supportsImages,
    hasKey: Boolean(action.apiKey), hasHeaders: !!Object.keys(action.headers ?? {}).length,
  }]);
  if (state.fail) throw new Error('连接失败。API Key: ' + action.apiKey + ' ' + Object.values(action.headers ?? {}).join(' '));
  return { message: '连接测试通过' };
};
Object.assign(window, { friendPi: { act } });
// main.tsx leaves settings when Escape reaches the window without preventDefault.
window.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !event.defaultPrevented) state.escaped = 'true';
});
const done = async () => { state.done = 'true'; };
applyAppearance(desktopPrefs(settings));
createRoot(document.getElementById('root')!).render(location.search === '?first'
  ? <FirstConnection onDone={done} />
  : <SettingsPanel settings={settings} target="model" sessions={[]} act={act}
      companionAvailable onOpenSession={done} onOpenPersonal={done} onStartAgent={done}
      onSkillDraft={done} onClose={done} />,
);
