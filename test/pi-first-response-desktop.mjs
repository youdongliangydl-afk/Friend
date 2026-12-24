// Fresh application + session, then another turn in that same session. Loopback SSE only.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fixture, isolatedApp, deferred, repo, lastUser, eventually } from './pi-desktop-fixture.mjs';

const paused = process.argv.includes('--compose');
const exe = process.argv.slice(2).find((arg) => !arg.startsWith('--')),
  out = resolve(
    process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright',
    paused ? 'compose-response' : 'first-response',
  );
mkdirSync(out, { recursive: true });
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const proof = {
  preparationMs: paused ? 3000 : 0,
  passed: false,
  sourceSha256: JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8')).sourceSha256,
  packaged: !!exe,
  errors: [],
  checks: [],
  samples: [],
  screenshots: [],
};
const tasks = ['核对读书会安排。', '第二次确认。'];
class SanitizedFailure extends Error {
  constructor(code, detail = {}) {
    super('脱敏测量失败 ' + code + ' ' + JSON.stringify(detail));
    this.name = 'SanitizedFailure';
    this.code = code;
  }
}
function sanitizeError(error, context) {
  if (error instanceof SanitizedFailure) return error;
  if (error instanceof assert.AssertionError) {
    return new SanitizedFailure('assertion', { ...context, operator: error.operator });
  }
  return new SanitizedFailure('runtime', {
    ...context,
    name: String(error?.name ?? 'Error'),
    messageLength: String(error?.message ?? '').length,
  });
}
function withFailure(promise, failure) {
  return Promise.race([
    promise,
    failure.promise.then((error) => {
      throw error;
    }),
  ]);
}
async function measuredBatch(n, round) {
  const clients = [];
  const jobs = [];
  const failures = [];
  const barrier = deferred();
  let ready = 0;
  try {
    for (let i = 0; i < n; i++) {
      const gates = tasks.map(() => deferred());
      const failure = deferred();
      const entry = { gates, failure, failureError: null, service: null, client: null };
      const service = await fixture((body, index) => {
        const expected = tasks[index];
        const actual = lastUser(body);
        if (actual !== expected) {
          const error = new SanitizedFailure('fixture-user-text-mismatch', {
            index: Number.isInteger(index) ? index : -1,
            expectedLength: expected?.length ?? 0,
            actualLength: actual?.length ?? 0,
            matchesExpected: false,
          });
          entry.failureError ??= error;
          failure.resolve(error);
          throw error;
        }
        return {
          prefix: '收到第' + (index + 1) + '次请求',
          content: '，核对完成。',
          hold: gates[index].promise,
        };
      });
      const client = await isolatedApp(service, exe);
      entry.service = service;
      entry.client = client;
      clients.push(entry);
    }
    for (const [i, entry] of clients.entries())
      jobs.push(
        (async () => {
          const { service, client, gates, failure } = entry;
          let arrived = false;
          let turn = 0;
          const arrive = () => {
            if (arrived) return;
            arrived = true;
            if (++ready === n) barrier.resolve();
          };
          try {
            const launched = Date.now();
            const { page, launchMarks } = await client.launch();
            const windowAt = Date.now();
            page.on('pageerror', (e) =>
              proof.errors.push(
                'pageerror:' + String(e?.name ?? 'Error') + ':len=' + String(e?.message ?? '').length,
              ),
            );
            const input = page.getByRole('textbox', { name: '输入消息', exact: true });
            await input.waitFor();
            const inputAt = Date.now();
            const { electronReadyAt, firstWindowAt, profileCheckedAt } = launchMarks;
            assert.ok(
              launched <= electronReadyAt &&
                electronReadyAt <= firstWindowAt &&
                firstWindowAt <= profileCheckedAt &&
                profileCheckedAt <= inputAt,
              '启动计时必须非递减且不超过输入框就绪时间',
            );
            const sample = {
              round,
              concurrency: n,
              client: i,
              // 保留原字段：实际包含 electron 握手、firstWindow 及核验隔离 profile 的耗时。
              launchToWindowMs: windowAt - launched,
              launchToElectronMs: electronReadyAt - launched,
              launchToFirstWindowMs: firstWindowAt - launched,
              launchToProfileMs: profileCheckedAt - launched,
              launchToInputMs: inputAt - launched,
              inputWaitMs: inputAt - windowAt,
              turns: [],
              diagnostics: [],
            };
            proof.samples.push(sample);
            assert.equal(service.requests.length, 0, 'before any input');
            arrive();
            await barrier.promise;
            for (const [j, question] of tasks.entries()) {
              turn = j;
              const prefix = '收到第' + (j + 1) + '次请求';
              let collected = false;
              const collect = async () => {
                if (collected) return;
                collected = true;
                try {
                  const inputState = await input.evaluate((el, expected) => {
                    const events = Array.isArray(globalThis.friendInputEvents)
                      ? globalThis.friendInputEvents
                      : [];
                    const value =
                      typeof el.value === 'string'
                        ? el.value
                        : typeof el.textContent === 'string'
                          ? el.textContent
                          : '';
                    return {
                      length: value.length,
                      matchesExpected: value === expected,
                      editable:
                        !el.readOnly &&
                        !el.disabled &&
                        (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'INPUT'),
                      focused: document.activeElement === el,
                      windowFocused: document.hasFocus(),
                      isComposing: events.at(-1)?.composing ?? false,
                      events: events.slice(-16),
                    };
                  }, question);
                  const pageState = await page.evaluate(async () => {
                    const marks = globalThis.friendResponseMarks ?? {};
                    const snapshot = await window.friendPi.snapshot();
                    const chat = snapshot.sessions.find((s) => s.kind === 'chat');
                    let queueLength = null;
                    if (chat) {
                      try {
                        queueLength = (await window.friendPi.view(chat.id)).queue?.length ?? 0;
                      } catch {
                        queueLength = null;
                      }
                    }
                    return { marks, sessionStatus: chat?.status ?? null, queueLength };
                  });
                  sample.diagnostics.push({
                    turn: j,
                    serverMatches: service.requests.map((request, k) => lastUser(request.body) === tasks[k]),
                    errors: service.errors.length,
                    marks: pageState.marks,
                    input: inputState,
                    sessionStatus: pageState.sessionStatus,
                    queueLength: pageState.queueLength,
                  });
                } catch {
                  sample.diagnostics.push({ turn: j, unavailable: true });
                }
                gates[j].resolve();
              };
              try {
                if (entry.failureError) throw entry.failureError;
                if (paused && j === 0) await delay(proof.preparationMs);
                await page.evaluate((expected) => {
                  globalThis.friendInputEvents = [];
                  globalThis.friendInputExpected = expected;
                  globalThis.friendResponseMarks = null;
                  if (globalThis.friendInputListening) return;
                  globalThis.friendInputListening = true;
                  const record = (event) => {
                    const target = event.target;
                    if (!(target instanceof HTMLTextAreaElement)) return;
                    const value = typeof target?.value === 'string' ? target.value : '';
                    globalThis.friendInputEvents.push({
                      at: Date.now(),
                      category: event.type,
                      length: value.length,
                      matchesExpected: value === globalThis.friendInputExpected,
                      enter: event.type === 'keydown' && event.key === 'Enter',
                      composing: !!event.isComposing,
                      focused: document.activeElement === target,
                      windowFocused: document.hasFocus(),
                    });
                    if (globalThis.friendInputEvents.length > 200) globalThis.friendInputEvents.shift();
                  };
                  for (const type of [
                    'keydown',
                    'keyup',
                    'input',
                    'beforeinput',
                    'compositionstart',
                    'compositionend',
                  ])
                    document.addEventListener(type, record, true);
                }, question);
                await input.fill(question);
                const readyState = await input.evaluate((el, expected) => {
                  const value =
                    typeof el.value === 'string'
                      ? el.value
                      : typeof el.textContent === 'string'
                        ? el.textContent
                        : '';
                  return {
                    matches: value === expected,
                    editable:
                      !el.readOnly &&
                      !el.disabled &&
                      (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'INPUT'),
                  };
                }, question);
                if (!readyState.matches || !readyState.editable)
                  throw new SanitizedFailure('input-not-ready', {
                    turn: j,
                    matchesExpected: readyState.matches,
                    editable: readyState.editable,
                  });
                await page.evaluate(
                  ({ prefix, question }) => {
                    globalThis.friendResponseStates = [];
                    // Exclude user messages from earlier turns in this session before observing a turn.
                    const priorUsers = new Set(
                      document.querySelectorAll('.pi-ordinary-chat .pi-message-user'),
                    );
                    const marks = {
                      userVisibleAt: null,
                      startingAt: null,
                      runningAt: null,
                      streamAt: null,
                      textAt: null,
                    };
                    globalThis.friendResponseMarks = marks;
                    const start = Date.now();
                    globalThis.friendResponseStart = start;
                    const sample = () => {
                      const at = Date.now();
                      const chat = document.querySelector('.pi-ordinary-chat');
                      const status = chat?.querySelector('.pi-session-status');
                      const state = status?.className?.split(' ').at(-1);
                      const streamingNodes = chat
                        ? Array.from(chat.querySelectorAll('.pi-message-assistant.is-streaming'))
                        : [];
                      const streaming = streamingNodes.length > 0;
                      const key = String(state) + (streaming ? '-stream' : '');
                      if (globalThis.friendResponseStates.at(-1)?.state !== key)
                        globalThis.friendResponseStates.push({ state: key, ms: at - start });
                      if (marks.userVisibleAt === null && chat) {
                        for (const node of chat.querySelectorAll('.pi-message-user')) {
                          if (!priorUsers.has(node) && (node.textContent ?? '').includes(question)) {
                            marks.userVisibleAt = at;
                            break;
                          }
                        }
                      }
                      if (marks.startingAt === null && status?.classList.contains('starting'))
                        marks.startingAt = at;
                      if (marks.runningAt === null && status?.classList.contains('running'))
                        marks.runningAt = at;
                      if (marks.streamAt === null && streaming) marks.streamAt = at;
                      if (marks.textAt === null && prefix) {
                        for (const node of streamingNodes) {
                          if ((node.textContent ?? '').includes(prefix)) {
                            marks.textAt = at;
                            break;
                          }
                        }
                      }
                    };
                    globalThis.friendObserver = new MutationObserver(sample);
                    globalThis.friendObserver.observe(document.body, {
                      childList: true,
                      subtree: true,
                      attributes: true,
                      attributeFilter: ['class'],
                    });
                    sample();
                  },
                  { prefix, question },
                );
                const sent = Date.now();
                await input.press('Enter');
                try {
                  await withFailure(
                    page
                      .locator('.pi-message-assistant.is-streaming')
                      .filter({ hasText: prefix })
                      .waitFor({ timeout: 30000 }),
                    failure,
                  );
                  const visible = Date.now();
                  const { phases, marks } = await page.evaluate(() => {
                    globalThis.friendObserver.disconnect();
                    return {
                      phases: globalThis.friendResponseStates,
                      marks: globalThis.friendResponseMarks ?? {},
                    };
                  });
                  const received = service.requests[j]?.receivedAt;
                  assert.ok(received >= sent && visible >= received);
                  const sinceSent = (at) => (typeof at === 'number' ? at - sent : null);
                  sample.turns.push({
                    inputToModelMs: received - sent,
                    modelToScreenMs: visible - received,
                    inputToScreenMs: visible - sent,
                    over12Seconds: visible - sent > 12000,
                    userVisibleMs: sinceSent(marks.userVisibleAt),
                    startingMs: sinceSent(marks.startingAt),
                    runningMs: sinceSent(marks.runningAt),
                    firstStreamMs: sinceSent(marks.streamAt),
                    firstTextDomMs: sinceSent(marks.textAt),
                    phases,
                  });
                  if (n === 1 && j === 0 && round === 1) {
                    await page.screenshot({
                      path: join(out, '01-reply.png'),
                      scale: 'css',
                      animations: 'disabled',
                    });
                    proof.screenshots.push('01-reply.png');
                  }
                } finally {
                  await collect();
                  await page.evaluate(() => globalThis.friendObserver?.disconnect?.()).catch(() => {});
                }
                await withFailure(
                  page
                    .locator('.pi-message-assistant:not(.is-streaming)')
                    .filter({ hasText: prefix + '，核对完成。' })
                    .waitFor(),
                  failure,
                );
                await withFailure(
                  eventually(
                    async () =>
                      await page.evaluate(
                        async () =>
                          (await window.friendPi.snapshot()).sessions.find((s) => s.kind === 'chat')
                            ?.status === 'idle',
                      ),
                    '等待空闲',
                  ),
                  failure,
                );
              } finally {
                await collect();
              }
            }
            assert.equal(service.requests.length, 2);
            assert.deepEqual(service.errors, []);
            assert.deepEqual(service.blocked, []);
            console.log(n, i, sample.launchToInputMs, ...sample.turns.map((t) => t.inputToScreenMs));
          } catch (error) {
            const sanitized = sanitizeError(error, { client: i, turn });
            failure.resolve(sanitized);
            failures.push(sanitized);
          } finally {
            for (const gate of gates) gate.resolve();
            arrive();
          }
        })(),
      );
    await Promise.allSettled(jobs);
    if (failures.length) throw failures[0];
  } finally {
    barrier.resolve();
    await Promise.allSettled(jobs);
    await Promise.all(
      clients.map(async ({ client, service }) => {
        await client.close();
        await service.close();
      }),
    );
  }
}
try {
  for (let round = 1; round <= (paused ? 4 : 2); round++) {
    await measuredBatch(1, round);
    if (!paused) await measuredBatch(4, round);
  }
  const median = (rows) => {
    const sorted = rows.slice().sort((a, b) => a - b);
    const m = sorted.length / 2;
    return (sorted[Math.ceil(m) - 1] + sorted[Math.floor(m)]) / 2;
  };
  const stat = (rows) => {
    const values = rows.filter((value) => Number.isFinite(value));
    return values.length ? median(values) : null;
  };
  proof.summary = (paused ? [1] : [1, 4]).map((concurrency) => {
    const samples = proof.samples.filter((s) => s.concurrency === concurrency);
    return {
      concurrency,
      count: samples.length,
      launchMs: median(samples.map((s) => s.launchToInputMs)),
      launchWindowMs: stat(samples.map((s) => s.launchToWindowMs)),
      inputWaitMs: stat(samples.map((s) => s.inputWaitMs)),
      firstMs: median(samples.map((s) => s.turns[0].inputToScreenMs)),
      secondMs: median(samples.map((s) => s.turns[1].inputToScreenMs)),
      toModelMs: median(samples.map((s) => s.turns[0].inputToModelMs)),
      userVisibleMs: stat(samples.map((s) => s.turns[0].userVisibleMs)),
      startingMs: stat(samples.map((s) => s.turns[0].startingMs)),
      runningMs: stat(samples.map((s) => s.turns[0].runningMs)),
      firstStreamMs: stat(samples.map((s) => s.turns[0].firstStreamMs)),
      firstTextDomMs: stat(samples.map((s) => s.turns[0].firstTextDomMs)),
      over12Seconds: samples.filter((s) => s.turns[0].over12Seconds).length,
    };
  });
  assert.equal(proof.samples.length, paused ? 4 : 10);
  assert.deepEqual(proof.errors, []);
  proof.checks.push(
    paused ? '输入框就绪后留三秒，四次独立启动' : '单客户端和四客户端同步首发各两轮',
    '每个独立会话各两条消息，核对模型收到的正文及客户端首段与完整回答',
  );
  proof.passed = true;
  console.log(proof.summary);
} catch (e) {
  proof.errors.push(String(e));
  throw e;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
}
