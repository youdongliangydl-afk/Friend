# Friend 开发进度

[同步分支](https://github.com/youdongliangydl-afk/Friend/tree/progress/r1-r5) · [提交记录](https://github.com/youdongliangydl-afk/Friend/commits/progress/r1-r5/) · [构建与验收](development.md#阶段开发与统一验收)

**2026-12-26 · 新版工程验收通过，真实模型回归进行中。** 分支用于跨设备同步源码。安装版独立发布。

## 阶段记录

| 阶段 | 当前进度 | 依据 |
| --- | --- | --- |
| 首次集成 | R1–R5 接入同一客户端，完成 19 组受控桌面检查 | [9cf7a5a](https://github.com/youdongliangydl-afk/Friend/commit/9cf7a5abbe6c661532a312feb6f20f91adb4aece) · [首次集成记录](evolution-acceptance.md) |
| 集中开发 | 已按同一提交独立构建，源码摘要与本机一致 | [7da302f](https://github.com/youdongliangydl-afk/Friend/commit/7da302fa491791c0a9c8fb014be836315993cab0) · [阶段规划](product-evolution.md) |
| 受控验收 | 开发版与签名版分别通过 20/20 组，包括双写冲突、合并与另存。运行时 54/54，候选配置 3/3 | [桌面套件](../test/pi-evolution-desktop.mjs) |
| 源码回归 | 首轮通过 1,639/1,641。两个旧用例要求注入模型提示或猜补项目名，已按明确契约更新。相关两套 23/23 通过。后续候选须全量复测。 | [执行回读](../test/pi-delivery-integration.test.ts) · [项目选择](../test/pi-project-target.test.ts) |
| 真实模型 | 同名项目交接、构建失败后自动修复和复编译已核实。范本首轮因测试定位失败，修正定位后核实自定义栏目、重启与撤权。 | [方法与前期观察](live-acceptance.md) |
| 真人可见路径 | 一次库存委托，直连模型，在可见窗口回读结果，重启仍为同一份终报。26 道回归另计，其中 23 道无可见打扰、22 道走完交付，效果单独复核。 | [测试口径](development.md#阶段开发与统一验收) |
| 第一轮修复 | 派工前需要用户确认的项目问题在面板处理。明确要求多种导出时，拒绝遗漏或合并项目，防止一种文件通过多项验收。相关 243 项测试与新增桌面用例通过。 | [交付约束](../src/pi/delivery-change.ts) · [面板桌面检查](../test/pi-personal-project-question-desktop.mjs) |

## 修复版工程验收

[固定版本 ca09681](https://github.com/youdongliangydl-afk/Friend/commit/ca09681040dc091b36cd0ed64d8df6186e997b75) · [21 组场景索引与回执摘要](acceptance/rc21-engineering.json)

| 检查 | 结果 | 验证内容 |
| --- | --- | --- |
| 源码与集成 | 1,649 / 1,649 | 未跳过。包括权限撤销、改向、答案回执与实际构建 |
| 打包运行时 | 54 / 54 | 打包后的模型协议和执行进程 |
| 候选配置 | 3 / 3 | 独立客户端标识及构建参数 |
| 开发版与签名版 | 两版各 21 / 21 | 使用受控模型验证真实窗口、流程和文件。另列真实模型效果 |

已核对 476 个构建输入、397 个测试文件与包内签名标识。源码摘要为 `1ab63ec885cd81477d03ed2ddd778d0ee9f05e5b6f234c2d98c102cc944dac0a`。签名只针对本机候选，尚未做 Apple 公证。原始日志与客户端截图仅在本机保留。

## 当前范围

| 方向 | 可以做什么 | 适用边界 |
| --- | --- | --- |
| R1 一次委托 | Work 插话后同步范围、顺序和验收。共享改动待决定时仍可准备独立文件。补件与关键决定在 Personal 面板处理。 | 已采用当前版本且能证明路径互不影响。等待期间不提交成果。只读委托拦截直接写入和终端回写。 |
| R2 主动跟进 | 指定项目失败后另开排查会话，修复后在副本中复验原构建。 | 仅预先授权的项目与允许复验的命令。npm 限单一 JS 入口、无外部依赖和额外生命周期钩子。 |
| R3 冲突处理 | 在 Work 里展开命令回执，逐文件对照基线、当前和候选，确认合并或另存。 | 新回执、有效授权和普通 UTF-8 文本。重叠修改不覆盖，写入后要重新测试。 |
| R4 电脑操作 | 用已授权第三方工具验证本地草稿和结果回读。 | 暂停自研接管。验收连接仅用于合成窗口。没有默认启用第三方服务或真实外发。 |
| R5 长期协作 | 办事范本可自定栏目、调整顺序、停用。新任务在开工时复核本次授权。 | 仅复用明确确认的格式。新要求优先，不能沿用旧事实、收件人或授权。 |

## 在另一台电脑查看

在已有的 Friend 仓库中运行以下只读命令，保留当前分支和未提交改动。

```sh
git fetch origin progress/r1-r5
git log -5 --oneline FETCH_HEAD
git show FETCH_HEAD:docs/progress.md
```

需要独立目录时，可以使用 `git worktree add --detach ../Friend-progress FETCH_HEAD`。构建说明见[开发文档](development.md)。
