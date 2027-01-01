import { AnswerVisualService, generateAnswerVisual } from './answer-visual-service';
import { completedVisualMessage } from './answer-visual-message';
import { chooseAnswerVisuals } from './answer-visual-policy';
import { isAnswerVisualSurface, type AnswerVisualConversation, type AnswerVisualRequest, type AnswerVisualScope } from './answer-visual-contract';
import { companionModelRoute } from './companion-model';
import { sessionMode } from './session-thinking';
import { desktopPolicyChange, desktopModelChange } from './desktop-grant-change';
import { worktreeProjects } from './worktree-project';
import { WorkDesk } from './work-desk';
import { WorkLookup } from './work-lookup';
import { WorkQuote } from './work-quote';
import { QuoteWatch } from './quote-watch';
import { deskQuoteSources } from './desk-quote-sources';
import { personalFeeNotice } from './renderer/personal-fee';
import { WorkCheckService } from './work-check-service';
import { desktopWorkGit } from './desktop-work-git';
import { executionApprovals } from './execution-approval';
import { runWorkGit } from './work-git';
import { TerminalTransition } from './terminal-transition';
import { CompanionService } from './companion-service';
import { outgoingReviewIntent, outgoingStatusIntent } from './companion-outgoing-dialogue';
import { dialogueDrafts } from './companion-outgoing-cards';
import { appearanceValues, desktopPrefs } from './preferences';
import { CompanionWindow, type CompanionWindowItem } from './companion-window';
import { closeDecision, currentNotice, urgentNotice } from './desktop-notices';
import { captureContext, listSenseWindows } from './companion-sense';
import { WorkVoiceService } from './work-voice-service';
import { readWorkVoiceReceipt, workVoiceBinding } from './work-voice-host';
import { voicePrefix } from './personal-voice-contract';
import { registerCardScheme, installCardSandbox, guardCardNavigation, testCard, standaloneCard } from './widget-sandbox';
import { desktopSnapshot } from './desktop-visibility';
import { pausePersonalMatter, personalPauseSnapshot } from './personal-pause';
import { widgetVector } from './widget-vector';
import { widgetPNG } from './widget-png';
import { profiles as connectedProfiles } from './companion-policy';
import { previewArk } from './preview-ark';
import { WorkProjects } from './work-projects';
import { CreationFiles } from './draft-attachments';
import { homedir } from 'node:os';
import { computerUseBundleName, productName, profileDirectory, priorProduct } from './profile-location';
import { recentChats } from './secretary-sources';
import { workVoicePending, workVoiceDecide, workVoiceRevoke } from './execution-approval';
import type { VoiceActionTurn, VoiceOutgoing, VoiceApprovalHost } from './personal-voice-service';
import { PersonalCallViews } from './personal-call-views';
import type { VoiceInterpreter } from './voice-intent';
import { DictationOrigins } from './dictation-origin';
import type { VoiceGoal } from './voice-goal';
import { hasOlderPersonalCopies } from './personal-file-copies';
import { createVoiceModel } from './voice-model-host';
import { ContinuousAudio } from './continuous-audio';
import { DoroVoiceService, nativeWindow } from './doro-native';
import {
  app,
  BrowserWindow,
  Notification,
  powerMonitor,
  net,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  screen,
  systemPreferences,
  clipboard,
  shell,
  session,
  type IpcMainInvokeEvent,
} from 'electron';
import { basename, dirname, join, isAbsolute, relative } from 'node:path';
import { mkdirSync, mkdtempSync, realpathSync, lstatSync, statSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { PiHost, archivedProjectAvailable, textError } from './host';
import { active, PiCatalog } from './catalog';
import { verificationAnchor, verificationPrefix } from './work-resume';
import { assertTransferPair } from './work-transfer-policy';
import { ExecutionUpgradeBlocked } from './durable-storage';
import { WorkSkillService } from './work-skill-service';
import { createPiSettings } from './settings';
import { searchMessages } from './search';
import { searchProject } from './project-search';
import { createWallpaperService } from './wallpaper';
import { resolveAgentProfile } from './agent-profiles';
import { wakeConflict } from './shortcut-conflicts';
import { validateShortcutBindings } from './shortcuts';
import { createAppPresence } from './app-presence';
import { trackLaunchWindow } from './launch-window';
import { attachNativeLaunch, loadNativeLaunch } from './native-launch';
import { createPiBrowser } from './browser';
import { createBrowserSettings, validateBrowserClearOptions } from './browser-settings';
import { buildSessionMarkdown, sessionExportFilename } from './session-export';
import { scanStorage, canArchiveStorageSession, PreviewCache } from './storage';
import { CaptureCache } from './capture-cache';
import { preserveDraftPastes } from './archive-draft-images';
import { DraftAttachmentStore } from './draft-attachments';
import { pastePicture, registerCaptures } from './capture-desktop';
import { SuggestionService } from './suggestion-service';
import { PiTerminals } from './terminal';
import { Coordinator } from './coordinator';
import { LocalDeskService } from './local-desk-service';
import { LocalReviewStore } from './local-review-store';
import { localDeliveryActivity } from './mac-delivery';
import { PersonalBoardService } from './personal-board-service';
import { ConversationSources } from './conversation-sources';
import { requireReferenceQuestion } from './conversation-reference';
import { AssistantWorkAccess, assertAssignmentRead, ordinarySearchAllowed } from './assistant-work-access';
import { PersonalDecisionService } from './personal-decision-service';
import { ProjectFollowupService, type FollowupDecision } from './project-followup-service';
import { ProjectCandidateService } from './project-candidate-service';
import { trackedFileIsClean } from './project-followup-git';
import { captureProjectVerification, verifyProjectBuild } from '../tools/project-integration';
import { PersonalCollaborationService } from './personal-collaboration-service';
import { collaborationProjection, installCollaborationSourceRetirement } from './personal-collaboration-projection';
import { DesktopActions } from './desktop-actions';
import { createInteractivePiBrowser } from './interactive-browser';
import { installVoiceAssets, voiceAssetsReady } from './voice-assets';
import { rasterMime } from '../desktop/media';
import { WorkspaceFiles } from '../tools/files';
import { readWorkPdfPage } from './work-pdf';
import { readWorkspaceDocument } from './document-preview';
import { assertPublicUrl, parseWebUrl } from '../web/fetch';
import type { Action, Snapshot } from './shared';
import type { McpReview, McpServerStatus } from '../mcp/types';
import {
  deliveryDocumentBytesAllowed,
  isDeliveryDocumentPath,
  isArchivedDeliveryVersion,
  deliveryReceiptComplete,
} from './delivery-document';
import { openableArchivedDelivery, readArchivedDelivery } from './delivery-evidence';

// Isolated Computer Use runs must not bring the test client to the user's desktop.
const hiddenTest =
  process.env.FRIEND_ISOLATED_TEST === '1' &&
  !!process.env.FRIEND_PI_DATA_DIR &&
  process.argv.includes('--friend-hidden-test');
if (hiddenTest && process.platform === 'darwin') app.setActivationPolicy('prohibited');
const startupMarks =
  process.env.FRIEND_ISOLATED_TEST === '1' &&
  process.env.FRIEND_PI_TIMING === '1' &&
  process.env.FRIEND_PI_DATA_DIR
    ? new Set<string>()
    : undefined;
function markStartup(stage: string) {
  if (!startupMarks || startupMarks.has(stage)) return;
  startupMarks.add(stage);
  console.log('FRIEND_STARTUP ' + JSON.stringify({ stage, at: Date.now() }));
}
registerCardScheme();
markStartup('main');
process.umask(0o077);
const support = app.getPath('appData');
const requested = profileDirectory(support, process.env.FRIEND_PI_DATA_DIR || process.env.FOREST_PI_DATA_DIR);
// On upgrade, initialize Electron's macOS secure storage under the profile's original name.
// Set the public app name before menus, windows and the tray are created. No key is exported.
const profileName = basename(requested);
if (process.platform === 'darwin' && (requested === join(support, priorProduct) ||
  (productName !== 'Friend' && profileName !== productName))) {
  app.setName(profileName);
  app.once('will-finish-launching', () => app.setName(productName));
}
app.once('ready', () => app.setName(productName));
if (!isAbsolute(requested)) throw Error('FRIEND_PI_DATA_DIR 必须是绝对目录');
mkdirSync(requested, { recursive: true, mode: 0o700 });
const root = realpathSync.native(requested);
if (productName !== 'Friend' && (basename(root) !== profileName ||
    (profileName !== productName && root !== join(realpathSync.native(support), profileName)))) {
  throw Error('候选版数据目录必须保留独立应用名');
}
app.setPath('userData', root);
app.setPath('sessionData', join(root, 'chromium'));
const entry = join(__dirname, 'index.html');
const trusted = pathToFileURL(entry).href;
const browsing = createBrowserSettings(root);
const interactive = createInteractivePiBrowser(browsing);
const browser = createPiBrowser(browsing);
let captures: CaptureCache;
let draftAttachments: DraftAttachmentStore;
let suggestions: SuggestionService;
let answerVisuals: AnswerVisualService;
const terminals = new PiTerminals(
  (id) => {
    const s = host.catalog.get(id);
    if (s.kind === 'assistant' || s.archived || s.projectDiagnosis || realpathSync.native(s.workspace) !== s.workspace)
      throw Error('请在有效的普通会话中打开终端');
    return s.workspace;
  },
  (id, kind, data) => {
    if (!closing && win && !win.isDestroyed() && !win.webContents.isDestroyed())
      win.webContents.send('pi:terminalEvent', id, kind, data);
  },
  () => {
    if (!closing && win && !win.isDestroyed() && !win.webContents.isDestroyed())
      win.webContents.send('pi:changed');
  },
);
const doroVoice = new DoroVoiceService();
// All microphone decisions originate in this trusted window. Raw audio and the
// decoder never cross IPC. File receipt and project grants are checked again
// when a complete turn is submitted.
let screenLocked=false;
function audioVisible() {
  return !closing && !quitWait && !screenLocked && !!win && !win.isDestroyed() && !win.webContents.isDestroyed() &&
    win.isVisible() && !win.isMinimized();
}
// Read only the current surface's conversation. An approval is isolated
// from all chat history, including model answers and quoted material.
const interpretVoice: VoiceInterpreter = async input => {
  const {ownerId, surface, signal} = input;
  if (!host || closing || screenLocked || suspended || signal.aborted) return;
  const session = host.catalog.sessions.get(ownerId);
  if (!session || (surface === 'personal' && ownerId !== liveOwner())) return;
  const context: string[] = [];
  const unchanged = surface === 'personal' && !input.pending && !input.editing && !input.manual ?
    companion.voiceContextCurrent(ownerId,input.boundInvitation,input.reference?.matterId) : undefined;
  if (!input.pending && !input.editing && !input.manual && input.scope !== 'locate' &&
      (surface === 'work' || host.companionModelAllowed(session,session.profileId,['apps']))) {
    const recent = host.view(ownerId).messages.filter(m => (m.role === 'user' || m.role === 'assistant') &&
        !m.running && !m.error && !m.tool && !m.taskOrigin && !m.priorWorkspace && !m.personalDelivery &&
        !m.companionRef && !m.materials?.length && !!m.text.trim()).slice(-4);
    for (const m of recent) context.push(m.role + ': ' + m.text.slice(0,240));
    if (surface === 'personal') {
      context.push(...companion.voiceContext(ownerId,input.boundInvitation));
      const titles = coordinator.manager.list().filter(t => !t.takeover && ['running','waiting','review'].includes(t.status))
        .slice(0,6).map(t => t.title.slice(0,80));
      if (titles.length) context.push('当前任务名称 ' + JSON.stringify(titles));
    }
  }
  const {boundInvitation: _bound, ...request} = input;
  const fileCopies = surface === 'personal' && !input.pending && host.companionModelAllowed(session,session.profileId,['apps']) &&
    hasOlderPersonalCopies(host.catalog.db,ownerId);
  const result = await createVoiceModel(host)({...request, context, fileCopies});
  if (!result || signal.aborted || closing || screenLocked || suspended) return;
  if (unchanged && (result.kind === 'discard' || result.kind === 'outgoingReview' || result.kind === 'outgoingCancel' ||
      ('route' in result && (['watch','matter','invitation','outgoing','roster'].includes(result.route) ||
        result.route === 'desktop' && result.args?.draft))) && !unchanged()) return;
  return result;
};
const workCalls:WorkVoiceService = new WorkVoiceService({
  interpret: interpretVoice,
  queue:(id,requestId)=>host.catalog.queue(id).find(row=>row.id===requestId),
  available:()=>!overlay?.isDictating && audioVisible() && !!win?.isFocused() && !calls.active && !doroVoice.active && !privateOperation(),
  current:(id,workspace)=>{
    if (!audioVisible() || !coordinator || switching.has(id) || desktop.busy(id) ||
        coordinator.schedule.describe('chat:'+id)?.activeRun || coordinator.agents.childIds().has(id)) return;
    return workVoiceBinding(host,id,workspace);
  },
  device:emit=>new ContinuousAudio(emit),
  send:(id,requestId,text,kind)=>{
    const query=kind==='query';
    host.send({type:'send',id,requestId,mode:query?'followUp':'steer',text:voicePrefix+text},
      query ? '本轮为语音答疑，仅根据现有资料回答。不得修改要求、执行命令、写文件、控制电脑或使用外部服务。' :
        '用户已核对本次语音调整。沿用原工作区、工具范围和审批策略，不得扩大权限。');
    suggestions.clear(id);
  },
  receipt:(id,request)=>readWorkVoiceReceipt(host,id,request),
  emit:event=>{if(audioVisible())win!.webContents.send('pi:workVoiceEvent',event)},
});
function personalVoiceMessages(owner:string) {
    const messages=host.view(owner).messages;
    // The visible timeline intentionally strips the internal turn object.
    // Restore only the exact owner's consumed entry binding in memory for TTS.
    const lookup=host.catalog.db.prepare(`SELECT h.request_id FROM pi_input_handoffs h
      JOIN commands c ON h.request_id=c.id AND h.sid=c.sid
      WHERE h.sid=? AND h.entry_id=? AND h.request_id LIKE 'voice-%'
      AND h.phase='received' AND c.state='consumed' LIMIT 2`);
    const projected = workDesk?.project(owner,messages,true) ?? messages;
    return projected.map(m=>{
      if(m.role!=='user'||!m.text.startsWith('【语音转写】'))return m;
      const ids=lookup.all(owner,m.entryId??m.id);
      return ids.length===1?{...m,personalTurn:{kind:'user' as const,requestId:String(ids[0].request_id)}}:m;
    });
  }
function verifyVoiceReference(owner:string,ref:import('./personal-voice-contract').VoiceReference){
    if(owner!==coordinator.manager.id)return false;
    if(!ref.taskId&&!ref.matterId)return true;
    const tasks=coordinator.manager.list().filter(t=>ref.taskId?t.id===ref.taskId:t.matterId===ref.matterId);
    return !!tasks.length ? tasks.every(t=>coordinator.manager.desktopAssignmentReadable(t.id,t.sessionId)) :
      !!ref.matterId&&coordinator.manager.listMatters().some(m=>m.id===ref.matterId);
  }
function endVoiceDesktop(owner:string, requests:ReadonlySet<string>, callId:string,stopOnly?:boolean) {
  coordinator.manager.endVoiceDesktop(owner,requests,callId,stopOnly);
}
function voiceAllowSensitive(owner:string) {
  return owner===liveOwner() && coordinator.manager.mac.policy(owner).allowSensitive===true;
}
const voiceApproval:VoiceApprovalHost={
  pending:scope=>personalActionAvailable(scope.owner)?workVoicePending(host,scope):undefined,
  decide:(scope,item,allow)=>personalActionAvailable(scope.owner)&&currentPersonalCall(scope.owner,item.requestId)===scope.callId
    ?workVoiceDecide(host,scope,item,allow):'expired',
  revoke:scope=>workVoiceRevoke(host,scope),
};
const voiceOutgoing:VoiceOutgoing={
  async review(owner,current,send){
    const available=()=>current() && !screenLocked && !suspended && owner===liveOwner() && !privateOperation();
    if(!available())throw Error('通话状态已变化。');
    const result=await companion.reviewOutgoing(owner,available,send);
    if(available())openFromMenu('assistant');
    return result;
  },
  cancel(owner){
    if(owner===liveOwner())companion.cancelOutgoingReview(owner);
  },
};
function currentPersonalCall(owner:string,requestId:string) {
  return calls.currentCall(owner,requestId);
}
function announcePersonalCall(owner:string,callId:string,receiptId:string,text:string) {
  return calls.announce(owner,callId,receiptId,text);
}
const voiceActionTurn:VoiceActionTurn=async({ownerId,callId,requestId,text,reference,signal,valid,recheckValid,invitation,intent})=>{
  const current=()=>valid()&&personalActionAvailable(ownerId);
  if(!current())return '本轮已停止。';
  if (intent.kind === 'query' || intent.route !== 'ticket')
    return companion.actionTurn(ownerId,text,requestId,current,reference.matterId,true,invitation,intent);
  if (invitation) return '本轮已停止。';
  const unavailable='当前票务窗口不可查看。';
  if(hiddenTest||reference.matterId||reference.taskId||reference.fileRef)return unavailable;
  const binding=coordinator.manager.ticketVoiceBinding(ownerId);
  if(!binding)return unavailable;
  const sameRoute=()=>personalActionAvailable(ownerId)&&coordinator.manager.ticketVoiceBinding(ownerId)===binding;
  const ticketCurrent=()=>valid()&&sameRoute();
  const ticket=await coordinator.manager.mac.ticketVoice({ownerId,callId,requestId,text,intent,signal,valid:ticketCurrent,
    recheckValid:()=>recheckValid()&&sameRoute(),local:true,automatic:companion.automatic(ownerId)});
  return ticketCurrent()?ticket?.text??unavailable:'本轮已停止。';
};
const personalCalls = new PersonalCallViews({
  interpret:interpretVoice,
  allowed: owner => !closing && !quitWait && !screenLocked && !suspended && !!coordinator && owner===liveOwner(),
  blocked: () => workCalls.active || doroVoice.active || !!overlay?.isDictating || privateOperation(),
  ended: () => overlay?.clearVoiceReference(),
  approval:voiceApproval, endVoiceDesktop, actionTurn:voiceActionTurn, outgoing:voiceOutgoing, allowSensitive:voiceAllowSensitive,
  takeOver:owner=>{
    const mac=coordinator.manager.mac;
    const stopped = 'takeOverFreefall' in mac && typeof mac.takeOverFreefall==='function' && mac.takeOverFreefall(owner)===true;
    if (stopped) workDesk?.pauseWindow(owner);
    return stopped;
  },
  device: emit => {doroVoice.cancel();return new ContinuousAudio(emit)},
  messages: personalVoiceMessages,
  verify:verifyVoiceReference,
  verifyInvitation:(owner,target)=>companion.verifyVoiceInvitation(owner,target),
  captureInvitationWithdrawal:(owner,callId,target)=>companion.invitations.captureVoiceWithdrawal(owner,callId,target),
  send: turn=>{
    const chip = overlay?.consumeVoiceContext(turn.ownerId);
    companion.send(turn.ownerId,turn.requestId,turn.text,()=>coordinator.manager.voiceInput(turn),{voice:true,chip});
    suggestions.clear(turn.ownerId);
  },
});
const calls = personalCalls.service;
let win: BrowserWindow | undefined, host: PiHost, settings: ReturnType<typeof createPiSettings>;
let closing = false,
  done = false,
  desktop: DesktopActions,
  coordinator: Coordinator;
let rendererRegistered = false;
let projectFollowup: ProjectFollowupService | undefined;
let projectFollowupDecisionPublisher: ((decision: FollowupDecision) => void) | undefined;
let setupFailed = false;
let quitWait: { finished: Promise<void>; finish: () => void } | undefined;
let startupQuitNotice = false;
const workspace = process.env.FRIEND_WORKSPACE ?? process.env.FOREST_WORKSPACE;
const files = new Set<string>();
const projects = new Set<string>();
const workProjects = new WorkProjects(root, homedir(), projectAllowed);
const creationFiles = new CreationFiles();
// Sessions with an in-flight project switch. Terminal start, rewind and a second
// switch are rejected until the host commit or rollback has finished.
const switching = new Set<string>();
const terminalTransition = new TerminalTransition(id => terminals.hasSession(id));
if (workspace && isAbsolute(workspace)) projects.add(realpathSync.native(workspace));

let presence: ReturnType<typeof createAppPresence> | undefined;
let presenceTimer: NodeJS.Timeout | undefined;
// Only the verified main renderer may change grants. The overlay has its own
// restricted bridge and can submit ordinary turns, never edit the permission store.
let companion: CompanionService;
let reviewStore: LocalReviewStore;
let overlay: CompanionWindow;
let suspended = false;
let workDesk: WorkDesk | undefined;
function liveOwner() {
  const id=coordinator.manager.id;
  const s=id ? host.catalog.sessions.get(id) : undefined;
  return coordinator.assistantEnabled && s?.kind==='assistant' && !s.archived ? id : undefined;
}
function invalidateDesktop() {
  const owner = coordinator.manager.id;
  if (owner) coordinator.manager.invalidateDesktop(owner);
}
function checkedOperation(owner: string, token: string) {
  if (owner !== liveOwner() || hiddenTest || !token) throw Error('操作已变化，请重新核对。');
  const operation = coordinator.manager.mac.activity(owner);
  if (!operation || operation.token !== token) throw Error('操作已变化，请重新核对。');
  return operation;
}
function pendingDesktopApproval(owner: string, token: string) {
  const operation = checkedOperation(owner, token);
  const currentRequest=operation.requestId && (operation.ticket?.stage==='review' ?
    !!currentPersonalCall(owner,operation.requestId) : host.currentRequestId(owner)===operation.requestId);
  if (closing || quitWait || suspended || screenLocked || operation.phase !== 'confirm' ||
      !currentRequest ||
      !operation.expiresAt || Date.now() >= operation.expiresAt)
    throw Error('授权请求已过期，请重新核对。');
  return operation;
}
function privateOperation() {
  const owner = liveOwner();
  return !!owner && ['private','checking','stopping'].includes(coordinator.manager.mac.freefall.activity(owner)?.phase??'');
}
function personalActionAvailable(owner:string) {
  return owner===liveOwner()&&!closing&&!quitWait&&!suspended&&!screenLocked&&!privateOperation();
}
const dictations = new DictationOrigins(owner => {
  if (!personalActionAvailable(owner)) return;
  const s = host.catalog.sessions.get(owner);
  if (!s || s.archived) return;
  return JSON.stringify([owner,s.workspace,s.delegationRoot,s.profileId,s.model,s.effectEpoch]);
});

async function recordedDictation(action:import('./doro-mac-types').VoiceAction, valid:()=>boolean) {
  const result=await doroVoice.change(action,valid);
  if (!result.text || !valid()) return {};
  const dictationId=dictations.issue(action.ownerId,result.text);
  return dictationId ? {text:result.text,dictationId} : {};
}

type EditedVoice = Extract<Action,{type:'send'}>;
function sendDictation(input:EditedVoice, current:()=>boolean, fromOverlay=false,
                        chip?:import('./companion-window').CompanionWindowContext) {
  const {id:owner,dictationIds,text,companionRef,materialToken}=input;
  const plain = !chip && !input.conversationRefs && !materialToken && !input.replyTo && !input.supply &&
    !input.taskId && !input.fileRef && !input.attachments?.length && !input.workExecution && !input.waitSummary && !input.deliveryEdit;
  const goal = plain && !fromOverlay && !input.matterId && (!companionRef || companionRef.kind==='goal');
  const goalCurrent = () => !companionRef || companionRef.kind!=='goal' ||
    companion.goals.get(owner,companionRef.id)?.version===companionRef.version;
  const restored = input.restoredDictation === true;
  const sessionScope=host.catalog.sessions.get(owner);
  const ready=()=>current() && goalCurrent() && !!sessionScope && host.catalog.sessions.get(owner)===sessionScope;
  const submit=async(valid:()=>boolean)=>{
    if (!valid()) throw Error('本次听写已失效。');
    const requestId='voice-'+randomUUID();
    const intent=await interpretVoice({surface:'personal',ownerId:owner,callId:requestId,
      dictated:true,goalBound:goal ? !!companionRef : undefined,utterance:text,
      reference:{matterId:input.matterId,taskId:input.taskId,fileRef:input.fileRef},
      signal:AbortSignal.timeout(30_000)});
    if (!valid() || !intent || (intent.kind!=='query' && intent.kind!=='task') || intent.finish)
      throw Error('请核对本次听写。');
    if (intent.kind==='task') {
      if (intent.route==='goal') {
        const voiceGoal=intent.args as VoiceGoal;
        if (!goal || !voiceGoal || (voiceGoal.operation==='change')!==!!companionRef) throw Error('请核对当前目标。');
        return {id:owner,voiceGoal};
      }
      if (restored && intent.route!=='agent' && !(intent.route==='outgoing' &&
          (intent.args?.op==='draft' || intent.args?.op==='revise'))) throw Error('请核对本次听写。');
      if ((!plain || companionRef) && intent.route!=='agent') throw Error('请核对当前引用。');
      if (intent.route==='outgoing' && intent.args?.op==='direct' ||
          intent.route==='invitation' && intent.args?.delivery==='send') throw Error('请核对收件人和内容。');
      if (intent.route==='ticket') throw Error('请在语音通话中核对。');
      if (plain && !companionRef) {
        const result=await companion.actionTurn(owner,text,requestId,valid,input.matterId,true,undefined,intent);
        if (result!==undefined) { suggestions.clear(owner); return {id:owner}; }
      }
    }
    if (!valid()) throw Error('原对话已切换');
    const {dictationIds:_ids,restoredDictation:_restored,...clean}=input;
    companion.send(owner,requestId,text,()=>coordinator.manager.dictatedInput({...clean,requestId},intent),
      {voice:true,chip,ref:companionRef,materialToken,allowPreference:false});
    suggestions.clear(owner);
    return {id:owner};
  };
  // A restored marker only narrows the path. It cannot restore a recording,
  // a grant, a previous user's confirmation or the old call.
  if (restored && !dictationIds) return submit(ready);
  return dictations.submit(owner,dictationIds??[],ready,submit);
}
function endOverlay() {
  overlay?.close();
  if(companion && liveOwner())companion.outgoing.clearDraft(liveOwner()!);
}
function companionChanged() {
  if(closing)return;
  if(win&&!win.isDestroyed()&&!win.webContents.isDestroyed())win.webContents.send('pi:companionChanged');
  if(presence&&!presenceTimer)presenceTimer=setTimeout(refreshPresence,160);
  overlay?.changed();
}
function attachCompanion() {
  const available=()=>!closing&&!suspended&&!quitWait;
  const activeVoice=()=>calls.active||workCalls.active||doroVoice.active;
  const browseWork=(id:string)=>{
    const s=host.catalog.sessions.get(id);
    return !!s&&!s.archived&&!s.parentId&&!s.taskId&&!coordinator.agents.childIds().has(id)&&ordinarySearchAllowed(s);
  };
  companion=new CompanionService(host,coordinator.manager,{
    afterClear:owner=>{
      dictations.clear();
      workDesk?.clear(owner);
      captures.forget(owner);draftAttachments.forget(owner);suggestions.clear(owner);host.curation?.forget(owner);
      overlay.clearDrafts();changed(owner);
    },
    owner:liveOwner,available,locked:()=>screenLocked,online:()=>!suspended&&net.isOnline(),changed:companionChanged,
    currentPersonalCall,announcePersonalCall,
    privateDesktop: privateOperation,
    saveSense:async extension=>{
      if(!win?.isFocused()||screenLocked||!available())return;
      const result=await dialog.showSaveDialog(win,{title:'将本次预览另存到本机',
        defaultPath:'Friend 预览.'+extension,filters:[{name:extension==='jpg'?'JPEG 画面':'纯文本',extensions:[extension]}]});
      return result.canceled?undefined:result.filePath;
    },
    busy:()=>activeVoice()||overlay?.isDictating, browser:interactive,workVisible:browseWork,
    workExclusions: owner => new Set(reviewStore.scope(owner).excluded),
    projectCurrent:path=>projects.has(path),
    tray:()=>!!presence&&!!liveOwner(),
    shortcut:combo=>{if(!hiddenTest)overlay.updateShortcut(combo);},
    login:enabled=>{
      if(process.platform!=='darwin'||!app.isPackaged||hiddenTest)return;
      if(enabled!==undefined)app.setLoginItemSettings({openAtLogin:enabled});
      const actual=app.getLoginItemSettings();
      if(enabled!==undefined&&actual.status==='requires-approval')throw Error('需要在系统设置中确认登录项。');
      return actual.openAtLogin;
    },
    openOverlay:async()=>{await overlay.open();},
    pickScope:async kind=>{
      if(!win||win.isDestroyed()||screenLocked)return;
      const current = host.catalog.list().find(s=>browseWork(s.id)&&!s.temporary)?.workspace ?? (workspace && isAbsolute(workspace) ? workspace : undefined);
      const r=await dialog.showOpenDialog(win,{properties:['openDirectory'],defaultPath:current, title:kind==='work'?'选择要跟进的 Work 项目':'选择允许读取的文件夹'});
      if(r.canceled||!r.filePaths[0])return;
      const path=realpathSync.native(r.filePaths[0]);
      if(path===root||path.startsWith(root+'/')||root.startsWith(path+'/'))throw Error('不能选择助理资料目录或它的上级目录。');
      return path;
    },
    urgent:(owner,event)=>{
      if(hiddenTest||!Notification.isSupported()||!available()||owner!==liveOwner())return;
      const n=new Notification(urgentNotice(event));
      n.once('click',()=>{
        if(!available()||screenLocked||owner!==liveOwner()||
          !currentNotice(event,companion.events.list(owner,companion.policy.get(owner))))return;
        openFromMenu('assistant',event.id);
      });
      n.show();
    },
  });
  const references=(owner:string,kind:'work'|'matter'):CompanionWindowItem[]=>{
    if(owner!==liveOwner())return [];
    if(kind==='work')return host.catalog.list().filter(s=>browseWork(s.id)).map(s=>{
      const get=()=>host.view(s.id).messages.filter(m=>(m.role==='assistant'||m.role==='user')&&m.text&&!m.running)
        .slice(-3).map(m=>m.text.slice(0,1800)).join('\n');
      // Read the body only after an explicit selection; listing titles alone is inert.
      return {key:s.id,title:s.title,detail:'Work · 已有会话',context:{
        get text(){return 'Work 会话「'+s.title+'」\n'+get();},categories:['apps','chat'],current:()=>browseWork(s.id)&&host.catalog.get(s.id).updated===s.updated,
      }};
    });
    const list:CompanionWindowItem[]=[];
    for(const s of [...companion.preparations.list(owner).filter(i=>i.state==='adopted'),...companion.goals.list(owner)]){
      try{
        const context=companion.referenced(owner,{kind:'sessionId' in s?'preparation':'goal',id:s.id,version:s.version});
        list.push({key:s.id,title:s.title,detail:'我的事项',context});
      }catch{/* A restored historical record may have lost the originating source grant. */}
    }
    const state=desktopSnapshot(coordinator.snapshot(),canReadAssignment);
    const denied=new Set(state.unavailableMatterIds);
    for(const t of state.tasks){
      if(t.matterId&&!denied.has(t.matterId)&&!list.some(item=>item.key===t.matterId))
        list.push({key:t.matterId,title:t.topic||t.title,detail:'已交办',reference:{matterId:t.matterId}});
    }
    return list;
  };
  overlay=new CompanionWindow({
    entry,preload:join(__dirname,'preload.cjs'),available:()=>available()&&!screenLocked,
    owner:liveOwner,preferences:()=>companion.prefs(),messages:id=>host.view(id).messages,
    appearance:()=>appearanceValues(desktopPrefs(settings.get())),
    send:(turn,scopeCurrent)=>{
      // Both call views submit through PersonalCallViews. This bridge is
      // reserved for the ordinary text composer, never an audio authority.
      if (turn.voice) throw Error('通话已变化');
      const {ownerId,requestId,text,reference={},attachments}=turn;
      if(attachments?.some(p=>!host.selectionCurrent?.(ownerId,p)))throw Error('请重新选择已变化的文件。');
      const send=()=>{
        companion.send(ownerId,requestId,text,()=>{
          coordinator.manager.input({type:'send',id:ownerId,requestId,personalChat:true,text,attachments,mode:'followUp',...reference});
          suggestions.clear(ownerId);
        },{chip:turn.context,allowPreference:!turn.voice&&!attachments?.length&&!reference.matterId});
        // Sending is confirmed only in the owner's main conversation.
        if (!turn.voice && !turn.context && !attachments?.length && !reference.matterId &&
            (outgoingReviewIntent(text) === 'review' || outgoingStatusIntent(text)) && personalActionAvailable(ownerId))
          openFromMenu('assistant');
      };
      const current=()=>personalActionAvailable(ownerId)&&scopeCurrent?.()!==false;
      if (turn.dictationIds!==undefined)
        return sendDictation({type:'send',id:ownerId,personalChat:true,text,attachments,mode:'followUp',
          dictationIds:turn.dictationIds,...reference}, current,true,turn.context).then(()=>{});
      if(!turn.voice&&!turn.context&&!attachments?.length&&!reference.taskId&&!reference.fileRef&&current())
        return companion.actionTurn(ownerId,text,requestId,current,reference.matterId).then(result=>{
          if(result!==undefined){
            suggestions.clear(ownerId);
            if(current())setImmediate(()=>{if(personalActionAvailable(ownerId))openFromMenu('assistant')});
            return;
          }
          if(!current())throw Error('原对话已切换');
          send();
        });
      send();
    },
    capture:opts=>{
      const owner=liveOwner();if(!owner)return Promise.resolve(undefined);
      const check=companion.senseGuard(owner,()=>opts.check());
      return captureContext(companion.prefs(),{...opts,check,onRecord:r=>companion.observed(owner,r)});
    },
    listWindows:opts=>{
      const owner=liveOwner();if(!owner)return Promise.resolve([]);
      return listSenseWindows(companion.prefs(),{...opts,check:companion.senseGuard(owner,()=>opts.check())});
    },references,
    calls:personalCalls, voiceBlocked:()=>workCalls.active||doroVoice.active, voiceVerify:verifyVoiceReference,
    openMain:draft=>openFromMenu('assistant', undefined, draft),
    operation:owner=>hiddenTest ? undefined : coordinator.manager.mac.activity(owner),
    session:owner=>hiddenTest ? undefined : coordinator.manager.mac.freefall.session(owner),
    ticketPermission:owner=>hiddenTest ? undefined : coordinator.manager.mac.ticketPermission(owner),
    revokeTicketPermission:async(owner,token)=>{
      if(hiddenTest||!personalActionAvailable(owner))throw Error('许可已变化');
      await coordinator.manager.mac.settings({ownerId:owner,token,action:'freefallTicketRevoke'});
    },
    chooseTicket:async(owner,token,choiceId)=>{
      if(!personalActionAvailable(owner)||!checkedOperation(owner,token).ticket)throw Error('查询已变化');
      await coordinator.manager.mac.settings({ownerId:owner,token,action:'freefallTicketChoose',choiceId});
    },
    dismissTicket:async(owner,token)=>{
      if(!personalActionAvailable(owner)||!checkedOperation(owner,token).ticket)throw Error('查询已变化');
      await coordinator.manager.mac.settings({ownerId:owner,token,action:'freefallDismiss'});
    },
    revokeSession:(owner,token)=>{
      if (owner !== liveOwner() || hiddenTest) throw Error('会话已变化，请重新核对。');
      coordinator.manager.mac.freefall.revoke(owner,token);
    },
    reviewOperation:(owner,token)=>{
      checkedOperation(owner,token);
      openFromMenu('assistant');
    },
    allowOperation:(owner,token,rememberTicket)=>{
      const activity = pendingDesktopApproval(owner,token);
      if (!activity.allowOnce || activity.perceptionOnly) throw Error('请回主对话确认任务范围。');
      if(activity.ticket?.stage==='review')
        return coordinator.manager.mac.settings({ownerId:owner,token,action:'freefallAllow',rememberTicket}).then(()=>{});
      coordinator.manager.mac.freefall.answer(owner,token,'freefallAllow',false);
    },
    allowPerception:(owner,token)=>{
      const activity = pendingDesktopApproval(owner,token);
      if (!activity.perceptionOnly || activity.perception !== 'region' || !activity.perceptionRegion ||
          !activity.modelLabel) throw Error('请回主对话核对范围与模型。');
      coordinator.manager.mac.perception.answer(owner,token,'perceptionAllow');
    },
    stopOperation:(owner,token)=>{
      const activity = checkedOperation(owner, token);
      calls.desktopStopped(owner,activity.requestId);
      if(activity.ticket)
        return coordinator.manager.mac.settings({ownerId:owner,token,action:'freefallStop'}).then(()=>{});
      if (activity.perceptionOnly) {
        coordinator.manager.mac.perception.answer(owner,token,
          activity.phase === 'confirm' ? 'perceptionDeny' : 'perceptionStop');
        if (activity.phase !== 'confirm') coordinator.manager.mac.freefall.takeOver(owner,true);
        return;
      }
      coordinator.manager.mac.freefall.answer(owner,token,
        activity.phase === 'active' || activity.phase === 'confirm' ? 'freefallStop' : 'freefallDismiss');
      if (activity.phase === 'private' || activity.phase === 'checking') calls.close();
    },
    dictate:(action,current)=>recordedDictation(action,()=>current() && !privateOperation()),
    registerDictation:(owner,text)=>dictations.issue(owner,text),
    pasteImage:(owner,data,mime)=>pastePicture(captures,draftAttachments,owner,data,mime),
    pickFiles:async(id,parent)=>{
      const token=host.draftMaterials.scope(host.catalog.get(id),true);
      const r=await dialog.showOpenDialog(parent,{properties:['openFile','multiSelections'],title:'选择引用资料'});
      if(r.canceled)return [];
      const current=()=>liveOwner()===id&&token===host.draftMaterials.scope(host.catalog.get(id));
      if(!current())throw Error('助理已切换。');
      if(process.platform==='darwin')draftAttachments.rememberPanel(id,r.filePaths,current,path=>host.materials.selectionDigest(path,host.root));
      else draftAttachments.remember(id,r.filePaths);
      return r.filePaths;
    },
  });
  host.companionAllows=companion.allows;
  host.transientContext=companion.transient;
  coordinator.companionTick=(owner,recovery)=>{
    try { workDesk?.tick(owner, recovery); } catch { console.warn('本机核对暂不可用'); }
    try{companion.tick(owner,recovery);}catch{console.warn('主动工作已暂停，请在设置中检查权限。');}
  };
}


function refreshPresence() {
  presenceTimer = undefined;
  if (!presence || closing) return;
  const { menuBar: pinned = false, keepAwake = false, assistantEnabled = true, keepAlive = true } = settings.desktop();
  const owner=liveOwner();
  const prefs=owner&&companion ? companion.policy.get(owner):undefined;
  const menuBar=pinned||!!owner||!!win && !win.isVisible();
  let running = 0,
    waiting = 0;
  if (menuBar || keepAwake) {
    for (const s of host.catalog.sessions.values()) {
      if (s.archived || s.projectDiagnosis) continue;
      if (s.status === 'waiting') waiting++;
      else if (active(s)) running++;
    }
  }
  const scheduled = keepAwake && !running && coordinator.schedule.hasUpcoming();
  const busy=companion?.scheduler.busy;
  presence.update({ menuBar, keepAlive, keepAwake, running:running+Number(!!busy), waiting, scheduled, assistantEnabled,
    sensing:!prefs?.sensing?'off':prefs.suspended||screenLocked||suspended?'paused':'active',
    operationsPaused:owner?coordinator.manager.mac.paused(owner):undefined,
    activity:busy?{title:'正在主动准备'}:undefined });
}
function openFromMenu(target: 'assistant' | 'settings', alertId?:string, draft?:import('./companion-window-contract').OverlayDraft) {
  if (closing) return;
  if (target === 'assistant' && !coordinator.assistantEnabled) return;
  show();
  const contents = win?.webContents;
  if (!contents || contents.isDestroyed()) return;
  const navigate = () => {
    if (!closing && !contents.isDestroyed() && (!draft || (!screenLocked && !privateOperation() && draft.owner === liveOwner())))
      contents.send('pi:navigate', target, alertId, draft);
  };
  if (contents.isLoadingMainFrame()) contents.once('did-finish-load', navigate);
  else navigate();
}
let lastStoppedOperation: string | undefined;
function changed(id?: string) {
  if (workDesk && !closing && id && id === liveOwner()) {
    const activity = coordinator.manager.mac.freefall.activity(id);
    if (activity?.phase === 'stopped' && activity.token !== lastStoppedOperation) {
      lastStoppedOperation = activity.token;
      calls.desktopStopped(id,activity.requestId);
      workDesk.pauseWindow(id);
    }
  }
  if(!closing)overlay?.changed(id);
  if(calls.active){
    const owner=liveOwner();
    if(!owner||!calls.owns(owner)) calls.close();
    else calls.changed(id);
  }
  if(workCalls.active)workCalls.changed(id);
  if (id && !closing && suggestions && host.catalog.sessions.has(id) && active(host.catalog.get(id)))
    suggestions.clear(id);
  if (!closing && presence && !presenceTimer) presenceTimer = setTimeout(refreshPresence, 180);
  if (!closing) projectFollowup?.wake();
  if (!closing && win && !win.isDestroyed() && !win.webContents.isDestroyed())
    win.webContents.send('pi:changed', id);
}

function invalidateProjectFollowup() {
  try { projectFollowup?.invalidate(); }
  catch { /* A follow-up storage error cannot prevent an ordinary desktop action. */ }
}

function finishQuitWait() {
  const previous = quitWait;
  quitWait = undefined;
  previous?.finish();
}

async function waitForQuitDecision() {
  while (quitWait) await quitWait.finished;
}

function cancelQuit() {
  if (!quitWait || closing) return;
  settings.resumeCredentialAccess();
  finishQuitWait();
  changed();
}

function waitToQuit(credentialIdle: Promise<void>) {
  if (!quitWait) {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const waiting = { finished, finish };
    quitWait = waiting;
    // Native completion is followed by JS credential validation and atomic profile writes.
    // Start the original shutdown on the next event-loop turn, after those settle.
    void credentialIdle.then(() =>
      setImmediate(() => {
        if (quitWait === waiting && !closing) app.quit();
      }),
    );
  }
  if (rendererRegistered) {
    if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized()) show();
    changed();
  } else if (setupFailed && !startupQuitNotice) {
    // Startup failed before a usable renderer existed. Explain the remaining OS request.
    startupQuitNotice = true;
    void dialog
      .showMessageBox({
        type: 'info',
        title: '等待系统密钥存储',
        message: '请在系统授权窗口允许或拒绝访问，应用将在系统请求完成后退出。',
        buttons: ['知道了'],
      })
      .catch(() => {});
  }
}

let explainingClose = false;
async function closeMain(exit = false) {
  const parent = win;
  if (explainingClose || !parent || closing || quitWait) return;
  if (hiddenTest) { parent.hide(); return; }
  explainingClose = true;
  try {
    const decision = await closeDecision(settings.desktop(), {
      valid: () => parent === win && !parent.isDestroyed() && !closing && !screenLocked && !quitWait,
      running: [...host.catalog.sessions.values()].filter(s => !s.archived && active(s)).length,
      save: async desktop => { await settings.act({ type: 'settings', patch: { desktop } }); },
      prompt: options => parent.isVisible() && !parent.isMinimized()
        ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options),
    }, exit);
    if (decision === 'quit') app.quit();
    if (decision === 'hide') {
      if (companion && liveOwner() && !calls.active) companion.outgoing.clearDraft(liveOwner()!);
      parent.hide();
    }
  } catch {
    if (!closing) dialog.showErrorBox('未关闭窗口', '请检查设置是否可以保存，再重试。');
  } finally { explainingClose = false; }
}
let coldLaunch = true;
function show() {
  // A late Dock or second-instance activation must never revive a closed Pi host.
  if (closing) return;
  if (!win || win.isDestroyed()) {
    markStartup('window');
    let dark = nativeTheme.shouldUseDarkColors;
    try {
      const { theme } = desktopPrefs({ desktop: settings.desktop() });
      if (theme !== 'system') dark = theme === 'dark';
    } catch { /* Let the normal snapshot error surface handle unreadable preferences. */ }
    const player = coldLaunch ? loadNativeLaunch(() => systemPreferences.getAnimationSettings().prefersReducedMotion) : undefined;
    win = new BrowserWindow({
      title: 'Friend',
      width: 1312,
      height: 880,
      minWidth: 640,
      minHeight: 520,
      titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
      trafficLightPosition: { x: 18, y: 17 },
      backgroundColor: dark ? '#202020' : '#ffffff',
      show: false,
      webPreferences: {
        preload: join(__dirname, 'preload.cjs'),
        additionalArguments: coldLaunch ? ['--friend-launch=' + (dark ? 'dark' : 'light'),
          ...(player ? ['--friend-native-launch'] : [])] : [],
        sandbox: true,
        nodeIntegration: false,
        contextIsolation: true,
        webSecurity: true,
        webviewTag: false,
        backgroundThrottling: false,
      },
    });
    if (coldLaunch) {
      const first = win;
      const native = player && attachNativeLaunch(first, player, trusted, dark,
        () => screen.getDisplayMatching(first.getBounds()).scaleFactor, markStartup);
      trackLaunchWindow(first, native);
      coldLaunch = false;
    }
    markStartup('created');
    if (startupMarks) {
      win.once('show', () => markStartup('show'));
      win.webContents.once('dom-ready', () => markStartup('dom'));
      win.webContents.once('did-finish-load', () => markStartup('loaded'));
    }
    guardCardNavigation(win.webContents);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.webContents.on('render-process-gone', () => {
      void terminals.closeAll().catch(() => console.error('终端关闭失败'));
    });
    win.webContents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
      if (isMainFrame && !isSameDocument)
        void terminals.closeAll().catch(() => console.error('终端关闭失败'));
    });
    const overlayCall=()=>{
      const owner = liveOwner();
      return !!owner && calls.owns(owner) && personalCalls.visible('overlay',owner);
    };
    const mainWindow=win;
    const syncCallWindow=personalCalls.mainWindowVisibility(
      ()=>!mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized(),
      visible=>{
        if(!mainWindow.isDestroyed()&&!mainWindow.webContents.isDestroyed())
          mainWindow.webContents.send('pi:personalVoiceWindow',visible);
      },
    );
    const releaseVoice=()=>{
      workCalls.close();
      if(!overlay?.isDictating)doroVoice.cancel();
    };
    const releaseRendererVoice=()=>{
      if(mainWindow!==win)return;
      personalCalls.detach('main');
      releaseVoice();
    };
    const releaseControl = () => { if (!overlayCall()) invalidateDesktop(); };
    win.on('hide', releaseControl);
    win.on('minimize', releaseControl);
    win.webContents.on('render-process-gone', releaseControl);
    win.webContents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
      if (isMainFrame && !isSameDocument) releaseControl();
    });
    const syncMainVisibility=()=>{if(mainWindow===win)syncCallWindow()};
    win.on('hide',syncMainVisibility);
    win.on('minimize',syncMainVisibility);
    win.on('show',syncMainVisibility);
    win.on('restore',syncMainVisibility);
    win.on('hide',releaseVoice);
    win.on('hide',refreshPresence);
    win.on('show',refreshPresence);
    win.on('minimize',releaseVoice);
    win.webContents.on('render-process-gone',releaseRendererVoice);
    win.webContents.on('did-start-navigation',({isMainFrame,isSameDocument})=>{if(isMainFrame&&!isSameDocument)releaseRendererVoice()});
    win.on('close', (e) => {
      if (!closing) {
        e.preventDefault();
        void closeMain();
      }
    });
    win.on('closed', () => {
      if(mainWindow!==win)return;
      personalCalls.detach('main');
      win = undefined;
    });
    win.once('ready-to-show', () => {
      if (!closing && !hiddenTest) win?.show();
    });
    void win.loadFile(entry);
  } else {
    if (hiddenTest) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
}
function verify(event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>) {
  if (
    closing ||
    !win ||
    win.isDestroyed() ||
    event.sender !== win.webContents ||
    event.senderFrame !== win.webContents.mainFrame ||
    event.senderFrame.url !== trusted
  )
    throw Error('无效的桌面请求');
}
function checkFile(path: string) {
  if (typeof path !== 'string' || !path || path.length > 4096 || path.includes('\0'))
    throw Error('文件路径无效');
}
function projectAllowed(dir: string) {
  const path = realpathSync.native(dir);
  const toData = relative(path, root);
  if (
    !toData ||
    !toData.startsWith('..') ||
    (path.startsWith(root + '/') && !path.startsWith(join(root, 'workspaces') + '/'))
  )
    throw Error('请勿将应用数据目录或其父目录用作项目');
  return path;
}
function handoffTarget(dir: unknown, current?: string) {
  if (typeof dir !== 'string' || !dir || dir.length > 4096 || dir.includes('\0') || !isAbsolute(dir))
    throw Error('请重新选择要交接的项目。');
  const path = projectAllowed(dir);
  if (path !== dir || realpathSync.native(dir) !== dir || !statSync(path).isDirectory())
    throw Error('请重新选择要交接的项目。');
  // projectAllowed admits the data directory's workspaces for built-in temporary
  // sessions; crossing to another project must never land anywhere inside it.
  if (path !== current && (path === root || path.startsWith(root + '/')))
    throw Error('请重新选择要交接的项目。');
  const known = new Set([
    ...projects,
    ...host.catalog
      .list()
      .filter((s) => s.kind !== 'assistant' && !s.temporary && !s.archived)
      .map((s) => s.workspace),
  ]);
  if (workProjects.known(path) ? !workProjects.valid(path) : !known.has(path)) throw Error('请重新选择要交接的项目。');
  return path;
}
type DirectoryIdentity = { dev: number; ino: number };
/** Canonical, non-symlink directory identity for a path crossing async boundaries. */
function directoryIdentity(path: string): DirectoryIdentity {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry || entry.isSymbolicLink() || !entry.isDirectory() || realpathSync.native(path) !== path)
    throw Error('项目目录不可用，请重新选择。');
  const info = statSync(path);
  if (!info.isDirectory()) throw Error('项目目录不可用，请重新选择。');
  return { dev: info.dev, ino: info.ino };
}
function sameDirectory(path: string, identity: DirectoryIdentity) {
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry || entry.isSymbolicLink() || !entry.isDirectory()) return false;
    if (realpathSync.native(path) !== path) return false;
    const info = statSync(path);
    return info.isDirectory() && info.dev === identity.dev && info.ino === identity.ino;
  } catch {
    return false;
  }
}
function canReadAssignment(taskId: string, sessionId: string) {
  return coordinator.manager.desktopAssignmentReadable(taskId, sessionId);
}

async function act(
  a: Action,
): Promise<{ id?: string; voiceGoal?:VoiceGoal; message?: string; models?: string[]; text?: string; mcp?: McpServerStatus[]; review?: McpReview }> {
  if (!a || typeof a !== 'object') throw Error('无效的操作');
  if ('id' in a && typeof a.id === 'string' && a.type !== 'agentProfile' && host.catalog.sessions.has(a.id)) {
    const session = host.catalog.get(a.id);
    if (session.projectDiagnosis) throw Error('请在主动跟进记录中管理只读排查。');
    coordinator.assertSessionEnabled(session);
  }
  if (
    [
      'adopt',
      'assistant',
      'assistantPlugin',
      'assignmentModel',
      'createMatter',
      'updateMatter',
      'revealMatterFile',
      'reset',
    ].includes(a.type)
  )
    coordinator.assertAssistantEnabled();
  switch (a.type) {
    case 'quota':
    case 'quotaConfirm':
      coordinator.quota.handle(a);
      return {};
    case 'cancelQuit':
      cancelQuit();
      return {};
    case 'createProject': {
      const text = workProjects.create(a.name, a.directory);
      changed();
      return {text};
    }
    case 'new': {
      let path = a.workspace;
      if (a.choose) {
        const result = await dialog.showOpenDialog(win!, {
          properties: ['openDirectory', 'createDirectory'],
          title: '选择项目文件夹',
        });
        if (result.canceled || !result.filePaths[0]) return {};
        path = projectAllowed(result.filePaths[0]);
        projects.add(path);
      } else if (path && workProjects.known(path)) {
        if (!workProjects.valid(path)) throw Error('项目目录已变化，请重新选择。');
      } else if (path && !projects.has(path) && !host.catalog.list().some((s) => s.workspace === path))
        throw Error('请在系统窗口中选择工作区');
      // Explicit Work creation without an active project means an isolated
      // temporary chat. The process startup folder only seeds legacy callers.
      else if (!path && !a.fromWork && workspace && isAbsolute(workspace)) path = workspace;
      const project = path ? projectAllowed(path) : undefined;
      const agent = a.agentId === undefined ? undefined : resolveAgentProfile(settings.get(), a.agentId, project);
      if (agent) settings.model(agent.profileId);
      const bind = a.draftFiles?.length ? creationFiles.claim(a.draftFiles) : undefined;
      const session = host.create({
        workspace: project,
        title: typeof a.title === 'string' ? a.title : undefined,
        agent,
        profileId: agent?.profileId,
      });
      bind?.(session.id, draftAttachments);
      if (a.fromWork === true) {
        try { projectFollowup?.enroll(session); }
        catch { /* Keep the ordinary Work session usable. */ }
      }
      return { id: session.id };
    }
    case 'sessionRole':
      if (closing || quitWait || switching.has(a.id)) throw Error('请等待当前操作结束后再更换主 Agent。');
      await coordinator.setSessionRole(a.id, a.agentId);
      return {};
    case 'thinking':
      if (a.id === coordinator.manager.id) invalidateDesktop();
      await host.setThinking(a.id, a.profileId, a.choice);
      return {};
    case 'advisor':
      if (a.id === coordinator.manager.id) invalidateDesktop();
      await host.setAdvisor(a.id, a.profileId, a.choice);
      return {};
    case 'replyFeedback':
      host.replyFeedback(a.id, a.messageId, a.note);
      return {};
    case 'react':
      host.react(a.id, a.messageId, a.emoji);
      return {};
    case 'adopt': {
      const { id, goal, permissions } = a;
      if (switching.has(id)) throw Error('会话正在切换项目，请稍后重试');
      return { id: await terminalTransition.run(id, () => coordinator.adopt(id, goal, permissions)) };
    }
    case 'assistantPlugin':
      await coordinator.setAssistantPlugin(a);
      return {};
    case 'edit':
      return { id: await host.edit(a.id, a.messageId, a.text) };
    case 'retry':
      return { id: await host.retry(a.id, a.messageId) };
    case 'retryWithoutImages':
      return { id: await host.retryWithoutImages(a.id, a.messageId) };
    case 'retryWithoutReadImage':
      return { id: await host.retryWithoutReadImage(a.id, a.messageId) };
    case 'deleteArchivedSession': {
      const id = a.id;
      const state = coordinator.snapshot();
      if (
        state.tasks.some(
          (task) =>
            task.sessionId === id ||
            task.runs.some((run) => run.sessionId === id) ||
            task.files.some((file) => file.sessionId === id),
        )
      )
        throw Error('此会话仍被助理任务引用，不能永久删除。');
      if (state.chatSchedules?.some((schedule) => schedule.sessionId === id))
        throw Error('此会话还有定时任务，请先删除日程后再永久删除。');
      await host.deleteArchivedSession(id);
      host.curation?.forget(id);
      captures.forget(id);
      draftAttachments.forget(id);
      return {};
    }
    case 'reloadInstructions':
      await host.reloadInstructions(a.id);
      return {};
    case 'assistant': {
      const id = coordinator.manager.ensure();
      companion.policy.applyEnrollment(id, connectedProfiles(host).map(p=>p.identity));
      return { id };
    }
    case 'assignmentModel':
      coordinator.manager.setAssignmentModel(a);
      return {};
    case 'createMatter':
    case 'updateMatter': {
      if (a.id !== coordinator.manager.id) throw Error('助理已变化，请重新打开事项。');
      const owner = host.catalog.get(a.id);
      const folders = a.type === 'createMatter' ? a.projects : (a.patch?.projects ?? []);
      const references = a.type === 'createMatter' ? a.files : (a.patch?.files ?? []);
      if (
        !Array.isArray(folders) ||
        !Array.isArray(references) ||
        references.length > 20 ||
        folders.length > 20 ||
        (a.type === 'createMatter' && typeof a.dispatch !== 'boolean')
      )
        throw Error('事项参数无效');
      const known = new Set([
        ...projects,
        owner.delegationRoot,
        ...host.catalog
          .list()
          .filter((s) => s.kind !== 'assistant' && !s.temporary && !s.archived)
          .map((s) => s.workspace),
        ...coordinator.manager.listMatters().flatMap((m) => m.projects),
      ]);
      for (const dir of folders) {
        checkFile(dir);
        if (!known.has(dir) || !isAbsolute(dir) || projectAllowed(dir) !== dir)
          throw Error('请重新选择要关联的项目。');
      }
      for (const path of references) {
        checkFile(path);
        if (!isAbsolute(path) || !files.has(path)) throw Error('请重新选择参考资料。');
      }
      if (a.type === 'updateMatter') {
        await coordinator.manager.updateMatter(a);
        return { id: a.matterId };
      }
      const id = await coordinator.manager.createMatter(a);
      return { id };
    }
    case 'revealMatterFile': {
      shell.showItemInFolder(coordinator.manager.matterFile(a.matterId, a.index));
      return {};
    }
    case 'task':
      await coordinator.control(a);
      return {};
    case 'chatSchedule':
      return coordinator.chats.act(a);
    case 'reset': {
      workCalls.close();
      calls.close();
      if(companion.scheduler.busy)throw Error('请先暂停正在准备的工作，再清空助理。');
      const pendingReset = coordinator.reset(a.assistantId);
      invalidateProjectFollowup();
      const id = await pendingReset;
      invalidateProjectFollowup();
      workDesk?.clear(a.assistantId);
      companion.clear(a.assistantId);
      host.curation?.forget(a.assistantId);
      doroVoice.cancel();
      captures.forget(a.assistantId);
      draftAttachments.forget(a.assistantId);
      suggestions.clear(a.assistantId);
      changed();
      return { id };
    }
    case 'send': {
      const owner = a.id;
      if (a.attachmentProject !== undefined) {
        const s = host.catalog.get(owner);
        if (switching.has(owner) || a.attachmentProject !== ((s.kind === 'assistant' && s.delegationRoot) || s.workspace))
          throw Error('项目已切换，请重新选择引用的文件。');
      }
      if (a.attachments?.some((p) => isAbsolute(p) && !host.selectionCurrent?.(owner,p)))
        throw Error('附件已变化或找不到，请重新选择。');
      if (a.conversationRefs !== undefined) {
        const target = host.catalog.get(owner);
        if (!a.requestId || !Array.isArray(a.conversationRefs) || !a.conversationRefs.length ||
            a.companionRef || a.materialToken !== undefined || a.taskId || a.matterId || a.supply ||
            a.fileRef || a.workExecution || a.waitSummary || a.deliveryEdit || target.taskId ||
            (target.kind === 'assistant' ? owner !== liveOwner() || !a.personalChat : target.kind !== 'chat'))
          throw Error('请在普通 Work 会话或 Personal 主对话中单独引用会话。');
        requireReferenceQuestion(a.text);
      }
      if(a.materialToken!==undefined && (owner!==liveOwner() || a.personalChat!==true || !a.requestId ||
          typeof a.materialToken!=='string'||!a.materialToken||a.companionRef||a.replyTo||a.taskId||a.matterId||
          a.supply||a.fileRef||a.attachments?.length||a.workExecution||a.waitSummary))
        throw Error('请单独在主对话中发送本次资料，先移除其他引用和附件。');
      if(a.companionRef && owner!==liveOwner())throw Error('请从原主对话引用。');
      if (a.overlayReference !== undefined && (a.conversationRefs || typeof a.overlayReference !== 'string' || !a.overlayReference ||
          owner !== liveOwner() || !a.personalChat || a.materialToken || a.companionRef || a.taskId || a.matterId ||
          a.replyTo || a.supply || a.fileRef || a.workExecution || a.waitSummary))
        throw Error('悬浮窗引用只能在原主对话单独使用，请先移除其他引用。');
      if(owner===liveOwner()){
        const requestId=a.requestId??randomUUID();
        const {overlayReference, ...rest} = a;
        const selected = overlayReference ? overlay.mainReference(owner,overlayReference) : undefined;
        const input = {...rest,requestId,...selected?.reference};
        const current=()=>personalActionAvailable(owner);
        if (a.dictationIds!==undefined || a.restoredDictation===true) {
          if (!a.personalChat) throw Error('本次听写已失效。');
          const reply=await sendDictation(input,current,false,selected?.context);
          if (overlayReference) overlay.releaseReference(owner,overlayReference);
          return reply;
        }
        if(a.personalChat&&!selected&&!a.conversationRefs&&!a.companionRef&&!a.materialToken&&!a.replyTo&&!a.supply&&
           !a.taskId&&!a.fileRef&&!a.attachments?.length&&!a.workExecution&&!a.waitSummary&&!a.deliveryEdit&&current()){
          const result=await companion.actionTurn(owner,a.text,requestId,current,a.matterId);
          if(result!==undefined){suggestions.clear(owner);return {id:owner}}
          if(!current())throw Error('原对话已切换');
        }
        companion.send(owner,requestId,a.text,()=>coordinator.manager.input(input),{
          chip:selected?.context,ref:a.companionRef,materialToken:a.materialToken,allowPreference:!selected&&!a.conversationRefs&&!!a.personalChat&&!a.replyTo&&!a.attachments?.length&&!a.supply&&!a.taskId&&!a.matterId,
        });
        if (overlayReference) overlay.releaseReference(owner, overlayReference);
      } else coordinator.manager.input(a);
      suggestions.clear(owner);
      return { id: a.id };
    }
    case 'agentMode':
      await coordinator.agentMode(a);
      return {};
    case 'sessionGoal':
      coordinator.goal(a);
      return {};
    case 'pauseMatter': {
      coordinator.assertAssistantEnabled();
      if (closing || quitWait) throw Error('当前无法暂停，请稍后再试。');
      const visible = desktopSnapshot(coordinator.snapshot(), canReadAssignment);
      pausePersonalMatter(a, visible, coordinator.manager);
      return {};
    }
    case 'matterControl':
      if (closing || quitWait || a.id !== liveOwner() || typeof a.matterId !== 'string' ||
          !Number.isSafeInteger(a.version) || a.version < 0) throw Error('当前事项已变化，请刷新后重试。');
      coordinator.manager.controlMatter(a.id, a.matterId, a.op, a.version);
      return {};
    case 'stop':
      // Stopping this reply never cancels a different matter's held choice.
      if (coordinator.manager.id === a.id) coordinator.manager.stopPersonalReply(a.id);
      coordinator.manager.stopMacRequest(a.id);
      try { projectFollowup?.pause(a.id); }
      catch { /* The explicit stop remains effective for the source session. */ }
      host.stop(a.id);
      return {};
    case 'handoff':
      if (a.op !== 'cancel' && settings.get().desktop?.handoffEnabled === false)
        throw Error('已关闭转至新会话继续，请在输入与快捷键设置中启用。');
      if (a.op === 'create' && a.targetWorkspace !== undefined)
        a = {
          ...a,
          targetWorkspace: handoffTarget(a.targetWorkspace, host.catalog.sessions.get(a.id)?.workspace),
        };
      return host.handoff(a);
    case 'switchProject': {
      const id = a.id;
      if (typeof id !== 'string' || !id || typeof a.from !== 'string') throw Error('无效的项目切换请求');
      if (switching.has(id)) throw Error('会话正在切换项目，请稍后重试');
      if (desktop.busy(id)) throw Error('会话正在回退，请稍后重试');
      const session = host.catalog.sessions.get(id);
      if (!session) throw Error('找不到会话');
      const from = a.from;
      const requestedWorkspace = a.workspace;
      // The renderer's view must describe the workspace that is actually recorded.
      if (session.workspace !== from) throw Error('会话项目已变化，请刷新后重试');
      if (requestedWorkspace !== null && typeof requestedWorkspace !== 'string') throw Error('请重新选择项目文件夹。');
      if (a.retainSource !== undefined && a.retainSource !== true) throw Error('无效的项目移动请求。');
      const retainSource = a.retainSource === true;
      const restoreArchived = a.restoreArchived === true;
      if (restoreArchived && (retainSource || !requestedWorkspace || !session.archived))
        throw Error('请重新选择归档会话的恢复位置。');
      const fromIdentity = restoreArchived ? undefined : directoryIdentity(from);
      let target: string | undefined;
      let temporary = false;
      let targetIdentity: DirectoryIdentity | undefined;
      let created: string | undefined;
      let createdIdentity: DirectoryIdentity | undefined;
      const validate = () => {
        const current = host.catalog.get(id);
        if (retainSource) assertTransferPair(current, requestedWorkspace, host.catalog.sessions.values(), root);
        if (restoreArchived && (current !== session || archivedProjectAvailable(from)))
          throw Error('会话或原项目已变化，请重新核对恢复位置。');
        if (current.workspace !== from || (fromIdentity && !sameDirectory(from, fromIdentity)))
          throw Error('会话项目已变化，请刷新后重试');
        if (
          current.kind !== 'chat' ||
          !!current.archived !== restoreArchived ||
          current.taskId ||
          current.takeover ||
          current.managed ||
          current.delegationRoot ||
          current.quota ||
          host.extension.managed?.(current) ||
          host.extension.isDelegatedChild?.(current)
        )
          throw Error('请在独立普通会话中切换项目');
        if (
          active(current) ||
          host.catalog.queue(id).length ||
          host.pending(id).length ||
          host.catalog.unresolved(id).length
        )
          throw Error('会话仍有未完成的操作，请稍后重试');
        if (coordinator.schedule.describe('chat:' + id)) throw Error('此会话已绑定定时任务，无法切换项目');
        if (host.extension.quotaEligible?.(current) === false)
          throw Error('此会话仍有子任务在运行，无法切换项目');
        if (target && targetIdentity && !sameDirectory(target, targetIdentity))
          throw Error('目标项目目录已变化，请重新选择。');
      };
      terminalTransition.assertDetached(id);
      if (host.pluginBusy(id)) throw Error('请在会话空闲时切换项目');
      switching.add(id);
      workCalls.changed(id);
      let keep = false;
      try {
        validate();
        if (requestedWorkspace !== null) {
          // Same trusted canonical/known-project gate as handoff; never accept an
          // alias, the current workspace, or anything inside the data directory.
          target = handoffTarget(requestedWorkspace, from);
          if (target === from) throw Error('会话已在该项目中，无需切换');
          if (target === root || target.startsWith(root + '/')) throw Error('请重新选择项目文件夹。');
          temporary = false;
        } else {
          if (session.temporary || from.startsWith(join(root, 'workspaces') + '/'))
            throw Error('会话已在临时目录中，无需移出项目');
          mkdirSync(join(root, 'workspaces'), { recursive: true, mode: 0o700 });
          created = join(root, 'workspaces', randomUUID());
          mkdirSync(created, { mode: 0o700 });
          const entry = lstatSync(created);
          createdIdentity = { dev: entry.dev, ino: entry.ino };
          if (!entry.isDirectory() || entry.isSymbolicLink() || (entry.mode & 0o777) !== 0o700)
            throw Error('无法创建安全的临时项目目录');
          target = created;
          temporary = true;
        }
        if (!target) throw Error('请重新选择项目文件夹。');
        const destination = target;
        const identity = directoryIdentity(destination);
        targetIdentity = identity;
        validate();
        // Eligibility is confirmed before any terminal/browser or suggestion state is dropped.
        interactive.close(id);
        desktop.previews.delete(id);
        suggestions.clear(id);
        validate();
        await host.switchProject(id, {
          workspace: destination,
          temporary,
          ...(retainSource && { retainSource: true as const }),
          ...(restoreArchived && { restoreArchived: true as const }),
        }, validate);
        draftAttachments.forget(id);
        host.curation?.forget(id);
        keep = true;
        const after = host.catalog.sessions.get(id);
        if (!after || after.workspace !== destination || !sameDirectory(destination, identity))
          throw Error('项目切换未完成，请刷新后重试');
        changed(id);
        return {};
      } finally {
        switching.delete(id);
        if (!keep && created && createdIdentity) {
          try {
            if (
              host.catalog.sessions.get(id)?.workspace !== created &&
              sameDirectory(created, createdIdentity) &&
              readdirSync(created).length === 0
            )
              rmdirSync(created);
          } catch {
            /* Only remove this request's own empty directory. */
          }
        }
      }
    }
    case 'compact':
      host.compact(a.id);
      return {};
    case 'fork':
      return { id: await host.fork(a.id, a.entryId, a.side) };
    case 'promoteSide':
      host.promoteSide(a.id, a.parentId);
      return { id: a.id };
    case 'savePersonalCopy':
      if (a.id !== liveOwner() || closing || quitWait || suspended || screenLocked ||
          typeof a.requestId !== 'string' || !a.requestId || Object.keys(a).length !== 3)
        throw Error('请在个人助理主对话中重新核对。');
      return host.savePersonalCopy(a.id,a.requestId);
    case 'answer':
      coordinator.manager.answer(a);
      return {};
    case 'revokeToolAllowance':
      host.revokeToolAllowance(a.id, a.tool);
      return {};
    case 'waitQuestion':
      host.waitQuestion(a.id, a.requestId);
      return {};
    case 'dequeue':
      host.dequeue(a.id, a.requestId);
      coordinator.manager.kick();
      return {};
    case 'queueEdit':
      await host.queueEdit(a.id, a.requestId, a.op, a.text, a.revision);
      return {};
    case 'verified':
      host.catalog.verified(a.id, a.requestId);
      host.changed(a.id);
      coordinator.manager.kick();
      return {};
    case 'toggleSessionFlag': {
      // Key presses can arrive before the previous snapshot renders. Resolve the
      // change against the saved session, then reuse the normal update path.
      if (a.flag !== 'archived' && a.flag !== 'pinned') throw Error('会话操作无效');
      const current = host.catalog.get(a.id);
      return act({ type: 'update', id: a.id, patch: { [a.flag]: !current[a.flag] } });
    }
    case 'update': {
      if (a.patch.archived && switching.has(a.id)) throw Error('会话正在切换项目，请稍后重试');
      if (a.id === coordinator.manager.id && ('profileId' in a.patch || 'permission' in a.patch || a.patch.archived))
        invalidateDesktop();
      if (a.chatOnce !== undefined && (a.id !== liveOwner() || !a.patch.profileId || closing || suspended || screenLocked))
        throw Error('请回到当前主对话核对模型选择。');
      const { id, patch, chatOnce } = a;
      const changedRecipient = id === coordinator.manager.id && patch.profileId !== undefined &&
        patch.profileId !== host.catalog.get(id).profileId;
      if (changedRecipient || (id===coordinator.manager.id && (patch.archived ||
          (patch.permission!==undefined && patch.permission!==host.catalog.get(id).permission)))) calls.close();
      const update = async () => host.update(id, patch, chatOnce === undefined
        ? undefined : companion.selectChatOnce(id, patch.profileId!, chatOnce));
      if (a.patch.archived) await terminalTransition.run(a.id, update);
      else await update();
      if (changedRecipient) companion.invalidateMaterials();
      // Personal keeps the current model and its data grants in a separate, subscribed view.
      if (a.id === coordinator.manager.id && a.patch.profileId !== undefined) companionChanged();
      if (a.patch.archived || 'permission' in a.patch || 'workMode' in a.patch) invalidateProjectFollowup();
      if (a.patch.archived || 'profileId' in a.patch) host.curation?.forget(a.id);
      if (a.patch.archived) {
        interactive.close(a.id);
        coordinator.chats.pauseForArchive(a.id);
      }
      return {};
    }
    case 'resume': {
      const s = host.catalog.get(a.id);
      if (active(s)) throw Error('任务仍在运行');
      // Generic resume submits a new instruction. It must not supersede a
      // persisted decision or a panel submission awaiting acknowledgement.
      if (coordinator.manager.hasPanelContinuation(s))
        throw Error('请先在原消息答复问题或核对结果。');
      if (s.kind === 'assistant' && (s.status !== 'interrupted' || s.quota))
        throw Error('会话状态已变化，请刷新后再试。');
      if (s.kind === 'chat' && (s.status !== 'interrupted' || s.archived || s.quota ||
          host.catalog.unresolved(s.id).length || host.catalog.queue(s.id).length))
        throw Error('恢复状态已变化，请先核对待处理的操作或排队消息。');
      const recheck = a.checkReceipt !== undefined;
      if (recheck && (!a.checkReceipt || verificationAnchor(host.view(s.id))?.id !== a.checkReceipt))
        throw Error('上次修改的回执已变化，请重新核对。');
      coordinator.manager.input({
        type: 'send',
        id: s.id,
        ...(recheck && { requestId: verificationPrefix + randomUUID() }),
        text: recheck
          ? '请从上次中断的检查继续，只核对已有改动。禁止重复写入、执行任意命令或外发。需要运行项目测试时用 run_tests，由我确认脚本。说明已验证和未验证的范围。'
          : '请核对已有进度，优先继续尚未完成的检查。已成功的写入不得重做。结果不明的写入或外发先核实，不要重复提交。',
      });
      return {};
    }
    case 'rewind': {
      if (switching.has(a.id)) throw Error('会话正在切换项目，请稍后重试');
      const request = a;
      const result = await terminalTransition.run(request.id, () => desktop.rewind(request));
      interactive.close(a.id);
      coordinator.chats.pauseForArchive(a.id);
      return result;
    }
    case 'account': {
      const before=settings.get();
      let affectedTitles:string[]=[];
      const result=await settings.account(a,(ids,stop)=>{
        const affected=host.busyWithProfiles(ids);
        affectedTitles=affected.map(s=>s.title);
        if(stop)for(const s of affected)host.stop(s.id);
        return affected.length>0;
      });
      if(result.state==='busy')return {...result,message:result.message+' '+affectedTitles.slice(0,5).join('、')};
      if(!result.state&&['save','default','disconnect','revoke'].includes(a.op)){
        calls.close();
        if(a.op==='save' && result.account) {
          const ids = new Set(result.account.profiles.filter(p=>!p.denied && !before.profiles.some(old=>old.id===p.id)).map(p=>p.id));
          const identities = connectedProfiles(host).filter(p=>ids.has(p.id)).map(p=>p.identity);
          companion.policy.enrollNew(identities);
          const owner=liveOwner();
          if(owner) companion.policy.applyEnrollment(owner, identities);
        }
        if(a.op==='save'||a.op==='default')host.applyAccountDefaults(before);
        invalidateDesktop(); suggestions.clear();companionChanged();
        await host.invalidate();
        changed();
      }
      return result;
    }
    case 'agentProfile': {
      const result = await settings.act(a);
      changed();
      return result;
    }
    case 'resource':
    case 'web':
    case 'model':
    case 'settings': {
      // Legacy saves are for local resource-store clients. The settings UI must review before writing.
      if (a.type === 'resource' && a.op === 'saveMcp') throw Error('请先预览 MCP 变更');
      if (a.type === 'resource' && a.op === 'installSkill') {
        const result = await dialog.showOpenDialog(win!, {
          properties: ['openFile'],
          title: '选择要安装的 SKILL.md',
          filters: [{ name: 'Skill', extensions: ['md'] }],
        });
        if (result.canceled || !result.filePaths.length) return {};
        const skill = settings.selectedSkill(result.filePaths[0]);
        const review = await dialog.showMessageBox(win!, {
          type: 'question', title: '确认安装技能', message: skill.name,
          detail: skill.description + '\n\n仅安装可信的技能包。',
          buttons: ['取消', '确认安装'], defaultId: 0, cancelId: 0,
        });
        if (review.response !== 1) return {};
        a = { ...a, value: result.filePaths[0], expectedHash: skill.sha256 };
      }
      if (
        a.type === 'settings' &&
        a.patch.desktop?.assistantEnabled === false &&
        coordinator.assistantEnabled
      )
        coordinator.assertAssistantCanDisable();
      if (a.type === 'settings' && a.patch.desktop?.shortcuts && validateShortcutBindings(a.patch.desktop.shortcuts)) {
        const owner = liveOwner();
        if (owner && companion) {
          const accelerator = companion.policy.get(owner).shortcut;
          const issue = wakeConflict(accelerator, a.patch.desktop.shortcuts);
          if (issue && issue !== wakeConflict(accelerator, desktopPrefs(settings.get()).shortcuts))
            throw Error('该组合键已用于「唤起悬浮窗」，请先更改全局快捷键。');
        }
      }
      if (a.type === 'model' && !['listModels', 'testDraft', 'test'].includes(a.op)) {
        calls.close();
        invalidateDesktop();
      }
      const priorIds = a.type==='model' && ['connect','importEnvironment','testAndSave'].includes(a.op)
        ? new Set(settings.get().profiles.map(p=>p.id)) : undefined;
      const result = await settings.act(a);
      if (priorIds) {
        const identities=connectedProfiles(host).filter(p=>!priorIds.has(p.id) && !settings.get().profiles.find(row=>row.id===p.id)?.accountId).map(p=>p.identity);
        companion.policy.enrollNew(identities);
        const owner=liveOwner();
        if(owner) companion.policy.applyEnrollment(owner, identities);
      }
      if (a.type === 'resource' && (a.op === 'testMcp' || a.op === 'previewMcp')) return result;
      if (a.type === 'resource' && a.op !== 'toggleSkill') coordinator.pruneAssistantPlugins();
      if (a.type === 'settings' && a.patch.desktop) {
        const patch = a.patch.desktop;
        if (patch.autoResumeQuota === false) coordinator.quota.disable();
        if ('assistantEnabled' in patch) {
          coordinator.assistantPreferenceChanged();
          companion.invalidate();
          if(!coordinator.assistantEnabled){calls.close();overlay.close();}
          invalidateProjectFollowup();
          if (coordinator.manager.id) suggestions.clear(coordinator.manager.id);
        }
        if ('questionMode' in patch || 'questionWaitSeconds' in patch) host.questionPreferencesChanged();
        if ('nextSentence' in patch || 'nextStepCard' in patch) suggestions.clear();
      }
      if (a.type === 'model' && ['listModels', 'testDraft'].includes(a.op)) return result;
      if (a.type === 'model') {
        suggestions.clear();
        // The assistant keeps a separate view of model identities and grants.
        // A settings snapshot alone doesn't refresh an already mounted view.
        companionChanged();
      }
      await waitForQuitDecision();
      if (closing) return result;
      const desktop = a.type === 'settings' ? (a.patch.desktop ?? {}) : {};
      const affectsWorker =
        a.type !== 'settings' ||
        a.patch.personalization !== undefined ||
        'nextStepCard' in desktop ||
        'teamEnabled' in desktop ||
        'childDepth' in desktop ||
        'generativeUI' in desktop;
      if (
        affectsWorker ||
        Object.keys(desktop).some((key) => key.startsWith('advisor') && key !== 'advisorProfileId')
      ) {
        await host.invalidate({
          advisorOnly: !affectsWorker,
          disableAdvisor: desktop.advisorEnabled === false,
        });
      }
      if (!closing && !quitWait) coordinator.manager.kick();
      return result;
    }
    default:
      throw Error('当前版本不支持此操作');
  }
}
function register() {
  const on = (name: string, fn: (...args: any[]) => unknown) => {
    ipcMain.handle('pi:' + name, (e, ...args) => {
      verify(e);
      return fn(...args);
    });
  };
  function visualScope(request: AnswerVisualConversation): AnswerVisualScope {
    if (screenLocked || suspended || closing || quitWait) throw Error('请回到已解锁的 Friend 窗口。');
    if (!request || typeof request.conversationId !== 'string' ||
        !isAnswerVisualSurface(request.surface)) throw Error('回复位置无效。');
    const session = host.catalog.get(userSession(request.conversationId));
    if (switching.has(session.id) || session.archived ||
        (request.surface === 'personal' ? session.id !== liveOwner() || session.kind !== 'assistant'
          : session.kind !== 'chat' || !!session.taskId)) throw Error('请打开有权访问的原对话。');
    return {
      surface: request.surface, conversationId: session.id,
      profileId: request.surface === 'personal' ? session.id : 'root',
      ...(request.surface === 'work' && { projectId: session.workspace }),
    };
  }
  answerVisuals = new AnswerVisualService({
    directory: join(root, 'answer-visuals'),
    resolve(scope, messageId, _version, generation) {
      const current = visualScope(scope);
      if (scope.projectId !== current.projectId || scope.profileId !== current.profileId) return null;
      const view = host.view(scope.conversationId);
      const message = view.messages.find(item => item.id === messageId);
      if (!message || !completedVisualMessage(message, view.messages, view.session.status) ||
          (!_version && !chooseAnswerVisuals(message.text, scope.surface).manual)) return null;
      if (!generation) return { text: message.text };
      const session = host.catalog.get(scope.conversationId);
      const profile = host.config.get().profiles.find(p => session.profileId ? p.id === session.profileId : p.active);
      if (!profile || profile.locked || profile.unlocking || (session.model && session.model !== profile.model) ||
          !host.companionModelAllowed(session, profile.id, ['chat']))
        throw Error('请检查当前模型的连接和对话授权。');
      const model = sessionMode(host.config.model(profile.id), session.thinkingChoice);
      if (model.model !== profile.model) throw Error('模型配置已变化，请重新选择。');
      return { text: message.text, model, consentKey: companionModelRoute(model, profile.id) };
    },
    generate: generateAnswerVisual,
  });
  host.answerVisualReference = (id, reference) => {
    const session = host.catalog.get(id);
    return answerVisuals.resolveReference(visualScope({
      surface: session.kind === 'assistant' ? 'personal' : 'work', conversationId: id,
    }), reference);
  };
  on('answerVisual', (request: AnswerVisualRequest) => {
    if (!request || !['diagram', 'video'].includes(request.kind) ||
        typeof request.messageId !== 'string' || request.messageId.length > 180 ||
        (request.version !== undefined && (request.op !== 'read' || typeof request.version !== 'string')))
      throw Error('图稿或视频请求无效。');
    const scope = visualScope(request.scope);
    if (request.op === 'read') return answerVisuals.read(scope, request.messageId, request.kind, request.version);
    if (request.op === 'generate') return answerVisuals.generate(scope, request.messageId, request.kind);
    if (request.op === 'cancel') return answerVisuals.cancel(scope, request.messageId, request.kind);
    throw Error('图稿或视频操作无效。');
  });
  on('companion', async (request:import('./companion-contract').CompanionRequest) => {
    if(screenLocked||closing||quitWait)throw Error('请回到已解锁的 Friend 窗口。');
    if(request?.command?.op==='sensePreview'&&request.command.action!=='discard'&&(!win?.isVisible()||!win.isFocused()))
      throw Error('请在前台选择要预览的窗口。');
    if(['outgoingConfirm','outgoingSend','outgoingRetry'].includes(request?.command?.op) && (!win?.isVisible()||!win.isFocused()))
      throw Error('请在前台核对发件对象和内容。');
    const changed = request.command;
    const before = changed.op === 'model' && request.owner === liveOwner()
      ? [...(companion.policy.get(request.owner).modelGrants[changed.identity] ?? [])] : undefined;
    const previousGrant = changed.op === 'source' && request.owner === liveOwner()
      ? companion.policy.get(request.owner).grants[changed.kind] : undefined;
    const previousFolder = changed.op === 'source' && changed.kind === 'files' ? previousGrant : undefined;
    const response = await companion.command(request);
    if (response.owner === liveOwner()) {
      if (changed.op === 'source' && previousGrant?.enabled) {
        const grant = response.prefs.grants[changed.kind];
        if (!grant.enabled || grant.scope!==previousGrant.scope) calls.close();
      }
      if (changed.op === 'model' && before &&
          response.profiles.some(p => p.id === response.mainProfileId && p.identity === changed.identity)) {
        const currentGrants = response.prefs.modelGrants[changed.identity] ?? [];
        if (before.some(key=>!currentGrants.includes(key))) calls.close();
        const scope = desktopModelChange(before, currentGrants);
        if (scope === 'desktop') invalidateDesktop();
        if (scope === 'perception') coordinator.manager.invalidatePerception(response.owner);
      }
      if (changed.op === 'update' && ('apps' in changed.patch || 'sensing' in changed.patch ||
          'suspended' in changed.patch || 'suspendedUntil' in changed.patch))
        invalidateDesktop();
    }
    // A finished worker may be waiting for permission to report its result.
    // Only wake the coordinator. It rechecks current permissions and run IDs.
    const command = request.command;
    if (command.op === 'model' && before && response.owner === liveOwner() &&
        response.profiles.some(p => p.id === response.mainProfileId && p.identity === command.identity))
      workDesk?.invalidateSources(response.owner,'model');
    if (previousFolder?.enabled && response.owner === request.owner) {
      const next = response.prefs.grants.files;
      if (!next.enabled || next.scope !== previousFolder.scope)
        workDesk?.invalidateSources(response.owner,'files',previousFolder.scope);
    }
    if (command.op === 'model' && coordinator.manager.id) suggestions.clear(coordinator.manager.id);
    if (command.op === 'model' && !closing && !quitWait && !screenLocked && !suspended &&
        response.owner === liveOwner() && response.profiles.some(p =>
          p.id === response.mainProfileId && p.identity === command.identity &&
          response.prefs.modelGrants[p.identity]?.includes('apps') &&
          response.prefs.modelGrants[p.identity]?.includes('chat'))) coordinator.manager.kick();
    return response;
  });
  ipcMain.handle('pi:companionWindow',(e,raw)=>overlay.command(e,raw));
  ipcMain.handle('pi:companionWindowVoice',(e,raw)=>overlay.voiceCommand(e,raw));
  ipcMain.handle('pi:companionWindowDictate',(e,raw)=>overlay.dictate(e,raw));
  on('acceptOverlayDraft',(owner:string,ticket:string)=>{
    if (!win?.isFocused() || screenLocked || privateOperation()) throw Error('请回到主窗口后重试。');
    overlay.acceptDraft(owner, ticket);
  });
  on('removeOverlayReference',(owner:string,id:string)=>overlay.releaseReference(owner,id));
  on('chatWindows', async (a:{ownerId:string;channel:'feishuWindow'|'wechat'})=>{
    const valid=()=>!closing && win && !win.isDestroyed() && a?.ownerId && a.ownerId===coordinator.manager.id
      && coordinator.assistantEnabled && coordinator.manager.mac.canReadChat(a.ownerId);
    if (!valid() || (a.channel!=='feishuWindow' && a.channel!=='wechat'))
      throw Error('请先在本机 Mac 中允许读取，确认电脑操作未暂停。');
    const data=await nativeWindow('chatWindows',{channel:a.channel},AbortSignal.timeout(8000))
      .catch(()=>{throw Error('请检查辅助功能授权，并确保应用已打开且可见。')});
    if(!valid()||!Array.isArray(data.titles))throw Error('无法核对窗口。');
    return data.titles.filter((s:unknown):s is string=>typeof s==='string' && !!s.trim() && s.length<=128 && !/[\x00-\x1f]/.test(s)).slice(0,24);
  });
  on('inboxChats', async (a: { ownerId: string }) => {
    const valid = () => !closing && win && !win.isDestroyed() && a?.ownerId &&
      coordinator.assistantEnabled && a.ownerId === coordinator.manager.id &&
      !coordinator.manager.mac.paused(a.ownerId);
    if (!valid()) throw Error('请先恢复本机操作并打开当前助理。');
    const result = await recentChats(AbortSignal.timeout(25000));
    if (!valid()) throw Error('助理已切换或本机操作已暂停。');
    return result;
  });
  on('secretary', (a: import('./secretary-types').InboxRequest) => {
    if (closing || !win || win.isDestroyed() || !a?.ownerId || a.ownerId !== coordinator.manager.id ||
        !coordinator.assistantEnabled) throw Error('请重新打开当前助理。');
    return coordinator.manager.secretary.change(a, async (title,detail,button)=>{
      const parent=win;
      if (!parent || !parent.isVisible() || parent.isMinimized() || !parent.isFocused()) return false;
      const result=await dialog.showMessageBox(parent,{
        type:'question', message:title,detail,buttons:['取消',button],cancelId:0,defaultId:0,noLink:true,
      });
      return result.response===1 && parent===win && !parent.isDestroyed() && !closing && parent.isVisible() &&
        a.ownerId === coordinator.manager.id && coordinator.assistantEnabled;
    });
  });
  on('showMicrophonePrivacy', async()=>{
    if(closing||screenLocked||!win?.isFocused()||!coordinator.assistantEnabled)return;
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone');
  });
  on('workVoice', (a:import('./work-voice-contract').WorkVoiceRequest) => workCalls.command(a));
  on('personalVoice', async (a: import('./personal-voice-contract').VoiceActionRequest) => {
    const parent = win;
    const result = await personalCalls.command('main',a,{
      visible:()=>!!parent && parent===win && !parent.isDestroyed() && !parent.webContents.isDestroyed() &&
        parent.isVisible() && !parent.isMinimized(),
      focused:()=>!!parent && !parent.isDestroyed() && parent.isFocused(),
      emit:event=>parent?.webContents.send('pi:personalVoiceEvent',event),
    });
    if (a.op==='manual' && result.draft) {
      const dictationId=dictations.issue(a.ownerId,result.draft);
      if (!dictationId) throw Error('本次听写已失效。');
      return {...result,dictationId};
    }
    return result;
  });
  on('workDictation', (a: import('./doro-mac-types').VoiceAction, workspace: string) => {
    if (a.action !== 'start') return doroVoice.change(a, () => false);
    const current = () => audioVisible() && win?.isFocused() && !privateOperation() && !overlay.isDictating && !calls.active &&
      !workCalls.active && !switching.has(a.ownerId) && !desktop.busy(a.ownerId) &&
      !coordinator.schedule.describe('chat:'+a.ownerId)?.activeRun && !coordinator.agents.childIds().has(a.ownerId)
      ? workVoiceBinding(host, a.ownerId, workspace)?.identity : undefined;
    const identity = current();
    if (!identity) throw Error('请先回到当前工作会话，结束其他语音输入。');
    return doroVoice.change(a, () => current() === identity);
  });
  on('doroVoice', (a: import('./doro-mac-types').VoiceAction) =>
    calls.active || workCalls.active || overlay?.isDictating ? Promise.reject(Error('请先结束语音通话。')) : recordedDictation(
      a,
      () =>
        audioVisible() && !!win?.isFocused() && !privateOperation() &&
        coordinator.manager.id === a.ownerId &&
        coordinator.assistantEnabled,
    ),
  );
  on('doroMac', async (a: import('./doro-mac-types').MacSettingAction) => {
    if (closing) throw Error('应用正在退出。');
    if (a.action==='connectFolder' || (a.action==='watchChat' && a.chat?.enabled!==false) ||
      (a.action==='linkTask' && a.link?.taskId!==null))
      throw Error('旧联动已停用，请到「应用与服务」单独选择读取范围。');
    if (a.action === 'installVoice') {
      if (!win || win.isDestroyed() || a.ownerId !== coordinator.manager.id || !coordinator.assistantEnabled)
        throw Error('请在当前助理中操作。');
      const selected = await dialog.showOpenDialog(win, {
        title: '选择包含 SenseVoice 模型、词表和 VAD 的目录',
        properties: ['openDirectory'],
      });
      if (!selected.canceled && selected.filePaths.length === 1) {
        if (closing || a.ownerId !== coordinator.manager.id || !coordinator.assistantEnabled)
          throw Error('助理已切换。');
        await installVoiceAssets(selected.filePaths[0]);
      }
      a = { ownerId: a.ownerId, action: 'read' };
    }
    if (a.action === 'reveal') {
      if (a.ownerId !== coordinator.manager.id || !coordinator.assistantEnabled)
        throw Error('请在当前助理中操作。');
      if (!app.isPackaged) throw Error('请使用已安装的客户端管理授权。');
      shell.showItemInFolder(join(__dirname, computerUseBundleName));
      a = { ownerId: a.ownerId, action: 'read' };
    }
    if (a.action === 'halt' || (a.action === 'save' && a.patch?.control === 'off')) {
      coordinator.manager.secretary.cancel();
      if (a.action === 'halt') {
        coordinator.manager.stopMacDeliveries(a.ownerId);
        overlay?.cancelDictation();
        calls.close();
        doroVoice.cancel();
      }
    }
    const mac = coordinator.manager.mac;
    const previous = a.action === 'save' && a.ownerId === liveOwner() ? mac.policy(a.ownerId) : undefined;
    if (a.action==='freefallStop'||a.action==='perceptionStop'){
      const active=mac.activity(a.ownerId);
      if(active && active.token===a.token){
        calls.desktopStopped(a.ownerId,active.requestId);
      }
    }
    const pending = mac.settings(a);
    // settings commits its policy before the native status check. Do not
    // preserve a stale pending turn while waiting for that asynchronous reply.
    if (a.ownerId === liveOwner()) {
      const scope = previous && desktopPolicyChange(previous, mac.policy(a.ownerId));
      if (a.action === 'halt' || scope === 'desktop') invalidateDesktop();
      else if (scope === 'perception') coordinator.manager.invalidatePerception(a.ownerId);
    }
    const result = await pending;
    const voiceReady = await voiceAssetsReady();
    if (a.ownerId !== liveOwner()) throw Error('助理已切换，请重新核对。');
    return { ...result, voiceReady, screenModel: coordinator.manager.screenModel(a.ownerId) };
  });
  const personalDecisions = new PersonalDecisionService((ownerId) => {
    if (closing || !coordinator.assistantEnabled || coordinator.manager.id !== ownerId) return false;
    const owners = [...host.catalog.sessions.values()].filter(
      (session) => session.kind === 'assistant' && !session.archived && !session.isChild && !session.parentId,
    );
    return owners.length === 1 && owners[0].id === ownerId;
  }, () => changed());
  if (process.platform === 'darwin') coordinator.manager.setPersonalTrash(homedir(), path => shell.trashItem(path));
  coordinator.manager.setDecisionService(personalDecisions, (ownerId, sessionId) =>
    reviewStore.scope(ownerId).excluded.includes(sessionId),
    (path) => shell.showItemInFolder(path),
  );
  projectFollowupDecisionPublisher = (decision) => { personalDecisions.publish(decision); };
  projectFollowup = new ProjectFollowupService(host.catalog.db, {
    ready: () => coordinator.recovery.allowed,
    owner: () => {
      const owner = coordinator.manager.id;
      const session = owner && host.catalog.sessions.get(owner);
      return !closing && !quitWait && coordinator.assistantEnabled && session && !session.archived &&
        session.kind === 'assistant' ? owner : undefined;
    },
    session: (id) => switching.has(id) ? undefined : host.catalog.sessions.get(id),
    sessions: () => host.catalog.sessions.values(),
    excluded: (owner, id) => {
      try { return reviewStore.scope(owner).excluded.includes(id); }
      catch { return true; }
    },
    identity: (workspace) => {
      if (workspace === root || workspace.startsWith(root + '/') || workspace === '/' || projectAllowed(workspace) !== workspace)
        throw Error('请选择一个明确的本机项目。');
      const { dev, ino } = directoryIdentity(workspace);
      return dev + ':' + ino;
    },
    canEdit: (s) => !s.readFiles && !s.disabledTools?.includes('edit'),
    readyToEdit: (s) => {
      for (const candidate of host.catalog.sessions.values()) {
        if (candidate.projectDiagnosis || candidate.archived) continue;
        if (candidate.workspace !== s.workspace && !candidate.workspace.startsWith(s.workspace + '/') &&
          !s.workspace.startsWith(candidate.workspace + '/')) continue;
        if (
          active(candidate) || switching.has(candidate.id) || desktop.busy(candidate.id) ||
          host.jobs.active(candidate.id) || terminals.hasSession(candidate.id) ||
          host.catalog.queue(candidate.id).length ||
          host.catalog.unresolved(candidate.id).some(call => !host.catalog.effects.completedBuild(candidate, call.id)) ||
          coordinator.schedule.describe(candidate.taskId ?? 'chat:' + candidate.id)?.activeRun
        ) return false;
      }
      return true;
    },
    clean: trackedFileIsClean,
    open: (source, readFiles) => host.create({
      kind: 'task',
      workspace: source.workspace,
      profileId: source.profileId,
      title: '构建排查 · ' + source.title,
      projectDiagnosis: { readFiles },
    }).id,
    launch: (id, requestId, text) => {
      host.send({ type: 'send', id, requestId, text, mode: 'followUp' }, undefined, true);
    },
    stop: (id) => host.stop(id),
    messages: (id) => host.view(id).messages,
    changed: () => changed(),
    decide: (decision) => projectFollowupDecisionPublisher?.(decision),
    verification: {
      snapshot: captureProjectVerification,
      verified: (...args) => { host.catalog.effects.verifiedBuild(...args); },
      run: (options) => verifyProjectBuild({ ...options, recoveryRoot: join(root, 'project-verification') }),
    },
  });
  const previousEvent = host.extension.event;
  host.extension.event = (session, event, detail) => {
    if (!session.projectDiagnosis) previousEvent?.(session, event, detail);
    try {
      const current = host.catalog.sessions.get(session.id);
      if (!current || closing) return;
      if (event === 'settled') projectFollowup?.settled(current);
      if (event === 'started') invalidateProjectFollowup();
      // An automatic chat schedule or internal follow-up cannot turn into a new project incident.
      if (!detail || coordinator.schedule.describe('chat:' + current.id)?.activeRun) return;
      const request = host.currentRequestId(current.id);
      if (!request || host.catalog.internal(request, current.id)) return;
      if (event === 'message' && 'role' in detail && detail.role === 'tool') {
        projectFollowup?.message(current, detail, request);
      } else if (event === 'answer' && 'kind' in detail && detail.kind === 'approval' && detail.tool === 'run_shell') {
        const proof = host.catalog.db.prepare('SELECT actor,approved FROM decisions WHERE id=? AND sid=?').get(detail.id, current.id);
        if (proof?.actor === 'policy' && proof.approved === 1) projectFollowup?.buildApproved(current, request, detail);
      }
    } catch {
      // Project follow-up is optional and cannot affect the source session's event processing.
    }
  };
  coordinator.manager.setProjectAccess({
    candidates: (owner) => projectFollowup?.authorizedProjects(owner) ?? [],
    permitted: (owner,path) => {
      try {
        return !closing && coordinator.assistantEnabled && owner === coordinator.manager.id &&
          path !== '/' && !path.startsWith(root + '/') && projectAllowed(path) === path;
      } catch { return false; }
    },
  });
  coordinator.manager.setProjectDecisionService(personalDecisions);
  coordinator.manager.setMacDeliveryDecisions(personalDecisions);
  projectFollowup.wake();
  const archiveText = (id: string, version: string, path: string) => {
    const archived = readArchivedDelivery(host.catalog.db, userSession(id), version);
    if (!archived || archived.path !== path) throw Error('未找到对应交付归档。');
    if (/\.(pdf|png|jpe?g|gif|bmp|webp|xlsx)$/i.test(path)) return;
    const text = new TextDecoder('utf-8',{fatal:true}).decode(archived.bytes);
    if (text.includes('\0')) throw Error('该文件不支持文字预览。');
    return { text:text.slice(0,48000), truncated:text.length > 48000 };
  };
  const personalBoard: PersonalBoardService = new PersonalBoardService(reviewStore, {
    canReadAssignment,
    candidates: (link, matterId, runId) => candidates.forExecution(link, messages =>
      coordinator.manager.candidateMessages(link, matterId, runId, messages)),
    refreshReceipts: owner => {
      coordinator.manager.refreshMacDeliveryReceipts(owner);
      coordinator.manager.refreshConflictDecisions(owner);
    },
    snapshot: () => coordinator.snapshot(),
    enabled: () => !closing && coordinator.assistantEnabled,
    messages: (sessionId) => host.view(userSession(sessionId)).messages,
    checkWorkProject: (task) => task.workspace !== root && !task.workspace.startsWith(root + '/') &&
      coordinator.manager.workProjectReadable(task.id),
    reports: (owner) => coordinator.manager.personalFeedback(host.catalog.get(owner))?.reports ?? [],
    archiveText,
    activities: (owner,itemId) => {
      const operation = {
        preparing:'正在核对窗口', active:'正在使用前台', waiting:'已让出前台，等待空闲',
        blocked:'前台操作已暂停', released:'已释放前台',
      };
      const issue = { permission: '需要系统授权', locked:'屏幕已锁定', changed:'目标窗口已变化',
        expired:'超过前台监测时限', unavailable:'当前无法控制此窗口', stopped:'已明确停止', restarted:'应用已重启，需先核实结果' };
      return [
        ...coordinator.manager.macForegroundViews(owner,itemId).map((a) => ({
          at:a.at, state:a.state, label:operation[a.state], detail:a.issue && issue[a.issue],
        })),
        ...coordinator.manager.macDeliveryViews(owner,itemId).map(localDeliveryActivity),
      ].sort((a,b) => b.at - a.at);
    },
  },personalDecisions);
  const collaboration = new PersonalCollaborationService(host.catalog, {
    project: (ownerId) => {
      const { items } = personalBoard.handle({ op: 'list', ownerId });
      return collaborationProjection(desktopSnapshot(coordinator.snapshot(), canReadAssignment), items, reviewStore.scope(ownerId), (path) => {
        try {
          const { dev, ino } = directoryIdentity(path);
          return JSON.stringify([dev, ino]);
        } catch {
          return undefined;
        }
      }, (taskId) => coordinator.manager.projectParticipationCurrent(taskId));
    },
    changed: () => changed(),
  });
  installCollaborationSourceRetirement(host.catalog.db);
  coordinator.manager.setCollaborationTemplateReader(
    (owner, turn, args) => collaboration.recall(owner, turn, args),
    (owner, workspace, kind) => collaboration.available(owner, workspace, kind),
  );
  const localDesk = new LocalDeskService(reviewStore, {
    snapshot: () => desktopSnapshot(coordinator.snapshot(), canReadAssignment),
    enabled: () => !closing && coordinator.assistantEnabled,
    messages: (sessionId) => host.view(userSession(sessionId)).messages,
    changed: () => {
      invalidateProjectFollowup();
      const owner = coordinator.manager.id;
      if (owner) {
        workDesk?.lookup.invalidate(owner);
        personalDecisions.refresh(owner);
      }
      changed();
    },
    beforeScopeChange: (owner, source) => collaboration.revokeScope(owner, source),
    revokeWorkParticipation: (owner, scope) => coordinator.manager.revokeProjectParticipation(owner, scope),
    checkProject: (workspace) => {
      if (workspace === root || workspace.startsWith(root + '/') || workspace === '/')
        throw Error('只能观察明确选择的本机项目。');
      directoryIdentity(workspace);
    },
  });
  coordinator.manager.setObservedStatusReader((owner, offset) => localDesk.observedStatuses(owner, offset));
  on('localDesk', (request: unknown) => localDesk.handle(request));
  on('projectFollowup', (request: unknown) => {
    const state = projectFollowup!.handle(request);
    const action = request as import('./project-followup-contract').ProjectFollowupRequest;
    if (action.op === 'project' && !action.enabled) {
      coordinator.manager.revokeProjectParticipation(action.ownerId,{workspace:action.workspace,source:'collaboration'});
    }
    return state;
  });
  const candidates = new ProjectCandidateService(host,(session,paths) => {
    if (closing || !win || win.isDestroyed() || !coordinator.assistantEnabled ||
        !personalBoard.workExecutions().some(link => link.sessionId === session.id && link.taskId === session.taskId))
      return;
    userSession(session.id);
    return coordinator.manager.candidateAuthority(session,paths);
  });
  coordinator.manager.setConflictService(candidates);
  on('projectCandidate', (request: unknown) => candidates.handle(request));
  const assertCurrentDesk = () => {
    if (closing || quitWait || !win || win.isDestroyed() || !coordinator.assistantEnabled)
      throw Error('请重新打开个人助理。');
  };
  on('deliveryView', async (request: unknown) => {
    assertCurrentDesk();
    const result = await coordinator.manager.deliveryView(request);
    assertCurrentDesk();
    return result;
  });
  on('reworkDelivery', (request: import('./delivery-view-contract').DeliveryReworkInput) => {
    assertCurrentDesk();
    return coordinator.manager.reworkDelivery(request);
  });
  const profileDirectoryIdentity = statSync(root, { bigint: true });
  coordinator.manager.setWorkDraftInvalidator((owner, anchors, messages) => {
    const { cards } = dialogueDrafts(messages, companion.outgoing.view(owner));
    for (const anchor of anchors) {
      const card = cards.get(anchor);
      if (card) companion.outgoing.invalidateDraft(owner, anchor, card.draft);
    }
    companionChanged();
  });
  const assistantWork = new AssistantWorkAccess({
    catalogScope: profileDirectoryIdentity.dev + ':' + profileDirectoryIdentity.ino,
    snapshot: () => {
      assertCurrentDesk();
      const state = coordinator.snapshot();
      return { ...state, workExecutions: personalBoard.workExecutions(state) };
    },
    readable: taskId => coordinator.manager.workProjectReadable(taskId),
    participation: link => !suspended && !screenLocked ? coordinator.manager.workParticipation(link) : undefined,
    participate: (link, version, command) => {
      const check = () => {
        assertCurrentDesk();
        if (suspended || screenLocked) throw Error('请先返回已解锁的 Friend 窗口。');
        personalBoard.assertWorkExecution(link.sessionId, link);
        coordinator.manager.assertWorkParticipation(link, version, command);
      };
      check();
      if (command.action === 'takeover')
        return coordinator.control({ type: 'task', op: 'takeover', taskId: link.taskId, workExecution: link }, check);
      return coordinator.manager.participateInWork(link, version, command);
    },
    controlHandoff: request => {
      const takeover = request.op === 'participate';
      const check = () => {
        assertCurrentDesk();
        if (suspended || screenLocked) throw Error('请先返回已解锁的 Friend 窗口。');
        coordinator.manager.assertHandoffControl(request, takeover);
      };
      check();
      if (request.op === 'stopHandoff') return coordinator.manager.stopHandoff(request);
      return coordinator.control({ type: 'task', op: 'takeover', taskId: request.taskId }, check);
    },
    handoffReadable: (id, session) => coordinator.manager.desktopAssignmentReadable(id, session),
    temporaryMatters: ownerId => new Set(personalBoard.handle({ op: 'list', ownerId }).items
      .filter(item => item.executionCount > 0).map(item => item.id)),
    reports: owner => coordinator.manager.personalFeedback(host.catalog.get(owner))?.reports ?? [],
    messages: id => host.view(userSession(id)).messages,
    deliveryView: ref => coordinator.manager.deliveryView(ref),
    archivePdf: (id, version, path) => {
      personalBoard.assertCurrentArchive(id, version);
      const archived = readArchivedDelivery(host.catalog.db, userSession(id), version);
      if (archived?.path === path && /\.pdf$/iu.test(path)) return archived.bytes;
    },
    archiveText: (id, version, path) => {
      personalBoard.assertCurrentArchive(id, version);
      return archiveText(id, version, path);
    },
  });
  on('assistantWork', (request: unknown) => assistantWork.handle(request));
  on('personalContinuity', (request: import('./personal-continuity-contract').PersonalContinuityRequest) => {
    if (closing) throw Error('即将关闭，请稍后重试。');
    return coordinator.manager.actContinuity(request);
  });
  on('personalTasks', (request: unknown) => personalBoard.handle(request));
  on('personalCollaboration', (request: unknown) => collaboration.handle(request));
  on('spaceRecords', async (arg: unknown) => {
    if (closing) throw Error('应用正在退出');
    const result = await host.capabilities.spaceRecords(arg);
    if (arg && typeof arg === 'object' && 'action' in arg && (arg.action === 'pin' || arg.action === 'unpin'))
      host.notify();
    return result;
  });
  const workSkills = new WorkSkillService(host, settings, id => {
    if (closing || quitWait || screenLocked) throw Error('请先返回已解锁的 Friend 窗口。');
    userSession(id);
  }, id => act({
    type: 'send', id, requestId: randomUUID(),
    text: '确认将刚才重复的工作流程整理为技能。只保留通用规则，用合成样例，在原对话中给我预览草稿。',
  }), id => repositorySession(id));
  on('workSkill', async (arg: import('./work-skill').WorkSkillRequest) => {
    if (closing || quitWait || screenLocked) throw Error('请先返回已解锁的 Friend 窗口。');
    const result = await workSkills.handle(arg);
    if (result.status === 'saved') coordinator.pruneAssistantPlugins();
    return result;
  });
  on('inspectCapability', (id: string) => host.capabilities.inspect(id));
  on('runCapability', (arg: unknown) => host.capabilities.run(arg));
  on('manageCapability', (arg: unknown) => {
    if (closing) throw Error('应用正在退出');
    const value = host.capabilities.manage(arg);
    host.notify();
    return value;
  });
  on('textMemory', (action: import('./text-memory-types').NoteAction) => {
    if (closing) throw Error('应用正在退出');
    if (!host.curation) throw Error('本地记忆暂不可用');
    return host.curation.act(action, sid => {
      const owner = liveOwner();
      return !!owner && (sid === owner || references.list(owner, new Set([sid])).some(source => source.id === sid));
    }).then(result=>{
      if(action.op!=='list'&&action.op!=='sources'&&action.op!=='previewForbid') {
        const owner=liveOwner();
        if(owner && ['forbid','forbidNote','allow'].includes(action.op))companion.scrub(owner);
        else companion.invalidate();
        companionChanged();
      }
      return result;
    });
  });
  on('snapshot', (): Snapshot => {
    const state = coordinator.snapshot();
    const visible = desktopSnapshot({
      ...state, workProjects: workProjects.list(), workExecutions: personalBoard.workExecutions(state),
      terminalTasks: [...host.terminalTasks(), ...terminals.tasks(state.sessions)].sort((a, b) => a.startedAt - b.startedAt),
      ...(quitWait && { quitWaiting: true as const }),
    }, canReadAssignment);
    return personalPauseSnapshot(visible, coordinator.manager);
  });
  on('suggestions', (id: string, reply: string) => {
    if (closing || quitWait || suspended || screenLocked || !win?.isVisible() || win.isMinimized()) return;
    const session = host.catalog.get(id);
    coordinator.assertSessionEnabled(session);
    if (session.kind === 'assistant' && id !== liveOwner()) return;
    return suggestions.get(id, reply);
  });
  on('dismissSuggestions', (id: string, reply: string) => suggestions.clear(id, reply));
  on('prepareSession', (id: string) => {
    if (closing || !win || win.isDestroyed() || !win.isVisible() || !win.isFocused() || win.isMinimized())
      return;
    if (typeof id === 'string' && host.catalog.sessions.has(id)) host.prepareSession(userSession(id));
  });
  on('act', (action: Action) => {
    if (action?.type === 'workExecution') {
      personalBoard.assertWorkExecution(action.link?.sessionId, action.link);
      const { ownerId, sessionId } = action.link;
      if (action.op === 'exclude') {
        localDesk.handle({ op: 'exclude', ownerId, sessionId, excluded: true });
      } else if (action.op === 'revokeProject') {
        const workspace = host.catalog.get(sessionId).workspace;
        projectFollowup?.handle({op:'project',ownerId,workspace,enabled:false});
        coordinator.manager.revokeProjectParticipation(ownerId, { workspace });
      } else throw Error('当前版本不支持此操作');
      return {};
    }
    if (action?.type === 'send' && action.workExecution !== undefined)
      personalBoard.assertWorkExecution(action.id, action.workExecution);
    if (action?.type === 'task' && action.workExecution !== undefined) {
      personalBoard.assertWorkExecution(action.workExecution.sessionId, action.workExecution);
      if (action.taskId !== action.workExecution.taskId) throw Error('任务关联已变化。');
    }
    return act(action);
  });
  on('loginItem', (enabled?: boolean) => {
    if (process.platform !== 'darwin' || !app.isPackaged) return 'unsupported';
    if (enabled !== undefined) {
      if (typeof enabled !== 'boolean') throw Error('登录项设置无效');
      app.setLoginItemSettings({ openAtLogin: enabled });
    }
    const result = app.getLoginItemSettings();
    if (result.status === 'requires-approval') return 'approval';
    if (enabled !== undefined && enabled !== result.openAtLogin)
      throw Error('系统没有更新登录项，请在系统设置中检查。');
    return result.openAtLogin ? 'on' : 'off';
  });
  on('systemSettings', async (section: string) => {
    if (process.platform !== 'darwin') throw Error('当前系统不支持此操作');
    if (section === 'login')
      return shell.openExternal('x-apple.systempreferences:com.apple.LoginItems-Settings.extension');
    throw Error('无效的设置项');
  });
  host.jobs.onChange = (id) => {
    if (!closing && win && !win.isDestroyed() && !win.webContents.isDestroyed())
      win.webContents.send('pi:jobsChanged', id);
  };
  const jobSession = (id: string) => {
    userSession(id);
    if (switching.has(id)) throw Error('会话正在切换项目，请稍后重试');
    return id;
  };
  const repositorySession = (id: string) => {
    if (closing || quitWait || screenLocked || suspended) throw Error('请回到已解锁的 Friend 窗口。');
    userSession(id, 'search');
    terminalTransition.assertStable(id);
    const session = host.catalog.get(id);
    const path = session.workspace;
    if (switching.has(id) || session.readFiles || session.personalHome || host.extension.managed?.(session) ||
      path === '/' || path === root || path.startsWith(root + '/') || projectAllowed(path) !== path ||
      (workProjects.known(path) && !workProjects.valid(path))) throw Error('请重新打开当前 Work 项目。');
    return session;
  };
  const repository = worktreeProjects({
    session: repositorySession,
    choose: async defaultPath => {
      const parent = win;
      if (!parent || parent.isDestroyed() || !parent.isFocused()) return;
      const result = await dialog.showSaveDialog(parent, {
        defaultPath, title: '选择新工作树目录', buttonLabel: '选择', properties: [],
      });
      if (!result.canceled && win === parent && !parent.isDestroyed()) return result.filePath;
    },
    register: (path, name) => {
      workProjects.pick(path);
      workProjects.create(name, path);
      changed();
    },
    git: desktopWorkGit({
      session: repositorySession,
      canChange: workspace => {
        for (const s of host.catalog.sessions.values()) {
          if (s.archived || !s.workspace || !(s.workspace === workspace ||
            s.workspace.startsWith(workspace + '/') || workspace.startsWith(s.workspace + '/'))) continue;
          if (active(s) || switching.has(s.id) || desktop.busy(s.id) || host.jobs.active(s.id) ||
            host.catalog.queue(s.id).length || host.catalog.unresolved(s.id).length) return false;
        }
        return true;
      },
      confirm: async (message, detail) => {
        const parent = win;
        if (!parent || parent.isDestroyed() || !parent.isFocused() || !parent.isVisible()) return false;
        const result = await dialog.showMessageBox(parent, {
          type: 'question', message, detail, buttons: ['取消', '继续'], defaultId: 0, cancelId: 0,
        });
        return result.response === 1 && win === parent && !parent.isDestroyed() && !closing && !screenLocked;
      },
      execute: runWorkGit,
    }),
  });
  const workChecks = new WorkCheckService(repositorySession, id => host.view(userSession(id, 'search')));
  on('workChecks', request => workChecks.handle(request));

  const currentDesk = (owner: string) => !closing && !quitWait && !screenLocked && !suspended &&
    owner === liveOwner() && !privateOperation();
  const common = {db: host.catalog.db, current: currentDesk, changed};
  const lookup = new WorkLookup({
    ...common,
    snapshot: () => ({...coordinator.snapshot(), workProjects:workProjects.list()}),
    scope: owner => reviewStore.scope(owner),
    projectAllowed: path => {
      try {
        return !!path && path !== '/' && path !== root && !path.startsWith(root + '/') &&
          projectAllowed(path) === path && (!workProjects.known(path) || workProjects.valid(path));
      } catch { return false; }
    },
    visible: id => {
      try {
        return !switching.has(id) && !coordinator.agents.childIds().has(id) && userSession(id, 'search') === id;
      } catch { return false; }
    },
    scanCurrent: (owner, id, workspace) => {
      const s = host.catalog.sessions.get(id);
      return currentDesk(owner) && !!s && s.workspace === workspace && s.kind === 'chat' &&
        !s.archived && !s.managed && !s.taskId && !s.privateAssignmentHistory && !s.projectDiagnosis &&
        !s.parentId && !s.isChild && !switching.has(id);
    },
    messages: id => host.view(userSession(id, 'search')).messages.filter(m => m.role === 'tool' && m.tool === 'run_tests'),
  });
  const directory = join(root,'work-quote-files');
  const quotes = new WorkQuote({
    ...common, directory,
    ...deskQuoteSources({
      root, current:currentDesk,
      filesGrant: owner => {
        if (!currentDesk(owner)) return;
        const grant = companion.policy.get(owner).grants.files;
        const binding = companion.events.binding(owner,'files');
        if (grant.enabled && binding)
          return {scope:grant.scope,binding,revision:companion.policy.revision(owner)};
      },
    }),
    quoteWindow: owner => {
      if (!currentDesk(owner)) return;
      const receipt = coordinator.manager.approvedQuoteWindow(owner);
      if (receipt) return receipt;
      // Confirmed quota windows belong to the current request, never the stored session.
      const fee = personalFeeNotice(host.describe(host.catalog.get(owner)), settings.get());
      if (fee?.options.length) return {state:'route',account:fee.provider,
        scope:'本次报价条目和预算',cost:fee.reason};
    },
    checkWindow: (owner, requestId) => {
      if (!currentDesk(owner)) throw Error('当前窗口不可用');
      const text = '只读取当前窗口中的报价条目。';
      companion.send(owner,requestId,text,()=>coordinator.manager.input({
        type:'send',id:owner,requestId,personalChat:true,text,mode:'followUp',
      }));
    },
    reviewRoute: owner => { if (currentDesk(owner)) openFromMenu('settings'); },
    open: async path => {
      if (dirname(path) !== directory || !path.endsWith('.xlsx') || realpathSync.native(path) !== path ||
        !(lstatSync(path).isFile()) || await shell.openPath(path)) throw Error('表格暂时无法打开');
    },
  });
  const priceWatch = new QuoteWatch({
    ...common,
    delivery:(owner,request)=>quotes.watchDelivery(owner,request),
    deliveryVersion:(owner,request)=>quotes.watchVersion(owner,request),
    selectSource: async owner => {
      const parent = win;
      if (!currentDesk(owner) || !parent || parent.isDestroyed()) return;
      const result = await dialog.showOpenDialog(parent, {
        title:'选择报价表',properties:['openFile'],filters:[{name:'报价表',extensions:['csv','tsv']}],
      });
      if (!currentDesk(owner) || parent !== win || parent.isDestroyed() || result.canceled ||
          result.filePaths.length !== 1) return;
      const path = result.filePaths[0];
      if (path === root || path.startsWith(root + '/') || realpathSync.native(path) !== path) return;
      return path;
    },
  });
  const desk = new WorkDesk(currentDesk,lookup,quotes,priceWatch,
    (owner, request) => companion.hasPendingReference(owner, request));
  workDesk = desk;
  coordinator.manager.setWorkDesk(desk);
  on('workDesk', (request: import('./work-desk-contract').WorkDeskAction) => desk.act(request));
  on('workGit', repository.workGit);
  on('pickWorktreePath', repository.pickWorktreePath);
  on('openWorktreeProject', repository.openWorktreeProject);
  on('listJobs', (id: string) => host.jobs.list(jobSession(id)));
  on('readJob', (id: string, jobId: string) => host.jobs.read(jobSession(id), jobId));
  on('stopJob', (id: string, jobId: string) => host.jobs.stop(jobSession(id), jobId));
  on('terminal', (id: string, op: string, input: string, cols: number, rows: number) => {
    if (op !== 'close') userSession(id);
    if (switching.has(id)) throw Error('会话正在切换项目，请稍后重试');
    switch (op) {
      case 'start':
        terminalTransition.assertStable(id);
        return terminals.start(id, cols, rows);
      case 'write':
        return terminals.write(id, input);
      case 'resize':
        return terminals.resize(id, cols, rows);
      case 'close':
        return terminals.close(id).finally(() => projectFollowup?.wake());
      default:
        throw Error('终端操作无效');
    }
  });
  on('rewind', (id: string, msg: string) => desktop.preview(userSession(id), msg));
  on('retryCheckpoint', (id:string,entryId:string,paths:string[])=>host.retryCheckpoint(userSession(id),entryId,paths));
  // A stale window can retain a session id after its Work token has been revoked.
  // Apply the same live owner and ancestor checks even to read-only entry points.
  function userSession(id: string, purpose?: 'search') {
    let session = host.catalog.get(id);
    const seen = new Set<string>();
    for (;;) {
      if (seen.has(session.id)) throw Error('无法核对会话归属。');
      seen.add(session.id);
      if (session.projectDiagnosis) throw Error('请在主动跟进记录中查看排查依据。');
      coordinator.assertSessionEnabled(session);
      if (purpose === 'search' && !ordinarySearchAllowed(session, session.id !== id))
        throw Error('此会话不能通过普通搜索访问。');
      assertAssignmentRead(session, coordinator.manager);
      if (!session.parentId || !host.catalog.sessions.has(session.parentId)) return id;
      session = host.catalog.get(session.parentId);
    }
  }
  function draftSession(id: string, link: unknown) {
    if (link !== undefined) personalBoard.assertWorkExecution(id,link);
    return userSession(id);
  }
  on('readDraft', (id: string, opId?: string, link?: unknown) => host.readDraft(draftSession(id,link),opId));
  on('restoreDraft', async (id: string, request: import('./shared').DraftRestoreRequest, link?: unknown) => {
    if (request?.withdraw === true) await host.withdrawQueuedDraft(draftSession(id,link),request);
    // Re-check access after the native queue acknowledgement.
    return host.restoreDraft(draftSession(id,link),request);
  });
  on('saveDraft', (id: string, input: import('./shared').DraftSave, link?: unknown) =>
    host.saveDraft(draftSession(id,link),input));
  const references = new ConversationSources(host, {
    personal: target => companion.workReferenceScope(target),
    visible: id => {
      try { return !switching.has(id) && !coordinator.agents.childIds().has(id) && userSession(id, 'search') === id; }
      catch { return false; }
    },
  });
  host.conversationContext = (id, refs) => references.resolve(id, refs);
  on('conversationSources', (id: string) => references.list(userSession(id)));
  on('conversationPreview', (id: string, ref: import('./conversation-reference').ConversationRef) =>
    references.preview(userSession(id), ref));
  on('view', (id: string, workExecution?: unknown) => {
    if (workExecution !== undefined) personalBoard.assertWorkExecution(id, workExecution);
    const raw = host.view(userSession(id));
    const view = id===liveOwner()?{...raw,messages:desk.project(id,companion.events.project(id,raw.messages))}:raw;
    const waits = coordinator.agents.waits.status(id);
    return waits?.length ? { ...view, waitStatus: waits } : view;
  });
  on('waitResult', (input: import('./wait-view').WaitResultInput) => {
    if (!input || typeof input.id !== 'string' || switching.has(input.id))
      throw Error('请先核对当前工作区。');
    userSession(input.id);
    return coordinator.agents.waits.peek(input);
  });
  on('trajectory', (id: string) => host.trajectory(userSession(id)));
  on('searchMessages', (query: string, ids: string[]) => searchMessages(query, ids, (id) => host.view(userSession(id, 'search'))));
  const wallpapers = createWallpaperService(root, nativeImage, async () => {
    const result = await dialog.showOpenDialog(win!, {
      title: '选择壁纸',
      buttonLabel: '选择图片',
      properties: ['openFile'],
      filters: [{ name: 'PNG 或 JPEG 图片', extensions: ['png', 'jpg', 'jpeg'] }],
    });
    return result.canceled ? undefined : result.filePaths[0];
  });
  on('wallpaper', (...args: Parameters<typeof wallpapers.handle>) => wallpapers.handle(...args));
  let scanProject: { token: string; controller: AbortController } | undefined;
  on('searchProject', async (id: string, query: string, token: string) => {
    const session = host.catalog.get(userSession(id));
    const directory = session.workspace;
    if (session.kind === 'assistant' || session.archived || projectAllowed(directory) !== directory)
      throw Error('请在有效的普通会话中搜索项目文件。');
    if (typeof token !== 'string' || !token || token.length > 80) throw Error('无效的查找请求。');
    scanProject?.controller.abort();
    const controller = new AbortController();
    scanProject = { token, controller };
    try {
      const result = await searchProject(directory, query, controller.signal);
      controller.signal.throwIfAborted();
      if (host.catalog.get(userSession(id)).workspace !== directory || realpathSync.native(directory) !== directory)
        throw Error('当前项目已变化，请重新查找。');
      return result;
    } finally {
      if (scanProject?.controller === controller) scanProject = undefined;
    }
  });
  on('cancelProjectSearch', (token: string) => {
    if (scanProject && scanProject.token === token) scanProject.controller.abort();
  });
  on('matterPreview', (id: string, index: number) => {
    coordinator.assertAssistantEnabled();
    return coordinator.manager.matterPreview(id, index);
  });
  on('pickMatterProjects', async () => {
    coordinator.assertAssistantEnabled();
    const result = await dialog.showOpenDialog(win!, {
      properties: ['openDirectory', 'createDirectory', 'multiSelections'],
      title: '关联本地项目',
      buttonLabel: '添加文件夹',
    });
    if (result.canceled) return [];
    const chosen = result.filePaths.map(projectAllowed);
    for (const path of chosen) projects.add(path);
    return chosen;
  });
  on('pickCreationFiles', async () => {
    const result = await dialog.showOpenDialog(win!, { properties: ['openFile', 'openDirectory', 'multiSelections'], title: '添加文件或目录' });
    if (result.canceled) return [];
    creationFiles.pick(result.filePaths);
    return result.filePaths;
  });
  on('pickHandoffProject', async (purpose?: 'restore' | 'create') => {
    const result = await dialog.showOpenDialog(win!, {
      properties: ['openDirectory'],
      title: purpose === 'create' ? '选择项目文件夹' : purpose === 'restore' ? '选择归档会话的恢复位置' : '选择交接项目',
      buttonLabel: '使用此项目',
    });
    if (result.canceled || !result.filePaths[0]) return undefined;
    const chosen = result.filePaths[0];
    const path = projectAllowed(chosen);
    if (path !== chosen || !statSync(path).isDirectory()) throw Error('请选择有效的项目文件夹');
    if (path === root || path.startsWith(root + '/')) throw Error('请选择有效的项目文件夹');
    if (purpose === 'create') workProjects.pick(path);
    else projects.add(path);
    return path;
  });
  on('pick', async (id?: string) => {
    const token = id === undefined ? undefined : host.draftMaterials.scope(host.catalog.get(userSession(id)),true);
    const r = await dialog.showOpenDialog(win!, {
      properties: ['openFile', 'openDirectory', 'multiSelections'],
      title: '添加文件或目录',
    });
    if (r.canceled) return [];
    if (id === undefined) {
      // The matter picker is separate from a session's draft grants.
      for (const path of r.filePaths) files.add(path);
    } else {
      const current = () => token === host.draftMaterials.scope(host.catalog.get(userSession(id)));
      if (!current()) throw Error('会话已变化，请重新选择附件。');
      if (process.platform === 'darwin') draftAttachments.rememberPanel(id, r.filePaths, current,
        path => host.materials.selectionDigest(path, host.root));
      else draftAttachments.remember(id,r.filePaths);
    }
    return r.filePaths;
  });
  ipcMain.on('pi:drop', (e, path: string, id?: string) => {
    try {
      verify(e);
      checkFile(path);
      if (isAbsolute(path)) {
        if (id === undefined) files.add(path);
        else draftAttachments.remember(userSession(id),[path]);
      }
    } catch {
      /* Untrusted sender */
    }
  });
  const project = (id: string) => {
    const s = host.catalog.get(userSession(id));
    return new WorkspaceFiles((s.kind === 'assistant' && s.delegationRoot) || s.workspace);
  };
  registerCaptures(on, captures, draftAttachments, host, userSession, project, id=>overlay.draftFiles(id));
  const previewCache = new PreviewCache(session.defaultSession);
  let scan: ReturnType<typeof scanStorage> | undefined;
  on('clearPreviewCache', async (expected: number) => {
    if (closing || scan) throw Error('请等待统计完成后再清理。');
    await previewCache.clear(expected);
  });
  on(
    'storage',
    () =>
      (scan ??= scanStorage(root).then(async report => {
        report.previewBytes = await previewCache.measure().catch(() => undefined);
        return report;
      }).finally(() => {
        scan = undefined;
      })),
  );
  on('openStorageFolder', async () => {
    const error = await shell.openPath(root);
    if (error) throw Error('无法打开存储文件夹。');
  });
  on('archivedUnavailable', () => {
    const missing: string[] = [];
    const available = new Map<string, boolean>();
    for (const s of desktopSnapshot(coordinator.snapshot(), canReadAssignment).sessions) {
      if (!s.archived || s.kind !== 'chat' || s.taskId) continue;
      if (!available.has(s.workspace)) available.set(s.workspace, archivedProjectAvailable(s.workspace));
      if (!available.get(s.workspace)) missing.push(s.id);
    }
    return missing;
  });
  on('storageArchive', async (id: string) => {
    const state = coordinator.snapshot();
    const current = state.sessions.find((s) => s.id === id);
    if (
      !current ||
      !canArchiveStorageSession(current) ||
      state.chatSchedules?.some((s) => s.sessionId === id) ||
      state.sessions.some((s) => s.parentId === id) ||
      host.pluginBusy(id) ||
      host.catalog.queue(id).length ||
      host.pending(id).length ||
      host.catalog.unresolved(id).length
    )
      throw Error('此会话有关联任务、未完成操作或状态已变化，无法在这里归档。');
    await act({ type: 'update', id, patch: { archived: true } });
  });
  let deliveryTemp: string | undefined;
  function materializeDeliveryArchive(id: string, version: string) {
    personalBoard.assertCurrentArchive(id,version);
    const archive = readArchivedDelivery(host.catalog.db, userSession(id), version);
    if (!archive) throw Error('未找到对应会话的交付归档。');
    const name = openableArchivedDelivery(archive);
    if (!deliveryTemp) {
      deliveryTemp = mkdtempSync(join(app.getPath('temp'), 'friend-delivery-'));
      const directory = deliveryTemp;
      app.once('will-quit', () => {
        try { rmSync(directory, { recursive: true, force: true }); }
        catch { /* Temporary open copies can be held by an external viewer. */ }
      });
    }
    const path = join(mkdtempSync(join(deliveryTemp, 'version-')), name);
    writeFileSync(path, archive.bytes, { flag: 'wx', mode: 0o600 });
    return path;
  }
  on('revealDelivery', (id: string, version: string) => {
    if (isArchivedDeliveryVersion(version)) {
      shell.showItemInFolder(materializeDeliveryArchive(id, version));
      return;
    }
    const receipt = host
      .view(userSession(id))
      .messages.find((m) => m.id === version && m.role === 'tool' && !m.error && !m.running);
    if (!receipt?.file) throw Error('未找到对应的文件记录。');
    if (receipt.priorWorkspace) throw Error('该文件来自切换前的项目，无法在当前项目中定位。');
    const path = project(id).target(receipt.file);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile())
      throw Error('文件已移动或移除，可以查看会话中的快照。');
    shell.showItemInFolder(path);
  });
  on('openDelivery', async (id: string, version: string) => {
    if (typeof id !== 'string' || !id || typeof version !== 'string' || !version)
      throw Error('无效的文件记录。');
    if (isArchivedDeliveryVersion(version)) {
      const error = await shell.openPath(materializeDeliveryArchive(id, version));
      if (error) throw Error('无法使用默认应用打开此交付归档。');
      return;
    }
    const receipt = host
      .view(userSession(id))
      .messages.find((m) => m.id === version && m.role === 'tool' && !m.error && !m.running);
    const file = receipt?.file;
    if (!receipt || !file) throw Error('未找到对应的文件记录。');
    if (receipt.priorWorkspace) throw Error('该文件来自切换前的项目，无法使用默认应用打开。');
    if (!deliveryReceiptComplete(receipt)) throw Error('此版本没有可打开的完整文件，仍可查看会话中的快照。');
    if (!isDeliveryDocumentPath(file)) throw Error('此类型文件不支持使用默认应用打开，请在会话中预览。');
    const ws = project(id);
    let path: string;
    let snapshot: { bytes: Buffer; hash: string };
    try {
      path = ws.target(file);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.isSymbolicLink()) throw Error('文件已移动或移除，仍可查看会话中的快照。');
      if (stat.nlink !== 1 || (stat.mode & 0o111) !== 0)
        throw Error('此文件不支持使用默认应用打开，请在会话中预览。');
      snapshot = ws.readPreviewSnapshot(file);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('文件已移动或移除')) throw err;
      throw Error('文件已变化或无法安全读取，仍可查看会话中的快照。');
    }
    if (snapshot.hash !== receipt.hash) throw Error('文件已变化，无法打开此版本，仍可查看会话中的快照。');
    if (!deliveryDocumentBytesAllowed(file, snapshot.bytes))
      throw Error('此文件内容不安全或类型不受支持，请在会话中预览。');
    const error = await shell.openPath(path);
    if (error) throw Error('无法使用默认应用打开此文件，请检查系统是否有可用应用。');
  });
  on('list', async (id: string, dir = '.') => {
    const res = JSON.parse(await project(id).list(dir.replace(/\/$/, '') || '.'));
    return res.entries.map(
      (v: { path: string; kind: string }) => v.path + (v.kind === 'directory' ? '/' : ''),
    );
  });
  on('image', (id: string, path: string, expectedHash?: string) => {
    checkFile(path);
    const { bytes, hash } = project(id).readPreviewSnapshot(path);
    if (expectedHash && hash !== expectedHash) throw Error('图片已更新，请重新生成预览');
    return 'data:' + rasterMime(path, bytes) + ';base64,' + bytes.toString('base64');
  });
  function readProjectText(id: string, path: string, workspace?: string) {
    checkFile(path);
    if (workspace !== undefined) {
      const current = host.catalog.get(userSession(id));
      if (switching.has(id) || current.kind !== 'chat' || current.archived || current.workspace !== workspace)
        throw Error('项目已变化，请重新打开文件。');
    }
    return project(id).readText(path);
  }
  on('read', (id: string, path: string, workspace?: string) => {
    const { content, hash } = readProjectText(id, path, workspace);
    return { path, text: content, hash };
  });
  on('workFileHash', (id: string, path: string, workspace: string) => {
    if (!workspace) throw Error('请重新打开项目。');
    return readProjectText(id, path, workspace).hash;
  });
  on('workPdfPage', (id: string, request: import('./shared').WorkPdfRequest) => {
    checkFile(request?.path);
    return readWorkPdfPage(request, () => {
      if (switching.has(id) || host.catalog.get(userSession(id)).kind !== 'chat')
        throw Error('请从当前 Work 会话重新打开 PDF。');
      return project(id);
    }, () => host.view(userSession(id)).messages);
  });
  on('documentPreview', (id: string, path: string) => {
    checkFile(path);
    if (switching.has(id)) throw Error('会话正在切换项目，请稍后重试');
    return readWorkspaceDocument(project(id), path);
  });
  on('open', async (id: string, path: string) => {
    checkFile(path);
    const ws = project(id);
    if (path === '.') {
      const current = host.catalog.get(id);
      if (current.kind === 'assistant' || realpathSync.native(current.workspace) !== current.workspace)
        throw Error('当前会话的工作目录已变化。');
      shell.showItemInFolder(current.workspace);
    } else if (/^https?:\/\//i.test(path)) {
      const u = parseWebUrl(path);
      await assertPublicUrl(u);
      await shell.openExternal(u.href);
    } else shell.showItemInFolder(ws.target(path));
  });
  on('browserSettings', () => browsing.get());
  on('browserDataClear', async (input: unknown) => {
    const options = validateBrowserClearOptions(input);
    await interactive.clearData(options);
    return browsing.get();
  });
  on('exportWidget', async (id: string, messageId: string, data: unknown, format: unknown = 'html') => {
    const item = host.view(userSession(id)).messages.find(m =>
      m.id === messageId && m.role === 'tool' && m.tool === 'show_widget' && !m.error && !m.running);
    if (!item?.widget) throw Error('原交互卡片已不可用');
    let content: string | Buffer;
    if (format === 'png' || format === 'copy') {
      const image = nativeImage.createFromBuffer(widgetPNG(data));
      if (image.isEmpty()) throw Error('无效的图片');
      if (format === 'copy') {
        clipboard.writeImage(image);
        return { canceled: false };
      }
      content = image.toPNG();
    } else if (format === 'svg') content = widgetVector(data);
    else if (format === 'html') content = standaloneCard(item.widget, data);
    else throw Error('不支持的导出格式');
    const type = format.toUpperCase();
    const result = await dialog.showSaveDialog(win!, {
      title: format === 'html' ? '保存交互网页' : '导出 ' + type,
      defaultPath: join(app.getPath('documents'), sessionExportFilename(item.widget.title).slice(0, -3) + '.' + format),
      filters: [{ name: type, extensions: [format] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    const path = result.filePath.toLowerCase();
    if (!path.endsWith('.' + format) && !(format === 'html' && path.endsWith('.htm')))
      throw Error('请保存为 ' + type + ' 文件');
    writeFileSync(result.filePath, content);
    return { canceled: false };
  });
  on('exportSession', async (id: string) => {
    const session = host.catalog.get(userSession(id));
    const view = host.view(id);
    const markdown = buildSessionMarkdown(session.title, view.messages);
    const result = await dialog.showSaveDialog(win!, {
      title: '导出会话',
      defaultPath: join(app.getPath('documents'), sessionExportFilename(session.title)),
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    writeFileSync(result.filePath, markdown, 'utf8');
    return { path: result.filePath };
  });
  on('browserSettingsUpdate', async (patch) => {
    const before = browsing.agentEnabled();
    const state = browsing.update(patch);
    if (before !== browsing.agentEnabled()) {
      await host.invalidate();
      changed();
    }
    return state;
  });
  on('browserFollow', async (id: string, url: string) => {
    userSession(id);
    if (switching.has(id)) throw Error('会话正在切换项目，请稍后重试');
    const mode = browsing.get().preferences.linkMode;
    const target = parseWebUrl(url);
    if (mode === 'system') {
      await assertPublicUrl(target);
      await shell.openExternal(target.href);
    } else if (mode === 'internal') await interactive.open(id, target.href);
    return mode;
  });
  on('browserFetch', (id: string, url: string) => {
    userSession(id);
    return browser.open(id, url);
  });
  on('browserOpen', (id: string, url: string) => {
    userSession(id);
    if (switching.has(id)) throw Error('会话正在切换项目，请稍后重试');
    return interactive.open(id, url);
  });
}
// An unsupported profile must never reach the preload bridge, credentials,
// automatic rules or worker init. Do not interpolate any stored text in this view.
async function showProtectedProfile() {
  const info = new BrowserWindow({
    title: 'Friend · 资料保护', width: 560, height: 340, show: false, resizable: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, javascript: false },
  });
  info.webContents.setWindowOpenHandler(() => ({action:'deny'}));
  info.webContents.on('will-navigate', event => event.preventDefault());
  info.once('closed', () => app.quit());
  const page = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'">
    <title>Friend · 资料保护</title>
    <style>:root{color-scheme:light dark}body{font:15px/1.65 system-ui;margin:34px}small{opacity:.7}h1{font-size:22px;margin:10px 0}</style>
    <main><small>Friend　/　资料保护</small><h1>执行记录已按只读方式保护</h1>
    <p>当前版本无法打开这份资料。</p>
    <p>请使用支持此格式的版本重新打开，勿用旧备份覆盖。</p></main></html>`;
  await info.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page));
  if (!hiddenTest && !info.isDestroyed()) info.show();
}

async function setup() {
  markStartup('ready');
  installCardSandbox();
  session.defaultSession.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  let catalog: PiCatalog;
  try { catalog = new PiCatalog(root); }
  catch (error) {
    if (error instanceof ExecutionUpgradeBlocked) return showProtectedProfile();
    throw error;
  }
  const linkArk = process.argv.includes('--link-ark-flash');
  const localArk = app.isPackaged && !process.env.FRIEND_PI_DATA_DIR && !process.env.FOREST_PI_DATA_DIR
    ? previewArk(homedir(),root,productName,linkArk) : undefined;
  settings = createPiSettings(root, changed, {
    localArk: localArk?.config,
    open:url=>shell.openExternal(url),
    expired:profiles=>{
      if(!host||closing)return;
      // Cancel only work using the rejected connection; a different company's
      // worker and a staged replacement retain their original scopes.
      for (const session of host.busyWithProfiles(profiles)) host.stop(session.id);
      void host.invalidate({profiles}).catch(()=>{});
      suggestions.clear();
      companionChanged();
    },
    renewed:id=>{
      if(!host||closing)return;
      const profiles=settings.get().profiles.filter(p=>p.accountId===id).map(p=>p.id);
      void host.invalidate({profiles}).catch(()=>{});
      companionChanged();
    },
  });
  host = new PiHost(root, join(__dirname, 'worker.mjs'), settings, changed, true, catalog);
  host.checkWidget = (html,signal) => testCard(win?.webContents,html,signal);
  captures = new CaptureCache(root, host.catalog.db);
  draftAttachments = new DraftAttachmentStore(join(root, 'draft-attachments.json'),
    (id, issue) => host.draftMaterials.scope(host.catalog.get(id), issue));
  host.preservePastes = session => preserveDraftPastes(host, captures, draftAttachments, session);
  host.selectionCurrent = (id,path) => draftAttachments.allows(id,path) &&
    (dirname(path) !== join(root,'captures') || captures.owns(id,path));
  suggestions = new SuggestionService(host);
  desktop = new DesktopActions(
    host,
    interactive,
    () => browsing.agentEnabled(),
    (id) => switching.has(id),
  );
  coordinator = new Coordinator(host, desktop, Date.now, (s, event) => {
    if (closing) return;
    if (event === 'settled') {
      if (s.kind === 'assistant' && host.view(s.id).hidePersonalActivity) suggestions.clear(s.id);
      else suggestions.settled(s);
      host.curation?.settled(s);
    }
  });
  coordinator.manager.currentVoiceCall=currentPersonalCall;
  reviewStore = new LocalReviewStore(root);
  attachCompanion();
  const mac=coordinator.manager.mac;
  if ('setFreefallPrivacyHandler' in mac && typeof mac.setFreefallPrivacyHandler==='function')
    mac.setFreefallPrivacyHandler((ownerId:string)=>{
      if (ownerId!==coordinator.manager.id) return false;
      companion.suspendSensing();
      doroVoice.cancel();
      workCalls.close();
      const callMuted=overlay.privateStep(ownerId);
      companionChanged();
      return callMuted;
    });
  powerMonitor.on('lock-screen',()=>{screenLocked=true;dictations.clear();answerVisuals?.cancelAll();endOverlay();companion.invalidate();companionChanged();workCalls.close();calls.close('锁屏已结束通话');doroVoice.cancel()});
  powerMonitor.on('lock-screen', () => {
    executionApprovals.clear();
    host.invalidateExecutionApprovals();
    const owner = liveOwner();
    if (owner) workDesk?.lookup.invalidate(owner);
    coordinator.manager.mac.setSessionUnavailable(true);
  });
  powerMonitor.on('unlock-screen',()=>{screenLocked=false;coordinator.manager.mac.setSessionUnavailable(suspended);companionChanged()});
  powerMonitor.on('suspend',()=>{suspended=true;answerVisuals?.cancelAll();endOverlay();companion.invalidate();coordinator.suspend();});
  powerMonitor.on('suspend', () => {
    executionApprovals.clear();
    host.invalidateExecutionApprovals();
    workCalls.close();
    calls.close();
    doroVoice.cancel();
    coordinator.manager.mac.setSessionUnavailable(true);
  });
  powerMonitor.on('resume',()=>{suspended=false;coordinator.manager.mac.setSessionUnavailable(screenLocked);coordinator.resume();companionChanged();});
  powerMonitor.on('resume', () => { host.curation?.resume(); projectFollowup?.wake(); });
  // Recover any interrupted reset before exposing data. Allow browsing and drafting while
  // the OS restores saved models, and do not run startup jobs with incomplete credentials.
  await coordinator.start(async () => {
    coordinator.manager.usePersonalHome();
    host.enableMemory();
    if(host.curation){
      host.curation.allowLearning=s=>companion.allows(s,s.profileId,['memory','chat']);
      host.curation.afterLearning=companionChanged;
    }
    if(localArk){
      await settings.ready;
      const linked = connectedProfiles(host).find(p=>p.id==='environment');
      if(linked && (localArk.first || linkArk)) {
        for(const mode of ['personal','work'] as const) {
          const state=settings.get();
          if(state.modelAccounts?.defaults[mode]!==undefined || !state.profiles.some(p=>p.id==='environment' && p.active))
            await settings.account({type:'account',op:'default',mode,profileId:'environment'},()=>false);
        }
        companion.policy.enrollNew([linked.identity]);
      }
      const owner=liveOwner();
      if(linked && owner) companion.policy.applyEnrollment(owner,[linked.identity]);
    }
    register();
    rendererRegistered = true;
    show();
    if (!hiddenTest)
      presence = createAppPresence({
        show,
        assistant: () => openFromMenu('assistant'),
        overlay:()=>{void overlay.open().catch(()=>openFromMenu('assistant'));},
        sensing:pause=>{
          const owner=liveOwner();if(!owner||screenLocked||suspended)return;
          void companion.command({owner,command:{op:'update',patch:{suspended:pause,suspendedUntil:undefined}}})
            .catch(()=>openFromMenu('settings'));
        },
        operations:pause=>{
          const owner=liveOwner();if(!owner||screenLocked||suspended)return;
          void coordinator.manager.mac.settings({ownerId:owner,action:pause?'halt':'save',patch:{}})
            .then(()=>refreshPresence()).catch(()=>openFromMenu('settings'));
        },
        settings: () => openFromMenu('settings'),
        keepAlive: keepAlive => {
          if (!closing && !screenLocked) void settings.act({ type:'settings',patch:{desktop:{keepAlive}} })
            .then(refreshPresence).catch(()=>openFromMenu('settings'));
        },
        quit: () => { void closeMain(true); },
      });
    refreshPresence();
    app.on('activate', show);
    app.on('second-instance', show);
    await settings.ready;
    await waitForQuitDecision();
    changed();
  });
  if (closing) return;
  projectFollowup?.wake();
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('before-quit', (event) => {
    endOverlay();
    workCalls.close();
    calls.close();
    if (done || (!host && !settings)) return;
    event.preventDefault();
    if (closing) return;
    const credentialIdle = settings?.pauseCredentialAccess();
    if (credentialIdle) {
      waitToQuit(credentialIdle);
      return;
    }
    closing = true;
    overlay?.dispose();
    const drained = Promise.allSettled([companion?.close()]);
    workDesk?.close();
    projectFollowup?.close();
    suggestions?.clear();
    doroVoice.cancel();
    host.curation?.close();
    clearTimeout(presenceTimer);
    presence?.dispose();
    coordinator?.close();
    finishQuitWait();
    interactive.dispose();
    browser.close();
    void Promise.allSettled([drained.finally(()=>host?.close()), terminals.dispose()])
      .then(async (results) => {
        await settings?.close();
        if (results.some((r) => r.status === 'rejected')) console.error('Friend 退出时部分资源未释放');
      })
      .catch(() => console.error('Friend 设置存储关闭失败'))
      .finally(() => {
        // An idle host may drain before the prevented before-quit event has unwound.
        setImmediate(() => {
          done = true;
          app.quit();
        });
      });
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  app
    .whenReady()
    .then(setup)
    .catch((e) => {
      setupFailed = true;
      console.error(textError(e));
      app.quit();
    });
}
