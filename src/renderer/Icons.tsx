export type IconName = 'skills' | 'check' | 'rounds' | 'schedule' | 'goal' | 'globe' | 'back' | 'forward' | 'compose' | 'hand' | 'smart' | 'chat' | 'folder' | 'sidebar' | 'file' | 'swarm' | 'context' | 'settings' | 'history' | 'search' | 'shield' | 'plan' | 'single' | 'plus' | 'pin' | 'archive' | 'workbench' | 'eye' | 'source' | 'copy' | 'changes' | 'agent' | 'keyboard' | 'appearance' | 'reply' | 'terminal';

interface Drawing {
  outline: string;
  details?: string;
  shade?: true;
  facet?: string;
}

const windowOutline = 'M6 4.5h12a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2Z';
const drawings: Record<IconName, Drawing> = {
  eye: { outline: 'M2.5 12S6 4.8 12 4.8 21.5 12 21.5 12 18 19.2 12 19.2 2.5 12 2.5 12Z', details:'M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z' },
  source: { outline: 'm7 6-5 6 5 6m10-12 5 6-5 6M14 3l-4 18' },
  copy: { outline: 'M6 8h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM8 8V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-2' },
  changes: { outline: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z', details: 'M9 9.5h6M12 6.5v6M9 16h6' },
  agent: { outline: 'M4 9a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2ZM12 7V3M2 12v2m20-2v2M9 12v2m6-2v2' },
  keyboard: { outline: 'M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM6 9h.3m3.6 0h.3m3.6 0h.3m3.6 0h.3M6 12h.3m3.6 0h.3m3.6 0h.3m3.6 0h.3M8 15.5h8' },
  appearance: { outline:'M21 13a9 9 0 0 1-10-10 9 9 0 1 0 10 10Z', details:'M18 2v6m-3-3h6' },
  reply: { outline:'M10 5 3 11l7 6v-4h3c4 0 6 2 8 5 0-7-3-10-9-10h-2Z' },
  skills: { outline: 'M5 4h4.5v2a2.5 2.5 0 0 0 5 0V4H19a1 1 0 0 1 1 1v4.5h-2a2.5 2.5 0 0 0 0 5h2V19a1 1 0 0 1-1 1h-5v-1.75a2 2 0 0 0-4 0V20H5a1 1 0 0 1-1-1v-5h1.75a2 2 0 0 0 0-4H4V5a1 1 0 0 1 1-1Z' },
  check: { outline: 'm5.5 12.25 4.25 4.25L18.5 7.75' },
  rounds: { outline: 'M4.75 5.75h.75m-.75 6.25h.75m-.75 6.25h.75M9 5.75h10.25M9 12h10.25M9 18.25h10.25' },
  schedule: {
    outline: 'M5.75 5h12.5a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5.75a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z',
    details: 'M8 3.25v3.5M16 3.25v3.5M4.5 9.5h15M8.25 14.5l2.4 2.25 4.9-4.75',
  },
  goal: {
    outline: 'M19.75 11.75A8 8 0 1 1 12.25 4.25M15.75 11.75a4 4 0 1 1-3.5-3.5',
    details: 'm12 12 7.5-7.5M16 4.5h3.5V8',
  },
  globe: {
    outline: 'M20 12A8 8 0 1 1 4 12a8 8 0 1 1 16 0Z',
    details: 'M4.5 12h15M12 4.25c2.2 2.1 3.25 4.7 3.25 7.75S14.2 17.65 12 19.75c-2.2-2.1-3.25-4.7-3.25-7.75S9.8 6.35 12 4.25Z',
    shade: true,
    facet: 'M12 4.5A7.5 7.5 0 0 1 19.5 12h-4.25C15.25 9 14.2 6.6 12 4.5Z',
  },
  back: { outline: 'M10 6.25 4.25 12 10 17.75M4.5 12h15' },
  forward: { outline: 'M14 6.25 19.75 12 14 17.75M4.5 12h15' },
  compose: {
    outline: 'M11.5 5H6.75a2 2 0 0 0-2 2v10.25a2 2 0 0 0 2 2H17a2 2 0 0 0 2-2V12.5',
    details: 'm10 13.1 7.5-7.5a1.75 1.75 0 0 1 2.5 2.45l-7.5 7.5-3.5 1Zm6.35-6.35 2.45 2.45',
    facet: 'm16.65 7.25 1.2-1.2a1.2 1.2 0 0 1 1.7 1.7l-1.2 1.2Z',
  },
  hand: {
    outline: 'M8 12V6.5a1.5 1.5 0 0 1 3 0V5a1.5 1.5 0 0 1 3 0v1.5a1.5 1.5 0 0 1 3 0V8a1.5 1.5 0 0 1 3 0v6.75c0 3.4-2.65 5.75-6 5.75h-1.25a6.3 6.3 0 0 1-5.1-2.6l-3-4a1.6 1.6 0 0 1 2.45-2.05l.9 1Z',
    details: 'M11 7v3.5M14 7v3.5M17 8.5V11',
    shade: true,
    facet: 'M12.5 12H19.5v2.5c0 3-2.1 5.15-5.1 5.45l-3-6.2Z',
  },
  smart: {
    outline: 'M12 3.75c1 4.2 4.05 7.25 8.25 8.25-4.2 1-7.25 4.05-8.25 8.25-1-4.2-4.05-7.25-8.25-8.25 4.2-1 7.25-4.05 8.25-8.25Z',
    shade: true,
    facet: 'M12 4.5c1 3.8 3.7 6.5 7.5 7.5H12Z',
  },
  chat: {
    outline: 'M6 5h12a2 2 0 0 1 2 2v7.25a2 2 0 0 1-2 2h-7.5l-5.25 3.5v-3.6a2 2 0 0 1-1.25-1.9V7a2 2 0 0 1 2-2Z',
    shade: true,
    facet: 'M12.75 5.5h5a1.75 1.75 0 0 1 1.75 1.75v2.25l-6.75 3Z',
  },
  folder: {
    outline: 'M5.75 6h4.5l2 2h5.75a2 2 0 0 1 2 2v6.5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7.75A1.75 1.75 0 0 1 5.75 6Z',
    details: 'M4.5 10.75h15',
    shade: true,
    facet: 'M12 11.25h7.5v5a1.75 1.75 0 0 1-1.75 1.75h-9Z',
  },
  sidebar: {
    outline: windowOutline,
    details: 'M9.75 5v14',
    shade: true,
    facet: 'M6.5 5h3.25v14H6.5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z',
  },
  file: {
    outline: 'M7.25 4h6.5L19 9.25v9a1.75 1.75 0 0 1-1.75 1.75h-10a1.75 1.75 0 0 1-1.75-1.75V5.75A1.75 1.75 0 0 1 7.25 4Z',
    details: 'M13.75 4.5v3.25A1.5 1.5 0 0 0 15.25 9.25h3.25M9 13h6.5M9 16.25h4',
    shade: true,
    facet: 'm14.25 5.25 4 4h-2.75a1.25 1.25 0 0 1-1.25-1.25Z',
  },
  swarm: {
    outline: 'M14.25 5.75a2.25 2.25 0 1 1-4.5 0 2.25 2.25 0 0 1 4.5 0Zm-6 12a2.25 2.25 0 1 1-4.5 0 2.25 2.25 0 0 1 4.5 0Zm12 0a2.25 2.25 0 1 1-4.5 0 2.25 2.25 0 0 1 4.5 0Z',
    details: 'M12 8.25V12l-4.5 4.1m4.5-4.1 4.5 4.1',
    shade: true,
    facet: 'M12 4a1.75 1.75 0 0 1 0 3.5Z',
  },
  context: {
    outline: 'm12 4 8 4-8 4-8-4Z',
    details: 'm4.5 12 7.5 3.75L19.5 12m-15 4 7.5 3.75L19.5 16',
    shade: true,
    facet: 'm12 4.5 7 3.5-7 3.5Z',
  },
  settings: {
    outline: 'M11.75 7.5a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 0 1 3.5 0Zm4 9a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 0 1 3.5 0Z',
    details: 'M4.25 7.5H8m4 0h7.75m-15.5 9H12m4 0h3.75',
    shade: true,
  },
  history: {
    outline: 'M5.35 7.75a8 8 0 1 1 0 8.5',
    details: 'M4.75 4.5v4.25H9M12 8v4.25l2.75 1.75',
  },
  search: {
    outline: 'M16.25 10.75a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0Z',
    details: 'm14.85 14.85 4.4 4.4',
    shade: true,
    facet: 'M10.75 5.75a5 5 0 0 1 5 5h-5Z',
  },
  shield: {
    outline: 'M12 4l7 2.75v4.75c0 3.5-2.75 6.45-7 8.5-4.25-2.05-7-5-7-8.5V6.75Z',
    details: 'm8.75 11.75 2.2 2.2 4.3-4.3',
    shade: true,
    facet: 'm12 4.5 6.5 2.6v4.4c0 3.3-2.65 6.1-6.5 8Z',
  },
  plan: {
    outline: 'M9 16.75v-.6c0-1.15-.6-1.9-1.35-2.7a6 6 0 1 1 8.7 0c-.75.8-1.35 1.55-1.35 2.7v.6Z',
    details: 'M9.75 20h4.5',
    shade: true,
    facet: 'M12 4.1a5.45 5.45 0 0 1 4 9.05c-.75.8-1.45 1.6-1.5 3.1H12Z',
  },
  single: {
    outline: 'M15.25 7.75a3.25 3.25 0 1 1-6.5 0 3.25 3.25 0 0 1 6.5 0Z',
    details: 'M5.5 19v-.5a6.5 6.5 0 0 1 13 0v.5',
    shade: true,
    facet: 'M12 5a2.75 2.75 0 0 1 0 5.5Z',
  },
  plus: { outline: 'M12 5.5v13M5.5 12h13' },
  pin: {
    outline: 'M9.5 4.25h5a1.25 1.25 0 0 1 1.2 1.6l-.9 3a3 3 0 0 0 .2 2.1l1.1 2.1a.75.75 0 0 1-.65 1.1H8.55a.75.75 0 0 1-.65-1.1l1.1-2.1a3 3 0 0 0 .2-2.1l-.9-3a1.25 1.25 0 0 1 1.2-1.6Z',
    details: 'M12 14.5v5.25',
  },
  archive: {
    outline: 'M4.25 5.75h15.5a.75.75 0 0 1 .75.75v2.25a.75.75 0 0 1-.75.75H4.25a.75.75 0 0 1-.75-.75V6.5a.75.75 0 0 1 .75-.75Z',
    details: 'M5.5 9.5v8.25c0 .4.35.75.75.75h11.5c.4 0 .75-.35.75-.75V9.5M9.75 13.25h4.5',
  },
  terminal: {
    outline: 'M4.5 5.25h15a1.75 1.75 0 0 1 1.75 1.75v10a1.75 1.75 0 0 1-1.75 1.75h-15A1.75 1.75 0 0 1 2.75 17V7A1.75 1.75 0 0 1 4.5 5.25Z',
    details: 'm7 9.25 3 2.75-3 2.75M12.5 14.75h4.25',
  },
  workbench: {
    outline: windowOutline,
    details: 'M10.5 5v14m.5-7h8.5',
    shade: true,
    facet: 'M6.5 5h4v14h-4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z',
  }
};

export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  const { outline, details, shade, facet } = drawings[name];
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" className="ui-icon">
    {shade && <path className="ui-icon-shade" d={outline} fill="currentColor" fillOpacity=".08" stroke="none" />}
    {facet && <path className="ui-icon-facet" d={facet} fill="currentColor" fillOpacity=".18" stroke="none" />}
    <path d={outline} />
    {details && <path d={details} fill="none" />}
  </svg>;
}
