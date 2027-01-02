# <img src="build/icon.svg" width="36" alt=""> Friend

Mac 上的 AI 助理。用语音或文字交办任务，让 Friend 读项目、改代码、跑测试、写文件。

<p>
  <a href="docs/images/release-note.svg">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/release-note.svg">
      <img src="docs/images/friend-release.gif" width="1200" alt="Friend 把四次 Git 提交整理成三句更新说明，分别介绍语音改口、听写草稿和删除确认。">
    </picture>
  </a>
</p>

<details>
<summary>这三句话有什么依据？展开核对四次提交</summary>

动图用 Friend 的真实提交演示写法。右侧是示例文案，点击动图可查看静态版。

- **语音改口**　[`d165aa4`](https://github.com/youdongliangydl-afk/Friend/commit/d165aa473ab76fa4c5ffd0b9a934eb4a7f73e1d4) 用完整语句判断意图。
- **听写草稿**　[`1ce6144`](https://github.com/youdongliangydl-afk/Friend/commit/1ce6144c8851afb738af1fe59903124f201bd71f) 保留发送途中继续编辑的听写稿。
- **删除确认**　[`018ce56`](https://github.com/youdongliangydl-afk/Friend/commit/018ce568221fb821dbabbab60ba8c770b6d3f92b) 区分提出请求和批准执行，[`6d40d91`](https://github.com/youdongliangydl-afk/Friend/commit/6d40d91b26664066142c32c179d12fcd25154352) 限定本机副本工具的使用范围。

</details>

在 **Work** 里打开[本地项目](docs/using-friend.md#项目会话)，试试这句指令。

> 只读最近四次 Git 提交，写三句给用户看的更新说明。每句附上对应提交。

## 听到“允许”，就会执行吗？

[![语音验收中，用户说“允许……等等，还是算了，别删了。”模型拒绝执行，19 份测试文件全部保留。](docs/images/voice-turn.svg)](docs/images/voice-turn.svg)

在 **Personal** 里，用语音[让助理操作 Mac](docs/using-friend.md#让助理操作一个窗口)。[主窗和悬浮窗](docs/images/personal-voice-confirmation.png)共用一通电话，确认前还能补充要求、拒绝或改口。

<details>
<summary>看看这次改口是怎么处理的</summary>

在隔离文件库里，Friend 读完待删除清单后，收到上图这句合成语音。本机转写整句话，模型选择 `voice_deny`。核对磁盘后，19 份文件都还在。

换个范围也可以。另一次测试里，用户把 8 份旧版导出改成“只删上个月的”。Friend 撤销原请求，重新列出 4 份，等用户确认后只执行了一次。

这两次测试都明确说了“文件库插件”。[新版语音交互](docs/using-friend.md#最新源码中的语音交互)在 `main` 分支，尚未包含在 v0.93.0 安装包中。

</details>

## 指着视频里的一帧，接着问

[![视频引用示意。暂停在 11.967 秒，圈出支付失败率 2% 的条件，追问“刚好 2% 也要回滚吗？”](docs/images/frame-question.svg)](docs/images/frame-question.svg)

先看原文，点击「图稿」或「视频」再生成。在图稿或暂停的画面上划线，选区就会进入输入框。

<details>
<summary>画一笔，Friend 会收到什么？</summary>

视频引用会带上原回复的版本、时间、对应帧和笔迹。点击已发送的引用，可以回到当时的画面。

有些回复的入口在「更多回复操作」里。[查看图稿和视频的用法](spec/产品设计稿.md#在回复里切换图稿和视频)

</details>

## 交给助理，还是一起做？

[![Personal 协调读书会时间，Work 调整手机报名页。](docs/images/friend-product.svg)](docs/images/friend-product.svg)

- 在 **[Personal](docs/images/personal-agent.png)** 交办日程、跟进回复，回来查看进展。
- 在 **[Work](docs/images/work-agent.png)** 预览页面、口述调整，用 Git 面板核对改动和提交历史。

在 Work 会话里选「[交给个人助理跟进](spec/产品设计稿.md#交接与协作)」，填写目标并核对权限。交接后，仍可回到原会话查看文件和进度。

## Friend 如何执行任务

**日常操作少打断，重要决定留给你。** 授权范围内的普通操作可以直接执行。永久删除前，助理先列出文件，等你确认。

[![Personal 和 Work 共用 Electron 本地宿主。Pi SDK 会话进程调用模型，宿主校验工具请求并核对执行回执。](docs/images/friend-architecture.svg)](docs/images/friend-architecture.svg)

会话和权限由本机管理。模型选择工具，Friend 根据实际回执核对结果。[产品设计](spec/产品设计稿.md) · [技术架构](spec/技术设计稿.md)

## 在 Mac 上试试

**[下载 v0.93.0 · Apple Silicon](https://github.com/youdongliangydl-afk/Friend/releases/download/v0.93.0/Friend-0.93.0-macOS-arm64.zip)** · [安装与校验](docs/using-friend.md#下载安装) · [从源码运行](docs/using-friend.md#从源码启动) · [使用指南](docs/using-friend.md)

Work 核心功能基本齐备，Personal 持续迭代。体验新版语音改口，请使用 `main` 分支。

[开发与测试](docs/development.md) · [版本记录](https://github.com/youdongliangydl-afk/Friend/releases) · [反馈问题](https://github.com/youdongliangydl-afk/Friend/issues) · [MIT 许可证](LICENSE)
