# Claude Code WeChat Bridge

> A **Claude Code-only fork** of [CLI-WeChat-Bridge](https://github.com/UNLINEARITY/CLI-WeChat-Bridge). Only the Claude Code agent path is maintained. The upstream Codex / OpenCode / Pi adapters remain in the source tree for historical reasons, but they are unsupported and not guaranteed to work. The channel layer keeps WeChat, WeCom, and Telegram.
>
> See [Claude Code specialization and fixes](docs/fork-changes.md) for the complete list of changes, adapted scenarios, and fixes (Chinese).

**Keep Claude Code in your native terminal; use WeChat as its remote entry point.**

You still run native Claude Code locally with your own launch flags. WeChat, WeCom, or Telegram provides remote input, approvals, questions, status, and result delivery. This project is not a hosted bot and does not replace your primary work surface.

## Scope

| Item | This fork |
| --- | --- |
| Agent CLI | **Claude Code only** (interactive PTY + hooks) |
| Platform | **macOS only** (Apple Terminal + launchd); **Windows is not supported**; Linux is unverified and unsupported |
| Channels | WeChat iLink, WeCom smart bot, Telegram Bot API |
| Verified on | macOS 14+, Apple Terminal, launchd daemon, Node.js 24, Claude Code 2.1.332 |
| Unsupported | Codex, OpenCode, Pi; upstream adapters may be removed at any time |
| Install | Build from this GitHub repository; this fork does not publish an npm package |

## Documentation

- [Claude Code specialization and fixes](docs/fork-changes.md) (Chinese): scenarios, new behavior, root causes, fixes, and limits.
- [Progressive bridge modes](docs/bridge-modes_EN.md): L0 single window, L2 multiple windows in one directory, L3 multiple directories.
- [Architecture](docs/architecture.md) (Chinese): PTY + hooks, submit confirmation, question context, restart/restore.
- [Configuration](docs/configuration.md) (Chinese): data directory, language, upload limits, locked-screen questions, debug switches.
- [Troubleshooting](docs/troubleshooting.md) (Chinese): context tokens, networking, endpoints, false warnings, restart/restore.
- [Development](docs/development.md) (Chinese): source workflow, tests, build, restart/restore.
- [Upstream project](https://github.com/UNLINEARITY/CLI-WeChat-Bridge): base project and copyright.

## 1. What does this project solve?

This project fits workflows where:

- Most of your work happens in a local terminal.
- You want to keep using native Claude Code sessions.
- You want to send requests and receive output and status through WeChat, WeCom, or Telegram while away from your computer.

Local Claude Code remains the primary workspace:

- Its native interface and behavior remain available.
- **WeChat, WeCom, or Telegram is the remote entry point** into that local session.
- Session consistency, thread state, and approvals stay centered on the **local session**.

### Progressive bridge modes

The bridge starts as a clean single bridge: with one Claude Code window, replies carry no labels and the chat shows only single-window commands. It then grows with the windows you open on your computer: another Claude Code window in the same directory leads to L2 several windows of one CLI, and a window in another directory leads to L3 several directories; upgrades never step back down. See [Progressive bridge modes](docs/bridge-modes_EN.md) for each level's diagram, commands, and rules.

```mermaid
stateDiagram-v2
    direction LR
    state "L0 single bridge" as L0
    state "L2 several windows of one CLI" as L2
    state "L3 several directories" as L3
    [*] --> L0: first window
    L0 --> L2: another Claude Code window in the same directory
    L0 --> L3: another directory
    L2 --> L3: another directory
```

## 2. Quick start

### 1. Requirements

- [Node.js](https://nodejs.org/en/download) `>= 22.13.0` (the official LTS release is recommended).
- [Claude Code](https://code.claude.com/docs/en/overview) installed and kept up to date.
- The bridge uses standalone CLI executables available in `PATH`. It does not discover private executables bundled inside desktop applications.
- Prepare a messaging channel: use `wechat-setup` for personal WeChat, `wecom-setup` for WeCom, or `telegram-setup` for Telegram.

### 2. Install from source

This fork is not published to npm. The upstream `cli-wechat-bridge` / `cli-chat-bridge` npm packages are a different project; do not mix them.

```bash
git clone https://github.com/piaomiaoguying/claude-code-wechat-bridge.git
cd claude-code-wechat-bridge
npm install
npm run build
npm install -g .
```

`npm install -g .` installs the `wechat-*`, `wecom-*`, and `telegram-*` entry points. Use `npm link` if you prefer not to install globally. To update, run `git pull`, `npm install`, `npm run build`, then restart the daemon and visible Claude Code windows (see [Development](docs/development.md#重启恢复macos-launchd)).

Requirements:

- Node.js `>= 22.13.0` (24 recommended)
- [Claude Code](https://code.claude.com/docs/en/overview) installed and kept up to date
- macOS Xcode Command Line Tools (`xcode-select --install`); see [Troubleshooting](docs/troubleshooting.md) for node-pty and npm `allow-scripts`. Windows is not supported; Linux is unverified
- At least one channel: `wechat-setup`, `wecom-setup`, or `telegram-setup`

### 3. Configure your preferred channels

#### 3.1 WeChat login

After global installation, run:

```bash
wechat-setup
```

The QR code defaults to `small` mode. If the smaller QR characters render incorrectly, run:

```bash
wechat-setup --qr-mode normal
```

This selects the normal QR code mode.

The login flow:

1. Requests a WeChat login QR code.
2. Prints the QR code in your terminal.
3. Waits for you to scan it and confirm in WeChat.
4. Saves the credentials locally.

<p align="center">
  <img src="docs/images/image-0.png" alt="WeChat login QR code" width="85%">
</p>

After login, the bridge clears old sync cursors and context tokens to avoid carrying stale state into the new login. See [data directories, state files, and migration](docs/troubleshooting.md#数据目录与状态文件) (Chinese).

The four direct WeChat launchers also prompt for QR login in the foreground on first use or when the login expires.

#### 3.2 WeCom setup

WeCom uses the official smart-bot persistent connection and does not need a public callback URL:

1. In the WeCom client, create an API-mode bot under **Workbench → Smart Bot** (工作台 → 智能机器人), select the persistent connection option (使用长连接), and obtain the Bot ID and Secret.
2. Run `wecom-setup` and enter the Bot ID and Secret.
3. In a private chat with the bot, send the `/pair <code>` shown in your terminal to pair the operator.

<p align="center">
  <img src="docs/images/image-11.png" alt="WeCom configuration" width="85%">
</p>

#### 3.3 Telegram setup

Telegram uses official [Bot API long polling](https://core.telegram.org/bots/api#getupdates), so no public callback URL is required. Your computer must be able to reach `api.telegram.org`. See the [source build instructions](docs/development.md#源码更新) (Chinese).

1. Open [@BotFather](https://t.me/BotFather) in Telegram, send `/newbot`, and follow the prompts to create a bot and obtain its Bot Token ([official instructions](https://core.telegram.org/bots/tutorial#obtain-your-bot-token)).
2. Run `telegram-setup` in your local terminal and enter the Bot Token.
3. Open a private chat with your new bot, click **Start**, and send `/pair <six-digit-code>` using the code shown in the terminal within 10 minutes. Use the Telegram account that will control the CLI.
4. When the terminal prints `Telegram operator pairing completed.`, setup is complete. Credentials and operator identity are saved in `~/.cli-bridge/telegram/account.json` and reused on subsequent launches.
5. Enter your project directory and run `telegram-daemon --adapter claude` or `telegram-claude`. Then send a task in the bot's private chat.

```bash
telegram-setup          # Configure the bot and pair its operator
telegram-setup --check  # Check the configured Bot Token
```

Run only one bridge or daemon per Bot Token at a time. Before pairing again with `telegram-setup`, stop any bridge already using that bot.

### 4. Send a sync message from WeChat first (WeChat only)

After starting the bridge, send a message to the bot in WeChat, such as `hello`, a task, or any short text. This gives the bridge a fresh WeChat `context_token` so local terminal input, final replies, and approvals can be sent back reliably.

If you start with local terminal input after a cold start or a long idle period, Claude Code may still process it, but the reply to WeChat can fail because the old `context_token` has expired. You may see a local reply without a WeChat reply. Sending a fresh message from WeChat restores context for subsequent two-way synchronization.

### 5. Launch Claude Code directly

Enter the project directory you want to work in:

```bash
cd D:\work\your-project
```

Choose a launcher:

| Local Claude Code | WeChat command | WeCom command | Telegram command |
| --- | --- | --- | --- |
| Claude Code | `wechat-claude` | `wecom-claude` | `telegram-claude` |


A direct launcher runs Claude Code in the current terminal and connects it to the bridge:

- Without a running daemon, it starts an ephemeral daemon in the background, and the bridge begins as an [L0 single bridge](docs/bridge-modes_EN.md#l0-single-bridge); the ephemeral daemon exits once all its windows close.
- With a running daemon, it joins it and the bridge grows by the [progressive bridge modes](docs/bridge-modes_EN.md): another Claude Code window in the same directory leads to L2, and another directory to L3.
- Claude Code reopens the most recent session in the directory by default. Use `-new` (same as `--session-start-mode new`) for a clean session, or append a session ID (`wechat-claude 1a1ec452-6ed8-462b-a3c9-b50c81a023f7`, also accepted as `--resume <id>`) to open that conversation directly.

### 6. Persistent daemon mode

To keep the messaging connection online and manage several Claude Code windows, start a daemon in your project directory:

```bash
cd D:\work\your-project
wechat-daemon
```

WeCom uses the same daemon workflow:

```bash
wecom-daemon --adapter claude
```

For Telegram, use `telegram-daemon --adapter claude`.

Send `/claude` in the connected channel to start or switch Claude Code:

| Command | Behavior |
| --- | --- |
| `/claude [prompt]` | Start or switch to Claude Code; if a prompt is included, forward it immediately after switching |

After starting the daemon, you can start or switch Claude Code from the messaging channel. When Claude Code has no visible window, the daemon opens one or reuses an existing one.

Daemon behavior:

- The bridge grows with the windows you open (see [Progressive bridge modes](docs/bridge-modes_EN.md)): with one Claude Code window it is a clean single bridge, and the channel shows only single-window commands.
- One daemon can manage several working directories: running `wechat-claude` in another directory runs Claude Code in that terminal and adds the directory to the running daemon. Send `/cd` in the channel to list every live window as one numbered list (naming the only one; with none it starts Claude Code in the startup directory); several windows are listed by directory with session titles, and can be switched by number or directory name. A window that pushes a reply, approval, or question becomes current. `/close` closes the current window and `/close <number>` closes one from the list; other sessions in the same directory keep running, and closing the current window moves to the most recently used remaining one. Tabs in integrated terminals (Trae, VS Code, and so on) may need to be closed by hand.
- A single bridge sends output unlabeled; several Claude Code windows in one directory are labeled like `[claude-1]` and `[claude-2]`, and windows across directories like `[directory]` or `[directory/window]`.
- Startup takes over and cleans up legacy standalone-bridge state, stale locks, and old endpoints.
- It opens a new visible terminal in the directory of the current window when Claude Code is not already available, or in its startup directory while no window is open; `/open` and `/open new` open a new clean window in the startup directory (even when it already has windows), while `/open here` opens one in the selected window's directory.
- Send `/daemon-stop` in the connected channel to stop the daemon.

#### Progressive modes

Quick reference below; see [Progressive bridge modes](docs/bridge-modes_EN.md) for the diagram, commands, and upgrade rules of each level.

| Mode | When it starts | Switching from the channel |
| --- | --- | --- |
| L0 single bridge | The first window | Not needed |
| L2 several Claude Code windows | Another Claude Code window in the same directory (run `wechat-claude` again), or `/open` | `/1`, `/2`; `/open` opens a clean window in the default workspace and `/open here` in the current directory |
| L3 several directories | Claude Code in another directory | `/cd` for directories, `/1`, `/2` for windows of one directory |

You can also select the initial CLI when starting it:

```bash
wechat-daemon --adapter claude
wechat-daemon --adapter claude --profile work
```

When a daemon for the channel is already running, direct launchers in any directory join it: Claude Code runs in the current terminal and the daemon registers the window by the progressive modes, keeping the daemon and other windows running.

## 3. Claude Code support

> Claude Code is the only supported agent CLI in this fork. All `wechat-*` / `wecom-*` / `telegram-*` launchers start or reuse Claude Code; other adapters in the source tree are upstream legacy and unsupported.

File transfer is supported in both directions: local files can be sent to WeChat, WeCom, or Telegram, and those channels can send images and files to local Claude Code (the model must be able to process them).

<p align="center">
  <img src="docs/images/image-8.png" alt="File transfer" width="85%">
</p>

Incoming images and ordinary files are saved locally and their paths are appended to the prompt:

- The bridge does not OCR images or extract PDF / DOCX text automatically; Claude Code reads the local path when needed.
- Telegram attachments are stored under `~/.cli-bridge/telegram/inbound-attachments/`; see [Troubleshooting](docs/troubleshooting.md#数据目录与状态文件) for the other channels.

Fork-specific behavior on the Claude Code path:

- **Question context**: before an AskUserQuestion is pushed, the bridge reads the most recent assistant output before the question from the transcript and prepends it (up to 2,000 characters).
- **Double submit confirmation**: recognizes Claude Code's `<pasted_content>` paste wrapper and falls back to the transcript when the hook does not match, avoiding false "not received" warnings and duplicate delivery.
- **Restart/restore**: restores exact sessions per window; `--restart-companions` reloads companion code; full restarts clear saved sessions of closed windows.
- **Locked-screen questions**: switches to hook-based answering while the screen is locked.

See [Claude Code specialization and fixes](docs/fork-changes.md) (Chinese) for details.

This fork is verified on macOS only; Windows and Linux examples are not provided.

## 4. Terminal commands

Run commands from the target project directory. `wechat-*` selects personal WeChat, `wecom-*` selects WeCom, and `telegram-*` selects Telegram. All three start Claude Code and share the same options.

### 4.1 Global entry points

| Purpose | WeChat | WeCom | Telegram | Notes |
| --- | --- | --- | --- | --- |
| Login / pairing | `wechat-setup` | `wecom-setup` | `telegram-setup` | WeChat uses QR login; WeCom takes a Bot ID and Secret; Telegram takes a Bot Token. WeCom and Telegram require `/pair` |
| Persistent daemon | `wechat-daemon` | `wecom-daemon` | `telegram-daemon` | Keep a channel connection alive and manage multiple Claude Code windows in the current directory |
| Claude Code | `wechat-claude` | `wecom-claude` | `telegram-claude` | Start or reuse a visible Claude Code terminal |

### 4.2 Persistent daemon

| Option | Purpose | Example |
| --- | --- | --- |
| `--cwd <path>` | Bind the daemon's home workspace (the default for remote opens and `/open`) | `wechat-daemon --cwd D:\work\my-project` |
| `--adapter <claude>` | Select Claude Code | `wechat-daemon --adapter claude` |
| `--profile <name-or-path>` | Pass a profile to Claude Code | `wechat-daemon --adapter claude --profile work` |
| `--no-open` | Create a runtime slot without opening a visible Claude Code | `wechat-daemon --no-open` |
| `--doctor` | Check Node.js, Claude Code, locks, endpoints, and daemon state | `wechat-daemon --doctor` |
| `--help`, `-h` | Print daemon usage | `wechat-daemon --help` |

WeCom and Telegram daemons accept the same options, for example `wecom-daemon --adapter claude --profile work` or `telegram-daemon --adapter claude --profile work`. Launchers in other directories join the same daemon. The daemon's startup directory is its home: while no window is open, Claude Code opened from the chat starts there; afterwards `/claude` uses the directory of the current window. `/open` and `/open new` are the exception: they always open a new clean window in the home directory, even when it already has windows. See the [channel commands](#5-channel-commands) below.

### 4.3 Direct Claude Code launchers

| Entry point | WeChat | WeCom | Telegram | Default session policy |
| --- | --- | --- | --- | --- |
| Claude Code | `wechat-claude` | `wecom-claude` | `telegram-claude` | Resume the latest session in the directory |

Shared options:

| Option | Purpose | Example |
| --- | --- | --- |
| `--cwd <path>` | Set the runtime and visible Claude Code working directory | `wechat-claude --cwd D:\work\my-project` |
| `--profile <name-or-path>` | Pass a profile to the internal runtime | `wechat-claude --profile work` |
| `--timeout-ms <ms>` | How long to wait for the background daemon to start, default `15000` ms; it waits at least 20 seconds | `wechat-claude --timeout-ms 30000` |
| `--session-start-mode <restore / latest / new>` | Explicitly restore a session, open the latest one, or create a new one | `wechat-claude --session-start-mode restore` |
| `-new` | Shorthand for `--session-start-mode new`: start a clean session | `wechat-claude -new` |
| `--resume <session-id>`, or a bare session ID | Open a specific Claude session in the current directory; the session must belong to it, and `--cwd` may point at it | `wechat-claude 1a1ec452-6ed8-462b-a3c9-b50c81a023f7` |
| `--doctor` | Check Claude Code and the workspace without starting it | `wechat-claude --doctor` |
| `--help`, `-h` | Print the launcher's usage | `wechat-claude --help` |
| Other arguments | Forward to the visible Claude Code | `wechat-claude --dangerously-skip-permissions` |

`--dangerously-skip-permissions` is forwarded to Claude Code. These options affect the visible Claude Code without overriding internal runtime settings or channel credentials. Change the command prefix to `wecom-` or `telegram-` for the other channels.

### 4.4 Updates

This fork is installed from source and is not upgraded through the upstream npm package:

```bash
cd claude-code-wechat-bridge
git pull
npm install
npm run build
npm install -g .
```

Restart the daemon and visible Claude Code windows after upgrading so both the daemon and companions load the new code. To keep sessions, follow [restart/restore](docs/development.md#重启恢复macos-launchd) and add `--restart-companions` when companion code changed.

`wechat-check-update` / `wecom-check-update` / `telegram-check-update` still query the upstream npm package; treat the result as reference only. `--doctor` checks Claude Code and the current workspace without launching it.

## 5. Channel commands

These commands work with WeChat, WeCom, and Telegram. Ordinary text is sent to the active session. `/claude [prompt]` first starts or switches Claude Code, then forwards the prompt.

### 5.1 Shared controls

| Command | Scope | Behavior |
| --- | --- | --- |
| Ordinary text | Direct launch, daemon | Send to the active session |
| `/claude [prompt]` | Daemon | Start or switch to Claude Code and optionally forward a prompt |
| `/cd`, `/cd <number or directory>` | Daemon (any mode) | List every live window as one numbered list: with one window it names it, with none it starts Claude Code in the daemon's startup directory; several windows are listed by directory with their session titles, and can be switched by number or directory name; a bare directory name lists its windows when it has more than one |
| `/all <prompt>` | Daemon (several windows, several directories) | Send the same prompt to every started window in the current directory; unstarted windows are skipped, and the whole dispatch is canceled if any window is busy |
| `/open`, `/open new`, `/open 1` | Daemon (single bridge, several windows, several directories) | Open a new clean Claude Code window in the daemon's startup directory (the default workspace), even when that directory already has windows; `/open new` and `/open 1` are explicit spellings |
| `/open here`, `/open .` | Daemon (single bridge, several windows, several directories) | Open a new clean Claude Code window in the selected window's directory; falls back to the startup directory when no window is open |
| `/1`, `/2`, … (optional prompt) | Daemon (several windows, several directories) | Switch to that numbered Claude Code window; an optional prompt is forwarded after the switch |
| `/help`, `/help all` | Direct launch, daemon | Show the short help or the complete command list; the full list also names the current Claude Code built-in slash commands. Sending the help-bound emoji twice (for example `[疑问][疑问]`) is the same as `/help all` |
| `/last` (`/last-reply`, `/lastreply`) | Claude Code | Re-send the last reply of the current session; it reads the Claude transcript, so it still works after a daemon restart, and after `/rewind` it returns the reply that is actually last in the restored conversation |
| `/status` | Direct launch, daemon | Show bridge, daemon, and workspace state |
| `/lang`, `/lang zh`, `/lang en` | Direct launch, daemon | View or switch Chinese/English bridge messages; applies immediately and saves the preference. `/language` is an alias |
| `/model`, `/model <number>` | Claude Code | List and switch models for the current session; numbered lists expire after 5 minutes |
| `/plan`, `/plan on`, `/plan off` | Claude Code | Enable plan mode or restore the previous mode |
| `/mode`, `/mode <mode>` | Claude Code | Show or change the session permission mode: `default`, `acceptEdits`, `plan`, `bypassPermissions`, `auto`, `dontAsk` |
| `/context`, `/context on`, `/context off` | Direct launch, daemon | Show the current session's context usage together with its window; `on`/`off` controls whether replies end with the usage, and the choice persists |
| `/rewind`, `/rewind <number>` | Claude Code | List or restore the session's rewind points |
| `/stop` | Direct launch, daemon | Interrupt the current task |
| `/close`, `/close <number>` | Daemon | Close the current window or one from the `/cd` list: end its Claude Code process and close its dedicated terminal tab/window; other sessions in the same directory keep running; use `/stop` first while the window is busy. Closing the current window selects the most recently used remaining one and lists the windows still open |
| `/reset` | Direct launch, daemon | Rebuild the local session |
| `/resume`, `/resume <number or ID prefix>` | Claude Code | List and restore recent sessions in the current directory; numbered lists expire after 5 minutes |
| `/confirm`, `/yes` | Direct launch, daemon | Approve the current pending permission request; when only other terminals or directories have one, reply with a numbered list |
| `/confirm <number>`, `/deny <number>` | Daemon | Resolve the approval with that number in the list |
| `/deny`, `/no` | Direct launch, daemon | Reject the current pending permission request |
| `/deny <reason>`, `/deny <number> <reason>` | Direct launch, daemon | Deny and pass the reason to the model |
| `/always` | Claude Code | Allow the current request and stop asking about similar operations for this session; no settings files change |
| `/abort` | Claude Code | Deny the current request and stop the turn |
| `confirm`, `yes` | Pending approval | Text aliases for `/confirm` |
| `deny`, `no` | Pending approval | Text aliases for `/deny` |
| `/auto`, `/auto on`, `/auto off` | Direct launch, daemon | View, enable, or disable auto-approval for every window; the default returns when the daemon restarts |
| Plain reply, `/answer <answer>` | Pending question | Answer a Claude question; the `/answer` prefix is optional. Several questions arrive one at a time, or answer all at once with `/answer 1=…; 2=…` |
| `/answer`, `/answer #<number> <answer>` | Daemon | List every waiting question, or answer the one with that number |
| `/daemon-stop` | Daemon | Stop the persistent daemon |
| `/pair <code>` | WeCom / Telegram setup | Pair the operator after `wecom-setup` or `telegram-setup` prompts you |

Send `/lang en` in the connected chat for English bridge messages, or `/lang zh` for Chinese. For startup environment-variable precedence, see [interface language](docs/configuration.md#界面语言) (Chinese).

- **Answering questions:** questions arrive with option descriptions, text previews, and the most recent assistant output before the question (up to 2,000 characters); options carry emoji numbers (1️⃣, 2️⃣, …), and the bridge never answers or preselects for you. While one waits, just reply: a number or exact option label selects it, several are separated by commas or spaces (such as `1 3`), a number followed by text (such as `2 not yet`) selects that option with a note, and any other text is your own answer; for Claude's preview questions that text is submitted as a notes-only answer without selecting an option. Questions that allow only options ask you to answer again. Several questions arrive one at a time (marked 1/3) and are submitted together, or answer all at once with `/answer 1=Yes; 2=1,2`. When a visible terminal is open, Claude's own question panel stays on screen and either side can answer; if the keystrokes cannot be confirmed (for example after a Claude UI change), the bridge asks you to answer in the terminal.
- **Approvals:** each `/confirm` or `/deny` resolves only the currently displayed request, then shows the next one and says how many are still waiting; requests resolved in the local terminal are removed remotely too. See [troubleshooting](docs/troubleshooting.md#审批与权限请求) (Chinese) for what is approved automatically; the final reply lists what was approved automatically in that turn.
- **Models and plan mode:** Claude Code's `/model` and `/plan` need the visible Claude Code at an idle native prompt with no pending approval, local draft, or popup; local keyboard input during the operation cancels it. Model lists are bound to the session, Claude Code process, and operator; send `/model` again after changing the session.
- **Web access:** Claude Code allows ordinary web requests by default (`WebFetch(domain:*)`); set `CLI_BRIDGE_STRICT_APPROVAL=1` to turn this off. See [runtime configuration](docs/configuration.md) (Chinese).

See the [communication architecture](docs/architecture.md) (Chinese) for implementation details.

### Typing indicators and reply delivery

Tasks dispatched from WeChat show its native typing indicator, refreshed every 5 seconds until delivery, task failure, Claude Code going idle, or daemon shutdown; it pauses while an approval or question waits for you and resumes once you answer. Tasks started in the local terminal show no indicator. Typing credentials are fetched per recipient from the official WeChat configuration endpoint and refreshed automatically. If fetching fails, typing indicators are silently disabled without affecting messages.

Every final reply ends with a location line headed by `──────────`: `directory/window` plus the title of the session that window follows, and one more line with context usage when `/context on` is set. It is inserted before the attachment block so files stay together with the text. Use it to confirm which window produced the reply.

Long WeChat replies are split to fit iLink's per-message text limit (8,000 characters / 15,000 bytes), breaking at a paragraph, line, or space and never inside a multi-byte character. Replies within the limit still go out as one message. An oversized rejection is no longer mistaken for an expired context token and no longer clears a valid `context_token`; a queued reply that was rejected for its size is skipped during redelivery and recorded in `bridge.log` instead of blocking the queue.

Telegram tasks also keep the native typing indicator active, and long replies are split to fit Telegram's message length limits.

### Daemon IPC for external integrations

`wechat-daemon`, `wecom-daemon`, and `telegram-daemon` expose a local IPC interface with token authentication. External applications such as web panels, scripts, or custom bot frontends can dispatch input using the same rules as chat messages or send through the channel. Busy dispatches are rejected, pending approvals and questions pause dispatch, and input during a local terminal task is queued automatically. Replies retain their conversation target, and rejected or failed input rolls back state. See [development documentation](docs/development.md) (Chinese) for the interface.

### 5.2 Session restoration and local synchronization

| Claude Code | Remote `/resume` | Local synchronization |
| --- | --- | --- |
| Claude Code | Submit an exact `/resume <UUID>` to the current PTY and wait for `SessionEnd(reason=resume)` and target `SessionStart(source=resume)` | Local picker or `/resume` changes produce the same hook sequence; the channel follows the new transcript |

`/resume` operates on recent root sessions in the current directory (in the daemon, the one selected with `/cd`) and waits for the current task to become idle. Resolve active tasks, approvals, or questions first, or use `/stop`. Running Claude background sessions cannot be taken over remotely. Direct-launch defaults are listed in [section 4.3](#43-direct-claude-code-launchers); Claude Code can re-send its last reply with `/last` without switching sessions.

### 5.3 Daemon emoji bindings

Daemon mode maps emoji tokens at the start of a message to commands. All three channels share the configuration, saved in `~/.cli-bridge/emoji-bindings.json`; edits apply immediately.

The Chinese tokens below are literal bindings. Type them as shown, or customize them with `/bind`.

<p align="center">
  <img src="docs/images/image-10.png" alt="Emoji command triggers" width="85%">
</p>

| Emoji token | Default command | Behavior |
| --- | --- | --- |
| `[OK]` | `/confirm` | Approve a permission request |
| `[闭嘴]` | `/stop` | Interrupt the current task |
| `[拥抱]` | `/claude` | Start or switch to Claude Code |
| `[再见]` | `/close` | Close the current window (send `[再见][再见]` to close window 1, and so on) |

| Management command | Behavior |
| --- | --- |
| `/bindings` | Show all bindings |
| `/bind [emoji] /command` | Bind an emoji token, for example `/bind [微笑] /status` |
| `/unbind [emoji]` | Remove a binding, for example `/unbind [微笑]` |

Tokens must appear at the start of the message to trigger a binding. Text after the token is forwarded after the command executes. Matching is case insensitive. Repeating a token normally encodes a 1-based list index, for example two `[OK]` tokens mean `/confirm 1`; when the token is bound to `/open`, it has its own grammar: one copy opens in the startup directory, two copies open in the selected window's directory, and three or more answer with usage instead of becoming a window number.

## 6. Upstream project and license

This project is based on [UNLINEARITY/CLI-WeChat-Bridge](https://github.com/UNLINEARITY/CLI-WeChat-Bridge). Copyright for the upstream code belongs to its original author. The Claude Code specialization and fixes in this fork are maintained by [piaomiaoguying](https://github.com/piaomiaoguying).

- Upstream: <https://github.com/UNLINEARITY/CLI-WeChat-Bridge>
- This fork: <https://github.com/piaomiaoguying/claude-code-wechat-bridge>
- Fork changes: [docs/fork-changes.md](docs/fork-changes.md) (Chinese)
- Upstream release history: <https://github.com/UNLINEARITY/CLI-WeChat-Bridge/releases> (historical, not current for this fork)

### License

This project is licensed under **AGPL-3.0-or-later** (see [LICENSE.txt](LICENSE.txt)).

- Personal use, study, and research are free.
- Modified versions and derivative works must be released under AGPL-3.0-or-later with copyright notices and SPDX headers preserved.
- Offering a network service based on this project also requires providing the complete corresponding source to users (AGPL section 13).
- For commercial licensing of the upstream code, contact the upstream author; this fork grants no additional commercial license.

Main dependencies: `@wecom/aibot-node-sdk`, `@modelcontextprotocol/sdk`, `node-pty` (macOS), `qrcode-terminal`; runtime and tooling: Node.js, TypeScript, Bun, ESLint.
