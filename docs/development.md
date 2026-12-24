# 开发与测试

Friend 的 macOS 客户端使用 Electron、React 和 TypeScript。Agent 会话交给 Pi SDK 执行，桌面层负责权限、文件、子任务、工具展示和本机服务。

## 从源码启动

使用 macOS、Node.js 24 或更高版本和 npm。建议先运行 `xcode-select -p`、`swiftc --version` 和 `node --version`，确认本机工具可用。缺少 Apple 命令行工具时执行 `xcode-select --install`。

```sh
npm ci
npm run check
npm start
```

为了避免开发版本修改日常使用的数据，可以单独指定资料目录。下面的环境变量只对本次启动生效。

```sh
FRIEND_PI_DATA_DIR="$HOME/Library/Application Support/Friend Development" npm start
```

首次使用可以在界面里配置模型。也可以给当前进程提供 `FRIEND_BASE_URL`、`FRIEND_MODEL`、`FRIEND_API_KEY` 三个环境变量。不要将密钥写入源码、截图和问题报告。

## 目录

| 目录 | 负责内容 |
| --- | --- |
| `src/pi/` | Pi 会话、工作进程、队列、工具、委派、存储与权限 |
| `src/pi/renderer/` | 桌面界面、轨迹、设置和工作台 |
| `src/pi/native/` | 使用系统权限的 macOS 辅助功能 |
| `src/tools/`、`src/web/` | 工作区文件操作、命令与联网工具 |
| `test/` | 单元测试、进程测试和桌面操作用例 |
| `scripts/`、`build/` | 构建、签名与图标资源 |

## 验证更改

```sh
npm run check
npm test
npm run test:bundle
node test/pi-083-ordinary-desktop.mjs
node test/pi-082-prefix-desktop.mjs '' standard --long
```

- 首次运行桌面用例前先执行 `npm run build`。上面的 `npm test` 会自动构建。
- 新版普通会话用例通过回环地址提供固定模型响应，启动真实 Electron 客户端，在临时工作区验证批读、子任务文件范围、历史记录和轨迹筛选。
- 长会话用例逐次对比请求中的工具清单和消息前缀。它只能验证发送的请求结构，不能预测模型供应商的缓存命中率。
- 使用真实模型的脚本会向所配置的服务发送请求，可能产生费用。运行前先检查使用的数据、权限和环境变量。请勿公开本机的配置、输出目录或原始会话。

## 交互式回复

- 简单图表、表格和试算由 `show_ui` 生成。标准与 PTC 会话还可以用 `show_widget` 返回包含 HTML、CSS、SVG 和脚本的独立视图。按钮和滑杆只修改卡片里的数据。
- 桌面端先显示生成进度，再在隔离的临时副本里试运行卡片。采样包括初始状态，随后最多试调三个滑块、数值框、选择框或勾选控件。读数来自检查副本，用户恢复的表单和后续操作不参与自动复核。
- 先在本地检查数值等式。遇到变化的数字读数时，先把问题与控件变化交给当前模型独立预测，这一步不传生成的卡片和实测文本。Friend 用受限四则运算复算模型给出的算式，按单位和显示精度匹配实际值，再让模型对照问题、程序片段和采样结果复核。复核请求不允许调用工具，缺少样本依据时最多重试一次。模型复核会增加延迟和 Token 消耗，用量归到工具回执。
- 明确错误会反馈给 Agent 重新生成，连续三次失败后引导用文字说明。缺少读数、复核不可用或结论不确定时显示「核验有限」。程序试运行、算式复算、模型复核都不能保证全部内容正确，尤其是未采样的按钮、动画细节和专业解释。
- Pi 工具回执保留完整卡片，模型只收到简短结果。会话重新打开时，客户端按会话和消息恢复数字、滑杆、单选框等表单值。动画进度和自定义脚本变量不会保存。
- 运行环境只开放内联脚本和样式，禁用外部请求。主窗口与卡片通过独立消息通道交换尺寸、选项和状态。试运行的可见文本只从临时副本采集，每次最多四组，每组最多 1,300 字符。导出 HTML 需要用户选择保存位置，导出会包含卡片数据和当前选项，请检查内容后再分享。

以下命令使用本机测试服务，在隔离的 Electron 配置里验证换档、调参、全屏、离线导出、重启、深色模式、错误修复和设置开关。

```sh
npm run build
node test/pi-084-living-desktop.mjs
node test/pi-085-widget-audit-desktop.mjs
node test/pi-085-warm-prefix-desktop.mjs
```

## 构建 macOS 应用

```sh
npm run package
```

在 `out-pi` 下打开当前架构对应的 `Friend.app`。构建脚本生成本机签名，应用没有经过 Apple 公证。修改 `build/icon.svg` 后，用 `node scripts/make-icon.mjs` 重新生成图标再打包。第三方依赖的许可随各自的软件包保留。

## 数据与升级

- 新安装默认使用 `~/Library/Application Support/Friend`。已有 Forest Pi 资料且新目录没有已用配置时，Friend 继续使用旧目录，以保留绝对路径和历史记录。
- 备份或换机前退出应用，备份实际资料目录及自己选的项目文件夹。macOS 钥匙串、辅助功能和录屏权限可能需要在另一台机器上重新设置。
- 遇到问题时，可附上系统版本、Friend 版本、模型接口类型、脱敏的复现步骤、预期结果和实际现象。

[返回首页](../README.md)
