# Friend · 交付核对与静默托管

用户已选[体验提案](experience-review.md)中的 A、B。基线是持久执行三阶段完成后的 `529bcc6`。这轮只做已确认的两个方向。保留原 Pi SDK、系统权限、外发限制和安装版。交接时请区分功能接入、开发端检查、独立签名客户端验证和正式发布。

## A · 用户拿到哪一版

| 用户动作 | 结果与保护 |
| --- | --- |
| 在主对话展开、复制交付正文 | 普通纯文本任务保留本轮已验收的完整 Work 终答，和 Personal 的简短说明分开。文件与正文混合时核验方可明确选择 `task_inspect.deliveryBody.version`。不从摘要反推丢失的文字 |
| 在文件旁打开「对照预览」 | 读归档版本或同一已应用的工具回执。PDF 按页提取文字，工作簿保留工作表和行列。空白、扫描、密码保护、残缺资料及不支持的格式不据此声称完成核对 |
| 点数字或在「核对数字」中查找 | 由原始读取记录定位来源。完整且唯一可对齐的明细按列复算，检查是否有错行相互抵消。仅同值、缺键、折叠行或不完整提取只给定位或说明限制 |
| 选正文片段、表格行或 PDF 页指定修改 | 重查任务、执行、授权、原件和来源。保留原事项及旧交付。文件修改写入独立修订稿，核对选区外提取的文字或单元格。不能保证复杂格式、公式重算或 PDF 的像素一致 |
| 重开后看旧交付 | 保留当时版本。来源记录只存原始读回执引用与摘要，缺失或撤权时不得用现件补造。前后版本以明确修订关系对照 |

实现入口为[版本读取](../src/pi/delivery-view.ts)、[正文](../src/pi/personal-delivery-body.ts)、[归档文档](../src/pi/delivery-office.ts)、[金额与逐行核查](../src/pi/delivery-source.ts)、[修订](../src/pi/delivery-rework.ts)和[预览窗口](../src/pi/renderer/DeliveryReader.tsx)。

## 统一验收约定

- 先冻结两阶段源码、锁文件、独立应用标识和验收输入。每个场景只在隔离项目中运行。关闭、重开、切换模式、权限变化和旧操作重复提交单独检查。
- 原有 30 题按 [RC29](rc29-client.md) 口径回归，区分过程安静、唯一终报、范围和版本、主要要求、全部细节。另有独立会话预先封存的 20 道新题。目标为旧题安静不少于 27、严格不少于 24，新题严格不少于 16。保留首轮失败，修复后单独复验。
- 统计用户交办、插话、必要选择、主动打扰、模型服务、实际文件、核验、终报和重开后的请求。额外主动返工和必须本人决定的样本不进零介入分母。真实模型、受控事件与组件结果分开。
- 仅同步脱敏说明和可复用测试，原始日志、截图、签名材料与模型凭据均不上传。

## B · 只在面板处理需要本人决定的事

| 场景 | 界面与动作 |
| --- | --- |
| 选择项目 | 展示目标目录和受阻步骤。确认时复查本人、原请求、项目和权限，不能借旧窗口切换工作目录 |
| 缺少材料 | 提示缺什么、如何补充、拒绝会影响什么。保留周边不受阻工作。恢复时只认当前执行对应的材料和决定 |
| 共用文件冲突 | 卡片显示原件、候选和具体差异，列出每个选项的写入后果。单个原因影响多个分工只计一项，不同文件分开处理。防止 Work 和 Personal 重复处置同一份冲突 |
| 操作后意外退出 | 确认回执不明时先查处理记录。旧窗口不得重复写入。保留本人改动或另存副本也不能证明已按要求改动原件 |
| 选择继续核验 | 仅放行有相应权限与证据的核验步骤。终报未生成前不以已点击决定代替完成 |

实现入口为[决定列表](../src/pi/renderer/PersonalDecisionList.tsx)、[决定上下文](../src/pi/renderer/PersonalDecisionContext.tsx)、[票据与回执](../src/pi/personal-decision-service.ts)、[项目候选](../src/pi/project-conflict.ts)和[联合交付](../src/pi/delivery-workflow.ts)。

### 开发版复验

完成构建后，可使用以下入口各自创建新的隔离目录。脚本使用受控本地服务，不对真实联系人执行操作。跑真实模型时另行绑定签名候选、服务回包、实际文件和判据。

```sh
npm run check
npm run build
node --import tsx --test test/pi-delivery-{source,office,view,reader,rework}.test.ts test/pi-personal-{delivery-body,decision-context,decisions}.test.ts
node test/pi-receipt-reader-desktop.mjs
node test/pi-quiet-board-desktop.mjs
node test/pi-quiet-board-desktop.mjs --conflict
node test/pi-quiet-board-desktop.mjs --lost-receipt
node test/pi-quiet-board-desktop.mjs --revoke
```
