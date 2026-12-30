import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CandidateProgress, ProjectCandidateReview } from '../src/pi/project-candidate-contract';

const styles = registerHooks({
  load(url, context, next) {
    if (url.endsWith('/project-candidate-dialog.css')) return { format: 'module', source: '', shortCircuit: true };
    return next(url, context);
  },
});
const { CandidateProgressSummary } = await import('../src/pi/renderer/ProjectCandidateProgress');
const { default: ProjectCandidateDialog, ProjectCandidateComparison, projectCandidateApplyRequest } =
  await import('../src/pi/renderer/ProjectCandidateDialog').finally(() => styles.deregister());

const target = { sessionId: 'work-session', messageId: 'file-receipt', path: 'reports/summary.html' };
const reviewedFile = {
  path: target.path,
  revision: 'reviewed-revision',
  original: null,
  current: { text: '', sha256: 'a'.repeat(64) },
  candidate: { text: '<script>candidate()</script>', sha256: 'b'.repeat(64) },
};
const review = {
  ...reviewedFile,
  state: 'mergeable',
  merged: '<p>Merged file</p>',
} satisfies ProjectCandidateReview;
const conflict = { ...reviewedFile, state: 'conflict', reason: 'overlap' } satisfies ProjectCandidateReview;

test('opening the candidate dialog presents a named read-only loading state', () => {
  const html = renderToStaticMarkup(createElement(ProjectCandidateDialog, { ...target, onClose: () => {} }));
  assert.match(html, /<dialog[^>]*aria-modal="true"[^>]*aria-labelledby=/);
  assert.match(html, /reports\/summary\.html/);
  assert.match(html, /正在读取文件对照/);
  assert.doesNotMatch(html, /确认合并|确认保存副本/);
});

test('comparison distinguishes current content, preserved candidate, and a missing baseline as plain text', () => {
  const html = renderToStaticMarkup(createElement(ProjectCandidateComparison, { review: conflict }));
  assert.match(html, /检测到冲突/);
  assert.match(html, /当前项目文件[\s\S]*空文件[\s\S]*保留候选[\s\S]*&lt;script&gt;candidate\(\)&lt;\/script&gt;/);
  assert.match(html, /改动前的版本[\s\S]*文件不存在/);
  assert.doesNotMatch(html, /<script[\s>]|<iframe[\s>]/i);
});

test('merge is bound to the reviewed session, file receipt, path, and revision', () => {
  const expected = { ...target, op: 'apply', revision: review.revision, action: 'merge' };
  assert.deepEqual(projectCandidateApplyRequest(target, review, 'merge'), expected);
  assert.deepEqual(projectCandidateApplyRequest(target, { ...review, merged: '' }, 'merge'), expected);
  assert.equal(projectCandidateApplyRequest(target, conflict, 'merge'), undefined);
  const missingPreview = { ...review, merged: undefined } as unknown as ProjectCandidateReview;
  assert.equal(projectCandidateApplyRequest(target, missingPreview, 'merge'), undefined);
  assert.equal(projectCandidateApplyRequest(target, { ...review, revision: '' }, 'merge'), undefined);
  assert.equal(projectCandidateApplyRequest(target, { ...review, path: 'reports/other.html' }, 'merge'), undefined);
});

test('conflicting candidate can only be copied to a new name in the original directory', () => {
  assert.deepEqual(projectCandidateApplyRequest(target, conflict, 'save-copy', '候选副本.html'), {
    ...target, op: 'apply', revision: review.revision, action: 'save-copy', destination: 'reports/候选副本.html',
  });
  for (const name of ['', '  ', '.', '..', 'summary.html', 'SUMMARY.HTML', '../copy.html', '/copy.html', 'sub\\copy.html']) {
    assert.equal(projectCandidateApplyRequest(target, conflict, 'save-copy', name), undefined, name);
  }
  assert.equal(projectCandidateApplyRequest(target, { ...reviewedFile, state: 'unchanged' }, 'save-copy', 'copy.html'), undefined);
  const rootTarget = { ...target, path: 'summary.html' };
  assert.deepEqual(projectCandidateApplyRequest(rootTarget, { ...conflict, path: rootTarget.path }, 'save-copy', 'copy.html'), {
    ...rootTarget, op: 'apply', revision: review.revision, action: 'save-copy', destination: 'copy.html',
  });
});

test('Work and Personal identify proposed deletions without implying that files were deleted or offering to apply them', () => {
  const progress: CandidateProgress = {
    kind:'plain', version:'b'.repeat(64), omitted:0, incomplete:false, test:'missing',
    files:[
      { path:'old.txt', state:'delete-kept', resolutions:[] },
      { path:'changed.txt', state:'delete-changed', resolutions:[] },
      { path:'absent.txt', state:'delete-missing', resolutions:[] },
      { path:'script.txt', state:'mergeable', resolutions:[] },
    ],
  };
  for (const onDraft of [undefined, () => assert.fail()]) {
    const html = renderToStaticMarkup(createElement(CandidateProgressSummary, { progress, open:() => assert.fail(), onDraft }));
    assert.match(html, /4 项待核对/);
    assert.match(html, /old\.txt<\/code> · 候选拟删除，原文件内容未变/);
    assert.match(html, /changed\.txt<\/code> · 候选拟删除，原路径内容或类型已变化/);
    assert.match(html, /absent\.txt<\/code> · 候选拟删除，核对时未找到原路径/);
    assert.doesNotMatch(html, /已删除|继续审阅 (old|changed|absent)\.txt/);
    assert.match(html, /继续审阅 script\.txt/);
  }
});

test('Work lists pending files first, keeps copies distinct and limits verification to this snapshot', () => {
  const progress: CandidateProgress = {
    kind: 'linked', version: 'b'.repeat(64), omitted: 2, incomplete: false, test: 'stale',
    files: [
      { path: 'done.txt', state: 'unchanged', resolutions: [] },
      { path: 'next.txt', state: 'conflict', resolutions: [
        { sourcePath: 'next.txt', path: 'copy.txt', action: 'save-copy', state: 'matches' },
      ] },
    ],
  };
  const render = (props: Partial<CandidateProgress>) => renderToStaticMarkup(createElement(CandidateProgressSummary, {
    progress: { ...progress, ...props }, open: () => assert.fail(), onDraft: () => assert.fail(),
  }));
  const html = render({});
  assert.match(html, /3 项待核对/);
  assert.match(html, /Git 关联工作树/);
  assert.match(html, /冲突待处理[\s\S]*copy\.txt[\s\S]*继续审阅 next\.txt[\s\S]*done\.txt/);
  assert.match(html, /待复验/);
  assert.doesNotMatch(html, /追加到草稿|继续审阅 done/);
  assert.match(render({ testManifest: 'c'.repeat(64) }), /将复验请求追加到草稿/);
  assert.doesNotMatch(render({ testManifest: 'c'.repeat(64), incomplete: true }), /追加到草稿/);
  assert.match(render({ test: 'passed' }), /冲突待处理[\s\S]*copy\.txt[\s\S]*当前版本测试通过/);
});

test('an already handled conflict stays readable and shows the recorded destination without another write', () => {
  const copy = { ...conflict, disposition:{ action:'copy' as const, path:'reports/confirmed.html' } };
  const html = renderToStaticMarkup(createElement(ProjectCandidateComparison, {review:copy}));
  assert.match(html,/此项已处理[\s\S]*reports\/confirmed\.html/);
  assert.doesNotMatch(html,/可另存副本/);
  assert.equal(projectCandidateApplyRequest(target,copy,'save-copy','new.html'),undefined);
  const uncertain = {...review, disposition:{action:'uncertain' as const}};
  assert.match(renderToStaticMarkup(createElement(ProjectCandidateComparison,{review:uncertain})),/勿重复写入/);
  assert.equal(projectCandidateApplyRequest(target,uncertain,'merge'),undefined);
});
