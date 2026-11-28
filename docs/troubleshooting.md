# 问题排查

本文记录 CLI Chat Bridge 的常见问题、已知限制和排查入口，包括状态文件、网络发送、会话同步、审批行为以及微信、企业微信与 Telegram 通道。

## 数据目录与状态文件

默认运行数据目录是：

```text
~/.cli-bridge
```

如果设置了 `CLI_BRIDGE_DATA_DIR`，状态文件和日志会写入对应目录。运行时环境变量的完整说明见 [运行配置](configuration.md)。

未设置自定义数据目录时，登录凭据默认写入：

```text
~/.cli-bridge/account.json
```

登录成功后会清理旧的 `sync_buf.txt` 和 `context_tokens.json`，避免旧会话状态污染新的登录状态。

从旧版本升级时，bridge 会自动从旧的 `~/.claude/channels/wechat` 迁移数据到 `~/.cli-bridge`，包括登录凭据、同步游标、上下文 token、工作区状态和已接收附件；已有的新目录文件不会被覆盖，旧目录也会原样保留。旧运行锁不会迁移，旧 `bridge.log` 会保存为 `legacy-bridge.log`，避免覆盖新的运行日志。

主要文件如下：

| 路径 | 作用 |
| --- | --- |
| `account.json` | 微信凭据 |
| `wecom/account.json` | 企业微信 Bot 凭据与操作者配对信息 |
| `telegram/account.json` | Telegram Bot Token、操作者 user ID 与私聊 chat ID |
| `sync_buf.txt` | iLink 增量同步游标 |
| `context_tokens.json` | 微信上下文 token 缓存 |
| `bridge.log` | bridge、daemon、适配器与各信道发送失败日志 |
| `bridge.lock.json` | 已移除的独立 bridge 遗留运行锁，仅用于升级清理 |
| `daemon-endpoint.json` | 当前通道 daemon 的本地 IPC endpoint |
| `restart-plan.json` | `scripts/restart-with-restore.mjs` 记录的重启恢复计划；超过 5 分钟不再生效 |
| `daemon-restarting.json` | 已批准的重启进行期间写入，阻止启动器另起临时 daemon；超过 180 秒不再生效 |
| `notifications.json` | 可选的钉钉告警 webhook、关键词与冷却时间 |
| `language.json` | `/lang` 保存的界面语言偏好 |
| `emoji-bindings.json` | 操作者自定义的表情到命令绑定 |
| `context-settings.json` | `/context on/off` 的持久化设置 |
| `inbound-attachments/<date>/` | 微信入站图片和普通文件的本地保存目录 |
| `wecom/inbound-attachments/<date>/` | 企业微信入站媒体的本地保存目录 |
| `telegram/inbound-attachments/<date>/` | Telegram 入站图片、文件、视频与音频的本地保存目录 |
| `inbound-message-claims/` | 跨进程的入站消息去重记录 |
| `workspaces/<workspace-key>/slot-session-claude.json` | 该窗口最近跟随的会话；编号实例使用 `slot-session-claude-<n>.json` |
| `workspaces/<workspace-key>/bridge-state.json` | 旧版本的当前工作区状态；仍作为会话恢复的回退来源 |
| `workspaces/<workspace-key>/claude-companion-endpoint.json` | daemon 模式下的 companion endpoint；编号实例带 `-<n>` |

如果微信没有收到回复，优先确认 `bridge.log` 中是否出现 `wechat_send_failed`、`UND_ERR_CONNECT_TIMEOUT`、`context_token`、`endpoint`、`final_reply` 或 adapter 相关错误。

## Claude Code 提交确认与误报

### 微信提示“这条消息多次重试仍未被 Claude 接收”

先看消息是否其实已经送达：如果 Claude 已经回答、或终端里已经出现这条消息，这通常是确认链路的误报，不是消息丢失。

- Claude Code 2.x 会把多行粘贴包成 `<pasted_content id="…">…</pasted_content>`；桥接会在比对前剥掉包装。
- Hook 没有命中时，桥接会再读 transcript，确认注入后是否出现了这条用户消息；找到就判定已送达，不再重投或告警。
- 如果仍在误报，先确认窗口跑的是最新 companion：`--restart-companions` 之外的重启会保留旧 companion，代码改动不会生效。

重复收到同一条消息、或同一任务被处理多次，通常是旧版本在确认失败后自动重投导致的；升级并执行一次带 `--restart-companions` 的重启即可。

### 提问消息没有带前文

提问消息应包含 `此前的输出：` + 提问前最近一段助手文本（最多 2000 字符），只在第一条问题前出现。若没有：

- 确认 daemon 与 companion 都是最新构建；
- 该窗口如果是重启后保留了旧 companion，使用 `node scripts/restart-with-restore.mjs --restart-companions`；
- transcript 里确实没有“最后一条用户消息之后的助手文本”时（例如提问是回合的第一步），不会凭空补前文。

### 重启后多恢复了一个已关闭的窗口

旧版恢复脚本在开第二个同目录窗口时，会同时让 daemon 开窗、又启动一个 `wechat-claude --session-start-mode restore`；落败的启动器会拿到下一个实例号，并按该实例残留的 `slot-session-claude-<n>.json` 恢复一个已经关闭的会话。

当前版本已经：

- 让 daemon 直接打开额外 Terminal 窗口，启动器只作兜底并带 `--resume <计划会话>`；
- 全量重启时清理超出计划窗口数的 `slot-session-*` 存档；
- 按 session ID 校验恢复结果，而不是只信实例号。

如果仍出现，检查 `/tmp/restore-restart-plan.log` 中的 `openInTerminal` / `window restored` 记录，以及 `~/.cli-bridge/workspaces/<workspace-key>/slot-session-claude-<n>.json` 是否残留了已关闭窗口的映射。

### 重启后恢复摘要没有会话标题

恢复摘要由 daemon 在最后一个窗口连上后发送；标题查询可能早于 companion 的会话恢复完成。当前版本会：

- 使用 companion 写入的 `state.sessionTitle` 作为缓存回退；
- 在发送摘要前最多等待 6 秒并重试，且等待仍在启动的窗口。

若仍缺标题，查看 `bridge.log` 的 `session_titles_refresh` / `session_title_failed`，确认对应 session 是否在 Claude 的 resume 列表中；标题读取失败只影响显示，不影响窗口和会话恢复。

### 重启后修复没有生效

`restart-with-restore` 默认保留存活的 companion，让它重连新的 daemon。daemon 换了代码，窗口里的 companion 仍是旧进程。凡是改了 Claude 适配器、Hook、提问、标题等 companion 代码，重启时必须加：

```bash
node scripts/restart-with-restore.mjs --restart-companions
```

只改 daemon 代码时可不加；不确定时一律加上。

## Telegram 配对或消息收发异常

- 运行 `telegram-setup --check` 校验已配置的 Bot Token；401 表示 token 被拒绝，需要核对 BotFather 提供的值并重新配对。
- 配对必须在机器人私聊内发送终端显示的 `/pair <code>`，有效期为 10 分钟；后续使用同一 Telegram 账号发送任务。
- 409 冲突通常来自同一 Bot Token 被其他 bridge、daemon 或程序轮询占用。配对和日常运行也不能同时轮询；先停止旧程序再重试。
- 如果这个机器人曾配置 webhook，需先通过官方 [`deleteWebhook`](https://core.telegram.org/bots/api#deletewebhook) 移除，再使用本项目的长轮询。
- 网络异常时确认启动 bridge 的 Node.js 进程能访问 `api.telegram.org`；手机 Telegram 可以连接，不代表本地 Node.js 的代理配置已生效。
- 没有收到最终回复时，检查 `bridge.log` 的 `final_reply`、`telegram_send_started`、`telegram_send_completed`、`telegram_send_failed` 和 `telegram_forward_failed`。升级前独立 bridge 误走微信端口的错误 `WeChat channel cannot send to telegram` 已在 1.2.3 修复；升级后重启 bridge 或重新 attach，使运行进程加载新代码。

## `wechat-*` / `wecom-*` / `telegram-*` 提示找不到 bridge

通常原因是：

- 可见 Claude Code 与内部 runtime 不在同一个工作目录；
- 当前工作区 endpoint 文件来自旧进程或已经失效。

请在目标项目目录重新运行对应通道的直接命令。直接命令会自动复用同目录同通道 daemon，或在没有 daemon 时重建内部 runtime 和可见 CLI。

## 全局命令不存在

本分支从源码安装，不使用上游 npm 包。请在仓库目录执行：

```bash
npm install
npm run build
npm install -g .
```

如果命令仍不存在，请检查 npm 全局 bin 目录是否已加入 `PATH`。使用源码仓库提供全局命令的方式见 [开发说明](development.md#全局命令开发验证)。

## npm 阻止安装脚本（macOS / 较新 npm）

如果全局安装看似完成，但出现类似警告：

```text
npm warn install-scripts cli-wechat-bridge@<installed-version> ... blocked because ... allowScripts
npm warn install-scripts node-pty@1.1.0 ... blocked because ... allowScripts
```

说明 npm 没有运行 bridge 的 `postinstall`，也没有运行 `node-pty` 的原生模块安装脚本。安装命令可能仍以成功状态退出，但 Claude Code 等依赖 PTY 的路径可能无法正常工作，macOS 上的 `spawn-helper` 执行权限修复也不会生效。

请执行干净重装，并在同一条安装命令中同时指定包名和允许的脚本包：

```bash
npm uninstall -g cli-wechat-bridge
cd <repo>
rm -rf node_modules
npm install --allow-scripts=cli-wechat-bridge,node-pty
npm run build
npm install -g .
```

如果希望后续升级继续使用该信任配置，可以写入用户级 npm 配置，再正常安装：

```bash
npm config set allow-scripts=cli-wechat-bridge,node-pty --location=user
npm install --allow-scripts=cli-wechat-bridge,node-pty
npm run build
npm install -g .
```

不要省略包名。以下命令是错误的：

```bash
npm install -g --allow-scripts=cli-wechat-bridge,node-pty
```

没有 `cli-wechat-bridge@latest` 时，npm 会尝试把当前目录作为待安装项目，并读取当前目录的 `package.json`；在用户主目录执行时通常会报：

```text
ENOENT: no such file or directory, open '/home/<user>/package.json'
```

重装完成后运行：

```bash
wechat-daemon --doctor
```

确认 `node-pty` 显示为已加载，再重新启动 daemon 和可见 CLI。

## PTY 不可用 / 回退模式

启动 bridge 后如果看到以下警告：

```text
[警告] PTY 不可用 — 已切换到回退模式（TERM=dumb）。
```

说明 `node-pty` 原生模块未能加载，bridge 已自动切换到 `child_process` 回退模式。

**注意**：Claude Code 通过 PTY 交互模式工作，在回退模式下可能无法正常桥接。

### 修复方法

本分支只支持 macOS；Windows 不支持，Linux 未验证。macOS 上通常是缺少编译工具或 node-pty 原生模块未重建：

```bash
xcode-select --install
cd <repo>
rm -rf node_modules
npm install
npm run build
npm install -g .
# 或只重建原生模块
npm rebuild node-pty
```

### 验证修复
### 验证修复

运行以下命令确认 node-pty 可正常加载：

```bash
node -e "require('node-pty'); console.log('node-pty OK')"
```

或使用内置环境检查：

```bash
wechat-daemon --doctor
```

如果输出 `node-pty: ✓ loaded`，重启 bridge 即可使用完整 PTY 模式。

### spawn-helper 缺少执行权限（macOS）

即使 `node-pty` 能正常加载（`--doctor` 显示 `node-pty: ✓ loaded`），PTY 仍可能起不来。典型症状是 Claude 适配器报：

```text
Error: Input must be provided either through stdin or as a prompt argument when using --print
```

或 bridge 日志中出现 `posix_spawnp failed`。原因是 node-pty 发布包里的 `spawn-helper` 预编译二进制权限为 `0644`（缺少执行位），`posix_spawnp` 无法 exec，导致 PTY 启动失败并回退到非 PTY 模式，而 Claude 适配器在该模式下会进入 `--print` 非交互模式并报错。

本项目的 `postinstall` 脚本会在安装后自动为 `spawn-helper` 补上执行位。如果仍遇到该问题（例如使用了 `--ignore-scripts` 安装），可手动修复：

```bash
PKG="$(npm root -g)/cli-wechat-bridge/node_modules/node-pty"
chmod +x "$PKG/prebuilds/darwin-arm64/spawn-helper" \
         "$PKG/prebuilds/darwin-x64/spawn-helper" 2>/dev/null
```

修复后重启 bridge 即可恢复完整 PTY 模式。

## 微信上提示没有 context token

通常表示当前联系人还没有建立可用的 iLink 上下文。启动 bridge 后，先由 owner 账号向 Bot 发送一条普通微信消息，一般即可建立上下文。

如果冷启动或长时间闲置后直接从本地终端先发消息，Claude Code 可能已经完成任务，但微信出站发送会因为旧 `context_token` 失效而失败。此时先从微信侧发一条新消息，再继续后续任务。

当前版本会把因 context token 缺失或过期而未能发送的文本暂存到当前工作区的 `pending-wechat-messages.json`，下一条成功收到的微信消息刷新 token 后自动按顺序补发。若 bridge 在补发前退出，重启同一工作区的 bridge 或 daemon 后仍会继续尝试。

## 微信回复发不出去，日志连续出现 `ret=-2 prepare failed`

iLink 对超长文本和失效的 `context_token` 返回同一个错误码，所以先看长度：日志里的 `wechat_send_rejected_oversized` 表示服务器仅因请求体过大而拒收，`wechat_context_token_stale` 才是上下文过期。

- `wechat_send_rejected_oversized`：对话上下文仍然有效，`context_token` 不会被清除，后续消息照常发送。超过 8,000 字符 / 15,000 字节的回复由发送层自动分段；若这条是在旧版本里积累的待发消息，补发时会以 `wechat_pending_dropped` 跳过，不再阻塞队列。
- `wechat_context_token_stale`：从微信侧发一条新消息即可刷新，随后队列自动按顺序补发。

## `wechat_send_failed` 或 `UND_ERR_CONNECT_TIMEOUT`

如果 Claude Code 已经完成任务，但微信仍没有收到回复，请检查：

```text
~/.cli-bridge/bridge.log
```

日志中出现 `wechat_send_failed`、`UND_ERR_CONNECT_TIMEOUT` 或 `ilinkai.weixin.qq.com:443` 时，通常是 bridge 到 iLink 的出站网络或代理问题，而不是 Claude Code 没有完成任务。

请确认当前终端是否继承：

```text
HTTP_PROXY
HTTPS_PROXY
ALL_PROXY
NO_PROXY
NODE_USE_ENV_PROXY=1 (Node.js 24+)
```

建议保留：

```text
NO_PROXY=127.0.0.1,localhost,::1
```

这样本地 daemon / companion IPC 不会被代理转发。

提示：Node.js 的内置 `fetch` 默认**不读取**代理环境变量。如果你的网络必须经代理才能访问 `ilinkai.weixin.qq.com`，Node.js 24 及以上请设置 `NODE_USE_ENV_PROXY=1` 后重启桥接；Node.js 22.13 不使用 `NODE_OPTIONS=--use-env-proxy`，应升级 Node.js 或为运行环境提供可用的直连网络。`--doctor` 的"微信服务可达性"一项会在检测到该情况时给出提示。

## 启动器被拒绝，或远程命令提示"当前模式下不可用"

桥接按打开的窗口渐进升级（见[渐进桥接模式](bridge-modes.md)），以下提示都是模式规则，不是故障：

1. **`The <通道> bridge is running several windows of one CLI type ...`**：桥接处于同类型多实例模式，开启目录已经开了多个 Claude Code 窗口。需要区分具体窗口时使用 `/1`、`/2`；在其他目录打开窗口会升级为多目录模式。
2. **`/all`、`/1` 提示不可用**：`/all` 只在有多个窗口时开放，`/1`、`/2` 只在同一目录开了多个 Claude Code 窗口时开放。`/cd` 在任何模式都可用：只开了一个窗口时它直接说明是哪个，一个都没有时在开启目录启动 Claude Code。`/open` 在 daemon 的开启目录、`/open here` 在当前窗口目录新开一个干净会话窗口；目标目录已有窗口时也再开一个。
3. **回复突然带上了 `[claude-1]`、`[目录/2]` 前缀**：桥接已升级，前缀用于区分回复来自哪个窗口。模式只升不降；关闭多余窗口不会去掉前缀，退出临时 daemon（关闭全部窗口）后下次重新从单桥接开始。

`/status` 的"模式"一行显示当前模式；`bridge.log` 中的 `bridge_mode_upgraded`、`window_refused`、`launcher_refused` 记录每次升级与拒绝的原因。

## 消息发出去桥接没反应（环境看起来一切正常）

按以下顺序排查，这些都是"部分用户正常、部分用户不可用"的高频根因：

1. **Claude Code 靠环境变量认证**（如 `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN`）：请确保这些变量在启动桥接的同一终端会话中可见。
2. **中文用户名 / 非 UTF-8 环境**：旧版本在部分非 UTF-8 终端下会出现 hook 路径乱码；本分支只支持 macOS，请使用 UTF-8 终端并升级到最新版本。
3. **系统时钟偏差**：桥接会忽略启动前的积压消息，本机时钟偏差过大会把新消息误判为积压。新版本在发生忽略时会主动向微信发送提示，`--doctor` 的"系统时钟"一项会显示与服务器的偏差。
4. **多个进程在抢同一账号的消息**：残留的 `wechat-daemon`/bridge 进程、或在 Claude Code 中同时配置了 wechat MCP server 时，消息会被另一个进程先取走。运行 `--doctor` 查看守护进程与桥接锁状态，关掉多余进程。
5. **同一账号在另一台机器重新扫码登录**：旧机器的会话会失效（`errcode=-14 session timeout`），需要重新运行 `wechat-setup`。

## `Claude 仍在运行...`

该提示只应在当前确实存在活动任务时出现。

如果偶发出现：

1. 先确认本地 `wechat-claude` 是否真的仍在执行任务；
2. 必要时在对应远程通道发送 `/stop`；
3. 检查 `~/.cli-bridge/bridge.log` 和当前工作区的 `bridge-state.json`。

## 本地 `/resume` 后远程通道不同步

请优先重新运行对应的 `wechat-claude` 或 `wecom-claude` 直接命令，确保内部 runtime 与可见 Claude Code 来自同一安装版本。

微信和企业微信侧的 `/resume` 只列出当前目录（daemon 中为 `/cd` 选中的目录）内的最近 Claude Code 会话，也包括在该目录的子目录中工作的会话；切换前需要当前窗口处于 idle，且没有待审批或待回答请求。

恢复时向当前 PTY 提交精确的 `/resume <UUID>`，等待 `SessionEnd(reason=resume)` 和目标 `SessionStart(source=resume)`。任何一步失败时，bridge 保留原会话，不提交新的 shared session。

部分设备可能存在第一次本地输入不同步到微信的情况，可以先从对应远程通道发送一条普通消息来建立上下文。

## 审批与权限请求

bridge 只处理 Claude Code 自己发起的权限请求：Claude Code 以完全权限或免审批模式运行时不会询问，bridge 也不会另加审批。bridge 也不改写 Claude Code 的审批与沙箱设置。以下情况转发到远程通道确认，其余自动放行（包括普通联网）：

- 删除、提权、关机、强制重置或丢弃改动等危险命令；
- `git push`、`npm publish`、`docker push`、`gh release`、`gh pr merge`、部署类命令以及 `ssh`/`scp` 等对外操作；
- 写入工作区以外的文件，或访问工作区以外的目录；
- MCP 工具调用、Claude Code 的计划确认以及无法识别的权限类型。

MCP 工具审批会转发到远程通道；MCP 服务器要求填写的表单、打开的链接或设备验证只能在本地终端完成，远程通道会收到提示。

转发到远程通道的审批消息会列出该请求支持的回复：`/confirm`、`/deny` 之外，`/deny <理由>` 拒绝并把理由交给模型，`/always` 本会话内允许同类操作（只作用于当前会话，不写配置文件），`/abort` 拒绝并停止本轮。

本轮自动放行的操作按类别计数，附在最终回复末尾一行，例如"本轮自动放行：2 条命令、1 个文件修改"。

在远程通道发送 `/auto off` 可临时关闭自动放行（每个权限请求都转发确认），`/auto on` 重新开启，`/auto` 查看当前状态；开关作用于所有窗口，daemon 重启后恢复默认。默认值由环境变量 `CLI_BRIDGE_STRICT_APPROVAL=1` 决定（设置后默认关闭）。`/auto off` 不会撤销已启动的 Claude Code 窗口里的 `WebFetch(domain:*)` 联网放行规则，该规则只在启动时按环境变量决定。较早版本的 Claude Code 窗口不支持热切换，需要重启窗口。

Claude Code 会在 bridge 能识别的审批请求上同步到微信或企业微信侧处理。少数 Claude Code 自己弹出的本地 TUI 安全确认，如果没有暴露给 bridge，仍可能需要在本地终端处理。

如果普通查找、读目录、读文件等低风险命令频繁要求本地终端审批，请保留 `bridge.log` 和对应终端输出后提交 issue。

## 企业微信连接与附件发送

`wecom-setup --check` 可以验证已保存的 Bot ID、Secret 和配对用户。企业微信规定每个智能机器人同时只能保持一个有效长连接；如果日志出现 `connected by another process` 或 `event.disconnected_event`，请关闭使用同一 Bot ID 的其他 `wecom-daemon`、bridge 或 OpenClaw 插件实例，再重新启动。

企业微信附件下载地址只有五分钟有效，因此 bridge 会在收到消息时立即下载并解密。下载失败、超时或超过 `WECOM_MAX_INBOUND_*_MB` 限制时，CLI prompt 中会出现明确的附件不可用说明。

官方 `@wecom/aibot-node-sdk@1.0.7` 的大文件分片上传存在已公开的延迟 ACK 问题。当前实现会逐个发送附件，失败时向企业微信返回文件名和错误类型，不会静默丢失，也不会修改 SDK 私有字段。待官方发布修复版本后再升级依赖。

企业微信智能机器人当前只支持内部单聊和内部群聊，不支持外部群或客户群。主动消息只能发送到已经与机器人发生过交互的会话。

## `/last` 没有返回内容

`/last` 只支持 Claude Code，它读取当前窗口所跟随会话的 transcript 尾部（最后 1 MiB），重发最后一条助手回复，并附上与正常回复相同的位置尾部。以下情况会得到提示而不是内容：

- 当前窗口不是 Claude Code；
- 还没有打开任何窗口；
- 会话里没有可识别的最终回复，或 transcript 文件已被删除。

`/last` 不依赖 daemon 内存，daemon 重启后仍可从 transcript 读取；如果没有返回预期内容，检查 `bridge.log` 的 `last_reply:` 一行，它会记录 adapter、transcript 路径和是否找到回复。

## 重启 daemon 后恢复窗口

`scripts/restart-with-restore.mjs` 是当前 macOS 部署（LaunchAgent）使用的重启辅助脚本。它先读取 daemon 状态，列出每个窗口的任务、审批、问题与终端类型；确认后记录 `restart-plan.json`、写入 `daemon-restarting.json`，再通过 `launchctl kickstart -k` 重启服务。重启后的 daemon 会接管计划中的窗口，恢复脚本等待新 daemon 就绪后按目录和 CLI 重新打开窗口，并把原先正在聊天的窗口放到最后恢复。

```bash
node scripts/restart-with-restore.mjs                  # 恢复全部窗口
node scripts/restart-with-restore.mjs --only '/path'   # 只恢复指定目录（可重复）
node scripts/restart-with-restore.mjs --only '/path' --only-instance 2
node scripts/restart-with-restore.mjs --no-restore     # 只重启，不恢复其他窗口
```

恢复日志写入 `/tmp/restore-restart-plan.log`。脚本依赖 `launchctl` 和 `python3`，并按终端类型分流：Trae 集成终端通过 AppleScript 打开新终端标签，其他终端由 daemon 打开 Terminal 窗口；无法自动恢复的集成终端会保留给操作者手动处理。本分支不支持 Windows；Linux 未验证。没有 LaunchAgent 的 macOS 环境请手动重启并在各目录运行 `<channel>-claude --session-start-mode restore`。

重启会中断所有正在运行的任务和等待中的审批/问题；执行前应在 `/status` 和 `bridge.log` 中确认没有忙碌窗口，并先向操作者确认要恢复哪些窗口。

## 钉钉告警

在 `~/.cli-bridge/notifications.json` 中配置 `dingtalkWebhook` 后，微信 `context_token` 失效、回复只能进入待发队列时，daemon 会向钉钉自定义机器人发送一条文本告警。`dingtalkKeyword` 默认 `桥接告警`，必须与机器人的关键词安全设置一致；`dingtalkCooldownSeconds` 默认 `0`，即每次失败都告警。告警是尽力而为的旁路，发送失败只写 `bridge.log`，不会阻塞或改变微信发送链路。

## 已知限制

- 一个 daemon 可以管理多个工作目录：在其他目录运行直接启动命令会加入已运行的 daemon，远程通道用 `/cd` 查看全部窗口并按编号或 `目录/CLI` 切换（只写目录名时，该目录有多个窗口会列出它们让你选）；只能切换到本机已打开的窗口，不能从远程通道打开新目录。
- 微信和企业微信入站图片、文件及视频会保存为本地路径并转发给 CLI；bridge 本身不做 OCR，也不自动抽取 PDF / DOCX 正文。
- 同一数据目录同一时间只运行一个 daemon；同目录启动器会优先委托已有 daemon。不同通道（微信 / 企业微信 / Telegram）共用数据目录时，也不能同时运行各自的 daemon。
