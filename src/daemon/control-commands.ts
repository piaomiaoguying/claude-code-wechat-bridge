// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import path from "node:path";
import { t } from "../i18n/index.ts";
import { handleLanguageControl } from "../bridge/language-control.ts";
import { CONTEXT_SETTINGS_FILE, LANGUAGE_FILE } from "../wechat/channel-config.ts";
import {
  readContextUsageOnReply,
  writeContextUsageOnReply,
} from "./context-settings.ts";
import { nowIso, parseControlCommand, truncatePreview } from "../bridge/bridge-utils.ts";
import {
  formatUserInputAnswerPreview,
  formatUserInputQuestionMessage,
  isKeyedUserInputAnswer,
  parsePendingUserInputAnswerCommand,
  parseUserInputQuestionAnswer,
} from "../bridge/user-input-messages.ts";
import { formatApprovalMessage } from "../bridge/message-formatting.ts";
import {
  readClaudeTranscriptFinalReply,
  readClaudeTranscriptReplyBeforeRewind,
} from "../bridge/claude-hooks.ts";
import { appendBeforeAttachmentBlock } from "../bridge/outbound-attachments.ts";
import { formatReplyFooter } from "./slot-event-forwarder.ts";
import type { ApprovalDecision, BridgeContextUsage, BridgeRewindPoint, PendingUserInputRequest } from "../bridge/bridge-types.ts";
import { isAutoApprovalEnabled, setAutoApprovalOverride } from "../bridge/approval-policy.ts";
import { isRemoteResumeEnabled } from "../bridge/bridge-session-resume.ts";
import type { ChannelSendKind } from "../channels/wechat/wechat-forwarding.ts";
import {
  formatBindingsListMessage,
  displayBindingEmoji,
  listBindings,
  removeBinding,
  setBinding,
  type EmojiBindingsCommand,
} from "./emoji-bindings.ts";
import type { BridgeInboundMessage } from "../core/channel-types.ts";
import { handleAdapterControl } from "../bridge/adapter-control.ts";
import type { ChannelDriver } from "../core/channel-driver.ts";
import type { TypingTracker } from "./typing-tracker.ts";
import type { ChannelConversationRef } from "../core/channel-types.ts";
import type { DaemonAdapterKind, DaemonStatus } from "./daemon-link.ts";
import { DAEMON_ADAPTERS } from "./daemon-shared.ts";
import {
  filterBoundCommands,
  formatDaemonStatus,
  formatDaemonSwitchResultDetail,
  formatNoActiveAdapterMessage,
  newSessionCommand,
} from "./daemon-commands.ts";
import type { SlotManager } from "./slot-manager.ts";
import { modeAllowsCommand, type BridgeMode } from "./bridge-mode.ts";
import { CLAUDE_BUILTIN_SLASH_COMMANDS } from "../bridge/claude-slash-commands.ts";
import {
  type DaemonSlot,
  type EnsureSlotOptions,
  type EnsureSlotResult,
  isSameWorkspace,
  toPendingApproval,
  slotName,
} from "./daemon-slot.ts";

/** Which "start a fresh session" hint the /new rejection should name. */
function newSessionHintKind(adapter: string): "claude" | "codex" | "generic" {
  return adapter === "claude" || adapter === "codex" ? adapter : "generic";
}

/**
 * WeChat renders plain text, so a keycap emoji is the closest thing to a
 * highlighted number: `1️⃣` stands out where `1.` disappears into the list.
 */
export function formatWindowIndex(index: number): string {
  return index >= 1 && index <= 9
    ? `${index}️⃣`
    : String(index);
}

/** Human labels for the CLIs; product names are not localized. */
export const ADAPTER_LABELS: Record<DaemonAdapterKind, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  pi: "Pi",
};

/**
 * Every slash command the bridge parses itself. The full help drops these
 * from the Claude Code list, because the CLI would never receive them.
 */
const BRIDGE_COMMAND_NAMES = new Set([
  "help", "lang", "language", "status", "resume", "rewind", "new", "new-session",
  "stop", "reset", "close", "auto", "confirm", "yes", "always", "deny", "no",
  "abort", "answer", "model", "plan", "mode", "context", "all", "cd", "open",
  "bind", "unbind", "bindings", "daemon-stop", "claude", "codex", "opencode", "pi",
]);

/**
 * The full `/help all` reply: bridge commands grouped by job, then the
 * Claude Code built-ins that pass through to the CLI. Emoji bindings stay out
 * because `/bindings` already lists them.
 */
export function formatFullHelpText(params: {
  mode: BridgeMode;
  activeAdapter: DaemonAdapterKind | null;
}): string {
  const { mode, activeAdapter } = params;
  const line = (command: string, key: string) => `${command} — ${t(key)}`;
  const unavailable = (allowed: boolean) =>
    allowed ? "" : t("help.full.unavailable");

  const sections: string[] = [
    `${t("help.full.title")}\n${t("help.full.context", {
      adapter: activeAdapter ? ADAPTER_LABELS[activeAdapter] : t("status.none"),
      mode: t(`status.mode.${mode.kind}`),
    })}`,
  ];

  const session = [
    line("/help [all]", "help.full.desc.help"),
    line("/status", "help.full.desc.status"),
    line("/resume [n|id]", "help.full.desc.resume"),
    line("/last", "help.full.desc.last"),
    line(newSessionCommand(activeAdapter), "help.full.desc.new"),
    line("/stop", "help.full.desc.stop"),
    line("/close [n]", "help.full.desc.close"),
    line("/context [on|off]", "help.full.desc.context"),
    line("/model [n]", "help.full.desc.model"),
    line("/plan [on|off|prompt]", "help.full.desc.plan"),
    line("/mode [mode]", "help.full.desc.mode"),
    line("/rewind [n]", "help.full.desc.rewind"),
    line("/auto [on|off]", "help.full.desc.auto"),
  ];
  sections.push([t("help.full.section.session"), ...session].join("\n"));

  const windows = [
    line("/cd [n|dir]", "help.full.desc.cd"),
    `${line("/open [new|here]", "help.full.desc.open")}${unavailable(modeAllowsCommand(mode, "open"))}`,
    `${line("/1 /2 …", "help.full.desc.instance")}${unavailable(modeAllowsCommand(mode, "instance"))}`,
    line("/claude [prompt]", "help.full.desc.switch"),
    `${line("/all <prompt>", "help.full.desc.all")}${unavailable(modeAllowsCommand(mode, "all"))}`,
  ];
  sections.push([t("help.full.section.windows"), ...windows].join("\n"));

  const approval = [
    line("/confirm [n] (/yes)", "help.full.desc.confirm"),
    line("/always", "help.full.desc.always"),
    line("/deny [n] [reason] (/no)", "help.full.desc.deny"),
    line("/abort", "help.full.desc.abort"),
    line("/answer <answer>", "help.full.desc.answer"),
  ];
  sections.push([t("help.full.section.approval"), ...approval].join("\n"));

  const binding = [
    line("/bindings", "help.full.desc.bindings"),
    line("/bind [emoji] /command", "help.full.desc.bind"),
    line("/unbind [emoji]", "help.full.desc.unbind"),
  ];
  sections.push([t("help.full.section.binding"), ...binding].join("\n"));

  const admin = [
    line("/lang [zh|en]", "help.full.desc.lang"),
    line("/daemon-stop", "help.full.desc.daemonStop"),
  ];
  sections.push([t("help.full.section.admin"), ...admin].join("\n"));

  if (activeAdapter === "claude") {
    const builtins = CLAUDE_BUILTIN_SLASH_COMMANDS
      .filter((command) => !BRIDGE_COMMAND_NAMES.has(command.slice(1)));
    sections.push([
      t("help.full.section.claude"),
      t("help.full.claudeNote"),
      builtins.join(" "),
    ].join("\n"));
  }

  return sections.join("\n\n");
}

/** Accept the names an operator is likely to type for a permission mode. */
function normalizePermissionMode(target: string): string | null {
  const value = target.trim().toLowerCase();
  if (!value) {
    return null;
  }
  if (value === "next") return "next";
  if (["default", "normal"].includes(value)) return "default";
  if (["accept", "accepts", "acceptedits", "edits"].includes(value)) return "acceptEdits";
  if (["plan", "planning"].includes(value)) return "plan";
  if (["bypass", "bypasspermissions", "yolo"].includes(value)) return "bypassPermissions";
  if (value === "auto") return "auto";
  if (["dontask", "noask"].includes(value)) return "dontAsk";
  return null;
}

function displayPermissionMode(mode: string): string {
  switch (mode) {
    case "default": return t("mode.name.default");
    case "acceptEdits": return t("mode.name.acceptEdits");
    case "plan": return t("mode.name.plan");
    case "bypassPermissions": return t("mode.name.bypassPermissions");
    case "auto": return t("mode.name.auto");
    case "dontAsk": return t("mode.name.dontAsk");
    default: return mode;
  }
}

/** `/rewind`: the conversation points Claude can restore, newest first. */
function formatRewindList(points: BridgeRewindPoint[]): string {
  if (points.length === 0) {
    return t("rewind.empty");
  }
  const list = points
    .map((point) =>
      `${formatWindowIndex(point.index)} ${truncatePreview(point.preview, 60)}`)
    .join("\n");
  return t("rewind.list", { list });
}

export type ControlCommandHost = {
  typing: TypingTracker;
  driver: ChannelDriver;
  localeSettingsFile?: string;
  /** Where `/context on` is persisted; tests point it at a temp file. */
  contextSettingsFile?: string;
  slotManager: SlotManager;
  queueMessage: (
    senderId: string,
    text: string,
    context?: ChannelSendKind,
    targetOverride?: ChannelConversationRef,
  ) => Promise<boolean>;
  getStatus: () => DaemonStatus;
  ensureSlot: (adapter: DaemonAdapterKind, options?: EnsureSlotOptions) => Promise<EnsureSlotResult>;
  dispatchInboundText: (message: BridgeInboundMessage, slot: DaemonSlot) => Promise<unknown>;
  daemonLog: (message: string) => void;
};

/** Daemon control commands: system commands, approvals, answers, broadcast, bindings. */
export class DaemonControlCommands {
  private readonly host: ControlCommandHost;
  private readonly contextSettingsFile: string;
  /** `/context on` makes every reply end with the CLI's context usage. */
  contextUsageOnReply: boolean;

  constructor(host: ControlCommandHost) {
    this.host = host;
    this.contextSettingsFile = host.contextSettingsFile ?? CONTEXT_SETTINGS_FILE;
    this.contextUsageOnReply = readContextUsageOnReply(this.contextSettingsFile);
  }

  async handleEmojiBindingsCommand(
    senderId: string,
    cmd: EmojiBindingsCommand,
  ): Promise<void> {
    switch (cmd.type) {
      case "list": {
        await this.host.queueMessage(senderId, formatBindingsListMessage(listBindings()));
        return;
      }
      case "bind": {
        setBinding(cmd.emoji, cmd.command);
        await this.host.queueMessage(
          senderId,
          t("binding.bound", { emoji: cmd.emoji, command: cmd.command }),
        );
        return;
      }
      case "unbind": {
        const removed = removeBinding(cmd.emoji);
        await this.host.queueMessage(
          senderId,
          removed
            ? t("binding.unbound", { emoji: cmd.emoji })
            : t("binding.notFound", { emoji: cmd.emoji }),
        );
        return;
      }
    }
  }

  async handleSystemCommand(
    message: BridgeInboundMessage,
    activeSlot: DaemonSlot | null,
    command: NonNullable<ReturnType<typeof parseControlCommand>>,
  ): Promise<void> {
    switch (command.type) {
      case "help":
        await this.host.queueMessage(message.senderId, this.formatHelp(command.full));
        return;
      case "last_reply": {
        if (!activeSlot) {
          await this.host.queueMessage(message.senderId, t("lastReply.noWindow"));
          return;
        }
        if (activeSlot.adapter !== "claude") {
          await this.host.queueMessage(
            message.senderId,
            t("lastReply.unsupported", { adapter: activeSlot.adapter }),
          );
          return;
        }
        // The transcript survives daemon restarts, so the last reply is still
        // there even when this process never forwarded it.
        const transcriptPath = activeSlot.runtime.getState().transcriptPath
          ?? activeSlot.savedSession?.transcriptPath;
        // A rewind does not rewrite the transcript, so its tail still ends at
        // the reply the rewind removed. Prefer the reply computed when the
        // rewind ran, until Claude writes the next final reply.
        const rewound = activeSlot.rewoundLastReply;
        const rewoundApplies = Boolean(
          rewound && (!transcriptPath || rewound.transcriptPath === transcriptPath),
        );
        const reply = rewoundApplies
          ? rewound!.text
          : transcriptPath
            ? readClaudeTranscriptFinalReply(transcriptPath)
            : null;
        this.host.daemonLog(
          `last_reply: adapter=${activeSlot.adapter} path=${transcriptPath ?? "(none)"} source=${rewoundApplies ? "rewind" : "transcript"} found=${Boolean(reply)}`,
        );
        if (!reply) {
          await this.host.queueMessage(message.senderId, t("lastReply.empty"));
          return;
        }
        // Resend it exactly as a normal final reply: location, session title,
        // and the context usage when `/context on` is active.
        const runtime = activeSlot.runtime;
        let usage: BridgeContextUsage | null = null;
        if (this.contextUsageOnReply && runtime.getContextUsage) {
          try {
            usage = await runtime.getContextUsage();
          } catch {
            usage = null;
          }
        }
        if (!this.host.slotManager.sessionTitleOf(activeSlot)) {
          await this.host.slotManager.refreshSessionTitles();
        }
        await this.host.queueMessage(
          message.senderId,
          appendBeforeAttachmentBlock(
            reply,
            formatReplyFooter(
              activeSlot,
              usage,
              this.host.slotManager.sessionTitleOf(activeSlot),
              (slot) => this.host.slotManager.windowLocation(slot),
            ),
          ),
        );
        return;
      }
      case "language":
        await this.handleLanguageCommand(message.senderId, command.target);
        return;
      case "status":
        await this.host.queueMessage(
          message.senderId,
          formatDaemonStatus(this.host.getStatus()),
        );
        return;
      case "broadcast":
        await this.handleBroadcastCommand(message, command.text);
        return;
      case "auto":
        await this.handleAutoApprovalCommand(message.senderId, command);
        return;
      case "confirm":
        await this.confirmPendingApproval(message, activeSlot, command.index);
        return;
      case "always":
        await this.resolveApproval("always", message, activeSlot, command.index);
        return;
      case "deny":
        await this.denyPendingApproval(message, activeSlot, command.index, command.reason);
        return;
      case "abort":
        await this.resolveApproval("abort", message, activeSlot, command.index);
        return;
      case "answer":
        await this.answerPendingUserInput(message, activeSlot, command.raw);
        return;
    }
    if (!activeSlot) {
      if (command.type === "close") {
        await this.handleCloseCommand(message.senderId, null, command);
        return;
      }
      if (command.type === "reset" || command.type === "new_session") {
        // `/reset` and `/new` are useful before any window exists: start the
        // CLI this workspace last used with a fresh session, then report it.
        const slots = this.host.slotManager;
        const cwd = slots.activeCwd;
        const adapter = slots.reopenAdapter(cwd) ?? "claude";
        const result = await slots.ensureSlot(adapter, {
          cwd,
          openVisible: true,
          reuseExistingVisible: true,
          sessionStartMode: "new",
        });
        if (!result.activated) {
          await this.host.queueMessage(message.senderId, t("daemon.activateFailed", {
            adapter: slots.sourceName(result.cwd, result.activeAdapter),
            detail: formatDaemonSwitchResultDetail(result),
          }));
          return;
        }
        const slot = slots.getActiveSlot();
        const done = t(command.type === "reset" ? "bridge.reset.done" : "bridge.newSession.done");
        await this.host.queueMessage(
          message.senderId,
          slot ? this.host.slotManager.prefix(slot, done) : done,
        );
        return;
      }
      await this.host.queueMessage(message.senderId, formatNoActiveAdapterMessage());
      return;
    }
    switch (command.type) {
      case "model": {
        const result = await handleAdapterControl(activeSlot.runtime, message.senderId, command);
        await this.host.queueMessage(message.senderId, result.message);
        return;
      }
      case "plan": {
        const result = await handleAdapterControl(activeSlot.runtime, message.senderId, command);
        await this.host.queueMessage(message.senderId, result.message);
        // `/plan <text>` enters plan mode and then sends the text as the
        // next message, so one command both switches and asks.
        if (result.ok && command.enabled && command.prompt) {
          await this.host.dispatchInboundText(
            { ...message, text: command.prompt },
            activeSlot,
          );
        }
        return;
      }
      case "context": {
        const runtime = activeSlot.runtime;
        const target = command.target?.toLowerCase();
        // Repeated emoji encode 1 = on and 2 = off, matching the chat rule
        // that two copies pick the first action and three pick the second.
        const enabled = target === "on" || target === "1";
        const disabled = target === "off" || target === "2";
        if (enabled || disabled) {
          this.contextUsageOnReply = enabled;
          writeContextUsageOnReply(this.contextUsageOnReply, this.contextSettingsFile);
          await this.host.queueMessage(
            message.senderId,
            t(this.contextUsageOnReply ? "context.on" : "context.off"),
          );
          return;
        }
        if (command.target) {
          await this.host.queueMessage(message.senderId, t("context.invalid"));
          return;
        }
        if (!runtime.getContextUsage) {
          await this.host.queueMessage(message.senderId, t("context.unsupported"));
          return;
        }
        try {
          const usage = await runtime.getContextUsage();
          if (!usage) {
            await this.host.queueMessage(message.senderId, t("context.unavailable"));
            return;
          }
          // No rule here: a manual `/context` has no body above it, so a
          // line on its own only adds noise.
          if (!this.host.slotManager.sessionTitleOf(activeSlot)) {
            await this.host.slotManager.refreshSessionTitles();
          }
          await this.host.queueMessage(
            message.senderId,
            [
              this.host.slotManager.slotDisplayName(activeSlot),
              t("context.usage", { percent: usage.percent, detail: usage.detail }),
            ].join("\n"),
          );
        } catch (error) {
          await this.host.queueMessage(message.senderId, t("context.failed", {
            message: error instanceof Error ? error.message : String(error),
          }));
        }
        return;
      }
      case "mode": {
        const runtime = activeSlot.runtime;
        if (!runtime.getPermissionMode || !runtime.setPermissionMode) {
          await this.host.queueMessage(message.senderId, t("mode.unsupported"));
          return;
        }
        try {
          if (!command.target) {
            const current = await runtime.getPermissionMode();
            await this.host.queueMessage(message.senderId, t("mode.list", {
              current: current ? displayPermissionMode(current) : t("mode.unknown"),
            }));
            return;
          }
          const target = normalizePermissionMode(command.target);
          if (!target) {
            await this.host.queueMessage(message.senderId, t("mode.invalid", { target: command.target }));
            return;
          }
          const applied = await runtime.setPermissionMode(target);
          await this.host.queueMessage(message.senderId, t("mode.changed", {
            mode: displayPermissionMode(applied),
          }));
        } catch (error) {
          await this.host.queueMessage(message.senderId, t("mode.failed", {
            message: error instanceof Error ? error.message : String(error),
          }));
        }
        return;
      }
      case "rewind": {
        const runtime = activeSlot.runtime;
        if (!runtime.listRewindPoints || !runtime.rewindTo) {
          await this.host.queueMessage(message.senderId, t("rewind.unsupported"));
          return;
        }
        try {
          if (!command.target) {
            const points = await runtime.listRewindPoints();
            await this.host.queueMessage(message.senderId, formatRewindList(points));
            return;
          }
          const index = Number(command.target);
          if (!Number.isSafeInteger(index) || index < 1) {
            await this.host.queueMessage(message.senderId, t("rewind.invalid"));
            return;
          }
          // Claude's transcript is append-only: after a conversation rewind,
          // its tail still holds the messages that were just removed. Resolve
          // the reply that the shortened conversation ends with before the
          // rewind, so `/last` can answer correctly until the next turn.
          const transcriptPath = activeSlot.runtime.getState().transcriptPath
            ?? activeSlot.savedSession?.transcriptPath;
          const previous = transcriptPath
            && activeSlot.rewoundLastReply?.transcriptPath === transcriptPath
            ? activeSlot.rewoundLastReply
            : null;
          const rewound = transcriptPath
            ? readClaudeTranscriptReplyBeforeRewind(transcriptPath, index, previous ?? undefined)
            : null;
          await runtime.rewindTo(index);
          activeSlot.rewoundLastReply = transcriptPath && rewound
            ? { ...rewound, transcriptPath, atMs: Date.now() }
            : null;
          await this.host.queueMessage(message.senderId, t("rewind.done", { index }));
        } catch (error) {
          await this.host.queueMessage(
            message.senderId,
            t("rewind.failed", {
              message: error instanceof Error ? error.message : String(error),
            }),
          );
        }
        return;
      }
      case "resume": {
        if (!isRemoteResumeEnabled(activeSlot.adapter)) {
          await this.host.queueMessage(
            message.senderId,
            t("daemon.resume.disabled", { channel: this.host.driver.displayName, adapter: activeSlot.adapter }),
          );
          return;
        }
        try {
          let resumeSlot = activeSlot;
          if (activeSlot.adapter === "codex" && command.target) {
            const visible = await this.host.ensureSlot("codex", {
              openVisible: true,
              reuseExistingVisible: true,
            });
            if (!visible.activated) {
              throw new Error(formatDaemonSwitchResultDetail(visible));
            }
            resumeSlot = this.host.slotManager.getSlot(activeSlot.cwd, "codex") ?? activeSlot;
          }
          if (command.target) {
            await resumeSlot.outputBatcher.flushNow();
          }
          const taskBeforeResume = resumeSlot.turns.activeTask;
          const result = await resumeSlot.resumeCoordinator.execute(command.target);
          if (result.kind === "resumed" && taskBeforeResume) {
            resumeSlot.turns.complete(taskBeforeResume);
          }
          await this.host.queueMessage(
            message.senderId,
            this.host.slotManager.prefix(resumeSlot, result.message),
          );
        } catch (error) {
          await this.host.queueMessage(
            message.senderId,
            this.host.slotManager.prefix(
              activeSlot,
              error instanceof Error ? error.message : String(error),
            ),
          );
        }
        return;
      }
      case "new_session":
        if (!activeSlot.runtime.createSession) {
          await this.host.queueMessage(
            message.senderId,
            t("bridge.newSession.unavailable", {
              adapter: activeSlot.adapter,
              command: "/new",
              hint: t(`bridge.newSession.hint.${newSessionHintKind(activeSlot.adapter)}`),
            }),
          );
          return;
        }
        await activeSlot.outputBatcher.flushNow();
        activeSlot.outputBatcher.clear();
        activeSlot.pendingConfirmations = [];
        activeSlot.pendingUserInput = null;
        activeSlot.resumeCoordinator.clear();
        await activeSlot.runtime.createSession();
        this.host.daemonLog(`new_session: adapter=${activeSlot.adapter}`);
        return;
      case "close":
        await this.handleCloseCommand(message.senderId, activeSlot, command);
        return;
      case "stop": {
        const interrupted = await activeSlot.runtime.interrupt();
        await this.host.queueMessage(
          message.senderId,
          this.host.slotManager.prefix(
            activeSlot,
            interrupted
              ? t("bridge.interrupt.workerSent")
              : t("bridge.interrupt.workerIdle"),
          ),
        );
        return;
      }
      case "reset":
        await activeSlot.outputBatcher.flushNow();
        activeSlot.outputBatcher.clear();
        activeSlot.pendingConfirmations = [];
        activeSlot.pendingUserInput = null;
        activeSlot.resumeCoordinator.clear();
        await activeSlot.runtime.reset();
        this.host.daemonLog(`reset: adapter=${activeSlot.adapter}`);
        await this.host.queueMessage(
          message.senderId,
          this.host.slotManager.prefix(activeSlot, t("bridge.reset.done")),
        );
        return;
    }
  }

  /**
   * `/close` ends the current window; `/close <number>` ends the numbered
   * window from `/cd`. Only that session's CLI and terminal tab/window are
   * torn down — other windows in the same directory keep running.
   */
  private async handleCloseCommand(
    senderId: string,
    activeSlot: DaemonSlot | null,
    command: Extract<NonNullable<ReturnType<typeof parseControlCommand>>, { type: "close" }>,
  ): Promise<void> {
    if (command.invalid) {
      await this.host.queueMessage(senderId, t("daemon.close.usage"));
      return;
    }
    const slots = this.host.slotManager;
    let slot = activeSlot;
    if (command.index !== undefined) {
      slot = slots.selectableSlots()
        .find((entry) => entry.index === command.index)?.slot ?? null;
      if (!slot) {
        await this.host.queueMessage(senderId, t("daemon.close.badIndex", {
          index: command.index,
        }));
        return;
      }
    }
    if (!slot) {
      const windows = slots.selectableSlots();
      if (windows.length === 0) {
        await this.host.queueMessage(senderId, t("daemon.slot.empty"));
        return;
      }
      if (windows.length > 1) {
        // No window is current: do not guess which one to end.
        await this.host.queueMessage(senderId, t("daemon.close.choose", {
          list: this.formatWindowEntries(windows),
        }));
        return;
      }
      slot = windows[0]!.slot;
    }
    const source = slots.slotDisplayName(slot);
    if (this.isSlotBusyForBroadcast(slot)) {
      await this.host.queueMessage(senderId, t("daemon.close.busy", { source }));
      return;
    }
    await slot.outputBatcher.flushNow();
    slot.outputBatcher.clear();
    slot.pendingConfirmations = [];
    slot.pendingUserInput = null;
    slot.userInputProgress = undefined;
    slot.resumeCoordinator.clear();
    this.host.typing.stop(slot, "window_closed");
    this.host.daemonLog(
      `window_close: adapter=${slot.adapter} instance=${slot.instance} cwd=${slot.cwd}`,
    );
    const tabClosed = await slots.closeSlot(slot);
    // `/close` moves the operator to the remaining window they used most
    // recently. Answer with the closed window plus every window still
    // running, the current one marked, so the next message's target is
    // explicit without a follow-up `/cd`.
    await slots.refreshSessionTitlesUntilAvailable();
    let done = `${t("daemon.close.done", { source })}\n\n${this.formatWindowList()}`;
    if (!tabClosed.closed) {
      const noticeKey =
        tabClosed.outcome === "busy"
          ? "daemon.close.tabBusy"
          : tabClosed.outcome === "error"
            ? "daemon.close.tabError"
            : "daemon.close.tabUnsupported";
      done += `\n${t(noticeKey)}`;
    }
    await this.host.queueMessage(senderId, done);
  }

  async handleLanguageCommand(senderId: string, target?: string): Promise<void> {
    await this.host.queueMessage(senderId, await handleLanguageControl({
      target,
      settingsFile: this.host.localeSettingsFile ?? LANGUAGE_FILE,
      adapters: this.host.slotManager.allSlots().map((slot) => slot.runtime),
    }));
  }

  /**
   * `/cd` lists every window; `/cd <number>` switches to that window and
   * `/cd <name>` to a window or directory by name. Windows are the unit: two
   * sessions in one directory are listed and selected separately, so a pick
   * never has to guess which session a directory means. With no window at all
   * it starts the CLI last used in the home directory, so `/cd` always answers
   * with something the operator can act on.
   */
  async handleWorkspaceCommand(senderId: string, target: string): Promise<void> {
    const slots = this.host.slotManager;
    if (!target && slots.selectableSlots().length === 0) {
      if (!(await this.startWindowForListing(senderId))) {
        return;
      }
    }
    const windows = slots.selectableSlots();
    if (!target) {
      // Titles come from each CLI's own session list, so the operator can tell
      // two windows of the same directory apart by what they were working on.
      await slots.refreshSessionTitlesUntilAvailable();
      if (windows.length === 1) {
        const only = windows[0]!;
        await this.host.queueMessage(senderId, t("daemon.cd.single", {
          source: only.label,
          title: this.formatWindowTitle(only.slot),
        }));
        return;
      }
      await this.host.queueMessage(senderId, this.formatWindowList());
      return;
    }
    if (/^\d+$/.test(target)) {
      const picked = windows.find((entry) => entry.index === Number(target));
      if (!picked) {
        await this.host.queueMessage(senderId, this.withWindowList(t("daemon.cd.notFound", { target })));
        return;
      }
      await this.switchToWindow(senderId, picked.slot);
      return;
    }
    // A `directory/window` name picks exactly that window. Anything else is a
    // directory name, which keeps its old meaning: that directory's window.
    // Accept the current `directory/instance` label and the older
    // `directory/adapter` spelling used before window locations carried a
    // number, so a familiar `/cd directory/adapter` keeps working.
    const byLabel = windows.find((entry) =>
      entry.label === target
      || slots.windowLabel(entry.slot) === target
      || `${slots.workspaceLabel(entry.slot.cwd)}/${entry.slot.adapter}` === target);
    if (byLabel) {
      await this.switchToWindow(senderId, byLabel.slot);
      return;
    }
    const named = slots.workspaces().filter((cwd) =>
      slots.workspaceLabel(cwd) === target || path.basename(cwd) === target);
    if (named.length > 1) {
      await this.host.queueMessage(senderId, t("daemon.cd.ambiguous", { target }));
      return;
    }
    const match = named[0];
    if (!match) {
      await this.host.queueMessage(senderId, this.withWindowList(t("daemon.cd.notFound", { target })));
      return;
    }
    // A directory running several sessions has no single answer: say so and
    // let the operator pick the window, instead of guessing one of them.
    const inDirectory = windows.filter((entry) => isSameWorkspace(entry.slot.cwd, match));
    if (inDirectory.length > 1) {
      await this.host.queueMessage(
        senderId,
        t("daemon.cd.directoryAmbiguous", {
          label: slots.workspaceLabel(match),
          list: this.formatWindowEntries(inDirectory),
        }),
      );
      return;
    }
    const slot = slots.switchWorkspace(match);
    this.host.daemonLog(
      `window_switched: cwd=${match} adapter=${slot?.adapter ?? "(none)"} instance=${slot?.instance ?? "(none)"}`,
    );
    if (!slot) {
      // The workspace has no running window: say so and show the windows that
      // can actually receive a message, instead of leaving a dead selection.
      await this.host.queueMessage(
        senderId,
        `${t("daemon.cd.empty", { label: slots.workspaceLabel(match) })}\n\n${this.formatWindowList()}`,
      );
      return;
    }
    await this.host.queueMessage(senderId, this.switchedMessage(slot));
  }

  /**
   * `/cd` with nothing running starts the CLI last used in the current
   * (home) directory, so the list always has a window to name. Starting is
   * best effort: without a remembered CLI the operator is told how to start
   * one instead.
   */
  private async startWindowForListing(senderId: string): Promise<boolean> {
    const slots = this.host.slotManager;
    const cwd = slots.activeCwd;
    const adapter = slots.reopenAdapter(cwd);
    if (!adapter) {
      await this.host.queueMessage(senderId, t("daemon.slot.empty"));
      return false;
    }
    this.host.daemonLog(`window_started_by_cd: adapter=${adapter} cwd=${cwd}`);
    const result = await this.host.ensureSlot(adapter, { cwd, openVisible: true });
    if (!result.activated) {
      await this.host.queueMessage(senderId, t("daemon.activateFailed", {
        adapter: slots.sourceName(result.cwd, result.activeAdapter),
        detail: formatDaemonSwitchResultDetail(result),
      }));
      return false;
    }
    return true;
  }

  /** `/cd` confirmation: the window and its session title in one format. */
  private switchedMessage(slot: DaemonSlot): string {
    return t("daemon.cd.switched", {
      source: this.host.slotManager.slotDisplayName(slot),
    });
  }

  /** Select one window and answer `/cd` for it; its own confirmation covers the move. */
  private async switchToWindow(senderId: string, slot: DaemonSlot): Promise<void> {
    await this.host.slotManager.refreshSessionTitlesUntilAvailable();
    this.host.slotManager.selectSlot(slot, "explicit_switch");
    this.host.daemonLog(
      `window_switched: cwd=${slot.cwd} adapter=${slot.adapter} instance=${slot.instance}`,
    );
    await this.host.queueMessage(senderId, this.switchedMessage(slot));
  }

  private withWindowList(text: string): string {
    return `${text}\n\n${this.formatWindowList()}`;
  }

  /** Every live window as a flat numbered list, current one marked. */
  formatWindowList(): string {
    const windows = this.host.slotManager.selectableSlots();
    if (windows.length === 0) {
      return t("daemon.slot.empty");
    }
    return t("daemon.cd.list", { list: this.formatWindowEntries(windows) });
  }

  /** Numbered `directory/window` lines, with attached and current markers. */
  private formatWindowEntries(
    entries: ReturnType<SlotManager["selectableSlots"]>,
  ): string {
    const slots = this.host.slotManager;
    return entries
      .map(({ index, slot, label }) => {
        const current = slots.isCurrentSlot(slot);
        return `${current ? "👉 " : ""}${t("daemon.cd.item", {
          index: formatWindowIndex(index),
          label,
          title: this.formatWindowTitle(slot),
          attached: slot.attached ? t("daemon.cd.attached") : "",
        })}`;
      })
      .join("\n");
  }

  /** ` — session title`, or nothing when the CLI did not report one. */
  private formatWindowTitle(slot: DaemonSlot): string {
    const title = this.host.slotManager.sessionTitleOf(slot);
    return title ? t("daemon.cd.title", { title: truncatePreview(title, 48) }) : "";
  }

  /** The running windows as a numbered list an empty selection can pick from. */
  formatSlotList(): string {
    const slots = this.host.slotManager.selectableSlots();
    if (slots.length === 0) {
      return t("daemon.slot.empty");
    }
    const list = slots
      .map(({ index, slot, label }) => t("daemon.slot.item", {
        index: formatWindowIndex(index),
        label,
        title: this.formatWindowTitle(slot),
      }))
      .join("\n");
    return t("daemon.slot.list", { list });
  }

  /**
   * Every command this bridge accepts right now: the emoji routes from the
   * live bindings file, then the slash commands filtered to those the current
   * bridge mode allows, so the reply only lists what the operator can use.
   */
  formatHelp(full = false): string {
    const slots = this.host.slotManager;
    const mode = slots.mode;
    const activeAdapter = slots.getActiveSlot()?.adapter ?? slots.activeAdapter;
    if (full) {
      return formatFullHelpText({ mode, activeAdapter });
    }
    const sections: string[] = [];

    const bindings = listBindings();
    const emojiLines = Array.from(bindings.entries())
      .map(([emoji, command]) => `${displayBindingEmoji(emoji)} → ${command}`);
    sections.push(`${t("help.section.emoji")}\n${emojiLines.join("\n")}`);

    // Same visibility rules as the welcome: commands with an emoji route are
    // named by that route, and the approval/question commands stay out.
    const commands: string[] = [
      "/stop", "/close", "/plan", "/mode", "/context", "/resume", "/last", "/rewind",
      newSessionCommand(activeAdapter),
    ];
    if (modeAllowsCommand(mode, "cd")) commands.push("/cd");
    // `/cd` already lists every window — several sessions in one directory
    // included — with a number, so the numbered instance switch and the
    // broadcast stay out of the help.
    if (modeAllowsCommand(mode, "open")) commands.push("/open");
    const visible = filterBoundCommands(commands, listBindings());
    sections.push(`${t("help.section.commands")}\n${visible.join("、")}`);

    sections.push(`${t("help.section.binding")}\n/bind [表情] /命令\n/unbind [表情]`);

    // Point at the full list without hardcoding the emoji: the operator may
    // have rebound or removed the `/help` route.
    const helpEmoji = Array.from(bindings.entries())
      .find(([, command]) => command === "/help")?.[0];
    sections.push(helpEmoji
      ? t("help.full.hintEmoji", { emoji: displayBindingEmoji(helpEmoji) })
      : t("help.full.hint"));
    return sections.join("\n\n");
  }

  /** `workspace/instance — session title`, as shown in cross-window lists. */
  private sourceOf(slot: DaemonSlot): string {
    return this.host.slotManager.slotDisplayName(slot);
  }

  /** Slots matching a predicate, ordered by workspace list then adapter. */
  private slotsWhere(predicate: (slot: DaemonSlot) => boolean): DaemonSlot[] {
    const slots = this.host.slotManager;
    return slots.workspaces().flatMap((cwd) => slots.slotsIn(cwd)).filter(predicate);
  }

  /**
   * The approval target: the numbered entry when an index is given,
   * otherwise the current slot. Replies with the numbered list when the
   * current slot has nothing pending but other slots do.
   */
  private async resolveApprovalTarget(
    senderId: string,
    activeSlot: DaemonSlot | null,
    index: number | undefined,
  ): Promise<DaemonSlot | null> {
    const pending = this.slotsWhere((slot) => slot.pendingConfirmations.length > 0);
    if (index !== undefined) {
      const target = pending[index - 1];
      if (!target) {
        await this.host.queueMessage(senderId, t("daemon.approval.badIndex", { index }));
      }
      return target ?? null;
    }
    if (activeSlot && activeSlot.pendingConfirmations.length > 0) {
      return activeSlot;
    }
    if (pending.length === 0) {
      await this.host.queueMessage(senderId, t("approval.noPending"));
      return null;
    }
    const list = pending.map((slot, i) => t("daemon.approval.item", {
      index: i + 1,
      source: this.sourceOf(slot),
      summary: slot.pendingConfirmations[0]!.commandPreview,
    }));
    await this.host.queueMessage(
      senderId,
      t("daemon.approval.pendingElsewhere", { list: list.join("\n") }),
    );
    return null;
  }

  /** `/auto on|off` switches auto-approval for every window until the daemon exits. */
  private async handleAutoApprovalCommand(
    senderId: string,
    command: { enabled?: boolean; invalid?: boolean },
  ): Promise<void> {
    if (command.invalid) {
      await this.host.queueMessage(senderId, t("approval.auto.usage"));
      return;
    }
    if (command.enabled === undefined) {
      await this.host.queueMessage(senderId, t(isAutoApprovalEnabled() ? "approval.auto.statusOn" : "approval.auto.statusOff"));
      return;
    }
    setAutoApprovalOverride(command.enabled);
    const results = await Promise.allSettled(
      this.slotsWhere(() => true).map((slot) => slot.runtime.setAutoApproval?.(command.enabled!) ?? true),
    );
    const needsRestart = results.some((result) => result.status === "rejected" || result.value === false);
    this.host.daemonLog(`auto_approval: enabled=${command.enabled} needs_restart=${needsRestart}`);
    await this.host.queueMessage(
      senderId,
      t(command.enabled ? "approval.auto.enabled" : "approval.auto.disabled")
        + (needsRestart ? `\n${t("approval.auto.companionRestart")}` : ""),
    );
  }

  async confirmPendingApproval(
    message: BridgeInboundMessage,
    activeSlot: DaemonSlot | null,
    index?: number,
  ): Promise<void> {
    await this.resolveApproval("confirm", message, activeSlot, index);
  }

  async denyPendingApproval(
    message: BridgeInboundMessage,
    activeSlot: DaemonSlot | null,
    index?: number,
    reason?: string,
  ): Promise<void> {
    await this.resolveApproval("deny", message, activeSlot, index, reason);
  }

  private async resolveApproval(
    action: ApprovalDecision,
    message: BridgeInboundMessage,
    activeSlot: DaemonSlot | null,
    index: number | undefined,
    reason?: string,
  ): Promise<void> {
    const slot = await this.resolveApprovalTarget(message.senderId, activeSlot, index);
    if (!slot) {
      return;
    }

    const pending = slot.pendingConfirmations[0]!;
    const liveState = slot.runtime.getState();
    let requestId = pending.requestId;
    if (liveState.pendingApprovals !== undefined) {
      const shown = slot.displayedApprovalRequestId;
      if (!shown || !liveState.pendingApprovals.some((request) => request.requestId === shown)) {
        // The operator has not seen the current request yet (its prompt is
        // still queued, or the one they saw was settled locally): show it
        // instead of deciding blind.
        await this.host.queueMessage(
          message.senderId,
          this.host.slotManager.prefix(slot, formatApprovalMessage(pending, liveState)),
          "approval_required",
        );
        slot.displayedApprovalRequestId = pending.requestId;
        return;
      }
      requestId = shown;
    }
    const request = liveState.pendingApprovals?.find((candidate) => candidate.requestId === requestId) ?? pending;
    const reply = (text: string) => this.host.queueMessage(message.senderId, this.host.slotManager.prefix(slot, text));
    if ((action === "always" || action === "abort") && !request.extraDecisions?.includes(action)) {
      await reply(t(`approval.unsupported.${action}`, { adapter: slot.adapter }));
      return;
    }
    const nativeReason = action !== "confirm" && action !== "always" && reason && request.denyReasonSupported;
    const count = await slot.runtime.resolveApproval(action, requestId, nativeReason ? { reason } : undefined) ? 1 : 0;
    if (!count) {
      await reply(t(action === "confirm" || action === "always" ? "bridge.approval.applyFailed" : "bridge.approval.denyFailed"));
      return;
    }
    const adapterState = slot.runtime.getState();
    slot.pendingConfirmations = (adapterState.pendingApprovals ?? (adapterState.pendingApproval ? [adapterState.pendingApproval] : []))
      .map((request) => toPendingApproval({ type: "approval_required", request, timestamp: nowIso() }));
    // The CLI works again unless the turn was stopped.
    if (action === "abort") this.host.typing.stop(slot, "approval_abort");
    else this.host.typing.resume(slot);
    this.host.daemonLog(
      `approval_resolved: adapter=${slot.adapter} decision=${action} reason=${reason ? (nativeReason ? "native" : "deferred") : "none"}`
        + ` command=${truncatePreview(request.commandPreview)}`,
    );
    if (!reason || action === "confirm" || action === "always") {
      await reply(t(`approval.resolved.${action}`));
      return;
    }
    if (nativeReason) {
      await reply(t("approval.resolved.denyWithReason"));
      return;
    }
    // The CLI cannot take a reason with the rejection: send it as the next
    // message once the turn settles (the deferred queue drains for Codex).
    if (slot.adapter === "codex") {
      slot.deferredInputs.push({ message: { ...message, text: t("approval.denyReasonPrompt", { reason }) } });
      await reply(t("approval.resolved.denyReasonQueued"));
      return;
    }
    await reply(t("approval.resolved.denyReasonDropped"));
  }

  /**
   * `/answer <reply>` answers the current slot's question;
   * `/answer #<number> <reply>` answers an entry of the waiting list;
   * a bare `/answer` lists every waiting question.
   */
  async answerPendingUserInput(
    message: BridgeInboundMessage,
    activeSlot: DaemonSlot | null,
    raw: string,
  ): Promise<void> {
    const waiting = this.slotsWhere((slot) => slot.pendingUserInput !== null);
    const listWaiting = () => waiting.map((slot, i) => t("daemon.answer.item", {
      index: i + 1,
      source: this.sourceOf(slot),
      summary: slot.pendingUserInput!.summary,
    })).join("\n");

    const numbered = raw.match(/^#(\d+)\s*([\s\S]*)$/);
    let slot: DaemonSlot;
    let reply = raw;
    if (numbered) {
      const index = Number(numbered[1]);
      const target = waiting[index - 1];
      reply = numbered[2] ?? "";
      if (!target) {
        await this.host.queueMessage(message.senderId, t("daemon.answer.badIndex", { index }));
        return;
      }
      slot = target;
    } else if (!raw.trim()) {
      await this.host.queueMessage(
        message.senderId,
        waiting.length > 0
          ? t("daemon.answer.list", { list: listWaiting() })
          : t("bridge.answer.none"),
      );
      return;
    } else if (activeSlot?.pendingUserInput) {
      slot = activeSlot;
    } else {
      await this.host.queueMessage(
        message.senderId,
        waiting.length > 0
          ? t("daemon.answer.pendingElsewhere", { list: listWaiting() })
          : t("bridge.answer.none"),
      );
      return;
    }

    const pending = slot.pendingUserInput!;
    const parsed = pending.questions.length > 1 && !isKeyedUserInputAnswer(reply, pending)
      ? this.answerNextQuestion(slot, pending, reply)
      : parsePendingUserInputAnswerCommand(reply, pending);
    if ("error" in parsed) {
      await this.host.queueMessage(
        message.senderId,
        this.host.slotManager.prefix(slot, parsed.error),
      );
      return;
    }
    if ("next" in parsed) {
      await this.host.queueMessage(
        message.senderId,
        this.host.slotManager.prefix(slot, formatUserInputQuestionMessage(pending, parsed.next, slot.runtime.getState())),
        "user_input_required",
      );
      return;
    }
    slot.userInputProgress = undefined;

    const submitted = await slot.runtime.submitUserInput(parsed.answers, pending.requestId);
    if (!submitted) {
      await this.host.queueMessage(
        message.senderId,
        this.host.slotManager.prefix(slot, t("bridge.answer.failed")),
      );
      return;
    }

    if (slot.pendingUserInput?.requestId === pending.requestId) slot.pendingUserInput = null;
    if (pending.requestId !== undefined) slot.answeredUserInputRequestId = pending.requestId;
    this.host.typing.resume(slot);
    this.host.daemonLog(
      `user_input_answered: adapter=${slot.adapter} preview=${parsed.preview}`,
    );
    await this.host.queueMessage(
      message.senderId,
      this.host.slotManager.prefix(slot, t("bridge.answer.sent")),
    );
  }

  /**
   * Record the answer to the question the operator is on; returns the next
   * question's index, or every answer once the last one is answered.
   */
  private answerNextQuestion(
    slot: DaemonSlot,
    pending: PendingUserInputRequest,
    reply: string,
  ): { next: number } | { answers: Record<string, string[]>; preview: string } | { error: string } {
    const progress = slot.userInputProgress?.request === pending
      ? slot.userInputProgress
      : { request: pending, index: 0, answers: {} };
    const question = pending.questions[progress.index]!;
    const parsed = parseUserInputQuestionAnswer(question, reply);
    if ("error" in parsed) return parsed;
    progress.answers[question.id] = parsed.answers;
    progress.index++;
    slot.userInputProgress = progress;
    if (progress.index < pending.questions.length) return { next: progress.index };
    return { answers: progress.answers, preview: formatUserInputAnswerPreview(pending, progress.answers) };
  }

  private isSlotBusyForBroadcast(slot: DaemonSlot): boolean {
    const state = slot.runtime.getState();
    if (slot.turns.hasActiveTask) return true;
    if (slot.pendingConfirmations.length > 0 || slot.pendingUserInput) return true;
    if (slot.deferredInputs.length > 0) return true;
    if (state.status === "busy" || state.status === "awaiting_approval" || state.status === "awaiting_input") {
      return true;
    }
    return false;
  }

  /**
   * `/all` broadcasts to every window of the current workspace: all CLI
   * types, or all numbered windows of one CLI. A single bridge has no use
   * for it.
   */
  private async handleBroadcastCommand(
    message: BridgeInboundMessage,
    text: string,
  ): Promise<void> {
    const slots = this.host.slotManager;
    if (!modeAllowsCommand(slots.mode, "all")) {
      await this.host.queueMessage(message.senderId, t("daemon.mode.allUnavailable"));
      return;
    }
    const cwd = slots.activeCwd;
    const startedSlots = slots.slotsIn(cwd);
    if (startedSlots.length === 0) {
      await this.host.queueMessage(
        message.senderId,
        t("daemon.broadcast.empty"),
      );
      return;
    }

    const busySlots = startedSlots.filter((slot) => this.isSlotBusyForBroadcast(slot));
    if (busySlots.length > 0) {
      const names = busySlots.map((slot) => slotName(slot)).join(", ");
      this.host.daemonLog(`broadcast_canceled_busy: busy=[${names}]`);
      await this.host.queueMessage(
        message.senderId,
        t("daemon.broadcast.busy", { workers: t(busySlots.length > 1 ? "daemon.broadcast.multipleBusy" : "daemon.broadcast.singleBusy"), names }),
      );
      return;
    }

    const broadcastMessage: BridgeInboundMessage = { ...message, text };
    const dispatched: string[] = [];
    for (const slot of startedSlots) {
      this.host.daemonLog(`broadcast_input: adapter=${slot.adapter} instance=${slot.instance} cwd=${cwd} text=${truncatePreview(text)}`);
      await this.host.dispatchInboundText(broadcastMessage, slot);
      dispatched.push(slotName(slot));
    }
    // Multi-CLI modes name the CLI types that did not get the prompt.
    const skipped = slots.mode.kind === "multi_instance"
      ? []
      : DAEMON_ADAPTERS.filter((adapter) => !startedSlots.some((slot) => slot.adapter === adapter));

    const lines = [
      t("daemon.broadcast.sent", { count: dispatched.length, workers: t(dispatched.length > 1 ? "daemon.broadcast.multipleWorkers" : "daemon.broadcast.singleWorker"), names: dispatched.join(", ") }),
    ];
    if (skipped.length > 0) {
      lines.push(t("daemon.broadcast.skipped", { names: skipped.join(", ") }));
    }
    await this.host.queueMessage(message.senderId, lines.join("\n"));
  }
}
