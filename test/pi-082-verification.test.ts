import assert from 'node:assert/strict';
import test from 'node:test';
import { goalFacts } from '../src/pi/goal-progress';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { VerificationSummary } from '../src/pi/renderer/VerificationSummary';
import type { Message } from '../src/pi/shared';

const sha256 = 'a'.repeat(64);

const successfulReceipt = {
  path: 'deliverables/report.txt',
  readable: true,
  size: 12,
  sha256,
  format: 'text',
  verified: true,
  summary: 'deliverables/report.txt · text · 12 字节 · 3 项检查通过',
  checks: [
    { name: 'path', status: 'passed' },
    { name: 'readable', status: 'passed' },
    { name: 'content', status: 'passed', kind: 'text' },
  ],
  failures: [],
  unverified: [],
};

function message(receipt: unknown, patch: Partial<Message> = {}): Message {
  return {
    id: 'verify-message',
    role: 'tool',
    at: 1,
    tool: 'verify_deliverable',
    text: typeof receipt === 'string' ? receipt : (JSON.stringify(receipt) ?? 'null'),
    ...patch,
  };
}

function render(receipt: unknown, patch: Partial<Message> = {}): string {
  return renderToStaticMarkup(createElement(VerificationSummary, { message: message(receipt, patch) }));
}

test('VerificationSummary renders a closed compact server-rendered success summary', () => {
  const html = render(successfulReceipt);
  assert.match(html, /<details class="pi-verification-summary">/);
  assert.doesNotMatch(html, /<details[^>]* open/);
  assert.match(html, /核验通过/);
  assert.match(html, /3 项检查/);
  assert.match(html, /类型 text/);
  assert.match(html, /大小 12 字节/);
  assert.match(html, /已验证 3/);
  assert.match(html, /deliverables\/report\.txt/);
  assert.doesNotMatch(html, /<a\b|onClick|target=/);
});

test('VerificationSummary treats tool-error receipts as failed and exposes concrete check details', () => {
  const receipt = {
    ...successfulReceipt,
    path: 'broken.json',
    readable: true,
    size: 9,
    format: 'json',
    verified: false,
    summary: 'broken.json 未通过核验 · size: expected 4, actual 9 · content: Unexpected end of JSON input',
    checks: [
      { name: 'path', status: 'passed' },
      { name: 'readable', status: 'passed' },
      { name: 'size', status: 'failed', expected: 4, actual: 9 },
      { name: 'content', status: 'failed', kind: 'json', error: 'Unexpected end of JSON input' },
    ],
    failures: ['size: expected 4, actual 9', 'content: Unexpected end of JSON input'],
  };
  const html = render(receipt, { error: true });
  assert.match(html, /核验未通过/);
  assert.doesNotMatch(html, /核验通过/);
  assert.match(html, /失败 2/);
  assert.match(html, /期望 4/);
  assert.match(html, /实际 9/);
  assert.match(html, /Unexpected end of JSON input/);
  assert.match(html, /已验证 2/);
});

test('VerificationSummary never presents unverified content as verified', () => {
  const receipt = {
    ...successfulReceipt,
    path: 'artifact.bin',
    size: 2,
    format: 'unknown',
    verified: false,
    summary: 'artifact.bin 未通过核验 · content 未核实',
    checks: [
      { name: 'path', status: 'passed' },
      { name: 'readable', status: 'passed' },
      { name: 'content', status: 'unverified', kind: 'unknown', error: '不是 UTF-8 文本' },
    ],
    unverified: ['content'],
  };
  const html = render(receipt, { error: true });
  assert.match(html, /核验未通过/);
  assert.match(html, /未核实 1/);
  assert.match(html, /不是 UTF-8 文本/);
  assert.match(html, /已验证 2/);
});

test('VerificationSummary accepts coherent unreadable receipts and lists all unverified checks', () => {
  const receipt = {
    ...successfulReceipt,
    path: 'missing.txt',
    readable: false,
    size: null,
    sha256: null,
    format: 'unknown',
    verified: false,
    summary:
      'missing.txt 未通过核验 · readable: ENOENT · content 未核实 · size 未核实 · sha256 未核实 · requiredText 未核实',
    checks: [
      { name: 'path', status: 'passed' },
      { name: 'readable', status: 'failed', error: 'ENOENT' },
      { name: 'content', status: 'unverified' },
      { name: 'size', status: 'unverified', expected: 12 },
      { name: 'sha256', status: 'unverified', expected: sha256 },
      { name: 'requiredText', status: 'unverified' },
    ],
    failures: ['readable: ENOENT'],
    unverified: ['content', 'size', 'sha256', 'requiredText'],
  };
  const html = render(receipt, { error: true });
  assert.match(html, /核验未通过/);
  assert.match(html, /大小 未知/);
  assert.match(html, /失败 1/);
  assert.match(html, /未核实 4/);
  assert.match(html, /已验证 1/);
});

test('VerificationSummary checks CSV counters and required-text omissions without opening paths', () => {
  const receipt = {
    ...successfulReceipt,
    path: 'a-very-long-directory-name/report.csv',
    size: 20,
    format: 'csv',
    verified: false,
    summary: 'a-very-long-directory-name/report.csv 未通过核验 · requiredText: 未找到 "发布"',
    checks: [
      { name: 'path', status: 'passed' },
      { name: 'readable', status: 'passed' },
      { name: 'content', status: 'passed', kind: 'csv', rows: 3, columns: 2 },
      { name: 'requiredText', status: 'failed', missing: ['发布'] },
    ],
    failures: ['requiredText: 未找到 "发布"'],
  };
  const html = render(receipt, { error: true });
  assert.match(html, /行数 3/);
  assert.match(html, /列数 2/);
  assert.match(html, /缺少/);
  assert.match(html, /发布/);
  assert.doesNotMatch(html, /<a\b|<button\b|onClick/);
});

test('VerificationSummary returns null for malformed, partial, forged, wrong-tool or incomplete messages', () => {
  const failedCheck = {
    ...successfulReceipt,
    verified: true,
    checks: [
      ...successfulReceipt.checks.slice(0, 2),
      { name: 'content', status: 'failed', kind: 'text', error: 'bad text' },
    ],
  };
  const unverifiedCheck = {
    ...successfulReceipt,
    checks: [
      ...successfulReceipt.checks.slice(0, 2),
      { name: 'content', status: 'unverified', kind: 'text' },
    ],
  };
  const wrongArrays = { ...successfulReceipt, unverified: ['content'] };
  const missingField = { ...successfulReceipt } as Record<string, unknown>;
  delete missingField.failures;
  const unexpectedField = { ...successfulReceipt, injected: 'not part of the tool receipt' };

  assert.equal(render('not JSON'), '');
  assert.equal(render(`${JSON.stringify(successfulReceipt)} trailing`), '');
  assert.equal(render(null), '');
  assert.equal(render({ ...successfulReceipt, checks: [] }), '');
  assert.equal(render(missingField), '');
  assert.equal(render(unexpectedField), '');
  assert.equal(render(failedCheck), '');
  assert.equal(render(unverifiedCheck), '');
  assert.equal(render(wrongArrays), '');
  assert.equal(render(successfulReceipt, { error: true }), '');
  assert.equal(render(successfulReceipt, { running: true }), '');
  assert.equal(render(successfulReceipt, { truncated: true }), '');
  assert.equal(render(successfulReceipt, { role: 'assistant' }), '');
  assert.equal(render(successfulReceipt, { tool: 'read' }), '');
});

test('long goals count only fresh successful verification of a bound file version', () => {
  const step = message(successfulReceipt, {
    outcome: 'ok', callId: 'c', entryId: 'e', file: successfulReceipt.path, hash: sha256,
  });
  const facts = goalFacts(step);
  assert.equal(facts.length, 1);
  assert.deepEqual(goalFacts({ ...step, entryId: 'new' }), facts);
  assert.deepEqual(goalFacts({ ...step, hash: 'b'.repeat(64) }), []);
  assert.deepEqual(goalFacts({ ...step, file: 'other.txt' }), []);
  assert.deepEqual(goalFacts({ ...step, priorWorkspace: true }), []);
  assert.deepEqual(goalFacts({ ...step, error: true }), []);
  const web = { ...step, tool: 'fetch_url', text: JSON.stringify({ finalUrl: 'https://example.org/', text: 'body' }) };
  assert.deepEqual(goalFacts({ ...web, truncated: true }), []);
  assert.equal(goalFacts(web).length, 1);
});
