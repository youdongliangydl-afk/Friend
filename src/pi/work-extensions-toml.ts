/* Project resource inspection only. Unrecognized TOML values stay opaque and
 * this parser never resolves variables or config includes. */
export const OPAQUE_TOML_VALUE = Symbol('unsupported TOML value');

interface Table {
  valid: boolean;
  fields: Map<string, unknown>;
}

function scanToml(input: string) {
  const statements: string[] = [];
  let current = '';
  let quote = '';
  let square = 0;
  let curly = 0;
  for (let index = 0; index < input.length; index++) {
    const char = input[index];
    if (quote) {
      if (char === '\\' && quote.startsWith('"')) {
        current += char + (input[++index] ?? '');
      } else if (input.startsWith(quote, index)) {
        current += quote;
        index += quote.length - 1;
        quote = '';
      } else {
        current += char;
      }
      continue;
    }
    if (char === '#') {
      while (index + 1 < input.length && input[index + 1] !== '\n') index++;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = input.startsWith(char.repeat(3), index) ? char.repeat(3) : char;
      index += quote.length - 1;
      current += quote;
      continue;
    }
    if (char === '[') square++;
    if (char === ']') square--;
    if (char === '{') curly++;
    if (char === '}') curly--;
    if (char === '\n' && square <= 0 && curly <= 0) {
      if (current.trim()) statements.push(current.trim());
      current = '';
      square = curly = 0;
    } else {
      current += char;
    }
  }
  if (current.trim()) statements.push(current.trim());
  return { statements, complete: !quote && square === 0 && curly === 0 };
}

function basicString(value: string) {
  const replacements: Record<string, string> = {
    b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\',
  };
  let invalid = false;
  const decoded = value.replace(/\\(?:u([\da-fA-F]{4})|U([\da-fA-F]{8})|([\s\S])|$)/gu, (_, short, long, escape) => {
    if (short || long) {
      const char = Number.parseInt(short ?? long, 16);
      if (char <= 0x10ffff && (char < 0xd800 || char > 0xdfff)) return String.fromCodePoint(char);
    }
    if (escape && Object.hasOwn(replacements, escape)) return replacements[escape];
    invalid = true;
    return '';
  });
  return invalid ? OPAQUE_TOML_VALUE : decoded;
}

const oneString = /"(?:[^"\\\r\n]|\\[^\r\n])*"|'[^'\r\n]*'/uy;

function tomlValue(raw: string): unknown {
  if (raw === 'true' || raw === 'false') return raw === 'true';
  if (raw.startsWith('"""') && raw.endsWith('"""') && raw.length >= 6)
    return basicString(raw.slice(3, -3).replace(/^\r?\n/u, '').replace(/\\[ \t]*\r?\n\s*/gu, ''));
  if (raw.startsWith("'''") && raw.endsWith("'''") && raw.length >= 6)
    return raw.slice(3, -3).replace(/^\r?\n/u, '');
  oneString.lastIndex = 0;
  if (oneString.exec(raw)?.[0] === raw)
    return raw.startsWith('"') ? basicString(raw.slice(1, -1)) : raw.slice(1, -1);
  if (raw.startsWith('[') && raw.endsWith(']')) {
    const values: string[] = [];
    const inside = raw.slice(1, -1);
    let cursor = 0;
    while (cursor < inside.length) {
      while (/\s/u.test(inside[cursor] ?? '')) cursor++;
      if (cursor === inside.length) return values;
      oneString.lastIndex = cursor;
      const match = oneString.exec(inside);
      if (!match) return OPAQUE_TOML_VALUE;
      const value = tomlValue(match[0]);
      if (typeof value !== 'string') return OPAQUE_TOML_VALUE;
      values.push(value);
      cursor += match[0].length;
      while (/\s/u.test(inside[cursor] ?? '')) cursor++;
      if (cursor === inside.length) return values;
      if (inside[cursor++] !== ',') return OPAQUE_TOML_VALUE;
    }
    return values;
  }
  return OPAQUE_TOML_VALUE;
}

// Resource sections have simple bare or quoted name components. Preserve the
// rest of the document as opaque sections so unrelated settings cannot be merged in.
function tablePath(raw: string) {
  const names: string[] = [];
  let remaining = raw.trim();
  while (remaining) {
    const item = /^(?:([A-Za-z0-9_-]+)|"([A-Za-z0-9_-]+)"|'([A-Za-z0-9_-]+)')\s*(\.|$)/u.exec(remaining);
    if (!item) return;
    names.push(item[1] ?? item[2] ?? item[3]);
    remaining = remaining.slice(item[0].length).trimStart();
    if (item[4] && !remaining) return;
  }
  return names.length ? names.join('.') : undefined;
}

export function projectToml(content: string): Map<string, Table> {
  let table: Table | undefined = { valid: true, fields: new Map() };
  const tables = new Map<string, Table>([['', table]]);
  const { statements, complete } = scanToml(content.replace(/^\uFEFF/u, ''));
  for (const statement of statements) {
    if (statement.startsWith('[')) {
      const header = /^\[([^\[\]\r\n]+)\]$/u.exec(statement);
      const path = header && tablePath(header[1]);
      table = undefined;
      if (!path) continue;
      const previous = tables.get(path);
      if (previous) {
        previous.valid = false;
        continue;
      }
      table = { valid: true, fields: new Map() };
      tables.set(path, table);
      continue;
    }
    if (!table) continue;
    const field = /^([A-Za-z0-9_-]+)\s*=\s*([\s\S]+)$/u.exec(statement);
    if (!field || table.fields.has(field[1])) {
      table.valid = false;
      continue;
    }
    table.fields.set(field[1], tomlValue(field[2]));
  }
  if (!complete && table) table.valid = false;
  return tables;
}
