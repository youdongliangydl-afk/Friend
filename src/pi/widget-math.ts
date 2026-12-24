import { compileFormula } from './generated-ui';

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
    if (/(?:^|[=:\s])(?:NaN|[+-]?Infinity)(?:\b|$)/.test(text))
      problems.add('画面出现 NaN 或 Infinity，请检查边界值。');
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
