// Use the existing Friend local certificate and the same private temporary-keychain helper.
import { execFileSync } from 'node:child_process';
import { randomBytes, X509Certificate } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { access, chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const bundleId = 'dev.friend.desktop.pi';
// Reuse the existing private signing identity when updating an installed copy.
const support = join(homedir(), 'Library', 'Application Support');
const previous = join(support, 'Forest Build Signing');
const signingDirectory = existsSync(join(previous, 'identity', 'certificate.pem'))
  ? previous : join(support, 'Friend Build Signing');

async function checkPrivate(path, directory = false) {
  const file = await lstat(path);
  if (
    file.uid !== process.getuid() ||
    file.mode & 0o077 ||
    (directory ? !file.isDirectory() : !file.isFile())
  ) {
    throw new Error('Build signing storage must be private and owned by the current user: ' + path);
  }
}

async function prepareSigningIdentity(signingDirectory) {
  await mkdir(signingDirectory, { recursive: true, mode: 0o700 });
  await checkPrivate(signingDirectory, true);
  const directory = join(signingDirectory, 'identity');
  try {
    await checkPrivate(directory, true);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const candidate = await mkdtemp(join(signingDirectory, 'identity-'));
    try {
      const password = join(candidate, 'password');
      const key = join(candidate, 'private.pem');
      const certificate = join(candidate, 'certificate.pem');
      const identity = join(candidate, 'identity.p12');
      const secret = Buffer.from(randomBytes(32).toString('hex'));
      try {
        await writeFile(password, secret, { mode: 0o600 });
        execFileSync(
          '/usr/bin/openssl',
          [
            'req',
            '-new',
            '-newkey',
            'rsa:3072',
            '-x509',
            '-sha256',
            '-days',
            '3650',
            '-subj',
            '/CN=Friend Local Build Signing',
            '-addext',
            'basicConstraints=critical,CA:FALSE',
            '-addext',
            'keyUsage=critical,digitalSignature',
            '-addext',
            'extendedKeyUsage=codeSigning',
            '-keyout',
            key,
            '-out',
            certificate,
            '-passout',
            'file:' + password,
          ],
          { stdio: 'pipe' },
        );
        execFileSync(
          '/usr/bin/openssl',
          [
            'pkcs12',
            '-export',
            '-inkey',
            key,
            '-in',
            certificate,
            '-out',
            identity,
            '-passin',
            'stdin',
            '-passout',
            'file:' + password,
          ],
          { input: secret, stdio: 'pipe' },
        );
      } finally {
        secret.fill(0);
      }
      await rm(key);
      await Promise.all([chmod(certificate, 0o600), chmod(identity, 0o600)]);
      try {
        // A concurrent first build may already have published the identity.
        await rename(candidate, directory);
      } catch (error) {
        if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
      }
    } finally {
      await rm(candidate, { recursive: true, force: true });
    }
  }
  await checkPrivate(directory, true);
  const identity = join(directory, 'identity.p12');
  const certificate = join(directory, 'certificate.pem');
  const password = join(directory, 'password');
  await Promise.all([checkPrivate(identity), checkPrivate(certificate), checkPrivate(password)]);
  const fingerprint = new X509Certificate(await readFile(certificate)).fingerprint.replaceAll(':', '');
  return { identity, fingerprint, password };
}

export function signAdHoc(path, identifier, deep = false) {
  execFileSync('/usr/bin/codesign', [
    '--force', '--timestamp=none', '--sign', '-',
    ...(identifier ? ['--identifier', identifier] : []),
    ...(deep ? ['--deep'] : []),
    path,
  ], { stdio: 'inherit' });
}

export async function signBundle(bundle, {
  computer = false,
  identifier = computer ? bundleId + '.computer-use' : bundleId,
  mode = 'local-certificate',
  work,
} = {}) {
  const pty = join(
    bundle,
    'Contents',
    'Resources',
    'app',
    'node_modules',
    'node-pty',
    'prebuilds',
    'darwin-' + process.arch,
  );
  const launch = join(bundle, 'Contents', 'Resources', 'app', 'dist-pi', 'launch.node');
  const nativeBinaries = computer ? [] : [join(pty, 'pty.node'), join(pty, 'spawn-helper'), launch];
  const verifyNative = (binary) => execFileSync('/usr/bin/codesign', [
    '--verify', '--strict', ...(binary === launch ? ['-R', `=identifier "${identifier}.launch.node"`] : []), binary,
  ], { stdio: 'pipe' });
  if (!computer) await access(nativeBinaries[1], constants.X_OK);
  for (const binary of nativeBinaries) {
    // Preserve a valid N-API prebuild signature. Sign unsigned native payloads before
    // sealing the enclosing app, without changing the installed npm dependency.
    try {
      verifyNative(binary);
    } catch (error) {
      if (binary === launch) throw error; // Already sealed and hashed. Never repair it here.
      signAdHoc(binary);
    }
  }
  if (mode === 'ad-hoc') {
    signAdHoc(bundle, undefined, true);
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', '-R',
      `=identifier "${identifier}"`, bundle], { stdio: 'inherit' });
    nativeBinaries.forEach(verifyNative);
    return;
  }
  if (mode !== 'local-certificate') throw new Error('Unknown Friend signing mode.');
  const { identity, fingerprint, password } =
    await prepareSigningIdentity(work ? join(work, 'signing-identity') : signingDirectory);
  const scratch = await mkdtemp(join(work ?? tmpdir(), 'friend-signing-'));
  try {
    const helper = join(scratch, 'package-keychain');
    execFileSync(
      '/usr/bin/clang',
      [
        '-fobjc-arc',
        '-Wno-deprecated-declarations',
        '-framework',
        'Foundation',
        '-framework',
        'Security',
        join(import.meta.dirname, 'package-keychain.m'),
        '-o',
        helper,
      ],
      { stdio: 'inherit', ...(work && { env: { ...process.env, TMPDIR: scratch } }) },
    );
    const secret = await readFile(password);
    try {
      execFileSync(helper, [join(scratch, 'signing.keychain-db'), identity, fingerprint, bundle], {
        input: secret,
        stdio: ['pipe', 'inherit', 'inherit'],
      });
    } finally {
      secret.fill(0);
    }
    const requirement = `=identifier "${identifier}" and certificate leaf = H"${fingerprint}"`;
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', '-R', requirement, bundle], {
      stdio: 'inherit',
    });
    nativeBinaries.forEach(verifyNative);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
