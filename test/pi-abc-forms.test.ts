import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WebContents } from 'electron';
import { fillFormField, listFormFields, scrollToFormField } from '../src/pi/browser-form';

const URL = 'https://search.example.com/find';
type Rect = [number, number, number, number];

interface OptionSpec {
  value?: string;
  label: string;
  disabled?: boolean;
}

interface FieldSpec {
  kind: 'input' | 'select';
  type?: string;
  name?: string;
  id?: string;
  ariaLabel?: string;
  backendNodeId?: number;
  bounds?: Rect;
  disabled?: boolean;
  multiple?: boolean;
  options?: OptionSpec[];
}

interface SnapshotSpec {
  url: string;
  fields: FieldSpec[];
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
  const addLayout = (node: number, bounds: Rect, text = '') => {
    layoutNodeIndex.push(node);
    layoutStyles.push([idx('visible'), idx('block'), idx('1')]);
    layoutText.push(text ? idx(text) : 0);
    layoutBounds.push(bounds);
  };

  for (const field of spec.fields) {
    const attrs: Record<string, string> = {};
    if (field.kind === 'input') attrs.type = field.type ?? 'text';
    if (field.name !== undefined) attrs.name = field.name;
    if (field.id !== undefined) attrs.id = field.id;
    if (field.ariaLabel !== undefined) attrs['aria-label'] = field.ariaLabel;
    if (field.disabled) attrs.disabled = '';
    if (field.kind === 'select' && field.multiple) attrs.multiple = '';
    const bounds = field.bounds ?? [10, 10, 200, 30];
    const backend = field.backendNodeId ?? nextBackend++;
    const node = addNode(field.kind === 'select' ? 'SELECT' : 'INPUT', 0, backend, attrs);
    addLayout(node, bounds);
    if (field.kind === 'select') {
      for (const option of field.options ?? []) {
        const optionAttrs: Record<string, string> = {};
        if (option.value !== undefined) optionAttrs.value = option.value;
        if (option.disabled) optionAttrs.disabled = '';
        const optionNode = addNode('OPTION', node, nextBackend++, optionAttrs);
        const textNode = addNode('#text', optionNode, nextBackend++);
        addLayout(textNode, bounds, option.label);
      }
    }
  }

  return {
    strings,
    documents: [
      {
        documentURL: idx(spec.url),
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
  url?: string;
  wrongReadback?: boolean;
  loseFocusOnFocus?: boolean;
}

function createMock(spec: SnapshotSpec, options: MockOptions = {}) {
  const state = {
    snapshot: spec,
    url: options.url ?? spec.url,
    javascript: options.javascript ?? false,
    focused: true,
    focusWorks: true,
    loading: false,
    destroyed: false,
    attached: false,
    wrongReadback: options.wrongReadback ?? false,
    loseFocusOnFocus: options.loseFocusOnFocus ?? false,
  };
  const commands: { method: string; params: Record<string, unknown> }[] = [];
  const attachCalls: string[] = [];
  let detachCalls = 0;
  let executeJavaScriptCalls = 0;
  let attrsByNode = new Map<number, Map<string, string>>();
  let backendToNode = new Map<number, number>();
  const selectState = new Map<
    number,
    { options: { value: string; label: string }[]; selectedIndex: number }
  >();

  const indexSnapshot = () => {
    const data = buildSnapshot(state.snapshot);
    attrsByNode = new Map();
    backendToNode = new Map();
    selectState.clear();
    const document = data.documents[0]!;
    const nodes = document.nodes;
    for (let i = 0; i < nodes.backendNodeId.length; i++) {
      const backend = nodes.backendNodeId[i]!;
      backendToNode.set(backend, backend);
      const pairs = nodes.attributes[i] ?? [];
      const map = new Map<string, string>();
      for (let j = 0; j + 1 < pairs.length; j += 2) {
        map.set((data.strings[pairs[j]!] ?? '').toLowerCase(), data.strings[pairs[j + 1]!] ?? '');
      }
      attrsByNode.set(backend, map);
      if ((data.strings[nodes.nodeName[i]!] ?? '').toLowerCase() === 'select') {
        const selectNode = i;
        const options: { value: string; label: string }[] = [];
        for (let child = selectNode + 1; child < nodes.parentIndex.length; child++) {
          if ((data.strings[nodes.nodeName[child]!] ?? '').toLowerCase() !== 'option') continue;
          let parent = nodes.parentIndex[child] ?? -1;
          while (parent >= 0 && parent !== selectNode) parent = nodes.parentIndex[parent] ?? -1;
          if (parent !== selectNode) continue;
          const labelNode = child + 1;
          const layoutIndex = document.layout.nodeIndex.indexOf(labelNode);
          const label = layoutIndex >= 0 ? (data.strings[document.layout.text[layoutIndex]!] ?? '') : '';
          const attrs = nodes.attributes[child] ?? [];
          const idx = attrs.findIndex((v, i) => i % 2 === 0 && data.strings[v] === 'value');
          const value = idx < 0 ? label : (data.strings[attrs[idx + 1]!] ?? label);
          options.push({ value, label });
        }
        selectState.set(backend, { options, selectedIndex: options.length ? 0 : -1 });
      }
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
          return {};
        case 'DOM.getAttributes': {
          const attrs = attrsByNode.get(params.nodeId as number);
          if (!attrs) throw new Error('No node');
          const pairs: string[] = [];
          for (const [key, value] of attrs) pairs.push(key, value);
          return { attributes: pairs };
        }
        case 'DOM.setAttributeValue': {
          const attrs = attrsByNode.get(params.nodeId as number);
          if (!attrs) throw new Error('No node');
          attrs.set(String(params.name).toLowerCase(), String(params.value));
          return {};
        }
        case 'DOM.scrollIntoViewIfNeeded':
          return {};
        case 'Page.getFrameTree':
          return { frameTree: { frame: { id: 'frame-1', url: state.url } } };
        case 'Page.createIsolatedWorld':
          return { executionContextId: 77 };
        case 'DOM.resolveNode':
          if (params.executionContextId !== 77) throw new Error('expected isolated context');
          return { object: { objectId: `obj-${params.backendNodeId}` } };
        case 'Runtime.callFunctionOn': {
          const args = params.arguments as { value?: string }[] | undefined;
          const payload = JSON.parse(String(args?.[0]?.value ?? ''));
          const backend = Number(String(params.objectId).replace('obj-', ''));
          const select = selectState.get(backend);
          if (!select) throw new Error('No select');
          if (state.wrongReadback) return { result: { value: { ok: true, value: 'wrong', label: '错误' } } };
          const index = select.options.findIndex(
            (option) => option.value === payload.value && option.label === payload.label,
          );
          if (index < 0) return { result: { value: { ok: false } } };
          select.selectedIndex = index;
          return {
            result: {
              value: { ok: true, value: select.options[index]!.value, label: select.options[index]!.label },
            },
          };
        }
        case 'Runtime.evaluate':
          throw new Error('Runtime.evaluate is forbidden');
        default:
          throw new Error(`Unexpected command ${method}`);
      }
    },
  };

  const contents = {
    debugger: debuggerApi,
    getURL: () => state.url,
    getLastWebPreferences: () => ({ javascript: state.javascript }),
    isDestroyed: () => state.destroyed,
    isLoading: () => state.loading,
    isFocused: () => state.focused,
    focus: () => {
      state.focused = true;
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
    on: () => {},
  };

  return {
    contents: contents as unknown as WebContents,
    state,
    commands,
    attachCalls,
    selectState,
    get detachCalls() {
      return detachCalls;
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

const selectSpec: SnapshotSpec = {
  url: URL,
  fields: [
    {
      kind: 'select',
      name: 'topic',
      id: 'topic-select',
      ariaLabel: '主题',
      backendNodeId: 201,
      options: [
        { value: 'weather', label: '天气咨询' },
        { value: 'feedback', label: '意见建议' },
        { value: 'email', label: '邮箱' },
      ],
    },
    {
      kind: 'select',
      name: 'topic',
      ariaLabel: '主题',
      backendNodeId: 202,
      multiple: true,
      options: [{ value: 'weather', label: '天气咨询' }],
    },
    {
      kind: 'select',
      name: 'topic',
      ariaLabel: '主题',
      backendNodeId: 203,
      options: [{ value: 'secret', label: '邮箱' }],
    },
  ],
};

test('lists native select fields with safe option labels and no raw values', async () => {
  const mock = createMock(selectSpec);
  const fields = await listFormFields(mock.contents, URL);
  assert.equal(fields.length, 1);
  assert.deepEqual(fields[0], {
    id: fields[0]!.id,
    label: '主题',
    kind: 'select',
    options: ['天气咨询', '意见建议'],
  });
  assert.match(fields[0]!.id, /^form_[0-9a-f]{24}$/);
  const serialized = JSON.stringify(fields);
  assert.equal(serialized.includes('weather'), false);
  assert.equal(serialized.includes('feedback'), false);
  assert.equal(serialized.includes('value'), false);
  assert.equal(mock.state.attached, false);
  assert.equal(mock.executeJavaScriptCalls, 0);
});

test('select fill uses an isolated world, JSON-encoded parameters and read-back verification', async () => {
  const injectionValue = 'v"});alert(1)//';
  const injectionLabel = '报价"});alert(2)//';
  const spec: SnapshotSpec = {
    url: URL,
    fields: [
      {
        kind: 'select',
        name: 'topic',
        ariaLabel: '主题',
        backendNodeId: 301,
        options: [
          { value: injectionValue, label: injectionLabel },
          { value: 'other', label: '其他咨询' },
        ],
      },
    ],
  };
  const mock = createMock(spec);
  const fields = await listFormFields(mock.contents, URL);
  assert.deepEqual(fields[0]!.options, [injectionLabel, '其他咨询']);
  mock.clearCommands();

  const result = await fillFormField(mock.contents, URL, fields[0]!.id, injectionValue, () => {});
  assert.deepEqual(result, { id: fields[0]!.id, filled: true, selected: injectionLabel });
  assert.equal(mock.selectState.get(301)?.selectedIndex, 0);
  const methods = mock.commands.map((command) => command.method);
  assert.ok(methods.includes('Page.createIsolatedWorld'));
  assert.ok(methods.includes('DOM.resolveNode'));
  assert.ok(methods.includes('Runtime.callFunctionOn'));
  assert.ok(methods.includes('DOM.scrollIntoViewIfNeeded'));
  assert.equal(methods.includes('Runtime.evaluate'), false);
  assert.equal(methods.includes('DOM.setAttributeValue'), false);
  assert.equal(methods.includes('Input.dispatchMouseEvent'), false);
  const world = mock.commands.find((command) => command.method === 'Page.createIsolatedWorld')!;
  assert.equal(world.params.grantUniveralAccess, false);
  const call = mock.commands.find((command) => command.method === 'Runtime.callFunctionOn')!;
  const source = String(call.params.functionDeclaration);
  assert.equal(source.includes(injectionValue), false);
  assert.equal(source.includes(injectionLabel), false);
  const args = call.params.arguments as { value: string }[];
  assert.deepEqual(JSON.parse(args[0]!.value), { value: injectionValue, label: injectionLabel });
  assert.equal(mock.state.attached, false);
  assert.equal(mock.executeJavaScriptCalls, 0);
});

test('select fill rejects changed options and mismatched read-back without false success', async () => {
  const mock = createMock(selectSpec);
  const fields = await listFormFields(mock.contents, URL);
  mock.setSnapshot({
    ...selectSpec,
    fields: [
      {
        ...selectSpec.fields[0]!,
        options: [
          { value: 'weather', label: '天气咨询' },
          { value: 'feedback', label: '意见建议（已改）' },
        ],
      },
    ],
  });
  mock.clearCommands();
  await rejects(
    fillFormField(mock.contents, URL, fields[0]!.id, 'feedback', () => {}),
    /字段已变化|不允许预填/,
  );
  assert.equal(
    mock.commands.some((command) => command.method === 'Runtime.callFunctionOn'),
    false,
  );
  assert.equal(mock.state.attached, false);

  const wrong = createMock(selectSpec, { wrongReadback: true });
  const wrongFields = await listFormFields(wrong.contents, URL);
  wrong.clearCommands();
  const result = await fillFormField(wrong.contents, URL, wrongFields[0]!.id, 'weather', () => {});
  assert.deepEqual(result, { id: wrongFields[0]!.id, filled: false });
  assert.equal(JSON.stringify(result).includes('天气咨询'), false);
  assert.equal(wrong.state.attached, false);
});

test('select fill checks guard cancellation before running isolated code', async () => {
  const mock = createMock(selectSpec);
  const fields = await listFormFields(mock.contents, URL);
  mock.clearCommands();
  const guard = () => {
    if (mock.commands.some((command) => command.method === 'DOM.focus')) throw new Error('操作已取消');
  };
  await rejects(fillFormField(mock.contents, URL, fields[0]!.id, 'weather', guard), /操作已取消/);
  assert.equal(
    mock.commands.some((command) => command.method === 'Runtime.callFunctionOn'),
    false,
  );
  assert.equal(mock.state.attached, false);
});

test('scroll positioning scrolls off-screen inputs and supports read-only dynamic locating', async () => {
  const spec: SnapshotSpec = {
    url: URL,
    fields: [
      {
        kind: 'input',
        name: 'subject',
        ariaLabel: '主题',
        backendNodeId: 401,
        bounds: [10, 1200, 200, 30],
      },
    ],
  };
  const mock = createMock(spec);
  const fields = await listFormFields(mock.contents, URL);
  mock.clearCommands();
  const result = await fillFormField(mock.contents, URL, fields[0]!.id, 'hello', () => {});
  assert.deepEqual(result, { id: fields[0]!.id, filled: true });
  const methods = mock.commands.map((command) => command.method);
  assert.ok(methods.includes('DOM.scrollIntoViewIfNeeded'));
  assert.ok(methods.indexOf('DOM.scrollIntoViewIfNeeded') < methods.indexOf('DOM.setAttributeValue'));
  assert.equal(mock.attr(401, 'value'), 'hello');

  const dynamic = createMock(spec, { javascript: true });
  const listed = await listFormFields(dynamic.contents, URL, { dynamic: true });
  dynamic.state.url = 'https://search.example.com/other';
  dynamic.clearCommands();
  const located = await scrollToFormField(dynamic.contents, URL, listed[0]!.id, () => {}, {
    dynamic: true,
  });
  assert.deepEqual(located, { id: listed[0]!.id, located: true });
  const locateMethods = dynamic.commands.map((command) => command.method);
  assert.ok(locateMethods.includes('DOM.scrollIntoViewIfNeeded'));
  assert.equal(locateMethods.includes('DOM.setAttributeValue'), false);
  assert.equal(locateMethods.includes('Runtime.callFunctionOn'), false);
  assert.equal(dynamic.state.attached, false);

  dynamic.state.url = 'https://other.example.com/find';
  dynamic.clearCommands();
  await rejects(
    scrollToFormField(dynamic.contents, URL, listed[0]!.id, () => {}, { dynamic: true }),
    /页面已变化/,
  );
  assert.equal(dynamic.commands.length, 0);
});

test('dynamic pages allow read-only inspection but reject writes and suggest manual takeover', async () => {
  const mock = createMock(selectSpec, { javascript: true });
  await rejects(listFormFields(mock.contents, URL), /无脚本/);
  assert.equal(mock.commands.length, 0);
  assert.equal(mock.attachCalls.length, 0);

  const listed = await listFormFields(mock.contents, URL, { dynamic: true });
  assert.deepEqual(listed[0]!.options, ['天气咨询', '意见建议']);
  mock.state.url = 'https://search.example.com/other';
  const sameOrigin = await listFormFields(mock.contents, URL, { dynamic: true });
  assert.equal(sameOrigin.length, 1);

  mock.clearCommands();
  const error = await rejects(
    fillFormField(mock.contents, URL, sameOrigin[0]!.id, 'weather', () => {}),
    /手动接管/,
  );
  assert.match(error.message, /无脚本/);
  assert.equal(mock.commands.length, 0);
  assert.equal(mock.state.attached, false);

  mock.state.url = 'https://evil.example.com/find';
  mock.clearCommands();
  await rejects(listFormFields(mock.contents, URL, { dynamic: true }), /页面已变化/);
  assert.equal(mock.commands.length, 0);
});
