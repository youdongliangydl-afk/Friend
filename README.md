# <img src="build/icon.svg" width="36" alt=""> Friend

**在 Mac 上用语音或文字交办任务，从同一段对话跟进到交付。** 用 Personal 安排日常事务，用 Work 在项目里改文件、跑测试、看结果。

[快速开始](#快速开始) · [使用指南](docs/using-friend.md) · [产品设计稿](spec/产品设计稿.md) · [技术设计稿](spec/技术设计稿.md) · [Mac 安装包](https://github.com/youdongliangydl-afk/Friend/releases/latest)

**v0.90.0 源码版**　[从源码启动](#快速开始)可体验新版模型服务、用量圆环与语音控制。直接下载安装请查看 [GitHub Releases](https://github.com/youdongliangydl-afk/Friend/releases)，安装包的版本以发布页为准。

| [Personal Agent](#personal-agent) · 个人助理 | [Work Agent](#work-agent) · 项目工作区 |
| :--- | :--- |
| [![主对话核对展厅入口和接待安排](docs/images/personal-agent.png)](docs/images/personal-agent.png) | [![工作台对照报名页修改前后的效果](docs/images/work-agent.png)](docs/images/work-agent.png) |
| 交办、跟进、确认和查收成果 | 规划、修改、测试和审阅差异 |

*上图为 0.89.0 客户端实拍，使用示例资料和模拟模型回复。*

## 快速开始

从源码运行需要 macOS、Git、Node.js 24 或以上版本、npm 和 Apple 命令行工具。

```sh
git clone --branch v0.90.0 https://github.com/youdongliangydl-afk/Friend.git
cd Friend
npm ci
npm start
```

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

## Personal Agent

> 核对场地图和接待表，帮我写一份发给志愿者的通知。把有冲突的地方单列出来。

在「主对话」附上文件并交办。Friend 可以把复杂工作交给 Work，带回结果和可核对的材料。消息草稿可以直接编辑，也可以口述修改，确认后再发送。

- **为你准备** 汇集助理主动整理的成果。可在「设置 → 主动工作」按百万 Token 设置自然月预算。
- **我的事项** 查看进度、待确认事项和历史交付。
- **关于你** 查看和调整记忆、偏好与不再学习的内容。

## Work Agent

> 把活动报名按钮移到手机首屏，保留桌面版布局。先给我看计划，改完跑测试。

选择本地项目，在会话中确认计划。执行期间可以补充要求，在工作台查看文件、变更、终端和检查结果。打开静态 HTML 预览，可对照修改前后的页面。常用流程可以直接在 Work 会话里整理成 Skill。

模型旁的圆环用外圈表示上下文占用，中心数字表示缓存命中率。悬停可查看两项读数，点击可展开用量分布。[读数与统计范围](spec/产品设计稿.md#怎样看懂模型旁的圆环)

## 语音和电脑操作

**听写**将语音放入草稿，**语音通话**支持连续交流。在 Personal 中开启所需的电脑权限后，可以说「打开计算器，点击数字 3」，核对窗口和动作，再授权 Friend 通过 Freefall 操作。你可以随时说「停止电脑操作」或接管键鼠。

[配置语音和电脑操作](docs/using-friend.md#语音和电脑操作) · [屏幕感知与授权范围](spec/产品设计稿.md#窗口授权管到哪里)

## 数据与权限

会话和项目由本机管理。提交的消息、附件、语音转写、工具输出和获准的画面可能发给所选模型或工具服务。个人助理及其受托任务可使用已启用的工具，包括写文件和运行命令。请按任务选择工作目录和授权范围。

[安装与升级](docs/using-friend.md#下载安装) · [开发、验证与备份](docs/development.md) · [版本进度](docs/progress.md) · [反馈问题](https://github.com/youdongliangydl-afk/Friend/issues) · [MIT 许可证](LICENSE)

Friend 使用 Pi、Electron、React 和 TypeScript 构建。部分 macOS 能力使用 Swift。[Freefall](src/pi/native/Freefall/LICENSE.txt) 等第三方组件保留各自的许可证。
