// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import { NativeTerminalControl, readClaudeContextUsage, readClaudePermissionMode } from "./native-terminal-control.ts";
import { ClaudeNativeControls } from "./claude-native-controls.ts";
import { ClaudeQuestionPickerControl, claudeQuestionMode } from "./claude-question-picker.ts";
import { preferHookQuestionChannel, startScreenLockWatcher, stopScreenLockWatcher } from "./screen-lock.ts";
import { ClaudeRewindControl } from "./claude-rewind-control.ts";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { buildLocalCompanionToken } from "../companion/local-companion-link.ts";
import { t } from "../i18n/index.ts";
import { getInstalledPackageName } from "../utils/version-checker.ts";
import { ensureWorkspaceChannelDir } from "../wechat/channel-config.ts";
import {
  buildClaudeFailureMessage,
  buildClaudeHookScript,
  buildClaudeHookSettings,
  buildClaudeUserInputRequest,
  buildClaudeUserInputHookOutput,
  buildClaudePermissionDecisionHookOutput,
  buildClaudePermissionApprovalRequest,
  extractClaudeAssistantMessageText,
  extractClaudeResumeConversationId,
  extractClaudeTranscriptFinalReply,
  findInjectedClaudePromptIndex,
  getClaudePermissionAutoResponse,
  getClaudeToolCallKey,
  getClaudeOutboundAttachmentDenyMessage,
  matchesInjectedClaudePrompt,
  normalizeClaudeAssistantMessage,
  parseClaudeHookPayload,
  readClaudeTranscriptLastAssistantText,
  readClaudeTranscriptPromptsSince,
  type ClaudeHookPayload,
  type PendingInjectedClaudePrompt,
} from "./claude-hooks.ts";
import type {
  ApprovalDecision,
  ApprovalResolveOptions,
  BridgeContextUsage,
  BridgeNoticeLevel,
  BridgeModelOption,
  BridgeResumeSessionCandidate,
  BridgeRewindPoint,
  BridgeThreadSwitchReason,
  BridgeThreadSwitchSource,
  BridgeTurnOrigin,
  UserInputRequest,
} from "./bridge-types.ts";
import { normalizeOutput, nowIso, truncatePreview } from "../core/text-utils.ts";
import { AbstractPtyAdapter } from "./bridge-adapters.core.ts";
import * as shared from "./bridge-adapters.shared.ts";

type AdapterOptions = shared.AdapterOptions;
type ClaudePendingHookApproval = shared.ClaudePendingHookApproval;

const {
  CLAUDE_HOOK_LISTEN_HOST,
  DEFAULT_COLS,
  DEFAULT_ROWS,
  MODULE_DIR,
  buildClaudeCliArgs,
  delay,
  isClaudeInvalidResumeError,
  quotePosixCommandArg,
  quoteWindowsCommandArg,
  shouldIncludeClaudeNoAltScreen,
} = shared;

const CLAUDE_COMPACT_OUTPUT_LINE_RE =
  /^Compacted(?:\s*\(.*full summary.*\))?$/i;
const CLAUDE_COMPACT_FAILURE_RE =
  /Error:\s*Error during compaction:|(?:^|\b)API Error:|\b(?:compact|compaction)\s+failed\b|^Error:/i;
const CLAUDE_COMPACT_DEDUP_MS = 2_000;
const CLAUDE_BRACKETED_PASTE_START = "\u001b[200~";
const CLAUDE_BRACKETED_PASTE_END = "\u001b[201~";
const CLAUDE_REMOTE_ENTER_DELAY_MS = 40;
/**
 * Extra Enters when Claude has not acknowledged the message yet. A session
 * that is still settling swallows the first ones, so the budget has to outlast
 * a slow first render rather than stop after a fixed second.
 */
const CLAUDE_REMOTE_ENTER_RETRY_DELAYS_MS = [200, 500, 1_000, 2_000, 3_000, 5_000] as const;
/** How many times a message Claude never acknowledged is re-typed from scratch. */
const CLAUDE_UNCONFIRMED_RECOVERY_LIMIT = 2;
const CLAUDE_INTERACTIVE_READY_TIMEOUT_MS = 10_000;
/**
 * How long to keep holding remote input after SessionStart. Claude's hook
 * fires before the composer accepts text, and a message typed in that window
 * is written to the PTY and then dropped without a UserPromptSubmit.
 */
const CLAUDE_COMPOSER_SETTLE_MS = 2_500;
const CLAUDE_STARTUP_OUTPUT_BUFFER_LIMIT = 4_000;
const CLAUDE_SESSION_METADATA_READ_BYTES = 64 * 1024;
const CLAUDE_MAX_SANITIZED_PROJECT_PATH = 200;
const CLAUDE_RESUME_TIMEOUT_MS = 30_000;
const CLAUDE_SESSION_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Whether `value` has the shape of a Claude Code session id. */
export function isClaudeSessionId(value: string): boolean {
  return CLAUDE_SESSION_ID_RE.test(value.trim());
}

type ClaudeSessionIndexEntry = {
  sessionId?: string;
  fullPath?: string;
  firstPrompt?: string;
  created?: string;
  modified?: string;
  projectPath?: string;
  isSidechain?: boolean;
  customTitle?: string;
  summary?: string;
};

type ClaudeSessionMetadata = {
  /** Every directory the session ever reported, including nested ones. */
  cwds: Set<string>;
  isSidechain?: boolean;
  customTitle?: string;
  aiTitle?: string;
  lastPrompt?: string;
  summary?: string;
  firstPrompt?: string;
  lastTimestampMs: number;
};

type ClaudePendingResume = {
  targetConversationId: string;
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  sessionEndObserved: boolean;
};

type ClaudeInteractiveReadyWaiter = {
  resolve: () => void;
  reject: (error: Error) => void;
};

function isClaudeWorkspaceTrustPrompt(text: string): boolean {
  const compact = text.replace(/\s+/g, " ").trim();
  return (
    /Accessing workspace:/i.test(compact) &&
    /Quick safety check:/i.test(compact) &&
    /project you created or one you trust/i.test(compact) &&
    /I trust this folder/i.test(compact)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function expandHomePath(value: string): string {
  if (value === "~") {
    return os.homedir();
  }
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function normalizeComparablePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isSameClaudePath(left: string, right: string): boolean {
  return normalizeComparablePath(left) === normalizeComparablePath(right);
}

/**
 * Whether a session belongs to `cwd`. A session started in `cwd` keeps
 * reporting that directory, but its later entries can name a nested working
 * directory (a subproject the agent cd'd into). Treating those as "another
 * project" hid exactly the sessions a running window was using.
 */
function isClaudeSessionInDirectory(sessionCwd: string, cwd: string): boolean {
  const session = normalizeComparablePath(sessionCwd);
  const workspace = normalizeComparablePath(cwd);
  if (session === workspace) {
    return true;
  }
  const separator = path.sep;
  return session.startsWith(workspace.endsWith(separator) ? workspace : workspace + separator);
}

function getClaudeConfigDirectory(
  env: Record<string, string | undefined>,
): string {
  const custom = env.CLAUDE_CONFIG_DIR;
  return custom
    ? path.resolve(expandHomePath(custom))
    : path.join(env.USERPROFILE || env.HOME || os.homedir(), ".claude");
}

function sanitizeClaudeProjectPath(cwd: string): string {
  return path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, "-");
}

type ClaudeUsage = {
  input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
};

const CLAUDE_TRANSCRIPT_TAIL_BYTES = 256 * 1024;

/** Last assistant usage in a transcript, read from its tail only. */
export function readLastClaudeUsage(transcriptPath: string): ClaudeUsage | null {
  try {
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile() || stat.size === 0) {
      return null;
    }
    const readBytes = Math.min(stat.size, CLAUDE_TRANSCRIPT_TAIL_BYTES);
    const buffer = Buffer.alloc(readBytes);
    const fd = fs.openSync(transcriptPath, "r");
    try {
      fs.readSync(fd, buffer, 0, readBytes, stat.size - readBytes);
    } finally {
      fs.closeSync(fd);
    }
    const lines = buffer.toString("utf8").split("\n");
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]?.trim();
      if (!line || !line.startsWith("{")) {
        continue;
      }
      try {
        const entry = JSON.parse(line) as {
          type?: string;
          message?: { usage?: ClaudeUsage };
        };
        if (entry.type === "assistant" && entry.message?.usage) {
          return entry.message.usage;
        }
      } catch {
        // A tail read can start mid-line; skip it.
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** `0/1.0M` -> 1_000_000. */
export function parseClaudeContextWindow(detail: string | undefined): number | null {
  const match = /\/\s*([\d.]+)\s*([kKmM]?)/.exec(detail ?? "");
  if (!match) {
    return null;
  }
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) {
    return null;
  }
  const unit = match[2]?.toLowerCase();
  return unit === "m" ? value * 1_000_000 : unit === "k" ? value * 1_000 : value;
}

export function formatClaudeTokenCount(value: number): string {
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1)}M`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1)}k`;
  }
  return String(Math.round(value));
}

export function buildClaudeProjectSessionDirectory(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
): string {
  return path.join(
    getClaudeConfigDirectory(env),
    "projects",
    sanitizeClaudeProjectPath(cwd),
  );
}

function readClaudeSessionSegments(filePath: string): string[] {
  const stat = fs.statSync(filePath);
  const fd = fs.openSync(filePath, "r");
  try {
    const headLength = Math.min(stat.size, CLAUDE_SESSION_METADATA_READ_BYTES);
    const headBuffer = Buffer.alloc(headLength);
    fs.readSync(fd, headBuffer, 0, headLength, 0);
    const tailStart = Math.max(0, stat.size - CLAUDE_SESSION_METADATA_READ_BYTES);
    const tailLength = stat.size - tailStart;
    const tailBuffer = Buffer.alloc(tailLength);
    fs.readSync(fd, tailBuffer, 0, tailLength, tailStart);
    return [headBuffer.toString("utf8"), tailBuffer.toString("utf8")];
  } finally {
    fs.closeSync(fd);
  }
}

function extractClaudeUserMessageText(value: unknown): string {
  if (typeof value === "string") {
    return normalizeOutput(value).trim();
  }
  if (!Array.isArray(value)) {
    return "";
  }
  return normalizeOutput(
    value
      .filter((item): item is Record<string, unknown> => isRecord(item))
      .filter((item) => item.type === "text" && typeof item.text === "string")
      .map((item) => item.text as string)
      .join("\n"),
  ).trim();
}

function readClaudeSessionMetadata(filePath: string): ClaudeSessionMetadata {
  const metadata: ClaudeSessionMetadata = { cwds: new Set(), lastTimestampMs: 0 };
  const seenLines = new Set<string>();
  for (const segment of readClaudeSessionSegments(filePath)) {
    for (const rawLine of segment.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || seenLines.has(line)) {
        continue;
      }
      seenLines.add(line);
      try {
        const entry = JSON.parse(line) as unknown;
        if (!isRecord(entry)) {
          continue;
        }
        if (typeof entry.cwd === "string") {
          metadata.cwds.add(entry.cwd);
        }
        if (entry.isSidechain === false) {
          metadata.isSidechain = false;
        } else if (entry.isSidechain === true && metadata.isSidechain === undefined) {
          metadata.isSidechain = true;
        }
        if (entry.type === "custom-title" && typeof entry.customTitle === "string") {
          metadata.customTitle = normalizeOutput(entry.customTitle).trim();
        } else if (entry.type === "ai-title" && typeof entry.aiTitle === "string") {
          metadata.aiTitle = normalizeOutput(entry.aiTitle).trim();
        } else if (entry.type === "last-prompt" && typeof entry.lastPrompt === "string") {
          metadata.lastPrompt = normalizeOutput(entry.lastPrompt).trim();
        } else if (entry.type === "summary" && typeof entry.summary === "string") {
          metadata.summary = normalizeOutput(entry.summary).trim();
        } else if (
          !metadata.firstPrompt &&
          entry.type === "user" &&
          isRecord(entry.message)
        ) {
          metadata.firstPrompt = extractClaudeUserMessageText(entry.message.content);
        }
        if (typeof entry.timestamp === "string") {
          const timestampMs = Date.parse(entry.timestamp);
          if (Number.isFinite(timestampMs)) {
            metadata.lastTimestampMs = Math.max(metadata.lastTimestampMs, timestampMs);
          }
        }
      } catch {
        // Head/tail segments can begin or end with a partial JSONL line.
      }
    }
  }
  return metadata;
}

function readClaudeSessionIndex(
  projectDir: string,
  cwd: string,
): Map<string, ClaudeSessionIndexEntry> {
  const indexPath = path.join(projectDir, "sessions-index.json");
  if (!fs.existsSync(indexPath)) {
    return new Map();
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8")) as unknown;
    if (!isRecord(parsed)) {
      return new Map();
    }
    if (typeof parsed.originalPath === "string" && !isSameClaudePath(parsed.originalPath, cwd)) {
      return new Map();
    }
    const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
    return new Map(
      entries
        .filter((entry): entry is ClaudeSessionIndexEntry => isRecord(entry))
        .filter((entry) => typeof entry.sessionId === "string")
        .map((entry) => [entry.sessionId!, entry]),
    );
  } catch {
    return new Map();
  }
}

function findClaudeProjectSessionDirectories(
  cwd: string,
  env: Record<string, string | undefined>,
): string[] {
  const projectsDir = path.join(getClaudeConfigDirectory(env), "projects");
  const direct = buildClaudeProjectSessionDirectory(cwd, env);
  const results = new Set<string>();
  if (fs.existsSync(direct)) {
    results.add(direct);
  }
  const sanitized = sanitizeClaudeProjectPath(cwd);
  if (sanitized.length <= CLAUDE_MAX_SANITIZED_PROJECT_PATH || !fs.existsSync(projectsDir)) {
    return [...results];
  }
  const prefix = sanitized.slice(0, CLAUDE_MAX_SANITIZED_PROJECT_PATH);
  for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.startsWith(`${prefix}-`)) {
      results.add(path.join(projectsDir, entry.name));
    }
  }
  return [...results];
}

function summarizeClaudeSessionFile(
  filePath: string,
  cwd: string,
  indexEntry?: ClaudeSessionIndexEntry,
): BridgeResumeSessionCandidate | null {
  const sessionId = path.basename(filePath, ".jsonl");
  if (!CLAUDE_SESSION_ID_RE.test(sessionId)) {
    return null;
  }
  try {
    const metadata = readClaudeSessionMetadata(filePath);
    const belongsToCwd =
      (typeof indexEntry?.projectPath === "string" &&
        isSameClaudePath(indexEntry.projectPath, cwd)) ||
      [...metadata.cwds].some((sessionCwd) => isClaudeSessionInDirectory(sessionCwd, cwd));
    if (!belongsToCwd || indexEntry?.isSidechain === true || metadata.isSidechain === true) {
      return null;
    }
    const indexedModifiedMs =
      typeof indexEntry?.modified === "string" ? Date.parse(indexEntry.modified) : 0;
    const updatedMs =
      metadata.lastTimestampMs ||
      (Number.isFinite(indexedModifiedMs) ? indexedModifiedMs : 0) ||
      fs.statSync(filePath).mtimeMs;
    const title =
      metadata.customTitle ||
      indexEntry?.customTitle ||
      metadata.aiTitle ||
      metadata.lastPrompt ||
      indexEntry?.summary ||
      metadata.summary ||
      indexEntry?.firstPrompt ||
      metadata.firstPrompt;
    if (!title) {
      return null;
    }
    return {
      sessionId,
      title: truncatePreview(title, 120),
      lastUpdatedAt: new Date(updatedMs).toISOString(),
      source: "claude",
    };
  } catch {
    return null;
  }
}

export function listClaudeResumeSessions(
  cwd: string,
  limit = 10,
  env: Record<string, string | undefined> = process.env,
): BridgeResumeSessionCandidate[] {
  const candidates: BridgeResumeSessionCandidate[] = [];
  for (const projectDir of findClaudeProjectSessionDirectories(cwd, env)) {
    const index = readClaudeSessionIndex(projectDir, cwd);
    for (const entry of fs.readdirSync(projectDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".jsonl")) {
        continue;
      }
      const sessionId = path.basename(entry.name, ".jsonl");
      const candidate = summarizeClaudeSessionFile(
        path.join(projectDir, entry.name),
        cwd,
        index.get(sessionId),
      );
      if (candidate) {
        candidates.push(candidate);
      }
    }
  }
  return candidates
    .sort((left, right) => Date.parse(right.lastUpdatedAt) - Date.parse(left.lastUpdatedAt))
    .slice(0, Math.max(1, limit));
}

/**
 * Transcript of a Claude session in this workspace, looked up by id. Unlike
 * `findClaudeResumeSessionFile` this only checks that the file exists: an
 * explicit session id can be opened before it has any title text to show.
 */
export function resolveClaudeSessionTranscript(
  cwd: string,
  sessionId: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  for (const projectDir of findClaudeProjectSessionDirectories(cwd, env)) {
    const filePath = path.join(projectDir, `${sessionId}.jsonl`);
    if (fs.existsSync(filePath)) {
      return filePath;
    }
  }
  return null;
}

function findClaudeResumeSessionFile(
  cwd: string,
  sessionId: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  for (const projectDir of findClaudeProjectSessionDirectories(cwd, env)) {
    const filePath = path.join(projectDir, `${sessionId}.jsonl`);
    if (
      fs.existsSync(filePath) &&
      summarizeClaudeSessionFile(
        filePath,
        cwd,
        readClaudeSessionIndex(projectDir, cwd).get(sessionId),
      )
    ) {
      return filePath;
    }
  }
  return null;
}

export function normalizeClaudeProjectConfigKey(cwd: string): string {
  return path.resolve(cwd).replace(/\\/g, "/");
}

export function ensureClaudeWorkspaceTrustAccepted(
  cwd: string,
  homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir(),
): boolean {
  const configPath = path.join(homeDir, ".claude.json");
  let config: Record<string, unknown> = {};

  try {
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, "utf8");
      config = raw.trim() ? JSON.parse(raw) as Record<string, unknown> : {};
    }
  } catch {
    return false;
  }

  if (!isRecord(config)) {
    return false;
  }

  const projectKey = normalizeClaudeProjectConfigKey(cwd);
  const projects = isRecord(config.projects) ? config.projects : {};
  const currentProject = isRecord(projects[projectKey])
    ? projects[projectKey]
    : {};
  if (currentProject.hasTrustDialogAccepted === true) {
    return false;
  }

  const nextConfig = {
    ...config,
    projects: {
      ...projects,
      [projectKey]: {
        ...currentProject,
        hasTrustDialogAccepted: true,
      },
    },
  };
  const tempPath = `${configPath}.tmp-${process.pid}-${Date.now()}`;

  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(nextConfig, null, 2)}\n`, "utf8");
    fs.renameSync(tempPath, configPath);
    return true;
  } catch {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Best effort cleanup.
    }
    return false;
  }
}

export class ClaudeCompanionAdapter extends AbstractPtyAdapter {
  private hookServer: net.Server | null = null;
  private hookPort: number | null = null;
  private hookToken: string | null = null;
  private runtimeSessionId: string | null;
  private resumeConversationId: string | null;
  private transcriptPath: string | null;
  private pendingInjectedInputs: PendingInjectedClaudePrompt[] = [];
  private localTerminalInputListener: ((chunk: string | Buffer) => void) | null = null;
  private resizeListener: (() => void) | null = null;
  private settingsFilePath: string | null = null;
  private hookErrorLogPath: string | null = null;
  private hookReceivedCount = 0;
  private hookHealthCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly resolvingHookApprovals = new Set<string>();
  private readonly pendingHookUserInputs = new Map<string, {
    socket: net.Socket | null;
    payload: ClaudeHookPayload;
    request: UserInputRequest;
    origin?: BridgeTurnOrigin;
    /** The hook was answered at once; the answer must go to the native panel. */
    nativePanel?: boolean;
  }>();
  private readonly resolvingHookUserInputs = new Set<string>();
  private readonly pendingHookApprovals = new Map<string, ClaudePendingHookApproval>();
  /** Tool calls whose questions were already answered, so a late duplicate hook is ignored. */
  private readonly answeredUserInputToolCalls = new Set<string>();
  /** Recently answered question sets, keyed by their content, for reports that change tool_use_id. */
  private readonly answeredQuestionFingerprints = new Map<string, number>();
  private recoveringInvalidResume = false;
  private latestSessionResolved = false;
  private restoredSessionAnnounced = false;
  private lastCompactCompletionAtMs = 0;
  private startupOutputBuffer = "";
  private hasAutoConfirmedWorkspaceTrustPrompt = false;
  private pendingResume: ClaudePendingResume | null = null;
  private localResumeSessionEndObserved = false;
  private interactiveReady = true;
  private interactiveReadyTimer: ReturnType<typeof setTimeout> | null = null;
  private composerSettleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Resets on every acknowledged message; bounds the re-type path. */
  private unconfirmedRecoveryAttempts = 0;
  private readonly interactiveReadyWaiters = new Set<ClaudeInteractiveReadyWaiter>();
  private remoteSubmitRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private remoteSubmitRetryIndex = 0;
  private remoteSubmitText: string | null = null;

  private readonly terminalControl: NativeTerminalControl = new NativeTerminalControl({
    write: (text) => this.writeToPty(text),
    identity: () => JSON.stringify([this.state.pid, this.runtimeSessionId, this.resumeConversationId]),
    isPromptEmpty: () => readClaudePermissionMode(this.terminalControl.text) !== null,
    assertReady: () => {
      if (!this.pty || this.state.status !== "idle" || this.pendingApproval || this.pendingResume) {
        throw new Error(t("adapter.claude.controlsIdle"));
      }
    },
  });
  private readonly nativeControls = new ClaudeNativeControls(this.terminalControl, () => this.resumeConversationId ?? this.runtimeSessionId ?? "");
  private readonly questionPicker = new ClaudeQuestionPickerControl(this.terminalControl);
  private readonly rewindControl = new ClaudeRewindControl(
    this.terminalControl,
    () => this.transcriptPath,
  );

  override async listModels(): Promise<BridgeModelOption[]> { return this.nativeControls.listModels(); }
  override async selectModel(modelId: string): Promise<BridgeModelOption> { return this.nativeControls.selectModel(modelId); }
  override async setPlanMode(enabled: boolean): Promise<boolean> { return this.nativeControls.setPlanMode(enabled); }
  async getPermissionMode(): Promise<string | null> { return this.nativeControls.getPermissionMode(); }
  async setPermissionMode(mode: string): Promise<string> { return this.nativeControls.setPermissionMode(mode); }
  async getContextUsage(): Promise<BridgeContextUsage | null> {
    await this.terminalControl.flush();
    const footer = readClaudeContextUsage(this.terminalControl.text);
    if (!footer) {
      return null;
    }
    // Claude's footer reports 0% after a resume even when the transcript is
    // large; the last assistant usage is the reliable number then.
    if (footer.percent > 0) {
      return footer;
    }
    return this.readTranscriptContextUsage(footer) ?? footer;
  }

  private readTranscriptContextUsage(
    footer: BridgeContextUsage,
  ): BridgeContextUsage | null {
    if (!this.transcriptPath) {
      return null;
    }
    const usage = readLastClaudeUsage(this.transcriptPath);
    if (!usage) {
      return null;
    }
    const input =
      (usage.input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0);
    const window = parseClaudeContextWindow(footer.detail);
    if (!window || input <= 0) {
      return null;
    }
    return {
      percent: Math.round((input / window) * 100),
      detail: `${formatClaudeTokenCount(input)}/${formatClaudeTokenCount(window)}`,
    };
  }
  async listRewindPoints(): Promise<BridgeRewindPoint[]> { return this.rewindControl.list(); }
  async rewindTo(index: number): Promise<void> {
    await this.rewindControl.rewindTo(index);
    // The CLI cut the conversation back; nothing from the old turn is live.
    this.clearRemoteSubmitRetry();
    this.pendingInjectedInputs = [];
    this.hasAcceptedInput = false;
    this.currentPreview = "(idle)";
    this.state.activeTurnOrigin = undefined;
    this.setStatus("idle");
  }

  constructor(options: AdapterOptions) {
    super(options);
    this.state.supportsApprovalRequestIds = true;
    this.state.supportsUserInputRequestIds = true;
    this.state.pendingUserInput = null;
    this.state.pendingApprovals = [];
    this.state.pendingApproval = null;
    const shouldRestoreInitialSession = options.sessionStartMode !== "new";
    this.runtimeSessionId = shouldRestoreInitialSession
      ? options.initialSharedSessionId ?? options.initialSharedThreadId ?? null
      : null;
    this.resumeConversationId = shouldRestoreInitialSession
      ? options.initialResumeConversationId ?? null
      : null;
    this.transcriptPath = shouldRestoreInitialSession
      ? options.initialTranscriptPath ?? null
      : null;
    if (this.runtimeSessionId) {
      this.state.sharedSessionId = this.runtimeSessionId;
      this.state.activeRuntimeSessionId = this.runtimeSessionId;
    }
    if (this.resumeConversationId) {
      this.state.resumeConversationId = this.resumeConversationId;
    }
    if (this.transcriptPath) {
      this.state.transcriptPath = this.transcriptPath;
    }
  }

  override async start(): Promise<void> {
    if (this.pty) {
      return;
    }

    this.beginInteractiveReadinessWait();
    this.startupOutputBuffer = "";
    this.hasAutoConfirmedWorkspaceTrustPrompt = false;
    ensureClaudeWorkspaceTrustAccepted(this.options.cwd);
    this.resolveLatestSession();
    this.announceRestoredSession();

    // Validate transcript file exists before launching Claude CLI.
    // After a compact, the old transcript is deleted and the persisted
    // resumeConversationId becomes invalid, causing --resume to crash.
    if (this.transcriptPath) {
      try {
        fs.accessSync(this.transcriptPath);
      } catch {
        this.emitClaudeNotice(
          `Conversation transcript "${this.transcriptPath}" no longer exists (likely after compact). Starting fresh session.`,
          "warning",
        );
        this.transcriptPath = null;
        this.resumeConversationId = null;
        this.runtimeSessionId = null;
        this.state.transcriptPath = undefined;
        this.state.resumeConversationId = undefined;
        this.state.sharedSessionId = undefined;
        this.state.activeRuntimeSessionId = undefined;
      }
    }

    try {
      await this.startHookServer();
      await super.start();
      if (!this.interactiveReady) {
        this.setStatus("starting", "Waiting for Claude interactive session...");
      }
    } catch (error) {
      this.rejectInteractiveReadiness(
        error instanceof Error ? error : new Error(String(error)),
      );
      await this.stopHookServer();
      throw error;
    }
  }

  /**
   * `latest` opens the most recent session this directory has, so a window
   * starts where the operator left off instead of on a blank conversation.
   * An explicit resume or a reset wins, and an unreadable session list falls
   * back to a fresh session. Runs once per adapter instance: `reset()` must
   * still produce a blank session.
   */
  private resolveLatestSession(): void {
    if (this.options.sessionStartMode !== "latest" || this.latestSessionResolved) {
      return;
    }
    this.latestSessionResolved = true;
    if (this.resumeConversationId || this.runtimeSessionId) {
      return;
    }
    try {
      const [latest] = listClaudeResumeSessions(this.options.cwd, 1);
      if (!latest?.sessionId) {
        return;
      }
      this.runtimeSessionId = latest.sessionId;
      this.resumeConversationId = latest.sessionId;
      this.state.sharedSessionId = latest.sessionId;
      this.state.resumeConversationId = latest.sessionId;
      this.state.activeRuntimeSessionId = latest.sessionId;
      const shortId = latest.sessionId.slice(0, 12);
      const title = latest.title?.trim();
      this.state.sessionTitle = title || undefined;
      const label = title && title !== latest.sessionId && title !== shortId
        ? `${truncatePreview(title, 48)} (${shortId})`
        : shortId;
      // Name the directory here: the bridge may still be a single window,
      // where slot messages carry no prefix.
      this.emitClaudeNotice(
        `[${path.basename(this.options.cwd)}]\n${t("adapter.claude.resumingLatest", { session: label })}`,
        "info",
      );
    } catch {
      // A directory without readable sessions opens a fresh one.
    }
  }

  /**
   * A restore start resumes the session the window followed before the
   * restart. Name it once, the same way a `latest` start does, so the
   * operator sees which conversation came back.
   */
  private announceRestoredSession(): void {
    if (this.options.sessionStartMode !== "restore" || this.restoredSessionAnnounced) {
      return;
    }
    this.restoredSessionAnnounced = true;
    const sessionId = this.runtimeSessionId;
    if (!sessionId) {
      return;
    }
    try {
      const sessions = listClaudeResumeSessions(this.options.cwd, 50);
      const title = sessions
        .find((candidate) => candidate.sessionId === sessionId)
        ?.title?.trim();
      this.state.sessionTitle = title || undefined;
      const shortId = sessionId.slice(0, 12);
      const label = title && title !== sessionId && title !== shortId
        ? `${truncatePreview(title, 48)} (${shortId})`
        : shortId;
      // Both restore notices name the directory the same way, including a
      // single-window bridge whose slot messages carry no prefix.
      this.emitClaudeNotice(
        `[${path.basename(this.options.cwd)}]\n${t("adapter.claude.resumingLatest", { session: label })}`,
        "info",
      );
    } catch {
      // A missing session list only costs the title.
    }
  }

  override async sendInput(text: string): Promise<void> {
    if (this.terminalControl.active) throw new Error(t("adapter.claude.controlActive"));
    if (!this.pty) {
      throw new Error(t("adapter.claude.notRunning"));
    }
    if (this.state.status === "busy") {
      throw new Error(t("adapter.claude.busy"));
    }
    if (this.pendingApproval) {
      throw new Error(t("adapter.claude.approvalPending"));
    }
    if (this.state.status === "awaiting_input") throw new Error(t("adapter.claude.inputPending"));

    await this.waitForInteractiveReadiness();
    if (!this.pty) {
      throw new Error(t("adapter.claude.notRunning"));
    }
    if (this.getState().status === "busy") {
      throw new Error(t("adapter.claude.busy"));
    }
    if (this.pendingApproval) {
      throw new Error(t("adapter.claude.approvalPending"));
    }

    if (this.getState().status === "awaiting_input") throw new Error(t("adapter.claude.inputPending"));
    const normalizedText = normalizeOutput(text).trim();
    this.clearRemoteSubmitRetry();
    this.pendingInjectedInputs.push({
      normalizedText,
      createdAtMs: Date.now(),
    });
    this.pendingInjectedInputs = this.pendingInjectedInputs.slice(-8);
    this.hasAcceptedInput = true;
    this.currentPreview = truncatePreview(text);
    this.state.lastInputAt = nowIso();
    this.state.activeTurnOrigin = "wechat";
    this.setStatus("busy");
    this.writeToPty(this.buildRemoteInputPayload(text));
    await delay(CLAUDE_REMOTE_ENTER_DELAY_MS);
    this.writeToPty("\r");
    this.armRemoteSubmitRetry(normalizedText);
  }

  override async listResumeSessions(limit = 10): Promise<BridgeResumeSessionCandidate[]> {
    return listClaudeResumeSessions(this.options.cwd, limit);
  }

  override async resumeSession(sessionId: string): Promise<void> {
    if (this.terminalControl.active) throw new Error(t("adapter.claude.sessionControlActive"));
    if (!this.pty) {
      throw new Error(t("adapter.claude.notReady"));
    }
    if (this.pendingResume) {
      throw new Error(t("adapter.claude.switching"));
    }
    if (this.pendingApproval) {
      throw new Error(t("adapter.claude.approvalPending"));
    }
    if (this.state.status === "busy" || this.state.status === "awaiting_approval") {
      throw new Error(t("adapter.claude.switchBusy"));
    }
    if (this.state.status !== "idle") {
      throw new Error(`Claude cannot switch sessions while its status is ${this.state.status}.`);
    }

    const targetConversationId = sessionId.trim();
    if (!CLAUDE_SESSION_ID_RE.test(targetConversationId)) {
      throw new Error(`Invalid Claude session ID: ${targetConversationId}`);
    }
    if (!this.resolveClaudeResumeSessionFile(targetConversationId)) {
      throw new Error(
        `No Claude session ${targetConversationId} was found for ${this.options.cwd}.`,
      );
    }
    if (this.isClaudeSessionActiveElsewhere(targetConversationId)) {
      throw new Error(
        `Claude session ${targetConversationId} is active in another Claude process. Stop it before resuming from WeChat.`,
      );
    }

    this.setStatus("starting", `Switching Claude to session ${targetConversationId.slice(0, 12)}...`);
    const completion = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingResume?.targetConversationId !== targetConversationId) {
          return;
        }
        const phase = this.pendingResume.sessionEndObserved
          ? " after the previous session ended"
          : "";
        this.pendingResume = null;
        this.setStatus("idle");
        reject(
          new Error(
            `Timed out waiting for Claude to resume session ${targetConversationId}${phase}.`,
          ),
        );
      }, CLAUDE_RESUME_TIMEOUT_MS);
      this.pendingResume = {
        targetConversationId,
        resolve,
        reject,
        timer,
        sessionEndObserved: false,
      };
    });

    this.writeToPty(`/resume ${targetConversationId}`);
    await delay(CLAUDE_REMOTE_ENTER_DELAY_MS);
    this.writeToPty("\r");
    await completion;
  }

  private isClaudeSessionActiveElsewhere(sessionId: string): boolean {
    if (sessionId === this.resumeConversationId) {
      return false;
    }
    try {
      const env = shared.buildCliEnvironment("claude");
      const target = shared.resolveSpawnTarget(this.options.command, "claude", { env });
      const result = spawnSync(
        target.file,
        [...target.args, "agents", "--json", "--cwd", this.options.cwd],
        {
          cwd: this.options.cwd,
          env,
          encoding: "utf8",
          windowsHide: true,
          timeout: 5_000,
        },
      );
      if (result.status !== 0 || !result.stdout.trim()) {
        return false;
      }
      const parsed = JSON.parse(result.stdout) as unknown;
      const sessions = Array.isArray(parsed)
        ? parsed
        : isRecord(parsed) && Array.isArray(parsed.sessions)
          ? parsed.sessions
          : [];
      return sessions.some((session) => {
        if (!isRecord(session)) {
          return false;
        }
        const candidateId =
          typeof session.id === "string"
            ? session.id
            : typeof session.sessionId === "string"
              ? session.sessionId
              : typeof session.session_id === "string"
                ? session.session_id
                : "";
        return candidateId === sessionId;
      });
    } catch {
      return false;
    }
  }

  private resolveClaudeResumeSessionFile(sessionId: string): string | null {
    return findClaudeResumeSessionFile(this.options.cwd, sessionId);
  }

  override async interrupt(): Promise<boolean> {
    this.terminalControl.cancel("The remote control operation was interrupted.");
    if (!this.pty) {
      return false;
    }
    if (this.state.status !== "busy" && this.state.status !== "awaiting_approval") {
      return false;
    }

    this.clearRemoteSubmitRetry();
    this.flushPendingClaudeHookApprovals();
    if (this.pendingApproval) {
      // The flush above answered the pending hook approval with an empty
      // response, so the mirrored request is dead. Drop it — otherwise a
      // later /confirm targets a deleted requestId and every new message is
      // rejected by a stale "approval pending" state. Mirrors what the
      // socket-close path does via handleClosedClaudeHookApproval.
      this.pendingApproval = null;
      this.state.pendingApproval = null;
      this.state.pendingApprovalOrigin = undefined;
    }
    if (this.state.status === "awaiting_approval") {
      // Return to busy so the interrupt settle path (guarded on busy) can
      // complete the turn normally.
      this.setStatus("busy");
    }
    this.writeToPty("\u0003");
    this.scheduleTaskComplete(shared.INTERRUPT_SETTLE_DELAY_MS);
    return true;
  }

  override async reset(): Promise<void> {
    if (this.terminalControl.active) throw new Error(t("adapter.claude.sessionControlActive"));
    this.rejectPendingResume(new Error("Claude was reset during session switching."));
    this.runtimeSessionId = null;
    this.resumeConversationId = null;
    this.transcriptPath = null;
    this.state.sharedSessionId = undefined;
    this.state.sharedThreadId = undefined;
    this.state.activeRuntimeSessionId = undefined;
    this.state.resumeConversationId = undefined;
    this.state.transcriptPath = undefined;
    this.state.lastSessionSwitchAt = undefined;
    this.state.lastSessionSwitchSource = undefined;
    this.state.lastSessionSwitchReason = undefined;
    await this.dispose();
    await this.start();
  }

  override async resolveApproval(
    action: ApprovalDecision,
    requestId?: string,
    options: ApprovalResolveOptions = {},
  ): Promise<boolean> {
    const id = requestId ?? this.pendingApproval?.requestId;
    if (id && this.pendingHookApprovals.has(id)) {
      const handled = await this.respondToClaudeHookApproval(id, action, options.reason);
      if (handled) {
        this.syncPendingHookApprovals();
      }
      return handled;
    }
    // Claude approvals arrive only through the PermissionRequest hook; one
    // whose hook expired is answered in the local terminal.
    return false;
  }

  override async dispose(): Promise<void> {
    this.terminalControl.cancel("Claude is shutting down.");
    this.rejectPendingResume(new Error("Claude is shutting down during session switching."));
    this.detachLocalTerminal();
    stopScreenLockWatcher();
    this.clearRemoteSubmitRetry();
    this.rejectInteractiveReadiness(new Error("Claude is shutting down."));
    this.flushPendingClaudeHookApprovals();
    await super.dispose();
    await this.stopHookServer();
  }

  protected override buildEnv(): Record<string, string> {
    const env = super.buildEnv();
    // A relay can accept the request and then stall. Claude Code would keep
    // retrying with its own defaults (ten attempts; a first-byte wait of at
    // least five minutes), so the WeChat turn stays busy long after the
    // upstream died and StopFailure never arrives. Cap the first-byte wait
    // and the retry budget so the failure surfaces while the operator waits.
    env.CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS ??= "60000";
    env.CLAUDE_CODE_MAX_RETRIES ??= "3";
    return env;
  }

  protected buildSpawnArgs(): string[] {
    if (!this.settingsFilePath) {
      throw new Error("Claude companion settings are not ready.");
    }

    return buildClaudeCliArgs({
      settingsFilePath: this.settingsFilePath,
      resumeConversationId: this.resumeConversationId,
      profile: this.options.profile,
      includeNoAltScreen: shouldIncludeClaudeNoAltScreen(this.options.command),
      extraCliArgs: this.options.extraCliArgs,
    });
  }

  protected override afterStart(): void {
    this.attachLocalTerminal();
    this.resizePtyToTerminal();
    this.startHookHealthCheck();
    startScreenLockWatcher();
  }

  protected override handleData(rawText: string): void {
    this.terminalControl.feed(rawText);
    this.renderLocalOutput(rawText);

    const text = normalizeOutput(rawText);
    if (!text) {
      return;
    }

    if (
      this.pendingResume &&
      (isClaudeInvalidResumeError(text) ||
        /Session .+ was not found|Found \d+ sessions matching|Failed to resume/i.test(text))
    ) {
      const failureLine = text
        .split("\n")
        .map((line) => line.trim())
        .find((line) => /not found|matching|failed to resume/i.test(line));
      this.rejectPendingResume(
        new Error(failureLine || "Claude could not resume the requested session."),
      );
      return;
    }

    if (
      this.resumeConversationId &&
      !this.hasAcceptedInput &&
      !this.recoveringInvalidResume &&
      isClaudeInvalidResumeError(text)
    ) {
      void this.recoverFromInvalidResume(this.resumeConversationId);
      return;
    }

    this.state.lastOutputAt = nowIso();
    if (this.maybeAutoConfirmWorkspaceTrustPrompt(text)) {
      return;
    }

    if (this.shouldTreatClaudeOutputAsCompactCompletion(text)) {
      this.completeClaudeCompact();
      return;
    }
    const compactFailure = this.extractClaudeCompactFailure(text);
    if (compactFailure) {
      this.failClaudeTurn(compactFailure);
      return;
    }

  }

  private maybeAutoConfirmWorkspaceTrustPrompt(text: string): boolean {
    if (this.hasAcceptedInput || this.hasAutoConfirmedWorkspaceTrustPrompt) {
      return false;
    }

    this.startupOutputBuffer = `${this.startupOutputBuffer}${text}`.slice(
      -CLAUDE_STARTUP_OUTPUT_BUFFER_LIMIT,
    );
    if (!isClaudeWorkspaceTrustPrompt(this.startupOutputBuffer)) {
      return false;
    }

    this.hasAutoConfirmedWorkspaceTrustPrompt = true;
    this.writeToPty("\r");
    return true;
  }

  protected override handleExit(exitCode: number | undefined): void {
    this.terminalControl.cancel("Claude exited during the control operation.");
    this.detachLocalTerminal();
    this.clearRemoteSubmitRetry();
    this.rejectPendingResume(
      new Error("Claude exited before the requested session switch completed."),
    );
    if (!this.recoveringInvalidResume) {
      this.rejectInteractiveReadiness(
        new Error("Claude exited before its interactive session became ready."),
      );
    }
    void this.stopHookServer();
    if (this.recoveringInvalidResume && !this.shuttingDown) {
      this.clearCompletionTimer();
      this.pty = null;
      this.state.status = "stopped";
      this.state.pid = undefined;
      this.pendingApproval = null;
      this.state.pendingApproval = null;
      return;
    }
    super.handleExit(exitCode);
  }

  private async startHookServer(): Promise<void> {
    if (this.hookServer) {
      return;
    }

    this.hookToken = buildLocalCompanionToken();
    await new Promise<void>((resolve, reject) => {
      const server = net.createServer((socket) => {
        let buffer = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk) => {
          buffer += chunk;
          // Cap the buffer: a single hook frame is tiny, so a frame larger
          // than 1 MiB means a misbehaving client (e.g. one that never sends a
          // newline). Without this the buffer could grow unbounded. Sibling
          // IPC paths already cap their buffers; this one did not.
          if (buffer.length > 1024 * 1024) {
            socket.destroy();
            return;
          }
          while (true) {
            const newlineIndex = buffer.indexOf("\n");
            if (newlineIndex < 0) {
              break;
            }

            const line = buffer.slice(0, newlineIndex).trim();
            buffer = buffer.slice(newlineIndex + 1);
            if (!line) {
              continue;
            }

            try {
              const envelope = JSON.parse(line) as {
                token?: string;
                requestId?: string;
                payload?: string;
              };
              if (
                envelope.token === this.hookToken &&
                typeof envelope.requestId === "string" &&
                typeof envelope.payload === "string"
              ) {
                this.handleClaudeHookEnvelope({
                  requestId: envelope.requestId,
                  rawPayload: envelope.payload,
                  socket,
                });
              }
            } catch {
              // Ignore malformed hook payloads.
            }
          }
        });
        const cleanupPendingRequestsForSocket = () => {
          for (const [requestId, pending] of this.pendingHookUserInputs.entries()) {
            if (pending.socket === socket) this.handleClosedClaudeHookUserInput(requestId);
          }
          for (const [requestId, pending] of this.pendingHookApprovals.entries()) {
            if (pending.socket === socket) {
              this.handleClosedClaudeHookApproval(requestId);
            }
          }
        };
        socket.once("close", cleanupPendingRequestsForSocket);
        socket.once("error", cleanupPendingRequestsForSocket);
      });

      this.hookServer = server;
      server.once("error", (error) => {
        reject(error);
      });
      server.listen(0, CLAUDE_HOOK_LISTEN_HOST, () => {
        const address = server.address();
        if (!address || typeof address === "string") {
          reject(new Error("Failed to allocate a local Claude hook port."));
          return;
        }

        this.hookPort = address.port;
        try {
          this.writeClaudeRuntimeFiles();
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  private async stopHookServer(): Promise<void> {
    this.flushPendingClaudeHookApprovals();
    if (!this.hookServer) {
      this.hookPort = null;
      this.settingsFilePath = null;
      return;
    }

    const server = this.hookServer;
    this.hookServer = null;
    this.hookPort = null;
    this.settingsFilePath = null;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private writeClaudeRuntimeFiles(): void {
    if (!this.hookPort || !this.hookToken) {
      throw new Error("Claude hook server is not ready.");
    }

    const { workspaceDir } = ensureWorkspaceChannelDir(this.options.cwd);
    // Scope the runtime directory to this adapter instance: two bridges in the
    // same cwd would otherwise overwrite each other's hook script, settings,
    // and error log, routing approvals and final replies to the wrong chat.
    // The hook token is unique per hook server (per instance), and the same
    // token regenerates the same directory across hook restarts.
    const runtimeDir = path.join(
      workspaceDir,
      `claude-runtime-${this.hookToken.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12)}`,
    );
    fs.mkdirSync(runtimeDir, { recursive: true });

    const hookScriptPath = path.join(
      runtimeDir,
      process.platform === "win32" ? "hook.cmd" : "hook.sh",
    );
    const settingsFilePath = path.join(runtimeDir, "settings.json");
    const sourceHookEntryPath = path.join(MODULE_DIR, "claude-hook.ts");
    const hookEntryPath = fs.existsSync(sourceHookEntryPath)
      ? sourceHookEntryPath
      : path.join(MODULE_DIR, "claude-hook.js");

    const hookErrorLogPath = path.join(runtimeDir, "hook-error.log");
    this.hookErrorLogPath = hookErrorLogPath;

    fs.writeFileSync(
      hookScriptPath,
      buildClaudeHookScript({
        platform: process.platform,
        runtimeExecPath: process.execPath,
        hookEntryPath,
        hookPort: this.hookPort,
        hookToken: this.hookToken,
        hookErrorLogPath,
      }),
      "utf8",
    );
    if (process.platform !== "win32") {
      fs.chmodSync(hookScriptPath, 0o755);
    }

    const hookCommand =
      process.platform === "win32"
        ? quoteWindowsCommandArg(hookScriptPath)
        : quotePosixCommandArg(hookScriptPath);
    fs.writeFileSync(
      settingsFilePath,
      JSON.stringify(buildClaudeHookSettings(hookCommand), null, 2),
      "utf8",
    );
    this.settingsFilePath = settingsFilePath;
  }

  private attachLocalTerminal(): void {
    if (this.localTerminalInputListener || !this.pty) {
      return;
    }

    this.localTerminalInputListener = (chunk) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.terminalControl.localInput(text);
      this.writeToPty(text);
    };
    process.stdin.on("data", this.localTerminalInputListener);
    process.stdin.resume();
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
      process.stdin.setRawMode(true);
    }

    this.resizeListener = () => {
      this.resizePtyToTerminal();
    };
    if (process.stdout.isTTY) {
      process.stdout.on("resize", this.resizeListener);
    }
  }

  private detachLocalTerminal(): void {
    if (this.localTerminalInputListener) {
      process.stdin.off("data", this.localTerminalInputListener);
      this.localTerminalInputListener = null;
    }
    if (this.resizeListener) {
      process.stdout.off("resize", this.resizeListener);
      this.resizeListener = null;
    }
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
      process.stdin.setRawMode(false);
    }
  }

  private resizePtyToTerminal(): void {
    if (!this.pty) {
      return;
    }

    try {
      this.terminalControl.resize(process.stdout.columns || DEFAULT_COLS, process.stdout.rows || DEFAULT_ROWS);
      this.pty.resize?.(process.stdout.columns || DEFAULT_COLS, process.stdout.rows || DEFAULT_ROWS);
    } catch {
      // Best effort resize sync.
    }
  }

  private renderLocalOutput(rawText: string): void {
    try {
      process.stdout.write(rawText);
    } catch {
      // Best effort local mirroring for the visible Claude companion.
    }
  }

  private startHookHealthCheck(): void {
    this.hookReceivedCount = 0;
    this.clearHookHealthCheck();
    this.hookHealthCheckTimer = setTimeout(() => {
      this.hookHealthCheckTimer = null;
      if (this.hookReceivedCount === 0 && !this.shuttingDown) {
        const logHint = this.hookErrorLogPath
          ? t("hook.healthCheck.logHint", { logPath: this.hookErrorLogPath })
          : "";
        this.emit({
          type: "stdout",
          text: [
            t("hook.healthCheck.warning"),
            logHint,
            t("hook.healthCheck.fixes", { package: getInstalledPackageName() }),
          ].filter(Boolean).join("\n"),
          timestamp: nowIso(),
        });
      }
    }, 15_000);
    this.hookHealthCheckTimer.unref?.();
  }

  private clearHookHealthCheck(): void {
    if (this.hookHealthCheckTimer) {
      clearTimeout(this.hookHealthCheckTimer);
      this.hookHealthCheckTimer = null;
    }
  }

  private emitClaudeNotice(text: string, level: BridgeNoticeLevel = "info"): void {
    const normalized = normalizeOutput(text).trim();
    if (!normalized) {
      return;
    }

    this.state.lastOutputAt = nowIso();
    this.emit({
      type: "notice",
      text: normalized,
      level,
      timestamp: nowIso(),
    });
  }

  private buildRemoteInputPayload(text: string): string {
    const normalizedText = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    if (!normalizedText.includes("\n")) {
      return normalizedText;
    }

    return `${CLAUDE_BRACKETED_PASTE_START}${normalizedText}${CLAUDE_BRACKETED_PASTE_END}`;
  }

  private beginInteractiveReadinessWait(): void {
    this.clearInteractiveReadinessTimer();
    this.interactiveReady = false;
    this.interactiveReadyTimer = setTimeout(() => {
      this.interactiveReadyTimer = null;
      this.markInteractiveReady();
    }, CLAUDE_INTERACTIVE_READY_TIMEOUT_MS);
    this.interactiveReadyTimer.unref?.();
  }

  private waitForInteractiveReadiness(): Promise<void> {
    if (this.interactiveReady) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      this.interactiveReadyWaiters.add({ resolve, reject });
    });
  }

  private markInteractiveReady(): void {
    if (this.interactiveReady) {
      return;
    }

    this.interactiveReady = true;
    this.clearInteractiveReadinessTimer();
    for (const waiter of this.interactiveReadyWaiters) {
      waiter.resolve();
    }
    this.interactiveReadyWaiters.clear();
    if (this.state.status === "starting" && !this.hasAcceptedInput) {
      this.setStatus("idle", "Claude interactive session is ready.");
    }
  }

  /**
   * SessionStart fires while the composer is still settling: Claude has drawn
   * its banner but the input box is not accepting text yet, so a message typed
   * now is written and then swallowed. Hold new remote input for a moment past
   * the hook. The wait is bounded and only runs once per process start, so a
   * slow start delays the first message instead of dropping it.
   */
  private armComposerSettleDelay(): void {
    if (this.composerSettleTimer) return;
    this.interactiveReady = false;
    this.composerSettleTimer = setTimeout(() => {
      this.composerSettleTimer = null;
      this.markInteractiveReady();
    }, CLAUDE_COMPOSER_SETTLE_MS);
    this.composerSettleTimer.unref?.();
  }

  private rejectInteractiveReadiness(error: Error): void {
    this.clearInteractiveReadinessTimer();
    for (const waiter of this.interactiveReadyWaiters) {
      waiter.reject(error);
    }
    this.interactiveReadyWaiters.clear();
    this.interactiveReady = true;
  }

  private clearInteractiveReadinessTimer(): void {
    if (this.interactiveReadyTimer) {
      clearTimeout(this.interactiveReadyTimer);
      this.interactiveReadyTimer = null;
    }
    if (this.composerSettleTimer) {
      clearTimeout(this.composerSettleTimer);
      this.composerSettleTimer = null;
    }
  }

  private armRemoteSubmitRetry(normalizedText: string): void {
    this.clearRemoteSubmitRetry();
    this.remoteSubmitText = normalizedText;
    this.remoteSubmitRetryIndex = 0;
    this.scheduleRemoteSubmitRetry();
  }

  private clearRemoteSubmitRetry(): void {
    if (this.remoteSubmitRetryTimer) {
      clearTimeout(this.remoteSubmitRetryTimer);
      this.remoteSubmitRetryTimer = null;
    }
    this.remoteSubmitRetryIndex = 0;
    this.remoteSubmitText = null;
  }

  private scheduleRemoteSubmitRetry(): void {
    const delayMs = CLAUDE_REMOTE_ENTER_RETRY_DELAYS_MS[this.remoteSubmitRetryIndex];
    if (delayMs === undefined || !this.remoteSubmitText) {
      return;
    }

    this.remoteSubmitRetryTimer = setTimeout(() => {
      this.remoteSubmitRetryTimer = null;
      if (
        !this.remoteSubmitText ||
        !this.pty ||
        this.state.status !== "busy" ||
        !this.pendingInjectedInputs.some(
          (input) => input.normalizedText === this.remoteSubmitText,
        )
      ) {
        this.clearRemoteSubmitRetry();
        return;
      }

      this.writeToPty("\r");
      this.remoteSubmitRetryIndex += 1;
      if (this.remoteSubmitRetryIndex >= CLAUDE_REMOTE_ENTER_RETRY_DELAYS_MS.length) {
        // Every spare Enter was swallowed. The text is sitting in the composer
        // unsubmitted — a session that settled late leaves it there — so clear
        // the line and type it again once the session is ready instead of
        // asking the operator to fix it by hand.
        this.recoverUnconfirmedRemoteInput(this.remoteSubmitText);
        return;
      }
      this.scheduleRemoteSubmitRetry();
    }, delayMs);
    this.remoteSubmitRetryTimer.unref?.();
  }

  /**
   * Re-send a message Claude never acknowledged. Only safe while the turn is
   * still unstarted: no reply, no tool output, the same text still pending.
   * Bounded so a session that never accepts input cannot loop forever.
   */
  private recoverUnconfirmedRemoteInput(normalizedText: string): void {
    this.clearRemoteSubmitRetry();
    const input = this.pendingInjectedInputs.find(
      (candidate) => candidate.normalizedText === normalizedText,
    );
    if (!input) {
      return;
    }
    // A hook payload that fails to match is not proof the message was lost.
    // If the prompt reached the transcript after the injection, Claude did
    // submit it; re-typing it here would only duplicate the turn.
    if (this.injectedPromptReachedTranscript(normalizedText, input.createdAtMs)) {
      this.clearRemoteSubmitRetry();
      this.unconfirmedRecoveryAttempts = 0;
      this.pendingInjectedInputs = this.pendingInjectedInputs.filter(
        (candidate) => candidate !== input,
      );
      return;
    }
    if (
      this.state.status !== "busy"
      || !this.pty
      || this.unconfirmedRecoveryAttempts >= CLAUDE_UNCONFIRMED_RECOVERY_LIMIT
    ) {
      this.unconfirmedRecoveryAttempts = 0;
      this.emitClaudeNotice(t("native.claude.submitUnconfirmed"), "warning");
      return;
    }
    this.unconfirmedRecoveryAttempts += 1;
    this.pendingInjectedInputs = this.pendingInjectedInputs.filter(
      (candidate) => candidate !== input,
    );
    void this.resendRemoteInput(normalizedText).catch(() => {
      this.emitClaudeNotice(t("native.claude.submitUnconfirmed"), "warning");
    });
  }

  /**
   * Independent confirmation for a submit the hook did not match: a prompt
   * written to the transcript at/after the injection means Claude accepted
   * the message. The few seconds of slack absorb clock skew.
   */
  private injectedPromptReachedTranscript(normalizedText: string, createdAtMs: number): boolean {
    if (!this.transcriptPath) {
      return false;
    }
    const prompts = readClaudeTranscriptPromptsSince(
      this.transcriptPath,
      createdAtMs - 2_000,
    );
    return prompts.some((prompt) => matchesInjectedClaudePrompt(prompt.text, normalizedText));
  }

  /**
   * Clear whatever the swallowed attempt left in the composer, wait for the
   * session to settle, then deliver the text again as a normal turn.
   */
  private async resendRemoteInput(normalizedText: string): Promise<void> {
    await this.waitForInteractiveReadiness();
    if (!this.pty || this.state.status !== "busy") {
      throw new Error(t("adapter.claude.notReady"));
    }
    this.writeToPty("\u0015"); // Clear the composer left by the failed submit.
    await delay(CLAUDE_REMOTE_ENTER_DELAY_MS);
    this.writeToPty(this.buildRemoteInputPayload(normalizedText));
    await delay(CLAUDE_REMOTE_ENTER_DELAY_MS);
    this.writeToPty("\r");
    this.pendingInjectedInputs.push({ normalizedText, createdAtMs: Date.now() });
    this.armRemoteSubmitRetry(normalizedText);
  }

  // Fallback heuristic for older Claude Code versions that lack PostCompact hooks.
  // The structured PostCompact hook event (handled in handleClaudeHookEnvelope) is
  // the reliable signal; this regex match serves as a best-effort fallback.
  private shouldTreatClaudeOutputAsCompactCompletion(text: string): boolean {
    if (
      this.state.status !== "busy" &&
      this.state.status !== "awaiting_approval" &&
      !this.hasAcceptedInput
    ) {
      return false;
    }

    return normalizeOutput(text)
      .split("\n")
      .some((line) => CLAUDE_COMPACT_OUTPUT_LINE_RE.test(line.trim()));
  }

  private isCompactCommandActive(): boolean {
    const preview = normalizeOutput(this.currentPreview).trim().toLowerCase();
    return preview === "/compact" || preview.startsWith("/compact ");
  }

  private extractClaudeCompactFailure(text: string): string | null {
    if (!this.isCompactCommandActive()) {
      return null;
    }

    const matchedLine = normalizeOutput(text)
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .find((line) => CLAUDE_COMPACT_FAILURE_RE.test(line));
    if (!matchedLine) {
      return null;
    }

    const detail = matchedLine
      .replace(/^Error:\s*Error during compaction:\s*/i, "")
      .replace(/^Error:\s*/i, "")
      .replace(/^(?:compact|compaction)\s+failed:\s*/i, "")
      .trim();
    return truncatePreview(
      `Compact failed: ${detail || "Claude reported an unknown compaction error."}`,
      500,
    );
  }

  private failClaudeTurn(message: string): void {
    const hasActiveTurn =
      this.state.status === "busy" ||
      this.state.status === "awaiting_approval" ||
      this.hasAcceptedInput ||
      this.pendingApproval !== null ||
      this.state.activeTurnOrigin !== undefined ||
      this.currentPreview !== "(idle)";
    if (!hasActiveTurn) {
      return;
    }

    this.clearCompletionTimer();
    this.clearRemoteSubmitRetry();
    this.flushPendingClaudeHookApprovals();
    this.pendingApproval = null;
    this.state.pendingApproval = null;
    this.state.pendingApprovalOrigin = undefined;
    this.state.activeTurnOrigin = undefined;
    this.hasAcceptedInput = false;
    this.setStatus("idle");
    this.emit({
      type: "task_failed",
      message,
      timestamp: nowIso(),
    });
    this.currentPreview = "(idle)";
  }

  private completeClaudeCompact(params?: {
    nextResumeConversationId?: string | null;
  }): void {
    const compactedAtMs = Date.now();
    const shouldEmitNotice =
      compactedAtMs - this.lastCompactCompletionAtMs > CLAUDE_COMPACT_DEDUP_MS;
    this.lastCompactCompletionAtMs = compactedAtMs;

    // Automatic compaction can happen in the middle of a WeChat turn. Claude
    // keeps working after it and later emits Stop with the final answer;
    // treating the compact itself as the end of the turn clears the state and
    // makes that Stop a no-op, so the answer never reaches WeChat. Only a
    // manual `/compact` request ends the turn here.
    const keepActiveWechatTurn =
      !this.isCompactCommandActive() &&
      this.hasAcceptedInput &&
      this.state.activeTurnOrigin === "wechat";

    if (shouldEmitNotice) {
      const previousResumeConversationId = this.resumeConversationId;
      const nextResumeConversationId =
        params?.nextResumeConversationId ?? previousResumeConversationId;
      const detail =
        previousResumeConversationId &&
        nextResumeConversationId &&
        previousResumeConversationId !== nextResumeConversationId
          ? ` Old ID: ${previousResumeConversationId} → New ID: ${nextResumeConversationId}.`
          : "";
      this.emitClaudeNotice(
        keepActiveWechatTurn
          ? `Conversation was compacted.${detail} The current WeChat request is still running; its reply will follow when Claude finishes.`
          : `Conversation was compacted.${detail} Bridge is ready for new WeChat messages.`,
        "info",
      );
    }

    if (keepActiveWechatTurn) {
      // The prompt that triggered this turn already reached Claude; a pending
      // Enter retry would only duplicate it in the compacted session.
      this.clearRemoteSubmitRetry();
      return;
    }

    const shouldEmitTaskComplete =
      this.state.status === "busy" ||
      this.state.status === "awaiting_approval" ||
      this.hasAcceptedInput;
    const completedPreview = this.currentPreview;
    this.clearCompletionTimer();
    this.clearRemoteSubmitRetry();
    this.flushPendingClaudeHookApprovals();
    this.pendingApproval = null;
    this.state.pendingApproval = null;
    this.state.pendingApprovalOrigin = undefined;
    this.state.activeTurnOrigin = undefined;
    this.hasAcceptedInput = false;
    this.setStatus("idle");
    if (shouldEmitTaskComplete) {
      this.emit({
        type: "task_complete",
        summary: completedPreview,
        timestamp: nowIso(),
      });
    }
    this.currentPreview = "(idle)";
  }

  private handleClaudeHookEnvelope(params: {
    requestId: string;
    rawPayload: string;
    socket: net.Socket;
  }): void {
    this.hookReceivedCount++;
    this.clearHookHealthCheck();
    const payload = parseClaudeHookPayload(params.rawPayload);
    if (!payload?.hook_event_name) {
      this.respondToClaudeHook(params.socket, params.requestId);
      return;
    }

    switch (payload.hook_event_name) {
      case "SessionStart":
        this.handleClaudeSessionStart(payload);
        this.respondToClaudeHook(params.socket, params.requestId);
        return;
      case "SessionEnd":
        this.handleClaudeSessionEnd(payload);
        this.respondToClaudeHook(params.socket, params.requestId);
        return;
      case "UserPromptSubmit":
        this.handleClaudeUserPromptSubmit(payload);
        this.respondToClaudeHook(params.socket, params.requestId);
        return;
      case "PreToolUse":
        if (payload.tool_name === "AskUserQuestion") {
          this.handleClaudeUserInputRequest(params.requestId, payload, params.socket);
        } else {
          this.respondToClaudeHook(params.socket, params.requestId);
        }
        return;
      case "PostToolUse":
      case "PostToolUseFailure":
        this.releaseLocallyResolvedHookApprovals(payload);
        if (payload.tool_name === "AskUserQuestion" && payload.tool_use_id) {
          let removed = false;
          for (const [id, pending] of this.pendingHookUserInputs) {
            if (pending.payload.tool_use_id === payload.tool_use_id) {
              this.pendingHookUserInputs.delete(id);
              removed = true;
              this.respondToClaudeHook(pending.socket, id);
            }
          }
          // The tool call is finished, so a late duplicate report for it can
          // no longer be mistaken for a new question.
          this.answeredUserInputToolCalls.delete(payload.tool_use_id);
          if (removed) this.syncPendingHookUserInputs();
        }
        this.respondToClaudeHook(params.socket, params.requestId);
        return;
      case "PermissionRequest":
        this.handleClaudePermissionRequest(params.requestId, payload, params.socket);
        return;
      case "Notification":
        if (payload.notification_type === "permission_prompt") {
          if (this.state.pendingUserInput) {
            this.setStatus("awaiting_input", "Claude is waiting for your answers.");
          } else if (this.pendingApproval) {
            this.setStatus("awaiting_approval", "Claude approval is required.");
          } else {
            this.emitClaudeNotice("Claude is waiting for a local permission prompt that has no remote approval hook. Resolve it in the local terminal.", "warning");
          }
        }
        this.respondToClaudeHook(params.socket, params.requestId);
        return;
      case "Stop":
        this.handleClaudeStop(payload);
        this.respondToClaudeHook(params.socket, params.requestId);
        return;
      case "StopFailure":
        this.handleClaudeStopFailure(payload);
        this.respondToClaudeHook(params.socket, params.requestId);
        return;
      case "PreCompact":
        this.handleClaudePreCompact(payload);
        this.respondToClaudeHook(params.socket, params.requestId);
        return;
      case "PostCompact":
        this.completeClaudeCompact();
        this.respondToClaudeHook(params.socket, params.requestId);
        return;
      default:
        this.respondToClaudeHook(params.socket, params.requestId);
        return;
    }
  }

  private handleClaudeSessionStart(payload: {
    session_id?: string;
    source?: string;
    transcript_path?: string;
  }): void {
    // The hook proves Claude is up, not that its composer has settled. Let the
    // first render finish before new remote input is typed into it.
    this.armComposerSettleDelay();
    if (!payload.session_id) {
      return;
    }

    const previousRuntimeSessionId = this.runtimeSessionId;
    const previousResumeConversationId = this.resumeConversationId;
    const nextTranscriptPath =
      typeof payload.transcript_path === "string" && payload.transcript_path.trim()
        ? payload.transcript_path.trim()
        : null;
    const nextResumeConversationId = extractClaudeResumeConversationId(
      nextTranscriptPath ?? undefined,
    );
    const resumedConversationId = nextResumeConversationId ?? payload.session_id;
    const pendingResume = this.pendingResume;
    const pendingResumeMatches =
      payload.source === "resume" &&
      pendingResume !== null &&
      pendingResume.targetConversationId === resumedConversationId;
    const isInteractiveResume =
      payload.source === "resume" && Boolean(previousRuntimeSessionId);

    if (
      isInteractiveResume &&
      !pendingResumeMatches &&
      !this.localResumeSessionEndObserved
    ) {
      this.failClaudeTurn(
        "The active WeChat task was interrupted because the local Claude terminal switched sessions.",
      );
    }

    const compactedByTranscriptRotation =
      Boolean(this.transcriptPath) &&
      Boolean(nextTranscriptPath) &&
      this.transcriptPath !== nextTranscriptPath &&
      (this.state.status === "busy" ||
        this.state.status === "awaiting_approval" ||
        this.hasAcceptedInput);

    // Compact may keep the same runtime session id, so rely on the structured
    // source when available and fall back to transcript rotation while a turn is active.
    if (
      payload.source === "compact" ||
      compactedByTranscriptRotation
    ) {
      this.completeClaudeCompact({
        nextResumeConversationId,
      });
    }

    this.runtimeSessionId = payload.session_id;
    this.state.sharedSessionId = payload.session_id;
    this.state.activeRuntimeSessionId = payload.session_id;
    this.state.sharedThreadId = undefined;
    this.resumeConversationId = nextResumeConversationId;
    this.state.resumeConversationId = nextResumeConversationId ?? undefined;
    this.transcriptPath = nextTranscriptPath;
    this.state.transcriptPath = nextTranscriptPath ?? undefined;
    if (previousRuntimeSessionId && previousRuntimeSessionId !== payload.session_id) {
      // The remembered title belongs to the session this window just left.
      this.state.sessionTitle = undefined;
    }

    const timestamp = nowIso();
    const isStartupRestore =
      !previousRuntimeSessionId &&
      (payload.source === "resume" ||
        (nextResumeConversationId !== null &&
          nextResumeConversationId === previousResumeConversationId));
    const source: BridgeThreadSwitchSource = pendingResumeMatches
      ? "wechat"
      : isStartupRestore
        ? "restore"
        : "local";
    const reason: BridgeThreadSwitchReason = pendingResumeMatches
      ? "wechat_resume"
      : isStartupRestore
        ? "startup_restore"
        : "local_follow";

    this.localResumeSessionEndObserved = false;

    if (
      pendingResume &&
      payload.source === "resume" &&
      !pendingResumeMatches
    ) {
      this.rejectPendingResume(
        new Error(
          `Claude resumed unexpected session ${resumedConversationId}; expected ${pendingResume.targetConversationId}.`,
        ),
      );
    }

    if (previousRuntimeSessionId === payload.session_id) {
      if (pendingResumeMatches) {
        this.resolvePendingResume();
      }
      return;
    }

    this.state.lastSessionSwitchAt = timestamp;
    this.state.lastSessionSwitchSource = source;
    this.state.lastSessionSwitchReason = reason;
    this.emit({
      type: "session_switched",
      sessionId: payload.session_id,
      source,
      reason,
      timestamp,
    });
    if (pendingResumeMatches) {
      this.resolvePendingResume();
    }
  }

  private handleClaudeSessionEnd(payload: { reason?: string }): void {
    this.flushPendingClaudeHookApprovals();
    if (payload.reason !== "resume") {
      return;
    }
    if (this.pendingResume) {
      this.pendingResume.sessionEndObserved = true;
      return;
    }
    this.localResumeSessionEndObserved = true;
    this.failClaudeTurn(
      "The active WeChat task was interrupted because the local Claude terminal switched sessions.",
    );
  }

  private resolvePendingResume(): void {
    const pending = this.pendingResume;
    if (!pending) {
      return;
    }
    this.pendingResume = null;
    clearTimeout(pending.timer);
    this.setStatus("idle");
    pending.resolve();
  }

  private rejectPendingResume(error: Error): void {
    const pending = this.pendingResume;
    if (!pending) {
      return;
    }
    this.pendingResume = null;
    clearTimeout(pending.timer);
    this.setStatus("idle");
    pending.reject(error);
  }

  /**
   * Compaction only starts after the CLI accepted the prompt that asked for
   * it (`/compact`), or after Claude decided on its own to compact. Either
   * way the injected prompt reached the CLI, so the Enter retry has nothing
   * left to confirm. Claude Code does not emit UserPromptSubmit for local
   * slash commands, which makes this the confirmation a remote `/compact`
   * produces.
   */
  private handleClaudePreCompact(payload: { session_id?: string }): void {
    if (
      payload.session_id &&
      this.runtimeSessionId &&
      payload.session_id !== this.runtimeSessionId
    ) {
      return;
    }
    this.clearRemoteSubmitRetry();
    const injectedIndex = this.pendingInjectedInputs.findIndex(
      (input) =>
        input.normalizedText === "/compact" ||
        input.normalizedText.startsWith("/compact "),
    );
    if (injectedIndex >= 0) {
      this.pendingInjectedInputs.splice(injectedIndex, 1);
    }
  }

  private handleClaudeUserPromptSubmit(payload: { prompt?: string }): void {
    // A prompt cannot be submitted while a permission dialog is open: any
    // approval still pending here was rejected locally, which ends the turn
    // without a hook.
    this.releaseStaleHookApprovals(Array.from(this.pendingHookApprovals.values()));
    const prompt =
      typeof payload.prompt === "string" ? normalizeOutput(payload.prompt).trim() : "";
    if (!prompt) {
      return;
    }

    const injectedIndex = findInjectedClaudePromptIndex(prompt, this.pendingInjectedInputs);
    if (injectedIndex >= 0) {
      this.clearRemoteSubmitRetry();
      this.unconfirmedRecoveryAttempts = 0;
      this.pendingInjectedInputs.splice(injectedIndex, 1);
      return;
    }

    this.hasAcceptedInput = true;
    this.currentPreview = truncatePreview(prompt);
    this.state.lastInputAt = nowIso();
    this.state.activeTurnOrigin = "local";
    this.setStatus("busy");
    this.emit({
      type: "mirrored_user_input",
      text: prompt,
      origin: "local",
      timestamp: nowIso(),
    });
  }

  private async recoverFromInvalidResume(failedResumeConversationId: string): Promise<void> {
    if (this.recoveringInvalidResume) {
      return;
    }

    this.recoveringInvalidResume = true;
    this.flushPendingClaudeHookApprovals();
    this.pendingApproval = null;
    this.state.pendingApproval = null;
    this.state.pendingApprovalOrigin = undefined;
    this.runtimeSessionId = null;
    this.resumeConversationId = null;
    this.transcriptPath = null;
    this.state.sharedSessionId = undefined;
    this.state.sharedThreadId = undefined;
    this.state.activeRuntimeSessionId = undefined;
    this.state.resumeConversationId = undefined;
    this.state.transcriptPath = undefined;
    this.state.lastSessionSwitchAt = undefined;
    this.state.lastSessionSwitchSource = undefined;
    this.state.lastSessionSwitchReason = undefined;
    this.emitClaudeNotice(
      `Saved Claude conversation ${failedResumeConversationId} is no longer available. Starting a fresh Claude session.`,
      "warning",
    );

    try {
      await this.reset();
    } catch (error) {
      // recoverFromInvalidResume is invoked fire-and-forget (void) and there is
      // no global unhandled-rejection handler, so a throwing reset() must be
      // caught here to avoid crashing the bridge.
      this.emit({
        type: "fatal_error",
        message: `Failed to restart Claude after invalid resume: ${String(error)}`,
        timestamp: nowIso(),
      });
    } finally {
      this.recoveringInvalidResume = false;
    }
  }

  private handleClaudePermissionRequest(
    requestId: string,
    payload: ClaudeHookPayload,
    socket: net.Socket,
  ): void {
    if (payload.tool_name === "AskUserQuestion") {
      this.handleClaudeUserInputRequest(requestId, { ...payload, hook_event_name: "PermissionRequest" }, socket);
      return;
    }
    const denyMessage = getClaudeOutboundAttachmentDenyMessage(payload);
    if (denyMessage) {
      this.respondToClaudeHook(
        socket,
        requestId,
        buildClaudePermissionDecisionHookOutput("deny", denyMessage),
      );
      return;
    }

    const autoResponse = getClaudePermissionAutoResponse(payload, { workspace: this.options.cwd });
    if (autoResponse) {
      if (!this.pendingApproval && !this.state.pendingApproval && !this.state.pendingUserInput) {
        this.setStatus(
          "busy",
          `Claude approval auto-approved: ${truncatePreview(autoResponse.reason, 180)}`,
        );
      }
      this.respondToClaudeHook(
        socket,
        requestId,
        buildClaudePermissionDecisionHookOutput(autoResponse.action),
      );
      this.emit({ type: "approval_auto_resolved", kind: autoResponse.kind, timestamp: nowIso() });
      return;
    }

    if (this.pendingHookApprovals.has(requestId)) return;
    const request = {
      ...buildClaudePermissionApprovalRequest(payload),
      requestId,
    };
    this.pendingHookApprovals.set(requestId, {
      requestId,
      socket,
      request,
      toolCallKey: getClaudeToolCallKey(payload),
      permissionSuggestions: payload.permission_suggestions,
      origin: this.state.activeTurnOrigin,
    });
    this.syncPendingHookApprovals();
  }

  private syncPendingHookApprovals(): void {
    const previousId = this.pendingApproval?.requestId;
    const entries = Array.from(this.pendingHookApprovals.values());
    const requests = entries.map((pending) => pending.request);
    this.pendingApproval = requests[0] ?? null;
    this.state.pendingApproval = this.pendingApproval;
    this.state.pendingApprovals = requests;
    this.state.pendingApprovalOrigin = entries[0]?.origin;
    this.setStatus(requests.length ? "awaiting_approval" : this.state.pendingUserInput ? "awaiting_input" : "busy");
    this.emit({ type: "approval_state_changed", requests, timestamp: nowIso() });
    if (requests[0] && requests[0].requestId !== previousId) {
      this.emit({ type: "approval_required", request: requests[0], timestamp: nowIso() });
    }
  }

  /**
   * Claude races its local permission dialog against the hook. A tool that
   * ran (or failed) was approved, so its hook approval is stale.
   */
  private releaseLocallyResolvedHookApprovals(payload: ClaudeHookPayload): void {
    const toolCallKey = getClaudeToolCallKey(payload);
    const stale = Array.from(this.pendingHookApprovals.values())
      .filter((pending) => pending.toolCallKey === toolCallKey);
    this.releaseStaleHookApprovals(stale);
  }

  /** Release hook approvals that Claude has already resolved without them. */
  private releaseStaleHookApprovals(stale: ClaudePendingHookApproval[]): void {
    if (!stale.length) return;
    for (const pending of stale) this.cancelPendingClaudeHookApproval(pending.requestId);
    this.syncPendingHookApprovals();
  }

  private handleClosedClaudeHookApproval(requestId: string): void {
    if (!this.pendingHookApprovals.delete(requestId)) return;
    this.syncPendingHookApprovals();
    if (!this.pendingHookApprovals.size) {
      this.setStatus("awaiting_approval", "Claude approval must be resolved in the local terminal.");
    }
    this.emitClaudeNotice(
      "Claude approval can no longer be resolved from WeChat. Approve it in the local Claude terminal.",
      "warning",
    );
  }

  private readClaudeTranscriptFinalReply(): string | null {
    if (!this.transcriptPath) {
      return null;
    }

    try {
      const rawTranscript = fs.readFileSync(this.transcriptPath, "utf8");
      return extractClaudeTranscriptFinalReply(rawTranscript);
    } catch {
      return null;
    }
  }

  private resolveClaudeFinalReplyText(payload: { last_assistant_message?: string }): string {
    // The payload only carries the closing assistant message; the transcript
    // has every paragraph the turn wrote before its tool calls. Prefer the
    // transcript, but fall back to the payload whenever the transcript lags
    // behind it, so a stale read never replaces the newest reply.
    const payloadText = extractClaudeAssistantMessageText(payload);
    const transcriptText = this.readClaudeTranscriptFinalReply();
    if (transcriptText && (!payloadText || transcriptText.includes(payloadText))) {
      return transcriptText;
    }
    return payloadText || transcriptText || normalizeClaudeAssistantMessage(payload);
  }

  private handleClaudeStop(payload: {
    session_id?: string;
    last_assistant_message?: string;
  }): void {
    if (
      payload.session_id &&
      this.runtimeSessionId &&
      payload.session_id !== this.runtimeSessionId
    ) {
      return;
    }
    if (
      !this.hasAcceptedInput &&
      this.state.activeTurnOrigin === undefined &&
      this.currentPreview === "(idle)"
    ) {
      return;
    }
    this.clearRemoteSubmitRetry();
    this.flushPendingClaudeHookApprovals();
    this.pendingApproval = null;
    this.state.pendingApproval = null;
    this.state.pendingApprovalOrigin = undefined;
    this.state.activeTurnOrigin = undefined;
    this.hasAcceptedInput = false;
    this.setStatus("idle");
    this.emit({
      type: "final_reply",
      text: this.resolveClaudeFinalReplyText(payload),
      timestamp: nowIso(),
    });
    this.emit({
      type: "task_complete",
      summary: this.currentPreview,
      timestamp: nowIso(),
    });
    this.currentPreview = "(idle)";
  }

  private handleClaudeStopFailure(payload: {
    session_id?: string;
    error?: string;
    error_details?: string;
    last_assistant_message?: string;
  }): void {
    if (
      payload.session_id &&
      this.runtimeSessionId &&
      payload.session_id !== this.runtimeSessionId
    ) {
      return;
    }
    this.failClaudeTurn(buildClaudeFailureMessage(payload));
  }

  private respondToClaudeHook(
    socket: net.Socket | null,
    requestId: string,
    stdout?: string,
  ): void {
    if (!socket) return;
    try {
      socket.end(`${JSON.stringify({ requestId, stdout })}\n`);
    } catch {
      try {
        socket.destroy();
      } catch {
        // Best effort cleanup.
      }
    }
  }

  private async respondToClaudeHookApproval(
    requestId: string,
    action: ApprovalDecision,
    reason?: string,
  ): Promise<boolean> {
    const pending = this.pendingHookApprovals.get(requestId);
    if (!pending) {
      return false;
    }

    if (pending.socket.destroyed || pending.socket.writableEnded || this.resolvingHookApprovals.has(requestId)) return false;
    this.resolvingHookApprovals.add(requestId);
    try {
      if (action === "always" && !pending.request.extraDecisions?.includes("always")) return false;
      await this.writeClaudeHookResponse(
        pending.socket,
        requestId,
        buildClaudePermissionDecisionHookOutput(action, reason || undefined, pending.permissionSuggestions),
      );
      this.pendingHookApprovals.delete(requestId);
      return true;
    } catch {
      return false;
    } finally {
      this.resolvingHookApprovals.delete(requestId);
    }
  }

  private async writeClaudeHookResponse(socket: net.Socket, requestId: string, stdout: string): Promise<void> {
    const response = `${JSON.stringify({ requestId, stdout })}\n`;
    const candidate: unknown = socket;
    if (!(candidate instanceof net.Socket)) {
      socket.end(response);
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => { socket.off("error", onError); socket.off("close", onClose); };
      const onError = (error: Error) => { cleanup(); reject(error); };
      const onClose = () => { cleanup(); reject(new Error("Claude hook closed before its reply was written.")); };
      socket.once("error", onError);
      socket.once("close", onClose);
      socket.end(response, () => { cleanup(); resolve(); });
    });
  }

  private hasPendingUserInputForToolCall(toolUseId: string): boolean {
    for (const pending of this.pendingHookUserInputs.values()) {
      if (pending.payload.tool_use_id === toolUseId) return true;
    }
    return false;
  }

  private hasPendingUserInputForQuestions(fingerprint: string): boolean {
    for (const pending of this.pendingHookUserInputs.values()) {
      if (this.userInputFingerprint(pending.payload) === fingerprint) return true;
    }
    return false;
  }

  /** The questions a hook reports, stable across repeated reports of one tool call. */
  private userInputFingerprint(payload: ClaudeHookPayload): string | null {
    const questions = payload.tool_input?.questions;
    if (!Array.isArray(questions) || questions.length === 0) return null;
    return JSON.stringify(questions);
  }

  private rememberAnsweredQuestions(payload: ClaudeHookPayload): void {
    const fingerprint = this.userInputFingerprint(payload);
    if (fingerprint) {
      this.answeredQuestionFingerprints.set(fingerprint, Date.now());
    }
  }

  /** A duplicate report of the questions just answered must not ask again. */
  private wasQuestionAnsweredRecently(fingerprint: string): boolean {
    const answeredAt = this.answeredQuestionFingerprints.get(fingerprint);
    if (answeredAt === undefined) return false;
    if (Date.now() - answeredAt > 120_000) {
      this.answeredQuestionFingerprints.delete(fingerprint);
      return false;
    }
    return true;
  }

  private handleClaudeUserInputRequest(requestId: string, payload: ClaudeHookPayload, socket: net.Socket): void {
    const request = buildClaudeUserInputRequest(payload, requestId);
    const existingAnswers = payload.tool_input?.answers;
    if (!request || (existingAnswers && typeof existingAnswers === "object"
      && request.questions.every((question) => {
        const answer = (existingAnswers as Record<string, unknown>)[question.question];
        return typeof answer === "string" && answer.trim();
      }))) {
      this.respondToClaudeHook(socket, requestId);
      return;
    }
    if (this.pendingHookUserInputs.has(requestId)) return;
    // Claude reports one AskUserQuestion through both PreToolUse and
    // PermissionRequest. The second report carries a new requestId but the
    // same questions; answering it too would queue the same question twice
    // and send it to the operator again after they replied. The second
    // report can also arrive after the answer was already submitted, when
    // the pending entry is gone, and it does not always keep the same
    // tool_use_id, so both the tool call and the question set are remembered.
    const fingerprint = this.userInputFingerprint(payload);
    if (
      (payload.tool_use_id && (
        this.answeredUserInputToolCalls.has(payload.tool_use_id) ||
        this.hasPendingUserInputForToolCall(payload.tool_use_id)
      )) ||
      (fingerprint !== null && (
        this.hasPendingUserInputForQuestions(fingerprint) ||
        this.wasQuestionAnsweredRecently(fingerprint)
      ))
    ) {
      this.respondToClaudeHook(socket, requestId);
      return;
    }
    // Claude reports only the question, never the narration that led to it.
    // Recover that text from the transcript so the WeChat side can decide
    // with the same context the local terminal already shows.
    const transcriptPath = typeof payload.transcript_path === "string" && payload.transcript_path.trim()
      ? payload.transcript_path.trim()
      : this.transcriptPath;
    if (transcriptPath) {
      const contextText = readClaudeTranscriptLastAssistantText(transcriptPath);
      if (contextText) {
        request.contextText = contextText;
      }
    }
    // Native mode keeps Claude's own question panel: answer the hook at once
    // so the panel renders, and deliver remote answers as keystrokes. Without a
    // terminal to drive (or when asked to) fall back to holding the hook open
    // and replying with updatedInput.
    //
    // A locked screen makes the native panel unreachable: macOS gives Secure
    // Input to loginwindow, keystroke-driven panels stop repainting, and stray
    // terminal bytes cancel the operation. Only the hook channel works there,
    // and the choice must be made now — once the hook is answered it cannot be
    // re-held, so a later failure would strand the question.
    const nativePanel = claudeQuestionMode() === "native"
      && !preferHookQuestionChannel()
      && this.canDriveNativeQuestionPanel(payload);
    this.pendingHookUserInputs.set(requestId, {
      socket: nativePanel ? null : socket,
      payload,
      request,
      origin: this.state.activeTurnOrigin,
      ...(nativePanel ? { nativePanel } : {}),
    });
    this.syncPendingHookUserInputs();
    if (nativePanel) this.respondToClaudeHook(socket, requestId);
  }

  /**
   * Native answering needs the visible companion, an idle-prompt baseline, and
   * a question panel Claude will actually draw (never the hook-only fallback
   * that PermissionRequest produces).
   */
  private canDriveNativeQuestionPanel(payload: ClaudeHookPayload): boolean {
    if (!this.pty || payload.hook_event_name !== "PreToolUse" || this.state.status === "starting") {
      return false;
    }
    try {
      this.assertQuestionPanelReady();
      return true;
    } catch {
      return false;
    }
  }

  /** The terminal must be on a clean prompt before the panel can be driven. */
  private assertQuestionPanelReady(): void {
    if (!this.pty) throw new Error(t("adapter.claude.notRunning"));
    if (this.terminalControl.active) throw new Error(t("adapter.claude.controlActive"));
    this.assertQuestionPanelIdle();
  }

  /**
   * The subset that stays true while the picker's own control operation runs;
   * `NativeTerminalControl` reports its own operation as active.
   */
  private assertQuestionPanelIdle(): void {
    if (!this.pty) throw new Error(t("adapter.claude.notRunning"));
    if (this.state.pendingApproval || this.pendingApproval) throw new Error(t("adapter.claude.approvalPending"));
    if (this.pendingResume) throw new Error(t("adapter.claude.switching"));
  }

  private syncPendingHookUserInputs(): void {
    const previousId = this.state.pendingUserInput?.requestId;
    const head = this.pendingHookUserInputs.values().next().value;
    this.state.pendingUserInput = head?.request ?? null;
    this.state.pendingUserInputOrigin = head?.origin;
    this.setStatus(head ? "awaiting_input" : this.pendingApproval ? "awaiting_approval" : "busy");
    if (head && head.request.requestId !== previousId) {
      this.emit({ type: "user_input_required", request: head.request, timestamp: nowIso() });
    }
  }

  private handleClosedClaudeHookUserInput(requestId: string): void {
    const pending = this.pendingHookUserInputs.get(requestId);
    // A native-panel question already answered its hook; the socket closing is
    // expected and says nothing about whether the panel is still waiting.
    if (!pending || pending.nativePanel) return;
    // The socket closing is also what happens when we answer it ourselves: the
    // reply ends the connection before the write callback settles.
    if (this.resolvingHookUserInputs.has(requestId)) return;
    this.pendingHookUserInputs.delete(requestId);
    this.syncPendingHookUserInputs();
    if (!this.pendingHookUserInputs.size && !this.pendingApproval) this.setStatus("awaiting_input");
    this.emitClaudeNotice("Claude question hook expired or disconnected. Answer in the local Claude terminal, or use /stop.", "warning");
  }

  override async submitUserInput(answers: Record<string, string[]>, requestId?: string): Promise<boolean> {
    const id = requestId ?? this.state.pendingUserInput?.requestId;
    if (!id || id !== this.state.pendingUserInput?.requestId || this.resolvingHookUserInputs.has(id)) return false;
    const pending = this.pendingHookUserInputs.get(id);
    if (!pending) return false;
    if (pending.nativePanel) return await this.submitNativeQuestionAnswer(id, pending, answers);
    if (!pending.socket || pending.socket.destroyed || pending.socket.writableEnded) return false;
    const stdout = buildClaudeUserInputHookOutput(pending.payload, pending.request, answers);
    if (!stdout) return false;
    this.resolvingHookUserInputs.add(id);
    try {
      await this.writeClaudeHookResponse(pending.socket, id, stdout);
      if (this.pendingHookUserInputs.get(id) !== pending) return false;
      this.pendingHookUserInputs.delete(id);
      if (pending.payload.tool_use_id) {
        this.answeredUserInputToolCalls.add(pending.payload.tool_use_id);
      }
      this.rememberAnsweredQuestions(pending.payload);
      this.syncPendingHookUserInputs();
      return true;
    } catch {
      return false;
    } finally {
      this.resolvingHookUserInputs.delete(id);
    }
  }

  /** Types the answers into Claude's own question panel. */
  private async submitNativeQuestionAnswer(
    id: string,
    pending: NonNullable<ReturnType<typeof this.pendingHookUserInputs.get>>,
    answers: Record<string, string[]>,
  ): Promise<boolean> {
    this.resolvingHookUserInputs.add(id);
    try {
      await this.questionPicker.answer(pending.request, answers, () => this.assertQuestionPanelIdle());
      // The panel has submitted the answers. Claude's PostToolUse hook can
      // clear the pending entry while the keystrokes are still landing, so a
      // missing entry here means the tool finished, not that the answer failed.
      if (this.pendingHookUserInputs.get(id) === pending) {
        this.pendingHookUserInputs.delete(id);
      }
      if (pending.payload.tool_use_id) {
        this.answeredUserInputToolCalls.add(pending.payload.tool_use_id);
      }
      this.rememberAnsweredQuestions(pending.payload);
      this.syncPendingHookUserInputs();
      return true;
    } catch (error) {
      if (this.pendingHookUserInputs.get(id) === pending) {
        // A failed keystroke injection leaves the question unanswerable from
        // the chat: every plain message is treated as its answer, so keeping
        // the entry would swallow the operator's next messages forever. Drop
        // it and say so; the panel stays usable in the terminal.
        this.pendingHookUserInputs.delete(id);
        this.syncPendingHookUserInputs();
        this.emitClaudeNotice(t("native.claude.questionTypingFailed", {
          reason: error instanceof Error ? error.message : String(error),
        }), "warning");
      }
      return false;
    } finally {
      this.resolvingHookUserInputs.delete(id);
    }
  }

  private cancelPendingClaudeHookApproval(requestId: string): void {
    const pending = this.pendingHookApprovals.get(requestId);
    if (!pending) {
      return;
    }

    this.respondToClaudeHook(pending.socket, requestId);
    this.pendingHookApprovals.delete(requestId);
  }

  private flushPendingClaudeHookApprovals(): void {
    const userInputs = Array.from(this.pendingHookUserInputs.entries());
    this.pendingHookUserInputs.clear();
    this.answeredUserInputToolCalls.clear();
    this.answeredQuestionFingerprints.clear();
    this.state.pendingUserInput = null;
    this.state.pendingUserInputOrigin = undefined;
    for (const [id, pending] of userInputs) this.respondToClaudeHook(pending.socket, id);
    const hadPending = this.pendingHookApprovals.size > 0;
    if (userInputs.length && !hadPending) this.setStatus(this.state.status);
    for (const requestId of Array.from(this.pendingHookApprovals.keys())) {
      this.cancelPendingClaudeHookApproval(requestId);
    }
    this.state.pendingApprovals = [];
    if (hadPending) {
      this.pendingApproval = null;
      this.state.pendingApproval = null;
      this.state.pendingApprovalOrigin = undefined;
      this.emit({ type: "approval_state_changed", requests: [], timestamp: nowIso() });
    }
  }
}
