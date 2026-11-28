// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { quoteWindowsCommandArg } from "../bridge/bridge-adapters.shared.ts";
import { killProcessTreeSync } from "../bridge/bridge-process-reaper.ts";
import type { BridgeSessionStartMode } from "../bridge/bridge-types.ts";
import type { BridgeChannelId } from "../core/channel-types.ts";
import {
  clearLocalCompanionOccupancy,
  readLocalCompanionEndpoint,
} from "../companion/local-companion-link.ts";
import { isPidAlive, type DaemonAdapterKind } from "./daemon-link.ts";
import { sleep } from "./daemon-shared.ts";

const MODULE_FILE = fileURLToPath(import.meta.url);
const MODULE_DIR = path.dirname(MODULE_FILE);
const RUNTIME_ENTRY_EXTENSION = path.extname(MODULE_FILE) === ".ts" ? ".ts" : ".js";
export const VISIBLE_CLIENT_CONNECT_TIMEOUT_MS = 15_000;
const VISIBLE_CLIENT_CONNECT_POLL_MS = 250;
/** Time for Terminal to notice a closed client before its tab can be closed. */
export const CLOSED_WINDOW_TAB_GRACE_MS = 300;
/** How long a closing window's client process may take to exit on its own. */
const CLOSED_WINDOW_CLIENT_EXIT_WAIT_MS = 4_000;
/** How long a reaped client process tree may take to disappear. */
const CLOSED_WINDOW_REAP_WAIT_MS = 1_500;
/** How long Terminal may take to drop a tab whose client already exited. */
const CLOSED_WINDOW_TTY_EXIT_WAIT_MS = 3_000;
/** Grace for Terminal to finish tearing a tab down right after the script ran. */
const CLOSED_WINDOW_TAB_TEARDOWN_GRACE_MS = 500;
const CLOSED_WINDOW_POLL_MS = 100;

export function buildVisibleClientLaunchArgs(params: {
  adapter: DaemonAdapterKind;
  cwd: string;
  /** Numbered window of the adapter in cwd; defaults to 1. */
  instance?: number;
  sessionStartMode?: BridgeSessionStartMode;
  cliArgs?: string[];
}): string[] {
  const entryPath =
    params.adapter === "codex"
      ? path.resolve(
          MODULE_DIR,
          "..",
          "companion",
          `codex-remote-client${RUNTIME_ENTRY_EXTENSION}`,
        )
      : path.resolve(
          MODULE_DIR,
          "..",
          "companion",
          `local-companion${RUNTIME_ENTRY_EXTENSION}`,
        );
  const args = ["--no-warnings"];
  if (path.extname(entryPath) === ".ts") {
    args.push("--experimental-strip-types");
  }
  args.push(entryPath);
  if (params.adapter !== "codex") {
    args.push("--adapter", params.adapter);
  }
  if (params.sessionStartMode && params.sessionStartMode !== "restore") {
    args.push("--session-start-mode", params.sessionStartMode);
  }
  if (params.instance && params.instance > 1) {
    args.push("--slot-instance", String(params.instance));
  }
  args.push("--cwd", params.cwd, ...(params.cliArgs ?? []));
  return args;
}

/** Terminal window title; names the workspace when the caller provides one. */
function visibleClientTitle(params: {
  adapter: DaemonAdapterKind;
  channelId?: BridgeChannelId;
  title?: string;
}): string {
  return params.title ?? `${params.channelId ?? "wechat"}-${params.adapter}`;
}

function appleScriptString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function buildWindowsVisibleClientLaunchCommand(params: {
  adapter: DaemonAdapterKind;
  cwd: string;
  args: string[];
  channelId?: BridgeChannelId;
  title?: string;
}): string {
  return [
    "start",
    quoteWindowsCommandArg(visibleClientTitle(params)),
    "/D",
    quoteWindowsCommandArg(params.cwd),
    quoteWindowsCommandArg(process.execPath),
    ...params.args.map((arg) => quoteWindowsCommandArg(arg)),
  ].join(" ");
}

type LinuxTerminalEntry = { cmd: string; buildArgs: (title: string) => string[] };

const LINUX_TERMINALS: LinuxTerminalEntry[] = [
  { cmd: "gnome-terminal", buildArgs: (title) => ["--title", title, "--"] },
  { cmd: "konsole", buildArgs: (title) => ["-p", `tabtitle=${title}`, "-e"] },
  { cmd: "xfce4-terminal", buildArgs: (title) => ["--title", title, "-e"] },
  { cmd: "xterm", buildArgs: (title) => ["-title", title, "-e"] },
];

let cachedLinuxTerminal: LinuxTerminalEntry | null | undefined;

function detectLinuxTerminal(): LinuxTerminalEntry | null {
  if (cachedLinuxTerminal !== undefined) {
    return cachedLinuxTerminal;
  }
  for (const entry of LINUX_TERMINALS) {
    try {
      execFileSync("which", [entry.cmd], { stdio: "ignore" });
      cachedLinuxTerminal = entry;
      return entry;
    } catch {
      // not found, try next
    }
  }
  cachedLinuxTerminal = null;
  return null;
}

function shellQuotePosix(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

export type VisibleClientLaunch = {
  command: string;
  args: string[];
  pid?: number;
};

export function formatLaunchPreview(launch: VisibleClientLaunch): string {
  return [launch.command, ...launch.args].join(" ");
}

export function openVisibleClient(params: {
  adapter: DaemonAdapterKind;
  cwd: string;
  instance?: number;
  sessionStartMode?: BridgeSessionStartMode;
  cliArgs?: string[];
  onError?: (error: Error) => void;
  channelId?: BridgeChannelId;
  /** Window title, e.g. `wechat-codex · my-app`. */
  title?: string;
}): VisibleClientLaunch {
  const args = buildVisibleClientLaunchArgs(params);
  // E2E harness override: host the visible client in a PTY owned by an
  // external launcher script instead of a terminal window, so automated
  // runs can type and read the TUI while every other step stays identical.
  const launcherOverride = process.env.CLI_BRIDGE_VISIBLE_LAUNCHER;
  if (launcherOverride) {
    const child = spawn(process.execPath, [launcherOverride, ...args], {
      cwd: params.cwd,
      env: process.env,
      detached: true,
      stdio: "ignore",
    });
    child.once("error", (error) => {
      params.onError?.(error instanceof Error ? error : new Error(String(error)));
    });
    child.unref();
    return {
      command: process.execPath,
      args: [launcherOverride, ...args],
      pid: child.pid,
    };
  }
  if (process.platform === "win32") {
    const command = process.env.ComSpec || "cmd.exe";
    const launchArgs = [
      "/d",
      "/c",
      buildWindowsVisibleClientLaunchCommand({
        adapter: params.adapter,
        cwd: params.cwd,
        args,
        channelId: params.channelId,
        title: params.title,
      }),
    ];
    const child = spawn(
      command,
      launchArgs,
      {
        cwd: params.cwd,
        env: process.env,
        detached: true,
        stdio: "ignore",
        windowsVerbatimArguments: true,
        windowsHide: false,
      },
    );
    child.once("error", (error) => {
      params.onError?.(error instanceof Error ? error : new Error(String(error)));
    });
    child.unref();
    return {
      command,
      args: launchArgs,
      pid: child.pid,
    };
  }

  const title = visibleClientTitle(params);
  const fullArgs = [process.execPath, ...args];

  if (process.platform === "darwin") {
    const cmdLine = fullArgs.map(shellQuotePosix).join(" ");
    const script = `tell application "Terminal"
activate
set clientTab to do script "cd ${shellQuotePosix(params.cwd)} && exec ${cmdLine}"
set custom title of clientTab to ${appleScriptString(title)}
end tell`;
    const child = spawn("osascript", ["-e", script], {
      cwd: params.cwd,
      detached: true,
      stdio: "ignore",
    });
    child.once("error", (error) => {
      params.onError?.(error instanceof Error ? error : new Error(String(error)));
    });
    child.unref();
    return {
      command: "osascript",
      args: ["-e", script],
      pid: child.pid,
    };
  }

  const terminal = detectLinuxTerminal();
  if (terminal) {
    const termArgs = [...terminal.buildArgs(title), ...fullArgs];
    const child = spawn(terminal.cmd, termArgs, {
      cwd: params.cwd,
      env: process.env,
      detached: true,
      stdio: "ignore",
    });
    child.once("error", (error) => {
      params.onError?.(error instanceof Error ? error : new Error(String(error)));
    });
    child.unref();
    return {
      command: terminal.cmd,
      args: termArgs,
      pid: child.pid,
    };
  }

  const child = spawn(process.execPath, args, {
    cwd: params.cwd,
    env: process.env,
    detached: true,
    stdio: "ignore",
  });
  child.once("error", (error) => {
    params.onError?.(error instanceof Error ? error : new Error(String(error)));
  });
  child.unref();
  return {
    command: process.execPath,
    args,
    pid: child.pid,
  };
}

export function isVisibleClientAlive(
  cwd: string,
  adapter: DaemonAdapterKind,
  instance = 1,
): boolean {
  const endpoint = readLocalCompanionEndpoint(cwd, { adapter, instance });
  if (!endpoint?.companionPid) {
    return false;
  }
  if (isPidAlive(endpoint.companionPid)) {
    return true;
  }

  clearLocalCompanionOccupancy(cwd, endpoint.instanceId, { adapter, instance });
  return false;
}

export function shouldRestartDeadCodexVisibleRuntime(params: {
  adapter: DaemonAdapterKind;
  slotCreated: boolean;
  hadVisibleClient: boolean;
  visibleConnected: boolean;
}): boolean {
  return (
    params.adapter === "codex" &&
    !params.slotCreated &&
    params.hadVisibleClient &&
    !params.visibleConnected
  );
}

export function cleanupVisibleClientLauncher(launch: VisibleClientLaunch): boolean {
  if (!launch.pid || !isPidAlive(launch.pid)) {
    return false;
  }

  try {
    killProcessTreeSync(launch.pid);
    return true;
  } catch {
    return false;
  }
}

/**
 * AppleScript that closes the matching macOS Terminal tab(s).
 *
 * The companion tty identifies a tab exactly; the title is only a fallback
 * because the CLI running inside the tab overwrites the custom title (for
 * example Claude Code puts the session title there). Each matched tab is
 * waited on until it goes idle before it is closed: closing a busy tab makes
 * Terminal ask for confirmation instead, which automation cannot answer. A
 * tab that stays busy is left open and reported as not closed. The return
 * value pairs the match count with the close count so the caller can tell
 * "there was no tab to close" (it already went away with its client) from
 * "a tab exists but would not close".
 *
 * Tabs are ended with `do script "exit" in t`, not `close t`: Terminal's
 * `close` command only accepts windows/documents and rejects tabs. The idle
 * wait guarantees the shell is back at its prompt, so typing `exit` ends the
 * tab without touching any other tab in the same window. `isIdle` must not be
 * renamed to `idle`: that is an AppleScript reserved word (the `on idle`
 * handler) and `set idle to false` fails with error -10006.
 */
export function buildCloseVisibleClientWindowScript(
  title: string,
  tty?: string,
  idlePolls = 30,
): string {
  const ttyMatch = tty
    ? `try
if ((tty of t) as text) is ${appleScriptString(tty)} then set isMatch to true
end try`
    : "";
  const polls = Math.max(1, Math.trunc(idlePolls));
  return `tell application "Terminal"
set matched to {}
repeat with w in windows
repeat with t in tabs of w
set isMatch to false
${ttyMatch}
if not isMatch then
try
if (custom title of t) is ${appleScriptString(title)} then set isMatch to true
end try
end if
if not isMatch then
try
if (name of t) is ${appleScriptString(title)} then set isMatch to true
end try
end if
if isMatch then set end of matched to t
end repeat
end repeat
set closedCount to 0
repeat with t in matched
set isIdle to false
repeat ${polls} times
try
if not (busy of t) then
set isIdle to true
exit repeat
end if
end try
delay 0.1
end repeat
if isIdle then
try
do script "exit" in t
set closedCount to closedCount + 1
end try
end if
end repeat
return ((count of matched) as text) & ":" & (closedCount as text)
end tell`;
}

/** Why the terminal tab a visible client ran in is or is not gone. */
export type VisibleClientWindowCloseOutcome =
  | "closed"
  | "gone"
  | "busy"
  | "unsupported"
  | "error";

export interface VisibleClientWindowCloseResult {
  /** The tab is gone: it was closed now, or had already closed with its client. */
  closed: boolean;
  /**
   * `closed`: this call closed the tab; `gone`: no tab was left to close;
   * `busy`: the tab exists but stayed busy; `unsupported`: the tab lives in
   * a terminal that cannot be scripted (Trae, VS Code, ...); `error`: the
   * close script itself failed, so the tab state is unknown.
   */
  outcome: VisibleClientWindowCloseOutcome;
}

/**
 * Classify what the close script found. A tab that no longer exists is a
 * success: Terminal removes it as soon as the client exits, and by the time
 * the script runs there is nothing left to close. A tty that still has
 * processes means the tab survived in a terminal we cannot script.
 */
export function resolveVisibleClientWindowCloseOutcome(params: {
  matched: number;
  closed: number;
  ttyAlive: boolean;
  ttyKnown: boolean;
}): VisibleClientWindowCloseResult {
  if (params.closed > 0) {
    return { closed: true, outcome: "closed" };
  }
  if (params.matched > 0) {
    return { closed: false, outcome: "busy" };
  }
  if (!params.ttyKnown) {
    return { closed: false, outcome: "unsupported" };
  }
  if (params.ttyAlive) {
    return { closed: false, outcome: "unsupported" };
  }
  return { closed: true, outcome: "gone" };
}

/**
 * Close the terminal tab/window a visible client runs in. This targets macOS
 * Terminal: integrated terminals (Trae, VS Code and other editors) are not
 * scriptable and report `unsupported`, as does a tab that stays busy past the
 * idle wait (reported as `busy`). A tab that already disappeared with its
 * client reports `gone`, which counts as closed. When the script itself fails
 * the outcome is `error`, so the caller reports a failed automation instead of
 * blaming the terminal type. Off macOS the daemon never opens a Terminal tab
 * to close.
 */
export function closeVisibleClientWindow(
  title: string,
  tty?: string,
  options: { idlePolls?: number } = {},
): VisibleClientWindowCloseResult {
  if (process.platform !== "darwin") {
    return { closed: true, outcome: "closed" };
  }
  const script = buildCloseVisibleClientWindowScript(title, tty, options.idlePolls);
  try {
    const output = execFileSync("osascript", ["-e", script], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
    }).trim();
    const match = /^(\d+):(\d+)$/.exec(output);
    if (!match) {
      throw new Error(`Unexpected close result: ${output}`);
    }
    return resolveVisibleClientWindowCloseOutcome({
      matched: Number(match[1]),
      closed: Number(match[2]),
      ttyAlive: isTtyAlive(tty),
      ttyKnown: Boolean(tty),
    });
  } catch {
    // The script could not run (AppleScript error, timeout, missing
    // Automation permission). If the tty is already gone the tab went away
    // anyway; otherwise the tab state is unknown and must not be reported as
    // "this terminal cannot close tabs".
    if (!tty) {
      return { closed: false, outcome: "unsupported" };
    }
    return isTtyAlive(tty)
      ? { closed: false, outcome: "error" }
      : { closed: true, outcome: "gone" };
  }
}

/**
 * Wait until a process has exited. Used before closing the tab it owns: while
 * the client still runs, Terminal reports the tab as busy and the close script
 * refuses to type `exit` into it.
 */
export async function waitForProcessExit(
  pid: number,
  deps: {
    timeoutMs: number;
    pollMs?: number;
    isAlive?: (pid: number) => boolean;
    sleepFn?: (ms: number) => Promise<void>;
  },
): Promise<boolean> {
  const isAlive = deps.isAlive ?? isPidAlive;
  const sleepFn = deps.sleepFn ?? sleep;
  const pollMs = deps.pollMs ?? CLOSED_WINDOW_POLL_MS;
  const deadline = Date.now() + Math.max(0, deps.timeoutMs);
  if (!isAlive(pid)) {
    return true;
  }
  while (Date.now() < deadline) {
    await sleepFn(pollMs);
    if (!isAlive(pid)) {
      return true;
    }
  }
  return !isAlive(pid);
}

/** Wait until no process is attached to a terminal device any more. */
export async function waitForTtyExit(
  tty: string | undefined,
  deps: {
    timeoutMs: number;
    pollMs?: number;
    isTtyAlive?: (tty?: string) => boolean;
    sleepFn?: (ms: number) => Promise<void>;
  },
): Promise<boolean> {
  if (!tty) {
    return true;
  }
  const ttyAlive = deps.isTtyAlive ?? isTtyAlive;
  const sleepFn = deps.sleepFn ?? sleep;
  const pollMs = deps.pollMs ?? CLOSED_WINDOW_POLL_MS;
  const deadline = Date.now() + Math.max(0, deps.timeoutMs);
  if (!ttyAlive(tty)) {
    return true;
  }
  while (Date.now() < deadline) {
    await sleepFn(pollMs);
    if (!ttyAlive(tty)) {
      return true;
    }
  }
  return !ttyAlive(tty);
}

export interface CloseVisibleClientWindowRequest {
  title: string;
  /** Tab to close, as `/dev/ttysNNN`; the only exact match once the CLI title is gone. */
  tty?: string;
  /** Client process the tab hosts. The tab cannot close while it is alive. */
  companionPid?: number;
}

export interface CloseVisibleClientWindowDeps {
  closeTab?: (title: string, tty?: string, options?: { idlePolls?: number }) => VisibleClientWindowCloseResult;
  isPidAlive?: (pid: number) => boolean;
  killProcessTree?: (pid: number) => void;
  isTtyAlive?: (tty?: string) => boolean;
  readTty?: (pid: number | undefined) => string | undefined;
  sleepFn?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  /** Wait for the client process to leave on its own before reaping it. */
  clientExitTimeoutMs?: number;
  /** Extra wait after the client process tree was reaped. */
  reapTimeoutMs?: number;
  /** Terminal's own delay between the client exiting and the tab going idle. */
  tabGraceMs?: number;
  /** How long Terminal may take to drop the tab after the client exited. */
  ttyExitTimeoutMs?: number;
}

/**
 * Close the Terminal tab a visible client ran in, and only report failure once
 * the tab really could not be closed.
 *
 * `/close` must not race the client's exit: the close script only types `exit`
 * into a tab Terminal reports as idle, and Terminal keeps reporting the tab
 * busy while the client process still owns the tty. The daemon's dispose is a
 * request, not a guarantee — a companion whose socket dropped waits out its
 * reconnect grace — so wait for the process here, reap its tree if it lingers,
 * and treat a tab that disappears with the client as closed. When the script
 * still reports `busy` after the client is gone, Terminal simply has not
 * caught up yet: wait for the tty to be released and retry once before
 * surfacing the reason to the operator.
 */
export async function closeVisibleClientWindowAndWait(
  request: CloseVisibleClientWindowRequest,
  deps: CloseVisibleClientWindowDeps = {},
): Promise<VisibleClientWindowCloseResult> {
  const closeTab = deps.closeTab ?? closeVisibleClientWindow;
  const processAlive = deps.isPidAlive ?? isPidAlive;
  const killTree = deps.killProcessTree ?? killProcessTreeSync;
  const ttyAlive = deps.isTtyAlive ?? isTtyAlive;
  const readTty = deps.readTty ?? visibleClientTty;
  const sleepFn = deps.sleepFn ?? sleep;
  const log = deps.log ?? (() => {});

  let clientExited = false;
  if (request.companionPid) {
    clientExited = await waitForProcessExit(request.companionPid, {
      timeoutMs: deps.clientExitTimeoutMs ?? CLOSED_WINDOW_CLIENT_EXIT_WAIT_MS,
      isAlive: processAlive,
      sleepFn,
    });
    if (!clientExited) {
      // Only reap a process that still owns the tab's tty, so a recycled pid
      // can never take an unrelated process down with it.
      const stillOwnsTty = !request.tty || readTty(request.companionPid) === request.tty;
      if (stillOwnsTty) {
        log(`close_reap_client: pid=${request.companionPid} tty=${request.tty ?? "unknown"}`);
        killTree(request.companionPid);
        clientExited = await waitForProcessExit(request.companionPid, {
          timeoutMs: deps.reapTimeoutMs ?? CLOSED_WINDOW_REAP_WAIT_MS,
          isAlive: processAlive,
          sleepFn,
        });
      }
    }
  }

  // Terminal notices the dead client a moment after it exits; closing the tab
  // while the process still counts as running would prompt instead.
  await sleepFn(deps.tabGraceMs ?? CLOSED_WINDOW_TAB_GRACE_MS);

  // Only a confirmed exit earns the short idle wait: with no pid to check,
  // the tab may still be running its client and needs the full default.
  const idlePolls = request.companionPid && clientExited ? 10 : 30;
  let result = closeTab(request.title, request.tty, { idlePolls });

  if (!result.closed && request.tty && (result.outcome === "busy" || result.outcome === "error")) {
    // The tab usually goes away on its own once the client exits (Terminal's
    // "close the window when the shell exits cleanly"), so give it time
    // instead of reporting a failure that is about to resolve itself.
    const ttyGone = await waitForTtyExit(request.tty, {
      timeoutMs: deps.ttyExitTimeoutMs ?? CLOSED_WINDOW_TTY_EXIT_WAIT_MS,
      isTtyAlive: ttyAlive,
      sleepFn,
    });
    if (ttyGone) {
      result = { closed: true, outcome: "gone" };
    } else {
      log(`close_retry_tab: tty=${request.tty} outcome=${result.outcome}`);
      result = closeTab(request.title, request.tty, { idlePolls: 10 });
    }
  }

  if (!result.closed && result.outcome === "unsupported" && request.tty) {
    // Terminal can finish tearing the tab down just after the script ran.
    // Give the tty a moment to disappear before blaming an editor terminal.
    await waitForTtyExit(request.tty, {
      timeoutMs: CLOSED_WINDOW_TAB_TEARDOWN_GRACE_MS,
      isTtyAlive: ttyAlive,
      sleepFn,
    });
    if (!ttyAlive(request.tty)) {
      result = { closed: true, outcome: "gone" };
    }
  }

  return result;
}

/** Controlling terminal of a process, as `/dev/ttysNNN`; undefined when unknown. */
export function visibleClientTty(pid: number | undefined): string | undefined {
  if (process.platform !== "darwin" || !pid) {
    return undefined;
  }
  try {
    const tty = execFileSync("ps", ["-o", "tty=", "-p", String(pid)], {
      encoding: "utf8",
    }).trim();
    return tty && tty !== "??" ? `/dev/${tty.replace(/^\/dev\//, "")}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a terminal device still has processes attached. A tab that closed
 * with its client releases the tty; a tab that survives in an editor terminal
 * keeps its shell alive on the same tty.
 */
export function isTtyAlive(tty: string | undefined): boolean {
  if (process.platform !== "darwin" || !tty) {
    return false;
  }
  try {
    const output = execFileSync("ps", ["-t", tty.replace(/^\/dev\//, ""), "-o", "pid="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return output.length > 0;
  } catch {
    return false;
  }
}

export async function waitForVisibleClientConnection(
  params: {
    cwd: string;
    adapter: DaemonAdapterKind;
    instance?: number;
    timeoutMs?: number;
    pollMs?: number;
  },
  deps: {
    isAlive?: (cwd: string, adapter: DaemonAdapterKind, instance?: number) => boolean;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  } = {},
): Promise<boolean> {
  const timeoutMs = params.timeoutMs ?? VISIBLE_CLIENT_CONNECT_TIMEOUT_MS;
  const pollMs = params.pollMs ?? VISIBLE_CLIENT_CONNECT_POLL_MS;
  const isAlive = deps.isAlive ?? isVisibleClientAlive;
  const sleepFn = deps.sleep ?? sleep;
  const now = deps.now ?? (() => Date.now());
  const deadline = now() + timeoutMs;

  while (true) {
    if (isAlive(params.cwd, params.adapter, params.instance)) {
      return true;
    }

    const remainingMs = deadline - now();
    if (remainingMs <= 0) {
      return false;
    }

    await sleepFn(Math.min(pollMs, remainingMs));
  }
}

export async function waitForCodexVisibleThread(
  params: {
    getThreadId: () => string | undefined;
    timeoutMs?: number;
    pollMs?: number;
  },
  deps: {
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  } = {},
): Promise<string | null> {
  const timeoutMs = params.timeoutMs ?? VISIBLE_CLIENT_CONNECT_TIMEOUT_MS;
  const pollMs = params.pollMs ?? VISIBLE_CLIENT_CONNECT_POLL_MS;
  const sleepFn = deps.sleep ?? sleep;
  const now = deps.now ?? (() => Date.now());
  const deadline = now() + timeoutMs;

  while (true) {
    const threadId = params.getThreadId();
    if (threadId) {
      return threadId;
    }

    const remainingMs = deadline - now();
    if (remainingMs <= 0) {
      return null;
    }

    await sleepFn(Math.min(pollMs, remainingMs));
  }
}
