// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import fs from "node:fs";
import { t } from "../i18n/index.ts";
import type { ApprovalDecision, ApprovalRequest, AutoApprovalKind, UserInputRequest } from "./bridge-types.ts";
import {
  OUTBOUND_ATTACHMENT_DENY_MESSAGE,
  containsOutboundAttachmentPath,
  isOutboundAttachmentWriteCommand,
} from "./outbound-attachments.ts";
import {
  evaluateApprovalPolicy,
  toAutoApprovalKind,
  type ApprovalOperation,
  type ApprovalPolicyContext,
} from "./approval-policy.ts";
import { normalizeOutput, truncatePreview } from "./bridge-utils.ts";

export type ClaudeHookEventName =
  | "SessionStart"
  | "SessionEnd"
  | "UserPromptSubmit"
  | "PermissionRequest"
  | "Notification"
  | "Stop"
  | "StopFailure"
  | "PreToolUse"
  | "PostToolUse"
  | "PostToolUseFailure"
  | "PreCompact"
  | "PostCompact"
  | "SubagentStop";

export type ClaudeHookPayload = {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  hook_event_name?: ClaudeHookEventName | string;
  source?: string;
  prompt?: string;
  permission_mode?: string;
  tool_name?: string;
  tool_use_id?: string;
  tool_input?: Record<string, unknown>;
  permission_suggestions?: unknown[];
  notification_type?: string;
  message?: string;
  title?: string;
  last_assistant_message?: string;
  error?: string;
  error_details?: string;
  stop_hook_active?: boolean;
  reason?: string;
};

export type PendingInjectedClaudePrompt = {
  normalizedText: string;
  createdAtMs: number;
};

export type ClaudePermissionDecisionAction = "confirm" | "deny";
export type ClaudePermissionAutoResponse = {
  action: ClaudePermissionDecisionAction;
  reason: string;
  kind: AutoApprovalKind;
};

export const CLAUDE_OUTBOUND_ATTACHMENT_DENY_MESSAGE =
  OUTBOUND_ATTACHMENT_DENY_MESSAGE;
const FILE_MUTATION_TOOL_NAMES = new Set([
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
]);

type ClaudeTranscriptAssistantEntry = {
  type?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  message?: {
    role?: string;
    content?: unknown;
    stop_reason?: string | null;
  };
};

type ClaudeHookScriptParams = {
  platform?: NodeJS.Platform;
  runtimeExecPath: string;
  hookEntryPath: string;
  hookPort: number;
  hookToken: string;
  hookErrorLogPath?: string;
};

function quoteWindowsCommandArg(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function quotePosixCommandArg(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function parseClaudeHookPayload(raw: string): ClaudeHookPayload | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  try {
    const parsed = JSON.parse(trimmed) as ClaudeHookPayload;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function extractClaudeResumeConversationId(
  transcriptPath: string | undefined,
): string | null {
  if (typeof transcriptPath !== "string") {
    return null;
  }

  const trimmed = transcriptPath.trim();
  if (!trimmed) {
    return null;
  }

  const segments = trimmed.split(/[\\/]+/);
  const fileName = segments[segments.length - 1] ?? "";
  if (!fileName.toLowerCase().endsWith(".jsonl")) {
    return null;
  }

  const conversationId = fileName.slice(0, -".jsonl".length).trim();
  return conversationId || null;
}

export function buildClaudeHookSettings(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const hook = {
    hooks: [
      {
        type: "command",
        command,
      },
    ],
  };

  return {
    ...(env.CLI_BRIDGE_STRICT_APPROVAL === "1"
      ? {}
      : { permissions: { allow: ["WebFetch(domain:*)"] } }),
    hooks: {
      SessionStart: [hook],
      SessionEnd: [hook],
      UserPromptSubmit: [hook],
      PermissionRequest: [hook],
      Notification: [
        {
          matcher: "permission_prompt",
          hooks: hook.hooks,
        },
      ],
      Stop: [hook],
      StopFailure: [hook],
      PreToolUse: [hook],
      PostToolUse: [hook],
      PostToolUseFailure: [hook],
      PreCompact: [hook],
      PostCompact: [hook],
      SubagentStop: [hook],
    },
  };
}

export function buildClaudeHookScript(params: ClaudeHookScriptParams): string {
  const runtimeArgs = ["--no-warnings"];
  if (params.hookEntryPath.endsWith(".ts")) {
    runtimeArgs.push("--experimental-strip-types");
  }
  runtimeArgs.push(params.hookEntryPath);

  if (params.platform === "win32") {
    const command = [
      params.runtimeExecPath,
      ...runtimeArgs,
    ].map(quoteWindowsCommandArg).join(" ");
    const stderrRedirect = params.hookErrorLogPath
      ? `2>>${quoteWindowsCommandArg(params.hookErrorLogPath)}`
      : "2>nul";
    return [
      "@echo off",
      "setlocal",
      // The script is written as UTF-8, but cmd.exe decodes batch lines with
      // the active OEM code page (GBK on zh-CN systems). Paths below may
      // contain non-ASCII characters (e.g. a Chinese Windows user name), so
      // switch to UTF-8 before any line that embeds a path.
      "chcp 65001>nul",
      `set "CLAUDE_WECHAT_HOOK_PORT=${params.hookPort}"`,
      `set "CLAUDE_WECHAT_HOOK_TOKEN=${params.hookToken}"`,
      `${command} ${stderrRedirect}`,
      "exit /b 0",
    ].join("\r\n");
  }

  const command = [
    params.runtimeExecPath,
    ...runtimeArgs,
  ].map(quotePosixCommandArg).join(" ");
  const stderrRedirect = params.hookErrorLogPath
    ? `2>>${quotePosixCommandArg(params.hookErrorLogPath)}`
    : "2>/dev/null";
  return [
    "#!/bin/sh",
    `export CLAUDE_WECHAT_HOOK_PORT=${quotePosixCommandArg(String(params.hookPort))}`,
    `export CLAUDE_WECHAT_HOOK_TOKEN=${quotePosixCommandArg(params.hookToken)}`,
    `${command} ${stderrRedirect} || true`,
    "exit 0",
  ].join("\n");
}

function summarizeClaudePlan(plan: string): string {
  const lines = normalizeOutput(plan)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return "(empty plan)";
  }

  const heading = lines
    .find((line) => /^#+\s+/.test(line))
    ?.replace(/^#+\s+/, "")
    .trim();
  const description = lines.find(
    (line) =>
      !/^#+\s+/.test(line) &&
      !/^[-*]\s+/.test(line) &&
      !/^\d+\.\s+/.test(line),
  );

  return truncatePreview(
    [heading, description].filter(Boolean).join(" - ") || lines[0] || "(empty plan)",
    180,
  );
}

function summarizeClaudeToolInput(
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
): {
  detailLabel: string;
  detailPreview: string;
} {
  if (!toolInput) {
    return {
      detailLabel: "details",
      detailPreview: "(no input)",
    };
  }

  if (toolName === "ExitPlanMode" && typeof toolInput.plan === "string") {
    return {
      detailLabel: "plan",
      detailPreview: summarizeClaudePlan(toolInput.plan),
    };
  }

  if (typeof toolInput.command === "string" && toolInput.command.trim()) {
    return {
      detailLabel: "command",
      detailPreview: toolInput.command.trim(),
    };
  }

  if (typeof toolInput.file_path === "string" && toolInput.file_path.trim()) {
    return {
      detailLabel: "path",
      detailPreview: toolInput.file_path.trim(),
    };
  }

  if (typeof toolInput.pattern === "string" && toolInput.pattern.trim()) {
    return {
      detailLabel: "pattern",
      detailPreview: toolInput.pattern.trim(),
    };
  }

  if (typeof toolInput.url === "string" && toolInput.url.trim()) {
    return {
      detailLabel: "url",
      detailPreview: toolInput.url.trim(),
    };
  }

  return {
    detailLabel: "details",
    detailPreview: truncatePreview(JSON.stringify(toolInput), 180),
  };
}

export function buildClaudePermissionApprovalRequest(
  payload: ClaudeHookPayload,
): ApprovalRequest {
  const toolName =
    typeof payload.tool_name === "string" && payload.tool_name.trim()
      ? payload.tool_name.trim()
      : "Tool";
  const { detailLabel, detailPreview } = summarizeClaudeToolInput(toolName, payload.tool_input);

  return {
    source: "cli",
    summary: t("approval.claude.summary", { tool: toolName }),
    commandPreview: `${toolName}: ${detailPreview}`,
    toolName,
    detailLabel,
    detailPreview,
    extraDecisions: toClaudeSessionPermissionUpdates(payload.permission_suggestions).length ? ["always", "abort"] : ["abort"],
    denyReasonSupported: true,
  };
}

function getClaudeToolInputString(payload: ClaudeHookPayload, key: string): string {
  const value = payload.tool_input?.[key];
  return typeof value === "string" ? value : "";
}

/**
 * Identifies the tool call behind a hook payload. PermissionRequest carries
 * no tool_use_id, so a later PostToolUse is matched by tool name and input.
 */
export function getClaudeToolCallKey(payload: ClaudeHookPayload): string {
  return JSON.stringify([payload.tool_name ?? "", payload.tool_input ?? {}]);
}

export function getClaudeOutboundAttachmentDenyMessage(
  payload: ClaudeHookPayload,
): string | null {
  const toolName = typeof payload.tool_name === "string" ? payload.tool_name.trim() : "";
  if (!toolName) {
    return null;
  }

  if (FILE_MUTATION_TOOL_NAMES.has(toolName)) {
    const filePath = getClaudeToolInputString(payload, "file_path");
    return containsOutboundAttachmentPath(filePath)
      ? CLAUDE_OUTBOUND_ATTACHMENT_DENY_MESSAGE
      : null;
  }

  if (toolName === "Bash") {
    const command = getClaudeToolInputString(payload, "command");
    if (isOutboundAttachmentWriteCommand(command)) {
      return CLAUDE_OUTBOUND_ATTACHMENT_DENY_MESSAGE;
    }
  }

  return null;
}

export function describeClaudePermissionOperation(payload: ClaudeHookPayload): ApprovalOperation {
  const toolName = typeof payload.tool_name === "string" ? payload.tool_name.trim() : "";
  if (toolName === "Bash" || toolName === "PowerShell") {
    return {
      kind: "command",
      command: getClaudeToolInputString(payload, "command"),
      cwd: typeof payload.cwd === "string" ? payload.cwd : undefined,
    };
  }
  if (FILE_MUTATION_TOOL_NAMES.has(toolName)) {
    const filePath = getClaudeToolInputString(payload, "file_path") || getClaudeToolInputString(payload, "notebook_path");
    return { kind: "file_write", paths: filePath ? [filePath] : [] };
  }
  if (toolName.startsWith("mcp__")) return { kind: "mcp", tool: toolName };
  if (toolName === "WebFetch" || toolName === "WebSearch") {
    return { kind: "network", target: getClaudeToolInputString(payload, "url") || undefined };
  }
  // Approving a plan is the operator's call, like answering a question.
  if (toolName === "ExitPlanMode") return { kind: "user_decision", label: "plan approval" };
  return { kind: "read", target: toolName };
}

export function getClaudePermissionAutoResponse(
  payload: ClaudeHookPayload,
  context: ApprovalPolicyContext,
): ClaudePermissionAutoResponse | null {
  const toolName = typeof payload.tool_name === "string" ? payload.tool_name.trim() : "";
  if (!toolName || toolName === "AskUserQuestion") {
    return null;
  }

  const operation = describeClaudePermissionOperation(payload);
  const verdict = evaluateApprovalPolicy(operation, context);
  return verdict.decision === "auto_allow"
    ? { action: "confirm", reason: verdict.reason, kind: toAutoApprovalKind(operation.kind) }
    : null;
}

/**
 * Claude's own "don't ask again" choices, limited to the current session so
 * a remote approval never edits settings files.
 */
export function toClaudeSessionPermissionUpdates(suggestions: unknown): Record<string, unknown>[] {
  if (!Array.isArray(suggestions)) return [];
  return suggestions.flatMap((suggestion) =>
    suggestion && typeof suggestion === "object" && typeof (suggestion as { type?: unknown }).type === "string"
      ? [{ ...(suggestion as Record<string, unknown>), destination: "session" }]
      : []);
}

export function buildClaudePermissionDecisionHookOutput(
  action: ApprovalDecision,
  denyMessage = "Permission denied from WeChat bridge.",
  suggestions?: unknown,
): string {
  const sessionUpdates = action === "always" ? toClaudeSessionPermissionUpdates(suggestions) : [];
  const decision =
    action === "confirm" || action === "always"
      ? {
          behavior: "allow",
          ...(sessionUpdates.length ? { updatedPermissions: sessionUpdates } : {}),
        }
      : {
          behavior: "deny",
          message: denyMessage,
          interrupt: action === "abort",
        };

  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision,
    },
  });
}

export function extractClaudeAssistantMessageText(payload: ClaudeHookPayload): string {
  return typeof payload.last_assistant_message === "string"
    ? normalizeOutput(payload.last_assistant_message).trim()
    : "";
}

function extractClaudeAssistantContentText(content: unknown): string {
  if (!Array.isArray(content)) {
    return "";
  }

  const parts = content
    .flatMap((item) => {
      if (!item || typeof item !== "object") {
        return [];
      }

      const candidate = item as {
        type?: string;
        text?: string;
      };
      if (candidate.type !== "text" || typeof candidate.text !== "string") {
        return [];
      }

      const text = normalizeOutput(candidate.text).trim();
      return text ? [text] : [];
    });

  return parts.join("\n\n").trim();
}

/**
 * A `user` entry that starts a new operator turn. Tool results, skill bodies
 * and harness notices ride on the same turn, so only a real prompt ends the
 * search for the reply.
 */
function isClaudeTranscriptTurnBoundary(entry: ClaudeTranscriptAssistantEntry): boolean {
  if (entry.type !== "user" || entry.isSidechain === true || entry.isMeta === true) {
    return false;
  }
  const content = entry.message?.content;
  if (
    Array.isArray(content)
    && content.some(
      (item) => item && typeof item === "object" && (item as { type?: string }).type === "tool_result",
    )
  ) {
    return false;
  }
  const text = extractClaudeUserContentText(content);
  return !/^\s*<(task-notification|system-reminder)\b/i.test(text);
}

/**
 * Whether a paragraph written before the turn's closing line carries enough
 * substance to forward. Tool-driven turns narrate constantly ("I'll check the
 * log", "Reading the template"); forwarding all of it buries the answer, so
 * only paragraphs long enough to hold a list, table or explanation survive.
 */
function isClaudeSubstantiveParagraph(text: string): boolean {
  const length = Array.from(text).length;
  return length >= 200 || (text.includes("\n") && length >= 80);
}

/**
 * The reply a finished turn produced. One turn can narrate, call tools, and
 * narrate again; only the closing `end_turn` text used to survive, which
 * dropped every paragraph written before a tool call. Collect the substantial
 * ones from the last operator prompt onward, then append the closing line.
 */
export function extractClaudeTranscriptFinalReply(rawTranscript: string): string | null {
  const lines = rawTranscript.split(/\r?\n/);
  const texts: string[] = [];
  let sawEndTurn = false;

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (!line) {
      continue;
    }

    let parsed: ClaudeTranscriptAssistantEntry;
    try {
      parsed = JSON.parse(line) as ClaudeTranscriptAssistantEntry;
    } catch {
      continue;
    }

    if (!parsed || typeof parsed !== "object") {
      continue;
    }

    if (isClaudeTranscriptTurnBoundary(parsed)) {
      break;
    }

    if (parsed.type !== "assistant" || !parsed.message || parsed.message.role !== "assistant") {
      continue;
    }

    // Subagents keep their own transcript; a sidechain line here is not part
    // of this turn's answer, but it must not cut the scan either.
    if (parsed.isSidechain === true) {
      continue;
    }

    const stopReason = parsed.message.stop_reason;

    // Once a finished turn is already in hand, the next `end_turn` belongs to
    // the turn before it, so stop rather than merging two turns together.
    if (sawEndTurn && stopReason === "end_turn") {
      break;
    }

    const text = extractClaudeAssistantContentText(parsed.message.content);
    if (!text) {
      continue;
    }

    // A `stop_sequence` stub is the harness answering on the model's behalf,
    // not something the turn produced, so it never becomes the reply.
    if (stopReason === "stop_sequence") {
      continue;
    }

    texts.unshift(text);
    if (stopReason === "end_turn") {
      sawEndTurn = true;
    }
  }

  if (texts.length === 0) {
    return null;
  }

  // A finished turn always closes with `end_turn`. Without it the writing may
  // still be in flight, so only the newest paragraph is a safe answer rather
  // than narration that describes work it has not finished.
  if (!sawEndTurn) {
    return texts[texts.length - 1]!;
  }

  const closing = texts[texts.length - 1]!;
  const narration = texts
    .slice(0, -1)
    .filter(isClaudeSubstantiveParagraph)
    // A paragraph the closing line repeats adds nothing.
    .filter((text) => !closing.includes(text));
  return narration.length > 0 ? [...narration, closing].join("\n\n") : closing;
}

const CLAUDE_TRANSCRIPT_TAIL_BYTES = 1024 * 1024;

/**
 * The last final assistant reply in a Claude transcript. Reads only the tail:
 * `/last` needs the newest message, and transcripts grow with every tool call.
 */
export function readClaudeTranscriptFinalReply(transcriptPath: string): string | null {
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
    let raw = buffer.toString("utf8");
    if (stat.size > readBytes) {
      // The tail can start mid-line; drop that partial line.
      const newline = raw.indexOf("\n");
      raw = newline >= 0 ? raw.slice(newline + 1) : "";
    }
    return extractClaudeTranscriptFinalReply(raw);
  } catch {
    return null;
  }
}

function readClaudeTranscriptTail(transcriptPath: string): string | null {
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
    let raw = buffer.toString("utf8");
    if (stat.size > readBytes) {
      const newline = raw.indexOf("\n");
      raw = newline >= 0 ? raw.slice(newline + 1) : "";
    }
    return raw;
  } catch {
    return null;
  }
}

/** Harness-injected user-role rows that are not operator prompts. */
function isClaudeHarnessNoticeEntry(entry: ClaudeTranscriptChainEntry): boolean {
  if (entry.type !== "user") {
    return false;
  }
  const text = extractClaudeUserContentText(entry.message?.content);
  return /^\s*<(task-notification|system-reminder)\b/i.test(text);
}

/**
 * The assistant text that led to the current question: the newest assistant
 * text after the newest operator prompt. Claude reports AskUserQuestion
 * without the narration before it, and the bridge does not stream Claude's
 * terminal output, so the transcript is the only place to recover it.
 */
export function extractClaudeTranscriptLastAssistantText(rawTranscript: string): string | null {
  const lines = rawTranscript.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (!line) {
      continue;
    }
    let parsed: ClaudeTranscriptChainEntry;
    try {
      parsed = JSON.parse(line) as ClaudeTranscriptChainEntry;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") {
      continue;
    }
    if (parsed.type === "user" && isClaudeUserPromptEntry(parsed)) {
      if (isClaudeHarnessNoticeEntry(parsed)) {
        continue;
      }
      return null;
    }
    if (parsed.type === "assistant" && parsed.message?.role === "assistant") {
      const text = extractClaudeAssistantContentText(parsed.message.content);
      if (text) {
        return text;
      }
    }
  }
  return null;
}

export function readClaudeTranscriptLastAssistantText(transcriptPath: string): string | null {
  const raw = readClaudeTranscriptTail(transcriptPath);
  return raw ? extractClaudeTranscriptLastAssistantText(raw) : null;
}

export type ClaudeTranscriptTimestampedPrompt = {
  text: string;
  timestampMs: number;
};

/**
 * Operator prompts written at or after `sinceMs`. The injected-prompt
 * confirmation uses this when the hook payload does not match verbatim:
 * a prompt that reached the transcript is proof Claude submitted it.
 */
export function extractClaudeTranscriptPromptsSince(
  rawTranscript: string,
  sinceMs: number,
  limit = 8,
): ClaudeTranscriptTimestampedPrompt[] {
  const prompts: ClaudeTranscriptTimestampedPrompt[] = [];
  for (const line of rawTranscript.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    let parsed: ClaudeTranscriptChainEntry;
    try {
      parsed = JSON.parse(trimmed) as ClaudeTranscriptChainEntry;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || !isClaudeUserPromptEntry(parsed)) {
      continue;
    }
    if (isClaudeHarnessNoticeEntry(parsed)) {
      continue;
    }
    const timestamp = (parsed as { timestamp?: unknown }).timestamp;
    const timestampMs = typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
    if (!Number.isFinite(timestampMs) || timestampMs < sinceMs) {
      continue;
    }
    const text = extractClaudeUserContentText(parsed.message?.content);
    if (text) {
      prompts.push({ text, timestampMs });
    }
  }
  return prompts.slice(-limit);
}

export function readClaudeTranscriptPromptsSince(
  transcriptPath: string,
  sinceMs: number,
  limit = 8,
): ClaudeTranscriptTimestampedPrompt[] {
  const raw = readClaudeTranscriptTail(transcriptPath);
  return raw ? extractClaudeTranscriptPromptsSince(raw, sinceMs, limit) : [];
}

/** Where the restored conversation ends after a rewind. */
export type ClaudeRewindLastReply = {
  /** The reply that is now last; null when the rewind removed every reply. */
  text: string | null;
  /** User messages removed by this and earlier rewinds since the last turn. */
  depth: number;
  /** Newest user message in the transcript; changes once a new turn starts. */
  anchorUuid: string | null;
};

type ClaudeTranscriptChainEntry = {
  type?: string;
  uuid?: string;
  parentUuid?: string | null;
  isSidechain?: boolean;
  isMeta?: boolean;
  message?: {
    role?: string;
    content?: unknown;
    stop_reason?: string | null;
  };
};

const CLAUDE_TRANSCRIPT_REWIND_MAX_BYTES = 64 * 1024 * 1024;
const CLAUDE_INTERRUPTED_PROMPT = /^\[Request interrupted by user/;

function isClaudeUserPromptEntry(entry: ClaudeTranscriptChainEntry): boolean {
  if (entry.type !== "user" || entry.isSidechain === true || entry.isMeta === true) {
    return false;
  }
  const content = entry.message?.content;
  if (
    Array.isArray(content)
    && content.some((item) => item && typeof item === "object" && (item as { type?: string }).type === "tool_result")
  ) {
    return false;
  }
  const text = extractClaudeUserContentText(content);
  return Boolean(text) && !CLAUDE_INTERRUPTED_PROMPT.test(text);
}

/** The user messages on the transcript's live chain, oldest first. */
export function extractClaudeTranscriptUserPrompts(rawTranscript: string): string[] {
  const entries: ClaudeTranscriptChainEntry[] = [];
  for (const line of rawTranscript.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed) as ClaudeTranscriptChainEntry;
      if (parsed && typeof parsed === "object" && typeof parsed.uuid === "string") {
        entries.push(parsed);
      }
    } catch {
      // A torn tail line is expected while Claude is writing.
    }
  }
  if (entries.length === 0) {
    return [];
  }

  const byUuid = new Map<string, ClaudeTranscriptChainEntry>();
  for (const entry of entries) {
    byUuid.set(entry.uuid!, entry);
  }

  const leaf = [...entries].reverse().find((entry) => entry.isSidechain !== true);
  if (!leaf) {
    return [];
  }

  const chain: ClaudeTranscriptChainEntry[] = [];
  const seen = new Set<string>();
  let cursor: ClaudeTranscriptChainEntry | undefined = leaf;
  while (cursor?.uuid && !seen.has(cursor.uuid)) {
    chain.push(cursor);
    seen.add(cursor.uuid);
    cursor = cursor.parentUuid ? byUuid.get(cursor.parentUuid) : undefined;
  }
  chain.reverse();

  return chain
    .filter(isClaudeUserPromptEntry)
    .map((entry) => extractClaudeUserContentText(entry.message?.content));
}

/**
 * The rewind picker only shows a message's first screen line. Messages the
 * bridge wrapped with an attachment note therefore all preview as the note's
 * header, so the caller maps those rows back to their real opening line by
 * position. Reads only the tail: the newest messages are the ones listed.
 */
export function readClaudeTranscriptUserPrompts(transcriptPath: string): string[] | null {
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
    let raw = buffer.toString("utf8");
    if (stat.size > readBytes) {
      const newline = raw.indexOf("\n");
      raw = newline >= 0 ? raw.slice(newline + 1) : "";
    }
    return extractClaudeTranscriptUserPrompts(raw);
  } catch {
    return null;
  }
}

function extractClaudeUserContentText(content: unknown): string {
  if (typeof content === "string") {
    return normalizeOutput(content).trim();
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .flatMap((item) => {
      if (!item || typeof item !== "object") {
        return [];
      }
      const candidate = item as { type?: string; text?: string };
      if (candidate.type !== "text" || typeof candidate.text !== "string") {
        return [];
      }
      const text = normalizeOutput(candidate.text).trim();
      return text ? [text] : [];
    })
    .join("\n\n")
    .trim();
}

/**
 * The reply that becomes the last one after rewinding to before the
 * `index`-th newest user message. Claude's transcript is append-only: a
 * conversation rewind does not delete the rows it removed, so the newest
 * assistant entry on disk is exactly the reply the rewind dropped. Walk the
 * parent chain instead of the file tail.
 *
 * `previous` carries the earlier rewind, if any, so several rewinds without
 * a new turn keep counting from the shortened conversation.
 */
export function extractClaudeTranscriptReplyBeforeRewind(
  rawTranscript: string,
  index: number,
  previous?: Pick<ClaudeRewindLastReply, "anchorUuid" | "depth">,
): ClaudeRewindLastReply | null {
  if (!Number.isSafeInteger(index) || index < 1) {
    return null;
  }

  const entries: ClaudeTranscriptChainEntry[] = [];
  for (const line of rawTranscript.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed) as ClaudeTranscriptChainEntry;
      if (parsed && typeof parsed === "object" && typeof parsed.uuid === "string") {
        entries.push(parsed);
      }
    } catch {
      // A torn tail line is expected while Claude is writing.
    }
  }
  if (entries.length === 0) {
    return null;
  }

  const byUuid = new Map<string, ClaudeTranscriptChainEntry>();
  for (const entry of entries) {
    byUuid.set(entry.uuid!, entry);
  }

  // The newest row is the leaf the rewind started from; the rows a rewind
  // removed are still after it on disk only until the next turn is written.
  const leaf = [...entries].reverse().find((entry) => entry.isSidechain !== true);
  if (!leaf) {
    return null;
  }

  const chain: ClaudeTranscriptChainEntry[] = [];
  const seen = new Set<string>();
  let cursor: ClaudeTranscriptChainEntry | undefined = leaf;
  while (cursor?.uuid && !seen.has(cursor.uuid)) {
    chain.push(cursor);
    seen.add(cursor.uuid);
    cursor = cursor.parentUuid ? byUuid.get(cursor.parentUuid) : undefined;
  }
  chain.reverse();

  const prompts = chain.filter(isClaudeUserPromptEntry);
  if (prompts.length === 0) {
    return null;
  }

  const anchorUuid = prompts[prompts.length - 1]?.uuid ?? null;
  const depth = previous && previous.anchorUuid === anchorUuid
    ? Math.max(0, previous.depth)
    : 0;
  const effectiveIndex = index + depth;
  if (effectiveIndex > prompts.length) {
    return null;
  }
  const target = prompts[prompts.length - effectiveIndex]!;

  let reply: ClaudeTranscriptChainEntry | undefined = target.parentUuid
    ? byUuid.get(target.parentUuid)
    : undefined;
  const visited = new Set<string>();
  while (reply?.uuid && !visited.has(reply.uuid)) {
    visited.add(reply.uuid);
    if (
      reply.type === "assistant"
      && reply.isSidechain !== true
      && reply.message?.stop_reason === "end_turn"
    ) {
      const text = extractClaudeAssistantContentText(reply.message.content);
      if (text) {
        return { text, depth: effectiveIndex, anchorUuid };
      }
    }
    reply = reply.parentUuid ? byUuid.get(reply.parentUuid) : undefined;
  }

  return { text: null, depth: effectiveIndex, anchorUuid };
}

/** File-backed form of {@link extractClaudeTranscriptReplyBeforeRewind}. */
export function readClaudeTranscriptReplyBeforeRewind(
  transcriptPath: string,
  index: number,
  previous?: Pick<ClaudeRewindLastReply, "anchorUuid" | "depth">,
): ClaudeRewindLastReply | null {
  try {
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile() || stat.size === 0) {
      return null;
    }
    const readBytes = Math.min(stat.size, CLAUDE_TRANSCRIPT_REWIND_MAX_BYTES);
    const buffer = Buffer.alloc(readBytes);
    const fd = fs.openSync(transcriptPath, "r");
    try {
      fs.readSync(fd, buffer, 0, readBytes, stat.size - readBytes);
    } finally {
      fs.closeSync(fd);
    }
    let raw = buffer.toString("utf8");
    if (stat.size > readBytes) {
      const newline = raw.indexOf("\n");
      raw = newline >= 0 ? raw.slice(newline + 1) : "";
    }
    return extractClaudeTranscriptReplyBeforeRewind(raw, index, previous);
  } catch {
    return null;
  }
}

export function normalizeClaudeAssistantMessage(payload: ClaudeHookPayload): string {
  return extractClaudeAssistantMessageText(payload) || "(no final reply)";
}

export function buildClaudeFailureMessage(payload: ClaudeHookPayload): string {
  const details = [
    typeof payload.last_assistant_message === "string"
      ? normalizeOutput(payload.last_assistant_message).trim()
      : "",
    typeof payload.error_details === "string"
      ? normalizeOutput(payload.error_details).trim()
      : "",
    typeof payload.error === "string" ? payload.error.trim() : "",
  ].filter(Boolean);

  return truncatePreview(details.join(" | ") || "Claude reported an unknown error.", 500);
}

/**
 * Claude Code reports a local slash command to UserPromptSubmit wrapped in a
 * `<command-name>` tag instead of the plain `/name` the bridge injected.
 */
function unwrapClaudeCommandPrompt(prompt: string): string {
  const match = /^\s*<command-name>\s*(\/[^<\s]+)\s*<\/command-name>/i.exec(prompt);
  return match?.[1] ?? prompt;
}

/**
 * Claude Code turns a multi-line bracketed paste into a `<pasted_content>`
 * block and reports that block, tags included, to UserPromptSubmit. The
 * bridge injects plain text, so unwrap the block before comparing.
 */
function unwrapClaudePastedContentPrompt(prompt: string): string {
  const match = /^\s*<pasted_content\b[^>]*>([\s\S]*?)<\/pasted_content\b[^>]*>\s*$/i.exec(prompt);
  return match?.[1]?.trim() ?? prompt;
}

function buildComparableClaudePrompts(prompt: string): Set<string> {
  const comparable = new Set<string>();
  let current = prompt;
  for (let depth = 0; depth < 3; depth += 1) {
    comparable.add(current);
    const next = unwrapClaudeCommandPrompt(unwrapClaudePastedContentPrompt(current)).trim();
    if (!next || next === current) break;
    current = next;
  }
  return comparable;
}

/** True when a reported/transcript prompt carries the same text the bridge injected. */
export function matchesInjectedClaudePrompt(prompt: string, normalizedText: string): boolean {
  const normalizedPrompt = normalizeOutput(prompt).trim();
  if (!normalizedPrompt) {
    return false;
  }
  return buildComparableClaudePrompts(normalizedPrompt).has(normalizedText);
}

export function findInjectedClaudePromptIndex(
  prompt: string,
  pendingInputs: PendingInjectedClaudePrompt[],
  nowMs = Date.now(),
  maxAgeMs = 15_000,
): number {
  const normalizedPrompt = normalizeOutput(prompt).trim();
  if (!normalizedPrompt) {
    return -1;
  }
  const comparablePrompts = buildComparableClaudePrompts(normalizedPrompt);

  return pendingInputs.findIndex((candidate) => {
    if (nowMs - candidate.createdAtMs > maxAgeMs) {
      return false;
    }
    return comparablePrompts.has(candidate.normalizedText);
  });
}

export function buildClaudeUserInputRequest(payload: ClaudeHookPayload, requestId: string): UserInputRequest | null {
  if (payload.tool_name !== "AskUserQuestion" || !Array.isArray(payload.tool_input?.questions)
    || !payload.tool_input.questions.length) return null;
  const questions: UserInputRequest["questions"] = [];
  for (const [index, raw] of payload.tool_input.questions.entries()) {
    if (!raw || typeof raw !== "object" || typeof raw.question !== "string" || !raw.question.trim()
      || !Array.isArray(raw.options) || !raw.options.length) return null;
    const options = [];
    for (const option of raw.options) {
      if (!option || typeof option.label !== "string" || !option.label.trim()) return null;
      options.push({
        label: option.label,
        description: typeof option.description === "string" ? option.description : "",
        ...(typeof option.preview === "string" ? { preview: option.preview }
          : typeof option.markdown === "string" ? { preview: option.markdown } : {}),
      });
    }
    questions.push({
      id: `q${index + 1}`,
      header: typeof raw.header === "string" ? raw.header : t("input.question.default", { number: index + 1 }),
      question: raw.question,
      multiple: raw.multiSelect === true,
      isOther: true,
      isSecret: false,
      customAnswerMode: "value",
      options,
    });
  }
  return { requestId, summary: t("input.request.claude"), questions };
}

export function buildClaudeUserInputHookOutput(
  payload: ClaudeHookPayload,
  request: UserInputRequest,
  answers: Record<string, string[]>,
): string | null {
  const mapped: Record<string, string> = Object.create(null);
  for (const question of request.questions) {
    const values = answers[question.id];
    if (!Array.isArray(values) || !values.length || (!question.multiple && values.length !== 1)
      || values.some((value) => typeof value !== "string" || !value.trim())) return null;
    mapped[question.question] = values.join(", ");
  }
  const updatedInput = { ...payload.tool_input, answers: mapped };
  return JSON.stringify({ hookSpecificOutput: payload.hook_event_name === "PermissionRequest"
    ? { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput } }
    : { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput } });
}
