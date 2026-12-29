import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { createPiResources } from '../src/pi/resources';
import type { Message, Session, View } from '../src/pi/shared';
import { workPreview, workSkillSession, type SkillRecipe } from '../src/pi/work-skill';
import { previewReceipt } from '../src/pi/work-skill-tools';

const css = registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
  },
});
const { libraryRows, SkillLibrary } = await import('../src/pi/renderer/SkillLibrary');
const { WorkDraftCard } = await import('../src/pi/renderer/WorkSkillPreview');
css.deregister();

const session: Session = {
  id: 'ordinary', title: '示例', kind: 'chat', status: 'idle', permission: 'ask', agentMode: 'ptc',
  archived: false, model: 'example', workspace: '/example', created: 1, updated: 2, pinned: false,
};
const recipe: SkillRecipe = {
  name: 'count-rows', description: '统计三列行数', instructions: '仅计算非空行。', sample: '示例一\n示例二',
};
const user: Message = { id: 'u', role: 'user', text: '再按三列核对第 3 版数据', at: 1 };
const reply: Message = { id: 'a', role: 'assistant', text: '完成', at: 2, finalAnswer: true };
function view(messages: Message[]): View {
  return { session, messages, delta: '', tools: [], queue: [], pending: [] };
}

test('repetition requires completed ordinary turns and a suggestion never authorizes a draft', () => {
  const previous = [{ ...user, text: user.text.replace('3', '1') }, reply, { ...user, text: user.text.replace('3', '2') }, reply];
  assert.equal(workPreview(view(previous)), undefined);
  const repeated = view([...previous, user, reply]);
  const suggestion = workPreview(repeated);
  assert.ok(suggestion?.kind === 'suggestion');
  assert.match(suggestion.reason, /三列核对/);
  const card = render(h(WorkDraftCard, { id: session.id, reply: reply.id, initial: suggestion, onLibrary: () => {} }));
  assert.match(card, /忽略/);
  assert.match(card, /确认创建技能/);
  assert.doesNotMatch(card, /修改规则|试跑|保存技能/);
  assert.equal(workPreview(repeated, false), undefined);
  assert.equal(workPreview(view([...previous, user, { ...reply, error: true }])), undefined);
  assert.equal(workPreview(view([...previous, { ...user, text: '不需要再整理' }, reply])), undefined);
  assert.equal(workPreview(view([...previous, { ...user, priorWorkspace: true }, reply])), undefined);
  for (const patch of [
    { kind: 'assistant' as const }, { kind: 'task' as const }, { isChild: true }, { archived: true },
    { workMode: 'plan' as const }, { workMode: 'goal' as const }, { takeover: true }, { managed: true },
    { taskId: 'owned' }, { privateAssignmentHistory: true as const }, { agentMode: 'create' },
  ]) assert.equal(workSkillSession({ ...session, ...patch }), false);
});

test('only successful model tool receipts are drafts, a same-turn unsolicited draft cannot promote a suggestion', () => {
  const preview = previewReceipt('preview_skill', { ...recipe });
  const receipt: Message = { id: 'receipt', role: 'tool', tool: 'preview_skill', text: JSON.stringify(preview), at: 1 };
  const suggestion: Message = { ...receipt, id: 'hint', tool: 'suggest_skill',
    text: JSON.stringify(previewReceipt('suggest_skill', { reason: '重复检查了同样三列' })) };
  assert.deepEqual(workPreview(view([user, receipt, reply]), false), preview);
  const combined = view([user, suggestion, receipt, reply]);
  assert.equal(workPreview(combined)?.kind, 'suggestion');
  assert.equal(workPreview(combined, false), undefined);
  for (const patch of [{ truncated: true }, { running: true }, { text: 'bad' }, { error: true },
      { role: 'assistant' as const }, { priorWorkspace: true }])
    assert.equal(workPreview(view([user, { ...receipt, ...patch }, reply])), undefined);
  const card = render(h(WorkDraftCard, {id: session.id, reply: reply.id, initial: preview, onLibrary: () => {}}));
  assert.match(card, /修改规则/);
  assert.match(card, /试跑样例/);
  assert.doesNotMatch(card, /保存技能|试跑通过/);
});

test('versioned library preserves packages and self-made rules, disabled entries vanish from both command sources', t => {
  const root = mkdtempSync(join(tmpdir(), 'friend-skill-'));
  const storage = join(root, 'fixture');
  let resources = createPiResources(storage);
  t.after(() => { resources.close(); rmSync(root, { recursive: true, force: true }); });
  const folder = join(root, 'calendar');
  mkdirSync(folder);
  const file = join(folder, 'SKILL.md');
  writeFileSync(file, '---\nname: calendar\ndescription: 读取日期\n---\n独立的本地包');
  const before = resources.selectedSkill(file);
  writeFileSync(file, '---\nname: calendar\ndescription: 读取日期\n---\n另一版本');
  assert.throws(() => resources.installSkill(file, before.sha256), /已变化/);
  resources.installSkill(file);
  assert.throws(() => resources.saveRecipe({ ...recipe, name: 'calendar' }), /本地包/);
  const one = resources.saveRecipe(recipe);
  assert.throws(() => resources.saveRecipe(recipe), /名称已使用/);
  assert.equal(resources.skillDetail(one.name, one.sha256), recipe.instructions);
  assert.equal(resources.library().find(skill => skill.name === 'calendar')?.editable, false);
  const changed = { ...recipe, instructions: '计算所有行', expectedHash: one.sha256 };
  const two = resources.saveRecipe(changed);
  assert.notEqual(two.sha256, one.sha256);
  assert.throws(() => resources.saveRecipe(changed), /已变化/);
  assert.throws(() => resources.toggleSkill(one.name, one.sha256, false), /已变化/);
  assert.throws(() => resources.removeSkill(one.name, one.sha256), /已更新/);
  resources.toggleSkill(two.name, two.sha256, false);
  resources.close();
  resources = createPiResources(storage);
  assert.deepEqual(resources.catalog()?.skills.map(item => item.name), ['calendar']);
  assert.deepEqual(resources.read().skills?.map(item => item.name), ['calendar']);
  assert.equal(libraryRows(resources.library(), [], '三列')[0].skill?.enabled, false);
  assert.equal(libraryRows(resources.library(), [], 'COUNT')[0].skill?.name, one.name);
  const panel = render(h(SkillLibrary, { installed: resources.library(), onDraft: async () => {}, act: async () => ({}) }));
  assert.match(panel, /按名称或用途查找/);
  assert.match(panel, /aria-checked="false"/);
  assert.doesNotMatch(panel, /计算所有行|另一版本|创造模式/);
  for (let i = 0; i < 2; i++) resources.toggleSkill(two.name, two.sha256, true);
  assert.equal(resources.catalog()?.skills.filter(item => item.name === two.name).length, 1);
  assert.equal(resources.read().skills?.find(item => item.name === two.name)?.instructions, changed.instructions);
  assert.ok(!JSON.stringify(resources.read()).includes(recipe.sample));
});
