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
- 先在本地检查数值等式。遇到变化的数字读数时，先把问题与控件变化交给当前模型独立预测，这一步不传生成程序。通常仅提供控件状态。若样本明确显示不同的公里时速，会隐藏带单位的速度读数，保留其他可见内容供模型识别当前选项，要求模型先用米/秒计算。客户端按 3.6 的换算系数核对，至少两组不同速度都符合单位误标时退回修正。Friend 用受限四则运算和角度制正弦、余弦复算模型给出的算式，按单位和显示精度匹配实际值，再让模型对照问题、程序片段和采样结果复核。复核请求不允许调用工具，缺少样本依据时最多重试一次。模型复核会增加延迟和 Token 消耗，用量归到工具回执。
- 继续编辑时，复核器沿引用找到原题，结合修改要求和所选参数复核。盲测预测与读数冲突时，会再根据实际选项和计算式复核。两者有分歧且复核没有确认错误时标为「核验有限」。明确错误会反馈给 Agent 重新生成，连续三次失败后引导用文字说明。缺少读数、复核不可用或结论不确定时显示「核验有限」。程序试运行、算式复算、模型复核都不能保证全部内容正确，尤其是未采样的按钮、动画细节和专业解释。
- 在 680 和 360 像素宽的隔离副本中检查布局。视觉复核请求包含卡片标题、题目、截图，以及可取得的 SVG 轮廓变化和箭头方向。临时校验码随图片传入，模型按顺序读回并给出观察结果后才记录看图结论。对具名箭头和参照线，独立请求只给出题意、图例、颜色及名称，再由客户端按各帧端点核对。截图不写入会话。
- 对调参前后有数值变化的卡片，文字复核会抽查「某个量不变」的断言。模型需摘录原文中另行比较的条件，或引用两组读数并给出代入算式。复算有矛盾或缺少依据时，客户端会退回原句，要求补充条件、给出读数或删除断言。
- 对画面上带数字系数的简单乘除公式，客户端可从两组有明确名称的读数中代入变量，并考虑显示精度。两次代入都与对应结果不符时会退回公式。有可识别的互斥按钮组且仍有采样名额时，还会点选另一项，把切换结果交给复核器。
- 若 SVG 直角三角形的一个锐角旁有唯一的度数标注，客户端会量取屏幕上两条边的夹角。两组调参后的标注和实测角都发生变化，且两次均向同侧偏差至少 5° 时，会退回具体读数。明确标注未按比例的示意图会跳过此项检查。
- 若画面用可解析的一次角度公式标注多个转动部件，客户端从画面读数求出各自的转速系数。独立核验只看部件名称和题意，指出应当同速的部件，再由客户端比较两者。
- 对单张静态声明 viewBox 的 SVG，若采样发现中等幅度溢出，客户端按各状态图形边界扩大取景范围。仅允许改动 viewBox 的四个数字，必须重新通过沙箱检查并保留控件和样本，再用新画面复核。多图、动态 viewBox 和过大溢出需由 Agent 重画。
- Pi 工具回执保留完整卡片，模型只收到简短结果。会话重新打开时，客户端按会话和消息恢复数字、滑杆、单选框等表单值。动画进度和自定义脚本变量不会保存。
- 运行环境只开放内联脚本和样式，禁用外部请求。主窗口与卡片通过独立消息通道交换尺寸、选项和状态。试运行的可见文本只从临时副本采集，每次最多四组，每组最多 1,300 字符。导出 HTML 需要用户选择保存位置，导出会包含卡片数据和当前选项，请检查内容后再分享。
- 复制和导出由卡片外的工具栏发起。PNG 在原隔离框内捕获当前的图形、画布和控件，最长边 8192 像素，总像素不超过 1600 万。SVG 单独导出支持的矢量图层，按静态元素和属性白名单重新生成，不包含交互脚本、外链或 HTML 控件。复杂滤镜和部分动画效果可能有差异。
- 「继续编辑」把原卡片引用和当前控件选项放进草稿。发送时主进程根据会话和消息编号找到对应的原始 HTML，作为引用资料交给模型。生成的新版有自己的消息编号和交互状态。可以在发送前移除引用。

以下命令使用本机测试服务，在隔离的 Electron 配置里验证换档、调参、全屏、图片和网页导出、继续编辑、步骤定位、重启、深色模式、错误修复和设置开关。自动化回归拦截剪贴板写入，避免覆盖原内容。

```sh
npm run build
node test/pi-084-living-desktop.mjs
node test/pi-085-widget-audit-desktop.mjs
node test/pi-085-warm-prefix-desktop.mjs
node test/pi-086-images-desktop.mjs
node test/pi-087-visual-desktop.mjs
node test/pi-087-delivery-desktop.mjs
node test/pi-087-checkpoint-desktop.mjs
node test/pi-doro-desktop.mjs
node test/pi-trace-desktop.mjs
```

## 构建 macOS 应用

```sh
npm run package
```

在 `out-pi` 下打开当前架构对应的 `Friend.app`。构建脚本生成本机签名，应用没有经过 Apple 公证。修改 `build/icon.svg` 后，用 `node scripts/make-icon.mjs` 重新生成图标再打包。第三方依赖的许可随各自的软件包保留。

准备正式发行时，在已提交且干净的独立工作树中构建，核对实际包名、版本、主程序与电脑操作助手的签名以及全部运行文件摘要。以下命令只验证打包目录，不安装或启动应用。

```sh
node test/pi-package-candidate-verify.mjs out-pi/Friend-darwin-arm64/Friend.app --release local-certificate
```

验证后可用 macOS 自带的 `ditto -c -k --sequesterRsrc --keepParent` 归档应用。将分发包解压到临时目录，复验签名和内容。仅对最终下载文件计算并公布 SHA-256。发布时保留现有标签和旧版资产。独立验收副本的标识和签名方法见下文。

## R1–R5 隔离验收

[验收对照和复测方法](evolution-acceptance.md)记录了每个案例的通过条件、证据范围和本轮发现的问题。

先在仓库根完成检查。`npm test` 会重新构建应用。需要限制并发时，显式执行 `npm run build` 和 `node --import tsx --test --test-concurrency=4 test/*.test.ts test/pi-live-context.test.mjs`。大量并行启动 Electron、打包和跑超时用例会争用资源，排查时分开重放并保留原始失败记录。

```sh
npm run check
npm test
npm run test:bundle
node --test test/pi-package-candidate.test.mjs
node test/pi-evolution-desktop.mjs
```

模型表单和选择器的布局回归需要在浏览器中加载完整的客户端样式。运行 `npm test` 前将 `FRIEND_STYLE_BROWSER` 指向本机 Chrome 可执行文件，或单独运行下面的用例。未指定浏览器时，这些布局用例会跳过。

```sh
FRIEND_STYLE_BROWSER="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  node --import tsx --test test/pi-account-layout.test.ts test/pi-model-form-layout.test.ts \
  test/pi-model-picker-ui.test.ts test/pi-model-ring.test.ts
```

[桌面套件](../test/pi-evolution-desktop.mjs)默认在 `output/evolution-时间戳/evolution/` 下保留 `suite.json`、分组日志、回执、截图和样例文件。设置 `FRIEND_PI_TEST_OUTPUT` 可指定一个新的证据根目录。脚本串行启动真实 Electron 和 Pi worker，使用临时项目、独立用户配置与本机回环模型，不请求真实模型或发布消息。验证版本归档时拦截系统打开动作并直接核对即将交给系统的文件字节。

### 独立签名候选

以下命令在 macOS 上生成自签验收副本。同一位置已有相同名称的候选时，打包会停止。每次使用新的标签，原客户端及其配置目录保持不变。

```sh
tag="r1-r5-$(date -u +%Y%m%d%H%M%S)"
out="$PWD/output/candidates"
node scripts/pi-package.mjs --candidate "$tag" --out "$out" --sign local-certificate
app="$out/Friend-Pi-$tag-darwin-$(uname -m)/Friend-Pi-$tag.app"
node test/pi-package-candidate-verify.mjs "$app" "$tag" local-certificate
node test/pi-mac-bridge-package.mjs "$app"
node test/pi-evolution-desktop.mjs "$app/Contents/MacOS/Friend-Pi-$tag"
```

- `pi-package-candidate-verify` 核对各层标识、证书、文件摘要和运行依赖。`ad-hoc` 模式可以验证完整性，电脑操作组件的签名身份检查需要带证书的版本。
- `pi-mac-bridge-package` 只读验证本机桥接和系统权限预检，不弹系统授权、不发送键鼠输入。实际让出前台和空闲恢复需要在专用测试环境另验。
- `pi-evolution-desktop` 会同时核验源码摘要、包内文件和启动的进程路径。候选包保留独立资料目录。签名、运行通过、真人操作验收和发布授权分别记录。
- 开发流程与回退边界见[产品演进](product-evolution.md)第 6–8 节。保留旧证据，不能把重跑前后的不同代码版本相加当作一次通过。

### 阶段开发与统一验收

1. **确定范围。** 将已批准的产品目标、代表用例、原始资料和失败条件一起冻结。已见样本用于回归，新样本用于首测，记录两者的分母。
2. **集中开发。** 以可独立交付的功能拆分会话，每个文件有一个负责人。编写实现和回归，主会话收齐后再构建。不要为单个模型答错的题目反复打包或更改通用工具。
3. **统一验收。** 固定源码、模板、测试、分支提交和实际签名应用。依次核对类型、单元与集成测试、打包运行时、客户端及真实模型。真实服务传输、用户界面、任务状态、实际文件分别记账。自动核验后抽查最终文档，尤其是原始数值、格式、未请求的文件和重启可读性。
4. **按原因处理。** 先复现再修项目缺口。若缺少可调用的能力、有效提示未送达、权限判断失效、可用输入被错拦、状态或回读失真，补通用能力及回归。若同轮有对应工具与明确说明、同权限下正确调用能成功，但模型漏用、误用或误算，仅记录模型偏差，保留失败分数。无法证明原因时标记待定位，附缺少的证据。
5. **同步进度。** 阶段完成后将本阶段提交推送到 GitHub `origin/main`，更新 [进度表](progress.md)，只同步项目源码、可复用测试和脱敏说明。用户的本机设置、原始模型记录、凭据、截图、签名材料和候选包留在本机。推送后回读远端提交和文件树。若已有他人提交，先整合并复核，保留双方历史。

### 复现退出后的面板问题

在测试资料目录重启两次，检查待答入口、旧令牌、旧窗口的恢复请求、原始用户消息、面板答复及最终确认。下列命令使用受控模型，不使用账号或对外发信。独立签名候选的完整运行说明见上文。

```sh
npm run build
FRIEND_PI_TEST_OUTPUT="$(mktemp -d)" node test/pi-personal-project-question-desktop.mjs --restart
```

另用签名客户端验证真实服务。记录答复前后的用户消息数与服务请求数，按原会话、原始用户消息、原问题及答复指纹核对。待答保留与任务完成分别判定。对照[定向复验](acceptance/targeted-client.json)和[逐题结果](acceptance/rc21-journeys.json)。

### 真实模型与安静交付

[签名版直连用例](../test/pi-personal-quiet-live.mjs)通过真实聊天框提交一次随机库存核算请求，检查原件、数值、可见消息、系统提醒、任务面板和重启后的终报标识。它会消耗真实模型额度。调用前确认使用独立签名候选和合成项目，通过进程环境提供同一套 `FRIEND_BASE_URL`、`FRIEND_MODEL`、`FRIEND_API_KEY`。凭据仅在内存中注入，不写进代码、截图或日志。

```sh
exe="$app/Contents/MacOS/Friend-Pi-$tag"
FRIEND_PI_TEST_OUTPUT="$PWD/output/quiet-$(date -u +%Y%m%d%H%M%S)" \
  node test/pi-personal-quiet-live.mjs "$exe" --live --visible
```

省略 `--visible` 可在隐藏窗口运行。可见分支以非激活方式展示候选窗口。模型直连用例的 `providerResponseModel` 留空，底层响应模型以另行记录的真实服务流式响应为准。没有响应字段时仅记录客户端配置。更完整的场景与限制见[真模型验收](live-acceptance.md)。

## 数据与升级

- 新安装默认使用 `~/Library/Application Support/Friend`。已有 Forest Pi 资料且新目录没有已用配置时，Friend 继续使用旧目录，以保留绝对路径和历史记录。
- 备份或换机前退出应用，备份实际资料目录及自己选的项目文件夹。macOS 钥匙串、辅助功能和录屏权限可能需要在另一台机器上重新设置。
- 遇到问题时，可附上系统版本、Friend 版本、模型接口类型、脱敏的复现步骤、预期结果和实际现象。

[返回首页](../README.md)
