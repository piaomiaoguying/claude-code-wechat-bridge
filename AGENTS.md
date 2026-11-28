# Repository Guidelines

## Project Mental Model
This repository is a **macOS-only, Claude Code-only fork** of [CLI-WeChat-Bridge](https://github.com/UNLINEARITY/CLI-WeChat-Bridge). Only the Claude Code agent path is maintained. The upstream Codex / OpenCode / Pi adapters still exist in `src/bridge/bridge-adapters.*.ts` and the matching `bin/*.mjs` wrappers for historical reasons, but they are **unsupported**: do not add features for them, do not treat their tests as a quality gate, and do not describe them as supported in user-facing docs.

Platform scope: **macOS only**. Windows is not supported; Linux is unverified and unsupported. Do not add Windows/Linux compatibility claims or make the macOS restart helpers look cross-platform. The supported environment is Apple Terminal + launchd on macOS.

The supported shape is:
- `wechat-daemon` / `wecom-daemon` / `telegram-daemon`: resident services that own one channel connection and manage Claude Code windows across workspaces.
- `wechat-claude` / `wecom-claude` / `telegram-claude`: direct launchers. They join a running daemon, or start an ephemeral daemon whose slots follow their windows and exit after the last window closes.
- Progressive bridge modes (`src/daemon/bridge-mode.ts`): L0 single window, L2 several Claude Code windows in the home directory, L3 several directories. L1 (multiple CLI types) is upstream legacy and out of scope.

Runtime data lives under `~/.cli-bridge` by default; set `CLI_BRIDGE_DATA_DIR` to override it. Legacy data is copy-migrated from `~/.claude/channels/wechat` and `CLAUDE_WECHAT_CHANNEL_DATA_DIR` only as a migration source.

## Mandatory Owner Workflow (Hard Rules)
These rules override anything else in this file, including agent defaults.

1. **No git writes without explicit approval.** Never commit, push, tag, or publish unless the owner approves that specific action in this session. Prepare the change, summarize it, and ask.
2. **No double-log writes without explicit instruction.** Never write `log.md` or `git-log.md` unless the owner asks for that entry.
3. **Internal documents are local-only in distribution.** Planning, audit, research, and local-ops notes must never be pushed to a public repository, published, or packaged. This includes `BRIDGE-SETUP-LOCAL.md`, `BRIDGE-OPS-EXPLORATION.md`, `docs/claude-busy-input-queue-feasibility.md`, `docs/turn-routing-hardening-plan.md`, `docs/cli-compatibility-and-routing-audit.md`, and `docs/channel-agnostic-orchestration-plan.md` if present. Do not add them to `package.json` `files` or to a public release branch.
4. **No retroactive history edits.** Never rewrite published commits, tags, or release docs without direct instruction. A public fork must use a clean history rather than publishing local history that contains internal notes.
5. **Preserve license headers.** This repository is AGPL-3.0-or-later. Keep every source file's SPDX copyright header intact; new source files must carry the same header. Any distributed modification or network service must release the complete corresponding source under AGPL-3.0-or-later.
6. **Restarting the bridge requires owner confirmation.** Never run `launchctl kickstart`, kill the daemon, or restart the bridge without explicit approval in this session. Before asking, inspect live daemon state and report busy windows (active turn, approval, question, or recent output). After approval, confirm which sessions to restore.
   - Full restart with session restore: `node scripts/restart-with-restore.mjs`.
   - Restart selected windows: `--only <cwd>` and optionally `--only-instance <n>`.
   - **After companion code changes**, add `--restart-companions`; otherwise surviving companions reconnect with their old code and the fix appears not to work.
   - Never restart or restore silently.

## Project Structure
- `src/wechat`: WeChat iLink setup, channel config, long polling, send/receive, inbound media, stale context-token handling, DingTalk alerting, transport logs.
- `src/channels/wechat`, `src/channels/wecom`, `src/channels/telegram`: channel-specific ports, transports, setup/pairing, message conversion, reply formatting.
- `src/channels/local`: credential-free loopback channel for tests.
- `src/channels/channel-registry.ts`: builds each channel's credentials, transport, driver, and outbound port; orchestration stays channel-neutral.
- `src/core`: channel-neutral orchestration (turn ownership, event forwarding, control commands, inbound claims, outbound dispatcher, pending-message store, text utilities).
- `src/bridge`: adapter selection and shared support. Claude Code behavior lives in `bridge-adapters.claude.ts`; hook payload parsing, transcript helpers, injected-prompt matching, and question context live in `claude-hooks.ts`; question formatting lives in `user-input-messages.ts`.
- `src/companion`: visible CLI companions, endpoint files, daemon delegation, local companion proxy.
- `src/daemon`: the single bridge engine — `wechat-daemon.ts`, `slot-manager.ts`, `bridge-mode.ts`, `inbound-router.ts`, `control-commands.ts`, `slot-event-forwarder.ts`, `visible-client-launcher.ts`, `daemon-ipc-server.ts`, `slot-session-store.ts`, `session-titles.ts`, `typing-tracker.ts`, `emoji-bindings.ts`, `context-settings.ts`, `restart-plan.ts`, `daemon-cleanup.ts`.
- `src/runtime`: daemon slot runtime creation and local client endpoint types.
- `src/i18n`, `src/commands`, `src/utils`, `src/types`: localized strings, command helpers, update checks, ambient types.
- `bin/*.mjs`: CLI wrappers. The Claude Code, daemon, setup, and update wrappers are supported; `wechat-codex` / `wechat-opencode` / `wechat-pi` and their `wecom-*`/`telegram-*` twins are upstream legacy.
- `scripts`: build/test helpers and the macOS-only restart helpers (`restart-with-restore.mjs`, `restore-restart-plan.mjs`).
- `test`: mirrors runtime areas. Claude Code tests are the required gate.

## Claude Code Invariants
Claude Code has no persistent server API. The adapter uses an interactive PTY for input and a loopback TCP hook server for lifecycle events. Keep these invariants when changing code.

### Hook surface
| Hook | Purpose |
| --- | --- |
| `SessionStart` | session ID and transcript path |
| `UserPromptSubmit` | distinguish injected prompts from local input |
| `PermissionRequest` | remote approval |
| `PreToolUse` / `PostToolUse` / `PostToolUseFailure` | AskUserQuestion forwarding; release approvals resolved locally |
| `Notification` (`permission_prompt`) | fallback when auto-approval fails |
| `Stop` / `StopFailure` | final reply / failure |
| `PreCompact` / `PostCompact` | compaction; also clears `/compact` submit retries |

### Injected prompt confirmation
Claude Code 2.x reports a multi-line bracketed paste as a `<pasted_content id="…">…</pasted_content>` block. The bridge injects plain text, so exact comparison fails unless the wrapper is stripped.

- `findInjectedClaudePromptIndex` compares after unwrapping `<pasted_content>` and `<command-name>`.
- `recoverUnconfirmedRemoteInput` must check the transcript before re-sending: `readClaudeTranscriptPromptsSince` + `matchesInjectedClaudePrompt`. A prompt written at/after injection is proof of delivery; clear the pending input and do not resend or warn.
- Never "fix" a confirmation failure by simply pressing Enter more times or re-typing: that duplicates the user's message.

### Question context
`AskUserQuestion` carries only the question, not the assistant narration before it. Claude's terminal output is not streamed to WeChat, so the transcript is the source:

- `readClaudeTranscriptLastAssistantText` returns the newest assistant text after the newest real user prompt, ignoring `<task-notification>` / `<system-reminder>` rows.
- `handleClaudeUserInputRequest` stores it in `UserInputRequest.contextText`.
- `formatUserInputQuestionMessage` prepends `此前的输出：` + context (max 2,000 chars) + a separator, only for the first question of a multi-question request.

### Sessions, titles, and restore
- `state.sessionTitle` is set by `resolveLatestSession` / `announceRestoredSession`; `SlotManager.sessionTitleOf` prefers the title cache and falls back to this state value. Clear it when switching to a different session.
- The restore summary must wait for titles: `refreshSessionTitlesForAnnouncement` retries missing titles (including windows still starting) for a bounded time before `announceRestore` sends.
- Restore must use the exact saved session ID (`--resume <id>`), never a generic `--session-start-mode restore` on a newly allocated instance.
- Full restarts clear `slot-session-<adapter>-<n>.json` files above the planned window count; a closed window must not be resurrected by a stray launcher.
- Extra Terminal windows are opened by the daemon (`ensure_slot` with `openVisible: true`); the `openInTerminal` launcher is a fallback only.

### Question channels and lock screen
- `CLI_BRIDGE_CLAUDE_QUESTIONS=native` (default): the hook is released immediately, Claude draws its own panel, WeChat answers are injected as keystrokes.
- `CLI_BRIDGE_CLAUDE_QUESTIONS=hook`: the bridge holds the hook and writes answers through `updatedInput`.
- `CLI_BRIDGE_LOCKED_SCREEN_QUESTIONS=auto` (default): use hook answering while the macOS screen is locked; `hook` / `native` force a channel. The channel is chosen when the question arrives.
- Native panel keystroke control must verify labels, selection state, and the review page. If any check fails, abandon injection and ask the operator to answer in the terminal; never submit unverified keystrokes.

## Runtime State And Files
Default state under `~/.cli-bridge`:
- `account.json`, `sync_buf.txt`, `context_tokens.json`: WeChat login and sync state.
- `wecom/account.json`, `telegram/account.json`: WeCom / Telegram credentials and paired operator.
- `bridge.log`: combined daemon/companion log (trimmed when it exceeds 5 MiB).
- `daemon-endpoint.json`: daemon IPC endpoint.
- `restart-plan.json`: windows and sessions recorded for an approved restart; trusted for 5 minutes.
- `daemon-restarting.json`: restart lock; trusted for 180 seconds.
- `notifications.json`: optional DingTalk webhook alert for stale WeChat context tokens.
- `language.json`, `emoji-bindings.json`, `context-settings.json`: persisted user preferences.
- `workspaces/<workspace-key>/slot-session-claude.json` and `slot-session-claude-<n>.json`: session each window followed; used by explicit restore.
- `workspaces/<workspace-key>/claude-companion-endpoint.json` and `claude-<n>-companion-endpoint.json`: companion endpoints.
- `inbound-attachments/<date>/`, `wecom/inbound-attachments/`, `telegram/inbound-attachments/`: downloaded media.
- `inbound-message-claims/`: cross-process inbound deduplication.

Never commit credentials, runtime state, logs, `dist/`, `node_modules/`, local planning docs, or personal paths.

## Build, Test, And Development
```bash
npm install
npm run build
npm run lint
npm run typecheck:src
bun test test
```
`npm run build` cleans and regenerates `dist/`. CI runs on macOS only. The daemon and companions run from `dist/`; after companion changes, rebuild and restart with `--restart-companions`. Typecheck must stay clean. If the legacy Codex visible-thread proxy tests fail with the `bun` WebSocket `unexpected-response` limitation in your environment, treat that as an environment issue, not a Claude Code regression; the public snapshot excludes that legacy test.

Source-mode commands:
```bash
npm run daemon -- --adapter claude --cwd <dir>
npm run claude:start
```
See `docs/development.md` for E2E and restart details.

## Daemon And Restart Behavior
- One daemon manages slots keyed by workspace, adapter, and instance number. `/cd` lists live windows, `/1` `/2` switch by number, `/open` opens in the home directory, `/open here` in the selected window's directory, `/close` closes one window and moves selection to the most recently used remaining window.
- A final reply, approval, or question pushed by a window makes that window current for the next chat message.
- Restart flow (`scripts/restart-with-restore.mjs`): read status, write `restart-plan.json`, seed per-window session files, optionally stop companions (`--restart-companions`), start `restore-restart-plan.mjs` in its own session, `launchctl kickstart -k`.
- The restore helper waits for the new daemon, opens other windows first, restores the active window last, and reselects the exact session.
- `restore-restart-plan.mjs` must not open a second launcher while the daemon is already opening the planned window; use `openExtraViaDaemon` and verify by session ID.
- On full restarts, remove saved sessions for instances above the planned count. `--only` / `--only-instance` are subsets and must not clear other windows' saved sessions.
- Restart logs: `/tmp/restore-restart-plan.log`, `~/.cli-bridge/bridge.log`.

## Channel And Transport Notes
- WeChat replies are segmented to the iLink text limit; oversized replies are distinguished from stale context-token failures.
- `sendmessage ret=-2` means a stale WeChat context token. Preserve targeted cache clearing and the guidance to send a fresh WeChat message; do not clear a valid token on unrelated send failures.
- When the context is stale, `notifyWechatContextStale` may post a best-effort DingTalk alert from `notifications.json`; it must never block or change the send path.
- Inbound WeChat images/files are saved under `~/.cli-bridge/inbound-attachments/<date>/` and their paths are appended to the prompt. The bridge does not OCR or parse documents.
- Emoji bindings route a leading emoji to a command; repeated emoji normally encode a 1-based list index. `/open` has its own grammar (one copy home, two copies current directory, three or more usage).
- Proxy variables are not bridge-specific; keep `NO_PROXY=127.0.0.1,localhost,::1` so daemon/companion traffic stays direct.

## Public Release And Privacy
- This fork is macOS-only; do not claim Windows or Linux support in the public README, site, or release notes.
- A public fork must be published from a **clean history** (orphan branch or fresh repository), not from local history that contains internal docs, personal paths, or the owner's personal email.
- Use a GitHub noreply identity for public commits unless the owner explicitly chooses otherwise.
- Before publishing, scan tracked files and assets for `/Users/<name>`, company-internal paths, phone numbers, WeChat IDs, tokens, webhook URLs, screenshots of real chats, and personal email addresses.
- Keep `LICENSE.txt` and upstream attribution. Add a fork notice that the project is Claude Code-only and based on UNLINEARITY/CLI-WeChat-Bridge.
- Do not publish `BRIDGE-SETUP-LOCAL.md`, `BRIDGE-OPS-EXPLORATION.md`, `docs/claude-busy-input-queue-feasibility.md`, internal audits/plans, the marketing `site/`, or upstream release history unless the owner explicitly asks.

## Commit And PR Guidance
All commits require explicit owner approval. Use Conventional Commit prefixes (`feat:`, `fix:`, `docs:`, `test:`, `build:`, `chore:`). Subjects should be imperative and behavior-focused. Before committing, inspect `git status --short --ignored`; never stage runtime state, logs, `dist/`, `node_modules/`, personal paths, or internal notes.

## Troubleshooting For Agents
Inspect real state before changing code:
- `~/.cli-bridge/bridge.log` for daemon/companion events, `session_titles_refresh`, `session_title_failed`, `claude_warning_notice`, `slot_close`, `selection_restored`.
- `~/.cli-bridge/daemon-endpoint.json` for daemon ownership.
- `~/.cli-bridge/workspaces/<workspace-key>/slot-session-claude*.json` for window-to-session mapping.
- `/tmp/restore-restart-plan.log` for per-window restore decisions.
- `~/.cli-bridge/restart-plan.json` (5-minute window) for the recorded plan.

Common failure questions: did the adapter emit `final_reply`; was the turn WeChat-owned; did the hook payload match after unwrapping; did the transcript contain the injected prompt; did the daemon/companion load the new build; did a restore reuse a stale slot-session file?

Prefer surgical fixes with focused tests. Do not rewrite adapter flow, transport state, or release docs unless the owner asks for a larger redesign.
