import assert from 'node:assert/strict';
import type { WebContents } from 'electron';
import { fillFormField, listFormFields } from '../src/pi/browser-form';

import { test } from 'node:test';
const URL = 'https://search.example.com/find';

type Rect = [number, number, number, number];

interface FieldSpec {
  type?: string;
  name?: string;
  id?: string;
  ariaLabel?: string;
  placeholder?: string;
  title?: string;
  autocomplete?: string;
  inputmode?: string;
  disabled?: boolean;
  readonly?: boolean;
  hidden?: boolean;
  ariaHidden?: boolean;
  labelFor?: string;
  wrapperLabel?: string;
  wrapperStyle?: { visibility?: string; opacity?: string };
  visibility?: string;
  display?: string;
  opacity?: string;
  bounds?: Rect;
  noLayout?: boolean;
  backendNodeId?: number;
  value?: string;
  extraAttrs?: Record<string, string>;
}

interface SnapshotSpec {
  url: string;
  fields: FieldSpec[];
  documentUrl?: string;
  documentBackendNodeId?: number;
}

function buildSnapshot(spec: SnapshotSpec) {
  const strings: string[] = [''];
  const idx = (value: string) => {
    const index = strings.length;
    strings.push(value);
    return index;
  };
  const nodeName: number[] = [idx('#document')];
  const nodeType: number[] = [9];
  const parentIndex: number[] = [-1];
  const backendNodeId: number[] = [spec.documentBackendNodeId ?? 1];
  const attributes: number[][] = [[]];
  const layoutNodeIndex: number[] = [];
  const layoutText: number[] = [];
  const layoutStyles: number[][] = [];
  const layoutBounds: number[][] = [];
  let nextBackend = 1000;

  const addNode = (name: string, parent: number, backend: number, attrs: Record<string, string> = {}) => {
    const node = nodeName.length;
    nodeName.push(idx(name));
    nodeType.push(1);
    parentIndex.push(parent);
    backendNodeId.push(backend);
    const pairs: number[] = [];
    for (const [key, value] of Object.entries(attrs)) pairs.push(idx(key), idx(value));
    attributes.push(pairs);
    return node;
  };
  const addLayout = (
    node: number,
    style: { visibility?: string; display?: string; opacity?: string; bounds?: Rect },
    text = '',
  ) => {
    layoutNodeIndex.push(node);
    layoutStyles.push([
      idx(style.visibility ?? 'visible'),
      idx(style.display ?? 'block'),
      idx(style.opacity ?? '1'),
    ]);
    layoutText.push(text ? idx(text) : 0);
    layoutBounds.push(style.bounds ?? [10, 10, 200, 30]);
  };
  const addLabel = (
    labelNode: number,
    text: string,
    style: { visibility?: string; display?: string; opacity?: string; bounds?: Rect },
  ) => {
    addLayout(labelNode, style, '');
    const textNode = addNode('#text', labelNode, nextBackend++);
    addLayout(textNode, style, text);
  };

  for (const field of spec.fields) {
    const inputStyle = {
      visibility: field.visibility ?? 'visible',
      display: field.display ?? 'block',
      opacity: field.opacity ?? '1',
      bounds: field.bounds ?? [10, 10, 200, 30],
    };
    const attrs: Record<string, string> = { type: field.type ?? 'text' };
    if (field.name !== undefined) attrs.name = field.name;
    if (field.id !== undefined) attrs.id = field.id;
    if (field.ariaLabel !== undefined) attrs['aria-label'] = field.ariaLabel;
    if (field.placeholder !== undefined) attrs.placeholder = field.placeholder;
    if (field.title !== undefined) attrs.title = field.title;
    if (field.autocomplete !== undefined) attrs.autocomplete = field.autocomplete;
    if (field.inputmode !== undefined) attrs.inputmode = field.inputmode;
    if (field.disabled) attrs.disabled = '';
    if (field.readonly) attrs.readonly = '';
    if (field.hidden) attrs.hidden = '';
    if (field.ariaHidden) attrs['aria-hidden'] = 'true';
    if (field.value !== undefined) attrs.value = field.value;
    Object.assign(attrs, field.extraAttrs ?? {});

    let parent = 0;
    if (field.wrapperLabel !== undefined) {
      const labelStyle = {
        visibility: field.wrapperStyle?.visibility ?? 'visible',
        display: 'block',
        opacity: field.wrapperStyle?.opacity ?? '1',
        bounds: field.bounds ?? [10, 10, 200, 30],
      };
      parent = addNode('LABEL', 0, nextBackend++);
      addLabel(parent, field.wrapperLabel, labelStyle);
    }
    const input = addNode('INPUT', parent, field.backendNodeId ?? nextBackend++, attrs);
    if (!field.noLayout) addLayout(input, inputStyle);

    if (field.labelFor !== undefined) {
      const label = addNode('LABEL', 0, nextBackend++, { for: field.id ?? '' });
      addLabel(label, field.labelFor, { bounds: field.bounds ?? [10, 40, 200, 20] });
    }
  }

  return {
    strings,
    documents: [
      {
        documentURL: idx(spec.documentUrl ?? spec.url),
        nodes: { nodeName, nodeType, parentIndex, backendNodeId, attributes },
        layout: {
          nodeIndex: layoutNodeIndex,
          text: layoutText,
          styles: layoutStyles,
          bounds: layoutBounds,
        },
      },
    ],
  };
}

interface MockOptions {
  javascript?: boolean;
  prefs?: { javascript?: boolean } | null;
  focused?: boolean;
  focusWorks?: boolean;
  loading?: boolean;
  destroyed?: boolean;
  attached?: boolean;
  url?: string;
  failCapture?: boolean;
  failSet?: boolean;
  ignoreSet?: boolean;
  loseFocusOnFocus?: boolean;
  changeUrlOnFocus?: string;
}

function createMock(spec: SnapshotSpec, options: MockOptions = {}) {
  const state = {
    snapshot: spec,
    url: options.url ?? spec.url,
    focused: options.focused ?? true,
    focusWorks: options.focusWorks ?? true,
    loading: options.loading ?? false,
    destroyed: options.destroyed ?? false,
    attached: options.attached ?? false,
    javascript: options.javascript ?? false,
    failCapture: options.failCapture ?? false,
    failSet: options.failSet ?? false,
    ignoreSet: options.ignoreSet ?? false,
    loseFocusOnFocus: options.loseFocusOnFocus ?? false,
    changeUrlOnFocus: options.changeUrlOnFocus,
  };
  const commands: { method: string; params: Record<string, unknown> }[] = [];
  const attachCalls: string[] = [];
  let detachCalls = 0;
  let executeJavaScriptCalls = 0;
  let focusCalls = 0;
  let attrsByNode = new Map<number, Map<string, string>>();
  const listeners = new Map<string, (() => void)[]>();
  let backendToNode = new Map<number, number>();

  const flattenAttrs = (data: ReturnType<typeof buildSnapshot>, nodeIndex: number) => {
    const document = data.documents[0]!;
    const pairs = document.nodes.attributes[nodeIndex] ?? [];
    const map = new Map<string, string>();
    for (let i = 0; i + 1 < pairs.length; i += 2) {
      const key = data.strings[pairs[i] ?? -1] ?? '';
      const value = data.strings[pairs[i + 1] ?? -1] ?? '';
      map.set(key.toLowerCase(), value);
    }
    return map;
  };
  const indexSnapshot = () => {
    const data = buildSnapshot(state.snapshot);
    attrsByNode = new Map();
    backendToNode = new Map();
    const nodes = data.documents[0]!.nodes;
    for (let i = 0; i < nodes.backendNodeId.length; i++) {
      const backend = nodes.backendNodeId[i];
      if (!backend) continue;
      backendToNode.set(backend, backend);
      attrsByNode.set(backend, flattenAttrs(data, i));
    }
    return data;
  };
  indexSnapshot();

  const debuggerApi = {
    isAttached: () => state.attached,
    attach: (version: string) => {
      if (state.attached) throw new Error('already attached');
      state.attached = true;
      attachCalls.push(version);
    },
    detach: () => {
      if (!state.attached) throw new Error('not attached');
      state.attached = false;
      detachCalls++;
    },
    sendCommand: async (method: string, params: Record<string, unknown> = {}) => {
      commands.push({ method, params });
      switch (method) {
        case 'DOMSnapshot.captureSnapshot':
          if (state.failCapture) throw new Error('capture failed');
          return indexSnapshot();
        case 'DOM.enable':
          return {};
        case 'DOM.getDocument':
          return { root: { nodeId: 1, backendNodeId: 1, nodeType: 9, nodeName: '#document' } };
        case 'DOM.pushNodesByBackendIdsToFrontend':
          return {
            nodeIds: (params.backendNodeIds as number[]).map((id) => backendToNode.get(id) ?? 0),
          };
        case 'DOM.focus':
          if (state.loseFocusOnFocus) state.focused = false;
          if (state.changeUrlOnFocus) state.url = state.changeUrlOnFocus;
          return {};
        case 'DOM.getAttributes': {
          const attrs = attrsByNode.get(params.nodeId as number);
          if (!attrs) throw new Error('No node');
          const pairs: string[] = [];
          for (const [key, value] of attrs) pairs.push(key, value);
          return { attributes: pairs };
        }
        case 'DOM.setAttributeValue': {
          if (state.failSet) throw new Error('set failed');
          if (!state.ignoreSet) {
            const attrs = attrsByNode.get(params.nodeId as number);
            if (!attrs) throw new Error('No node');
            attrs.set(String(params.name).toLowerCase(), String(params.value));
          }
          return {};
        }
        default:
          throw new Error(`Unexpected command ${method}`);
      }
    },
  };

  const contents = {
    debugger: debuggerApi,
    getURL: () => state.url,
    getLastWebPreferences: () =>
      options.prefs !== undefined ? options.prefs : { javascript: state.javascript },
    isDestroyed: () => state.destroyed,
    isLoading: () => state.loading,
    isFocused: () => state.focused,
    focus: () => {
      focusCalls++;
      if (state.focusWorks) state.focused = true;
    },
    mainFrame: {
      get url() {
        return state.url;
      },
    },
    executeJavaScript: () => {
      executeJavaScriptCalls++;
      throw new Error('executeJavaScript is forbidden');
    },
    on: (event: string, listener: () => void) => {
      const entries = listeners.get(event) ?? [];
      entries.push(listener);
      listeners.set(event, entries);
    },
  };

  return {
    contents: contents as unknown as WebContents,
    state,
    commands,
    attachCalls,
    get detachCalls() {
      return detachCalls;
    },
    get focusCalls() {
      return focusCalls;
    },
    get executeJavaScriptCalls() {
      return executeJavaScriptCalls;
    },
    setSnapshot: (next: SnapshotSpec) => {
      state.snapshot = next;
    },
    clearCommands: () => {
      commands.length = 0;
    },
    emit: (event: string) => {
      for (const listener of listeners.get(event) ?? []) listener();
    },
    attr: (backend: number, name: string) => attrsByNode.get(backend)?.get(name),
  };
}

async function rejects(promise: Promise<unknown>, pattern: RegExp): Promise<Error> {
  let error: unknown;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof Error, 'expected the operation to reject');
  assert.match(error.message, pattern);
  return error;
}

const safeSpec: SnapshotSpec = {
  url: URL,
  fields: [
    {
      type: 'search',
      name: 'q',
      id: 'search',
      ariaLabel: '搜索',
      backendNodeId: 101,
      value: 'existing-secret',
    },
    {
      type: 'text',
      name: 'subject',
      id: 'subject-input',
      labelFor: '主题',
      autocomplete: 'off',
      backendNodeId: 102,
    },
    { type: 'text', name: 'comment', wrapperLabel: '留言', backendNodeId: 103, title: '' },
    { type: 'text', name: 'topic', id: 'topic', placeholder: '主题', backendNodeId: 104 },
  ],
};

const unsafeSpec: SnapshotSpec = {
  url: URL,
  fields: [
    { type: 'search', name: 'q', ariaLabel: '搜索', hidden: true },
    { type: 'search', name: 'q', ariaLabel: '搜索', noLayout: true },
    { type: 'search', name: 'q', ariaLabel: '搜索', visibility: 'hidden' },
    { type: 'search', name: 'q', ariaLabel: '搜索', opacity: '0' },
    { type: 'search', name: 'q', ariaLabel: '搜索', bounds: [0, 0, 0, 20] },
    {
      type: 'search',
      name: 'q',
      ariaLabel: '搜索',
      wrapperLabel: '搜索',
      wrapperStyle: { opacity: '0' },
    },
    { type: 'password', name: 'password', ariaLabel: '密码' },
    { type: 'text', name: 'email', ariaLabel: '邮箱' },
    { type: 'text', name: 'name', ariaLabel: '姓名' },
    { type: 'text', name: 'phone', ariaLabel: '电话' },
    { type: 'text', name: 'address', ariaLabel: '地址' },
    { type: 'text', name: 'cardnumber', ariaLabel: '卡号' },
    { type: 'text', name: 'q', ariaLabel: '搜索邮箱' },
    { type: 'text', name: 'q', ariaLabel: 'Search email' },
    { type: 'search', name: 'q', ariaLabel: '搜索', autocomplete: 'email' },
    { type: 'search', name: 'q', ariaLabel: '搜索', autocomplete: 'on' },
    { type: 'search', name: 'q', ariaLabel: '搜索', inputmode: 'email' },
    { type: 'search', name: 'q', ariaLabel: '搜索', disabled: true },
    { type: 'search', name: 'q', ariaLabel: '搜索', readonly: true },
    { type: 'search', name: 'q', ariaLabel: '搜索', ariaHidden: true },
    { type: 'search', name: 'q', ariaLabel: '搜索', extraAttrs: { 'aria-disabled': 'true' } },
    { type: 'search', name: 'q', ariaLabel: '搜\u202E索' },
    { type: 'number', name: 'q', ariaLabel: '搜索' },
    { type: 'text', name: 'q' },
    { type: 'text', name: 'q', ariaLabel: '' },
    { type: 'text', name: 'q', id: 'email', ariaLabel: '搜索' },
  ],
};

test('lists only safe visible text and search fields without exposing values', async () => {
  const mock = createMock(safeSpec);
  const fields = await listFormFields(mock.contents, URL);

  assert.equal(fields.length, 4);
  assert.deepEqual(
    fields.map((field) => field.kind),
    ['search', 'text', 'text', 'text'],
  );
  assert.deepEqual(
    fields.map((field) => field.label),
    ['搜索', '主题', '留言', '主题'],
  );
  assert.equal(new Set(fields.map((field) => field.id)).size, 4);
  for (const field of fields) {
    assert.deepEqual(Object.keys(field).sort(), ['id', 'kind', 'label']);
    assert.match(field.id, /^form_[0-9a-f]{24}$/);
  }
  const serialized = JSON.stringify(fields);
  assert.equal(serialized.includes('existing-secret'), false);
  assert.equal(serialized.includes('value'), false);
  assert.equal(mock.state.attached, false);
  assert.deepEqual(mock.attachCalls, ['1.3']);
  assert.equal(mock.executeJavaScriptCalls, 0);
  assert.deepEqual(
    mock.commands.map((command) => command.method),
    ['DOMSnapshot.captureSnapshot'],
  );
});

test('filters hidden, sensitive, edited and non-plain inputs', async () => {
  const mock = createMock(unsafeSpec);
  const fields = await listFormFields(mock.contents, URL);
  assert.deepEqual(fields, []);
  assert.equal(mock.state.attached, false);
  assert.equal(mock.executeJavaScriptCalls, 0);
});

test('rejects script-enabled, loading, destroyed, mismatched and non-public pages', async () => {
  await rejects(listFormFields(createMock(safeSpec, { javascript: true }).contents, URL), /无脚本/);
  await rejects(listFormFields(createMock(safeSpec, { prefs: null }).contents, URL), /无脚本/);
  await rejects(listFormFields(createMock(safeSpec, { loading: true }).contents, URL), /正在加载/);
  await rejects(listFormFields(createMock(safeSpec, { destroyed: true }).contents, URL), /页面已关闭/);
  await rejects(
    listFormFields(createMock(safeSpec, { url: 'https://search.example.com/other' }).contents, URL),
    /页面已变化/,
  );

  for (const bad of [
    'http://search.example.com/find',
    'https://localhost/find',
    'https://127.0.0.1/find',
    'https://10.0.0.1/find',
    'https://192.168.1.5/find',
    'https://intranet/find',
    'https://user:pass@search.example.com/find',
  ]) {
    const mock = createMock({ ...safeSpec, url: bad }, { url: bad });
    await rejects(listFormFields(mock.contents, bad), /公开 HTTPS/);
    assert.equal(mock.commands.length, 0);
    assert.equal(mock.attachCalls.length, 0);
    assert.equal(mock.state.attached, false);
  }
});

test('refuses an already attached debugger and always detaches its own session', async () => {
  const attached = createMock(safeSpec, { attached: true });
  await rejects(listFormFields(attached.contents, URL), /调试会话/);
  assert.equal(attached.state.attached, true);
  assert.equal(attached.detachCalls, 0);

  const failing = createMock(safeSpec, { failCapture: true });
  await rejects(listFormFields(failing.contents, URL), /capture failed/);
  assert.equal(failing.state.attached, false);
  assert.equal(failing.detachCalls, 1);
  assert.deepEqual(
    failing.commands.map((command) => command.method),
    ['DOMSnapshot.captureSnapshot'],
  );
});

test('rejects invalid prefill values without touching the page or leaking them', async () => {
  const mock = createMock(safeSpec);
  const fields = await listFormFields(mock.contents, URL);
  const id = fields[0]!.id;
  mock.clearCommands();

  const invalidValues = [
    '',
    'x'.repeat(201),
    'first line\nsecond line',
    'first line\rsecond line',
    'bad\u0000value',
    'bad\u0085value',
    'secret\nvalue',
  ];
  for (const value of invalidValues) {
    let guardCalls = 0;
    const error = await rejects(
      fillFormField(mock.contents, URL, id, value, () => {
        guardCalls++;
      }),
      /预填内容/,
    );
    assert.equal(error.message.includes(value) && value !== '', false);
    assert.equal(guardCalls >= 1, true);
  }
  assert.equal(mock.commands.length, 0);
  assert.equal(mock.attachCalls.length, 1);
  assert.equal(mock.state.attached, false);

  await rejects(
    fillFormField(mock.contents, URL, 'not-a-field-id', 'hello', () => {}),
    /字段不存在/,
  );
  assert.equal(mock.commands.length, 0);
});

test('fills only a listed field, verifies the attribute and never returns the value', async () => {
  const mock = createMock(safeSpec);
  const fields = await listFormFields(mock.contents, URL);
  const id = fields[0]!.id;
  mock.clearCommands();

  let guardCalls = 0;
  const value = '天气 预报';
  const result = await fillFormField(mock.contents, URL, id, value, () => {
    guardCalls++;
  });

  assert.deepEqual(result, { id, filled: true });
  assert.deepEqual(Object.keys(result).sort(), ['filled', 'id']);
  assert.equal(JSON.stringify(result).includes(value), false);
  assert.equal(mock.attr(101, 'value'), value);
  assert.equal(mock.state.attached, false);
  assert.deepEqual(mock.attachCalls, ['1.3', '1.3']);
  assert.equal(mock.executeJavaScriptCalls, 0);
  assert.equal(guardCalls > 0, true);

  const allowed = new Set([
    'DOMSnapshot.captureSnapshot',
    'DOM.enable',
    'DOM.getDocument',
    'DOM.pushNodesByBackendIdsToFrontend',
    'DOM.focus',
    'DOM.getAttributes',
    'DOM.setAttributeValue',
  ]);
  for (const command of mock.commands) {
    assert.ok(allowed.has(command.method), `unexpected command ${command.method}`);
    assert.notEqual(command.method, 'Runtime.evaluate');
    assert.notEqual(command.method, 'Input.dispatchKeyEvent');
  }
  const methods = mock.commands.map((command) => command.method);
  const setIndex = methods.indexOf('DOM.setAttributeValue');
  assert.ok(methods.indexOf('DOM.focus') >= 0);
  assert.ok(methods.indexOf('DOMSnapshot.captureSnapshot') < setIndex);
  assert.ok(setIndex < methods.lastIndexOf('DOM.getAttributes'));
  const setCommand = mock.commands[setIndex]!;
  assert.deepEqual(setCommand.params, { nodeId: 101, name: 'value', value });
});

test('rejects unknown, stale and no-longer-safe fields', async () => {
  const mock = createMock(safeSpec);
  await listFormFields(mock.contents, URL);
  mock.clearCommands();
  await rejects(
    fillFormField(mock.contents, URL, 'form_' + '0'.repeat(24), 'hello', () => {}),
    /字段/,
  );
  assert.equal(
    mock.commands.some((command) => command.method === 'DOM.setAttributeValue'),
    false,
  );
  assert.equal(mock.state.attached, false);

  const pageChanged = createMock(safeSpec);
  const listed = await listFormFields(pageChanged.contents, URL);
  pageChanged.state.url = 'https://search.example.com/other';
  pageChanged.clearCommands();
  await rejects(
    fillFormField(pageChanged.contents, URL, listed[0]!.id, 'hello', () => {}),
    /页面已变化/,
  );
  assert.equal(pageChanged.commands.length, 0);
  assert.equal(pageChanged.state.attached, false);

  const reloaded = createMock(safeSpec);
  const reloadListed = await listFormFields(reloaded.contents, URL);
  reloaded.setSnapshot({ ...safeSpec, documentBackendNodeId: 777 });
  reloaded.clearCommands();
  await rejects(
    fillFormField(reloaded.contents, URL, reloadListed[0]!.id, 'hello', () => {}),
    /字段已变化|不允许预填/,
  );
  assert.equal(
    reloaded.commands.some((command) => command.method === 'DOM.setAttributeValue'),
    false,
  );
  assert.equal(reloaded.state.attached, false);

  const changed = createMock(safeSpec);
  const changedListed = await listFormFields(changed.contents, URL);
  changed.setSnapshot({
    ...safeSpec,
    fields: safeSpec.fields.map((field, index) => (index === 0 ? { ...field, ariaLabel: '邮箱' } : field)),
  });
  changed.clearCommands();
  await rejects(
    fillFormField(changed.contents, URL, changedListed[0]!.id, 'hello', () => {}),
    /字段已变化|不允许预填/,
  );
  assert.equal(
    changed.commands.some((command) => command.method === 'DOM.setAttributeValue'),
    false,
  );
  assert.equal(changed.state.attached, false);

  const navigated = createMock(safeSpec);
  const navigatedFields = await listFormFields(navigated.contents, URL);
  navigated.emit('did-start-navigation');
  navigated.clearCommands();
  await rejects(
    fillFormField(navigated.contents, URL, navigatedFields[0]!.id, 'hello', () => {}),
    /字段已变化|不允许预填/,
  );
  assert.equal(
    navigated.commands.some((command) => command.method === 'DOM.setAttributeValue'),
    false,
  );
  assert.equal(navigated.state.attached, false);
});

test('does not write when focus is lost or the page changes before the update', async () => {
  const losing = createMock(safeSpec);
  const losingFields = await listFormFields(losing.contents, URL);
  losing.state.loseFocusOnFocus = true;
  losing.clearCommands();
  const result = await fillFormField(losing.contents, URL, losingFields[0]!.id, 'hello', () => {});
  assert.deepEqual(result, { id: losingFields[0]!.id, filled: false });
  assert.equal(
    losing.commands.some((command) => command.method === 'DOM.setAttributeValue'),
    false,
  );
  assert.equal(losing.attr(101, 'value'), 'existing-secret');
  assert.equal(losing.state.attached, false);

  const unfocused = createMock(safeSpec, { focused: false, focusWorks: false });
  const unfocusedFields = await listFormFields(unfocused.contents, URL);
  unfocused.clearCommands();
  const cancelled = await fillFormField(unfocused.contents, URL, unfocusedFields[0]!.id, 'hello', () => {});
  assert.deepEqual(cancelled, { id: unfocusedFields[0]!.id, filled: false });
  assert.equal(
    unfocused.commands.some((command) => command.method === 'DOM.focus'),
    false,
  );
  assert.equal(
    unfocused.commands.some((command) => command.method === 'DOM.setAttributeValue'),
    false,
  );

  const moving = createMock(safeSpec, { changeUrlOnFocus: 'https://search.example.com/other' });
  const movingFields = await listFormFields(moving.contents, URL);
  moving.clearCommands();
  const error = await rejects(
    fillFormField(moving.contents, URL, movingFields[0]!.id, 'secret-query', () => {}),
    /页面已变化/,
  );
  assert.equal(error.message.includes('secret-query'), false);
  assert.equal(
    moving.commands.some((command) => command.method === 'DOM.setAttributeValue'),
    false,
  );
  assert.equal(moving.state.attached, false);
});

test('checks guard cancellation and cleans up before writing', async () => {
  const mock = createMock(safeSpec);
  const fields = await listFormFields(mock.contents, URL);
  mock.clearCommands();
  const guard = () => {
    if (mock.commands.some((command) => command.method === 'DOM.focus')) throw new Error('操作已取消');
  };
  await rejects(fillFormField(mock.contents, URL, fields[0]!.id, 'hello', guard), /操作已取消/);
  assert.equal(
    mock.commands.some((command) => command.method === 'DOM.setAttributeValue'),
    false,
  );
  assert.equal(mock.state.attached, false);
  assert.equal(mock.detachCalls, 2);

  const early = createMock(safeSpec);
  await rejects(
    fillFormField(early.contents, URL, 'form_' + '0'.repeat(24), 'hello', () => {
      throw new Error('取消操作');
    }),
    /取消操作/,
  );
  assert.equal(early.attachCalls.length, 0);
  assert.equal(early.commands.length, 0);
});

test('verifies the written attribute and never leaks the value on failure', async () => {
  const ignoring = createMock(
    {
      ...safeSpec,
      fields: safeSpec.fields.map((field, index) => (index === 0 ? { ...field, value: undefined } : field)),
    },
    { ignoreSet: true },
  );
  const ignoringFields = await listFormFields(ignoring.contents, URL);
  ignoring.clearCommands();
  const result = await fillFormField(ignoring.contents, URL, ignoringFields[0]!.id, 'topsecret', () => {});
  assert.deepEqual(result, { id: ignoringFields[0]!.id, filled: false });
  assert.equal(JSON.stringify(result).includes('topsecret'), false);
  assert.equal(ignoring.state.attached, false);
  assert.equal(
    ignoring.commands.some((command) => command.method === 'DOM.setAttributeValue'),
    true,
  );

  const failing = createMock(safeSpec, { failSet: true });
  const failingFields = await listFormFields(failing.contents, URL);
  failing.clearCommands();
  const error = await rejects(
    fillFormField(failing.contents, URL, failingFields[0]!.id, 'topsecret', () => {}),
    /无法预填/,
  );
  assert.equal(error.message.includes('topsecret'), false);
  assert.equal(failing.state.attached, false);
  assert.equal(failing.detachCalls, 2);

  const failingCapture = createMock(safeSpec);
  const captureFields = await listFormFields(failingCapture.contents, URL);
  failingCapture.state.failCapture = true;
  failingCapture.clearCommands();
  await rejects(
    fillFormField(failingCapture.contents, URL, captureFields[0]!.id, 'hello', () => {}),
    /capture failed/,
  );
  assert.equal(
    failingCapture.commands.some((command) => command.method === 'DOM.setAttributeValue'),
    false,
  );
  assert.equal(failingCapture.state.attached, false);
});

test('refuses to fill when scripts are enabled or the URL is not public HTTPS', async () => {
  const mock = createMock(safeSpec);
  const fields = await listFormFields(mock.contents, URL);
  mock.state.javascript = true;
  mock.clearCommands();
  await rejects(
    fillFormField(mock.contents, URL, fields[0]!.id, 'hello', () => {}),
    /无脚本/,
  );
  assert.equal(mock.commands.length, 0);
  assert.equal(mock.attachCalls.length, 1);

  const badUrl = 'http://search.example.com/find';
  const bad = createMock({ ...safeSpec, url: badUrl }, { url: badUrl });
  await rejects(
    fillFormField(bad.contents, badUrl, fields[0]!.id, 'hello', () => {}),
    /公开 HTTPS/,
  );
  assert.equal(bad.commands.length, 0);
});
