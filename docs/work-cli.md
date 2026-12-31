# Friend Work 命令行

开发树使用 Node.js 24 或更高版本。装好项目开发依赖后可直接运行 `./scripts/friend.mjs --help`。以下示例把 `friend` 指向这个入口。也可在 Friend 源码根目录开启当前终端的临时别名，再切到目标项目。

```sh
alias friend="$PWD/scripts/friend.mjs"
friend --version
friend git --help
friend extensions --help
friend parallel --help
```

## 会话与权限

交互与 `exec` 从终端读取 `FRIEND_BASE_URL`、`FRIEND_MODEL` 和 `FRIEND_API_KEY`。如需选择协议可设置 `FRIEND_API`。请从受信任的环境注入密钥，避免将其写入项目文件、提示词或命令记录。输入、选中的扩展正文、会话历史和执行时读取的资料可能发往该服务，并按服务规则计费。

```sh
friend --read-only
# 输入问题，完成后键入 /exit
friend --read-only --session "$session_id"
```

首行显示完整会话 ID。续聊须使用原项目目录、同一工具范围、模型、服务地址及协议。已在另一终端打开时，先退出原会话。目录默认为启动位置，可传 `--cwd` 指定。命令行记录保存在 `~/.friend/work-cli`，可用 `FRIEND_DATA_DIR` 更换父目录，建议放在项目之外。桌面应用和命令行分别管理会话。

- 默认 Work 使用本地工具。交互时遇到审批，核对操作、对象和改动后输入 `y` 仅允许该次操作。空白回答拒绝。
- `--read-only` 提供 `read`、`list`、`grep` 和 `verify_deliverable`。
- `--no-tools` 仅提供对话内容。不可同时指定扩展或本机插件。

## 一次性请求

```sh
friend exec --read-only -- "检查 site.css 的手机端样式"
friend exec --no-tools --json < check.txt > out.json 2> err.log
code=$?
```

未传问题时从标准输入读取 UTF-8 文本至 EOF。正文上限 180,000 字符。普通输出将回答写到标准输出，错误和本机提示写到标准错误。`--json` 输出单条含 `version`、`sessionId`、`status`、`text` 的 JSON，失败时可读取 `error`。还未打开会话时 ID 为空值。

| 退出码 | 状态 | 后续操作 |
| --- | --- | --- |
| 0 | completed | 读取结果 |
| 1 | failed | 核对错误、模型连接或本机规则 |
| 2 | failed | 核对参数和帮助 |
| 3 | blocked | 需要审批或补充信息。使用原 ID 进入交互会话，核对后重新提出请求 |
| 130 | interrupted | 本轮已中断。核对已有文件和回执后再继续 |

脚本遇到待确认操作时会停止当前轮次。续聊沿用上下文，之前未批准的操作不会自动执行。

## 扩展预览与选用

```sh
friend extensions list --json
friend extensions list --local
friend extensions show work/agents/skill/layout
friend extensions use work/claude/command/check -- site.css
friend exec --read-only --extension work/claude/command/check -- site.css
friend exec --read-only --extension work/codex/role/reviewer -- "评审 site.css"
friend extensions mcp-config work/codex/mcp/docs --json
```

默认发现项目内的声明。`--local` 额外查找个人目录，完整的 `local/…` ID 可直接选用对应来源。`show` 查看声明或正文，`use` 展开提示，二者均不请求模型。执行前检查来源和内容，`exec` 会重新读取所选文件。扩展正文作为本轮输入保留在历史记录中。

| 来源 | 支持范围 |
| --- | --- |
| `.agents/skills`、`.claude/skills`、`.codex/skills` | 读取子目录下带名称和说明的 `SKILL.md` |
| `.claude/commands` | Markdown 命令。与技能一样替换 `$1`、`$2` 等位置参数和 `$ARGUMENTS`。Shell 插值只可查看 |
| `.claude/agents`、`.codex/agents` | Markdown 正文或 TOML 的 `developer_instructions`，保留角色中的字面占位符 |
| `.mcp.json`、`.codex/config.toml` | 仅预览可识别的设置片段。环境变量、认证头及 URL 认证参数不会复制。请检查地址、包及权限后在设置中手动配置 |
| 第三方插件和 Hook | 仅展示声明，不安装、连接或执行脚本 |

另见[本机插件与 Hook](work-local-plugin.md)和[并行任务](work-parallel.md)。Git 查询和写入可用 `friend git --help` 查看，须从工作树根目录操作。提交会包含整个暂存区。遇到钩子先核对脚本，再决定是否为该次写入加 `--allow-hooks`。推送需要单独指定远端和分支。
