// Isolated desktop acceptance for structured document previews opened from the real file tree.
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eventually, fixture, isolatedApp, repo } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'document-preview');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const proof = {
  passed: false,
  sourceSha256,
  output: out,
  checks: [],
  screenshots: [],
  errors: [],
  rendererErrors: [],
  fixtureErrors: [],
};
const rendererErrors = [];
const formats = ['pdf-two-page.pdf', 'office-sample.docx', 'office-sample.xlsx', 'office-sample.pptx'];
const fixtureFile = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

const normalize = (value) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
const blockStrings = (block) =>
  block.kind === 'paragraph' ? [block.text ?? ''] : (block.rows ?? []).flat().map((cell) => cell ?? '');
const sectionStrings = (section) =>
  (section.blocks ?? []).flatMap(blockStrings).filter((text) => text.length > 0);
const primaryText = (section) => {
  const strings = sectionStrings(section)
    .map(normalize)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  return strings[0] ?? '';
};
function countInText(text, needle) {
  if (!needle) return 0;
  const lower = text.toLowerCase();
  let count = 0;
  let from = 0;
  while ((from = lower.indexOf(needle, from)) >= 0) {
    count++;
    from += needle.length;
  }
  return count;
}
const countInSection = (section, needle) =>
  sectionStrings(section).reduce((total, text) => total + countInText(text, needle), 0);

/** Prefer a real substring that only occurs in one section, so search auto-switch is provable. */
function findUniqueToken(sections, index) {
  const others = sections
    .map((section, i) => (i === index ? '' : sectionStrings(section).join('\n').toLowerCase()))
    .join('\n');
  for (const raw of sectionStrings(sections[index])) {
    const trimmed = raw.trim();
    if (trimmed.length < 2) continue;
    const candidates = new Set();
    candidates.add(trimmed.length <= 40 ? trimmed : trimmed.slice(0, 20));
    for (const word of trimmed.split(/\s+/)) {
      if (word.length < 2) continue;
      candidates.add(word.length <= 40 ? word : word.slice(0, 20));
    }
    for (const candidate of candidates) {
      if (candidate.length < 2 || /[\r\n]/.test(candidate)) continue;
      const needle = candidate.toLowerCase();
      if (needle.trim() !== needle || others.includes(needle)) continue;
      if (!raw.toLowerCase().includes(needle)) continue;
      const perSection = sections.map((section) => countInSection(section, needle));
      const total = perSection.reduce((sum, count) => sum + count, 0);
      if (total > 0 && perSection[index] > 0 && perSection.every((count, i) => i === index || count === 0))
        return { token: candidate, total, perSection };
    }
  }
  return undefined;
}

/** Locate slide notes by their explicit 备注/note label in a section title or block. */
function locateNotes(sections) {
  const pattern = /备注|note/i;
  for (let index = 0; index < sections.length; index++) {
    const section = sections[index];
    const texts = sectionStrings(section).map(normalize).filter(Boolean);
    const block = texts.find((text) => pattern.test(text));
    if (block) return { index, text: block };
    if (pattern.test(section.title ?? '') || pattern.test(section.id ?? '')) {
      if (texts[0]) return { index, text: texts[0] };
    }
  }
  return undefined;
}

const endpoint = await fixture(() => '文档预览验收不应触发模型请求。');
const client = await isolatedApp(endpoint, executable);
let page;

const panel = () => page.locator('aside[aria-label="工作台"]');
const overview = () => page.locator('aside[aria-label="工作台概览"]');
const tree = () => panel().locator('.pwb-tree');
const tabs = () => panel().locator('.dp-section-tab');
const domSectionText = async () => normalize(await panel().locator('.dp-section').innerText());

async function capture(name) {
  await page.mouse.move(10, 10);
  await page.evaluate(() => document.fonts.ready);
  const filename = name + '.png';
  await page.screenshot({ path: join(out, filename), scale: 'css', animations: 'disabled' });
  proof.screenshots.push(filename);
}

async function openWorkbenchFiles() {
  const toggle = page.locator('.pi-titlebar').getByRole('button', { name: '工作台', exact: true });
  if (!(await panel().isVisible()) && !(await overview().isVisible())) await toggle.click();
  await eventually(async () => (await panel().isVisible()) || (await overview().isVisible()), '工作台未打开');
  if (await overview().isVisible()) {
    // Ordinary chat workbenches have no header nav; the overview link opens the files view.
    await overview().getByRole('button', { name: '文件', exact: true }).click();
  }
  await panel().waitFor();
}

async function waitDocument(name) {
  await eventually(async () => {
    const root = panel().locator('.dp-root');
    if ((await root.count()) !== 1) return false;
    const path = (await root.getAttribute('data-document-preview')) ?? '';
    const shown = normalize(await root.locator('.dp-name').textContent());
    return shown === name && (path === name || path.endsWith('/' + name));
  }, '文档预览未显示 ' + name);
}

async function waitSection(id) {
  await eventually(
    async () => (await panel().locator('.dp-section').getAttribute('data-document-section')) === id,
    '当前分段未切换到 ' + id,
  );
}

async function showTree() {
  const button = panel().getByRole('button', { name: '显示文件树', exact: true });
  if (await button.count()) await button.click();
  await tree().waitFor();
}

async function openTreeFile(name) {
  const button = tree().locator(`button[title="${name}"]`);
  await button.waitFor();
  await button.click();
  await eventually(
    async () => (await button.getAttribute('aria-current')) === 'page',
    '文件树未选中 ' + name,
  );
}

try {
  ({ page } = await client.launch());
  page.on('pageerror', (error) => rendererErrors.push(error.message));
  await page.getByRole('textbox', { name: '输入消息', exact: true }).first().waitFor();
  const initial = (await page.evaluate(() => window.friendPi.snapshot())).sessions.find(
    (session) => session.kind === 'chat',
  );
  assert.ok(initial?.workspace, '缺少可用于打开文件的初始工作区');
  assert.ok(initial.workspace.startsWith(client.root + '/'));
  copyFileSync(join(client.workspace, 'fixture.txt'), join(initial.workspace, 'fixture.txt'));
  for (const name of formats) copyFileSync(fixtureFile(name), join(initial.workspace, name));

  // The bridge only prepares expected structure/tokens; every check below reads the rendered DOM.
  const prepared = {};
  for (const name of formats) {
    prepared[name] = await page.evaluate(({ id, path }) => window.friendPi.documentPreview(id, path), {
      id: initial.id,
      path: name,
    });
    assert.equal(prepared[name].name, name, '预览结果文件名不符：' + name);
  }

  await openWorkbenchFiles();
  const pdfRow = panel().locator('.pwb-list .pwb-row').filter({ hasText: 'pdf-two-page.pdf' });
  await pdfRow.waitFor();
  await pdfRow.click();
  await waitDocument('pdf-two-page.pdf');

  // Open the real project tree, then use it for every format and the plain-text regression.
  await showTree();
  for (const name of [...formats, 'fixture.txt']) await tree().locator(`button[title="${name}"]`).waitFor();
  await openTreeFile('pdf-two-page.pdf');
  await waitDocument('pdf-two-page.pdf');

  const pdf = prepared['pdf-two-page.pdf'];
  assert.equal(pdf.kind, 'pdf');
  assert.ok(pdf.sections.length >= 2, 'PDF 预览应至少包含两页');
  const pdfFirst = primaryText(pdf.sections[0]);
  const pdfSecond = primaryText(pdf.sections[1]);
  assert.ok(pdfFirst && pdfSecond, 'PDF 两页应可提取正文');
  assert.notEqual(pdfFirst, pdfSecond, 'PDF 两页正文应不同');
  await tabs().first().waitFor();
  assert.equal(await tabs().count(), pdf.sections.length, 'PDF 分段数与页数一致');
  assert.equal(
    await panel().locator('.dp-section').getAttribute('data-document-section'),
    pdf.sections[0].id,
  );
  assert.equal(await tabs().nth(0).getAttribute('aria-pressed'), 'true', 'PDF 首屏应选中第一页');
  assert.ok((await domSectionText()).includes(pdfFirst), 'PDF 第一页正文未显示');
  await capture('01-tree-pdf-first-page');

  await tabs().nth(1).click();
  await waitSection(pdf.sections[1].id);
  assert.equal(await tabs().nth(1).getAttribute('aria-pressed'), 'true', 'PDF 第二页标签未激活');
  assert.equal(await tabs().nth(0).getAttribute('aria-pressed'), 'false', '切换后第一页标签不应激活');
  assert.ok((await domSectionText()).includes(pdfSecond), 'PDF 第二页正文未显示');
  proof.checks.push('PDF 从文件树打开并切换到第二页');
  await capture('02-pdf-second-page');

  await openTreeFile('office-sample.docx');
  await waitDocument('office-sample.docx');
  const docx = prepared['office-sample.docx'];
  assert.equal(docx.kind, 'docx');
  assert.ok(docx.sections.length > 0, 'DOCX 分段为空');
  const docxExpected = primaryText(docx.sections[0]);
  assert.ok(docxExpected, 'DOCX 未提取首段正文');
  assert.equal(
    await panel().locator('.dp-section').getAttribute('data-document-section'),
    docx.sections[0].id,
  );
  assert.ok((await domSectionText()).includes(docxExpected), 'DOCX 正文未显示');
  proof.checks.push('DOCX 从文件树打开并显示正文');
  await capture('03-docx-preview');

  await openTreeFile('office-sample.xlsx');
  await waitDocument('office-sample.xlsx');
  const xlsx = prepared['office-sample.xlsx'];
  assert.equal(xlsx.kind, 'xlsx');
  assert.ok(xlsx.sections.length >= 2, '工作簿应至少包含两个工作表');
  assert.ok(
    xlsx.sections.some((section) => section.blocks.some((block) => block.kind === 'table')),
    '工作表应以表格呈现',
  );
  await eventually(async () => (await tabs().count()) === xlsx.sections.length, '工作表标签数量不符');
  assert.equal(
    await panel().locator('.dp-section').getAttribute('data-document-section'),
    xlsx.sections[0].id,
  );
  const firstSheet = primaryText(xlsx.sections[0]);
  assert.ok(firstSheet && (await domSectionText()).includes(firstSheet), '第一个工作表内容未显示');
  assert.ok((await panel().locator('.dp-section table td').count()) > 0, '工作表未渲染为表格');
  await capture('04-xlsx-first-sheet');

  await tabs().nth(1).click();
  await waitSection(xlsx.sections[1].id);
  assert.equal(await tabs().nth(1).getAttribute('aria-pressed'), 'true', '第二个工作表标签未激活');
  const secondSheet = primaryText(xlsx.sections[1]);
  assert.ok(secondSheet && (await domSectionText()).includes(secondSheet), '第二个工作表内容未显示');
  assert.ok((await panel().locator('.dp-section table td').count()) > 0, '第二个工作表未渲染为表格');
  proof.checks.push('XLSX 工作表切换');
  await capture('05-xlsx-second-sheet');

  await openTreeFile('office-sample.pptx');
  await waitDocument('office-sample.pptx');
  const pptx = prepared['office-sample.pptx'];
  assert.equal(pptx.kind, 'pptx');
  assert.ok(pptx.sections.length > 0, 'PPTX 分段为空');
  const notes = locateNotes(pptx.sections);
  assert.ok(notes, 'PPTX 提取结果缺少幻灯片备注');
  await tabs().nth(notes.index).click();
  await waitSection(pptx.sections[notes.index].id);
  assert.equal(
    await tabs().nth(notes.index).getAttribute('aria-pressed'),
    'true',
    '幻灯片备注所在分段未激活',
  );
  assert.ok((await domSectionText()).includes(notes.text), '幻灯片备注正文未显示');
  proof.checks.push('PPTX 幻灯片备注');
  await capture('06-pptx-notes');

  await openTreeFile('pdf-two-page.pdf');
  await waitDocument('pdf-two-page.pdf');
  await tabs().nth(0).click();
  await waitSection(pdf.sections[0].id);
  const picked = findUniqueToken(pdf.sections, 1);
  assert.ok(picked, 'PDF 第二页缺少可搜索的独特正文');
  const search = panel().getByLabel('搜索文档正文');
  await search.waitFor();
  await search.fill(picked.token);
  await eventually(
    async () =>
      normalize(await panel().locator('.dp-search-status').innerText()) === `找到 ${picked.total} 处匹配`,
    '正文搜索匹配数不符',
  );
  await waitSection(pdf.sections[1].id);
  assert.equal(await tabs().nth(1).getAttribute('aria-pressed'), 'true', '搜索未自动定位到第二页');
  assert.equal(await tabs().nth(1).locator('small').innerText(), String(picked.total), '分段匹配数提示不符');
  const marks = await panel().locator('.dp-section mark').allInnerTexts();
  assert.equal(marks.length, picked.total, '正文高亮数量不符');
  assert.ok(
    marks.every((mark) => mark.toLowerCase() === picked.token.toLowerCase()),
    '正文高亮文字与搜索词不符',
  );
  proof.checks.push('PDF 正文搜索定位、匹配计数与高亮');
  await capture('07-pdf-search-match');

  await search.fill('ZZZ_无匹配_7K2Q');
  await eventually(
    async () =>
      normalize(await panel().locator('.dp-search-status').innerText()) === '当前文档中没有匹配的文字',
    '无匹配提示未显示',
  );
  assert.equal(await panel().locator('.dp-section mark').count(), 0, '无匹配时不应高亮');
  await capture('08-pdf-search-none');

  await search.fill('');
  await panel().locator('.dp-search-status').waitFor({ state: 'detached' });
  assert.equal(await panel().locator('.dp-section mark').count(), 0, '清除搜索后不应保留高亮');
  proof.checks.push('正文搜索无匹配与清除');

  await openTreeFile('fixture.txt');
  await eventually(async () => {
    if ((await panel().locator('.dp-root').count()) !== 0) return false;
    const body = panel().locator('.pwb-body');
    if ((await body.count()) !== 1) return false;
    return normalize(await body.innerText()).includes('Friend 独立工作区 fixture: ALDER_6281');
  }, '普通文本预览未恢复');
  assert.equal(await panel().locator('.dp-root').count(), 0, '普通文本不应进入文档预览');
  assert.equal(await panel().locator('.dp-search').count(), 0, '普通文本不应出现文档正文搜索');
  proof.checks.push('普通文本预览无回归');
  await capture('09-plain-text');

  await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
  await page.getByRole('button', { name: '关闭工作台', exact: true }).first().click();
  await panel().waitFor({ state: 'hidden' });
  await page.locator('.pi-titlebar').getByRole('button', { name: '工作台', exact: true }).waitFor();
  await page.getByRole('textbox', { name: '输入消息', exact: true }).first().waitFor();
  assert.equal(await panel().isVisible(), false, '关闭工作台后预览仍可见');
  proof.checks.push('按钮关闭工作台');
  await capture('10-workbench-closed');

  assert.deepEqual(rendererErrors, [], '渲染进程未捕获异常');
  assert.deepEqual(endpoint.errors, [], '回环模型错误');
  proof.passed = true;
  console.log('PASS isolated document preview: ' + proof.checks.join('、'));
} catch (error) {
  proof.errors.push(error instanceof Error ? (error.stack ?? error.message) : String(error));
  if (page) await capture('failure').catch(() => {});
  console.error('FAIL isolated document preview\n' + proof.errors[0]);
  process.exitCode = 1;
} finally {
  proof.rendererErrors = rendererErrors;
  proof.fixtureErrors = endpoint.errors;
  proof.modelRequests = endpoint.requests.length;
  proof.blockedRequests = endpoint.blocked;
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2) + '\n');
  await client.close();
  await endpoint.close();
}
