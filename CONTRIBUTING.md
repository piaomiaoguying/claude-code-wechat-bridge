# Contributing to Claude Code WeChat Bridge

感谢你愿意改进本分支。本仓库是 [CLI-WeChat-Bridge](https://github.com/UNLINEARITY/CLI-WeChat-Bridge) 的 **macOS + Claude Code 特化分支**，只维护 macOS 上的 Claude Code 这一条 Agent 链路；Windows 不支持，Linux 未验证。提交 issue 或 pull request 前，请先确认问题发生在 Claude Code + 本分支的代码路径上。

## Before You Start

- 阅读 [README.md](README.md) 与[本分支的优化说明](docs/fork-changes.md)，确认当前支持范围。
- 运行配置见 [docs/configuration.md](docs/configuration.md)。
- 常见问题与已知边界见 [docs/troubleshooting.md](docs/troubleshooting.md)。
- 源码运行、测试与重启恢复见 [docs/development.md](docs/development.md)。

本分支**不维护** Codex / OpenCode / Pi 适配器。源码中仍保留上游的这些文件，但不要为它们新增功能、把它们当作验收对象，或在文档中描述为受支持。

## Reporting Issues

提交 bug 时请包含：

1. 使用的命令（如 `wechat-claude`、`wechat-daemon`）。
2. Claude Code 版本、Node.js 版本、操作系统、本分支 commit。
3. 期望行为与实际行为。
4. 最小复现步骤。
5. 相关日志：`~/.cli-bridge/bridge.log`、必要时 `/tmp/restore-restart-plan.log`。

贴日志前请删除账号凭据、token、完整微信用户标识、私有文件内容、本地绝对路径和不希望公开的项目名。不要上传 `~/.cli-bridge/account.json`、`sync_buf.txt`、`context_tokens.json`、`notifications.json` 或其他登录/运行状态文件。

## Development Setup

平台：**仅 macOS**（Apple Terminal + launchd）；Windows 不支持，Linux 未验证。

需要：

- Node.js `>= 22.13.0`（建议 24）
- Bun `>= 1.0.0`（测试与源码运行）
- Claude Code（建议最新稳定版）
- 至少一个通道：`wechat-setup`、`wecom-setup` 或 `telegram-setup`

从源码安装：

```bash
git clone https://github.com/piaomiaoguying/claude-code-wechat-bridge.git
cd claude-code-wechat-bridge
npm install
npm run build
npm install -g .
```

开发时可直接运行：

```bash
npm run daemon -- --adapter claude --cwd <dir>
npm run claude:start
```

## Project Areas

- `src/bridge/bridge-adapters.claude.ts`：Claude Code 适配器、PTY、Hook 事件、提交确认、提问、会话标题。
- `src/bridge/claude-hooks.ts`：Hook payload、transcript 读取、注入提示匹配、提问上下文。
- `src/bridge/user-input-messages.ts`：提问消息格式化（含上下文块）。
- `src/daemon`：daemon、slot、窗口模式、标题缓存、重启恢复。
- `src/companion`：可见 CLI companion、endpoint、daemon 委托。
- `src/channels`：微信、企业微信、Telegram 通道。
- `scripts/restart-with-restore.mjs`、`scripts/restore-restart-plan.mjs`：macOS restart/restore（非跨平台）。

## Coding Guidelines

- 保持现有 TypeScript 风格与 i18n：用户可见字符串走 `src/i18n/messages-*.ts`，不要在代码里硬编码中英文提示。
- 保留每个源文件头部的 SPDX / AGPL 声明。
- 修改 Claude Code Hook 或 transcript 逻辑时，优先补 `test/bridge/claude-*.test.ts` 的回归用例。
- 不要把内部规划、审计、个人路径、运行时状态或截图提交到仓库。
- 提交前运行：

```bash
npm run lint
npm run typecheck:src
bun test test
npm run build
```

## Commit Messages

使用 Conventional Commit 前缀：`feat:`、`fix:`、`refactor:`、`docs:`、`test:`、`build:`、`chore:`。主题用祈使句，描述用户可见行为，例如：

```text
fix: 识别 Claude 粘贴块并避免重复投递
feat: 提问消息附带 transcript 上下文
docs: 更新 Claude Code 特化分支说明
```

## Pull Requests

PR 描述建议包含：

- 问题背景与用户可见行为变化；
- 影响的 Claude Code 路径（Hook、PTY、提问、重启、通道等）；
- 兼容性、数据目录或重启影响；
- 已运行的测试命令；
- 如修改了微信消息、审批、提问或重启恢复，附关键日志片段（脱敏）。

一个 PR 尽量只解决一个清晰问题。

## Runtime State and Privacy

默认运行数据目录是 `~/.cli-bridge`，包含登录凭据、微信同步状态、上下文 token、日志、workspace 状态和附件缓存。不要提交这些文件。

公开 fork 必须从**干净历史**发布：不要直接推送本地历史，因为其中可能包含内部文档、个人路径和个人邮箱。发布前请扫描：

- `/Users/<name>`、`C:\Users\<name>`、公司内部路径；
- 手机号、微信/企业微信 ID、token、webhook URL；
- 真实聊天截图、个人邮箱、内部项目名。

保留 `LICENSE.txt` 与上游版权声明。本分支以 AGPL-3.0-or-later 发布；对外提供服务时也必须提供完整对应源码。

## Release Notes and Publishing

本分支从源码安装，**不发布 npm 包**；上游的 `cli-wechat-bridge` / `cli-chat-bridge` 是另一个项目。维护者发布 GitHub Release 时，请在 `docs/fork-changes.md` 或单独的 release notes 中记录用户可见变化，不要修改上游历史发布说明。
