import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AnswerVisualSurface } from '../src/pi/answer-visual-contract';
import { chooseAnswerVisuals } from '../src/pi/answer-visual-policy';

test('receipts and blank replies do not add entries', () => {
  for (const reply of ['收到。', '收到，我会跟进。', '我会跟进！', 'Thanks!', '', '<!-- no user content -->', '> 第一天，打开设置并验证账户权限。']) {
    assert.deepEqual(chooseAnswerVisuals(reply, 'work'), { diagram: false, video: false, manual: false });
  }
});

test('a substantive answer can offer manual generation alone', () => {
  assert.deepEqual(chooseAnswerVisuals('建议把这份说明放在团队的项目目录下，方便其他同事日后查阅。', 'personal'), {
    diagram: false, video: false, manual: true,
  });
});

test('a compact, structured comparison can show a diagram without a video', () => {
  const reply = `方案对比
| 方案 | 优点 | 代价 |
| --- | --- | --- |
| A | 读延迟 30ms | 数据延迟可见 |
| B | 读延迟 80ms | 提供强一致性 |`;
  assert.deepEqual(chooseAnswerVisuals(reply, 'personal'), { diagram: true, video: false, manual: true });
});

test('an action sequence can show a video without a diagram', () => {
  const reply = `1. Open the account preferences and select your active account.
2. Enable the session expiry notice in Security.
3. Save the change and verify it on the sign-in screen.`;
  assert.deepEqual(chooseAnswerVisuals(reply, 'personal'), { diagram: false, video: true, manual: true });
});

test('a seven-day rollout can show both forms in Personal and Work', () => {
  const reply = `# 七天发布方案
## 架构与风险
入口网关和后端组件分层部署；旧模块与新模块依赖独立的数据通道。
## 方案对比
| 方案 | 请求延迟 | 入口 |
| -- | -- | -- |
| 分阶段 | 80 ms | 可单独回滚 |
| 全量 | 50 ms | 共用流量入口 |
## 阶段计划
第 1 天启动灰度并观察核心指标。
第 3 天验证稳定性后再扩大覆盖。
第 7 天发布到全部区域并复核遗留风险。`;
  for (const surface of ['personal', 'work'] as const) {
    assert.deepEqual(chooseAnswerVisuals(reply, surface), { diagram: true, video: true, manual: true });
  }
});

test('Work shows a diagram for moderate structure while Personal offers manual generation', () => {
  const reply = '应用有两个组件，前端负责工作区交互。后端模块处理文件读取并持久化队列。';
  assert.deepEqual(chooseAnswerVisuals(reply, 'work'), { diagram: true, video: false, manual: true });
  assert.deepEqual(chooseAnswerVisuals(reply, 'personal'), { diagram: false, video: false, manual: true });
});

test('legacy and unknown surfaces cannot offer automatic or manual generation', () => {
  const reply = '应用有两个组件，前端负责工作区交互。后端模块处理文件读取并持久化队列。';
  for (const surface of ['bots', 'unknown']) {
    assert.deepEqual(chooseAnswerVisuals(reply, surface as AnswerVisualSurface), { diagram: false, video: false, manual: false });
  }
});

test('code fences, sources, and ordinary translation formatting cannot trigger automatic entries', () => {
  const sequence = 'Step 1: Open the preferences and select your account.\nStep 2: Run a full verification on the account.\nStep 3: Save the change and publish to your workspace.';
  for (const reply of [
    'Read the original instructions for full details.\n\n## Sources\n' + sequence,
    'Here is an example string for the unit test.\n```md\n' + sequence + '\n```',
    'Here is an example string for the unit test.\n```md\n' + sequence,
    '**译文：**\n' + sequence,
    '## Translation\n' + sequence,
  ]) {
    assert.deepEqual(chooseAnswerVisuals(reply, 'work'), { diagram: false, video: false, manual: true });
  }
});

test('three distinct inline stages can carry a video, while repeating one stage does not', () => {
  assert.deepEqual(chooseAnswerVisuals('第 1 天登录控制台，第 2 天验证提示，第 3 天保存最终设置。', 'personal'), {
    diagram: false, video: true, manual: true,
  });
  assert.deepEqual(chooseAnswerVisuals('第 1 天准备资料。第 1 天检查配置。第 1 天整理反馈。', 'personal'), {
    diagram: false, video: false, manual: true,
  });
});
