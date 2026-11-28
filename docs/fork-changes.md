# 本分支的 Claude Code 特化与优化

本仓库是 [CLI-WeChat-Bridge](https://github.com/UNLINEARITY/CLI-WeChat-Bridge) 的 **Claude Code 特化分支**。上游同时维护 Codex、Claude Code、OpenCode、Pi 四条 Agent 链路；本分支只维护 Claude Code 这一条，并针对 Claude Code 的原生终端、Hook 和会话语义做了持续修正。

> 源码中仍能看到上游的 Codex / OpenCode / Pi 适配器，它们保留只为减少合并冲突，**不在本分支的支持范围内，也不承诺可用**。请只使用 `wechat-claude` / `wecom-claude` / `telegram-claude` 及对应的 daemon 入口。

## 1. 支持范围与验证环境

| 项目 | 本分支的约定 |
| --- | --- |
| Agent CLI | 仅 Claude Code（交互式 PTY + Hook） |
| 通道 | 微信 iLink、企业微信智能机器人、Telegram Bot API |
| 不承诺 | Codex、OpenCode、Pi；上游适配器可能随时被移除 |
| 平台 | **仅 macOS 14+**（Apple Terminal + launchd）；**Windows 不支持**；Linux 未验证、不承诺 |
| 已验证环境 | macOS 14+、Apple Terminal、launchd 常驻 daemon、Node.js 24、Claude Code 2.1.332 |

### 平台边界

本分支只针对 **macOS 上的 Claude Code** 特化：依赖 Apple Terminal、launchd、`osascript` 与 macOS 的锁屏检测。**Windows 不支持**（ConPTY、路径、终端与窗口控制均未适配）；Linux 未验证，也不承诺。上游代码中的跨平台分支仅作历史保留。

本分支不是托管机器人，也不把微信变成新的主界面。本地 Claude Code 仍是主工作界面，微信/企业微信/Telegram 只负责远程输入、审批、提问、状态同步和结果回流。

## 2. 适配的场景

- **macOS 本地终端 + 手机远程**：出门、开会或离开电脑时，用微信继续同一会话，回到电脑后终端里的上下文仍然连续。
- **多窗口、多目录、多会话**：一个 daemon 管理多个 Claude Code 窗口；同一目录可开多个会话，按窗口编号切换；`/cd` 按目录切换，`/open here` 在当前目录新开。
- **审批与提问不在电脑前**：权限请求可以在微信 `/confirm` / `/deny`；AskUserQuestion 可以在微信按编号或文字回答；锁屏时自动改用 Hook 回写，避免原生面板在锁屏下不可操作。
- **长任务**：daemon 与可见终端解耦；关掉终端或短暂离开不会丢会话；最终回复、审批、提问会推送到微信。
- **升级与重启**：代码更新后需要重启 daemon 和 companion；本分支提供了按窗口会话恢复、强制重载 companion、清理已关闭窗口存档的能力，避免“重启后旧代码还在跑”或“把已关闭的会话又恢复出来”。
- **文件往返**：微信入站图片/文件保存到本地并附路径给 Claude Code；Claude Code 生成的本地文件通过 `wechat-attachments` 块回传微信。
- **会话找回**：`/last` 重发最后一条回复；`/rewind` 回退；`/resume` 按编号或 ID 恢复；重启后按窗口精确恢复原 session。

## 3. 相对上游的新增能力与修正

### 3.1 提问带上提问前的输出

**问题**：Claude 调 `AskUserQuestion` 时，Hook 只上报问题本身，不包含提问前的分析；Claude 适配器又不会把终端里的中间输出转发到微信，导致微信只看到一个孤立的提问，决策依据全在终端里。

**实现**：`handleClaudeUserInputRequest` 在收到 `PreToolUse(AskUserQuestion)` 时读取 transcript 尾部，取“最后一条用户消息之后、最近一段助手文本”，写入 `UserInputRequest.contextText`；`formatUserInputQuestionMessage` 把这段文字放在第一条问题前（最多 2000 字符，只在第一条问题上出现）。

- 代码：`src/bridge/claude-hooks.ts`（`readClaudeTranscriptLastAssistantText`）、`src/bridge/bridge-adapters.claude.ts`（`handleClaudeUserInputRequest`）、`src/bridge/user-input-messages.ts`。
- 效果：微信侧看到“此前的输出：… ────────── 问题 + 选项”，不用回终端翻前文。

### 3.2 注入提交的双重确认，消除误报与重复投递

**问题**：Claude Code 2.x 会把多行 bracketed paste 包成 `<pasted_content id="…">…</pasted_content>` 再交给 `UserPromptSubmit`；桥接原来用纯文本精确比对，必然对不上，于是按“未提交”重试回车、自动重投，最后发出“这条消息多次重试仍未被 Claude 接收”的误报，并把同一条消息重复送进会话。

**实现**：
1. `findInjectedClaudePromptIndex` 在比对前剥掉 `<pasted_content>` 与 `<command-name>` 包装，兼容 Claude Code 的粘贴块。
2. `recoverUnconfirmedRemoteInput` 在决定重投前增加 transcript 兜底：读取注入时间之后的用户消息，只要其中一条与注入文本匹配，就判定 Claude 已接收，清除待确认状态并停止重试。
3. 只有 Hook 没命中、transcript 里也没有时，才重投；重投上限仍为 2 次。

- 代码：`src/bridge/claude-hooks.ts`（`unwrapClaudePastedContentPrompt`、`matchesInjectedClaudePrompt`、`readClaudeTranscriptPromptsSince`）、`src/bridge/bridge-adapters.claude.ts`（`injectedPromptReachedTranscript`）。
- 效果：多行微信消息不再误报；不会因为误判而把同一条消息投递 2～3 次。

### 3.3 重启恢复：精确会话、强制重载 companion、清理已关闭窗口

**问题一：重启后旧代码还在跑。** `restart-with-restore` 为了不中断窗口，会保留存活的 companion 让它重连；daemon 换了新代码，窗口里的 companion 仍是旧进程，修复看起来“没生效”。

**实现**：新增 `--restart-companions`。重启前先停掉计划内的 companion，再由 restore helper 用 `--resume <session-id>` 重建窗口，确保加载当前构建。

**问题二：多恢复一个已关闭的窗口。** 恢复第二个同目录窗口时，脚本同时让 daemon 开窗、又用 `openInTerminal` 启动一个 `wechat-claude --session-start-mode restore`；两个 companion 抢窗口，落败的那个拿到下一个实例号，并按该实例残留的 `slot-session-<adapter>-<n>.json` 恢复了用户早已关闭的会话。

**实现**：
- 额外 Terminal 窗口改由 daemon 直接打开；启动器只作为兜底，并且必须带 `--resume <计划会话 ID>`，不再读旧实例存档。
- 全量重启（未使用 `--only`）时，清理超出计划窗口数的 `slot-session-<adapter>-<n>.json`；已关闭窗口的存档不会再被下一次实例创建读到。
- 恢复时按 session ID 校验连接，而不是只按实例号。

**问题三：恢复摘要缺标题。** daemon 在最后一个窗口刚连上约 0.3 秒时就发摘要，标题查询还没就绪；同目录较早恢复的窗口有标题，最后恢复的两个没有。

**实现**：
- companion 恢复会话时把标题写入适配器状态 `state.sessionTitle`；daemon 的 `sessionTitleOf` 优先查缓存，缓存没有再回退到状态标题。
- `refreshSessionTitlesForAnnouncement` 在发摘要前最多等待 6 秒并重试，且把“仍在启动”的窗口计入等待；拿到全部标题或到时限才发。

- 代码：`scripts/restart-with-restore.mjs`、`scripts/restore-restart-plan.mjs`、`src/daemon/slot-manager.ts`、`src/daemon/wechat-daemon.ts`、`src/bridge/bridge-adapters.claude.ts`。

### 3.4 锁屏与原生提问通道

- `CLI_BRIDGE_CLAUDE_QUESTIONS`：默认 `native`，Hook 立即放行，Claude 绘制原生提问面板，微信答案以按键注入；设为 `hook` 时由桥接挂住 Hook 回写答案（终端不显示面板）。
- `CLI_BRIDGE_LOCKED_SCREEN_QUESTIONS`：锁屏期间默认 `auto`，自动改用 Hook 回写；解锁后恢复原生面板。
- 原生面板的按键作答会解析题目标签、勾选状态与复核页，任何一步对不上就放弃注入并提示在终端作答，不会提交未核对过的答案。

### 3.5 其他已合入的稳定性改进

| 改进 | 说明 |
| --- | --- |
| `/last` | 读取 transcript 最后 1 MiB，重发最后一条最终回复；daemon 重启后仍可用 |
| `/rewind` 兼容 | rewind 后的最后回复快照按 parent 链回溯，不再被旧回复干扰 |
| `/open here` | 在当前选中窗口的目录新开干净会话；`/open` 仍在 daemon 启动目录 |
| 窗口列表带标题 | `/cd`、`/close`、`/status` 等列表附带会话标题；标题读取失败只少一行，不影响选择 |
| `/close` 后列出剩余窗口 | 关闭当前窗口后自动切到最近使用的窗口，并列出仍打开的窗口 |
| 陈旧 companion 判定 | 重启恢复时区分“旧 companion 即将重连”和“已死进程留下的 endpoint”，避免误判 |
| `/compact` 确认 | `PreCompact` Hook 到达即清除注入回车的重试，避免把 `/compact` 误报为未提交 |
| 自动压缩不丢回复 | 微信任务进行中触发自动压缩时，不再把压缩当成 turn 结束；压缩后的最终回复仍会送达微信 |

## 4. 已知边界

- 只支持 Claude Code。Codex / OpenCode / Pi 的入口、适配器和测试可能仍能从源码运行，但不在维护范围，文档不保证其行为。
- Claude Code 的本地网络弹窗、沙箱限制、未触发 `PermissionRequest` Hook 的请求，无法远程审批。
- Hook 等待上限由 Claude Code 决定（约 10 分钟）；超时后回到本地对话框。
- 原生提问面板的按键控制依赖终端镜像；Claude Code 大改界面或终端宽度导致菜单被截断时，桥接会要求改在终端作答。
- Windows **不在支持范围**；Linux 未验证、不承诺。`scripts/restart-with-restore.mjs` 依赖 macOS 的 `launchctl`、`python3`、`osascript` 和 Apple Terminal。

## 5. 验证与日志

```bash
bun test test                  # 单元测试
bun run typecheck:src          # 类型检查
bun run lint                   # ESLint
bun run build                  # 生成 dist
```

重启相关：

```bash
node scripts/restart-with-restore.mjs --restart-companions
```

- `~/.cli-bridge/bridge.log`：daemon、窗口、发送与恢复事件。
- `/tmp/restore-restart-plan.log`：恢复助手逐个窗口的恢复过程。
- `~/.cli-bridge/restart-plan.json`：本次重启记录的窗口与会话（5 分钟内有效）。
- 恢复摘要会列出窗口编号、目录和会话标题；缺标题时先看 `session_titles_refresh` / `session_title_failed` 日志。
