import {
  evaluateGeneratedCalculator, formatGeneratedNumber, parseGeneratedNumber, validSliderValue,
  type GeneratedCalculator, type GeneratedSlider,
} from '../generated-ui';

export interface SliderInput {
  raw: string;
  value: number;
}

export interface CalculationTrial {
  inputs: SliderInput[];
  baseline: number[];
  applied: boolean;
}

const asInput = (value: number): SliderInput => ({ raw: String(value), value });

export function initialTrial(card: GeneratedCalculator): CalculationTrial {
  return {
    inputs: card.sliders.map(s => asInput(s.trial ?? s.value)),
    baseline: card.sliders.map(s => s.value),
    applied: false,
  };
}

export function sliderNumber(slider: GeneratedSlider, raw: string) {
  const parsed = parseGeneratedNumber(raw);
  return validSliderValue(slider, parsed) ? parsed : undefined;
}

export function changeTrial(card: GeneratedCalculator, trial: CalculationTrial, index: number, raw: string) {
  // Keep incomplete input verbatim. Only a valid value may move the chart.
  const inputs = trial.inputs.map((input, i) =>
    i === index ? { raw, value: sliderNumber(card.sliders[i], raw) ?? input.value } : input,
  );
  return { ...trial, inputs };
}

export function trialPreview(card: GeneratedCalculator, trial: CalculationTrial) {
  const { inputs, baseline } = trial;
  const values = inputs.map(input => input.value);
  const invalid = inputs.some((input, i) => sliderNumber(card.sliders[i], input.raw) === undefined);
  const results = evaluateGeneratedCalculator(card, values);
  const original = evaluateGeneratedCalculator(card, baseline);
  const ready = !invalid && results.every(n => n !== null);
  const changed = values.some((value, i) => value !== baseline[i]);
  return { values, results, original, invalid, ready, changed, canApply: ready && changed };
}

// Apply and restore never change the tool receipt, a linked draft or a source file.
export function applyTrial(card: GeneratedCalculator, trial: CalculationTrial): CalculationTrial {
  const { canApply, values } = trialPreview(card, trial);
  return canApply ? { inputs: values.map(asInput), baseline: values, applied: true } : trial;
}

export function restoreTrial(trial: CalculationTrial): CalculationTrial {
  return { ...trial, inputs: trial.baseline.map(asInput) };
}

export function trialDelta(base: number | null, value: number | null, unit?: string, decimals?: number) {
  if (base === null || value === null) return '无法比较';
  const difference = value - base;
  if (!Number.isFinite(difference)) return '差额超出范围';
  if (!difference) return '无变化';
  const amount = formatGeneratedNumber(Math.abs(difference), decimals);
  if (amount === formatGeneratedNumber(0, decimals)) return '小于显示精度';
  return (difference > 0 ? '+' : '−') + amount + (unit ? ' ' + unit : '');
}
