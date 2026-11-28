// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import path from "node:path";
import { delay } from "../bridge/bridge-adapters.shared.ts";
import type { BridgeContextUsage, BridgeEvent } from "../bridge/bridge-types.ts";
import { t } from "../i18n/index.ts";
import {
  formatApprovalMessage,
  formatLocalInputText,
  formatSessionSwitchMessage,
  formatTaskFailedMessage,
  formatAutoApprovalSummary,
  isHarnessOnlyPrompt,
  localInputLabel,
  REPLY_FOOTER_RULE,
} from "../bridge/message-formatting.ts";
import { appendBeforeAttachmentBlock } from "../bridge/outbound-attachments.ts";
import { formatUserInputRequestMessage } from "../bridge/user-input-messages.ts";
import { nowIso, truncatePreview } from "../bridge/bridge-utils.ts";
import { shouldForwardSessionSwitchEvent } from "../bridge/bridge-session-resume.ts";
import {
  formatUserFacingBridgeFatalError,
  shouldForwardBridgeEvent,
  shouldSuppressCodexLocalThreadNotice,
  type ChannelSendKind,
} from "../channels/wechat/wechat-forwarding.ts";
import { forwardBridgeEvent } from "../core/bridge-event-forwarder.ts";
import type { ChannelRuntime } from "../channels/channel-registry.ts";
import type { ChannelDriver } from "../core/channel-driver.ts";
import type {
  BridgeChannelPort,
  ChannelConversationRef,
  ChannelOutputKind,
} from "../core/channel-types.ts";
import { log, logError } from "./daemon-shared.ts";
import type { TypingTracker } from "./typing-tracker.ts";
import type { OutboundDispatcher } from "../core/outbound-dispatcher.ts";
import {
  type DaemonSlot,
  toPendingApproval,
  toPendingUserInput,
} from "./daemon-slot.ts";

const FATAL_NOTICE_GRACE_MS = 1_000;
const STOPPED_TYPING_STATUSES = new Set(["idle", "stopped", "error"]);
/** Local prompts reported with one reply before the oldest are dropped. */
const MAX_REPORTED_LOCAL_INPUTS = 5;

/** A notice whose first line already is its own `[window]` label. */
function hasOwnWindowHeader(text: string): boolean {
  return /^\[[^\]\n]+\]\r?\n/.test(text.trim());
}

/**
 * Where the reply came from, plus the CLI's context usage when available.
 * The location line is always present so every pushed reply names its
 * directory and session, even when the CLI reports no usage.
 */
export function formatReplyFooter(
  slot: DaemonSlot,
  usage: BridgeContextUsage | null,
  title?: string,
  slotLocation?: (slot: DaemonSlot) => string,
): string {
  const location = slotLocation?.(slot)
    ?? `${path.basename(slot.cwd)}/${slot.instance}`;
  const trimmedTitle = title?.trim();
  const lines = [
    REPLY_FOOTER_RULE,
    trimmedTitle
      ? t("context.replyLocation", {
          location,
          title: truncatePreview(trimmedTitle, 48),
        })
      : t("context.replyLocationNoTitle", { location }),
  ];
  if (usage) {
    lines.push(t("context.replyLine", {
      percent: usage.percent,
      detail: usage.detail,
    }));
  }
  return lines.join("\n");
}

function toChannelSendKind(kind: ChannelOutputKind): ChannelSendKind {
  if (kind === "mirrored_input") {
    return "mirrored_user_input";
  }
  if (kind === "status") {
    return "message";
  }
  return kind;
}

export type SlotEventHost = {
  channel: ChannelRuntime;
  driver: ChannelDriver;
  typing: TypingTracker;
  operatorId: string;
  fallbackConversation: ChannelConversationRef;
  outbound: OutboundDispatcher;
  queueMessage: (
    senderId: string,
    text: string,
    context?: ChannelSendKind,
    targetOverride?: ChannelConversationRef,
  ) => Promise<boolean>;
  resolveSlotOutputTarget: (slot: DaemonSlot) => ChannelConversationRef;
  maybeDrainDeferredInputs: (slot: DaemonSlot) => Promise<void>;
  disposeDeadSlot: (slot: DaemonSlot) => void;
  releaseSlot: (slot: DaemonSlot) => void;
  /** Persist the session the slot now follows. */
  syncSession: (slot: DaemonSlot) => void;
  /**
   * Title the slot's session has in its CLI's own resume picker, read from
   * the CLI when the cached copy is missing. Undefined when it has none.
   */
  resolveSessionTitle?: (slot: DaemonSlot) => Promise<string | undefined>;
  /** `directory/window` label used in the reply footer. */
  slotLocation?: (slot: DaemonSlot) => string;
  /** Whether replies carry the CLI's context usage at the end. */
  contextUsageOnReply?: () => boolean;
  /** Context usage the slot's CLI reports, when it reports one. */
  resolveContextUsage?: (slot: DaemonSlot) => Promise<BridgeContextUsage | null>;
  /**
   * Follow a window right before it pushes a message to the chat. The last
   * message the operator received is the window their next message answers,
   * so every slot push moves the selection to that slot.
   */
  followPushedSlot?: (slot: DaemonSlot) => boolean;
  /** True once the daemon has started shutting down. */
  isShuttingDown: () => boolean;
  /** Wait before reporting a fatal error, to tell it apart from shutdown. */
  fatalNoticeGraceMs?: number;
  /** Source prefix for slot output (`[adapter]` or `[workspace/adapter]`). */
  prefix: (slot: DaemonSlot, text: string) => string;
  daemonLog: (message: string) => void;
};

function createSlotChannelPort(host: SlotEventHost, slot: DaemonSlot): BridgeChannelPort {
  const adapter = slot.adapter;
  return host.channel.createPort({
    sendTextToTarget: (target, text, kind) =>
      host.queueMessage(
        host.operatorId,
        text,
        toChannelSendKind(kind),
        target,
      ),
    sendTextToRecipient: (recipientId, text, context) =>
      host.queueMessage(recipientId, text, context as ChannelSendKind),
    queueAttachment: (action) => host.outbound.queueAttachment(action),
    prefixText: (_currentAdapter, text) => host.prefix(slot, text),
    onEmptyVisibleReply: (currentAdapter, rawText) => {
      host.daemonLog(
        `empty_visible_final_reply: adapter=${currentAdapter ?? adapter} raw=${truncatePreview(rawText)}`,
      );
    },
    onTextSent: (currentAdapter, text) => {
      host.daemonLog(
        `final_reply_sent: adapter=${currentAdapter ?? adapter} chars=${Array.from(text).length}`,
      );
    },
  });
}

/**
 * Local prompts to report with the next message, or null when there are
 * none. They are cleared either way: a turn that produced no answer must not
 * make them show up next to some later, unrelated message.
 */
function takePendingLocalInputs(slot: DaemonSlot): string[] | null {
  if (slot.pendingLocalInputs.length === 0) {
    return null;
  }
  const inputs = slot.pendingLocalInputs.splice(0).filter((text) => text.trim().length > 0);
  return inputs.length > 0 ? inputs : null;
}

function formatReportedLocalInputs(slot: DaemonSlot, inputs: string[]): string {
  return inputs
    .map((text) => `${localInputLabel(slot.adapter)}:\n${text}`)
    .join("\n\n");
}

/** Forward one adapter event from a daemon slot to the channel. */
export function handleSlotEvent(host: SlotEventHost, slot: DaemonSlot, event: BridgeEvent): void {
  slot.controller.syncLocalClientEndpoint();
  host.syncSession(slot);
  const adapterState = slot.runtime.getState();
  const channelPort = createSlotChannelPort(host, slot);
  const eventTarget = host.driver.capabilities.multiConversation
    ? host.resolveSlotOutputTarget(slot)
    : host.fallbackConversation;
  const eventTask = slot.turns.activeTask;
  if (adapterState.pendingApprovals !== undefined) {
    const previous = new Map(slot.pendingConfirmations.map((pending) => [pending.requestId, pending]));
    slot.pendingConfirmations = adapterState.pendingApprovals.map((request) => {
      const existing = previous.get(request.requestId);
      return existing ? { ...existing, ...request } : toPendingApproval({ type: "approval_required", request, timestamp: nowIso() });
    });
  }
  if (slot.pendingConfirmations.length > 0 && !adapterState.pendingApproval) {
    slot.pendingConfirmations = [];
  }
  if (slot.pendingUserInput && (!adapterState.pendingUserInput
    || (slot.pendingUserInput.requestId !== undefined && slot.pendingUserInput.requestId !== adapterState.pendingUserInput.requestId))) {
    slot.pendingUserInput = null;
  }

  slot.eventForwardChain = slot.eventForwardChain
    .then(() => forwardBridgeEvent(event, {
    stdout: (next) => {
      slot.lastOutputAt = Date.now();
      if (shouldForwardBridgeEvent(slot.adapter, next.type)) {
        slot.outputBatcher.push(next.text);
      }
    },
    stderr: (next) => {
      slot.lastOutputAt = Date.now();
      if (shouldForwardBridgeEvent(slot.adapter, next.type)) {
        slot.outputBatcher.push(next.text);
      }
    },
    finalReply: (next) => {
      host.typing.stop(slot, "final_reply");
      slot.lastFinalReplyAtMs = Date.now();
      slot.lastOutputAt = slot.lastFinalReplyAtMs;
      // The conversation has a newer reply now; the rewind snapshot is stale.
      slot.rewoundLastReply = null;
      host.daemonLog(`final_reply: adapter=${slot.adapter} text=${truncatePreview(next.text)}`);
      const autoSummary = formatAutoApprovalSummary(slot.autoApprovals);
      slot.autoApprovals = {};
      const localInputs = takePendingLocalInputs(slot);
      const reply = autoSummary ? appendBeforeAttachmentBlock(next.text, autoSummary) : next.text;
      const text = localInputs
        ? `${formatReportedLocalInputs(slot, localInputs)}\n\n${reply}`
        : reply;
      host.outbound.trackForwardTask(slot.outputBatcher.flushNow().then(async () => {
        host.followPushedSlot?.(slot);
        const usage = host.contextUsageOnReply?.()
          ? await host.resolveContextUsage?.(slot) ?? null
          : null;
        let title: string | undefined;
        if (host.resolveSessionTitle) {
          try {
            title = await host.resolveSessionTitle(slot);
          } catch {
            title = undefined;
          }
        }
        const withFooter = appendBeforeAttachmentBlock(
          text,
          formatReplyFooter(slot, usage, title, host.slotLocation),
        );
        await channelPort.send({
          target: eventTarget,
          kind: "final_reply",
          text: withFooter,
          adapter: slot.adapter,
        });
      }));
    },
    status: (next) => {
      if (next.message) {
        log(`${slot.adapter} ${next.status}: ${next.message}`);
        host.daemonLog(`${slot.adapter}_${next.status}: ${next.message}`);
      }
      // A turn can end without task events (an interrupt, a crash); an idle,
      // stopped, or failed CLI is not typing. The live check skips a stale event.
      if (STOPPED_TYPING_STATUSES.has(next.status) && STOPPED_TYPING_STATUSES.has(slot.runtime.getState().status)) {
        host.typing.stop(slot, `status_${next.status}`);
      }
    },
    notice: (next) => {
      slot.lastOutputAt = Date.now();
      host.daemonLog(`${slot.adapter}_${next.level}_notice: ${truncatePreview(next.text)}`);
      if (shouldForwardBridgeEvent(slot.adapter, next.type, { text: next.text })) {
        // A notice that already starts with its own `[window]` line names
        // where it came from; prefixing it again would repeat the directory.
        const text = hasOwnWindowHeader(next.text) ? next.text : host.prefix(slot, next.text);
        host.outbound.trackForwardTask(slot.outputBatcher.flushNow().then(async () => {
          host.followPushedSlot?.(slot);
          await host.queueMessage(host.operatorId, text, "notice", eventTarget);
        }));
      }
    },
    approvalAutoResolved: (next) => {
      slot.autoApprovals[next.kind] = (slot.autoApprovals[next.kind] ?? 0) + 1;
      host.daemonLog(`approval_auto_resolved: adapter=${slot.adapter} kind=${next.kind}`);
    },
    approvalRequired: (next) => {
      host.typing.pause(slot);
      host.outbound.trackForwardTask(slot.outputBatcher.flushNow().then(async () => {
        const liveState = slot.runtime.getState();
        if (liveState.pendingApprovals !== undefined && liveState.pendingApproval?.requestId !== next.request.requestId) return;
        const pending = toPendingApproval(next);
        if (liveState.pendingApprovals === undefined) {
          slot.pendingConfirmations = [pending];
        }
        host.daemonLog(`approval_required: adapter=${slot.adapter} source=${pending.source} command=${truncatePreview(pending.commandPreview)}`);
        host.followPushedSlot?.(slot);
        await host.queueMessage(host.operatorId, host.prefix(slot, formatApprovalMessage(pending, liveState)), "approval_required", eventTarget);
        if (slot.runtime.getState().pendingApproval?.requestId === pending.requestId) {
          slot.displayedApprovalRequestId = pending.requestId;
        }
      }));
    },
    userInputRequired: (next) => {
      const requestId = next.request.requestId;
      if (requestId !== undefined && requestId === slot.answeredUserInputRequestId) {
        // The CLI re-reports a question while its tool settles (or a stale
        // state snapshot arrives). The operator already answered it.
        host.daemonLog(`user_input_duplicate_ignored: adapter=${slot.adapter} request=${requestId}`);
        return;
      }
      if (requestId !== undefined) {
        // A different question supersedes the one this slot last answered.
        slot.answeredUserInputRequestId = undefined;
      }
      host.typing.pause(slot);
      if (requestId !== undefined && slot.runtime.getState().pendingUserInput?.requestId !== requestId) return;
      const pending = toPendingUserInput(next.request);
      slot.pendingUserInput = pending;
      host.daemonLog(`user_input_required: adapter=${slot.adapter} questions=${pending.questions.length}`);
      host.outbound.trackForwardTask(slot.outputBatcher.flushNow().then(async () => {
        if (pending.requestId !== undefined && slot.runtime.getState().pendingUserInput?.requestId !== pending.requestId) return;
        host.followPushedSlot?.(slot);
        await host.queueMessage(host.operatorId, host.prefix(slot, formatUserInputRequestMessage(pending, adapterState)), "user_input_required", eventTarget);
      }));
    },
    mirroredUserInput: (next) => {
      host.daemonLog(`mirrored_local_input: adapter=${slot.adapter} text=${truncatePreview(next.text)}`);
      if (!shouldForwardBridgeEvent(slot.adapter, next.type, { text: next.text })) {
        return;
      }
      // Reported with the reply it leads to, not on its own: nobody needs a
      // chat notification for a prompt they are typing on the computer.
      if (isHarnessOnlyPrompt(next.text)) {
        return;
      }
      slot.pendingLocalInputs.push(formatLocalInputText(next.text));
      if (slot.pendingLocalInputs.length > MAX_REPORTED_LOCAL_INPUTS) {
        slot.pendingLocalInputs.splice(0, slot.pendingLocalInputs.length - MAX_REPORTED_LOCAL_INPUTS);
      }
    },
    sessionSwitched: (next) => {
      if (next.source === "local") slot.resumeCoordinator.clear();
      // A different session has a different transcript and no rewind state.
      slot.rewoundLastReply = null;
      host.daemonLog(`session_switched: adapter=${slot.adapter} session=${next.sessionId} source=${next.source} reason=${next.reason}`);
      if (shouldForwardSessionSwitchEvent(next.reason) && shouldForwardBridgeEvent(slot.adapter, next.type)) {
        host.outbound.trackForwardTask(slot.outputBatcher.flushNow().then(async () => {
          host.followPushedSlot?.(slot);
          const title = await host.resolveSessionTitle?.(slot);
          await host.queueMessage(host.operatorId, host.prefix(slot, formatSessionSwitchMessage({ adapter: slot.adapter, sessionId: next.sessionId, source: next.source, reason: next.reason, title })), "session_switched", eventTarget);
        }));
      }
    },
    threadSwitched: (next) => {
      if (next.source === "local") slot.resumeCoordinator.clear();
      host.daemonLog(`thread_switched: adapter=${slot.adapter} thread=${next.threadId} source=${next.source} reason=${next.reason}`);
      // The first thread is the one a new visible window opens; switching
      // into it is not news to the operator.
      const firstThread = slot.knownThreadId === undefined;
      slot.knownThreadId = next.threadId;
      if (
        firstThread ||
        shouldSuppressCodexLocalThreadNotice({
          adapter: slot.adapter,
          source: next.source,
          activeTurnOrigin: slot.runtime.getState().activeTurnOrigin,
          lastFinalReplyAtMs: slot.lastFinalReplyAtMs,
        })
      ) {
        return;
      }
      if (shouldForwardSessionSwitchEvent(next.reason) && shouldForwardBridgeEvent(slot.adapter, next.type)) {
        host.outbound.trackForwardTask(slot.outputBatcher.flushNow().then(async () => {
          host.followPushedSlot?.(slot);
          const title = await host.resolveSessionTitle?.(slot);
          await host.queueMessage(host.operatorId, host.prefix(slot, formatSessionSwitchMessage({ adapter: slot.adapter, sessionId: next.threadId, source: next.source, reason: next.reason, title })), "thread_switched", eventTarget);
        }));
      }
    },
    taskComplete: () => {
      takePendingLocalInputs(slot);
      host.typing.stop(slot, "task_complete");
      host.outbound.trackForwardTask(slot.outputBatcher.flushNow().then(() => {
        slot.pendingConfirmations = [];
        slot.autoApprovals = {};
        slot.pendingUserInput = null;
        if (eventTask) {
          slot.turns.complete(eventTask);
        }
        void host.maybeDrainDeferredInputs(slot);
      }));
    },
    taskFailed: (next) => {
      takePendingLocalInputs(slot);
      host.typing.stop(slot, "task_failed");
      host.outbound.trackForwardTask(slot.outputBatcher.flushNow().then(async () => {
        slot.pendingConfirmations = [];
        slot.autoApprovals = {};
        slot.pendingUserInput = null;
        if (eventTask) {
          slot.turns.complete(eventTask);
        }
        void host.maybeDrainDeferredInputs(slot);
        host.followPushedSlot?.(slot);
        await host.queueMessage(host.operatorId, host.prefix(slot, formatTaskFailedMessage(slot.adapter, next.message)), "task_failed", eventTarget);
      }));
    },
    fatalError: (next) => {
      slot.pendingLocalInputs = [];
      host.typing.stop(slot, "fatal_error");
      logError(`${slot.adapter}: ${next.message}`);
      host.daemonLog(`fatal_error: adapter=${slot.adapter} message=${next.message}`);
      slot.pendingConfirmations = [];
      slot.autoApprovals = {};
      slot.pendingUserInput = null;
      if (eventTask) {
        slot.turns.complete(eventTask);
      }
      void host.maybeDrainDeferredInputs(slot);
      host.disposeDeadSlot(slot);
      host.outbound.trackForwardTask(slot.outputBatcher.flushNow().then(async () => {
        // Closing the daemon's terminal ends its CLI children a moment before
        // the daemon sees the signal; those exits are not errors to report.
        await delay(host.fatalNoticeGraceMs ?? FATAL_NOTICE_GRACE_MS);
        if (host.isShuttingDown()) {
          host.daemonLog(`fatal_error_notice_skipped: adapter=${slot.adapter} reason=shutdown`);
          return;
        }
        await host.queueMessage(host.operatorId, host.prefix(slot, formatUserFacingBridgeFatalError(next.message)), "fatal_error", eventTarget);
      }));
    },
    shutdownRequested: (next) => {
      host.daemonLog(`slot_shutdown_requested: adapter=${slot.adapter} reason=${next.reason}`);
      // A window-bound slot ends with its visible window.
      if (slot.boundToWindow) {
        host.releaseSlot(slot);
      }
    },
    }))
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      host.daemonLog(`event_forward_failed: adapter=${slot.adapter} message=${message}`);
    });
}
