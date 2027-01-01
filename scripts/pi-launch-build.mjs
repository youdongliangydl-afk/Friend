import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

// Translate only the small SVG subset in index.html. Fail the build if the artwork
// needs primitives or transforms not supported by the native drawing code.
const commands = {
  M: ['MoveToPoint', 2], L: ['AddLineToPoint', 2], H: ['AddLineToPoint', 1],
  V: ['AddLineToPoint', 1], C: ['AddCurveToPoint', 6], Q: ['AddQuadCurveToPoint', 4],
  Z: ['CloseSubpath', 0],
};
function pathSource(d) {
  const tokens = d.match(/[A-Z]|-?\d+(?:\.\d+)?/g);
  assert(tokens && tokens.join('') === d.replace(/\s/g, ''), 'Unsupported launch SVG path');
  let x = 0, y = 0;
  const lines = [];
  while (tokens.length) {
    const op = tokens.shift();
    assert(Object.hasOwn(commands, op), 'Unsupported launch SVG command: ' + op);
    const [name, count] = commands[op];
    const args = tokens.splice(0, count).map(Number);
    assert(args.length === count && args.every(Number.isFinite), 'Incomplete launch SVG path');
    if (op === 'V') args.unshift(x);
    if (op === 'H') args.push(y);
    if (args.length) [x, y] = args.slice(-2);
    lines.push('CGPath' + name + '(p' + (count ? ',&svg,' + args : '') + ');');
  }
  return lines.join('\n');
}

export function cupSource(html) {
  const group = html.toString().match(/<g id="friend-cup" fill="currentColor" transform="translate\(989 -18\) scale\(-1 1\) rotate\(-13 497 530\)">([\s\S]*?)<\/g>/);
  assert(group, 'The launch SVG transform must match launch.mm');
  const colors = new Map([['currentColor', 'ink'], ['none', 'nullptr'], ['var(--pi-paper)', 'paper']]);
  const drops = new Map([['splash-small', 'small'], ['splash-tall', 'tall']]);
  const lines = [];
  let count = 0;
  const rest = group[1].replace(/<(path|circle) ([^>]+)\/>/g, (_, kind, attrs) => {
    const a = Object.fromEntries([...attrs.matchAll(/([\w-]+)="([^"]+)"/g)].map(([, key, value]) => [key, value]));
    const fill = colors.get(a.fill ?? 'currentColor'), stroke = colors.get(a.stroke ?? 'none');
    const width = Number(a['stroke-width'] ?? 0);
    assert(fill && stroke && Number.isFinite(width) && !a.transform, 'Unsupported launch SVG style');
    lines.push('{ CGMutablePathRef p = CGPathCreateMutable();');
    if (kind === 'circle') {
      const [x, y, r] = [a.cx, a.cy, a.r].map(Number);
      assert([x, y, r].every(Number.isFinite) && r > 0, 'Invalid launch SVG circle');
      lines.push('CGPathAddEllipseInRect(p,&svg,CGRectMake(' + [x - r, y - r, 2 * r, 2 * r] + '));');
    } else {
      lines.push(pathSource(a.d));
    }
    const target = drops.get(a.id);
    drops.delete(a.id);
    lines.push((target ? target + ' = ' : '') + 'shape(p,' + [fill, stroke, width] + '); CGPathRelease(p); }');
    count++;
    return '';
  });
  assert(!rest.trim() && count === 9 && !drops.size, 'Unexpected launch SVG layers');
  return lines.join('\n') + '\n';
}

export async function buildNativeLaunch(root, temp, html) {
  const include = resolve(dirname(process.execPath), '../include/node');
  try {
    await access(join(include, 'node_api.h'));
  } catch (cause) {
    throw new Error('Building the macOS launch module requires Node-API headers in ' + include, { cause });
  }
  await writeFile(join(temp, 'cup.inc'), cupSource(html));
  const binary = join(temp, 'launch.node');
  execFileSync('/usr/bin/clang++', [
    '-arch', process.arch === 'arm64' ? 'arm64' : 'x86_64', '-mmacosx-version-min=14.0',
    '-std=c++17', '-fobjc-arc', '-O2', '-Wall', '-Wextra', '-Werror',
    '-DNAPI_VERSION=8', '-I' + include, '-I' + temp, '-bundle', '-undefined', 'dynamic_lookup',
    'src/pi/native/launch.mm', '-framework', 'AppKit', '-framework', 'CoreText', '-framework', 'QuartzCore',
    '-o', binary,
  ], { cwd: root, stdio: 'inherit', env: { ...process.env, TMPDIR: temp } });
  const bytes = await readFile(binary);
  if (bytes.includes(Buffer.from(root + sep))) throw Error('Native build contains a local checkout path: launch.node');
  return bytes;
}
