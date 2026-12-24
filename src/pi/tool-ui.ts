import { generatedUISchema, validateGeneratedUI } from './generated-ui';
import { Type } from 'typebox';
import { readWidget, widgetLimit } from './widget';
import type { ToolFactory } from './tool-execution';

export function addGeneratedUITool(add: ToolFactory) {
  add(
    'show_ui',
    'Present an interactive visual when it helps the user compare data or explore a calculation. ' +
      'For kind=table, supply columns [{label,type:"text"|"number",unit?}] and matching rows of primitive values; use null for unknown values. ' +
      'Optional view is table, bar, or line. The user can filter, sort, select, edit and summarize rows. ' +
      'For kind=calculator, supply sliders [{id,label,min,max,step,value,unit?}] and metrics [{label,formula,unit?,decimals?}]. ' +
      'Formulas use numeric literals, slider IDs, + - * / and parentheses. Use a positive step that divides the range into at most 1000000 steps. ' +
      'Always supply a descriptive title and explain assumptions in description when needed. ' +
      'Use only JSON data. The card runs locally, and the user can put their selection or calculation into a draft to continue the conversation.',
    generatedUISchema,
    async (_id, input) => {
      const card = validateGeneratedUI(input);
      return { message: JSON.stringify(card), details: { kind: card.kind, title: card.title } };
    },
  );
}

export type CheckWidget = (html: string, signal: AbortSignal) => Promise<void>;
export function addWidgetTool(add: ToolFactory, check?: CheckWidget) {
  add(
    'show_widget',
    'Render ONE live interactive answer inline. One call completes the visual, do not regenerate or call other tools to display it. Keep concise (~3000 characters). Use one HTML fragment: inline CSS, static responsive SVG with ids on moving parts, native controls, then a complete script. No placeholders or ellipses. ' +
      'Use readable labels, transparent background, currentColor and prefers-color-scheme. Use native inputs with stable ids and input/change events to restore controls. ' +
      'Run initialization immediately at the end (not DOMContentLoaded), use an IIFE, and provide pause for motion. Bind each slider with oninput=update and call update() once. Check units and default values in JS; update ALL readouts from one compute function. No external resources, links, network, storage, secrets, forms to submit or desktop APIs. Title names the subject only. Use short control labels and live outputs, no static computed results or explanatory paragraphs. Put the explanation in your reply, carefully distinguishing fixed inputs from changing quantities.',
    Type.Object(
      {
        title: Type.String({ minLength: 1, maxLength: 100 }),
        html: Type.String({ minLength: 1, maxLength: widgetLimit }),
      },
      { additionalProperties: false },
    ),
    async (_id, input, signal) => {
      const widget = readWidget(input);
      if (!widget)
        throw Error('交互视图不完整或包含外部资源。请提供完整、自包含的 HTML 片段，使用内联样式和脚本。');
      await check?.(widget.html, signal);
      return {
        message:
          '交互视图「' +
          widget.title +
          '」已直接交付到本条回复。无需再调用工具或复述数值表格，请用一两句话解释原理，明确哪些量固定、哪些量会变，检查结论是否与程序里使用的公式一致。',
        details: { widget },
      };
    },
  );
}
