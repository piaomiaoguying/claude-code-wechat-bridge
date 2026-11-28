# 通信架构

本文档介绍 CLI Chat Bridge 的微信、企业微信与 Telegram 远程通道，以及 Claude Code 适配器的通信架构，解释 Claude Code 原生提供的接口支持，以及为什么它依赖 `node-pty`。


> **平台范围**：只支持 macOS；Windows 不支持，Linux 未验证。

> **本分支范围**：只维护 Claude Code 适配器。上游的 Codex / OpenCode / Pi 适配器仅作历史保留，不在支持范围；本文只描述 Claude Code 链路。


## 概述

项目的核心职责是将各消息通道接入本地运行的 Claude Code，同时把 Claude Code 的输出、审批请求和运行状态同步回对应远程通道。Claude Code 没有提供持久的 server/daemon 模式，因此 bridge 通过可见 PTY、Hook TCP 回调和本地 transcript 组合实现桥接：

| 适配器 | 本地工具 | 通信协议 | PTY 依赖 |
|--------|----------|----------|----------|
| `ClaudeCompanionAdapter` | Claude Code | PTY 写入 + Hook TCP 回调 | **需要** |

## 远程通道

| 通道 | 接收方式 | 发送方式 | 本地状态 | 关键限制 |
| --- | --- | --- | --- | --- |
| 微信 | iLink HTTPS `getupdates` 长轮询 | iLink HTTPS `sendmessage` | `account.json`、`sync_buf.txt`、`context_tokens.json` | 回复必须携带最近入站消息的 `context_token`；token 失效后需等待新的微信消息刷新 |
| 企业微信 | 官方智能机器人 WebSocket 长连接 | WebSocket 文本、流式回复和媒体接口 | `wecom/account.json`、工作区状态和通道队列 | 每个 Bot 同时只能保持一个有效连接；当前支持内部单聊和内部群聊 |
| Telegram | 官方 Bot API `getUpdates` 长轮询 | `sendMessage`、`sendPhoto`、`sendDocument` | `telegram/account.json`、附件与消息 claims | 每个 Bot Token 同时只运行一个轮询端；操作者通过私聊配对 |

同一数据目录下同一时间只运行一个 daemon（不论通道），三种通道的凭据、入站媒体和消息去重目录相互隔离。通道选择在启动入口完成，通道差异集中在 `src/channels/channel-registry.ts` 登记的 driver 与 port 中；daemon 只处理通道无关的会话、审批、输入和输出事件。

微信通道在 `context_token` 失效时会尝试通过 `~/.cli-bridge/notifications.json` 中配置的钉钉机器人发送一条告警；告警是旁路，发送失败只写日志，不影响待发队列与后续补发。

## 架构总览

```
┌────────────────────┐      ┌────────────────────┐
│ 微信用户            │      │ 企业微信用户        │
└─────────┬──────────┘      └─────────┬──────────┘
          │ iLink HTTPS                │ WebSocket
          ▼                           ▼
┌────────────────────┐      ┌────────────────────┐
│ WeChat Transport   │      │ WeCom Transport    │
│ 消息、上下文、轮询 │      │ 长连接、流式回复   │
└─────────┬──────────┘      └─────────┬──────────┘
          └──────────────┬────────────┘
                         │ BridgeEvent
                         ▼
┌─────────────────────────────────────────────────────────────────┐
│                   Bridge Daemon                                   │
│      (slot 管理、路由、状态机、审批流、输出格式化)                    │
└───────────────────────────┬─────────────────────────────────────┘
                            │
                            ▼
                    Claude Adapter
                    PTY + Hook TCP
                            │
                            ▼
                         claude
```

上图展示微信和企业微信路径；Telegram 通过 Bot API HTTPS 长轮询接入同一 Bridge Daemon。下文中的“微信”标签代表远程通道，各通道进入 bridge core 后复用相同的 BridgeEvent、控制命令、审批和会话事件。

## 运行模型

所有远程连接都由同一套 daemon 引擎（`src/daemon`）处理，没有独立的单桥接进程。daemon 有两种生命周期：

| 入口 | 生命周期 |
| --- | --- |
| 直接启动器（`wechat-claude`、`wecom-claude`、`telegram-claude`） | 没有运行中的 daemon 时，启动器在后台拉起临时 daemon（`--ephemeral`）；所有窗口关闭后退出 |
| `wechat-daemon`、`wecom-daemon`、`telegram-daemon` | 只是启动服务，常驻；窗口关闭后仍在线。已有 daemon 时再运行会把它转为常驻并把当前目录设为主目录，而不是替换它 |

### 重启与会话恢复

常驻 daemon 重启会中断所有窗口和正在执行的任务。macOS 的本机部署使用 `scripts/restart-with-restore.mjs`：它把每个窗口的目录、实例编号和会话 ID 写入 `restart-plan.json`，写 `daemon-restarting.json` 阻止启动器在重启窗口期另起临时 daemon，然后用 `launchctl kickstart -k` 重启服务。新 daemon 读取计划并接管这些窗口；恢复助手按目录和实例编号重建窗口，操作者当时正在聊天的窗口最后恢复。计划 5 分钟内有效，重启锁 180 秒后失效。

新窗口默认恢复该目录最近的 Claude Code 会话（`latest`）；`--session-start-mode restore`、`-new`、远端 `/resume` 以及启动命令携带的会话 ID（`wechat-claude <session-id>` 或 `--resume <id>`）可显式覆盖。

### 渐进模式

不论哪种生命周期，桥接都从干净的单桥接开始，按打开的窗口逐级升级，只升不降（`src/daemon/bridge-mode.ts`，状态由 `SlotManager.mode` 持有，不写盘）：

| 模式 | 进入条件 | 远程寻址 | 回复前缀 |
| --- | --- | --- | --- |
| 无 | 还没有窗口 | `/claude` 在当前目录打开第一个窗口 | — |
| L0 单桥接 | 第一个窗口；它的目录是开启目录 | 不需要 | 无 |
| L2 同类型多实例 | 开启目录中再打开一个 Claude Code 窗口 | `/1`、`/2` 切换；`/open` 在开启目录、`/open here` 在当前窗口目录新开干净会话（已有窗口时也新开） | `[claude-1]` |
| L3 多目录 | 任一模式下在其他目录打开窗口 | `/cd` 平铺全部窗口并按编号或 `目录/编号` 切换，`/1`、`/2` 切换同目录的多个窗口，`/open` 在开启目录、`/open here` 在当前窗口目录新开干净会话；不限制 | `[目录]`，同目录有多个窗口时 `[目录/2]` |

- **准入**：启动器与远程打开都经过 `SlotManager.ensureSlot` 中同一个 `admitWindow` 判断；拒绝时启动器在终端说明原因，远程命令回复原因。
- **升级通知**：L0→L2、→L3 各有一条不同的通知，说明新开放的命令。启动欢迎语只说明通道就绪、工作目录和当前表情绑定，命令清单随时用 `/help` 或 `/help all` 查看；`/cd` 在任意模式都可用（没有窗口时在开启目录启动一个），`/all` 在 L2、L3 开放，`/1` 在 L2、L3 开放。
- **不降级**：窗口关闭不改变模式。临时 daemon 在最后一个窗口关闭后退出；常驻 daemon 在最后一个窗口关闭后回到“无”，当前目录回到主目录。
- **编号**：实例编号按“目录 + CLI”计，关闭后编号空出，下一个新窗口用最小的空位。

关键规则：

- **slot**：按“工作目录 + 实例编号”区分（`SlotManager`）。实例 1 沿用原有文件名，编号实例的 endpoint 为 `claude-<n>-companion-endpoint.json`，会话为 `slot-session-claude-<n>.json`，可见客户端以 `--slot-instance <n>` 连接对应 endpoint。
- **窗口**：直接启动器在当前终端运行 Claude Code，并向 daemon 申请一个跟随窗口的 slot；窗口关闭后 slot 释放。远程打开新窗口时使用当前选中窗口所在的目录；还没有窗口时使用 daemon 的主目录。`/open` 在 daemon 的主目录新开一个干净会话窗口，`/open here` 在当前选中窗口所在的目录新开；两者即使目标目录已有窗口也会再开一个。
- **跟随**：任一窗口往聊天推送最终回复、审批或问题时，该窗口自动成为当前窗口（`SlotManager.followPushedSlot`，在每个推送点发送前调用），操作者在聊天里的下一条消息因此回答刚看到的推送；随后发的 `/cd` 仍然优先，下一个推送再重新跟随。跟随的粒度是窗口（目录 + 编号），同一目录下的两个会话各自独立；只有一个窗口时没有可切换的对象。
- **选择与列表**：`/cd` 把全部窗口按 `目录/窗口` 平铺成编号列表，同一目录下的多个会话各占一行；编号、`目录名`、`目录名/窗口` 都能切换，其中目录名表示该目录当前的那个窗口。选择播报、`/cd` 回执与兜底窗口列表统一用 `目录/窗口` 命名。
- **会话标题**：窗口列表与切换回执附带该窗口所跟随会话的标题，取自 Claude Code 的 `/resume` 列表同源的会话标题或首条提示，按会话 ID 缓存一分钟、失败 15 秒后重试，并由 `refreshSessionTitles` 以 1.5 秒超时并行读取；Claude Code 忙碌或读取失败只少一行标题，不影响编号与选择。标题不进入任何面向输出的前缀，前缀仍是 `[目录/编号]`。
- **输出**：前缀按上表的模式决定。审批和问题跨窗口时用 `/confirm <编号>`、`/answer #<编号>` 指定。
- **审批**：Claude Code 的审批按到达顺序逐项处理，本地终端已处理的请求会同步移除；`/confirm` 只处理用户已经看到的请求，没看到时先展示当前请求。子代理的权限请求由所属父任务接收，审批不会切换当前会话或改变回复目标。
- **审批决策**：`ApprovalDecision` 为 confirm / always / deny / abort，拒绝可带理由。Claude 把 `permission_suggestions` 改写为 `destination: session` 的 `updatedPermissions`，abort 用 `interrupt: true`，理由写入 deny `message`。旧版 companion 不声明 `supportsApprovalDecisions` 时只发送 confirm / deny。
- **自动放行**：Claude 适配器把权限请求翻译成统一的操作描述，交给 `src/bridge/approval-policy.ts` 判断。危险命令、对外操作、工作区外写入、MCP 工具与需要操作者决定的请求转发确认，其余自动放行；`CLI_BRIDGE_STRICT_APPROVAL=1` 时默认全部转发。`/auto on|off` 在 daemon 进程内切换，并通过 companion 的 `set_auto_approval` 请求与 `hello_ack` 同步到 Claude Code 所在进程。自动放行时 adapter 发出 `approval_auto_resolved` 事件，slot 按类别计数，在下一条最终回复的附件块之前附一行汇总。
- **会话**：每个 slot 跟随的会话保存在 `workspaces/<目录>/slot-session-claude.json`（编号实例为 `slot-session-claude-<n>.json`）。新窗口默认恢复该目录最近的会话（`latest`）；`--session-start-mode restore`、远端 `/resume` 与启动命令携带的会话 ID（`wechat-claude <session-id>` 或 `--resume <id>`，会话须属于该目录）可显式恢复指定会话。
- **出站**：`OutboundDispatcher`（`src/core`）串行发送文本与附件；目标会话失效时暂存到 `PendingMessageStore`，下一条入站消息到达后补发。

## Claude Code 适配器（PTY + Hook TCP）

### Claude Code 原生支持现状

Claude Code CLI **没有提供持久的 server/daemon 模式**。它的编程接口是：

- **交互式 CLI** — 标准的终端交互，支持 ANSI 渲染、方向键、全屏 TUI
- **Hook 系统** — 在 Claude Code 生命周期事件（权限请求、任务完成等）时执行外部脚本
- **`--print` 模式** — 单次对话，输出后退出（不支持持久会话）

Claude Code 没有暴露可以持续发送/接收消息的 API 端点。

### 通信流程

适配器使用两条通道协同工作：

**输入通道（PTY 写入）：**

```
Bridge → PTY stdin: \x1b[200~ <多行文本> \x1b[201~ \r
                    (bracketed paste 模式，避免被解释为多条命令)
```

**输出通道（Hook TCP 回调）：**

```
Claude CLI 执行 hook 脚本
  → hook.sh 设置环境变量 (PORT, TOKEN)
  → node claude-hook.ts 读取 stdin 获取 payload
  → TCP 连接到 Bridge 的 Hook Server (127.0.0.1:<port>)
  → 发送: { token, requestId, payload }
  → 等待响应: { requestId, stdout }
  → 将 stdout 写回自身 stdout（Claude CLI 读取作为 hook 输出）
```

### 注入提交的确认

多行消息通过 bracketed paste 写入 PTY。Claude Code 2.x 会把粘贴内容包成 `<pasted_content id="…">…</pasted_content>` 再交给 `UserPromptSubmit`；桥接注入的是纯文本，直接精确比对必然失败。

因此确认分两层：

1. **Hook 比对**：`findInjectedClaudePromptIndex` 先剥掉 `<pasted_content>` / `<command-name>` 包装，再与待确认文本比较。
2. **Transcript 兜底**：`recoverUnconfirmedRemoteInput` 在重投前读取注入时间之后的用户消息（`readClaudeTranscriptPromptsSince`），只要有一条与注入文本匹配，就认定 Claude 已接收，清除待确认状态并停止重试/告警。

只有两层都没有命中时才重投，且上限为 2 次。这样既兼容 Claude Code 的粘贴块，也避免因为 Hook 延迟或格式变化把同一条消息重复送进会话。

### Hook 事件类型

适配器注册了以下 Claude Code hook 事件：

| Hook 事件 | 用途 |
|-----------|------|
| `SessionStart` | 获取 session ID 和 transcript 路径 |
| `UserPromptSubmit` | 检测本地终端输入（区分微信/本地来源） |
| `PermissionRequest` | 权限审批（核心交互） |
| `PreToolUse` / `PostToolUse` / `PostToolUseFailure` | AskUserQuestion 转发；工具运行后释放已在本地处理的审批 |
| `Notification` (permission_prompt) | 自动审批失败时的回退 |
| `Stop` | turn 完成，提取最终回复文本 |
| `StopFailure` | turn 失败 |
| `PreCompact` / `PostCompact` | 上下文压缩事件 |

### 审批机制

```
1. Claude CLI 需要权限 → 触发 PermissionRequest hook
2. hook 脚本 TCP 连接到 Bridge，发送审批请求
3. Bridge 按统一规则判断：
   - 读取、搜索、联网、工作区内的文件修改与普通命令 → 自动放行
   - 危险或对外命令、工作区外写入、MCP 工具、ExitPlanMode → 转发到微信等待用户决策
4. TCP socket 保持打开，等待用户回复
5. 用户 /confirm 或 /deny → Bridge 写回决策到 socket：
   { "hookSpecificOutput": { "decision": { "behavior": "allow" } } }
6. hook 脚本将决策输出到 stdout → Claude CLI 读取并继续/中止
```

Claude Code 让本地权限对话框与 hook 并发竞速，先回复者生效。`PermissionRequest` 不带 `tool_use_id`，因此本地批准后由 `PostToolUse` / `PostToolUseFailure` 按工具名和参数释放对应的远程审批；本地拒绝不触发 hook，下一次 `UserPromptSubmit` 时释放剩余审批。Claude 等待 hook 最多 10 分钟，超时后回到本地对话框。

### 提问（AskUserQuestion）

Claude 的提问面板与权限审批走两条不同的路：

```
1. PreToolUse(AskUserQuestion) → hook 立即返回空 stdout
2. Claude 渲染原生提问面板（终端可用）
3. 问题转发到微信
4. 微信回答 → 按终端镜像逐题按键作答，最后在复核页确认后提交
```

`PreToolUse` 在工具真正运行前同步执行；hook 只要保持打开，Claude 就不会绘制提问面板（终端只显示 `running PreToolUse hooks…`），因此这里不能沿用审批的“挂住 socket 等答案”做法。

没有可见终端（或设置了 `CLI_BRIDGE_CLAUDE_QUESTIONS=hook`）时退回旧路径：hook 保持打开，答案通过 `hookSpecificOutput.permissionDecision: "allow"` 加 `updatedInput.answers` 写回，此时终端不显示面板。

按键作答由 `src/bridge/claude-question-picker.ts` 完成：解析终端镜像里的题目标签栏、选项勾选状态和复核页，按 `updatedInput` 里记录的题目顺序逐题操作。复核页会列出 Claude 即将提交的答案，写入前与预期答案逐条比对；任何一步对不上（题目不匹配、选项找不到、复核页内容不符）都放弃注入并提示在终端作答，不会把没核对过的按键提交上去。一次多题、单选、多选与“Type something”自定义文本都走这条路径。

`PostToolUse(AskUserQuestion)` 到达时静默清除远程待答状态，因此终端里先作答不会留下悬挂的微信提问。

### 提问上下文

`AskUserQuestion` 的 Hook payload 只有问题和选项，不包含提问前的助手输出；Claude 适配器又不会把终端中间输出发给 daemon。所以桥接在收到提问时读取 transcript 尾部：

- `readClaudeTranscriptLastAssistantText` 从后往前找“最后一条真实用户消息之后、最近一段助手文本”，跳过 `<task-notification>` / `<system-reminder>` 等 harness 行；
- `handleClaudeUserInputRequest` 把结果写入 `UserInputRequest.contextText`；
- `formatUserInputQuestionMessage` 在第一条问题前输出 `此前的输出：` + 文本（最多 2000 字符）+ `──────────`，后续问题不重复。

这样微信侧能看到提问依据，而不是一个孤立的问题。

bridge 生成的 Claude 启动设置默认添加 `WebFetch(domain:*)` 权限规则，让常规联网请求直接通过；已有的拒绝规则和沙箱限制仍然生效。`CLI_BRIDGE_STRICT_APPROVAL=1` 关闭这条自动放行（见[运行配置](configuration.md)）。只有本地网络弹窗、不触发 `PermissionRequest` Hook 的请求无法远程处理，需要在终端操作。

### 模型与计划模式控制

Claude Code 的 `/model` 与 `/plan` 通过可见 PTY 驱动原生选择器完成：桥接短暂打开选择器，选中目标后等待 Claude Code 确认。因此要求可见 Claude Code 停在空闲的原生提示符，没有待审批、本地草稿或打开的弹窗；控制期间若本地键盘有输入，远程控制会取消，以免与用户操作冲突。模型切换使用选择器的 `s` 选项（仅当前会话），需要 Claude Code 支持该选项。原生菜单名称被终端宽度截断或无法唯一识别时，桥接会提示刷新或扩大终端。`/plan off` 恢复进入计划模式前的 permission mode，没有记录时恢复 `default`。

`AskUserQuestion` 经 Hook 转发题目、选项说明和文字预览；多题时 daemon 逐题推送并记录进度（`DaemonSlot.userInputProgress`），全部答完后一次提交；Hook 超时或断开连接后，远程问题会被清除。

### 会话恢复与本地同步

远程 `/resume` 首次调用列出当前工作目录最近 8 个根 session，并保存 5 分钟的编号快照；随后可用编号、完整 ID 或唯一 ID 前缀恢复。编号解析位于共享 bridge 控制层，adapter 只接收经过解析的真实 ID。

向当前 PTY 提交精确的 `/resume <UUID>`，等待旧 session 的 `SessionEnd(reason=resume)` 和目标 transcript 的 `SessionStart(source=resume)`。bridge 用 transcript 文件名校验目标 UUID，区分微信恢复、本地恢复与启动恢复。历史列表优先读取 `sessions-index.json`，缺失时只读取 JSONL 头尾的有界窗口；sidechain、跨 cwd 与仍在运行的 background session 均不接管。

本地 picker 或 `/resume` 产生相同的 Hook 序列，远程通道跟随新的 transcript。电脑端主动切换会使 resume 编号快照失效；若旧 session 中仍有微信任务，adapter 先中止并结算旧任务，再提交新的 shared session 和本地切换通知。

可见 companion 托管唯一 Claude Code 子进程，本地键盘和微信输入共享同一 session。微信 turn 与本地 turn 都会在 `Stop` 后生成微信 `final_reply`；本地输入以 `mirrored_user_input` 被记录，并在这一轮最终回答到达时与回答一并推送（`本地 Claude 输入:` 段在前），因此电脑与微信看到同一条完整对话链路，又不会在你敲回车时就推送一条打扰。适配器提交的 `<task-notification>`、`<system-reminder>` 等 harness 提示会在推送前剥离；整轮只含这类提示时不推送。

### 重启与恢复

常驻 daemon 的重启会中断所有窗口；`scripts/restart-with-restore.mjs` 负责记录并恢复：

1. 读取 daemon 状态，把每个窗口的目录、adapter、实例号、session ID、transcript 路径写入 `restart-plan.json`，写 `daemon-restarting.json` 阻止启动器抢跑。
2. 按新的实例编号写入 `slot-session-<adapter>-<n>.json`；全量重启（未使用 `--only`）时删除超出计划窗口数的存档，避免已关闭窗口被下一次实例创建读到。
3. `--restart-companions` 先停掉旧 companion，再由 restore helper 用 `--resume <session-id>` 重新打开窗口，确保新 companion 代码生效；不带此参数时会保留存活 companion 重连。
4. 其他窗口先恢复，操作者最后所在的窗口最后恢复；Terminal 窗口由 daemon 直接打开，`openInTerminal` 只在 daemon 开窗失败时作为兜底，且必须带 `--resume <计划会话>`。
5. 恢复后按 session ID 校验每个窗口，而不是只信实例号。

恢复摘要中的会话标题来自 daemon 的标题缓存或 companion 写入的 `state.sessionTitle`；`refreshSessionTitlesForAnnouncement` 会最多等待 6 秒并重试，避免最后一个窗口刚连上时标题尚未就绪。

### 回复读取与斜杠命令

`/last` 只对 Claude Code 开放：它读取当前会话 transcript 的最后 1 MiB，跳过截断的半行，提取最后一条助手最终回复，再按普通最终回复的格式附加位置尾部后重发。transcript 在磁盘上，daemon 重启后仍可读取。

`/help all` 返回完整命令清单：桥接命令按会话、窗口、审批、表情、管理分组；再附上 Claude Code 内置斜杠命令（参考数据在 `src/bridge/claude-slash-commands.ts`），并过滤掉与桥接同名、实际由桥接处理的命令。其余 Claude 命令（如 `/compact`、`/clear`）通过 PTY 原样提交给 Claude Code；`PreCompact` hook 会清掉为 `/compact` 准备的回车重试，避免误报“未确认提交”。

### 为什么需要 PTY

1. **输入注入**：Claude Code 没有 API 接收消息，只能通过终端 stdin 输入。PTY 让子进程认为自己运行在真实终端中，正确处理 bracketed paste、ANSI 序列等。
2. **Hook 系统依赖交互式会话**：Hook 在持久的交互式进程中触发，`--print` 模式下 hook 行为不同。
3. **会话持久性**：交互式模式支持 `--resume`/`--continue`，保持上下文连续。`--print` 每次都是独立调用。

### `--print` 模式的局限

Claude Code 确实提供了 `--print --output-format stream-json --input-format stream-json` 模式，但它是**单次对话**设计：

- 每次调用处理一个 prompt 后退出
- 不支持在同一进程内进行多轮交互
- 审批交互需要通过 `--permission-mode` 预设，无法动态转发到微信
- 会话恢复需要每次重新启动进程（`--resume <id>`）
- Hook 系统在 `--print` 模式下的行为与交互模式不完全一致

### 回退模式（TERM=dumb）的问题

当 node-pty 不可用时，适配器回退到 `child_process.spawn` + `TERM=dumb`。此模式下：

- Claude CLI 检测到非 TTY 环境，可能切换到非交互行为
- Bracketed paste 不被支持，多行输入可能被错误解析
- Hook 系统本身仍然工作（通过 `--settings` 注册），但 Claude Code 的输入/输出行为可能不符合预期

## 未来方向

### Claude Code Server 模式

如果 Claude Code 未来提供持久 RPC 接口，本项目可以实现无 PTY 的 Claude 适配器，彻底消除原生模块依赖问题。

### `--print` + stream-json 的潜在利用

理论上可以通过以下方式实现无 PTY 的 Claude 桥接：

1. 每轮对话启动 `claude --print --output-format stream-json --input-format stream-json --resume <id>`
2. 通过 stdin 发送用户消息
3. 从 stdout 读取流式 JSON 输出
4. 进程退出后，下一轮用 `--resume` 恢复会话

但这种方案存在以下挑战：

- 每轮都要重新启动进程（冷启动开销）
- 审批交互需要预设 `--permission-mode`，无法动态转发到微信
- Hook 系统在 `--print` 模式下的行为需要验证
- 会话状态的连续性依赖 `--resume` 的可靠性

### Remote Control 模式

Claude Code 近期新增了 `--remote-control` 选项，可能提供了一种新的编程接口。这是一个值得探索的方向，可能允许外部程序通过结构化协议控制 Claude Code 会话。

---

*本文档基于当前源码撰写。随着上游 CLI 工具的演进，通信架构可能会调整。*
