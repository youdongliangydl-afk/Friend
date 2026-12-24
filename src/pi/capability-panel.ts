import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';

const text = (maxLength: number) =>
  Type.String({ minLength: 1, maxLength, pattern: '^[^\\u0000-\\u001f\\u007f]+$' });
const field = Type.Object(
  {
    key: Type.String({ pattern: '^[a-zA-Z][a-zA-Z0-9_]{0,49}$' }),
    label: text(60),
    kind: Type.Union([
      Type.Literal('number'),
      Type.Literal('text'),
      Type.Literal('textarea'),
      Type.Literal('json'),
      Type.Literal('toggle'),
      Type.Literal('select'),
    ]),
    initial: Type.Optional(Type.Unknown()),
    options: Type.Optional(Type.Array(text(80), { minItems: 1, maxItems: 40, uniqueItems: true })),
  },
  { additionalProperties: false },
);
export const panelSchema = Type.Object(
  {
    title: text(80),
    submit: text(32),
    view: Type.Union([
      Type.Literal('auto'),
      Type.Literal('text'),
      Type.Literal('table'),
      Type.Literal('bar'),
      Type.Literal('line'),
    ]),
    fields: Type.Array(field, { minItems: 1, maxItems: 16 }),
  },
  {
    additionalProperties: false,
    description:
      'Optional interactive panel, rendered immediately when the capability is saved. Use labels in the user language. Each field.key becomes input[key]. Use initial values and types matching the saved tests. Charts require a list of records with numeric data. No markup, scripts, network or links.',
  },
);
export type CapabilityPanelSpec = Static<typeof panelSchema>;
export type CapabilityPanelField = CapabilityPanelSpec['fields'][number];

export function validatePanel(value: unknown): CapabilityPanelSpec {
  if (!Check(panelSchema, value))
    throw Error('Invalid panel: supply title, submit, view and 1–16 typed fields');
  const panel = value as CapabilityPanelSpec;
  if (!panel.title.trim() || !panel.submit.trim()) throw Error('Panel title and submit label are required');
  const keys = new Set<string>(),
    labels = new Set<string>();
  for (const f of panel.fields) {
    const { key, kind, options, initial } = f;
    if (
      Object.hasOwn(Object.prototype, key) ||
      key === 'prototype' ||
      keys.has(key) ||
      labels.has(f.label.trim()) ||
      !f.label.trim()
    )
      throw Error('Invalid or duplicate panel field: ' + key);
    keys.add(key);
    labels.add(f.label.trim());
    if (kind === 'select' ? !options?.length || options.some((o) => !o.trim()) : options !== undefined)
      throw Error('Only select fields require non-empty options');
    if (initial === undefined) continue;
    const ok =
      kind === 'number'
        ? Number.isFinite(initial)
        : kind === 'toggle'
          ? typeof initial === 'boolean'
          : kind === 'select'
            ? typeof initial === 'string' && options?.includes(initial)
            : kind === 'json' || typeof initial === 'string';
    if (!ok) throw Error('Invalid initial value for ' + key);
  }
  return panel;
}
