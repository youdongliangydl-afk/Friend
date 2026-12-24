import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { createPiTools } from '../src/pi/tools';
import { desktopDefaults, desktopPatch, desktopPrefs } from '../src/pi/preferences';
import { basePrompt } from '../src/pi/host';
import { managerInstructionsFor } from '../src/pi/management-tools';
import { assistantAllowedTools } from '../src/pi/engine';

async function run(tool: ToolDefinition, args: Record<string, unknown>) {
  const result = await tool.execute(`call-${tool.name}`, args, undefined, undefined, undefined as never);
  assert.equal(result.content[0]?.type, 'text');
  return {
    text: (result.content[0] as { text: string }).text,
    details: result.details as Record<string, unknown>,
  };
}

test('desktop academicSearch defaults on and accepts only booleans', () => {
  assert.equal(desktopDefaults.academicSearch, true);
  assert.equal(desktopPrefs().academicSearch, true);
  assert.equal(desktopPrefs({ desktop: { academicSearch: false } }).academicSearch, false);
  assert.deepEqual(desktopPatch({ academicSearch: false }), { academicSearch: false });
  assert.deepEqual(desktopPatch({ academicSearch: true }), { academicSearch: true });
  assert.throws(() => desktopPatch({ academicSearch: 'yes' }));
  assert.throws(() => desktopPatch({ academicSearch: 1 }));
});

test('the real tool list omits academic_search only when disabled and keeps general web tools', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'friend-academic-option-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const web = {
    search: async (query: string) => ({
      query,
      provider: 'duckduckgo' as const,
      results: [{ title: 'A source', url: 'https://example.com', snippet: 'Lead' }],
    }),
    fetch: async (url: string) => ({
      url,
      finalUrl: url,
      title: 'A page',
      text: 'page text',
      chars: 9,
      contentType: 'text/plain',
      truncated: false,
    }),
  };
  const enabled = createPiTools({ workspace, web });
  const disabled = createPiTools({ workspace, web, academicSearch: false });
  assert.ok(enabled.some((tool) => tool.name === 'academic_search'));
  assert.ok(!disabled.some((tool) => tool.name === 'academic_search'));
  for (const name of ['web_search', 'fetch_url'])
    assert.ok(
      disabled.some((tool) => tool.name === name),
      name,
    );

  // An allowlist or stale tool name cannot fabricate a disabled tool.
  const scoped = createPiTools({
    workspace,
    web,
    academicSearch: false,
    allowedTools: ['academic_search', 'web_search'],
  });
  assert.deepEqual(
    scoped.map((tool) => tool.name),
    ['web_search'],
  );

  const search = disabled.find((tool) => tool.name === 'web_search')!;
  const searched = await run(search, { query: 'general' });
  assert.equal(searched.details.provider, 'duckduckgo');
  assert.deepEqual(searched.details.sources, [{ title: 'A source', url: 'https://example.com' }]);
  const fetch = disabled.find((tool) => tool.name === 'fetch_url')!;
  const fetched = await run(fetch, { url: 'https://example.com/page' });
  assert.equal(fetched.details.finalUrl, 'https://example.com/page');
});

test('assistant allowlists and exclusive prompts follow the academicSearch flag', () => {
  assert.ok(assistantAllowedTools(true, true).includes('academic_search'));
  assert.ok(!assistantAllowedTools(true, false).includes('academic_search'));
  assert.ok(assistantAllowedTools(true, false).includes('web_search'));
  assert.ok(assistantAllowedTools(true, false).includes('fetch_url'));

  assert.match(basePrompt(true), /academic_search/);
  assert.doesNotMatch(basePrompt(false), /academic_search/);
  assert.match(basePrompt(false), /fetch_url/);

  assert.match(managerInstructionsFor(true), /academic_search/);
  assert.doesNotMatch(managerInstructionsFor(false), /academic_search/);
  assert.notEqual(managerInstructionsFor(false), managerInstructionsFor(true));
});
