# <img src="build/icon.svg" width="36" alt=""> Friend

Mac 上的 AI 助理。用 **Personal** 语音操作电脑、跟进日程，用 **Work** 开发项目、交付文件。都能在画面上划线追问。

[功能](#功能展示) · [15 秒演示](#使用演示) · [产品理念](#产品设计理念) · [技术架构](#技术架构设计)

## 功能展示

### Personal · 语音通话与电脑操作

> “240 份物料，每份 85 元。四组平摊，算好记到备忘录。”

[![连续三句语音交办。用计算器算出 240 份物料共 20,400 元，每组 5,100 元，再把两个数写进活动预算。](docs/images/voice-budget.svg)](docs/images/voice-budget.svg)

开启[电脑操作](docs/using-friend.md#让助理操作一个窗口)后，可以在同一通电话里接着问、补充要求或改口。[主窗和悬浮窗](docs/images/personal-voice-confirmation.png)共享通话和进度。

### Personal · 日程协调与待办提醒

> “帮我约好周六读书会的时间。报名超过 36 人提醒我一次，跟进到周五下午五点。”

助理根据三位组织者的回复找出[共同空档](docs/images/personal-agent.png)。授权跟进报名表后，第 37 人报名时提醒你。

### Work · 项目开发、测试与 Git

> “把报名按钮固定在手机屏幕底部，桌面版保持原样。改完跑一下测试。”

在[本地项目](docs/using-friend.md#项目会话)里预览报名页、核对测试结果。打开 [Git 面板](docs/images/work-agent.png)查看未提交的改动，点选历史提交查看差异。

### Work · 资料整理与文件交付

> “把最近四次 Git 提交写成用户能看懂的三句话，保存为「更新说明.md」。”

<p>
  <a href="docs/images/release-note.svg">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/release-note.svg">
      <img src="docs/images/friend-release.gif" width="1200" alt="以 Friend 四次真实代码提交为素材，演示把语音改口、听写草稿和删除确认写进更新说明。">
    </picture>
  </a>
</p>

<details>
<summary>对照示例中的四次提交</summary>

- **语音改口**　[`d165aa4`](https://github.com/youdongliangydl-afk/Friend/commit/d165aa473ab76fa4c5ffd0b9a934eb4a7f73e1d4) 按完整语句理解意图。
- **听写草稿**　[`1ce6144`](https://github.com/youdongliangydl-afk/Friend/commit/1ce6144c8851afb738af1fe59903124f201bd71f) 保留发送途中继续编辑的听写稿。
- **删除确认**　[`018ce56`](https://github.com/youdongliangydl-afk/Friend/commit/018ce568221fb821dbabbab60ba8c770b6d3f92b) 区分提出请求和批准执行，[`6d40d91`](https://github.com/youdongliangydl-afk/Friend/commit/6d40d91b26664066142c32c179d12fcd25154352) 限定本机副本工具的使用范围。

</details>

### Personal 与 Work · 图稿、视频与画线追问

> “方案里说支付失败率超过 2% 就回滚。刚好 2% 呢？”

[![暂停在 11.967 秒，圈出支付失败率 2% 的条件，带着这一帧的选区继续追问。](docs/images/frame-question.svg)](docs/images/frame-question.svg)

先读原文，再按需生成图稿或视频。暂停后圈出「2%」，选区和对应帧会一起进入输入框。[查看画线用法](spec/产品设计稿.md#在回复里切换图稿和视频)。

### 使用演示

**用语音整理文件。** 在 Personal 发起通话，点名已启用的文件库插件。

> “用文件库插件把旧副本移到废纸篓，原件和新副本都要保留。”

<p>
  <a href="docs/media/personal-demo.mp4?raw=true">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/personal-demo.png">
      <img src="docs/images/personal-demo.gif" width="1200" alt="Personal 收到语音指令，检查 19 份测试文件，将 2 份旧副本移入废纸篓，其余 17 份留在原处。">
    </picture>
  </a>
</p>

[有声版 MP4 · 15 秒](docs/media/personal-demo.mp4?raw=true) · 客户端实录节选，使用合成语音和测试文件。2 份旧副本移入废纸篓，其余 17 份保持原样。

## 产品设计理念

**让你决定参与多少。** 日程和提醒可以交给助理持续跟进。需要反复调整的页面，可以留在项目里一边预览一边改。

[![一场读书会的两种协作方式。Personal 跟进三人的时间，Work 调整手机报名页。](docs/images/friend-product.svg)](docs/images/friend-product.svg)

**交接后仍能回看。** 在 Work 会话里选「[交给个人助理跟进](spec/产品设计稿.md#交接与协作)」，填写目标并核对权限。之后仍能回到原会话查看进度和文件。

**减少打断，保留决定权。** 授权范围内的普通操作可以直接执行。永久删除前，助理先列出文件，等你确认。

<details>
<summary>说到一半改了主意，会发生什么？</summary>

![以完整语音判断最后的决定，19 份测试文件全部保留。](docs/images/voice-turn.svg)

这次测试中，模型根据整句话拒绝了删除请求。另一次，用户要求“只删上个月的”，助理把清单从 8 份缩小到 4 份，等用户重新确认后才执行。

</details>

## 技术架构设计

Personal 和 Work 共用一个本地宿主。模型提出操作请求，Friend 核对权限，再根据工具回执确认实际结果。

[![两个入口共用 Electron 本地宿主。会话进程通过官方 Pi SDK 调用模型，获准的文件、终端、浏览器和 macOS 操作返回执行回执。](docs/images/friend-architecture.svg)](docs/images/friend-architecture.svg)

[Electron 主进程](src/pi/main.ts)管理窗口和系统资源，[PiHost](src/pi/host.ts) 管理会话与授权。普通会话在独立子进程里通过官方 Pi SDK 调用模型。

[产品设计稿](spec/产品设计稿.md) · [技术设计稿](spec/技术设计稿.md) · [开发与测试](docs/development.md)

---

**[下载 v0.93.0 · Apple Silicon](https://github.com/youdongliangydl-afk/Friend/releases/download/v0.93.0/Friend-0.93.0-macOS-arm64.zip)** · [安装与校验](docs/using-friend.md#下载安装) · [从源码运行](docs/using-friend.md#从源码启动) · [使用指南](docs/using-friend.md)

Work 核心功能基本齐备，Personal 持续迭代。[新版语音交互](docs/using-friend.md#最新源码中的语音交互)在 `main` 分支，尚未包含在 v0.93.0 安装包中。

[版本记录](https://github.com/youdongliangydl-afk/Friend/releases) · [反馈问题](https://github.com/youdongliangydl-afk/Friend/issues) · [MIT 许可证](LICENSE)
