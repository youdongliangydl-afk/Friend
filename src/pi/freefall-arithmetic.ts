/** Parse only the arithmetic facts in a user turn. Window choice and consent
 * are independent checks. No expression from a tool or a window is evaluated. */
export type DesktopCalculation = {
  left: number;
  operator: '+' | '-' | '×' | '÷';
  right: number;
  expected: number;
  split?: true;
  groups?: number;
  subtotal?: number;
};

const digits = '零一二三四五六七八九';
const numeral = String.raw`(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百千万亿]+(?:点[零〇一二两三四五六七八九]+)?)`;
const group = '(?:小组|组|队|份|个人|人|家|桌|部门|户|班|方|批)';
const unit = '(?:份|个|件|台|张|套|本|包|只|条|杯|支|人|组|箱|天|小时|把|块|批|瓶|盒|袋|辆|次|米|公斤|朵|枝|颗|卷|间|盏|桶|册|公里|升|千克)';
const operators = new Map<string, DesktopCalculation['operator']>([
  ['+', '+'], ['加', '+'], ['加上', '+'], ['-', '-'], ['−', '-'], ['减', '-'], ['减去', '-'],
  ['×', '×'], ['*', '×'], ['x', '×'], ['乘', '×'], ['乘上', '×'], ['乘以', '×'],
  ['÷', '÷'], ['/', '÷'], ['除以', '÷'],
]);

function integer(s: string): number {
  if (/^[零一二三四五六七八九]+$/u.test(s)) return Number(Array.from(s, c => digits.indexOf(c)).join(''));
  for (const [symbol, scale] of [['亿', 1e8], ['万', 1e4]] as const) {
    if (!s.includes(symbol)) continue;
    const parts = s.split(symbol);
    if (parts.length !== 2 || !parts[0]) return NaN;
    const lower = parts[1] ? integer(parts[1]) : 0;
    return lower < scale ? integer(parts[0]) * scale + lower : NaN;
  }
  let sum = 0, limit = 10000, digit = 0;
  for (const char of s) {
    const n = digits.indexOf(char);
    if (n >= 0) {
      if (digit) return NaN;
      digit = n;
      continue;
    }
    const unit = char === '千' ? 1000 : char === '百' ? 100 : 10;
    if (unit >= limit || (!digit && (sum || unit !== 10))) return NaN;
    sum += (digit || 1) * unit;
    digit = 0;
    limit = unit;
  }
  // “一百二” could mean 102 or 120. Ask for a precise number.
  if (digit && limit > 10 && !s.includes('零')) return NaN;
  return sum + digit;
}

function amount(s: string) {
  if (/^\d/u.test(s)) return Number(s.replaceAll(',', ''));
  const [whole, decimal] = s.replaceAll('两', '二').replaceAll('〇', '零').split('点');
  const fraction = decimal ? Number('0.' + Array.from(decimal, c => digits.indexOf(c)).join('')) : 0;
  return integer(whole) + fraction;
}

export function arithmetic(left: number, operator: DesktopCalculation['operator'], right: number,
                    split = false): DesktopCalculation | undefined {
  if (![left, right].every(n => /^\d{1,12}(?:\.\d{1,6})?$/u.test(String(n))) ||
      (operator === '÷' && !right) || (split && !Number.isInteger(right))) return;
  const value = operator === '+' ? left + right : operator === '-' ? left - right :
    operator === '×' ? left * right : left / right;
  if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) return;
  const expected = Number.isSafeInteger(value) ? value : Number(value.toPrecision(15));
  return { left, operator, right, expected, ...(split && { split: true as const }) };
}

export function divided(calculation: DesktopCalculation | undefined, groups: number) {
  if (!calculation || calculation.operator !== '×') return;
  const portion = arithmetic(calculation.expected, '÷', groups, true);
  if (portion) return { ...calculation, groups, subtotal: calculation.expected, expected: portion.expected };
}

/** Numeric literals are checked against the final source, never the assistant's prose. */
export function containsAmounts(source: string, values: number[]) {
  const amounts = Array.from(source.normalize('NFKC').matchAll(new RegExp(numeral, 'gu')), match => amount(match[0]));
  for (const n of values) {
    const at = amounts.indexOf(n);
    if (at < 0) return false;
    amounts.splice(at, 1);
  }
  return true;
}

export function desktopSplit(raw: string) {
  if (!raw || raw.length > 180 || /[\r\n]|不要|别|不用|不许|停止|取消|如果|假设|引用|转述|他说|她说|比如|例如|[“「『"]/u.test(raw)) return;
  const text = raw.replace(/^【语音转写】/u, '').normalize('NFKC').replace(/\s+/gu, '');
  return finalGroup(text);
}

function finalGroup(text: string) {
  const parts = text.split(/(?:等一下|等一等|等等|不对|说错了|我改口|改口|还是改成|改成|改为|换成|换作|重新说)[,。.、!…]*/u);
  const last = parts.at(-1)!;
  // A correction can replace an earlier grouping, not an unrelated task.
  if (parts.slice(0, -1).some(part => part && !new RegExp(numeral + group, 'u').test(part))) return;
  const found = Array.from(last.matchAll(new RegExp('(' + numeral + ')' + group, 'gu')));
  if (found.length !== 1 || !/(?:平摊|平分|均分|分摊|均摊|平均|分成|分给|分到|分[零〇一二两三四五六七八九十\d]|改成|改为|换成|换作|每组|每队|每人|^那)/u.test(text))
    return;
  const remainder = last.replace(found[0][0], '');
  if (/\d|[+×÷*/]|(?:乘以|除以|或者|还是|和|或|到)[一二三四五六七八九十]/u.test(remainder) ||
      !/^(?:那|呢|啊|吧|请|帮我|给|按|再|改|改按|分|成|分到|这个|总额|费用|刚才的|之前的|用|把|上次的|算|一下|平摊|平分|均分|分摊|均摊|平均|每(?:组|队|人|份)|多(?:少|钱)|钱|是|了|一共|应付|需付|要付|[,。?!.])*$/u.test(remainder)) return;
  return amount(found[0][1]);
}

export function desktopCalculation(raw: string, previousTotal?: number): DesktopCalculation | undefined {
  if (!raw || raw.length > 1000 || /[\r\n]/u.test(raw)) return;
  const text = raw.replace(/^【语音转写】/u, '').normalize('NFKC').replace(/\s+/gu, '').toLowerCase()
    .replace(/^(?:在|用|使用)[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)+(?=计算|算)/u, '');
  if (/不要|别(?:算|用|点)|不用|不许|停止|取消|不需要|没让|他说|她说|比如|例如|假设|引用|转述|教程|为什么|怎么(?:算|用)|[“「『"`]/u.test(text)) return;
  if (/点击|按下|键入|输入|填写|追加|写入|查看|读取|截图|翻译|教程|假如|如果|让我|没说|不用|能否|能不能|为何|只有|我来接手|^我|请问|是吗|可以吗/u.test(text)) return;
  if (previousTotal !== undefined) {
    const count = desktopSplit(text);
    if (count !== undefined) return arithmetic(previousTotal, '÷', count, true);
  }

  const explicit = new RegExp('(' + numeral + ')(加上?|减去?|乘[以上]?|除以|[+×÷*x/−-])(' + numeral + ')', 'u').exec(text);
  if (explicit) {
    const after = text.slice(explicit.index + explicit[0].length);
    const split = new RegExp('^(?:÷|/|除以)(' + numeral + ')', 'u').exec(after);
    const other = text.slice(0, explicit.index) + after.slice(split?.[0].length ?? 0);
    if (/[\d+×÷*/−-]|乘|除以|减|[零〇一二两三四五六七八九十百千]+(?:组|队|个|份|元)/u.test(other)) return;
    const first = arithmetic(amount(explicit[1]), operators.get(explicit[2])!, amount(explicit[3]));
    return split ? divided(first, amount(split[1])) : first;
  }
  // A quantity and a unit price have to be separately identified. Two
  // unrelated numbers (e.g. a date and an amount) do not imply multiplication.
  const price = new RegExp('(?:每一?(' + unit + ')|单价)(?:为|是|按|算|:|要|价格|人民币|¥)*(' + numeral + ')', 'u').exec(text);
  if (!price) return;
  const remaining = text.replace(price[0], '');
  const count = new RegExp('(' + numeral + ')(' + unit + ')', 'u').exec(remaining);
  if (!count || (price[1] && count[2] !== price[1])) return;
  const extra = remaining.replace(count[0], '');
  if (/\d|[+×÷*/−-]|或者|还是|不对|改成|改为|每(?:个|份|件|人)/u.test(extra) ||
      new RegExp(numeral + unit, 'u').test(extra)) return;
  return arithmetic(amount(count[1]), '×', amount(price[2]));
}

/** Common AX names in the selected calculation window. Never do substring
 * matching: the button “13” cannot stand in for a click on “3”. */
export function arithmeticButton(label: string): string | undefined {
  const key = label.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, '')
    .replace(/^(?:数字|按键|按钮|digit|number)/u, '').replace(/(?:按钮|键|button)$/u, '');
  if (/^[0-9]$/u.test(key)) return key;
  if (/^[零〇一二两三四五六七八九]$/u.test(key)) return String(amount(key));
  if (/^(?:=|等于|等号|结果|equals?)$/u.test(key)) return '=';
  if (/^(?:\.|小数点|decimal(?:point)?)$/u.test(key)) return '.';
  if (/^(?:加号|plus|add)$/u.test(key)) return '+';
  if (/^(?:减号|minus|subtract)$/u.test(key)) return '-';
  if (/^(?:乘号|times|multiply)$/u.test(key)) return '×';
  if (/^(?:除|除号|divide)$/u.test(key)) return '÷';
  return operators.get(key);
}
