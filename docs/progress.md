# Friend 开发进度

[同步分支](https://github.com/youdongliangydl-afk/Friend/tree/progress/r1-r5) · [提交记录](https://github.com/youdongliangydl-afk/Friend/commits/progress/r1-r5/) · [构建与验收](development.md#阶段开发与统一验收)

**2026-12-26 · 开发中的候选版，待统一验收。** 分支用于跨设备同步源码。安装版独立发布。

## 阶段记录

| 阶段 | 当前进度 | 依据 |
| --- | --- | --- |
| 首次集成 | R1–R5 接入同一客户端，完成 19 组受控桌面检查 | [9cf7a5a](https://github.com/youdongliangydl-afk/Friend/commit/9cf7a5abbe6c661532a312feb6f20f91adb4aece) · [首次集成记录](evolution-acceptance.md) |
| 集中开发 | 补齐下列能力，已编写相应回归场景 | [阶段规划与验收场景](product-evolution.md) |
| 统一验收 | 将独立记录构建、受控桌面、真实模型、实际效果与操作边界 | [前期观察与复测方法](live-acceptance.md) |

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
