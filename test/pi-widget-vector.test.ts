import { widgetPNG } from '../src/pi/widget-png';
import test from 'node:test';
import assert from 'node:assert/strict';
import { widgetVector } from '../src/pi/widget-vector';

type VecNode = {
  tag: string;
  attrs?: Record<string, string>;
  children?: Array<VecNode | string>;
};

const vector = (children: Array<VecNode | string>, attrs: Record<string, unknown> = {}) => ({
  tag: 'svg',
  attrs: { width: '100', height: '100', ...attrs },
  children,
});

test('keeps static vector geometry, gradients, markers and text', () => {
  const raw = {
    tag: 'svg',
    attrs: {
      width: 720,
      height: 255,
      viewBox: '0 0 720 255',
      class: 'bike-art',
      xmlns: 'http://evil.example/svg',
      onload: 'alert(1)',
    },
    children: [
      { tag: 'title', children: ['自行车 <传动> & "示意"'] },
      {
        tag: 'defs',
        children: [
          {
            tag: 'linearGradient',
            attrs: { id: 'tube-blue', x1: '0', y1: '0', x2: '0.8', y2: '1' },
            children: [
              { tag: 'stop', attrs: { offset: '0', 'stop-color': '#3b91cf' } },
              {
                tag: 'stop',
                attrs: { offset: '1', 'stop-color': '#0b4b80', 'stop-opacity': '.5' },
              },
            ],
          },
          {
            tag: 'marker',
            attrs: {
              id: 'arrow',
              markerWidth: '8',
              markerHeight: '8',
              refX: '4',
              refY: '4',
              orient: 'auto',
            },
            children: [{ tag: 'path', attrs: { d: 'M0 0L8 4L0 8Z', fill: '#263746' } }],
          },
          {
            tag: 'clipPath',
            attrs: { id: 'clip' },
            children: [{ tag: 'circle', attrs: { cx: '10', cy: '10', r: '9' } }],
          },
        ],
      },
      {
        tag: 'g',
        attrs: {
          id: 'crank',
          transform: 'rotate(42 286 95)',
          fill: 'none',
          stroke: 'url(#tube-blue)',
          'stroke-width': '7',
          'stroke-linecap': 'round',
        },
        children: [
          {
            tag: 'path',
            attrs: {
              d: 'M148 166L267 70Z',
              'clip-path': 'url(#clip)',
              'marker-end': 'url(#arrow)',
            },
          },
          { tag: 'line', attrs: { x1: '1', y1: '2', x2: '3', y2: '4', stroke: 'currentColor' } },
          {
            tag: 'circle',
            attrs: { cx: '148', cy: '166', r: '76', fill: 'rgb(23,105,170)' },
          },
          {
            tag: 'rect',
            attrs: {
              x: '1',
              y: '2',
              width: '10',
              height: '10',
              rx: '2',
              fill: '#fff',
              opacity: '.8',
            },
          },
          { tag: 'polygon', attrs: { points: '0,0 10,0 5,8', fill: 'none' } },
          {
            tag: 'text',
            attrs: {
              x: '393',
              y: '115',
              fill: '#1769aa',
              'font-family': 'inherit',
              'font-size': '9',
              'letter-spacing': '.06em',
              'text-anchor': 'middle',
            },
            children: ['42T ', { tag: 'tspan', attrs: { 'font-weight': '700' }, children: ['牙盘 & 齿轮'] }],
          },
          { tag: 'use', attrs: { href: '#crank', x: '10', y: '20' } },
        ],
      },
    ],
  };

  const out = widgetVector(raw);
  assert.match(
    out,
    /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="720" height="255" viewBox="0 0 720 255">/,
  );
  assert.ok(out.endsWith('</svg>'));
  assert.ok(out.includes('<linearGradient '));
  assert.ok(!out.includes('radialGradient'));
  assert.ok(out.includes('<clipPath '));
  assert.ok(out.includes('<marker '));
  assert.ok(out.includes('transform="rotate(42 286 95)"'));
  assert.ok(out.includes('stroke="url(#tube-blue)"'));
  assert.ok(out.includes('clip-path="url(#clip)"'));
  assert.ok(out.includes('marker-end="url(#arrow)"'));
  assert.ok(out.includes('font-family="inherit"'));
  assert.ok(out.includes('letter-spacing=".06em"'));
  assert.ok(out.includes('text-anchor="middle"'));
  assert.ok(out.includes('42T <tspan font-weight="700">牙盘 &amp; 齿轮</tspan>'));
  assert.ok(out.includes('自行车 &lt;传动&gt; &amp; "示意"'));
  assert.ok(out.includes('href="#crank"'));
  assert.ok(!out.includes('evil.example'));
  assert.ok(!out.includes('onload'));
  assert.ok(!out.includes('class='));
});

test('accepts numeric string sizes and normalizes viewBox', () => {
  const out = widgetVector(
    vector([{ tag: 'path', attrs: { d: 'M0 0L5 5' } }], {
      width: '320',
      height: 180,
      viewBox: '0, 0, 320, 180',
    }),
  );
  assert.match(
    out,
    /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="320" height="180" viewBox="0 0 320 180">/,
  );
});

test('drops hostile elements, attributes, protocols and CSS escapes', () => {
  const raw = vector([
    {
      tag: 'g',
      attrs: {
        onload: 'alert(1)',
        ONMOUSEOVER: 'x',
        style: 'fill:url(http://evil.example)',
        fill: 'url(http://evil.example/x)',
        stroke: 'red\\29 /*x*/',
        color: 'javascript:alert(1)',
        opacity: '1;background:url(x)',
        transform: 'translate(1 2) rotate(10)',
        id: 'ok',
      },
      children: [
        { tag: 'path', attrs: { d: 'M0 0L10 10', fill: 'url(#grad)', 'fill-opacity': '.5' } },
        {
          tag: 'a',
          attrs: { href: 'https://evil.example' },
          children: [{ tag: 'text', children: ['hidden link'] }],
        },
        { tag: 'foreignObject', children: [{ tag: 'div', children: ['x'] }] },
        { tag: 'script', children: ['alert(1)'] },
        { tag: 'style', children: ['path{fill:red}'] },
        { tag: 'animate', attrs: { attributeName: 'href', to: 'javascript:alert(1)' } },
        { tag: 'text', children: ['safe <&> "quoted"'] },
      ],
    },
    { tag: 'use', attrs: { 'xlink:href': '#ok' } },
    { tag: 'use', attrs: { href: 'https://evil.example/x.svg#a' } },
    { tag: 'use', attrs: { href: 'javascript:alert(1)' } },
    { tag: 'image', attrs: { href: 'https://evil.example/a.png' } },
  ]);

  const out = widgetVector(raw);
  assert.ok(out.includes('transform="translate(1 2) rotate(10)"'));
  assert.ok(out.includes('fill="url(#grad)"'));
  assert.ok(out.includes('href="#ok"'));
  assert.ok(out.includes('safe &lt;&amp;&gt; "quoted"'));
  const lower = out.toLowerCase();
  for (const bad of [
    'alert',
    'onload',
    'onmouseover',
    'style',
    'evil',
    'javascript',
    'foreignobject',
    'script',
    'animate',
    'hidden link',
    'image',
    'xlink',
    '<a ',
    '<div',
    'red\\',
  ])
    assert.ok(!lower.includes(bad), `unexpected ${bad} in ${out}`);
});

test('drops CSS variables and keeps the rest of the paint data', () => {
  const out = widgetVector(
    vector([
      { tag: 'path', attrs: { d: 'M0 0L5 5', stroke: 'var(--line)', 'stroke-width': '1' } },
      { tag: 'rect', attrs: { x: '1', y: '1', width: '8', height: '8', fill: 'var(--paper,#fff)' } },
    ]),
  );
  assert.ok(!out.includes('var('));
  assert.ok(out.includes('stroke-width="1"'));
  assert.ok(out.includes('<path '));
  assert.ok(out.includes('<rect '));
});

test('ignores prototype-key tags and resolves local use targets', () => {
  const out = widgetVector(
    vector([
      { tag: 'constructor' },
      { tag: '__proto__' },
      { tag: 'defs', children: [{ tag: 'rect', attrs: { id: 'tile', width: '4', height: '4' } }] },
      { tag: 'use', attrs: { href: '#tile' } },
    ]),
  );
  assert.ok(!out.includes('constructor'));
  assert.ok(!out.includes('proto'));
  assert.ok(out.includes('<use href="#tile"/>'));
});

test('throws on malformed, empty or unusable input', () => {
  const cases: unknown[] = [
    null,
    [],
    'svg',
    {},
    { tag: 'g', attrs: {}, children: [] },
    {
      tag: 'svg',
      attrs: { width: 0, height: 10 },
      children: [{ tag: 'rect', attrs: { width: '1', height: '1' } }],
    },
    {
      tag: 'svg',
      attrs: { width: 8193, height: 10 },
      children: [{ tag: 'rect', attrs: { width: '1', height: '1' } }],
    },
    {
      tag: 'svg',
      attrs: { width: '100px', height: 10 },
      children: [{ tag: 'rect', attrs: { width: '1', height: '1' } }],
    },
    {
      tag: 'svg',
      attrs: { width: Number.NaN, height: 10 },
      children: [{ tag: 'rect', attrs: { width: '1', height: '1' } }],
    },
    { tag: 'svg', attrs: { width: 100, height: 100 }, children: [] },
    { tag: 'svg', attrs: { width: 100, height: 100 }, children: [{ tag: 'g' }] },
    { tag: 'svg', attrs: { width: 100, height: 100 }, children: {} },
    { tag: 'svg', attrs: { width: 100, height: 100 } },
    { tag: 'svg', children: [{ tag: 'rect', attrs: { width: '1', height: '1' } }] },
    {
      tag: 'svg',
      attrs: { width: 100, height: 100 },
      children: [
        {
          tag: 'defs',
          children: [
            {
              tag: 'linearGradient',
              attrs: { id: 'x' },
              children: [{ tag: 'stop', attrs: { offset: '0' } }],
            },
          ],
        },
      ],
    },
    {
      tag: 'svg',
      attrs: { width: 100, height: 100 },
      children: [{ tag: 'foreignObject', children: [{ tag: 'rect', attrs: { width: '1', height: '1' } }] }],
    },
    { tag: 'svg', attrs: { width: 100, height: 100 }, children: [{ tag: 'text', children: ['   '] }] },
    {
      tag: 'svg',
      attrs: { width: 100, height: 100 },
      children: [{ tag: 'title', children: [{ tag: 'rect', attrs: { width: '1', height: '1' } }] }],
    },
    { tag: 'svg', attrs: { width: 100, height: 100 }, children: [{ tag: 'use', attrs: { href: '#missing' } }] },
    {
      tag: 'svg',
      attrs: { width: 100, height: 100 },
      children: [{ tag: 'rect', attrs: { width: '0', height: '0' } }],
    },
    { tag: 'svg', attrs: { width: 100, height: 100 }, children: [{ tag: 'line' }] },
    { tag: 'svg', attrs: { width: 100, height: 100 }, children: [{ tag: 'constructor' }] },
    { tag: 'svg', attrs: { width: 100, height: 100 }, children: [42] },
    { tag: 'svg', attrs: { width: 100, height: 100 }, children: [{ tag: 'g', attrs: 'nope' }] },
    {
      tag: 'svg',
      attrs: { width: 100, height: 100 },
      children: [
        { tag: 'g', attrs: { fill: 7 }, children: [{ tag: 'rect', attrs: { width: '1', height: '1' } }] },
      ],
    },
    {
      tag: 'svg',
      attrs: { width: 100, height: 100, viewBox: '0 0 0 10' },
      children: [{ tag: 'rect', attrs: { width: '1', height: '1' } }],
    },
    {
      tag: 'svg',
      attrs: { width: 100, height: 100 },
      children: [{ tag: 'text', children: ['bad\u0000text'] }],
    },
  ];
  for (const raw of cases) {
    assert.throws(() => widgetVector(raw), JSON.stringify(raw)?.slice(0, 120));
  }
});

test('enforces depth, node and total size limits', () => {
  let deep: Record<string, unknown> = { tag: 'rect', attrs: { width: '1', height: '1' } };
  for (let i = 0; i < 70; i++) deep = { tag: 'g', children: [deep] };
  assert.throws(
    () => widgetVector({ tag: 'svg', attrs: { width: 100, height: 100 }, children: [deep] }),
    /depth/,
  );

  const many = Array.from({ length: 10_001 }, () => ({
    tag: 'rect',
    attrs: { width: '1', height: '1' },
  }));
  assert.throws(() => widgetVector({ tag: 'svg', attrs: { width: 100, height: 100 }, children: many }), /node/);

  const huge = {
    tag: 'svg',
    attrs: { width: 100, height: 100 },
    children: [{ tag: 'text', children: ['a'.repeat(2 * 1024 * 1024 + 1)] }],
  };
  assert.throws(() => widgetVector(huge), /size/);
});

test('bounds PNG decoding and keeps composite diagrams static', () => {
  const svg = widgetVector(
    vector([{ tag: 'constructor' }, { tag: 'svg', children: [{ tag: 'circle', attrs: { r: '4' } }] }]),
  );
  assert.match(svg, /<svg><circle r="4"/);
  assert.doesNotMatch(svg, /constructor|function/);
  const bytes = Buffer.alloc(52);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(bytes);
  const url = () => 'data:image/png;base64,' + bytes.toString('base64');
  assert.throws(() => widgetPNG(url()));
  bytes.writeUInt32BE(8000, 16);
  bytes.writeUInt32BE(8000, 20);
  assert.throws(() => widgetPNG(url()));
  bytes.writeUInt32BE(40, 20);
  assert.deepEqual(widgetPNG(url()), bytes);
  assert.throws(() => widgetPNG('data:text/html;base64,' + bytes.toString('base64')));
});
