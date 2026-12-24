#!/usr/bin/env node
// macOS release icons use only the frontend's canonical SVG.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const directory = join(import.meta.dirname, '..', 'build');
const name = 'icon';
const source = join(directory, name + '.svg');
const digest = () => createHash('sha256').update(readFileSync(source)).digest('hex');
const sha256 = digest();
const scratch = mkdtempSync(join(directory, '.icon-'));
const iconset = join(scratch, 'Friend.iconset');
const icon = join(scratch, 'icon.icns');
const run = (tool, args) => execFileSync('/usr/bin/' + tool, args, { encoding: 'utf8' });
try {
  const master = join(scratch, 'master.png');
  run('sips', ['-s', 'format', 'png', '-z', '1024', '1024', source, '--out', master]);
  mkdirSync(iconset);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const px = size * scale;
      const target = join(iconset, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`);
      run('sips', ['-z', String(px), String(px), master, '--out', target]);
      const png = readFileSync(target);
      if (png.readUInt32BE(16) !== px || png.readUInt32BE(20) !== px || png[25] !== 6) {
        throw new Error('Expected a square RGBA icon at ' + target);
      }
    }
  }
  run('iconutil', ['-c', 'icns', iconset, '-o', icon]);
  if (digest() !== sha256) throw new Error('build/icon.svg changed during icon generation');
  renameSync(icon, join(directory, name + '.icns'));
  console.log('Friend icon source SHA-256 ' + sha256);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
