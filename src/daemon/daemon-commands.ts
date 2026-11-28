// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import path from "node:path";
import { t } from "../i18n/index.ts";
import type { BridgeSessionStartMode } from "../bridge/bridge-types.ts";
import { BRIDGE_LOG_FILE } from "../wechat/channel-config.ts";
import type { BridgeChannelId } from "../core/channel-types.ts";
import { getBridgeChannelDisplayName, isBridgeChannelId } from "../core/channel-types.ts";
import type { DaemonAdapterKind, DaemonStatus } from "./daemon-link.ts";
import { DAEMON_ADAPTERS, isDaemonAdapterKind } from "./daemon-shared.ts";
import { isSameWorkspace, slotName, workspaceLabels } from "./daemon-slot.ts";

export type DaemonCliOptions = {
  cwd: string;
  profile?: string;
  initialAdapter?: DaemonAdapterKind;
  openVisible: boolean;
  /**
   * Started by a launcher (single-bridge mode): exits once the last window
   * closes, and `wechat-daemon` can promote it to a persistent daemon.
   */
  ephemeral?: boolean;
  channelId?: BridgeChannelId;
};

export function parseDaemonCliArgs(argv: string[]): DaemonCliOptions {
  let cwd = process.cwd();
  let profile: string | undefined;
  let initialAdapter: DaemonAdapterKind | undefined;
  let openVisible = true;
  let ephemeral = false;
  let channelId: BridgeChannelId = "wechat";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) {
      continue;
    }
    const next = argv[i + 1];

    if (arg === "--help" || arg === "-h") {
      const channelDisplayName = getBridgeChannelDisplayName(channelId);
      process.stdout.write(
        [
          `Usage: ${channelId}-daemon [--cwd <path>] [--adapter <claude>] [--profile <name-or-path>] [--no-open]`,
          "",
          `Keeps one ${channelDisplayName} connection alive and runs Claude Code windows.`,
          `Send /claude in ${channelDisplayName} to start or focus Claude Code.`,
          "",
        ].join("\n"),
      );
      process.exit(0);
    }

    if (arg === "--cwd") {
      if (!next) {
        throw new Error("--cwd requires a value");
      }
      cwd = path.resolve(next);
      i += 1;
      continue;
    }

    if (arg === "--channel") {
      if (!isBridgeChannelId(next)) {
        throw new Error(`Invalid channel: ${next ?? "(missing)"}`);
      }
      channelId = next;
      i += 1;
      continue;
    }

    if (arg === "--adapter") {
      if (!isDaemonAdapterKind(next)) {
        throw new Error(`Invalid adapter: ${next ?? "(missing)"}`);
      }
      initialAdapter = next;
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

    if (arg === "--ephemeral") {
      ephemeral = true;
      continue;
    }

    if (arg === "--no-open") {
      openVisible = false;
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  return {
    cwd,
    profile,
    initialAdapter,
    openVisible,
    ...(ephemeral ? { ephemeral } : {}),
    ...(channelId === "wechat" ? {} : { channelId }),
  };
}

export function parseDaemonSwitchCommand(text: string): DaemonAdapterKind | null {
  const normalized = text.trim().toLowerCase();
  switch (normalized) {
    case "/codex":
      return "codex";
    case "/claude":
      return "claude";
    case "/opencode":
      return "opencode";
    case "/pi":
      return "pi";
    default:
      return null;
  }
}

export type DaemonSwitchDirective = {
  adapter: DaemonAdapterKind;
  remainder: string;
};

export function parseDaemonSwitchDirective(text: string): DaemonSwitchDirective | null {
  const match = text
    .trim()
    .match(/^\/(codex|claude|opencode|pi)(?:\s+([\s\S]+))?$/i);
  if (!match) {
    return null;
  }
  return {
    adapter: match[1]!.toLowerCase() as DaemonAdapterKind,
    remainder: match[2]?.trim() ?? "",
  };
}

/** The create-session command this CLI actually offers. */
export function newSessionCommand(adapter: DaemonAdapterKind | null): string {
  return adapter === "claude" || adapter === "codex" ? "/reset" : "/new";
}

/** Drop commands that already have an emoji route; the route list names them. */
export function filterBoundCommands(
  commands: string[],
  bindings: Map<string, string>,
): string[] {
  const bound = new Set(bindings.values());
  return commands.filter((command) => !bound.has(command));
}

export function defaultDaemonSessionStartMode(
  adapter: DaemonAdapterKind,
): BridgeSessionStartMode {
  // Claude Code keeps every session on disk, so opening the most recent one
  // is safe and saves a manual /resume. Codex 0.155+ persists app-server
  // threads lazily, so resuming a freshly prepared (not yet persisted)
  // thread crashes the visible TUI bootstrap with "no rollout found";
  // Codex and the other adapters therefore still open a fresh session.
  // Explicit --session-start-mode restore and WeChat /resume remain
  // available for deliberate restores.
  return adapter === "claude" ? "latest" : "new";
}

export function resolveDaemonSessionStartMode(params: {
  adapter: DaemonAdapterKind;
  explicitSessionStartMode?: BridgeSessionStartMode;
  slotCreated: boolean;
  visibleConnected: boolean;
  sharedSessionId?: string;
  reuseExistingVisible?: boolean;
}): BridgeSessionStartMode {
  // An explicit --session-start-mode wins over visible-client reuse: the user
  // asked for a fresh (or restored) session on purpose, so silently degrading
  // "new" back to "restore" because a window happens to be connected would
  // ignore the request.
  if (params.explicitSessionStartMode) {
    return params.explicitSessionStartMode;
  }
  if (params.reuseExistingVisible && params.visibleConnected) {
    return "restore";
  }
  if (params.slotCreated) {
    return defaultDaemonSessionStartMode(params.adapter);
  }
  if (!params.visibleConnected && !params.sharedSessionId) {
    return defaultDaemonSessionStartMode(params.adapter);
  }
  return "restore";
}

export function formatNoActiveAdapterMessage(): string {
  return t("daemon.noActiveAdapter");
}

export function formatDaemonSwitchResultDetail(result: {
  created: boolean;
  openedVisible: boolean;
  visibleConnected: boolean;
  visibleReady?: boolean;
  activated?: boolean;
  previousActiveAdapter?: DaemonAdapterKind;
}): string {
  const previous = result.activated === false
    ? result.previousActiveAdapter
      ? t("daemon.switch.previous", { adapter: result.previousActiveAdapter })
      : t("daemon.switch.none")
    : "";
  if (result.activated === false && result.visibleConnected && result.visibleReady === false) {
    return t("daemon.switch.threadNotReady", { previous, log: BRIDGE_LOG_FILE });
  }
  if (result.openedVisible && (result.activated === false || !result.visibleConnected)) {
    return t(result.created ? "daemon.switch.newNotConnected" : "daemon.switch.existingNotConnected", { previous, log: BRIDGE_LOG_FILE });
  }
  if (result.activated === false) return t("daemon.switch.notConnected", { previous, log: BRIDGE_LOG_FILE });
  if (result.openedVisible && result.visibleConnected) return t(result.created ? "daemon.switchResult.new" : "daemon.switch.opened");
  if (result.visibleConnected) return t("daemon.switchResult.reused");
  return t(result.created ? "daemon.switch.slotStarted" : "daemon.switch.slotReused");
}

function formatSlotStatusLine(slot: DaemonStatus["slots"][number]): string {
  const flags = [
    slot.pendingApproval ? t("status.pendingApproval") : "",
    slot.pendingUserInput ? t("status.pendingInput") : "",
    slot.companionPid ? `companion_pid=${slot.companionPid}` : "",
  ].filter(Boolean);
  return `${slotName(slot)}: ${slot.status}${flags.length ? ` (${flags.join(", ")})` : ""}`;
}

export function formatDaemonStatus(status: DaemonStatus): string {
  const active = status.activeAdapter
    ? slotName({ adapter: status.activeAdapter, instance: status.activeInstance ?? 1 })
    : t("status.none");
  const lines = [
    t("status.daemon", { channel: status.channelId ?? "wechat" }),
    ...(status.mode ? [`${t("status.label.mode")}: ${t(`status.mode.${status.mode}`)}`] : []),
    `${t("status.label.cwd")}: ${status.cwd}`,
    `${t("status.label.active")}: ${active}`,
    `${t("status.label.started_at")}: ${status.startedAt}`,
  ];

  const workspaces = status.workspaces ?? [status.cwd];
  const current = status.slots.filter((slot) => isSameWorkspace(slot.cwd, status.cwd));
  // Modes that can address several windows advertise the Claude Code slot
  // even when it is idle; a single bridge lists only what actually runs.
  const listsEveryType = !status.mode || status.mode === "multi_type" || status.mode === "multi_workspace";
  for (const adapter of DAEMON_ADAPTERS) {
    const running = current.filter((entry) => entry.adapter === adapter);
    if (running.length > 0) {
      lines.push(...running.map(formatSlotStatusLine));
    } else if (listsEveryType && (adapter === "claude" || adapter === status.activeAdapter)) {
      // The user-facing status only advertises Claude Code; other retained
      // adapter kinds still list here when one is actually active.
      lines.push(`${adapter}: ${t("status.notStarted")}`);
    }
  }

  // Other workspaces list only their running slots.
  const labels = workspaceLabels(workspaces);
  for (const cwd of workspaces) {
    if (isSameWorkspace(cwd, status.cwd)) {
      continue;
    }
    const slots = status.slots.filter((slot) => isSameWorkspace(slot.cwd, cwd));
    lines.push("", `[${labels.get(cwd) ?? cwd}] ${cwd}`);
    lines.push(...(slots.length > 0 ? slots.map(formatSlotStatusLine) : [t("daemon.cd.none")]));
  }

  return lines.join("\n");
}
