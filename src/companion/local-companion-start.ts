#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { BRIDGE_LOG_FILE } from "../wechat/channel-config.ts";
import {
  resolveCodexDaemonControlSocketPath,
} from "../bridge/bridge-adapters.codex.ts";
import {
  isClaudeSessionId,
  resolveClaudeSessionTranscript,
} from "../bridge/bridge-adapters.claude.ts";
import { ensureWechatCredentials } from "../wechat/setup.ts";
import { ensureWecomAccount } from "../channels/wecom/setup.ts";
import { ensureTelegramAccount } from "../channels/telegram/setup.ts";
import {
  getBridgeChannelDisplayName,
  isBridgeChannelId,
  normalizeBridgeChannelId,
  type BridgeChannelId,
} from "../core/channel-types.ts";
import { isDirectModuleRun } from "../core/direct-run.ts";
import type {
  BridgeAdapterKind,
  BridgeSessionStartMode,
} from "../bridge/bridge-types.ts";
import { runCodexRemoteClient } from "./codex-remote-client.ts";
import { runLocalCompanion } from "./local-companion.ts";
import {
  clearDaemonEndpoint,
  isDaemonEndpointAlive,
  readDaemonEndpoint,
  readDaemonRestartLock,
  sendDaemonRequest,
  type DaemonEndpoint,
  type DaemonResponse,
  type DaemonRestartLock,
} from "../daemon/daemon-link.ts";

type LocalCompanionLaunchAdapter = BridgeAdapterKind;

type LocalCompanionStartCliOptions = {
  adapter: LocalCompanionLaunchAdapter;
  cwd: string;
  profile?: string;
  timeoutMs: number;
  sessionStartMode: BridgeSessionStartMode;
  /** Claude only: open this session instead of the default one. */
  resumeSessionId?: string;
  /** Transcript of `resumeSessionId`, resolved before the window starts. */
  resumeTranscriptPath?: string;
  cliArgs: string[];
  channelId?: BridgeChannelId;
  /** Codex-only: attach the bridge to the live shared-daemon session in cwd. */
  attachCurrentSession?: boolean;
  codexThreadId?: string;
};

type VisibleClientRunners = {
  codexRemoteClient?: typeof runCodexRemoteClient;
  localCompanion?: typeof runLocalCompanion;
};

type EnsureWechatCredentialsFn = typeof ensureWechatCredentials;
type DaemonEndpointReader = typeof readDaemonEndpoint;
type DaemonEndpointAliveChecker = typeof isDaemonEndpointAlive;
type DaemonRequestSender = typeof sendDaemonRequest;
type DaemonEndpointClearer = typeof clearDaemonEndpoint;

const MODULE_FILE = fileURLToPath(import.meta.url);
const MODULE_DIR = path.dirname(MODULE_FILE);
const RUNTIME_ENTRY_EXTENSION = path.extname(MODULE_FILE) === ".ts" ? ".ts" : ".js";
const DEFAULT_WAIT_TIMEOUT_MS = 15_000;
const DEFAULT_ADAPTER: LocalCompanionLaunchAdapter = "codex";

function log(
  options: Pick<LocalCompanionStartCliOptions, "adapter" | "channelId">,
  message: string,
): void {
  process.stderr.write(`[${options.channelId ?? "wechat"}-${options.adapter}] ${message}\n`);
}

export function normalizeComparablePath(cwd: string): string {
  const normalized = path.resolve(cwd);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function isSameWorkspaceCwd(left: string, right: string): boolean {
  return normalizeComparablePath(left) === normalizeComparablePath(right);
}

export function defaultSessionStartMode(
  adapter: LocalCompanionLaunchAdapter,
): BridgeSessionStartMode {
  // Claude Code keeps every session on disk, so the visible client can open
  // the most recent one directly. Codex 0.155+ persists app-server threads
  // lazily, so launching with a freshly prepared (not yet persisted) thread
  // id crashes its bootstrap with "no rollout found"; Codex and the other
  // adapters still start fresh. Explicit --session-start-mode restore
  // remains available for deliberate restores of persisted threads.
  return adapter === "claude" ? "latest" : "new";
}

/**
 * The adapter named on the command line, before validation. An explicit
 * Claude session id is only intercepted for Claude; every other launcher
 * keeps forwarding unknown arguments to its CLI untouched.
 */
function findRequestedAdapter(argv: string[]): string | undefined {
  let requested: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--adapter") {
      requested = argv[i + 1];
      i += 1;
    }
  }
  return requested;
}

export function parseCliArgs(argv: string[]): LocalCompanionStartCliOptions {
  let adapter: LocalCompanionLaunchAdapter = DEFAULT_ADAPTER;
  let cwd = process.cwd();
  let profile: string | undefined;
  let timeoutMs = DEFAULT_WAIT_TIMEOUT_MS;
  let sessionStartMode: BridgeSessionStartMode | undefined;
  let channelId: BridgeChannelId = "wechat";
  let attachCurrentSession = false;
  let codexThreadId: string | undefined;
  let resumeSessionId: string | undefined;
  const requestedAdapter = findRequestedAdapter(argv);
  const cliArgs: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) {
      continue;
    }
    const next = argv[i + 1];

    if (arg === "--help" || arg === "-h") {
      const helpAdapter = adapter;
      const commandName = `${channelId}-${helpAdapter}`;
      const adapterLabel = {
        codex: "Codex",
        claude: "Claude Code",
        opencode: "OpenCode",
        pi: "Pi",
      }[helpAdapter];
      process.stdout.write(
        [
          `Usage: ${commandName} [--cwd <path>] [--profile <name-or-path>] [--timeout-ms <ms>] [-new | --session-start-mode <restore|latest|new>] [--resume <session-id>] [...${helpAdapter} args]`,
          "",
          `Ensures the ${getBridgeChannelDisplayName(channelId)} runtime for the current directory, then opens or reuses the visible CLI.`,
          "If a same-workspace daemon is running, the command delegates to that daemon.",
          `${adapterLabel} opens the most recent session by default when the CLI supports it; otherwise it starts a fresh session.`,
          "Use -new for a fresh session, or --session-start-mode restore to restore the previous one.",
          helpAdapter === "claude"
            ? "Pass a Claude session ID, alone or after --resume, to open that conversation directly. The session must belong to the current directory."
            : "",
          "Use --doctor to check the selected adapter and workspace without starting it.",
          helpAdapter === "codex"
            ? `Use --attach-current-session to attach ${getBridgeChannelDisplayName(channelId)} to the live Codex daemon session in this directory (Codex >= 0.162 shared background server), instead of opening a visible client.`
            : "",
          "Without a daemon, the transient runtime is companion-bound and stops when the visible CLI closes.",
          "Unknown arguments are forwarded to the visible CLI client.",
          "",
        ].join("\n"),
      );
      process.exit(0);
    }

    if (arg === "--doctor") {
      continue;
    }

    if (arg === "--channel") {
      if (!isBridgeChannelId(next) || next === "local") {
        throw new Error(`Invalid channel: ${next ?? "(missing)"}`);
      }
      channelId = next;
      i += 1;
      continue;
    }

    if (arg === "--adapter") {
      if (!next || !["codex", "claude", "opencode", "pi"].includes(next)) {
        throw new Error(`Invalid adapter: ${next ?? "(missing)"}`);
      }
      adapter = next as LocalCompanionLaunchAdapter;
      i += 1;
      continue;
    }

    if (arg === "--cwd") {
      if (!next) {
        throw new Error("--cwd requires a value");
      }
      cwd = path.resolve(next);
      i += 1;
      continue;
    }

    if (arg === "--profile") {
      if (!next) {
        throw new Error("--profile requires a value");
      }
      profile = next;
      i += 1;
      continue;
    }

    if (arg === "--timeout-ms") {
      if (!next) {
        throw new Error("--timeout-ms requires a value");
      }
      const parsed = Number(next);
      if (!Number.isFinite(parsed) || parsed < 1000) {
        throw new Error("--timeout-ms must be a number >= 1000");
      }
      timeoutMs = Math.trunc(parsed);
      i += 1;
      continue;
    }

    if (arg === "-new") {
      sessionStartMode = "new";
      continue;
    }

    if (arg === "--session-start-mode") {
      if (!next || !["restore", "latest", "new"].includes(next)) {
        throw new Error(`Invalid session start mode: ${next ?? "(missing)"}`);
      }
      sessionStartMode = next as BridgeSessionStartMode;
      i += 1;
      continue;
    }

    if (arg === "--attach-current-session") {
      attachCurrentSession = true;
      continue;
    }

    if (arg === "--codex-thread-id") {
      if (!next) {
        throw new Error("--codex-thread-id requires a value");
      }
      codexThreadId = next;
      i += 1;
      continue;
    }

    // A forwarded `--resume` would start a session the bridge never learns
    // about, so for Claude it becomes the launcher's explicit resume target.
    if (arg === "--resume" || arg.startsWith("--resume=")) {
      if (requestedAdapter !== "claude") {
        cliArgs.push(arg);
        continue;
      }
      const inlineValue = arg.startsWith("--resume=")
        ? arg.slice("--resume=".length)
        : undefined;
      const value = inlineValue ?? next;
      if (!value) {
        throw new Error("--resume requires a Claude session ID");
      }
      if (!isClaudeSessionId(value)) {
        throw new Error(`Invalid Claude session ID: ${value}`);
      }
      const sessionId = value.trim();
      if (resumeSessionId && resumeSessionId !== sessionId) {
        throw new Error(
          `Conflicting Claude session IDs: ${resumeSessionId} and ${sessionId}`,
        );
      }
      resumeSessionId = sessionId;
      if (inlineValue === undefined) {
        i += 1;
      }
      continue;
    }

    // `wechat-claude <session-id>`: a bare Claude session id is a resume.
    if (requestedAdapter === "claude" && isClaudeSessionId(arg)) {
      const sessionId = arg.trim();
      if (resumeSessionId && resumeSessionId !== sessionId) {
        throw new Error(
          `Conflicting Claude session IDs: ${resumeSessionId} and ${sessionId}`,
        );
      }
      resumeSessionId = sessionId;
      continue;
    }

    cliArgs.push(arg);
  }

  if (attachCurrentSession && adapter !== "codex") {
    throw new Error("--attach-current-session requires the codex adapter");
  }

  if (resumeSessionId && sessionStartMode === "new") {
    throw new Error("Cannot combine -new with a Claude session ID; pick one.");
  }

  return {
    adapter,
    cwd,
    profile,
    timeoutMs,
    sessionStartMode: sessionStartMode ?? defaultSessionStartMode(adapter),
    resumeSessionId,
    cliArgs,
    channelId,
    attachCurrentSession,
    codexThreadId,
  };
}

// ensure_slot creates the slot runtime before answering; Codex app-server
// startup can take a while, so delegation uses a generous deadline.
const ENSURE_SLOT_TIMEOUT_MS = 45_000;
const DAEMON_START_TIMEOUT_MS = 20_000;

type DaemonConnectionDeps = {
  readEndpoint?: DaemonEndpointReader;
  isEndpointAlive?: DaemonEndpointAliveChecker;
  sendRequest?: DaemonRequestSender;
  clearEndpoint?: DaemonEndpointClearer;
  startDaemon?: (options: LocalCompanionStartCliOptions) => void;
  readRestartLock?: () => DaemonRestartLock | null;
  sleep?: (ms: number) => Promise<void>;
};

export function buildEphemeralDaemonArgs(
  entryPath: string,
  options: Pick<LocalCompanionStartCliOptions, "cwd" | "channelId">,
): string[] {
  const args = ["--no-warnings"];
  if (path.extname(entryPath) === ".ts") {
    args.push("--experimental-strip-types");
  }
  args.push(entryPath, "--ephemeral", "--cwd", options.cwd);
  if (options.channelId) {
    args.push("--channel", options.channelId);
  }
  return args;
}

/** Start a launcher-bound daemon that exits after its last window closes. */
function startEphemeralDaemon(options: LocalCompanionStartCliOptions): void {
  const entryPath = path.resolve(
    MODULE_DIR,
    "..",
    "daemon",
    `wechat-daemon${RUNTIME_ENTRY_EXTENSION}`,
  );
  const child = spawn(process.execPath, buildEphemeralDaemonArgs(entryPath, options), {
    cwd: options.cwd,
    env: process.env,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  // A detached background spawn must still handle its own 'error' event
  // (e.g. ENOENT), otherwise it surfaces as an unhandled exception.
  child.on("error", () => {
    /* reported below when the daemon never answers */
  });
  child.unref();
}

/** This channel's live daemon, clearing a stale endpoint on the way. */
async function findLiveDaemon(
  options: LocalCompanionStartCliOptions,
  deps: DaemonConnectionDeps,
): Promise<DaemonEndpoint | null> {
  const endpoint = (deps.readEndpoint ?? readDaemonEndpoint)();
  if (!endpoint) {
    return null;
  }
  if (!(await (deps.isEndpointAlive ?? isDaemonEndpointAlive)(endpoint))) {
    (deps.clearEndpoint ?? clearDaemonEndpoint)(endpoint.pid);
    return null;
  }
  const requestedChannel = options.channelId ?? "wechat";
  const endpointChannel = endpoint.channelId ?? "wechat";
  if (requestedChannel !== endpointChannel) {
    throw new Error(
      `${endpointChannel}-daemon is running for ${endpoint.cwd}. Stop it before starting the ${requestedChannel} channel.`,
    );
  }
  return endpoint;
}

/**
 * The channel daemon this launcher joins. When none is running, start an
 * ephemeral one (single-bridge mode) and wait for it to answer.
 */
export async function connectToDaemon(
  options: LocalCompanionStartCliOptions,
  deps: DaemonConnectionDeps = {},
): Promise<DaemonEndpoint> {
  const running = await findLiveDaemon(options, deps);
  if (running) {
    return running;
  }
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  // An approved restart briefly removes the endpoint while the resident daemon
  // swaps processes. Starting an ephemeral daemon in that gap makes it own the
  // endpoint and strands the resident's windows; wait for the resident instead.
  const restartLock = (deps.readRestartLock ?? readDaemonRestartLock)();
  if (restartLock) {
    const waitDeadline = Math.min(restartLock.expiresAtMs, Date.now() + 30_000);
    log(
      options,
      `Bridge restart in progress; waiting up to ${Math.max(1, Math.ceil((waitDeadline - Date.now()) / 1000))}s for it to come back...`,
    );
    while (Date.now() < waitDeadline) {
      await sleep(250);
      const restarted = await findLiveDaemon(options, deps);
      if (restarted) {
        return restarted;
      }
    }
  }
  log(options, `Starting ${options.channelId ?? "wechat"} bridge for ${options.cwd}...`);
  (deps.startDaemon ?? startEphemeralDaemon)(options);
  const deadline = Date.now() + Math.max(options.timeoutMs, DAEMON_START_TIMEOUT_MS);
  while (Date.now() < deadline) {
    await sleep(250);
    const started = await findLiveDaemon(options, deps);
    if (started) {
      return started;
    }
  }
  throw new Error(
    `The ${options.channelId ?? "wechat"} bridge did not start within ${Math.round(DAEMON_START_TIMEOUT_MS / 1000)}s. Check ${BRIDGE_LOG_FILE}.`,
  );
}

export type DaemonSlotClaim = {
  created: boolean;
  activated: boolean;
  /** Numbered window the daemon assigned; absent from older daemons. */
  instance?: number;
  /** The bridge mode refused another window (see bridge-mode.ts). */
  refused?: "type_already_open" | "instance_mode_type_locked";
  /** Older daemons: the window is already open. */
  alreadyRunning?: boolean;
  sharedThreadId?: string;
};

/** Ask the daemon for this directory's slot; the CLI then runs in this terminal. */
export async function claimDaemonSlot(
  options: LocalCompanionStartCliOptions,
  endpoint: DaemonEndpoint,
  deps: Pick<DaemonConnectionDeps, "sendRequest"> = {},
): Promise<DaemonSlotClaim> {
  const response: DaemonResponse = await (deps.sendRequest ?? sendDaemonRequest)(
    endpoint,
    {
      command: "ensure_slot",
      adapter: options.adapter,
      cwd: options.cwd,
      profile: options.profile,
      cliArgs: options.cliArgs,
      openVisible: false,
      sessionStartMode: options.sessionStartMode,
      boundToWindow: true,
    },
    { timeoutMs: ENSURE_SLOT_TIMEOUT_MS },
  );
  if (!response.ok) {
    throw new Error(
      `The ${options.channelId ?? "wechat"} bridge could not prepare ${options.adapter} for ${options.cwd}: ${response.error ?? "no response"}. Check ${BRIDGE_LOG_FILE}.`,
    );
  }
  return response.result as DaemonSlotClaim;
}

export async function runVisibleClient(
  options: LocalCompanionStartCliOptions,
  runners: VisibleClientRunners = {},
  slotInstance?: number,
): Promise<number> {
  // Keep the foreground client in-process so Windows does not briefly flash an
  // extra bootstrap console before the real companion UI appears.
  if (options.adapter === "codex") {
    return await (runners.codexRemoteClient ?? runCodexRemoteClient)({
      cwd: options.cwd,
      slotInstance,
      cliArgs: options.cliArgs,
      // Codex only knows restore and fresh; `latest` is Claude's default.
      sessionStartMode: options.sessionStartMode === "restore" ? "restore" : "new",
    });
  }

  return await (runners.localCompanion ?? runLocalCompanion)({
    adapter: options.adapter,
    cwd: options.cwd,
    slotInstance,
    sessionStartMode: options.sessionStartMode,
    ...(options.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : {}),
    ...(options.resumeTranscriptPath
      ? { resumeTranscriptPath: options.resumeTranscriptPath }
      : {}),
    cliArgs: options.cliArgs,
  });
}

export async function ensureCompanionStartWechatCredentials(
  adapter: LocalCompanionLaunchAdapter,
  ensureCredentials: EnsureWechatCredentialsFn = ensureWechatCredentials,
): Promise<void> {
  await ensureCredentials({
    requireUserId: true,
    validateExisting: true,
    log: (message) => log({ adapter, channelId: "wechat" }, message),
  });
}

const channelCredentialSetups = {
  wechat: async (options) => {
    await ensureCompanionStartWechatCredentials(options.adapter);
  },
  wecom: async (options) => {
    await ensureWecomAccount({
      log: (message) => log(options, message),
    });
  },
  telegram: async (options) => {
    await ensureTelegramAccount({
      log: (message) => log(options, message),
    });
  },
} satisfies Record<
  Exclude<BridgeChannelId, "local">,
  (options: Pick<LocalCompanionStartCliOptions, "adapter" | "channelId">) => Promise<void>
>;

export async function ensureCompanionStartChannelCredentials(
  options: Pick<LocalCompanionStartCliOptions, "adapter" | "channelId">,
): Promise<void> {
  const channelId = options.channelId ?? "wechat";
  if (channelId === "local") {
    throw new Error("The local channel does not support companion launchers.");
  }
  await channelCredentialSetups[channelId](options);
}

/**
 * Transcript of an explicitly requested Claude session. A launcher may only
 * open sessions of the workspace it runs in, so a foreign id fails here with
 * the directory the operator needs instead of a Claude window that cannot
 * resume.
 */
export function resolveExplicitResumeTranscript(
  options: Pick<
    LocalCompanionStartCliOptions,
    "cwd" | "resumeSessionId" | "channelId"
  >,
): string | null {
  if (!options.resumeSessionId) {
    return null;
  }
  const transcriptPath = resolveClaudeSessionTranscript(
    options.cwd,
    options.resumeSessionId,
  );
  if (!transcriptPath) {
    throw new Error(
      `No Claude session ${options.resumeSessionId} was found for ${options.cwd}. Run ${options.channelId ?? "wechat"}-claude in the directory that conversation belongs to, or check the session ID.`,
    );
  }
  return transcriptPath;
}

export async function runLocalCompanionStart(
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  if (argv.includes("--doctor")) {
    const { runDoctorCheck } = await import("../utils/doctor.ts");
    await runDoctorCheck(argv, { mode: "bridge" });
    return 0;
  }

  const options = parseCliArgs(argv);
  const resumeTranscriptPath = resolveExplicitResumeTranscript(options);
  if (resumeTranscriptPath) {
    options.resumeTranscriptPath = resumeTranscriptPath;
    log(options, `Opening Claude session ${options.resumeSessionId?.slice(0, 12)}...`);
  }
  await ensureCompanionStartChannelCredentials(options);

  if (options.attachCurrentSession) {
    return await runAttachCurrentSession(options);
  }

  const endpoint = await connectToDaemon(options);
  const claim = await claimDaemonSlot(options, endpoint);
  const refusal = describeClaimRefusal(options, claim);
  if (refusal) {
    log(options, refusal);
    return 1;
  }
  return await runVisibleClient(options, {}, claim.instance);
}

/** Terminal text for a window the bridge mode refused, or null. */
export function describeClaimRefusal(
  options: Pick<LocalCompanionStartCliOptions, "adapter" | "cwd" | "channelId">,
  claim: DaemonSlotClaim,
): string | null {
  const channel = options.channelId ?? "wechat";
  if (claim.refused === "instance_mode_type_locked") {
    return `The ${channel} bridge is running several windows of one CLI type in ${options.cwd}, so ${options.adapter} cannot join this directory. Run ${channel}-${options.adapter} in another directory, or close those windows first.`;
  }
  if (claim.refused === "type_already_open" || claim.alreadyRunning) {
    return `${options.adapter} is already running for ${options.cwd} in another terminal, and this bridge runs several CLI types. Use that window, close it and run this command again, or run ${channel}-${options.adapter} in another directory.`;
  }
  return null;
}

export function formatAttachedBridgeMessage(
  options: Pick<LocalCompanionStartCliOptions, "cwd" | "channelId">,
  sharedThreadId: string,
): string {
  return `Attached Codex daemon thread ${sharedThreadId.slice(0, 8)} for ${options.cwd}. ${getBridgeChannelDisplayName(options.channelId ?? "wechat")} forwarding is active; the visible Codex session keeps running unchanged.`;
}

/**
 * Attach flow: bind the selected channel to the live Codex shared-daemon
 * session in the workspace. The bridge daemon (started if needed) adds a
 * codex slot without a window — the owning Codex TUI stays as-is — and
 * reports the thread it joined.
 */
async function runAttachCurrentSession(
  options: LocalCompanionStartCliOptions,
  deps: DaemonConnectionDeps = {},
): Promise<number> {
  const socketPath = resolveCodexDaemonControlSocketPath();
  if (!fs.existsSync(socketPath)) {
    throw new Error(
      `No shared Codex app-server daemon socket at ${socketPath}. Attach mode requires Codex >= 0.162 with its shared background server (the default). Sessions started with --no-daemon, --oss, or a --profile, and desktop-app embedded sessions, cannot be attached.`,
    );
  }

  const endpoint = await connectToDaemon(options, deps);
  const claim = await attachDaemonSlot(options, endpoint, deps);
  const refusal = describeClaimRefusal(options, claim);
  if (refusal) {
    log(options, refusal);
    return 1;
  }
  if (!claim.sharedThreadId) {
    throw new Error(
      `The ${options.channelId ?? "wechat"} bridge attached no Codex thread for ${options.cwd}. Check ${BRIDGE_LOG_FILE}.`,
    );
  }
  log(options, formatAttachedBridgeMessage(options, claim.sharedThreadId));
  return 0;
}

/** Ask the daemon for a windowless codex slot attached to a live thread. */
export async function attachDaemonSlot(
  options: LocalCompanionStartCliOptions,
  endpoint: DaemonEndpoint,
  deps: Pick<DaemonConnectionDeps, "sendRequest"> = {},
): Promise<DaemonSlotClaim> {
  const response: DaemonResponse = await (deps.sendRequest ?? sendDaemonRequest)(
    endpoint,
    {
      command: "ensure_slot",
      adapter: "codex",
      cwd: options.cwd,
      profile: options.profile,
      openVisible: false,
      sessionStartMode: "new",
      codexAttach: options.codexThreadId ? { threadId: options.codexThreadId } : {},
    },
    { timeoutMs: ENSURE_SLOT_TIMEOUT_MS },
  );
  if (!response.ok) {
    throw new Error(
      `The ${options.channelId ?? "wechat"} bridge could not attach Codex for ${options.cwd}: ${response.error ?? "no response"}. Check ${BRIDGE_LOG_FILE}.`,
    );
  }
  return response.result as DaemonSlotClaim;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  try {
    const exitCode = await runLocalCompanionStart(argv);
    process.exit(exitCode);
  } catch (error) {
    // Argument validation may fail; retain the wrapper's channel and adapter
    // without running the failing parser again.
    const adapterIndex = argv.lastIndexOf("--adapter");
    const adapterValue = adapterIndex >= 0 ? argv[adapterIndex + 1] : undefined;
    const adapter = adapterValue && ["codex", "claude", "opencode", "pi"].includes(adapterValue)
      ? adapterValue as LocalCompanionLaunchAdapter
      : DEFAULT_ADAPTER;
    const channelIndex = argv.lastIndexOf("--channel");
    const channelId = normalizeBridgeChannelId(channelIndex >= 0 ? argv[channelIndex + 1] : undefined);
    log({ adapter, channelId }, error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

const isDirectRun = isDirectModuleRun(
  import.meta.url,
  process.argv,
  (import.meta as ImportMeta & { main?: boolean }).main,
);
if (isDirectRun) {
  void main();
}
