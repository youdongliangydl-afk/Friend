# <img src="build/icon.svg" width="36" alt=""> Friend

在 Mac 上用语音或文字交办任务。用 [Personal](#personal-agent) 协调日程、跟进事项，用 [Work](#work-agent) 处理项目、运行测试和交付文件。

**开发进度**　Work 功能基本齐备。Personal 正在开发迭代中。

**[下载 Friend v0.93.0 · Apple Silicon](https://github.com/youdongliangydl-afk/Friend/releases/download/v0.93.0/Friend-0.93.0-macOS-arm64.zip)** · [SHA-256 校验文件](https://github.com/youdongliangydl-afk/Friend/releases/download/v0.93.0/SHA256SUMS.txt) · [更新说明](https://github.com/youdongliangydl-afk/Friend/releases/tag/v0.93.0)

[快速开始](#快速开始) · [使用指南](docs/using-friend.md) · [产品设计稿](spec/产品设计稿.md) · [技术设计稿](spec/技术设计稿.md)

## 最新源码 · 语音交办与改口

新版语音交互可从 `main` 分支[启动体验](#快速开始)。v0.93.0 安装包暂未包含这次更新。

Personal 和 Work 在本机完成语音转写，再由当前模型结合上下文理解整句话，选择相应的工具。听写只填入草稿，手动发送后才处理。

**Personal · 一通电话，两个窗口**　主窗和悬浮窗共用同一通话。比如，助理读出将永久删除的 8 份旧版导出后，你可以在任一窗口确认、拒绝或改口。

[![Personal 主窗与悬浮窗同时显示同一笔 8 份文件的删除确认](docs/images/personal-voice-confirmation.png)](docs/images/personal-voice-confirmation.png)

| 你说 | Friend 的处理 |
| --- | --- |
| “等等，只删上个月的，其他都别动。” | 撤销原请求，重新列出符合条件的 4 份文件，等你确认。 |
| “允许……等等，还是算了，别删了。” | 按整句的最终意思取消，保留文件。 |
| “他说允许，我可没说。” | 保留待确认的清单，文件不变。 |
| “我同意，现在就执行吧。” | 只执行当前已读完、仍有效的那一笔操作。 |

使用外部文件库时，建议说出已启用的插件名。只说“文件库”时，模型可能找不到对应工具。

**Work · 口述调整**　任务进行中可以提问、定位问题或调整要求。先说“标题改成红色，副标题不要动”，再说“颜色换蓝的”，调整稿会保留“副标题不要动”。连续通话中可以口头确认、拒绝或继续修改，确认后才提交调整稿。

## 0.93.0 更新

- **Work**　精简设置、工作台和核对卡。新会话默认在有效授权内自动执行，已有审批偏好继续生效。永久删除等超高危动作仍需本人核对对象和后果后确认。
- **Personal**　主窗和悬浮小窗共用同一条主对话、通话和审批。通话小窗只保留可拖动的通话面板，按需展开字幕和确认。点按 macOS 程序坞里的 Friend 图标可唤回主窗。
- **执行与启动**　继续使用官方 Pi SDK，减少指定场景中的重复工具输出和短末页往返。冷启动时，单杯与 Friend 字标从窗口左右沿中线靠近，在中央轻碰后收拢至侧栏图标。

## Work Agent

> 帮我调整读书会报名页，手机上能随时看到报名按钮，桌面版保持原样。

[![Work 会话与 Git 面板中的读书会报名页提交历史](docs/images/work-agent.png)](docs/images/work-agent.png)

选择本地项目，在会话里交办任务、补充要求或核对测试结果。工作台可以预览页面、查看文件、打开终端。常用流程可以在会话里整理成 Skill。

Git 面板有两个入口。「未提交」列出工作区改动。「提交历史」先显示提交列表，点选一条，在原位置查看该次差异。返回后可以从刚才的位置继续浏览。

模型旁的圆环外圈表示上下文占用，中心数字表示缓存命中率。悬停查看读数，点击展开用量分布。[读数与统计范围](spec/产品设计稿.md#怎样看懂模型旁的圆环)

## Personal Agent

> 帮我协调三人的时间，周六青禾读书会，场地林岚、领读周宁、签到陈禾。

[![Personal 主对话中的多人约时间卡片](docs/images/personal-agent.png)](docs/images/personal-agent.png)

告诉 Friend 参与人和时间，缺少的条件可以在下一句话补上。粘贴各方的回复后，可以只核对这一次，也可以指定跟进期限。消息草稿支持直接编辑或口述修改，确认后发送。

- **为你准备**　查看助理主动整理的成果。可在「设置 → 主动工作」设置每月用量预算。
- **我的事项**　查看进度、待确认事项和历史交付。
- **关于你**　调整记忆、偏好与不再学习的内容。

*双窗截图来自新版客户端的语音验收，使用合成语音和隔离测试文件。报名页和约时间截图来自 v0.92.0，使用示例资料和本机模拟回复。*

## 图稿与视频

Personal 和 Work 都先显示完整原文。客户端在本地判断是否显示「图稿」和「视频」按钮，点击后才生成对应内容。在同一条回复中切换视图，在图稿或暂停的视频上划线，就能带着选区追问。点击视频引用可回到对应帧和标记位置。

## 快速开始

1. 将安装包和校验文件放在同一目录，在该目录打开终端，运行 `shasum -a 256 -c SHA256SUMS.txt`。
2. 看到 `OK` 后解压。如果是升级，请先退出旧版并[备份数据](docs/development.md#数据与升级)。
3. 将 `Friend.app` 拖入「应用程序」并打开。

安装包使用本地证书签名，未经 Apple 公证。电脑操作功能需要 macOS 14 或更高版本。[安装指南](docs/using-friend.md#下载安装)

<details>
<summary>从源码启动</summary>

运行最新的 `main` 分支需要 macOS、Git、Node.js 24 或以上版本、npm 和 Apple 命令行工具。

```sh
git clone --branch main https://github.com/youdongliangydl-afk/Friend.git
cd Friend
npm ci
npm start
```

如需运行与安装包相同的版本，将第一行的 `--branch main` 换成 `--branch v0.93.0`。

</details>

### 连接模型

首次打开选择「连接模型服务」。也可以稍后从「设置 → 模型服务 → 添加服务」接入。

1. **选择服务商。** 按下表选择授权方式。
2. **选择型号。** 从目录勾选模型。标准 API 未返回目录时，可手动填写型号并测试连接。
3. **分配主模型。** 分别为 Personal 和 Work 选择模型，保存后即可开始对话。

| 服务 | 接入方式 |
| --- | --- |
| OpenAI | 在浏览器授权 ChatGPT 套餐，或使用开放平台 API Key |
| MiniMax | 选择国内站或国际站，通过 [MiniMax 官方工具 mmx](https://github.com/MiniMax-AI/cli) 在浏览器授权，或使用标准 API Key |
| DeepSeek、智谱 GLM / Z.AI、Kimi / Moonshot | 对应开放平台的 API Key |
| 火山方舟、自定义服务 | 填写接入点 ID 或型号、服务地址与密钥，按服务商选择接口协议 |

不同公司的账号可同时连接，同一家公司保留一个当前账号。MiniMax 套餐授权后，Friend 依据套餐信息预填可选文本模型，供你确认。套餐适用于主动发起的文本对话，定时和后台工作需另选适用的连接。[账号、用量与计费方式](spec/产品设计稿.md#多家公司账号同时连接)

## 语音和电脑操作

**听写**将语音放入草稿，**语音通话**支持连续交流。在 Personal 中开启 Freefall 与所需系统权限后，可以说「打开计算器，点击数字 3」。已获授权且目标明确的普通动作可自动执行，需要确认时界面会显示目标和动作。你可以随时说「停止电脑操作」或接管键鼠。

[配置语音和电脑操作](docs/using-friend.md#语音和电脑操作) · [屏幕感知与授权范围](spec/产品设计稿.md#窗口授权管到哪里)

## 数据与权限

会话和项目由本机管理。提交的消息、附件、语音转写、工具输出和获准的画面可能发给所选模型或工具服务。个人助理及其受托任务可使用已启用的工具，包括写文件和运行命令。请按任务选择工作目录和授权范围。

[安装与升级](docs/using-friend.md#下载安装) · [开发、验证与备份](docs/development.md) · [版本进度](docs/progress.md) · [反馈问题](https://github.com/youdongliangydl-afk/Friend/issues) · [MIT 许可证](LICENSE)

Friend 使用 Pi、Electron、React 和 TypeScript 构建。部分 macOS 能力使用 Swift。[Freefall](src/pi/native/Freefall/LICENSE.txt) 等第三方组件保留各自的许可证。
