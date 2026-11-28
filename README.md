# Claude Code WeChat Bridge

> 本仓库是 [CLI-WeChat-Bridge](https://github.com/UNLINEARITY/CLI-WeChat-Bridge) 的 **Claude Code 特化分支**，只维护 Claude Code 一条 Agent 链路。上游源码中的 Codex / OpenCode / Pi 适配器不在支持范围，也不承诺兼容；通道层保留微信、企业微信与 Telegram。
>
> 本分支相对上游的完整改动、适配场景与问题修复见 [本分支的 Claude Code 特化与优化](docs/fork-changes.md)。

**让本地 Claude Code 继续跑在原生终端里，把微信变成它的远程入口。**

你仍然在本地使用原生 Claude Code 和高级启动参数；微信、企业微信或 Telegram 负责远程输入、审批、提问、状态同步与结果回流。本项目不试图把聊天软件变成新的主工作界面，也不托管模型或会话。

## 支持范围

| 项目 | 约定 |
| --- | --- |
| Agent CLI | **仅 Claude Code**（交互式 PTY + Hook） |
| 平台 | **仅 macOS**（Apple Terminal + launchd）；**Windows 不支持**；Linux 未验证、不承诺 |
| 通道 | 微信 iLink、企业微信智能机器人、Telegram Bot API |
| 已验证环境 | macOS 14+、Apple Terminal、launchd 常驻 daemon、Node.js 24、Claude Code 2.1.332 |
| 不承诺 | Codex、OpenCode、Pi；源码中的上游适配器仅作历史保留，可能随时移除 |
| 安装方式 | 本分支从 GitHub 源码安装，不发布 npm 包；上游 npm 包是另一个项目 |

## 文档导航

- [本分支的 Claude Code 特化与优化](docs/fork-changes.md)：适配场景、新特性、问题根因与修复、已知边界。
- [渐进桥接模式](docs/bridge-modes.md)：从单窗口逐级扩展为同目录多实例、多目录，附架构图。
- [通信架构](docs/architecture.md)：Claude Code 适配器的 PTY + Hook 机制、提交确认、提问上下文与重启恢复。
- [运行配置](docs/configuration.md)：共享数据目录、界面语言、上传限制、锁屏提问与调试开关。
- [问题排查](docs/troubleshooting.md)：上下文 token、网络、本地 endpoint、误报、重启恢复等常见问题。
- [开发说明](docs/development.md)：源码运行、测试、构建、重启恢复与发布流程。
- [上游项目](https://github.com/UNLINEARITY/CLI-WeChat-Bridge)：本项目的基础与版权归属。

## 一、这个项目解决什么问题？

本项目适合这样的使用场景：

- 你的主工作流仍在本地终端中进行；
- 你希望继续使用原生 Claude Code，而不是迁移到网页或托管机器人；
- 你希望离开电脑后，仍能通过微信、企业微信或 Telegram 向本地会话发送请求，并接收必要输出和状态更新。

本项目不试图把微信、企业微信或 Telegram 变成新的主工作界面。它的定位是：

- 本地 Claude Code 仍然是主工作界面，并保持原生的使用逻辑；
- **微信、企业微信或 Telegram 是远程入口**，用来接入本地会话；
- 会话一致性、线程状态和审批流仍以**本地会话为中心**。

### 渐进桥接模式

桥接默认是一个干净的单桥接：只开一个 Claude Code 窗口时，回复不带标签，聊天软件里只出现单窗口的命令。之后随你在本机打开的窗口逐级扩展：同一目录再开一个 Claude Code 窗口进入 L2 同类型多实例，在其他目录打开进入 L3 多目录；升级只升不降。每一级的架构图、指令和规则见[渐进桥接模式](docs/bridge-modes.md)。

```mermaid
stateDiagram-v2
    direction LR
    state "L0 单桥接" as L0
    state "L2 同类型多实例" as L2
    state "L3 多目录" as L3
    [*] --> L0: 打开第一个窗口
    L0 --> L2: 同一目录再开一个 Claude Code 窗口
    L0 --> L3: 其他目录
    L2 --> L3: 其他目录
```

## 二、快速开始

### 1. 环境要求

- [Node.js](https://nodejs.org/en/download) `>= 22.13.0`（建议直接安装官网 LTS 版本）
- 已安装 [Claude Code](https://code.claude.com/docs/en/overview)，并尽量保持最新版本
- Bridge 仅调用安装在 `PATH` 中、可直接执行的独立 CLI；不会发现或调用桌面应用内部捆绑的私有可执行文件。
- 已准备一个远程通道：个人微信使用 `wechat-setup`，企业微信使用 `wecom-setup`，Telegram 使用 `telegram-setup`

### 2. 安装（源码）

本分支不发布 npm 包；上游的 `cli-wechat-bridge` / `cli-chat-bridge` npm 包是另一个项目，不要混用。通过 GitHub 源码安装：

```bash
git clone https://github.com/piaomiaoguying/claude-code-wechat-bridge.git
cd claude-code-wechat-bridge
npm install
npm run build
npm install -g .
```

`npm install -g .` 会安装 `wechat-*`、`wecom-*`、`telegram-*` 入口；如果不想全局安装，也可以在仓库目录执行 `npm link`。升级时重新 `git pull`、`npm install`、`npm run build`，再重启 daemon 和可见 Claude Code 窗口（见[开发说明](docs/development.md#重启恢复macos-launchd)）。

环境要求：

- Node.js `>= 22.13.0`（建议 24）
- 已安装 [Claude Code](https://code.claude.com/docs/en/overview)，并尽量保持最新版本
- macOS 需要 Xcode Command Line Tools（`xcode-select --install`）；node-pty 与 npm `allow-scripts` 的处理见[问题排查](docs/troubleshooting.md)。本分支不支持 Windows，Linux 未验证
- 至少一个远程通道：个人微信 `wechat-setup`、企业微信 `wecom-setup`、Telegram `telegram-setup`

### 3. 完成登录（均可配置，看个人喜好）

#### 3.1 微信登录

全局安装后运行：

```bash
wechat-setup
```

二维码默认使用 `small` 模式；如果终端中的小二维码字符渲染异常，可使用

```bash
wechat-setup --qr-mode normal
```

切换为普通模式。

登录流程会：

1. 获取微信登录二维码；
2. 在终端打印二维码；
3. 等待你在微信中扫码并确认；
4. 保存本地登录凭据。

<p align="center">
  <img src="docs/images/image-0.png" alt="微信登录二维码" width="85%">
</p>

登录成功后，程序会清理旧的同步游标和上下文 token，避免旧会话状态污染新的登录状态。数据目录、状态文件和旧版本迁移说明见 [问题排查](docs/troubleshooting.md#数据目录与状态文件)。

首次安装或微信登录过期时，`wechat-claude` 和 `wechat-daemon` 也会在前台提示扫码登录。

#### 3.2 企业微信接入

企业微信使用官方智能机器人长连接，不需要公网回调地址。接入流程如下：

1. 在企业微信客户端的“工作台 → 智能机器人”中创建 API 模式机器人，选择“使用长连接”，取得 Bot ID 和 Secret；
2. 运行 `wecom-setup`，输入 Bot ID 和 Secret；
3. 在企业微信中与机器人单聊，发送终端显示的 `/pair <code>` 完成一次性操作者配对；

<p align="center">
  <img src="docs/images/image-11.png" alt="企业微信配置" width="85%">
</p>

#### 3.3 Telegram 接入

Telegram 使用官方 [Bot API 长轮询](https://core.telegram.org/bots/api#getupdates)，不需要公网回调地址，本机需能访问 `api.telegram.org`。源码安装步骤见[开发说明](docs/development.md#源码更新)。

1. 在 Telegram 中打开 [@BotFather](https://t.me/BotFather)，发送 `/newbot`，按提示创建机器人并取得 Bot Token（[官方创建说明](https://core.telegram.org/bots/tutorial#obtain-your-bot-token)）。
2. 在本地终端运行 `telegram-setup`，输入 Bot Token。
3. 打开新建机器人的私聊，点击 **Start**，在 10 分钟内发送终端显示的 `/pair <六位配对码>`。配对必须使用你之后操控 Claude Code 的 Telegram 账号。
4. 终端显示 `Telegram operator pairing completed.` 即完成；凭据和操作者身份保存到 `~/.cli-bridge/telegram/account.json`，下次启动会自动使用。
5. 进入目标项目目录，运行 `telegram-daemon --adapter claude` 或 `telegram-claude`，然后在机器人私聊中发送任务。

```bash
telegram-setup          # 创建本地配置并完成操作者配对
telegram-setup --check  # 检查已配置的 Bot Token 是否有效
```

同一个 Bot Token 同时只运行一个 bridge／daemon；重新运行 `telegram-setup` 配对前，先停止正在使用这个机器人的桥接进程。

### 4. 先从微信发一条同步消息（仅微信）

启动 bridge 后，建议先在微信里向 Bot 发送一条消息，例如 `hello`、你要执行的任务，或任意一句话。这样 bridge 能拿到最新的微信会话 `context_token`，之后本地终端中的输入、最终回复和审批提示才能稳定同步回微信。

如果冷启动或长时间闲置后直接从本地终端先发消息，bridge 通常仍会捕获这条本地输入并交给 Claude Code 处理（本地输入不单独推送，会与这一轮的回答一起发回微信），但回发到微信时可能因为旧的 `context_token` 失效而失败。表现是：本地已经有回复，微信暂时收不到；等你先从微信发来一条消息后，后续双向同步就能恢复正常。

### 5. 直接启动本地 CLI

先进入需要操作的项目目录：

```bash
cd D:\work\your-project
```

然后选择对应通道的启动命令：

| 使用的本地 CLI | 微信启动命令 | 企业微信启动命令 | Telegram 启动命令 |
| --- | --- | --- | --- |
| Claude Code | `wechat-claude` | `wecom-claude` | `telegram-claude` |

直接启动命令在当前终端运行 Claude Code，并把它接入桥接：

- 没有运行中的 daemon 时，会在后台拉起一个临时 daemon，桥接从 [L0 单桥接](docs/bridge-modes.md#l0-单桥接)开始；所有窗口关闭后临时 daemon 自动退出；
- 已有 daemon 时直接加入它，并按[渐进桥接模式](docs/bridge-modes.md)升级：同一目录再开一个 Claude Code 窗口进入 L2，在其他目录运行进入 L3；
- Claude Code 默认恢复该目录最近的会话；需要干净会话时使用 `-new`（等同于 `--session-start-mode new`）；想直接打开指定会话时，把会话 ID 附在命令后面（`wechat-claude 1a1ec452-6ed8-462b-a3c9-b50c81a023f7`，也可写成 `--resume <id>`）。

### 6. 常驻 daemon 模式（支持多窗口）

如果你希望远程通道连接长期保持在线，并管理多个 Claude Code 窗口，可以在项目目录启动统一 daemon：

```bash
cd D:\work\your-project
wechat-daemon
```

企业微信使用同样的 daemon 工作流：

```bash
wecom-daemon --adapter claude
```

Telegram 使用 `telegram-daemon --adapter claude`。

启动后，在对应远程通道里发送 `/claude` 即可启动或切换到 Claude Code：

| 指令 | 行为 |
| --- | --- |
| `/claude [prompt]` | 启动或切换到 Claude Code；携带 prompt 时切换后立即转发剩余文本 |

daemon 启动后，后续切换都可以直接从对应远程通道发起；如果 Claude Code 还没有可见窗口，daemon 会自动打开或复用它，不需要再手动运行启动命令。

当前 daemon 行为如下：

- 桥接按打开的窗口渐进升级（见[渐进桥接模式](docs/bridge-modes.md)）：只开一个 Claude Code 窗口时是干净的单桥接，远程通道里只出现单窗口的命令；
- 一个 daemon 可以同时管理多个工作目录：在另一个目录运行 `wechat-claude` 时，Claude Code 在该终端中运行，并把该目录加入已运行的 daemon；在远程通道发送 `/cd` 会列出窗口（只有一个时直接说明是哪个，一个都没有时在开启目录启动 Claude Code），多个窗口时按目录平铺成编号列表（同一目录下的多个会话各占一行），`/cd <编号>` 或 `/cd <目录名>` 切换到具体窗口（该目录有多个窗口时会列出它们让你选）；某个窗口往微信推送回复、审批或问题时，当前窗口会自动跟到那个窗口，你的回复随之落到它那里；`/close` 关闭当前窗口，`/close <编号>` 关闭列表中指定的那个窗口，只结束该会话及其终端，同一目录的其他会话继续运行；关闭当前窗口后会自动切换到最近使用的剩余窗口，集成终端（Trae、VS Code 等）的标签页无法自动关闭时会提示手动处理；
- 单桥接的输出不带标签；同一目录开多个 Claude Code 窗口时带 `[claude-1]`、`[claude-2]` 这类标签；跨多个目录时带 `[目录名]` 或 `[目录名/窗口编号]` 标签；
- 启动时会自动接管并清理旧版本遗留的单 bridge 状态、失效 lock 和旧 endpoint；
- 如果还没有 Claude Code 窗口，daemon 会在当前选中窗口所在的目录自动打开一个新的可见终端；还没有窗口时使用 daemon 的启动目录；`/open`、`/open new` 在 daemon 的启动目录新开一个干净会话窗口（该目录已有窗口时也再开一个），`/open here` 则在当前选中窗口所在的目录新开；
- 可以在对应远程通道里发送 `/daemon-stop` 停止 daemon。

#### 渐进模式

速查表如下，每一级的架构图、可用指令和升级规则见[渐进桥接模式](docs/bridge-modes.md)。

| 模式 | 什么时候进入 | 远程通道里怎么切换 |
| --- | --- | --- |
| L0 单桥接 | 第一个窗口 | 不需要切换 |
| L2 同类型多实例 | 在同一目录再打开一个 Claude Code 窗口（例如再运行一次 `wechat-claude`），或发送 `/open` | `/1`、`/2`；`/open` 在默认工作目录新开一个干净会话，`/open here` 在当前目录新开 |
| L3 多目录 | 在其他目录打开 Claude Code | `/cd` 按编号或目录名直接选窗口，`/1`、`/2` 切换同一目录下的多个窗口 |

也可以在启动时指定初始 CLI：

```bash
wechat-daemon --adapter claude
wechat-daemon --adapter claude --profile work
```

当对应通道的 daemon 已在运行时，任意目录中的直接启动命令都会加入它：Claude Code 在当前终端运行，daemon 按渐进模式登记这个窗口，不会停止 daemon 或关闭其他窗口。

## 三、Claude Code 支持情况

> 本分支唯一支持的 Agent CLI 是 **Claude Code**。`wechat-*` / `wecom-*` / `telegram-*` 入口都启动或复用 Claude Code；源码中其它 adapter 不在支持范围。

支持文件往返：本地文件可以发送到微信、企业微信或 Telegram，这些通道也允许把文件发给本地 Claude Code 解析（模型本身需要具备处理对应文件的能力）。

<p align="center">
  <img src="docs/images/image-8.png" alt="文件传输" width="85%">
</p>

微信、企业微信或 Telegram 发来的图片和普通文件会被接收并保存到本地：

- bridge 会把本地路径追加到转发给 Claude Code 的 prompt 中，模型可按需读取或解析；
- bridge 不自动 OCR 图片，也不自动抽取 PDF / DOCX 正文；需要解析时由本地 Claude Code 按路径完成；
- Telegram 附件保存到 `~/.cli-bridge/telegram/inbound-attachments/`，也支持视频、语音和音频；其他通道的保存位置见[问题排查](docs/troubleshooting.md#数据目录与状态文件)。

本分支在 Claude Code 链路上的额外行为：

- **提问带前文**：AskUserQuestion 推送前，从 transcript 取提问前最近一段助手输出，附在问题消息里（最多 2000 字符）。
- **提交双重确认**：兼容 Claude Code 的 `<pasted_content>` 粘贴块；Hook 未命中时再用 transcript 核对，避免“多次重试仍未被接收”的误报和重复投递。
- **重启恢复**：按窗口精确恢复 session；`--restart-companions` 强制加载新 companion；全量重启会清理已关闭窗口的会话存档，避免多恢复窗口。
- **锁屏提问**：锁屏时自动改用 Hook 回写答案，不再依赖无法操作的原生面板。

完整说明见[本分支的 Claude Code 特化与优化](docs/fork-changes.md)。

本分支只在 macOS 上验证，不提供 Windows / Linux 示例。

## 四、终端侧命令说明

所有命令都在目标项目目录中执行。`wechat-*` 使用个人微信，`wecom-*` 使用企业微信，`telegram-*` 使用 Telegram；三类入口都启动 Claude Code，参数保持一致。

### 4.1 全局入口

| 用途 | 微信 | 企业微信 | Telegram | 说明 |
| --- | --- | --- | --- | --- |
| 登录 / 配对 | `wechat-setup` | `wecom-setup` | `telegram-setup` | 微信扫码登录；企业微信输入 Bot ID、Secret，Telegram 输入 Bot Token，两者均需 `/pair` |
| 常驻 daemon | `wechat-daemon` | `wecom-daemon` | `telegram-daemon` | 在当前目录保持远程连接并管理多个 Claude Code 窗口 |
| Claude Code | `wechat-claude` | `wecom-claude` | `telegram-claude` | 启动或复用 Claude Code 可见终端 |

### 4.2 常驻 daemon

| 参数 | 作用 | 示例 |
| --- | --- | --- |
| `--cwd <path>` | 绑定 daemon 的主目录（远程打开新窗口和 `/open` 的默认目录） | `wechat-daemon --cwd D:\work\my-project` |
| `--adapter <claude>` | 启动后切换到 Claude Code | `wechat-daemon --adapter claude` |
| `--profile <name-or-path>` | 将 profile 传给 Claude Code | `wechat-daemon --adapter claude --profile work` |
| `--no-open` | 创建 runtime slot，但不自动打开可见 Claude Code | `wechat-daemon --no-open` |
| `--doctor` | 检查 Node.js、Claude Code、锁、endpoint 和 daemon 状态 | `wechat-daemon --doctor` |
| `--help`、`-h` | 输出 daemon 用法 | `wechat-daemon --help` |

企业微信和 Telegram daemon 使用相同参数，例如 `wecom-daemon --adapter claude --profile work` 或 `telegram-daemon --adapter claude --profile work`。daemon 的启动目录是它的主目录：还没有窗口时，远程打开的 Claude Code 在主目录中启动；有窗口后使用当前选中窗口所在的目录。具体的远程通道控制指令见[下一章](#五微信--企业微信--telegram-侧支持的指令)。

### 4.3 直接启动 Claude Code

| 启动入口 | 微信 | 企业微信 | Telegram | 默认会话策略 |
| --- | --- | --- | --- | --- |
| Claude Code | `wechat-claude` | `wecom-claude` | `telegram-claude` | 恢复该目录最近的会话 |

通用参数：

| 参数 | 作用 | 示例 |
| --- | --- | --- |
| `--cwd <path>` | 指定 runtime 和可见 Claude Code 的工作目录 | `wechat-claude --cwd D:\work\my-project` |
| `--profile <name-or-path>` | 传给内部 runtime | `wechat-claude --profile work` |
| `--timeout-ms <ms>` | 等待后台 daemon 启动的最长时间，默认 `15000`，实际至少等待 20 秒 | `wechat-claude --timeout-ms 30000` |
| `--session-start-mode <restore / latest / new>` | 显式选择恢复会话、打开最近的会话或新建会话 | `wechat-claude --session-start-mode restore` |
| `-new` | `--session-start-mode new` 的简写，直接新开干净会话 | `wechat-claude -new` |
| `--resume <session-id>`，或直接写会话 ID | 打开当前目录下指定的 Claude 会话；会话必须属于该目录，可与 `--cwd` 一起使用 | `wechat-claude 1a1ec452-6ed8-462b-a3c9-b50c81a023f7` |
| `--doctor` | 检查 Claude Code 和工作区，不启动它 | `wechat-claude --doctor` |
| `--help`、`-h` | 输出当前入口的用法 | `wechat-claude --help` |
| 其他参数 | 继续透传给可见的 Claude Code | `wechat-claude --dangerously-skip-permissions` |

`--dangerously-skip-permissions` 会传给 Claude Code；这些参数只影响本地可见 CLI，不会覆盖内部 runtime 或通道凭据。对应的企业微信或 Telegram 入口只需将命令前缀替换为 `wecom-` 或 `telegram-`。

### 4.4 更新

本分支从源码安装，不使用上游 npm 包升级：

```bash
cd claude-code-wechat-bridge
git pull
npm install
npm run build
npm install -g .
```

升级后重启 daemon 和可见 Claude Code 窗口，让 daemon 与 companion 都加载新代码。需要保留会话时，按[重启恢复](docs/development.md#重启恢复macos-launchd)操作，并在 companion 代码有改动时加 `--restart-companions`。

`wechat-check-update` / `wecom-check-update` / `telegram-check-update` 仍会查询上游 npm 包版本，只作参考，不代表本分支的版本。直接启动命令也支持 `--doctor`，用于检查 Claude Code 和当前工作区而不启动 CLI。

## 五、微信 / 企业微信 / Telegram 侧支持的指令

以下通用指令同时适用于微信、企业微信和 Telegram。普通文本会发送到当前活动会话；`/claude [prompt]` 会先启动或切换 Claude Code，再转发剩余文本。

### 5.1 通用控制指令

| 指令 | 适用范围 | 行为 |
| --- | --- | --- |
| 普通文本 | 直接启动、daemon | 发送到当前活动会话 |
| `/claude [prompt]` | daemon | 启动或切换到 Claude Code；可选 prompt 在切换成功后转发 |
| `/cd`、`/cd <编号或目录名>` | daemon（任意模式） | 列出窗口：只有一个窗口时直接说明，没有窗口时在 daemon 的开启目录启动 Claude Code；多个窗口时平铺成编号列表（同一目录的多个会话分别列出，并附带各自会话的标题），按编号或目录名切换到具体窗口；只写目录名时，该目录有多个窗口会列出它们让你选 |
| `/all <prompt>` | daemon（同类型多实例、多目录模式） | 将同一段提示词同时下发给当前目录全部已启动的窗口；未启动的窗口列为跳过，任一窗口忙碌时整条取消 |
| `/open`、`/open new`、`/open 1` | daemon（单桥接、同类型多实例、多目录模式） | 在 daemon 的开启目录（默认工作目录）新开一个干净的 Claude Code 会话窗口；该目录已有窗口时也再开一个；`/open new` 和 `/open 1` 为显式写法 |
| `/open here`、`/open .` | daemon（单桥接、同类型多实例、多目录模式） | 在当前选中窗口所在的目录新开一个干净的 Claude Code 会话窗口；没有窗口时回退到开启目录 |
| `/1`、`/2` …（可带 prompt） | daemon（同类型多实例、多目录模式） | 切换到对应编号的 Claude Code 窗口；可选 prompt 在切换成功后转发 |
| `/help`、`/help all` | 直接启动、daemon | 查看简要帮助或完整命令清单；完整清单还列出当前 Claude Code 的内置斜杠命令。连续发送两个绑定到 `/help` 的表情（如 `[疑问][疑问]`）等同于 `/help all` |
| `/last`（`/last-reply`、`/lastreply`） | Claude Code | 重新发送当前会话的最后一条回复；读取的是 Claude transcript，daemon 重启后仍可用；`/rewind` 之后返回回退后真正位于末尾的回复 |
| `/status` | 直接启动、daemon | 查看 bridge、daemon 和工作区状态 |
| `/lang`、`/lang zh`、`/lang en` | 直接启动、daemon | 查看或切换中文 / English 桥接提示；立即生效并保存偏好，`/language` 为别名 |
| `/model`、`/model <编号>` | Claude Code | 列出模型并切换当前会话的模型；编号列表 5 分钟内有效 |
| `/plan`、`/plan on`、`/plan off` | Claude Code | 开启计划模式，或恢复进入前的模式 |
| `/mode`、`/mode <模式>` | Claude Code | 查看或切换当前会话的权限模式：`default`、`acceptEdits`、`plan`、`bypassPermissions`、`auto`、`dontAsk` |
| `/context`、`/context on`、`/context off` | 直接启动、daemon | 查看当前会话的上下文占用（同时显示所在窗口）；`on`/`off` 控制每次回复末尾是否附带占用，设置持久化 |
| `/rewind`、`/rewind <编号>` | Claude Code | 列出或恢复到当前会话的 rewind 点 |
| `/stop` | 直接启动、daemon | 中断当前任务 |
| `/close`、`/close <编号>` | daemon | 关闭当前窗口或 `/cd` 列表中的指定窗口：结束该会话的 Claude Code 进程并关闭它独占的终端标签页/窗口；同一目录的其他会话不受影响，正在执行任务时需先 `/stop`；关闭当前窗口后自动切到最近使用的剩余窗口，并列出仍打开的窗口 |
| `/reset` | 直接启动、daemon | 重建当前本地会话 |
| `/resume`、`/resume <编号或 ID 前缀>` | Claude Code | 列出并恢复当前工作目录的最近 session；列表编号 5 分钟内有效 |
| `/confirm`、`/yes` | 直接启动、daemon | 有待审批时批准当前权限请求；当前终端没有而其他终端或目录有时，回复带编号的列表 |
| `/confirm <编号>`、`/deny <编号>` | daemon | 处理列表中对应编号的审批请求 |
| `/deny`、`/no` | 直接启动、daemon | 有待审批时拒绝当前权限请求 |
| `/deny <理由>`、`/deny <编号> <理由>` | 直接启动、daemon | 拒绝并把理由交给模型 |
| `/always` | Claude Code | 允许当前请求，并在本会话内不再询问同类操作；不修改配置文件 |
| `/abort` | Claude Code | 拒绝当前请求并停止本轮任务 |
| `confirm`、`yes` | 有待审批时 | `/confirm` 的文本别名 |
| `deny`、`no` | 有待审批时 | `/deny` 的文本别名 |
| `/auto`、`/auto on`、`/auto off` | 直接启动、daemon | 查看、开启或关闭自动放行；作用于所有窗口，daemon 重启后恢复默认 |
| 直接回复、`/answer <回答>` | 有待回答问题时 | 回答 Claude 的提问，`/answer` 前缀可省略；多题时逐题推送，也可用 `/answer 1=…; 2=…` 一次答完 |
| `/answer`、`/answer #<编号> <回答>` | daemon | 列出所有待回答的问题，或回答列表中对应编号的问题 |
| `/daemon-stop` | daemon | 停止当前常驻 daemon |
| `/pair <code>` | 企业微信、Telegram 配置 | 在 `wecom-setup` 或 `telegram-setup` 提示后完成操作者配对 |

语言切换及启动环境变量的优先级见 [界面语言](docs/configuration.md#界面语言)。

- **回答问题**：提问会转发题目、选项说明、文字预览，以及提问前最近一段助手输出（最多 2000 字符）；选项前带 emoji 数字编号（1️⃣、2️⃣…），bridge 不会替你作答或预选。有问题等待时直接回复即可：数字或选项全名选择对应选项，多选用逗号、顿号或空格分隔（如 `1 3`）；"编号 + 文字"（如 `2 先别部署`）选择该项并附说明；其他文字作为你自己的答案（Claude 的预览型问题会作为备注提交，不选具体选项）。多道题逐题推送（标出 1/3），全部答完一起提交；也可以 `/answer 1=Yes; 2=1,2` 一次答完。Claude 的提问面板在你打开可见终端时会照常显示，终端和微信都能作答；按键作答无法确认时（例如 Claude 改版了界面）会提示你改在终端作答。
- **审批**：每次 `/confirm` 或 `/deny` 只处理当前显示的一项，再提示下一项，消息中注明后面还有几项；本地终端已处理的请求会同步移除。哪些请求自动放行见[问题排查](docs/troubleshooting.md#审批与权限请求)，本轮自动放行的操作会在最终回复末尾列出。
- **模型与计划模式**：Claude Code 的 `/model`、`/plan` 需要可见 Claude Code 停在空闲的原生提示符，且没有待审批、本地草稿或弹窗；操作期间按本地键盘会取消远程控制。模型列表绑定当前会话、Claude Code 进程和操作者，切换会话后请重新发送 `/model`。
- **联网放行**：Claude Code 默认放行常规联网请求（`WebFetch(domain:*)`），设置 `CLI_BRIDGE_STRICT_APPROVAL=1` 可关闭，见[运行配置](docs/configuration.md)。

实现方式见[通信架构](docs/architecture.md)。

### 「正在输入」状态与回复投递

从微信派发任务后，聊天窗口会显示原生的「对方正在输入…」状态，并以 5 秒心跳保持，直到回复送达、任务失败、Claude Code 回到空闲或 daemon 关闭；等待你审批或回答问题时暂停显示，处理后恢复。本地终端发起的任务不显示。typing 凭证按联系人从微信官方配置端点获取并自动刷新，获取失败时整体静默降级，不影响消息收发。

每条最终回复末尾带一行位置信息，以 `──────────` 分隔，内容为 `目录/窗口` 和该窗口所跟随的会话标题；开启 `/context on` 时再附一行上下文占用。附件块之前插入，不会把文件与正文分开。这条尾部信息同时用于确认回复来自哪个窗口。

微信较长的回复按 iLink 单条文本上限（8,000 字符 / 15,000 字节）自动分段投递，优先在段落、换行或空格处断开，不会切断多字节字符。限额内的回复仍作一条完整消息发出。超过上限的失败不再被当成上下文过期，也不会清除有效的 `context_token`；真正因超长被拒的历史消息在补发时会被跳过并记入 `bridge.log`，不会阻塞后面的回复。

Telegram 任务运行期间也会保持原生的「正在输入」提示，较长回复按 Telegram 的消息长度限制自动拆分投递。

### daemon IPC（外部程序接入）

`wechat-daemon`、`wecom-daemon` 与 `telegram-daemon` 在本地开放带 token 认证的 IPC 接口，外部程序（网页面板、脚本、自建机器人前端等）可以将文本按与聊天消息完全一致的处理规则下发给 Claude Code 窗口，或借用通道发送消息：忙碌时拒绝、有待审批或结构化输入时等待、本地终端任务期间自动排队，回复始终发回所属会话，输入被拒绝或失败时自动回滚状态。接口语义见 [docs/development.md](docs/development.md)。

### 5.2 会话恢复与本地同步

| 适配器 | 远程 `/resume` | 本地切换同步 |
| --- | --- | --- |
| Claude Code | 向当前 PTY 提交精确 `/resume <UUID>`，等待 `SessionEnd(reason=resume)` 和目标 `SessionStart(source=resume)` | 本地 picker 或 `/resume` 产生相同 Hook 序列，远程通道跟随新的 transcript |

`/resume` 只处理当前目录（daemon 中为 `/cd` 选中的目录）内的最近 root session（包含在该目录内子目录中工作的会话），并等待当前任务进入 idle。有任务、审批或待回答问题时请先处理或使用 `/stop`；仍在运行的 Claude background session 不允许从远程通道接管。直接启动时的默认会话策略见[第 4.3 节](#43-直接启动-claude-code)；Claude Code 可用 `/last` 在不切换会话的情况下重发最后一条回复。

### 5.3 daemon 表情绑定

Daemon 模式支持将消息开头的表情映射为命令。表情绑定对微信、企业微信和 Telegram daemon 均使用同一份配置，修改后立即生效并持久化到 `~/.cli-bridge/emoji-bindings.json`。

<p align="center">
  <img src="docs/images/image-10.png" alt="表情触发" width="85%">
</p>

| 表情 | 默认命令 | 作用 |
| --- | --- | --- |
| `[OK]` | `/confirm` | 批准权限请求 |
| `[闭嘴]` | `/stop` | 中断当前任务 |
| `[拥抱]` | `/claude` | 启动或切换到 Claude Code |
| `[再见]` | `/close` | 关闭当前会话（重复发送 `[再见][再见]` 关闭编号 1 的窗口，依次类推） |

| 管理指令 | 行为 |
| --- | --- |
| `/bindings` | 查看当前所有绑定 |
| `/bind [表情] /命令` | 绑定表情到命令，例如 `/bind [微笑] /status` |
| `/unbind [表情]` | 解除表情绑定，例如 `/unbind [微笑]` |

表情必须出现在消息开头才会触发；表情后面的文本会在执行命令后继续转发；匹配不区分大小写。连续重复同一个表情通常会把重复次数作为列表编号，例如两次 `[OK]` 相当于 `/confirm 1`；绑定到 `/open` 时使用独立规则：一次在开启目录新开，两次在当前窗口目录新开，三次及以上回复用法提示，不会当成窗口编号。

## 六、上游项目与 License

本项目基于 [UNLINEARITY/CLI-WeChat-Bridge](https://github.com/UNLINEARITY/CLI-WeChat-Bridge) 修改，上游版权归原作者所有。本分支的 Claude Code 特化与修复由 [piaomiaoguying](https://github.com/piaomiaoguying) 维护。

- 上游仓库：<https://github.com/UNLINEARITY/CLI-WeChat-Bridge>
- 本分支仓库：<https://github.com/piaomiaoguying/claude-code-wechat-bridge>
- 本分支改动清单：[docs/fork-changes.md](docs/fork-changes.md)
- 上游发布说明：<https://github.com/UNLINEARITY/CLI-WeChat-Bridge/releases>（上游历史版本，非本分支当前文档）

### License

本项目采用 **AGPL-3.0-or-later**（见 [LICENSE.txt](LICENSE.txt)）。

- 个人使用、学习、研究免费；
- 修改和衍生作品必须以 AGPL-3.0-or-later 开源，并保留版权声明与每个源文件头部的 SPDX 声明；
- 通过网络提供基于本项目的服务，也必须向服务使用者提供完整对应源代码（AGPL 第 13 条）；
- 上游代码的商业授权请联系上游作者；本分支不提供额外的商业授权。

主要依赖：

- [@wecom/aibot-node-sdk](https://www.npmjs.com/package/@wecom/aibot-node-sdk)：企业微信智能机器人 WebSocket 长连接
- [@modelcontextprotocol/sdk](https://github.com/modelcontextprotocol/typescript-sdk)：MCP server 入口
- [node-pty](https://github.com/microsoft/node-pty)：macOS 本地 PTY
- [qrcode-terminal](https://github.com/gtanner/qrcode-terminal)：终端二维码

运行与开发基础：Node.js、TypeScript、Bun、ESLint。
