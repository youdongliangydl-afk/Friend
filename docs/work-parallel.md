# Work 本地并行任务

`friend parallel` 使用显式 JSON 清单启动彼此独立的 [Work CLI](work-cli.md) 会话。使用已配置好 `friend exec` 的 Friend 环境，并从目标 Git 仓库运行，或通过 `--cwd` 指定仓库。每项任务都会向同一个已配置的模型服务发送请求，按该服务的计费方式结算。依赖任务的结果也会随下游提示发送。

```json
{
  "concurrency": 2,
  "tasks": [
    {"id": "review", "prompt": "检查接口兼容性，逐项列出发现。", "mode": "read-only"},
    {"id": "tests", "prompt": "检查已有接口测试覆盖了哪些场景。", "mode": "read-only"},
    {"id": "summary", "prompt": "综合兼容性检查与测试报告。", "dependsOn": ["review", "tests"], "mode": "no-tools"}
  ]
}
```

任务 ID 使用小写字母、数字、下划线或连字符，以字母或数字开头，最长 64 字符。任务数至少为一。并发数为正整数，默认 2。任务默认使用 Work 模式，也可显式选择 `read-only` 或 `no-tools`。每个任务拥有独立会话，沿用 `friend exec` 对应模式的权限和模型配置。

```sh
friend parallel run ./tasks.json --cwd /path/to/repo
friend parallel status /path/printed/by/run
```

每次运行开始时读取仓库当前的 `HEAD` 提交。启动任务时，从该提交创建各自的 detached Git worktree。原目录内已暂存、未暂存及未跟踪的内容均不复制。任务之间不会继承彼此的文件改动，也不会自动合并。Git worktree 共用仓库元数据，Work CLI 权限仍由执行模式决定。创建时使用本地 Git 对象，禁用 checkout 钩子、外部过滤器和递归子模块检出。通过 Git LFS 过滤器或子模块取得的文件需按项目要求另行准备。

前置任务全部完成后，调度器把各前置任务的最终文本和任务 ID 作为 JSON 数据附在下游提示中。任一前置未完成，受阻任务及其下游会被标记为 `blocked`，无关任务可以继续执行。调度器不会自动重试。若需继续工作，可核对状态后创建一份只包含待执行任务的新清单。清单中声明的依赖必须在同一次运行中出现。

启动后第一行输出运行目录。默认保存在 `~/.friend/parallel`，也可用 `--output <目录>` 指定父目录。状态含已固定的提交、任务状态、会话 ID 和本地产物路径。`<id>.stdout.jsonl` 和 `<id>.stderr.log` 保存各已启动会话的输出，`worktrees/<id>` 保留对应的检出。退出码 0 表示全部完成，1 表示运行失败或有未完成的任务，2 表示参数或清单无效，130 表示调度被中断。工作树和日志需在核对各任务成果后自行处理。

非交互任务需要写入确认或补充信息时会停在 `blocked`。在前台按 Ctrl+C 可以中断整批任务。若以 `&` 运行，可在同一终端用 `fg` 调回前台。也可用系统的 `nohup` 保持本地进程在终端退出后运行，首行仍给出状态目录。

```sh
nohup friend parallel run "$PWD/tasks.json" --cwd "$PWD" > ./friend-parallel.log 2>&1 < /dev/null &
```

`status` 读取调度器最近一次写入的状态。进程被强制终止或机器重启时，最近一次记录可能仍显示 `running`，其中的 `pid` 可供核对。已有日志和工作树留在本机，调度器不会自动恢复或重新投递。
