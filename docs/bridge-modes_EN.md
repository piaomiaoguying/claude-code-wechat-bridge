# Progressive bridge modes

> This fork supports Claude Code on macOS only. Windows is not supported; Linux is unverified. Every "window" below is a Claude Code window in a macOS terminal.



<p align="center"><a href="bridge-modes.md">简体中文</a> · <strong>English</strong></p>

The bridge does not show every capability up front. It **grows with the windows you open on your computer**, through three levels: L0 single bridge, L2 several windows of one CLI, and L3 several directories. There is no mode to choose and nothing to configure; opening a window is what moves the bridge to the next level.

A few terms first:

- **Window**: one Claude Code running in a local terminal, for example the window that `wechat-claude` opens in `~/app`.
- **Anchor directory**: the project directory of the first window. L2 happens only there.
- **Upgrade**: opening a window that moves the bridge up a level. Every upgrade sends a notice to the chat listing the commands it opened up.

```mermaid
stateDiagram-v2
    direction LR
    state "L0 single bridge" as L0
    state "L2 several windows of one CLI" as L2
    state "L3 several directories" as L3
    [*] --> L0: first window
    L0 --> L2: another Claude Code window in the anchor directory
    L0 --> L3: another directory
    L2 --> L3: another directory
```

The diagram shows two rules: L2 and L3 grow out of L0; any level moves to L3 once a window opens in another directory; every arrow points up, so there is no step down.

## L0 single bridge

**When**: the first window opens, for example `wechat-claude` in `~/app`.

```mermaid
flowchart LR
    W["Chat"] <--> B["Bridge"]
    B <--> C["~/app · Claude Code"]
```

This is the everyday state for most people: one project, one Claude Code window. Plain messages go straight to Claude Code and its replies come back **without any label**. The startup welcome names only the channel, working directory, and current emoji bindings; multi-window commands such as `/cd` and `/all` do not appear. Send `/help` for the short help and `/help all` for the complete command list (it also lists the Claude Code built-in slash commands that pass through). `/cd` itself works at every level: with one window it names that window, and with none it starts Claude Code in the anchor directory and then reports it.

L0 upgrades when you run `wechat-claude` again in the same directory, or from the chat: `/open` opens a new clean Claude Code window in the default workspace (another one when it already has windows, L2), and `/open here` opens one in the current window's directory. Opening a window in another directory enters L3.

## L2 several windows of one CLI

**When**: another Claude Code window opens in the anchor directory, for example `wechat-claude` twice in `~/app`, or `/open` sent from the chat (a new clean window in the default workspace).

```mermaid
flowchart LR
    W["Chat"] <--> B["Bridge"]
    subgraph app["~/app"]
        C1["Claude Code · 1"]
        C2["Claude Code · 2"]
    end
    B <-->|"[claude-1]"| C1
    B <-->|"[claude-2]"| C2
```

Useful for running several tasks in parallel, such as building a feature in one window while another runs and fixes tests. Windows are told apart by number:

| Chat command | Effect |
| --- | --- |
| `/1`, `/2` | Switch to that numbered window |
| `/2 run the integration tests` | Switch, then send the rest of the message to window 2 |
| `/open` | Open a new clean Claude Code window in the default workspace, using the lowest free number; another one when it already has windows; `/open new` and `/open 1` are explicit spellings |
| `/open here`, `/open .` | Open a new clean Claude Code window in the selected window's directory |
| `/claude` | Switch to the Claude Code window used most recently |
| `/all <prompt>` | Send one prompt to every window |

Replies are labeled `[claude-1]`, `[claude-2]`. Commands such as `/stop`, `/model`, and `/resume` act on the selected window. Closed numbers are freed: when `claude-2` closes, `claude-1` and `claude-3` keep their numbers and the next new window takes 2.

## L3 several directories

**When**: from L0 or L2, another Claude Code window opens in **another directory**, for example `wechat-claude` in `~/lib` while you work in `~/app`.

```mermaid
flowchart LR
    W["Chat"] <--> B["Bridge"]
    subgraph app["~/app"]
        C1["Claude Code · 1"]
        C2["Claude Code · 2"]
    end
    subgraph lib["~/lib"]
        C3["Claude Code"]
    end
    B <-->|"[app/1]"| C1
    B <-->|"[app/2]"| C2
    B <-->|"[lib]"| C3
```

L3 is the full management mode: any directory and any number of Claude Code windows, addressed by directory and number. Windows opened earlier stay as they are.

| Chat command | Effect |
| --- | --- |
| `/cd` | List every window as one flat numbered list; several sessions in one directory each get their own line, labeled with that session's title |
| `/cd 2` | Switch to that window by number |
| `/cd lib`, `/cd lib/2` | Switch to that directory's only window by name, or name one window exactly as `directory/window`; a directory running several windows lists them instead of guessing |
| `/close`, `/close <number>` | Close the current window or the numbered one from the list; its CLI and dedicated terminal tab/window are torn down, while other sessions in the same directory keep running; closing the current window selects the most recently used remaining one |
| `/claude` | Start or switch Claude Code in the current directory, opening it there if needed |
| `/1`, `/2` | Switch between Claude Code windows in the current directory |
| `/open`, `/open here` | Open a new clean Claude Code window in the default workspace or the selected window's directory, even when one is already there |
| `/all <prompt>` | Send to every window of the **current directory** only, so a prompt never lands in another project |

When a window pushes a message you are expected to continue on (a final reply, a pending approval, a pending question), that window becomes current: what you send from the chat answers the message you just read, with no `/cd` first. Following works per **window**, not per directory, so two sessions in one directory each follow on their own. The message is labeled `[directory/number]` so its origin is visible. A `/cd` you send afterwards still wins, and the next push follows again. A bridge with a single window has nothing to move.

Replies are labeled `[directory]` or `[directory/number]`, such as `[lib]` and `[app/2]`. Titles come from Claude Code's own session list (the session title or first prompt), read once and cached for a minute; a busy or unreadable Claude Code just leaves its title out. Approvals and questions waiting in another directory can also be named with `/confirm <number>` and `/answer #<number>`, or reached with `/cd` first.

## Upgrade rules

**L2 uses number-only addressing inside the anchor directory.** Every L2 window is Claude Code and only a number tells them apart; opening a window in another directory moves to L3, which addresses windows by directory and number.

| Current | Action in the anchor directory | Result |
| --- | --- | --- |
| L0 | Open another Claude Code window | Enters L2 |
| L0 / L2 | Open a window in another directory | Allowed; moves to L3 |
| L3 | Open a window in any directory | Stays in L3 |

**One-way upgrades.** Closing windows never steps the bridge down, so the commands and labels you see in the chat do not keep changing. With one window left in L2, replies still read `[claude-1]`.

**The lifecycle decides when to start over.**

- A direct launcher (`wechat-claude`) starts an ephemeral daemon when none is running. It exits once its last window closes, and the next launch starts at L0 again.
- `wechat-daemon` is just a resident service and does not choose a level: it starts with no window, and the first window enters L0. Once every window closes it starts over, and sending `/claude` from the chat opens Claude Code in its startup directory. Running `wechat-daemon` while an ephemeral daemon is up makes that daemon resident and keeps its level.

**Where remote windows open.** `/claude` from the chat uses the directory of the selected window, or the daemon's startup directory while no window is open. `/open` opens a new clean window in the daemon's startup directory and `/open here` in the selected window's directory; both stack another window even when the target directory already has one.

Send `/status` from the chat to see the current level (the "Mode" line). The [troubleshooting guide](troubleshooting.md) (Chinese) explains refusal and "not available in this mode" messages.
