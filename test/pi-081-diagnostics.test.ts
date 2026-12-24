import assert from 'node:assert/strict';
import test from 'node:test';
import { ptcRecoveryHint } from '../src/pi/ptc-diagnostics';

const receipt = (error: string, output = '') =>
  'Script failed\nWall time 0.04s\nError:\n' + error + '\nOutput:\n' + output;

test('successful codemode output returns no hint even when output mentions failures', () => {
  assert.equal(ptcRecoveryHint('Script completed\nWall time 0.01s\nOutput:\n42'), undefined);
  assert.equal(
    ptcRecoveryHint(
      'Script completed\nWall time 0.01s\nOutput:\nScript failed\ntimed out invalid JSON tools.write',
    ),
    undefined,
  );
});

test('non-receipt text is not interpreted', () => {
  assert.equal(ptcRecoveryHint(''), undefined);
  assert.equal(ptcRecoveryHint('   '), undefined);
  assert.equal(ptcRecoveryHint('请帮我读取 a.txt 并统计金额'), undefined);
  assert.equal(ptcRecoveryHint('{"ok":true,"value":1}'), undefined);
});

test('unavailable sandbox tools point to the three callable reads and direct calls', () => {
  for (const failure of [
    receipt('TypeError: tools.write is not a function'),
    receipt("TypeError: tools['run_shell'] is not a function"),
    receipt('ReferenceError: run_shell is not defined'),
    receipt('Error: Tool write is not available in this sandbox'),
  ]) {
    const hint = ptcRecoveryHint(failure);
    assert.ok(hint);
    assert.match(hint, /tools\.read、tools\.list、tools\.grep/);
    assert.match(hint, /直接调用/);
    assert.match(hint, /不要原样重试/);
  }
});

test('argument type errors are distinguished from file version changes', () => {
  const invalid = ptcRecoveryHint(
    receipt(
      'readText: path must be a non-empty string [type=invalid_input, index=0, hint=输入路径必须是非空字符串]',
    ),
  );
  assert.ok(invalid);
  assert.match(invalid, /参数或类型/);
  assert.doesNotMatch(invalid, /版本已变化/);
  const badHash = ptcRecoveryHint(
    receipt(
      'readText: expectedHash must be 64 lowercase hex characters [type=invalid_input, index=0, hint=expectedHash 格式无效]',
    ),
  );
  assert.ok(badHash);
  assert.match(badHash, /参数或类型/);
  const changed = ptcRecoveryHint(
    receipt(
      'readText: failed to read "SECRET-PATH.txt": 文件已变化，请重新读取 [type=version_changed, index=0, hint=文件已变化，请重新读取]',
    ),
  );
  assert.ok(changed);
  assert.match(changed, /版本已变化/);
  assert.match(changed, /重新读取/);
  assert.match(changed, /不要原样重试/);
});

test('JSON format errors give parsing guidance without echoing the payload', () => {
  const hint = ptcRecoveryHint(
    receipt(
      'readJsonBatch: invalid JSON [type=invalid_json, index=1, hint=JSON 格式无效] {"secret":"SECRET-BODY-991"}',
    ),
  );
  assert.ok(hint);
  assert.match(hint, /JSON 格式无效/);
  assert.match(hint, /readText/);
  assert.match(hint, /不要原样重试/);
  const native = ptcRecoveryHint(
    receipt('SyntaxError: Unexpected token \'<\', "SECRET-RAW" is not valid JSON'),
  );
  assert.ok(native);
  assert.match(native, /JSON 格式无效/);
  assert.ok(!native.includes('SECRET-RAW'));
});

test('empty failure content asks for an explicit error instead of a blind retry', () => {
  for (const failure of [
    'Script failed',
    'Script failed\nWall time 0.02s',
    'Script failed\nWall time 0.02s\nError:\n\nOutput:\n',
    'Script failed\nWall time 0.02s\nError:\nundefined\nOutput:\n',
  ]) {
    const hint = ptcRecoveryHint(failure);
    assert.ok(hint);
    assert.match(hint, /没有错误详情/);
    assert.match(hint, /显式抛出/);
    assert.match(hint, /不要原样重试/);
  }
});

test('timeouts and size limits have different recovery actions', () => {
  const timeout = ptcRecoveryHint(receipt('Error: Script timed out after 500ms'));
  assert.ok(timeout);
  assert.match(timeout, /超时/);
  assert.match(timeout, /拆分|减少/);
  const limit = ptcRecoveryHint(
    receipt(
      'readTextBatch: total content exceeds 8 Mi characters [type=total_too_large, index=0, hint=批量内容超过 8 Mi 字符]',
    ),
  );
  assert.ok(limit);
  assert.match(limit, /超过限制/);
  assert.match(limit, /缩小批量|分批/);
  assert.notEqual(timeout, limit);
  const outputLimit = ptcRecoveryHint(receipt('Error: Output exceeded max_output_tokens limit'));
  assert.ok(outputLimit);
  assert.match(outputLimit, /超过限制/);
});

test('read and response failures stay separate, and unknown failures get generic guidance', () => {
  const read = ptcRecoveryHint(
    receipt('readText: failed to read "/private/SECRET.txt": permission denied: /private/SECRET.txt'),
  );
  assert.ok(read);
  assert.match(read, /读取失败|响应异常/);
  assert.match(read, /不要原样重试/);
  const unknown = ptcRecoveryHint(receipt('Error: boom SECRET-MESSAGE /secret/path'));
  assert.ok(unknown);
  assert.match(unknown, /脚本执行失败/);
  assert.match(unknown, /不要原样重试/);
});

test('hints never echo script text, paths or file data from concatenated receipts', () => {
  const sentinel = 'SECRET-SENTINEL-7731';
  const failures = [
    receipt(`TypeError: tools.write is not a function at ${sentinel}`),
    receipt(`readTextBatch: expected up to 64 paths ${sentinel} [type=invalid_input]`),
    receipt(`readJson: invalid JSON ${sentinel} [type=invalid_json]`),
    receipt(`readText: incomplete or changed file ${sentinel} [type=version_changed]`),
    receipt(`Error: timed out ${sentinel}`),
    receipt(`Error: too large ${sentinel} [type=too_large]`),
    receipt(`Error: permission denied: /private/${sentinel} [type=read_failed]`),
    receipt(`Error: ${sentinel}`),
    receipt(`${sentinel}`, sentinel),
  ];
  for (const failure of failures) {
    const hint = ptcRecoveryHint(failure);
    assert.ok(hint);
    assert.ok(!hint.includes(sentinel), 'hint leaked receipt text: ' + hint);
    assert.ok(!hint.includes('/private'), 'hint leaked path: ' + hint);
    assert.match(hint, /修改.*脚本|重新读取|显式抛出/);
    assert.match(hint, /不要原样重试/);
  }
});
