import { Worker, isMainThread, workerData, parentPort } from 'node:worker_threads';
import type { ForkSource } from './engine-session';
import type { PiEngine } from './engine';
import type { FromWorker, ToWorker } from './wire';

// A worker owns exactly one session. Keep the control channel live while Pi awaits tools or streams.
let engine: Promise<PiEngine> | undefined;
let engineModule: Promise<typeof import('./engine')> | undefined;
const loadEngine = () => (engineModule ??= import('./engine'));
const preloading = isMainThread && process.argv[2] === '--friend-pi-preload';
let closing = false;
if (isMainThread) process.umask(0o077);
const send = (event: FromWorker) => {
  if (process.connected) process.send?.(event);
};

type Fork = Extract<ToWorker, { type: 'fork' }>;
// Pi branch serialization is synchronous. A dedicated thread receives only paths and committed ids.
function branch(source: ForkSource, cmd: Fork) {
  let finished = false;
  const reply = (event: FromWorker) => {
    if (finished) return;
    finished = true;
    send(event);
  };
  const failed = () => reply({ type: 'ack', id: cmd.id, status: 'rejected', error: '分支复制失败' });
  try {
    const entry = new URL(import.meta.url);
    // Threads share the process CWD. File publication can temporarily pin it to a
    // project directory while this thread loads. Resolve source tooling from Friend.
    const execArgv = entry.pathname.endsWith('.ts') ? ['--import', import.meta.resolve('tsx')] : undefined;
    const thread = new Worker(entry, { workerData: { source, cmd }, execArgv });
    thread.once('message', (event: FromWorker) => {
      if ((event?.type === 'forked' || (event?.type === 'ack' && event.status === 'rejected')) && event.id === cmd.id)
        reply(event);
      else failed();
    });
    thread.once('error', failed);
    thread.once('exit', failed);
  } catch {
    failed();
  }
}

async function copy({ source, cmd }: { source: ForkSource; cmd: Fork }) {
  const { forkTranscript } = await import('./engine-session');
  const result = forkTranscript(source, cmd.targetDir, cmd.entryId, cmd.beforeUser);
  parentPort!.postMessage({
    type: 'forked',
    id: cmd.id,
    file: result.getSessionFile()!,
    piSessionId: result.getSessionId(),
  });
}

async function handle(cmd: ToWorker) {
  if (closing) return;
  if (cmd.type === 'init') {
    if (engine) throw new Error('会话已初始化');
    if (
      preloading &&
      (process.cwd() !== cmd.workspace ||
        process.env.PI_CODING_AGENT_DIR !== cmd.dataDir ||
        process.env.PI_CODING_AGENT_SESSION_DIR !== cmd.dataDir)
    )
      throw new Error('预加载的会话目录不匹配');
    process.env.PI_OFFLINE = '1';
    process.env.PI_CODING_AGENT_DIR = cmd.dataDir;
    process.env.PI_CODING_AGENT_SESSION_DIR = cmd.dataDir;
    engine = loadEngine().then(({ PiEngine }) => PiEngine.open(cmd, send));
    await engine;
    return;
  }
  if (cmd.type === 'close') {
    closing = true;
    // A disconnected host cannot reap a tool that ignores cancellation.
    setTimeout(() => process.exit(1), 4000).unref();
  }
  if (engine) await (await engine).handle(cmd, branch);
  else if (!closing) throw new Error('会话尚未初始化');
  if (closing && cmd.type === 'close') process.exit(0);
}

function receive(cmd: ToWorker) {
  void handle(cmd).catch(() => {
    // Do not forward arbitrary provider exception bodies, stacks or initialization data.
    closing = true;
    if (!process.connected) process.exit(1);
    process.send?.({ type: 'fatal', error: 'Pi 会话异常，请检查模型配置、工作区和会话文件' }, () =>
      process.exit(1),
    );
  });
}
if (isMainThread) {
  process.on('message', receive);
  process.on('disconnect', () => receive({ type: 'close' }));
  if (!process.connected) receive({ type: 'close' });
  else if (preloading) {
    // Cache module loading in this session's process only. Init still controls all session state.
    if (
      process.env.PI_OFFLINE !== '1' ||
      !process.env.PI_CODING_AGENT_DIR ||
      !process.env.PI_CODING_AGENT_SESSION_DIR
    )
      process.exit(1);
    // Warm the primary protocol module in parallel; a load failure never blocks init.
    void import('@earendil-works/pi-ai/api/openai-completions').catch(() => {});
    // As before, preload the HTTP stack without receiving any session or proxy settings.
    // Otherwise a proxied first request would load it synchronously after the user sends.
    void import('undici').catch(() => {});
    void loadEngine().catch(() => {
      if (!engine) process.exit(1);
    });
  }
} else if (workerData.voiceIntent) {
  // A single model request, with no session, local tools or transcript access.
  void import('./voice-model')
    .then(({ runVoiceModel }) => runVoiceModel(parentPort!, workerData.voiceIntent))
    .catch(() => parentPort!.postMessage({ type: 'error' }));
} else if (workerData.secretary) {
  void import('./secretary-analysis')
    .then(({analyzeInbox})=>analyzeInbox(workerData.input,workerData.config))
    .then(advice=>parentPort!.postMessage({advice}),()=>parentPort!.postMessage({error:true}));
} else if (workerData.doroBrief) {
  void import('./doro-brief-model')
    .then(({summarizeDay})=>summarizeDay(workerData.input,workerData.config))
    .then(text=>parentPort!.postMessage({text}),()=>parentPort!.postMessage({error:true}));
} else if (workerData.textMemory) {
  // Text memory extraction: model only, no session, tools or transcript access.
  void import('./text-memory-model')
    .then(({ extractNotes }) => extractNotes(workerData.input, workerData.config))
    .then(
      (notes) => parentPort!.postMessage({ notes }),
      () => parentPort!.postMessage({ error: true }),
    );
} else if (workerData.skillTrial) {
  void import('./skill-trial-model')
    .then(({ runSkillTrial }) => runSkillTrial(workerData.skillTrial, workerData.config))
    .then(text => parentPort!.postMessage({ text }), () => parentPort!.postMessage({ error: true }));
} else if (workerData.suggestions) {
  void import('./suggestion-model')
    .then(({ generateSuggestions }) => generateSuggestions(workerData.input, workerData.config))
    .then(
      (data) => parentPort!.postMessage(data),
      () => parentPort!.postMessage({}),
    );
} else if (workerData.handoff) {
  // Model-only work has no session manager, tools or source transcript access.
  void import('./handoff-model')
    .then(({ generateHandoff }) => generateHandoff(workerData.input, workerData.config))
    .then(
      (text) => parentPort!.postMessage({ text }),
      () => parentPort!.postMessage({ error: '生成交接草稿失败，请检查模型连接后重试' }),
    );
} else if (workerData.companion) {
  void import('./companion-work-worker').then(
    ({ runCompanionWorker }) => runCompanionWorker(parentPort!, workerData.companion),
    () => parentPort!.postMessage({ type: 'error' }),
  );
} else {
  void copy(workerData).catch(() =>
    parentPort!.postMessage({
      type: 'ack',
      id: workerData.cmd.id,
      status: 'rejected',
      error: workerData.cmd.beforeUser
        ? '无法安全复制编辑分支，请检查原会话历史'
        : '请从已保存的用户消息或完整助手回复创建分支',
    }),
  );
}
