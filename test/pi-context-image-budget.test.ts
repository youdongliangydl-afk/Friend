import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssistantMessage, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai';
import { SessionManager, type SessionMessageEntry } from '@earendil-works/pi-coding-agent';
import { displayMessage } from '../src/pi/engine-history';
import { contextImageMediaUsage, conversationImageMediaUsage } from '../src/pi/image-budget';
import { PiEngine } from '../src/pi/engine';
import type { FromWorker } from '../src/pi/wire';

// "QUJD" is "ABC" (3 bytes); "YWJjZA==" is "abcd" (4 bytes).
const IMAGE_A = 'QUJD';
const IMAGE_B = 'YWJjZA==';
const AT = 1_700_000_000_000;

const emptyUsage: AssistantMessage['usage'] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function userText(text: string, timestamp = AT): UserMessage {
  return { role: 'user', content: text, timestamp };
}

function userWithImages(text: string, images: string[], timestamp = AT): UserMessage {
  return {
    role: 'user',
    content: [
      { type: 'text', text },
      ...images.map((data) => ({ type: 'image' as const, data, mimeType: 'image/png' })),
    ],
    timestamp,
  };
}

function assistantText(text: string, timestamp = AT): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'openai-completions',
    provider: 'fixture',
    model: 'fixture-model',
    usage: emptyUsage,
    stopReason: 'stop',
    timestamp,
  };
}

function toolResultWithImage(data: string, timestamp = AT): ToolResultMessage {
  return {
    role: 'toolResult',
    toolCallId: 'call-1',
    toolName: 'read_image',
    content: [
      { type: 'text', text: 'screenshot' },
      { type: 'image', data, mimeType: 'image/png' },
    ],
    isError: false,
    timestamp,
  };
}

test('contextImageMediaUsage counts raw user and tool-result image blocks, and the SessionManager projection agrees', () => {
  const messages = [
    userWithImages('look at these', [IMAGE_A]),
    assistantText('seen'),
    toolResultWithImage(IMAGE_B),
    userText('plain text'),
  ];
  assert.deepEqual(contextImageMediaUsage(messages), { count: 2, bytes: 7, overBudget: false });
  assert.deepEqual(contextImageMediaUsage(messages, 6), { count: 2, bytes: 7, overBudget: true });
  assert.deepEqual(contextImageMediaUsage(messages, 7), { count: 2, bytes: 7, overBudget: false });

  const manager = SessionManager.inMemory(process.cwd());
  for (const message of messages) manager.appendMessage(message);
  const projected = manager.buildSessionProjection().messages;
  assert.equal(projected.length, messages.length);
  assert.deepEqual(projected.map((message) => message.role), ['user', 'assistant', 'toolResult', 'user']);
  assert.deepEqual(contextImageMediaUsage(projected), contextImageMediaUsage(messages));
  assert.deepEqual(contextImageMediaUsage(projected), { count: 2, bytes: 7, overBudget: false });
});

test('the SessionManager projection drops summarized user and tool-result images while the visible history keeps them', () => {
  const manager = SessionManager.inMemory(process.cwd());
  const text = 'show me the picture';
  const oldUser = userWithImages(text, [IMAGE_A]);
  // The desktop view marks image materials through forestMaterials; without it the UI
  // Message type has no image, and the legacy all-history count would be zero for the
  // wrong reason.
  Object.assign(oldUser, {
    forestMaterials: {
      length: text.length,
      files: [{ name: 'picture.png', start: 0, size: 0, image: 0 }],
    },
  });
  manager.appendMessage(oldUser);
  manager.appendMessage(assistantText('seen'));
  manager.appendMessage(toolResultWithImage(IMAGE_B));
  assert.deepEqual(contextImageMediaUsage(manager.buildSessionProjection().messages), {
    count: 2,
    bytes: 7,
    overBudget: false,
  });

  const kept = manager.appendMessage(userText('later text only'));
  manager.appendMessage(assistantText('later reply'));
  const compactionId = manager.appendCompaction('summary of the earlier turns', kept, 200);
  const compaction = manager.getBranch().at(-1);
  assert.equal(compaction?.id, compactionId);
  assert.equal(compaction?.type, 'compaction');
  const projected = manager.buildSessionProjection().messages;
  assert.deepEqual(projected.map((message) => message.role), ['compactionSummary', 'user', 'assistant']);
  assert.deepEqual(contextImageMediaUsage(projected), { count: 0, bytes: 0, overBudget: false });

  // The raw branch still contains both image messages and the visible UI history still
  // shows the user image. The context number comes from the projection, not that list.
  const history = manager
    .getBranch()
    .filter((entry): entry is SessionMessageEntry => entry.type === 'message')
    .flatMap((entry) => displayMessage(entry) ?? []);
  assert.equal(history.flatMap((message) => message.materials ?? []).filter((material) => material.image).length, 1);
  assert.deepEqual(conversationImageMediaUsage(history), { count: 1, bytes: 3, overBudget: false });
  assert.equal(
    (manager.buildSessionProjection().messages as unknown[]).some((message) => {
      const content = (message as { content?: unknown }).content;
      return (
        Array.isArray(content) &&
        content.some((block) => (block as { type?: string } | undefined)?.type === 'image')
      );
    }),
    false,
  );
});

test('compaction keeps only images inside the retained range and retain-none clears them all', () => {
  const manager = SessionManager.inMemory(process.cwd());
  manager.appendMessage(userWithImages('old image', [IMAGE_A]));
  manager.appendMessage(assistantText('old reply'));
  const kept = manager.appendMessage(userWithImages('kept image', [IMAGE_B]));
  const keptAssistant = manager.appendMessage(assistantText('kept reply'));
  manager.appendCompaction('summary', kept, 100);

  assert.deepEqual(contextImageMediaUsage(manager.buildSessionProjection().messages), {
    count: 1,
    bytes: 4,
    overBudget: false,
  });
  const projected = manager.buildSessionProjection().messages;
  assert.equal(projected.length, 3);
  assert.equal(projected[1].role, 'user');
  assert.deepEqual(projected[1].content, [
    { type: 'text', text: 'kept image' },
    { type: 'image', data: IMAGE_B, mimeType: 'image/png' },
  ]);

  // A null firstKeptEntryId means "retain nothing": appendCompaction stores its own ID
  // as the boundary, so only the new summary remains in the model context.
  manager.appendCompaction('summary with nothing kept', null, 80);
  const retainedNone = manager.buildSessionProjection().messages;
  assert.deepEqual(retainedNone.map((message) => message.role), ['compactionSummary']);
  assert.deepEqual(contextImageMediaUsage(retainedNone), { count: 0, bytes: 0, overBudget: false });
  // The earlier entries are still in the branch; the context boundary is what changed.
  assert.ok(manager.getBranch().some((entry) => entry.id === keptAssistant));
});

type RefreshableEngine = {
  session: {
    sessionManager: SessionManager;
    getContextUsage: () => { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
  };
  emit: (event: FromWorker) => void;
  refreshContext: () => void;
};

function refreshContext(manager: SessionManager): Extract<FromWorker, { type: 'context' }>[] {
  const events: FromWorker[] = [];
  // The worker owns the AgentSession. For this unit test only refreshContext's input
  // (the real SessionManager projection) and its context event are needed, so use the
  // prototype without opening a model connection.
  const engine = Object.create(PiEngine.prototype) as RefreshableEngine;
  engine.session = {
    sessionManager: manager,
    getContextUsage: () => ({ tokens: 12, contextWindow: 100, percent: 12 }),
  };
  engine.emit = (event) => events.push(event);
  engine.refreshContext();
  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event.type, 'context');
  if (event.type !== 'context') throw new Error('expected a context event');
  return [event];
}

test('engine.refreshContext publishes context usage.images from the post-compaction projection', () => {
  const manager = SessionManager.inMemory(process.cwd());
  manager.appendMessage(userWithImages('image', [IMAGE_A]));
  manager.appendMessage(assistantText('ok'));
  const [before] = refreshContext(manager);
  assert.deepEqual(before.usage, {
    tokens: 12,
    contextWindow: 100,
    percent: 12,
    images: { count: 1, bytes: 3 },
  });

  const kept = manager.appendMessage(userText('later'));
  manager.appendCompaction('summary', kept, 50);
  const [after] = refreshContext(manager);
  const { compaction, ...usage } = after.usage!;
  assert.deepEqual(usage, {
    tokens: 12,
    contextWindow: 100,
    percent: 12,
    images: { count: 0, bytes: 0 },
  });
  // A compaction without a forest-compaction marker still exposes its summary and timestamp,
  // and the auto-compaction reason stays absent instead of being guessed.
  assert.equal(compaction?.summary, 'summary');
  assert.equal(typeof compaction?.at, 'number');
  assert.equal(compaction?.reason, undefined);
  assert.ok(after.metrics, 'context updates keep the session metrics alongside the image projection');
});
