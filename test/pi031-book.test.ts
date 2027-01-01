import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { workbookRows } from '../src/desktop/office-text';
import { analyzeQuote, reviseQuoteBudget } from '../src/pi/quote-book';
import { recoverQuoteWorkbook, writeQuoteWorkbook } from '../src/pi/quote-book-file';

const localEvidence = new URL('../../qa/workbook/', import.meta.url);
const quote = '灯光 2,400 元，运输 480 元';

function calculation(text = quote, budget = '三千元') {
  const result = analyzeQuote({ text, budget });
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) throw Error('报价未核对通过');
  return result.calculation;
}

test('W17: oral budget against exact one or two decimal places and explicit quote rows', () => {
  assert.deepEqual(calculation(), {
    items: [{ name: '灯光', amountCents: 240_000 }, { name: '运输', amountCents: 48_000 }],
    currency: 'CNY', budgetCents: 300_000, totalCents: 288_000, remainingCents: 12_000,
  });
  assert.equal(calculation('灯光：0.1元\n运输：0.20元\n合计：0.30元', '零点二元').remainingCents, -10);
  assert.equal(calculation('灯光2,000元\n运输 0 元', '两千五百元').remainingCents, 50_000);
  assert.equal(calculation('灯光 0 元', '一万零五元').remainingCents, 1_000_500);
  assert.equal(analyzeQuote({ text: quote, budget: '一万五元' }).ok, false);
  assert.equal(analyzeQuote({ text: quote, budget: '1,00元' }).ok, false);
  assert.equal(analyzeQuote({ text: quote, budget: -1 }).ok, false);
});

test('W17: CSV and spreadsheet-style columns take line amounts but never unit prices', () => {
  const csv = '项目,数量,单价,金额（元）\n"音响,灯光",2,1200,"2,400.00"\n运输,1,480,480\n合计,,,2880';
  assert.equal(calculation(csv).totalCents, 288_000);
  const tab = '--- 工作表：报价 ---\n项目\t数量\t单价\t金额\t币种\n灯光\t2\t1200\t2400\tCNY\n运输\t1\t480\t480\tCNY';
  assert.equal(calculation(tab).totalCents, 288_000);
  const incomplete = analyzeQuote({ text: '项目\t数量\t单价\n灯光\t2\t1200 元', budget: '三千元' });
  assert.equal(incomplete.ok, false);
  const malformed = analyzeQuote({ text: '项目,金额（元）\n灯光,2,400', budget: '三千元' });
  assert.equal(malformed.ok, false);
});

test('W19: missing, duplicates, ambiguity, totals and inconsistent currencies block delivery', () => {
  const cases = [
    { text: '灯光 2,400 元，运输费另计', kind: 'missing', label: '运输费', kept: ['灯光'] },
    { text: '灯光 2,400 元\n运输：\n', kind: 'missing', label: '运输', kept: ['灯光'] },
    { text: '灯光 2,400 元\n灯 光：2400元\n运输：480 元', kind: 'duplicate', label: '灯 光', kept: ['运输'] },
    { text: '灯光 2,400 元\n运输：480 USD', kind: 'currency', label: '运输', kept: ['灯光'] },
    { text: '灯光 2,400 元\n运输：480 USD\n灯光：2400元', kind: 'duplicate', label: '运输', kept: [] },
    { text: '灯光：2400', kind: 'currency', label: '灯光', kept: [] },
    { text: '灯光：$2400', kind: 'currency', label: '灯光', kept: [] },
    { text: '灯光：￥2400', kind: 'currency', label: '灯光', kept: [] },
    { text: `${quote}\n合计：2,400 元`, kind: 'total', label: '合计', kept: ['灯光', '运输'] },
    { text: '灯光：2.123 元', kind: 'missing', label: '灯光', kept: [] },
    { text: '灯光：480元\n--- 工作表：附加费用（隐藏） ---\n', kind: 'missing', label: '--- 工作表:附加费用(隐藏) ---', kept: ['灯光'] },
  ];
  for (const sample of cases) {
    const result = analyzeQuote({ text: sample.text, budget: '三千元' });
    assert.equal(result.ok, false, sample.text);
    if (result.ok) continue;
    assert.equal(result.issue.kind, sample.kind, sample.text);
    assert.ok(result.issue.items.includes(sample.label), JSON.stringify(result));
    assert.deepEqual(result.issue.verifiedItems.map(row => row.name), sample.kept, sample.text);
  }
});

test('W20: recalculate only the verified quote snapshot under the new budget', () => {
  const original = calculation();
  const result = reviseQuoteBudget(original, '3,200 元');
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.calculation.items, original.items);
  assert.equal(result.calculation.totalCents, 288_000);
  assert.equal(result.calculation.remainingCents, 32_000);
  assert.equal(original.remainingCents, 12_000);
  assert.equal(reviseQuoteBudget(original, 'USD 3200').ok, false);
});

async function workspace(t: TestContext) {
  await mkdir(localEvidence, { recursive: true });
  const directory = await mkdtemp(fileURLToPath(new URL('workbook-test-', localEvidence)));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('W17/W23: matched rows and totals reach one private Excel file under concurrent writes and read-only recovery', async (t) => {
  const root = await workspace(t);
  const input = { directory: join(root, 'delivery'), fileId: 'task-v1', calculation: calculation('灯光 & <配件> 2,400 元\n运输 480 元') };
  assert.equal((await recoverQuoteWorkbook(input)).status, 'missing');
  await assert.rejects(stat(input.directory), { code: 'ENOENT' });
  const results = await Promise.all([writeQuoteWorkbook(input), writeQuoteWorkbook(input)]);
  assert.equal(results.filter(row => row.status === 'verified' && row.created).length, 1, JSON.stringify(results));
  const result = results[0];
  assert.equal(result.status, 'verified', JSON.stringify(results));
  if (result.status !== 'verified') return;
  const bytes = await readFile(result.path);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), result.sha256);
  const readback = Array.from(workbookRows(bytes, assert.fail));
  assert.deepEqual(readback.map(row => row.cells.map(cell => cell.text)), [
    ['报价明细'], ['项目', '金额（CNY）'], ['灯光 & <配件>', '2400.00'],
    ['运输', '480.00'], ['合计', '2880.00'], ['预算', '3000.00'], ['预算余额', '120.00'],
  ]);
  const recovered = await recoverQuoteWorkbook(input);
  assert.deepEqual(recovered, { ...result, created: false });
  assert.deepEqual(await readdir(input.directory), ['报价明细-task-v1.xlsx']);
  assert.equal((await stat(input.directory)).mode & 0o777, 0o700);
  assert.equal((await stat(result.path)).mode & 0o777, 0o600);
});

test('W20/W24: preserve old versions and never issue a path for conflicting readback', async (t) => {
  const root = await workspace(t);
  const original = { directory: join(root, 'delivery'), fileId: 'task-v1', calculation: calculation() };
  const v1 = await writeQuoteWorkbook(original);
  assert.equal(v1.status, 'verified');
  if (v1.status !== 'verified') return;
  const sourceBytes = await readFile(v1.path);
  const revised = reviseQuoteBudget(original.calculation, 320_000);
  assert.equal(revised.ok, true);
  if (!revised.ok) return;
  const v2 = await writeQuoteWorkbook({ ...original, fileId: 'task-v2', calculation: revised.calculation });
  assert.equal(v2.status, 'verified');
  assert.deepEqual(await readFile(v1.path), sourceBytes);
  const duplicateVersion = await writeQuoteWorkbook({ ...original, calculation: revised.calculation });
  assert.equal(duplicateVersion.status, 'mismatch');
  assert.ok(!('path' in duplicateVersion));

  const zip = unzipSync(sourceBytes);
  const name = 'xl/worksheets/sheet1.xml';
  const modified = strFromU8(zip[name]).replace(/480\.00/g, '470.00').replace('2880.00', '2870.00');
  zip[name] = strToU8(modified);
  const badBytes = zipSync(zip);
  await writeFile(v1.path, badBytes);
  const checked = await recoverQuoteWorkbook(original);
  assert.deepEqual(checked, {
    status: 'mismatch', observedTotalCents: 287_000, verifiedItems: [{ name: '灯光', amountCents: 240_000 }],
  });
  assert.deepEqual(await writeQuoteWorkbook(original), checked);
  assert.deepEqual(await readFile(v1.path), Buffer.from(badBytes));
});

test('W23: unknown or swapped artifact never falls back to a new write and symlink targets stay unchanged', async (t) => {
  const root = await workspace(t);
  const directory = join(root, 'delivery');
  await mkdir(directory, { mode: 0o700 });
  const elsewhere = join(root, 'existing.xlsx');
  await writeFile(elsewhere, 'existing');
  await symlink(elsewhere, join(directory, '报价明细-task-v1.xlsx'));
  const input = { directory, fileId: 'task-v1', calculation: calculation() };
  assert.equal((await recoverQuoteWorkbook(input)).status, 'unknown');
  assert.equal((await writeQuoteWorkbook(input)).status, 'unknown');
  assert.equal(await readFile(elsewhere, 'utf8'), 'existing');
  assert.equal((await writeQuoteWorkbook({ ...input, fileId: '../escape' })).status, 'unknown');
  const swapped = join(root, 'alias');
  await symlink(directory, swapped);
  assert.equal((await writeQuoteWorkbook({ ...input, directory: swapped, fileId: 'task-v2' })).status, 'unknown');
  assert.deepEqual(await readdir(directory), ['报价明细-task-v1.xlsx']);
});
