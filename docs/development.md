# 开发说明

本文记录源码运行、测试、构建、全局安装验证和主要源码入口。安装和日常使用说明见 README。

## 环境准备

本分支只支持 **macOS**（Apple Terminal + launchd）；Windows 不支持，Linux 未验证。CI 只在 macOS 上运行。

需要：

- [Node.js](https://nodejs.org/en/download) `>= 22.13.0`
- [Bun](https://bun.sh/docs/installation) `>= 1.0.0`
- 本地已安装 Claude Code
- 至少一个远程通道凭据：微信登录凭据或企业微信 Bot 凭据

克隆并安装依赖：

```bash
git clone https://github.com/UNLINEARITY/CLI-WeChat-Bridge
cd CLI-WeChat-Bridge
bun install
```

源码模式依赖 Node 22.13 的 TypeScript strip-types 能力；发布包仍然需要先构建 `dist/*.js`。

## 源码模式命令

| 场景 | 命令 |
| --- | --- |
| 微信登录初始化 | `npm run setup` |
| 企业微信配对初始化 | `node --no-warnings --experimental-strip-types src/channels/wecom/setup-cli.ts` |
| Telegram 配对初始化 | `node --no-warnings --experimental-strip-types src/channels/telegram/setup-cli.ts` |
| 启动 daemon | `npm run daemon` |
| 启动企业微信 daemon | `npm run daemon -- --channel wecom` |
| 启动 Telegram daemon | `npm run daemon -- --channel telegram` |
| Claude companion | `npm run claude:companion` |
| Claude 单命令启动器 | `npm run claude:start` |

如果需要额外参数，可以追加在脚本后。例如：

```bash
npm run daemon -- --adapter claude
npm run daemon -- --channel wecom --adapter claude
npm run claude:start -- --cwd D:\work\my-project
```

源码模式的企业微信直接启动器使用同一个入口，并显式传入通道：

```bash
node --no-warnings --experimental-strip-types src/companion/local-companion-start.ts --channel wecom --adapter claude
```

`*:start` 是直接启动器的源码镜像：在当前终端运行 Claude Code，加入运行中的 daemon，没有时拉起临时 daemon。`*:companion` 是维护者调试入口。普通用户应直接运行 `wechat-claude`、`wecom-claude`、`telegram-claude` 或对应的 daemon 命令。

## 全局命令开发验证

如果希望当前工作区直接提供全局命令：

```bash
npm install -g .
```

开发阶段也可以使用：

```bash
npm link
```

区别：

- `npm link` 会让全局命令直接指向当前仓库源码；
- `npm install -g .` 会安装一份当前仓库的复制版本，后续代码更新后需要重新执行一次。

如果要验证当前源码构建出的真实 npm tarball，可以运行：

```bash
npm run smoke:global
```

常用完整验证命令：

```bash
npm run smoke:global -- --purge-global --clean-cache --full
```

参数说明：

| 参数 | 作用 |
| --- | --- |
| `--clean-cache` | 先执行 `npm cache clean --force` |
| `--purge-global` | 先卸载当前真实全局包 |
| `--full` | 额外执行 `npm run quality` |
| `--keep-tarball` | 保留生成的 tarball，方便排查 |

`smoke:global` 会先用当前源码打出真实 npm tarball，再执行 `npm install -g <tarball>` 安装到真实全局环境。脚本结束后，可以离开仓库目录运行 `wechat-*` 或 `wecom-*` 直接命令验证。

## 源码更新

如果使用源码仓库，可以用以下命令更新本地开发环境：

```bash
cd CLI-WeChat-Bridge
git pull
bun install
npm install -g .
```

## 质量门禁

推荐从小范围测试开始，再按风险扩大：

```bash
npm run lint
npm run typecheck:src
bun test test
npm run build
```

完整质量门禁：

```bash
npm run quality
```

按目录运行测试：

```bash
bun test test/bridge
bun test test/companion
bun test test/core
bun test test/daemon
bun test test/i18n
bun test test/local
bun test test/telegram
bun test test/utils
bun test test/wechat
bun test test/wecom
```

打包检查：

```bash
npm pack --dry-run --json
```

发布前应确认 tarball 包含 `bin/`、`dist/`、`README.md` 和 `LICENSE.txt`，不包含 `src/`、测试、runtime state、`node_modules/` 或本地 artifact。

## Claude Code 兼容性验证

本分支只以 Claude Code 为验收对象；上游的 Codex / OpenCode / Pi smoke 脚本仍可运行，但不作为本分支的质量门禁。

```bash
npm run smoke:cli-compat
```

该检查使用 PATH 上的 Claude Code，验证桥接依赖的 `--settings`、`--resume` 等能力。能力检查不调用模型，不代替完整对话测试。完整的本地 E2E 使用 `npm run e2e -- --adapter claude`。

## 重启恢复（macOS launchd）

`scripts/restart-with-restore.mjs` 面向 macOS LaunchAgent 部署，不是跨平台用户命令。它会：

1. 通过 daemon IPC 读取窗口状态，打印每个窗口的任务、审批、问题和终端类型；
2. 把窗口、adapter、实例号、session ID、transcript 路径写入 `restart-plan.json`，写 `daemon-restarting.json` 阻止启动器另起临时 daemon；
3. 按新实例编号写 `slot-session-<adapter>-<n>.json`；全量重启时清理超出计划窗口数的存档，避免已关闭窗口被恢复；
4. 在独立会话中启动 `scripts/restore-restart-plan.mjs`，最后执行 `launchctl kickstart -k`。

```bash
# 恢复全部窗口（当前聊天窗口最后恢复）
node scripts/restart-with-restore.mjs

# 只恢复指定目录 / 指定编号
node scripts/restart-with-restore.mjs --only '/path'
node scripts/restart-with-restore.mjs --only '/path' --only-instance 2

# 只重启，不恢复其他窗口
node scripts/restart-with-restore.mjs --no-restore

# companion 代码有改动时：先停旧 companion，再恢复窗口
node scripts/restart-with-restore.mjs --restart-companions
```

恢复助手等待新 daemon 就绪，按“目录 + CLI”分组重建窗口，编号实例按升序打开；其他窗口先恢复，当前聊天窗口最后恢复，并按 session ID 校验。Terminal 窗口由 daemon 直接打开；`openInTerminal` 只作为兜底，且必须带 `--resume <计划会话>`。

**`--restart-companions` 很重要。** 默认恢复会保留存活的 companion 让它重连；如果这次改的是 companion 代码（Claude 适配器、Hook、提问、标题等），不加重启参数就会继续跑旧代码，表现为“修复没生效”。daemon 代码改动只需要重启 daemon；不确定时一律加 `--restart-companions`。

日志：

- `/tmp/restore-restart-plan.log`：逐个窗口的恢复过程、seed 的 session、开窗方式。
- `~/.cli-bridge/bridge.log`：`restart_plan_adopt`、`session_titles_refresh`、`slot_session_restore`、`selection_*`。
- `~/.cli-bridge/restart-plan.json`：本次重启计划（5 分钟内有效）。

重启会中断所有正在运行的任务，执行前必须获得 owner 确认并确认要恢复哪些窗口。

## 本地 E2E 测试

仓库提供 `local` 通道，以 JSONL inbox 和 transcript 记录消息收发，沿用 daemon 的命令解析、调度和回复流程，无需远程通道凭据。E2E runner 通过 PTY host 运行真实 CLI，并提供只读 TUI 镜像；这些脚本仅用于源码仓库中的开发验证。

请先停止日常使用的 bridge / daemon，再在测试环境中运行：

```bash
npm run e2e -- --adapter claude --no-mirror
```

默认流程包含远程输入、本地终端输入、session 列表、实际 `/resume` 切换、恢复后的双向输入、`/model` 和 `/plan`。当前完整场景以 Claude Code 为主；runner 会调用真实模型，需要已有的 Claude Code 安装和模型访问配置。

可使用 `--only send,terminal-send` 选择场景、`--keep` 保留诊断输出；省略 `--no-mirror` 时会尝试打开只读终端镜像。运行部分场景时需考虑依赖，例如 `resume-send` 使用前面的 `resume` 场景选出的目标。

## 主要源码入口

| 文件 | 作用 |
| --- | --- |
| `src/daemon/wechat-daemon.ts` | daemon 装配、主循环、关闭与 IPC 请求分发 |
| `src/daemon/bridge-mode.ts` | 渐进模式（单桥接、同类型多实例、多目录）与窗口准入规则 |
| `src/daemon/slot-manager.ts` | 按目录与实例编号管理 slot、桥接模式、当前目录、主目录与窗口生命周期 |
| `src/daemon/inbound-router.ts` | 入站消息、切换指令、`/cd`、`/open` 与排队 |
| `src/daemon/control-commands.ts` | 通用控制命令：状态、审批、问题、`/mode`、`/context`、`/rewind` 等 |
| `src/daemon/emoji-bindings.ts` | 表情到命令的绑定、解析与持久化 |
| `src/daemon/session-titles.ts` | 从 Claude Code 读取并缓存窗口会话标题 |
| `src/daemon/restart-plan.ts` | 重启恢复计划的读写 |
| `src/companion/local-companion-start.ts` | 直接启动器：加入或拉起 daemon，在当前终端运行 Claude Code |
| `src/daemon/daemon-link.ts` | daemon 本地 IPC endpoint 与请求协议 |
| `src/core/bridge-message-router.ts` | 统一处理授权、命令、approval、user input、defer 与 busy 顺序 |
| `src/core/bridge-defer.ts` | 本地终端回合期间的输入延迟判断、队列提示与排空条件 |
| `src/bridge/bridge-adapters.ts` | Claude Code 适配器入口 |
| `src/bridge/claude-question-picker.ts` | Claude AskUserQuestion 面板的屏幕解析、选项/备注作答与 review 校验 |
| `src/bridge/claude-slash-commands.ts` | `/help all` 使用的 Claude Code 内置斜杠命令参考清单 |
| `src/wechat/dingtalk-notifier.ts` | 微信上下文失效时的钉钉告警 |
| `src/daemon/restart-plan.ts` | 重启恢复计划的读写与有效期 |
| `scripts/restart-with-restore.mjs` | macOS LaunchAgent 部署下的重启与窗口恢复入口 |
| `scripts/restore-restart-plan.mjs` | 重启后的窗口重建、会话记录回填与终端分流 |
| `src/companion/local-companion.ts` | `wechat-claude` 本地 companion 入口 |
| `src/companion/local-companion-start.ts` | 直接启动命令的智能启动入口 |
| `src/channels/channel-registry.ts` | 通道注册表：构建凭据、传输、driver 与出站端口 |
| `src/channels/wecom/setup.ts` | 企业微信 Bot 配置与操作者配对 |
| `src/channels/wecom/wecom-transport.ts` | 企业微信 WebSocket 长连接、消息和媒体收发 |
| `src/channels/wecom/wecom-message.ts` | 企业微信消息帧解析与通道消息转换 |
| `src/channels/telegram/setup.ts` | Telegram Bot 配置与操作者配对 |
| `src/channels/telegram/telegram-transport.ts` | Telegram Bot API 长轮询、消息与媒体收发 |
| `src/wechat/wechat-transport.ts` | iLink 消息收发 |
| `src/bridge/bridge-state.ts` | bridge 状态、锁与日志 |
| `src/wechat/setup.ts` | 登录与凭据初始化 |

## daemon IPC 请求

daemon 启动后会在本机写入 endpoint 文件，外部程序通过其中的端口和 token
发送一行一个 JSON 请求。协议定义在 `src/daemon/daemon-link.ts`：

| 请求 | 作用 |
| --- | --- |
| `ensure_slot` | 确保某个目录和实例的 Claude Code slot 存在，可打开可见窗口或等待旧 companion 重连 |
| `switch_adapter` | 在当前目录启动或复用 Claude Code 窗口 |
| `send_text` | 只向通道会话发送文本，不进入 CLI |
| `forward_input` | 把外部输入交给指定窗口 slot，仍然经过 approval、structured user input、busy 和本地回合 defer 检查 |
| `select_slot` | 切换当前选中的窗口 |
| `status` | 读取 daemon、模式、窗口与忙碌状态 |
| `announce_restore` | 重启恢复完成后汇总已恢复的窗口 |
| `shutdown` | 关闭 daemon |
| `promote` | 把运行中的临时 daemon 转为常驻，并把指定目录设为主目录 |

`send_text` 只负责向 WeChat 或 WeCom 会话发送文本；`forward_input` 才会进入 Claude Code。

`send_text.context` 只能使用 `final_reply`、`message`、`notice`、
`approval_required`、`user_input_required`、`mirrored_user_input`、
`session_switched`、`thread_switched`、`task_failed`、`fatal_error`、
`inbound_error` 或 `thinking`。未知值会被拒绝。

同一个窗口 slot 的 `forward_input` 按到达顺序串行化；slot 已经占用时，
请求会返回 busy，不能覆盖之前输入的 conversation。Claude Code 正在本地回合时，
请求会进入该 slot 的有限 deferred queue，并在回合完成后按顺序提交。若目标
可见 Claude Code 没有成功连接，daemon 会返回 `not_activated`，不会提交输入。

WeCom 请求应携带 `conversationId` 和 `recipientId`。daemon 会把这两个字段
绑定到本次输入和后续输出，因此切换当前窗口不会把另一个 slot 的
notice、approval、错误或最终回复发到错误会话。

## 扩展信道

`src/core/channel-types.ts` 中的 `BRIDGE_CHANNEL_DISPLAY_NAMES` 统一维护信道 ID 和显示名称，`BridgeChannelId` 类型及 CLI 信道校验由此派生。启动日志、帮助和窗口启动提示使用当前选择的信道。

新增远程信道时，需要补齐以下入口：

1. 在 `src/core/channel-types.ts` 的 `BRIDGE_CHANNEL_DISPLAY_NAMES` 登记信道，并在 `src/channels/<channel>/` 实现配置、传输、消息转换和 driver。
2. 在 `src/channels/channel-driver-factory.ts` 添加 driver 分支；在 `src/channels/channel-registry.ts` 的 `CHANNELS` 登记 `setup` 与 `createPort`。这里是凭据、transport、driver 和 port 的唯一构建点，daemon 编排层不按 channel id 分支。
3. 在 `src/companion/local-companion-start.ts` 的 `channelCredentialSetups` 注册初始化函数。该映射覆盖全部远程信道，遗漏会触发类型检查错误；后台启动参数会直接传递所选信道。
4. 添加 `bin/<channel>-*.mjs`、`package.json` 命令映射及对应测试。参考 `test/companion/channel-launcher.test.ts`，覆盖帮助、成功提示和错误日志。

`local` 是测试用回环信道，不提供 companion 启动器。

## 相关说明

- 运行配置和环境变量见 `docs/configuration.md`。
- 状态文件、日志和迁移排查见 `docs/troubleshooting.md`。
- `bin/*.mjs` 是发布包入口源文件，不是生成文件；修改后需要保持 LF 行尾。
- 本分支从源码安装，不发布 npm 包；发布与公开分支规则见 AGENTS.md。上游发布说明见 <https://github.com/UNLINEARITY/CLI-WeChat-Bridge/releases>。
