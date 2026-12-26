import { parseArgs } from 'node:util';

export function packageIdentity(candidate) {
  const bundleId = 'dev.friend.desktop.pi';
  if (candidate === undefined) return { productName: 'Friend', bundleId };
  if (candidate.length > 56 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(candidate)) {
    throw new Error('Candidate must be 1–56 ASCII letters, digits, or hyphen-separated segments.');
  }
  const tag = candidate.toLowerCase();
  return { productName: `Friend-Pi-${tag}`, bundleId: `${bundleId}.candidate.${tag}` };
}

export function parsePackageOptions(args) {
  const { values } = parseArgs({
    args,
    options: {
      candidate: { type: 'string' },
      out: { type: 'string' },
      sign: { type: 'string' },
    },
  });
  const { candidate, out, sign } = values;
  if (candidate === undefined) {
    if (out !== undefined || sign !== undefined) throw new Error('--out and --sign require --candidate.');
    return {};
  }
  packageIdentity(candidate);
  if (!out || !['ad-hoc', 'local-certificate'].includes(sign)) {
    throw new Error('Use --candidate <task-run-revision> --out <directory> --sign <ad-hoc|local-certificate>.');
  }
  return { candidate, out, sign };
}
