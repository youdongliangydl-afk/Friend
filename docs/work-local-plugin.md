# Work 本机插件与 Hook

[Work CLI](work-cli.md) 可通过 `--plugin` 加载本人选定的本机 JSON 清单。一个清单可打包多个文本命令、角色和运行前后的 Hook，同一次调用可重复传入 `--plugin`。选择仅对该次 CLI 进程生效。交互会话中的每轮输入都使用启动时加载的清单。

## 创建和使用

把下面的合成示例保存到自己维护的本机目录，例如 `~/.friend/review-kit.json`。把 `projectRoot` 改成目标项目的绝对目录。同名目录分别绑定，仓库中发现的文件需要显式指定才会生效。

```json
{
  "version": 1,
  "name": "review-kit",
  "projectRoot": "/absolute/path/to/project",
  "commands": [
    {
      "name": "review",
      "description": "本地改动审阅",
      "body": "按问题、依据、影响审阅 $ARGUMENTS。缺少依据时在结果加 FOLLOW_UP。"
    },
    {
      "name": "verify",
      "body": "检查 $1 的验证证据并指出缺口。"
    }
  ],
  "roles": [
    {
      "name": "auditor",
      "body": "逐条区分原始证据、推断和待核实项。"
    }
  ],
  "hooks": [
    {
      "name": "project-scope",
      "event": "beforeRun",
      "action": "addContext",
      "text": "审阅时优先定位项目中可核对的证据。"
    },
    {
      "name": "release-review",
      "event": "beforeRun",
      "action": "deny",
      "inputContains": "直接发布",
      "text": "请先完成发布复核。"
    },
    {
      "name": "has-follow-up",
      "event": "afterRun",
      "action": "notice",
      "status": "success",
      "resultContains": "FOLLOW_UP",
      "text": "有待核实的审阅项。"
    }
  ]
}
```

```sh
friend extensions list --cwd /absolute/path/to/project \
  --plugin "$HOME/.friend/review-kit.json"

friend extensions show local/plugin/review-kit/command/review \
  --cwd /absolute/path/to/project --plugin "$HOME/.friend/review-kit.json"

friend exec --read-only --cwd /absolute/path/to/project \
  --plugin "$HOME/.friend/review-kit.json" \
  --extension local/plugin/review-kit/command/review -- "本次改动"

friend exec --read-only --cwd /absolute/path/to/project \
  --plugin "$HOME/.friend/review-kit.json" \
  --extension local/plugin/review-kit/role/auditor -- "查看已有验证材料"
```

`extensions list` 查看插件、命令、角色和 Hook，`extensions show` 查看指定项。只传 `--plugin` 就能对普通输入启用 Hook。为整份清单或单条 Hook 设置 `"enabled": false` 可以停用，省略 `--plugin` 也能退出该插件。运行前请检查自己指定的清单。命令、角色和前置约定会进入当轮模型输入。

## Hook 行为

| 事件 | 动作 | 匹配对象与结果 |
| --- | --- | --- |
| `beforeRun` | `addContext` | 可用 `inputContains` 匹配本轮原始输入，命中时在展开后的提示词前附上项目约定。 |
| `beforeRun` | `deny` | 可用 `inputContains` 匹配本轮原始输入，命中时阻断该轮并在 CLI 显示理由。 |
| `afterRun` | `notice` | 可按 `status` 和 `resultContains` 筛选已交给 Work 执行的轮次。命中时向本地标准错误输出固定提示。 |

`inputContains` 与 `resultContains` 都是区分大小写的字面子串，分别仅用于运行前和运行后。后置规则若同时声明 `status` 与 `resultContains`，须同时满足才提示。省略条件表示匹配该事件的所有轮次。后置状态值 `success` 对应完成，`error` 对应 Work 执行后返回的其他终态。前置拒绝时该轮未交给 Work，无后置提示。配置错误会中止加载，错误输出指向清单路径和出错字段。

多份清单按参数顺序处理，同一份清单内按数组顺序处理。清单名、各类文本扩展名和同一清单中的 Hook 名分别检查重名，检查忽略大小写。附加项目约定合计上限为 16 KiB。后置提示只输出清单预先声明的文本，结果字面匹配用于触发提示。JSON 结果仍走标准输出，适合重定向给其他程序。

## 与第三方扩展的兼容范围

该格式只解释固定 JSON 字段及文本。Claude、Codex 或 Pi 的 JavaScript 扩展、命令式 Hook、插件安装清单以及运行时工具注册需要各自的宿主。迁移时可将命令和角色复制到 `body`，将适用的项目规则改写成表中的三种动作。工具范围与审批取自启动的 Work 会话，且 `--no-tools` 要求直接提供输入。前置字面检查针对输入，执行权限由 Work 的现有审批链核对。
