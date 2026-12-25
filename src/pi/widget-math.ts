import { compileFormula } from './generated-ui';
import type { WidgetSample } from './widget';

export function invalidReadout(text: string) {
  return /(?:^|[=:\s])(?:NaN|[+-]?Infinity)(?:\b|$)/.test(text.replaceAll('−', '-').replaceAll('＝', '='));
}

const label = /^[\p{L}_][\p{L}\p{N}_]{0,23}$/u;
const decimal = /^\d+(?:\.\d+)?$/;

function labelledNumber(text: string, name: string) {
  // Names come exclusively from the identifier grammar above.
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${name}\\s*[:：=＝]?\\s*(\\d+(?:\\.\\d+)?)(?!\\d|[.,]\\d|[eE][+-]?\\d|\\s*[%％‰])`, 'gu');
  const readings = new Set([...text.matchAll(pattern)].map(match => match[1]));
  return readings.size === 1 ? [...readings][0] : undefined;
}

// A slider with only an internal id can still be identified when the question
// names it, gives its initial value and the probe observes just that one input.
function sliderReadings(name: string, samples: WidgetSample[], question: string) {
  const initial = /^初始画面 ([^=，,]{1,28})=(\d+(?:\.\d+)?)$/.exec(samples[0].control);
  const moved = /^(.+?): (\d+(?:\.\d+)?) → (\d+(?:\.\d+)?)$/.exec(samples[1].control);
  if (!initial || !moved || initial[1] !== moved[1] || Number(initial[2]) !== Number(moved[2])) return;
  if (initial[1] !== name) {
    const request = new RegExp(`(?:滑杆|滑块|slider)[^。！？，,\\n]{0,16}${name}\\s*[,，(（]?\\s*(?:初始值?|默认值?|initially)\\s*(?:为|=|:|：)?\\s*(\\d+(?:\\.\\d+)?)`, 'giu');
    const values = [...question.matchAll(request)];
    if (values.length !== 1 || Number(values[0][1]) !== Number(initial[2])) return;
  }
  return [initial[2], moved[3]];
}

const halfStep = (value: string) => 0.5 * 10 ** -(value.split('.')[1]?.length ?? 0);

function productAt(terms: string[], inputs: Map<string, string[]>, state: number) {
  let low = 1, high = 1, center = 1;
  for (let i = 0; i < terms.length; i += 2) {
    const literal = decimal.test(terms[i]);
    const value = literal ? terms[i] : inputs.get(terms[i])?.[state];
    if (value === undefined) return;
    const n = Number(value);
    const half = literal ? 0 : halfStep(value);
    if (n - half <= 0) return;
    const divide = i > 0 && /[/÷]/.test(terms[i - 1]);
    low *= divide ? 1 / (n + half) : n - half;
    high *= divide ? 1 / (n - half) : n + half;
    center *= divide ? 1 / n : n;
  }
  if (Number.isFinite(high)) return { low, high, center };
}

// Check a printed multiplicative equation against its own named output in
// two states. Positive factors make interval bounds sufficient for rounding.
export function printedProductIssue(samples: WidgetSample[], question: string): string | undefined {
  if (samples.length < 2) return;
  const states = samples.slice(0, 2);
  for (const line of states[0].text.split(/[\n|｜；;。]/).map(s => s.trim())) {
    if (line.length > 140 || !line || !states[1].text.includes(line)) continue;
    const equation = line.split(/\s*[=＝]\s*/);
    if (equation.length !== 2 || !label.test(equation[0])) continue;
    const [output, expression] = equation;
    const terms = expression.split(/\s*([*×·÷/])\s*/);
    if (terms.length < 3 || terms.length > 19) continue;
    const factors = terms.filter((_, i) => i % 2 === 0);
    if (!factors.some(t => decimal.test(t)) || !factors.some(t => label.test(t)) ||
        !factors.every(t => decimal.test(t) || (label.test(t) && t !== output))) continue;
    const inputs = new Map<string, string[]>();
    for (const name of new Set(factors.filter(t => label.test(t)))) {
      const [a, b] = states.map(s => labelledNumber(s.text, name));
      const pair = a !== undefined && b !== undefined ? [a, b] : sliderReadings(name, states, question);
      if (pair) inputs.set(name, pair);
    }
    const [first, second] = states.map(s => labelledNumber(s.text, output));
    if (first === undefined || second === undefined || Number(first) === Number(second) ||
        ![...inputs.values()].some(([a, b]) => Number(a) !== Number(b))) continue;
    const checks: string[] = [];
    for (const [state, reading] of [first, second].entries()) {
      const product = productAt(terms, inputs, state);
      if (!product) break;
      const tolerance = halfStep(reading) + 1e-9 * Math.max(1, product.high);
      if (Number(reading) < product.low - tolerance || Number(reading) > product.high + tolerance)
        checks.push(`第 ${state + 1} 组约为 ${Number(product.center.toPrecision(7))}，显示 ${reading}`);
    }
    if (checks.length === 2) return `画面公式「${line}」与两组读数不一致。${checks.join('；')}。请核对公式系数、单位和读数。`;
  }
}

// Check complete, literal arithmetic only. A fragment of an algebraic formula,
// a date, or a unit conversion with missing operands must not block delivery.
export function widgetMathIssues(samples: readonly string[]): string[] {
  const problems = new Set<string>();
  for (const sample of samples.slice(0, 4)) {
    const text = sample
      .slice(0, 1300)
      .replaceAll('×', '*')
      .replaceAll('÷', '/')
      .replaceAll('−', '-')
      .replaceAll('＝', '=');
    if (invalidReadout(text)) problems.add('画面出现 NaN 或 Infinity，请检查边界值。');
    for (const line of text.split(/[\n，；;：:]/)) {
      const parts = line.split('=');
      for (let i = 1; i < parts.length; i++) {
        const left = parts[i - 1].trim();
        const right = parts[i].trim();
        if (
          left.length > 140 ||
          !/^[\d.+*/() %\t-]+$/.test(left) ||
          !/\d[\d.)%]*\s*[+\-*/]/.test(left) ||
          /\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(left)
        )
          continue;
        const exact = right.match(
          /^([+-]?\d+(?:\.(\d+))?)\s*(%?)(?:\s*[a-zA-Z°\u4e00-\u9fff]+(?:\/[a-zA-Z]+)?)?$/,
        );
        if (!exact || exact[1].length > 18) continue;
        let actual: number;
        try {
          const value = compileFormula(left.replace(/(\d+(?:\.\d+)?)\s*%/g, '($1/100)'), [])([]);
          actual = value * (exact[3] ? 100 : 1);
        } catch {
          continue;
        }
        const number = Number(exact[1]);
        const step = 10 ** -(exact[2]?.length ?? 0);
        if (!Number.isFinite(actual)) problems.add('算式 ' + left + ' 无有限结果，请检查除数。');
        else if (Math.abs(actual - number) > step / 2 + 1e-10 * Math.max(1, Math.abs(actual))) {
          const result = Number(actual.toPrecision(10));
          problems.add(
            '画面写成 ' +
              left +
              ' = ' +
              exact[1] +
              exact[3] +
              '，复算约为 ' +
              result +
              exact[3] +
              '。请核对算式、标注和程序。',
          );
        }
        if (problems.size >= 4) return [...problems].slice(0, 4);
      }
    }
  }
  return [...problems].slice(0, 4);
}
