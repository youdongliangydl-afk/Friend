import assert from 'node:assert/strict';
import test from 'node:test';
import { Type } from 'typebox';
import { Check } from 'typebox/value';
import { validateToolArguments } from '@earendil-works/pi-ai';
import { panelSchema } from '../src/pi/capability-panel';
import { generatedUISchema } from '../src/pi/generated-ui';

test('compact literal choices keep every UI and capability panel option under both validators', () => {
  for (const [root, field, choices] of [
    [generatedUISchema, 'kind', ['table', 'calculator']],
    [generatedUISchema, 'columns.items.properties.type', ['text', 'number']],
    [generatedUISchema, 'view', ['table', 'bar', 'line']],
    [panelSchema, 'fields.items.properties.kind', ['number', 'text', 'textarea', 'json', 'toggle', 'select']],
    [panelSchema, 'view', ['auto', 'text', 'table', 'bar', 'line']],
  ] as const) {
    const schema = field.split('.').reduce<object>((p,k) => Reflect.get(p,k), root.properties);
    assert.deepEqual(JSON.parse(JSON.stringify(schema)), { type: 'string', enum: choices });
    const old = Type.Union(choices.map(c => Type.Literal(c)));
    function sdk(property: object, value: unknown) {
      const parameters = { type: 'object' as const, required: ['x'], properties: { x: property } };
      try {
        return validateToolArguments({ name: 'fixture', description: 'test', parameters },
          { id: '1', type: 'toolCall', name: 'fixture', arguments: { x: value as string } });
      } catch { return 'rejected'; }
    }
    for (const x of [...choices, null, false, 1, '', 'other', choices[0].toUpperCase(), [choices[0]], {}]) {
      assert.equal(Check(schema, x), Check(old, x));
      assert.deepEqual(sdk(schema,x), sdk(old,x));
    }
  }
});
