# <img src="build/icon.svg" width="36" alt=""> Friend

Mac 上的 AI 助理。用 **Personal** 语音交办日常事务，在 **Work** 里和助理一起做项目。

[下载 v0.93.0 · Apple Silicon](https://github.com/youdongliangydl-afk/Friend/releases/download/v0.93.0/Friend-0.93.0-macOS-arm64.zip) · [安装与校验](docs/using-friend.md#下载安装) · [从源码运行](docs/using-friend.md#从源码启动) · [使用指南](docs/using-friend.md)

[![筹备读书会时，Personal 根据三人的回复找出共同空档，Work 把报名按钮固定在手机页面底部。](docs/images/friend-product.svg)](docs/images/friend-product.svg)

## Personal Agent

用语音协调日程、跟进回复，或让助理[操作 Mac](docs/using-friend.md#语音和电脑操作)。[主窗和悬浮窗](docs/images/personal-voice-confirmation.png)共用一通电话，你可以随时补充要求、确认或改口。

[![Personal 在主对话里跟进读书会的场地、领读和签到安排](docs/images/personal-agent.png)](docs/images/personal-agent.png)

## Work Agent

打开本地项目，让助理改代码、跑测试。边预览边口述调整，在 Git 面板核对未提交的改动和提交历史。

[![Work 修改读书会报名页，右侧 Git 面板列出项目的提交历史](docs/images/work-agent.png)](docs/images/work-agent.png)

## 设计思路

**减少打断。** 已授权的日常操作直接执行。永久删除前，助理先列出文件，等你确认。

**按需展开。** 回复先显示原文。适合演示的内容可点选生成[图稿或视频](spec/产品设计稿.md#在回复里切换图稿和视频)，在画面上划线追问。

**共用执行能力。** Personal 可以把项目任务交给 Work。两者都由本机管理权限，通过工具回执核对结果。

[![Personal 和 Work 连接同一个 Electron 本地宿主。会话进程通过官方 Pi SDK 调用模型，宿主校验工具请求并记录执行结果。](docs/images/friend-architecture.svg)](docs/images/friend-architecture.svg)

[产品设计](spec/产品设计稿.md) · [技术架构](spec/技术设计稿.md) · [开发与测试](docs/development.md) · [版本记录](https://github.com/youdongliangydl-afk/Friend/releases) · [MIT 许可证](LICENSE)

Work 核心功能基本齐备，Personal 持续迭代。[新版语音交互](docs/using-friend.md#最新源码中的语音交互)见 `main` 分支。界面截图使用示例资料。
