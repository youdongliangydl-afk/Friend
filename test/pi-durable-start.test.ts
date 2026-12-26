import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PiHost } from '../src/pi/host';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'friend-start-order-'));
  const host = new PiHost(
    root,
    '',
    {
      get: () => ({
        profiles: [],
        permission: 'ask',
        defaultMode: 'steer',
        webConfigured: false,
        webProvider: 'duckduckgo',
      }),
      model: () => {
        throw Error('unexpected model request');
      },
      web: () => ({ provider: 'duckduckgo' }),
    },
    () => {},
  );
  const coordinator = new Coordinator(host, { tools: () => [] } as unknown as DesktopActions);
  const ticks: string[] = [];
  coordinator.quota.tick = (startup) => {
    ticks.push(startup ? 'startup' : 'tick');
  };
  t.after(async () => {
    coordinator.close();
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { coordinator, host, ticks };
}

test('A07 a wake before credentials are ready and a second start cannot release startup work twice', async (t) => {
  const { coordinator, ticks } = fixture(t);
  let allow!: () => void, enter!: () => void;
  const ready = new Promise<void>((resolve) => {
    allow = resolve;
  });
  const held = new Promise<void>((resolve) => {
    enter = resolve;
  });
  let prepared = 0;
  const prepare = async () => {
    prepared++;
    enter();
    await ready;
  };
  const a = coordinator.start(prepare);
  await held;
  const b = coordinator.start(prepare);
  coordinator.suspend();
  coordinator.resume();
  coordinator.tick('startup');
  const early = ticks.slice();
  allow();
  await Promise.all([a, b]);
  assert.deepEqual(early, []);
  assert.equal(prepared, 1);
  assert.deepEqual(ticks, ['startup']);
  coordinator.close();
  coordinator.resume();
  coordinator.tick('startup');
  assert.equal(ticks.length, 1);
});

test('A07 when suspended during startup, the first real resume still applies the original startup rules', async (t) => {
  const { coordinator, ticks } = fixture(t);
  await coordinator.start(async () => {
    coordinator.suspend();
  });
  assert.deepEqual(ticks, []);
  coordinator.resume();
  assert.deepEqual(ticks, ['startup']);
  coordinator.tick('startup');
  assert.deepEqual(ticks, ['startup']);
});
