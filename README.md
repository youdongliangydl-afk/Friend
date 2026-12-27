# <img src="build/icon.svg" width="38" alt=""> Friend

Friend 是 macOS 上的 AI 助手。用 **Personal Agent** 交办和跟进任务，用 **Work Agent** 开发项目、审阅改动。

[下载 Mac 版](https://github.com/youdongliangydl-afk/Friend/releases/latest) · [快速开始](#快速开始) · [使用指南](docs/using-friend.md)

| [Personal Agent](#personal-agent)<br>个人助理 | [Work Agent](#work-agent)<br>项目工作区 |
| :--- | :--- |
| [![个人助理在主对话中核对展厅入口和接待安排，右侧显示事项已完成](docs/images/personal-agent.png)](docs/images/personal-agent.png) | [![北岸书店项目的代码差异、测试结果和手机端报名页修改前后对照](docs/images/work-agent.png)](docs/images/work-agent.png) |
| 一次交办，核对后统一汇报。 | 分会话开发，随时插话调整。 |

*点击图片可看完整窗口。两图均为 Friend 客户端实拍，使用示例资料和模拟模型回复。*

**版本提示**　[已发布的 0.89.0](https://github.com/youdongliangydl-afk/Friend/releases/tag/v0.89.0) 支持个人助理通话。主分支开发版还支持在普通 Work 会话中交谈、口述调整、按检查记录定位，并把电脑操作确认放回对应的消息下方。[查看开发版体验指南](docs/using-friend.md#开发版体验)

## Personal Agent

> 帮我核对展厅入口和接待安排。告诉我客人该去哪儿，还有哪些信息没确认。

1. **在同一个主对话里交办。** 附上场地图和接待表，或选好存放资料的项目。可以打字，也可以点「语音通话」连续说几轮。
2. **让助理分工和核对。** 助理按需要分派工作、汇总结果。想看进度，打开「我的事项」只读查看。需要你补充资料或做决定时，回主对话处理。
3. **查看交付。** 助理把各项结果合成一份回复，比如「入口和接待都在东侧，开放时间待确认」。展开核对材料看依据。要求变了，引用原事项说「改成给志愿者看的指引」，旧版仍可查。
4. **只跟进一次。** 例如「下周一上午再核对一次签到人数」。确认时间、资料和范围后，点「授权跟进一次」。执行前可以撤销。

需要助理操作 Mac 时，由你单独开启并授权。**语音通话不会自动授予电脑控制权。** [了解本机语音和 Freefall 前台操作](docs/using-friend.md#语音和电脑操作)

## Work Agent

> 优化书店活动报名页，让手机用户一眼就能找到报名按钮。先给我看计划。

1. **打开项目。** 点「本地项目」旁的 ＋ 选择文件夹。可以在同一项目分别开会话改页面、写测试，也可以搜索找回上次的讨论。
2. **先规划，随时插话。** 点输入框下方的工作模式，选「规划」并发送目标。确认计划后，文件写入和命令仍按会话权限处理。执行中补一句「保留桌面版，只调整手机端」，用「现在调整」送入当前任务。
3. **检查改动。** 打开「工作台」，在「变更」看代码差异，在「检查」查看测试结果。失败记录带文件行号时可以直接定位。「继续修复」先填入草稿，由你确认发送。
4. **对照效果。** 在「预览」查看静态 HTML。有完整编辑记录且磁盘文件一致时，可以对照修改前后。需要运行开发服务器的页面，请在项目环境中另行验证。

Work 可以独立使用。打开「个人助理」专属项目只能查看获准的记录，**查看不会接管任务**。要改交办要求，请回 Personal 主对话。

## 快速开始

1. **安装。** 在 [GitHub Releases](https://github.com/youdongliangydl-afk/Friend/releases/latest) 下载 Apple Silicon 版 ZIP 和校验文件，按[安装说明](docs/using-friend.md#下载安装)核对后解压。建议使用 macOS 14 或更高版本。本地签名版本未经 Apple 公证，其他 Mac 可能阻止打开。也可以[从源码启动](docs/using-friend.md#从源码启动)。
2. **连接模型。** 按首次连接提示，或在「设置 → 模型」填写服务商提供的 API 地址、型号 ID 和 API Key，测试后保存。建议选择支持工具调用的模型。
3. **试一件小事。** 用只含示例文件的文件夹，试试「列出这两份资料中互相矛盾的地方，标明出处，先不修改文件」。在「设置 → 外观」可切换明暗主题，分别选择日间和夜间配色。

## 数据与权限

- 会话和项目由本机管理。消息、附件、语音转写、工具输出和获准的截图可能发往你配置的模型或工具服务。
- 普通 Work 会话默认逐项审批。个人助理及其受托任务可自动使用已启用的工具，包括写文件和运行命令。请只授权任务需要的目录与能力。
- 定时跟进依赖 Mac 和 Friend 运行。模型能力、资料完整性和授权范围都会影响结果，重要交付请对照原始资料和实际测试记录复查。

[开发、构建与数据备份](docs/development.md) · [反馈问题](https://github.com/youdongliangydl-afk/Friend/issues) · [MIT 许可证](LICENSE)

Friend 基于 Pi、Electron、React 和 TypeScript 构建，部分 macOS 能力使用 Swift。[Freefall](src/pi/native/Freefall/LICENSE.txt) 等第三方组件保留各自的许可证。
