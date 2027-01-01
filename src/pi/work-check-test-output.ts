import { stripVTControlCharacters } from 'node:util';
import { shellSegments } from '../tools/shell';

export const nonExecutingTestOption = /(?:^|\s)['"]?(?:-h|--help|--version|--list(?:Tests|-tests)?|--collect-?only|--co|--test-name-pattern|--dry-run|--if-present)(?=['"]?(?:\s|=|$))/iu;

export function testOutputState(output: string): 'failed' | 'empty' | undefined {
  const text = stripVTControlCharacters(output);
  // Read the runner's summary rather than matching words in a test name or console log.
  const node = [...text.matchAll(/^([#ℹ])[ \t]+tests[ \t]+(\d+)[ \t]*\r?\n(?:\1[ \t]+suites[ \t]+\d+[ \t]*\r?\n)?\1[ \t]+pass[ \t]+(\d+)(?:[ \t]*\r?\n\1[ \t]+fail[ \t]+(\d+))?/gmu)];
  const jest = /^(?:Test Suites|Tests):[^\r\n]*\b[1-9]\d*[ \t]+failed(?=[ \t]*(?:,|$))/mu;
  const pytest = /^[ \t=]*(?:\d+ \w+, )*[1-9]\d* failed(?:, [^\r\n]+)? in \d+(?:\.\d+)?s[ \t=]*$/mu;
  const unittest = /^FAILED \((?:failures|errors)=[1-9]\d*\b/mu;
  if (node.some((summary) => Number(summary[4]) > 0) || jest.test(text) || pytest.test(text) || unittest.test(text))
    return 'failed';
  if (node.length) return node.every((summary) => summary[2] === '0' || summary[3] === '0') ? 'empty' : undefined;
  if (/^[ \t]*(?:no tests? (?:(?:were )?(?:found|run|collected|executed)|ran)|(?:ran|running|collected|executed)[ \t]+0[ \t]+(?:tests?|items?)|0 tests? (?:passed|run|collected))\b|^[ \t]*[#ℹ]?[ \t]*(?:tests?|passes|pass|passed)[ \t]*[:=]?[ \t]*0[ \t]*$|^[ \t]*未(?:发现|运行|执行)测试/imu.test(text))
    return 'empty';
}

export function reportOnlyCommand(command: string) {
  return shellSegments(command).every((part) => /^(?:[:#]|true(?:\s|$)|exit\s+0(?:\s|$)|(?:echo|printf)(?:\s|$))/u.test(part));
}

/** A passing exit needs a positive runner summary or a verified single diagnostic. */
export function reportsSuccessfulTests(output: string) {
  const text = stripVTControlCharacters(output);
  const node = /^([#ℹ])[ \t]+tests[ \t]+[1-9]\d*[ \t]*\r?\n(?:\1[ \t]+suites[ \t]+\d+[ \t]*\r?\n)?\1[ \t]+pass[ \t]+[1-9]\d*[ \t]*\r?\n\1[ \t]+fail[ \t]+0[ \t]*$/mu;
  const jest = /^Tests:[ \t]*(?:\d+[ \t]+skipped,[ \t]*)?[1-9]\d*[ \t]+passed,[ \t]*[1-9]\d*[ \t]+total[ \t]*$/mu;
  const vitest = /^[ \t]*Tests[ \t]+[1-9]\d* passed(?:[ \t]*\|[ \t]*\d+ skipped)?[ \t]*\([1-9]\d*\)[ \t]*$/mu;
  const pytest = /^[ \t=]*(?:\d+ \w+, )*[1-9]\d* passed(?:, \d+ (?:skipped|warnings?|xfailed|deselected))* in \d+(?:\.\d+)?s[ \t=]*$/mu;
  const unittest = /^Ran ([1-9]\d*) tests? in \d+(?:\.\d+)?s[ \t]*\r?\n(?:[ \t]*\r?\n)*OK(?: \(skipped=(\d+)\))?[ \t]*$/mu.exec(text);
  return node.test(text) || jest.test(text) || vitest.test(text) || pytest.test(text) ||
    (!!unittest && Number(unittest[1]) > Number(unittest[2] ?? 0));
}
