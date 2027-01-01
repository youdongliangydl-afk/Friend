import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { Bridge } from './shared';
import { prepareLaunch, playLaunch } from './renderer/launch';
import { installNativeLaunch } from './renderer/native-launch-client';
import { widgetURL, widgetLimit, widgetProbe } from './widget';
// The standalone overlay shares index.html but never receives the main-window flag.
const launchTheme = process.argv.find(arg => arg.startsWith('--friend-launch='))?.split('=')[1];
const coldDocument = window === window.top && !location.search && !process.argv.includes('--friend-companion=overlay');
if (launchTheme && coldDocument && process.argv.includes('--friend-native-launch')) {
  installNativeLaunch(ipcRenderer, launchTheme);
} else if (launchTheme && coldDocument) {
  let shown = false;
  const visibility = (_event: unknown, visible = true) => {
    shown = visible;
    playLaunch(visible);
  };
  const detach = () => {
    ipcRenderer.removeListener('pi:playLaunch', visibility);
    ipcRenderer.send('pi:launchFinished');
  };
  ipcRenderer.on('pi:playLaunch', visibility);
  document.addEventListener('readystatechange', () => {
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    if (nav && nav.type !== 'navigate') return detach();
    prepareLaunch(launchTheme, detach);
    if (shown) playLaunch();
  }, { once: true });
}
const invoke = (name: string, ...args: unknown[]) => ipcRenderer.invoke('pi:' + name, ...args);
const api: Bridge = {
  answerVisual: request => invoke('answerVisual', request),
  companion: request => invoke('companion',request),
  companionChanged: cb => {
    const listener = () => cb();
    ipcRenderer.on('pi:companionChanged',listener);
    return () => ipcRenderer.removeListener('pi:companionChanged',listener);
  },
  restoreDraft: (id, request, link) => invoke('restoreDraft', id, request, link),
  readDraft: (id, opId, link) => invoke('readDraft', id, opId, link),
  saveDraft: (id, input, link) => invoke('saveDraft', id, input, link),
  projectCandidate: (request) => invoke('projectCandidate', request),
  personalCollaboration: (request) => invoke('personalCollaboration', request),
  localDesk: (request) => invoke('localDesk', request),
  projectFollowup: (request) => invoke('projectFollowup', request),
  deliveryView: (request) => invoke('deliveryView',request),
  reworkDelivery: (request) => invoke('reworkDelivery',request),
  personalContinuity: (request) => invoke('personalContinuity', request),
  personalTasks: (request) => invoke('personalTasks', request),
  assistantWork: (request) => invoke('assistantWork', request),
  chatWindows: (arg) => invoke('chatWindows', arg),
  inboxChats: (arg) => invoke('inboxChats', arg),
  secretary: (arg) => invoke('secretary', arg),
  doroMac: (arg) => invoke('doroMac', arg),
  showMicrophonePrivacy: () => invoke('showMicrophonePrivacy'),
  workVoice: request => invoke('workVoice',request),
  workVoiceEvent: cb => {
    const listener=(_event:unknown,message:import('./work-voice-contract').WorkVoiceEvent)=>cb(message);
    ipcRenderer.on('pi:workVoiceEvent',listener);
    return ()=>ipcRenderer.removeListener('pi:workVoiceEvent',listener);
  },
  personalVoice: (request) => invoke('personalVoice',request),
  voiceWindowVisibility: cb => {
    const listener=(_event:unknown,visible:boolean)=>cb(visible);
    ipcRenderer.on('pi:personalVoiceWindow',listener);
    return ()=>ipcRenderer.removeListener('pi:personalVoiceWindow',listener);
  },
  voiceEvent: (cb) => {
    const listener=(_event:unknown,message:import('./personal-voice-contract').VoiceSignal)=>cb(message);
    ipcRenderer.on('pi:personalVoiceEvent',listener);
    return ()=>ipcRenderer.removeListener('pi:personalVoiceEvent',listener);
  },
  doroVoice: (arg) => invoke('doroVoice', arg),
  workDictation: (arg, workspace) => invoke('workDictation', arg, workspace),
  spaceRecords: (arg) => invoke('spaceRecords', arg),
  workSkill: (request) => invoke('workSkill', request),
  inspectCapability: (id) => invoke('inspectCapability', id),
  manageCapability: (arg) => invoke('manageCapability', arg),
  runCapability: (arg) => invoke('runCapability', arg),
  textMemory: (action) => invoke('textMemory', action),
  wallpaper: (op, patch) => invoke('wallpaper', op, patch),
  searchProject: (id, query, token) => invoke('searchProject', id, query, token),
  cancelProjectSearch: (token) => invoke('cancelProjectSearch', token),
  suggestions: (id, reply) => invoke('suggestions', id, reply),
  dismissSuggestions: (id, reply) => invoke('dismissSuggestions', id, reply),
  storage: () => invoke('storage'),
  clearPreviewCache: (expected) => invoke('clearPreviewCache', expected),
  openStorageFolder: () => invoke('openStorageFolder'),
  storageArchive: (id) => invoke('storageArchive', id),
  archivedUnavailable: () => invoke('archivedUnavailable'),
  revealDelivery: (id, version) => invoke('revealDelivery', id, version),
  openDelivery: (id, version) => invoke('openDelivery', id, version),
  browserSettings: () => invoke('browserSettings'),
  browserSettingsUpdate: (patch) => invoke('browserSettingsUpdate', patch),
  browserDataClear: (options) => invoke('browserDataClear', options),
  exportWidget: (id, message, values, format) => invoke('exportWidget', id, message, values, format),
  exportSession: (id) => invoke('exportSession', id),
  browserFollow: (id, url) => invoke('browserFollow', id, url),
  pasteImage: (id, data, mime) => invoke('pasteImage', id, data, mime),
  pasteText: (id, text) => invoke('pasteText', id, text),
  unavailableDraftFiles: (id, paths) => invoke('unavailableDraftFiles', id, paths),
  attachmentImage: (id, path) => invoke('attachmentImage', id, path),
  syncCaptures: (drafts) => invoke('syncCaptures', drafts),
  verifyDraftAttachments: (drafts) => invoke('verifyDraftAttachments', drafts),
  captureInfo: () => invoke('captureInfo'),
  captureClean: () => invoke('captureClean'),
  openCaptures: () => invoke('openCaptures'),
  listJobs: (id) => invoke('listJobs', id),
  readJob: (id, jobId) => invoke('readJob', id, jobId),
  stopJob: (id, jobId) => invoke('stopJob', id, jobId),
  jobsChanged: (cb) => {
    const listener = (_event: unknown, id: string) => cb(id);
    ipcRenderer.on('pi:jobsChanged', listener);
    return () => ipcRenderer.removeListener('pi:jobsChanged', listener);
  },
  pickWorktreePath: id => invoke('pickWorktreePath', id),
  openWorktreeProject: (id, path) => invoke('openWorktreeProject', id, path),
  workChecks: request => invoke('workChecks', request),
  workDesk: request => invoke('workDesk', request),
  workGit: (id, request) => invoke('workGit', id, request),
  terminal: (id, op, input, cols, rows) => invoke('terminal', id, op, input, cols, rows),
  terminalEvent: (cb) => {
    const listener = (_event: unknown, id: string, kind: 'data' | 'exit', data: string) => cb(id, kind, data);
    ipcRenderer.on('pi:terminalEvent', listener);
    return () => ipcRenderer.removeListener('pi:terminalEvent', listener);
  },
  snapshot: () => invoke('snapshot'),
  conversationSources: id => invoke('conversationSources', id),
  conversationPreview: (id, ref) => invoke('conversationPreview', id, ref),
  waitResult: (input) => invoke('waitResult', input),
  view: (id, workExecution) => invoke('view', id, workExecution),
  retryCheckpoint: (id, entryId, paths) => invoke('retryCheckpoint', id, entryId, paths),
  trajectory: (id) => invoke('trajectory', id),
  prepareSession: (id) => invoke('prepareSession', id),
  searchMessages: (query, ids) => invoke('searchMessages', query, ids),
  act: (action) => invoke('act', action),
  openSession: (cb) => {
    const listener = (_event: unknown, id: string) => cb(id);
    ipcRenderer.on('pi:openSession', listener);
    return () => ipcRenderer.removeListener('pi:openSession', listener);
  },
  navigate: (cb) => {
    const listener = (_event: unknown, target: 'assistant' | 'settings', alertId?: string, draft?: import('./companion-window-contract').OverlayDraft) => cb(target,alertId,draft);
    ipcRenderer.on('pi:navigate', listener);
    return () => ipcRenderer.removeListener('pi:navigate', listener);
  },
  acceptOverlayDraft: (owner, ticket) => invoke('acceptOverlayDraft', owner, ticket),
  removeOverlayReference: (owner, id) => invoke('removeOverlayReference', owner, id),
  changed: (cb) => {
    const listener = (_event: unknown, id?: string) => cb(id);
    ipcRenderer.on('pi:changed', listener);
    return () => ipcRenderer.removeListener('pi:changed', listener);
  },
  pickFiles: (id) => invoke('pick', id),
  pickMatterProjects: () => invoke('pickMatterProjects'),
  pickCreationFiles: () => invoke('pickCreationFiles'),
  pickHandoffProject: (purpose) => invoke('pickHandoffProject', purpose),
  matterPreview: (id, index) => invoke('matterPreview', id, index),
  loginItem: (enabled) => invoke('loginItem', enabled),
  systemSettings: (section) => invoke('systemSettings', section),
  filePath: (file, id) => {
    const path = webUtils.getPathForFile(file);
    if (path) ipcRenderer.send('pi:drop', path, id);
    return path;
  },
  list: (id, dir) => invoke('list', id, dir),
  image: (id, path, expectedHash) => invoke('image', id, path, expectedHash),
  read: (id, path, workspace) => invoke('read', id, path, workspace),
  workFileHash: (id, path, workspace) => invoke('workFileHash', id, path, workspace),
  workPdfPage: (id, request) => invoke('workPdfPage', id, request),
  documentPreview: (id, path) => invoke('documentPreview', id, path),
  open: (id, path) => invoke('open', id, path),
  browserFetch: (id, url) => invoke('browserFetch', id, url),
  browserOpen: (id, url) => invoke('browserOpen', id, url),
  rewind: (id, messageId) => invoke('rewind', id, messageId),
};
const isCompanion = process.argv.includes('--friend-companion=overlay');
if (isCompanion && process.isMainFrame) {
  const overlay: import('./companion-window-contract').CompanionWindowBridge = {
    command: request => invoke('companionWindow', request),
    personalVoice: request => invoke('companionWindowVoice', request),
    dictate: request => invoke('companionWindowDictate', request),
    onChange: cb => {
      const listener = () => cb();
      ipcRenderer.on('pi:companionWindowChanged',listener);
      return () => ipcRenderer.removeListener('pi:companionWindowChanged',listener);
    },
    voiceEvent: cb => {
      const listener = (_event: unknown, signal: import('./personal-voice-contract').VoiceSignal) => cb(signal);
      ipcRenderer.on('pi:companionWindowVoiceEvent',listener);
      return () => ipcRenderer.removeListener('pi:companionWindowVoiceEvent',listener);
    },
  };
  contextBridge.exposeInMainWorld('friendCompanionWindow',overlay);
} else if (!isCompanion) contextBridge.exposeInMainWorld('friendPi',api);

// Test only in an opaque-origin iframe. Never evaluate generated code in the
// application window or preload. A transferred port is good for one check.
if (process.isMainFrame && !isCompanion)
  ipcRenderer.on('pi:test-widget', (event, html: unknown) => {
    const result = event.ports[0];
    if (!result || typeof html !== 'string' || html.length > widgetLimit) return;
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('aria-hidden', 'true');
    frame.setAttribute('inert', '');
    frame.style.cssText =
      'position:fixed;left:-2000px;top:0;border:0;width:680px;height:500px;opacity:0;pointer-events:none';
    const { port1, port2 } = new MessageChannel();
    let done = false;
    let settle: number | undefined;
    const timeout = window.setTimeout(() => finish('timeout'), 6300);
    function finish(status: string | {error: string; detail: string} | ReturnType<typeof widgetProbe>) {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      clearTimeout(settle);
      frame.remove();
      port1.close();
      result.postMessage(status);
      result.close();
    }
    port1.onmessage = ({ data }) => {
      if (data?.type === 'error')
        finish({
          error: data.kind === 'reference' || data.kind === 'syntax' || data.kind === 'inert' ? data.kind : 'runtime',
          detail: typeof data.detail === 'string' ? data.detail.slice(0, 120) : '',
        });
      if (data?.type === 'narrow' && !done && frame.style.width !== '360px') {
        frame.style.width = '360px';
        port1.postMessage({narrow:true});
      }
      if (data?.type === 'checked' && settle === undefined) {
        const samples = widgetProbe(data);
        settle = window.setTimeout(() => finish(samples), 100);
      }
    };
    frame.addEventListener(
      'load',
      () => {
        frame.contentWindow?.postMessage({ html, saved: [], check: true }, '*', [port2]);
      },
      { once: true },
    );
    frame.src = widgetURL;
    document.body.append(frame);
  });
