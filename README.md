# <img src="build/icon.svg" width="36" alt=""> Friend

Mac 上的 AI 助理。和 **Personal** 通话，把事情交给它办。打开 **Work**，在项目里直接参与每一步。

[产品演示](#产品演示) · [产品设计理念](#产品设计理念) · [技术架构设计](#技术架构设计)

## 产品演示

### Personal · 一通电话，办完三件事

从悬浮窗拨通助理，算库存、追问总数，再确认清理旧文件。

> “18 箱，每箱 28 件。把总件数填回库存表，记得保存。”

<p>
  <a href="docs/media/personal-tour.mp4?raw=true">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/personal-tour.png">
      <img src="docs/images/personal-tour.gif" width="1280" alt="Personal 通话演示。助理将 504 件写入库存表，回答总数追问，收到语音确认后删除 36 份旧版导出。">
    </picture>
  </a>
</p>

[播放有声演示 · 35 秒](docs/media/personal-tour.mp4?raw=true) · [语音与电脑操作](docs/using-friend.md#语音和电脑操作)

### Work · 从新建项目到交付手机报名页

用本地文件夹创建「青禾读书会」项目，点「＋」新建会话。发送要求后，在工作台查看交付的页面。

> 做一个手机报名页，列出书目、时间、地点和名额。把「立即报名」固定在底部，保存为独立的 HTML 文件，检查 390 px 手机布局。

<p>
  <a href="docs/media/work-tour.mp4?raw=true">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/work-tour.png">
      <img src="docs/images/work-tour.gif" width="1280" alt="Work 分步演示。创建项目、新建会话、输入并发送需求，随后写入 HTML、运行检查，在工作台打开手机预览。向下滚动，报名按钮仍在底部。">
    </picture>
  </a>
</p>

[播放演示 · 32 秒](docs/media/work-tour.mp4?raw=true) · [下载报名页](docs/examples/reading-club.html?raw=true) · [项目指南](docs/using-friend.md#项目会话)

<details>
<summary>演示环境与验证结果</summary>

- **Personal**　同一通电话的客户端录屏节选，使用合成语音、模拟服务和测试文件。核对到库存表写入 504 件，36 份测试文件仅在确认后删除。
- **Work**　按操作顺序串联客户端截图，使用示例目录和模拟模型回复。Work 实际写入了 [reading-club.html](docs/examples/reading-club.html) 并运行检查。另在 390 px 宽度验证了滚动时按钮固定，打开文件后点击按钮可跳到预约区域。

</details>

## 产品设计理念

**Work** 面向专业用户，按项目组织会话、文件和工具。**Personal** 复用 Work 的能力，让你说出目标，由助理跟进和交付。

[![同一份读书会报名页，既能在 Work 里分会话完成，也能通过 Personal 口述目标并委托执行。两条路径共用 Work 的项目、会话、工具和交付能力。](docs/images/friend-product.svg)](docs/images/friend-product.svg)

我们的目标是让 Work 能完成的任务，都能通过一通电话交给 Personal。你也可以随时回到项目里[查看过程和交付文件](spec/产品设计稿.md#交接与协作)。

## 技术架构设计

两个入口共用本地宿主。模型提出工具请求，Friend 核对权限和操作范围，再根据执行回执确认结果。

[![Friend 桌面架构。React 主窗与悬浮窗通过 IPC 连接 Electron 主进程。主进程调度个人助理、项目委托和 Pi 会话，分别连接模型、工具、原生组件和本地存储。](docs/images/friend-architecture.svg)](docs/images/friend-architecture.svg)

[产品设计稿](spec/产品设计稿.md) · [技术设计稿](spec/技术设计稿.md#架构全景) · [开发与测试](docs/development.md)

---

**[下载 v0.93.0 · Apple Silicon](https://github.com/youdongliangydl-afk/Friend/releases/download/v0.93.0/Friend-0.93.0-macOS-arm64.zip)** · [安装与校验](docs/using-friend.md#下载安装) · [从源码运行](docs/using-friend.md#从源码启动) · [使用指南](docs/using-friend.md)

Work 核心功能基本齐备，Personal 持续迭代。[新版语音交互](docs/using-friend.md#最新源码中的语音交互)在 `main` 分支，尚未包含在 v0.93.0 安装包中。

[版本记录](https://github.com/youdongliangydl-afk/Friend/releases) · [反馈问题](https://github.com/youdongliangydl-afk/Friend/issues) · [MIT 许可证](LICENSE)
