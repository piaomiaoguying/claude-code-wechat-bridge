// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
//
// Locks the daemon behaviors that the standalone bridge does differently and
// that the daemon keeps once the standalone bridge is removed. Behaviors the
// merge still has to change are listed as test.todo at the bottom.
import { setLocale } from "../../src/i18n/index.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, test } from "bun:test";

import type {
  BridgeAdapter,
  BridgeAdapterState,
  BridgeContextUsage,
  BridgeEvent,
  BridgeRewindPoint,
} from "../../src/bridge/bridge-types.ts";
import type { DaemonAdapterKind } from "../../src/daemon/daemon-link.ts";
import type { DaemonSlot } from "../../src/daemon/daemon-slot.ts";
import type { VisibleClientWindowCloseResult } from "../../src/daemon/visible-client-launcher.ts";
import {
  BridgeDaemon,
  type BridgeDaemonDeps,
} from "../../src/daemon/wechat-daemon.ts";
import type { ChannelConversationRef } from "../../src/core/channel-types.ts";
import type { TelegramTransport } from "../../src/channels/telegram/telegram-transport.ts";
import type { PendingMessageStore } from "../../src/core/pending-message-store.ts";
import type {
  BridgeInboundMessage,
  WeChatTransport,
} from "../../src/wechat/wechat-transport.ts";
import type { SlotSessionRecord, SlotSessionStore } from "../../src/daemon/slot-session-store.ts";

beforeEach(() => setLocale("en"));

const TEST_CWD = "/tmp/daemon-parity";

/** Pushed replies end with the window location under a short rule. */
const withReplyFooter = (
  text: string,
  cwd = TEST_CWD,
  instance = 1,
  label?: string,
) => `${text}\n\n──────────\n${label ?? `${cwd.split("/").filter(Boolean).pop()}/${instance}`}`;
const OPERATOR_ID = "operator-001";

async function tick(ms = 0): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

class FakeWeChatTransport {
  readonly sent: { recipientId: string; text: string }[] = [];

  async sendText(recipientId: string, text: string): Promise<void> {
    this.sent.push({ recipientId, text });
  }

  hasCachedContextToken(): boolean {
    return true;
  }

  async fetchTypingTicket(): Promise<string> {
    return "";
  }
}

class FakePendingStore {
  list(): [] {
    return [];
  }
  enqueue(): null {
    return null;
  }
  remove(): boolean {
    return false;
  }
}

class FakeRuntime implements BridgeAdapter {
  state: BridgeAdapterState;
  lifecycle?: string;
  sessionStartMode?: string;
  attachThread?: string;
  readonly inputs: string[] = [];
  readonly approvals: Array<"confirm" | "deny"> = [];
  readonly answers: Record<string, string[]>[] = [];
  rewindPoints: BridgeRewindPoint[] = [];
  readonly rewindCalls: number[] = [];
  permissionMode: string | null = "default";
  readonly permissionModeCalls: string[] = [];
  readonly planModes: boolean[] = [];
  disposed = false;
  contextUsage: BridgeContextUsage | null = null;
  /** Session titles this CLI reports for its own resume picker. */
  resumeTitles: Record<string, string> = {};
  resumeListCalls = 0;
  private sink: ((event: BridgeEvent) => void) | null = null;

  constructor(adapter: DaemonAdapterKind, cwd: string, command: string) {
    this.state = {
      kind: adapter,
      status: "idle",
      cwd,
      command,
      // A visible Codex client reports its thread, so ensureSlot does not wait.
      ...(adapter === "codex"
        ? { sharedThreadId: "thread-visible", lastThreadSwitchSource: "local" as const }
        : {}),
    };
  }

  emit(event: BridgeEvent): void {
    this.sink?.(event);
  }

  setEventSink(sink: (event: BridgeEvent) => void): void {
    this.sink = sink;
  }

  async start(): Promise<void> {}

  async sendInput(text: string): Promise<void> {
    this.inputs.push(text);
  }

  async listResumeSessions(): Promise<{
    sessionId: string;
    title: string;
    lastUpdatedAt: string;
    source: string;
  }[]> {
    this.resumeListCalls += 1;
    return Object.entries(this.resumeTitles).map(([sessionId, title]) => ({
      sessionId,
      title,
      lastUpdatedAt: new Date().toISOString(),
      source: this.state.kind,
    }));
  }

  async resumeSession(): Promise<void> {}

  async listRewindPoints(): Promise<BridgeRewindPoint[]> {
    return this.rewindPoints;
  }

  async rewindTo(index: number): Promise<void> {
    this.rewindCalls.push(index);
  }

  async getPermissionMode(): Promise<string | null> {
    return this.permissionMode;
  }

  async setPermissionMode(mode: string): Promise<string> {
    this.permissionModeCalls.push(mode);
    this.permissionMode = mode === "next" ? "plan" : mode;
    return this.permissionMode;
  }

  async setPlanMode(enabled: boolean): Promise<boolean> {
    this.planModes.push(enabled);
    return enabled;
  }

  async getContextUsage(): Promise<BridgeContextUsage | null> {
    return this.contextUsage;
  }

  async interrupt(): Promise<boolean> {
    return true;
  }

  async reset(): Promise<void> {}

  async resolveApproval(action: "confirm" | "deny"): Promise<boolean> {
    this.approvals.push(action);
    this.state = { ...this.state, pendingApproval: null, status: "busy" };
    return true;
  }

  async submitUserInput(answers: Record<string, string[]>): Promise<boolean> {
    this.answers.push(answers);
    this.state = { ...this.state, pendingUserInput: null, status: "busy" };
    return true;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }

  getState(): BridgeAdapterState {
    return this.state;
  }
}

class MemorySessionStore implements SlotSessionStore {
  readonly records = new Map<string, SlotSessionRecord>();

  read(cwd: string, adapter: DaemonAdapterKind): SlotSessionRecord | null {
    return this.records.get(`${cwd}|${adapter}`) ?? null;
  }

  write(cwd: string, adapter: DaemonAdapterKind, record: SlotSessionRecord): void {
    this.records.set(`${cwd}|${adapter}`, record);
  }
}

function windowKey(cwd: string, adapter: DaemonAdapterKind, instance = 1): string {
  return instance > 1 ? `${cwd}|${adapter}-${instance}` : `${cwd}|${adapter}`;
}

class Env {
  readonly wechat = new FakeWeChatTransport();
  readonly created: FakeRuntime[] = [];
  readonly logs: string[] = [];
  readonly sessions = new MemorySessionStore();
  readonly restoredWith: Array<string | undefined> = [];
  readonly opened: { cwd: string; adapter: DaemonAdapterKind; title?: string }[] = [];
  /** Titles of terminal windows `/close` asked the launcher to close. */
  readonly closedWindows: string[] = [];
  /** What the launcher reports for the terminal tab it was asked to close. */
  closeWindowResult: VisibleClientWindowCloseResult = { closed: true, outcome: "closed" };
  /** Visible windows that are already running, as `cwd|adapter` (`cwd|adapter-2` for numbered ones). */
  readonly alive = new Set<string>();
  /** Treat every visible window as already running (the default). */
  allAlive = true;
  readonly contextSettingsFile = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "bridge-context-settings-")),
    "context-settings.json",
  );
  readonly restartPlanFile = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "bridge-restart-plan-")),
    "restart-plan.json",
  );

  readonly deps: BridgeDaemonDeps = {
    createRuntime: (params) => {
      const runtime = new FakeRuntime(params.kind, params.cwd, params.command);
      runtime.lifecycle = params.lifecycle;
      runtime.sessionStartMode = params.sessionStartMode;
      runtime.attachThread = params.codexAttachDaemon ? params.codexAttachThreadId ?? "discovered" : undefined;
      if (runtime.attachThread) {
        runtime.state = { ...runtime.state, sharedThreadId: runtime.attachThread };
      }
      this.restoredWith.push(params.initialSharedSessionId);
      this.created.push(runtime);
      return runtime;
    },
    openVisibleClient: (params) => {
      this.opened.push({ cwd: params.cwd, adapter: params.adapter, title: params.title });
      this.alive.add(windowKey(params.cwd, params.adapter, params.instance));
      return { command: "fake-visible-client", args: [] };
    },
    isVisibleClientAlive: (cwd, adapter, instance) =>
      this.allAlive || this.alive.has(windowKey(cwd, adapter, instance)),
    closeVisibleClientWindow: (title) => {
      this.closedWindows.push(title);
      return this.closeWindowResult;
    },
    daemonLog: (message) => {
      this.logs.push(message);
    },
    pendingMessages:
      new FakePendingStore() as unknown as PendingMessageStore,
    contextSettingsFile: this.contextSettingsFile,
    restartPlanFile: this.restartPlanFile,
    visibleClientConnectTimeoutMs: 50,
    fatalNoticeGraceMs: 0,
    exitProcess: (code) => {
      this.exitCodes.push(code);
    },
    slotSessions: this.sessions,
  };
  readonly exitCodes: number[] = [];

  buildDaemon(): BridgeDaemon {
    return new BridgeDaemon({
      cwd: TEST_CWD,
      authorizedUserId: OPERATOR_ID,
      transport: this.wechat as unknown as WeChatTransport,
      channelId: "wechat",
      deps: this.deps,
    });
  }

  runtimeIn(cwd: string, adapter: DaemonAdapterKind): FakeRuntime {
    const runtime = this.created.find((entry) =>
      entry.state.cwd === cwd && entry.state.kind === adapter);
    if (!runtime) {
      throw new Error(`no ${adapter} runtime in ${cwd}`);
    }
    return runtime;
  }

  latest(): FakeRuntime {
    const runtime = this.created.at(-1);
    if (!runtime) {
      throw new Error("no runtime was created");
    }
    return runtime;
  }

  texts(): string[] {
    return this.wechat.sent.map((message) => message.text);
  }
}

function inbound(text: string, senderId = OPERATOR_ID): BridgeInboundMessage {
  return {
    senderId,
    sender: senderId,
    sessionId: senderId,
    text,
    attachments: [],
    createdAt: new Date().toISOString(),
    createdAtMs: Date.now(),
  };
}

async function send(daemon: BridgeDaemon, text: string, senderId?: string): Promise<void> {
  await (daemon as unknown as {
    handleInboundMessage(message: BridgeInboundMessage): Promise<void>;
  }).handleInboundMessage(inbound(text, senderId));
}

/** Numbered instance the daemon currently points at, from its slot manager. */
function currentInstance(daemon: BridgeDaemon): number | undefined {
  const manager = (daemon as unknown as {
    slotManager: { getActiveSlot(): { instance: number } | null };
  }).slotManager;
  return manager.getActiveSlot()?.instance;
}

function event<T extends BridgeEvent["type"]>(
  type: T,
  fields: Omit<Extract<BridgeEvent, { type: T }>, "type" | "timestamp">,
): BridgeEvent {
  return { type, timestamp: new Date().toISOString(), ...fields } as BridgeEvent;
}

describe("daemon behaviors kept after the standalone merge", () => {
  test("a single bridge sends replies bare; several CLIs prefix them with [adapter]", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const claude = env.latest();
    await send(daemon, "fix the failing test");
    env.wechat.sent.length = 0;

    claude.emit(event("final_reply", { text: "Tests pass now." }));
    await tick(20);
    expect(env.texts()).toEqual([withReplyFooter("Tests pass now.")]);

    await send(daemon, "/codex");
    env.wechat.sent.length = 0;
    claude.emit(event("final_reply", { text: "Still green." }));
    await tick(20);
    // The push moves the selection to the window that sent it, and says so.
    expect(env.texts().filter((text) => !text.startsWith("Switched to ")))
      .toEqual([withReplyFooter("[claude]\nStill green.", TEST_CWD, 1, "daemon-parity/claude")]);
    expect(env.texts().some((text) => text === "Switched to daemon-parity/claude. The next message goes there."))
      .toBe(true);
  });

  test("disposes a slot after a fatal error and rebuilds it on the next message", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const first = env.latest();

    first.emit(event("fatal_error", { message: "claude exited" }));
    await tick(20);
    env.wechat.sent.length = 0;

    await send(daemon, "are you there?");
    expect(first.inputs).toHaveLength(0);
    expect(env.created).toHaveLength(2);
    expect(env.latest()).not.toBe(first);
    expect(env.latest().inputs.at(-1)).toContain("are you there?");
  });

  test("keeps a persistent daemon running when a slot requests shutdown", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    // No window: a `--no-open` daemon slot is persistent, not window-bound.
    await daemon.handleDaemonRequest({
      command: "ensure_slot",
      adapter: "claude",
      cwd: TEST_CWD,
      openVisible: false,
      sessionStartMode: "new",
    });

    env.latest().emit(event("shutdown_requested", {
      reason: "companion_closed",
      message: "companion exited",
    }));
    await tick(20);

    const internal = daemon as unknown as {
      shutdownPromise: Promise<void> | null;
      slots: Map<DaemonAdapterKind, unknown>;
    };
    expect(internal.shutdownPromise).toBeNull();
    expect(internal.slots.has("claude")).toBe(true);
  });

  test("an approved restart keeps the companion alive for the next daemon", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const runtime = env.latest();
    fs.writeFileSync(env.restartPlanFile, JSON.stringify({
      activeCwd: TEST_CWD,
      slots: [{ cwd: TEST_CWD, adapter: "claude", instance: 1 }],
      createdAtMs: Date.now(),
    }));

    await daemon.shutdown();

    expect(runtime.disposed).toBe(false);
    expect(env.logs.some((line) => line.includes("shutdown_kept_companion"))).toBe(true);
  });

  test("a restart plan only keeps the windows it lists", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const runtime = env.latest();
    fs.writeFileSync(env.restartPlanFile, JSON.stringify({
      activeCwd: "/some/other/window",
      slots: [{ cwd: "/some/other/window", adapter: "claude", instance: 1 }],
      createdAtMs: Date.now(),
    }));

    await daemon.shutdown();

    expect(runtime.disposed).toBe(true);
    expect(env.logs.some((line) => line.includes("shutdown_kept_companion"))).toBe(false);
  });

  test("a plain shutdown disposes the companion", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const runtime = env.latest();

    await daemon.shutdown();

    expect(runtime.disposed).toBe(true);
  });

  test("answers an unauthorized sender without dispatching", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    env.wechat.sent.length = 0;

    await send(daemon, "run rm -rf /", "stranger");

    expect(env.latest().inputs).toHaveLength(0);
    expect(env.wechat.sent).toHaveLength(1);
    expect(env.wechat.sent[0]!.recipientId).toBe("stranger");
  });
});

const OTHER_CWD = "/tmp/other-app";

async function openWorkspaceSlot(
  daemon: BridgeDaemon,
  cwd: string,
  adapter: DaemonAdapterKind,
): Promise<void> {
  await daemon.handleDaemonRequest({ command: "ensure_slot", adapter, cwd });
}

const approvalRequest = {
  source: "cli" as const,
  summary: "Delete the build directory?",
  commandPreview: "rm -rf build",
  requestId: "approval-1",
};

const questionRequest = {
  requestId: "question-1",
  summary: "Which environment?",
  questions: [
    { id: "env", header: "Environment", question: "Which environment?", isOther: true, isSecret: false },
  ],
};

describe("multi-directory daemon", () => {
  test("a launcher in another directory adds a slot there and announces the multi-directory mode", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    env.wechat.sent.length = 0;

    await openWorkspaceSlot(daemon, OTHER_CWD, "codex");

    expect(env.runtimeIn(OTHER_CWD, "codex")).toBeDefined();
    // The window that just connected is the last thing the chat learned
    // about, so the selection follows it even while the mode upgrades.
    expect(daemon.getStatus().cwd).toBe(OTHER_CWD);
    expect(daemon.getStatus().activeAdapter).toBe("codex");
    expect(env.texts().some((text) => text.includes("other-app/1 joined"))).toBe(true);
  });

  test("a window that is already current when it finishes connecting is not announced again", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await openWorkspaceSlot(daemon, OTHER_CWD, "codex");
    await send(daemon, "/cd daemon-parity");
    env.wechat.sent.length = 0;

    const manager = (daemon as unknown as {
      slotManager: {
        getSlot(cwd: string, adapter: DaemonAdapterKind, instance?: number): DaemonSlot | null;
        selectSlot(slot: DaemonSlot, reason: string): boolean;
      };
    }).slotManager;
    const openVisible = env.deps.openVisibleClient!;
    env.deps.openVisibleClient = (params) => {
      const launch = openVisible(params);
      if (params.cwd === OTHER_CWD && params.adapter === "pi") {
        // The window's own notice makes it current while it connects.
        const slot = manager.getSlot(OTHER_CWD, "pi");
        if (slot) manager.selectSlot(slot, "test_push");
      }
      return launch;
    };

    await openWorkspaceSlot(daemon, OTHER_CWD, "pi");

    expect(env.texts().some((text) => text.includes("joined"))).toBe(false);
  });

  test("/cd lists every window flat and switches by number or name", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await openWorkspaceSlot(daemon, OTHER_CWD, "codex");
    env.wechat.sent.length = 0;

    await send(daemon, "/cd");
    expect(env.texts().at(-1)).toContain("1️⃣ daemon-parity/1");
    expect(env.texts().at(-1)).toContain("2️⃣ other-app/1");

    await send(daemon, "/cd 2");
    expect(daemon.getStatus().cwd).toBe(OTHER_CWD);
    expect(daemon.getStatus().activeAdapter).toBe("codex");

    await send(daemon, "/cd 1");
    expect(daemon.getStatus().cwd).toBe(TEST_CWD);
    expect(daemon.getStatus().activeAdapter).toBe("claude");
  });

  test("/cd still switches a directory by name, and a window by directory/window", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await openWorkspaceSlot(daemon, OTHER_CWD, "codex");
    env.wechat.sent.length = 0;

    await send(daemon, "/cd other-app");
    expect(daemon.getStatus().cwd).toBe(OTHER_CWD);
    expect(daemon.getStatus().activeAdapter).toBe("codex");

    await send(daemon, "/cd daemon-parity/claude");
    expect(daemon.getStatus().cwd).toBe(TEST_CWD);
    expect(daemon.getStatus().activeAdapter).toBe("claude");
  });

  test("/cd lists two sessions in one directory as separate windows", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await send(daemon, "/open");
    await openWorkspaceSlot(daemon, OTHER_CWD, "codex");
    env.wechat.sent.length = 0;

    // Window 1 is named without a number, as its replies are.
    await send(daemon, "/cd");
    expect(env.texts().at(-1)).toContain("1️⃣ daemon-parity/1\n");
    expect(env.texts().at(-1)).toContain("2️⃣ daemon-parity/2");
    expect(env.texts().at(-1)).toContain("3️⃣ other-app/1");

    // Picking one session by name lands on it, not on its directory's default.
    await send(daemon, "/cd daemon-parity/claude");
    expect(daemon.getStatus().cwd).toBe(TEST_CWD);
    expect(daemon.getStatus().activeAdapter).toBe("claude");
    expect(daemon.getStatus().activeInstance).toBeUndefined(); // instance 1

    await send(daemon, "/cd daemon-parity/claude-2");
    expect(daemon.getStatus().activeInstance).toBe(2);

    // The directory name alone cannot say which of the two sessions to use.
    await send(daemon, "/cd daemon-parity");
    expect(env.texts().at(-1)).toContain("daemon-parity runs several windows");
    expect(daemon.getStatus().activeInstance).toBe(2);
  });

  test("/cd names each window with its session title", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const first = env.latest();
    first.state = { ...first.state, sharedSessionId: "sess-login" };
    first.resumeTitles = { "sess-login": "Fix the login redirect" };

    await send(daemon, "/open");
    const second = env.latest();
    second.state = { ...second.state, sharedSessionId: "sess-report" };
    second.resumeTitles = { "sess-report": "Add the monthly report" };
    await openWorkspaceSlot(daemon, OTHER_CWD, "codex");
    env.wechat.sent.length = 0;

    await send(daemon, "/cd");

    const list = env.texts().at(-1)!;
    expect(list).toContain("1️⃣ daemon-parity/1 — Fix the login redirect");
    expect(list).toContain("2️⃣ daemon-parity/2 — Add the monthly report");
    expect(list).toContain("3️⃣ other-app/1");
    // Titles come from the CLI's own session list, read once per window.
    expect(first.resumeListCalls).toBe(1);
    expect(second.resumeListCalls).toBe(1);

    // A second listing reuses the titles instead of asking the CLIs again.
    await send(daemon, "/cd");
    expect(first.resumeListCalls).toBe(1);
  });

  test("/cd still lists windows when a CLI cannot report session titles", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const claude = env.latest();
    claude.state = { ...claude.state, sharedSessionId: "sess-unknown" };
    claude.listResumeSessions = async () => {
      throw new Error("Claude is busy switching sessions.");
    };
    await openWorkspaceSlot(daemon, OTHER_CWD, "codex");
    env.wechat.sent.length = 0;

    await send(daemon, "/cd");

    expect(env.texts().at(-1)).toContain("1️⃣ daemon-parity/1");
    expect(env.logs.some((line) => line.startsWith("session_title_failed:"))).toBe(true);
  });

  test("/cd refuses directories that are not open on this computer", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await openWorkspaceSlot(daemon, OTHER_CWD, "codex");

    await send(daemon, "/cd /etc");

    expect(env.texts().at(-1)).toContain("No window or directory matches /etc");
    // The rejected target does not move the selection; the launcher's
    // window is still current.
    expect(daemon.getStatus().cwd).toBe(OTHER_CWD);
    expect(env.created).toHaveLength(2);
  });

  test("/cd in a single bridge names the only window", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    env.wechat.sent.length = 0;

    await send(daemon, "/cd");

    expect(env.texts().at(-1)).toBe("Only one window is running: daemon-parity/1.");
  });

  test("/cd starts a window in the home directory when none is running", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    // The window is gone, so the bridge holds no slot at all.
    env.latest().emit(event("fatal_error", { message: "claude exited" }));
    await tick(20);
    env.alive.delete(`${TEST_CWD}|claude`);
    expect(daemon.getStatus().slots).toEqual([]);
    env.wechat.sent.length = 0;

    await send(daemon, "/cd");

    // The CLI last used here is started again, then named.
    expect(env.created).toHaveLength(2);
    expect(env.texts().some((text) => text.includes("Opening daemon-parity/1"))).toBe(true);
    expect(env.texts().at(-1)).toBe("Only one window is running: daemon-parity/1.");
  });

  test("/cd asks for a number when two directories share a name", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await openWorkspaceSlot(daemon, "/tmp/a/app", "claude");
    await openWorkspaceSlot(daemon, "/tmp/b/app", "claude");

    await send(daemon, "/cd app");

    expect(env.texts().at(-1)).toContain("Several directories are named app");
    // The second launcher followed its window, so it is current now.
    expect(daemon.getStatus().cwd).toBe("/tmp/b/app");
  });

  test("output from another directory is prefixed with [directory/adapter]", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await openWorkspaceSlot(daemon, OTHER_CWD, "codex");
    env.wechat.sent.length = 0;

    env.runtimeIn(OTHER_CWD, "codex").emit(event("final_reply", { text: "Build finished." }));
    env.runtimeIn(TEST_CWD, "claude").emit(event("final_reply", { text: "Tests pass." }));
    await tick(20);

    // With two workspaces listed, every message names its directory; the two
    // replies arrive in order and the second one takes the selection back.
    expect(env.texts().filter((text) => !text.startsWith("Switched to "))).toEqual([
      withReplyFooter("[other-app/codex]\nBuild finished.", OTHER_CWD),
      withReplyFooter("[daemon-parity/claude]\nTests pass."),
    ]);
    expect(daemon.getStatus().cwd).toBe(TEST_CWD);
  });

  test("an approval from another directory becomes current, so /confirm resolves it directly", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await openWorkspaceSlot(daemon, OTHER_CWD, "codex");
    const codex = env.runtimeIn(OTHER_CWD, "codex");
    codex.state = { ...codex.state, pendingApproval: approvalRequest, status: "awaiting_approval" };
    codex.emit(event("approval_required", { request: approvalRequest }));
    await tick(20);
    env.wechat.sent.length = 0;

    // The request was pushed with its directory name; the window is now current.
    expect(daemon.getStatus().cwd).toBe(OTHER_CWD);

    await send(daemon, "/confirm");
    expect(codex.approvals).toEqual(["confirm"]);
    expect(env.texts().at(-1)).toContain("[other-app/codex]");
  });

  test("a numbered /confirm still reaches a request in another directory", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await openWorkspaceSlot(daemon, OTHER_CWD, "codex");
    const codex = env.runtimeIn(OTHER_CWD, "codex");
    codex.state = { ...codex.state, pendingApproval: approvalRequest, status: "awaiting_approval" };
    codex.emit(event("approval_required", { request: approvalRequest }));
    await tick(20);
    await send(daemon, "/cd daemon-parity");
    env.wechat.sent.length = 0;

    await send(daemon, "/confirm");
    expect(codex.approvals).toEqual([]);
    expect(env.texts().at(-1)).toContain("1. other-app/1: rm -rf build");

    await send(daemon, "/confirm 2");
    expect(env.texts().at(-1)).toContain("no pending approval numbered 2");

    await send(daemon, "/confirm 1");
    expect(codex.approvals).toEqual(["confirm"]);
    expect(env.texts().at(-1)).toContain("[other-app/codex]");
  });

  test("a pushed message moves the current window, so the next reply answers it", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await openWorkspaceSlot(daemon, OTHER_CWD, "codex");
    await send(daemon, "/cd daemon-parity");
    expect(daemon.getStatus().cwd).toBe(TEST_CWD);
    env.wechat.sent.length = 0;

    // The other directory's window finishes something and pushes it to WeChat.
    env.runtimeIn(OTHER_CWD, "codex").emit(event("final_reply", { text: "Build finished." }));
    await tick(20);

    // The move is announced by name, then the reply arrives under its prefix.
    expect(env.texts().at(-1)).toBe(withReplyFooter("[other-app/codex]\nBuild finished.", OTHER_CWD));
    expect(env.texts().some((text) => text === "Switched to other-app/1. The next message goes there."))
      .toBe(true);
    expect(daemon.getStatus().cwd).toBe(OTHER_CWD);
    expect(daemon.getStatus().activeAdapter).toBe("codex");
    expect(env.logs.some((line) =>
      line === `selection_followed: cwd=${OTHER_CWD} adapter=codex instance=1`
        + ` from_cwd=${TEST_CWD} previous_adapter=claude previous_instance=1`)).toBe(true);

    // The operator answers the message they just read, without /cd first.
    await send(daemon, "and update the docs");
    expect(env.runtimeIn(OTHER_CWD, "codex").inputs.at(-1)).toContain("and update the docs");
    expect(env.runtimeIn(TEST_CWD, "claude").inputs).toEqual([]);
  });

  test("/reset starts Claude when no window is running", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/reset");

    expect(env.created).toHaveLength(1);
    expect(daemon.getStatus().cwd).toBe(TEST_CWD);
    expect(daemon.getStatus().activeAdapter).toBe("claude");
    expect(env.texts().at(-1)).toContain("reset");
  });

  test("/rewind lists rewind points and rewinds by number", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const claude = env.latest();
    claude.rewindPoints = [
      { index: 1, preview: "Fix the login redirect" },
      { index: 2, preview: "Add the monthly report" },
    ];
    env.wechat.sent.length = 0;

    await send(daemon, "/rewind");
    expect(env.texts().at(-1)).toContain("Messages you can rewind to:");
    expect(env.texts().at(-1)).toContain("1️⃣ Fix the login redirect");
    expect(env.texts().at(-1)).toContain("2️⃣ Add the monthly report");

    await send(daemon, "/rewind 2");
    expect(claude.rewindCalls).toEqual([2]);
    expect(env.texts().at(-1)).toContain("Rewound the conversation");
  });

  test("/mode reports and switches the permission mode", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const claude = env.latest();
    env.wechat.sent.length = 0;

    await send(daemon, "/mode");
    expect(env.texts().at(-1)).toContain("Current mode: Default");
    expect(env.texts().at(-1)).toContain("/mode next");

    await send(daemon, "/mode bypass");
    expect(claude.permissionModeCalls).toEqual(["bypassPermissions"]);
    expect(env.texts().at(-1)).toContain("Switched to Bypass permissions");
  });

  test("/context reports usage and can append it to replies", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const claude = env.latest();
    claude.contextUsage = { percent: 42, detail: "42k/100k" };
    env.wechat.sent.length = 0;

    await send(daemon, "/context");
    const contextReply = env.texts().at(-1) ?? "";
    expect(contextReply).toContain("Context usage: 42% (42k/100k)");
    // Header directly followed by the usage: no rule above an empty body.
    expect(contextReply).not.toContain("──────────");
    expect(contextReply.indexOf("daemon-parity/1")).toBeLessThan(contextReply.indexOf("Context usage:"));

    // Two emoji copies become /context 1 (on); three become /context 2 (off).
    await send(daemon, "/context 1");
    expect(env.texts().at(-1)).toContain("appended to every reply");

    env.wechat.sent.length = 0;
    claude.emit(event("final_reply", { text: "Done." }));
    await tick(20);
    // The rule and window location come first, then the context line.
    expect(env.texts().at(-1)).toBe(
      "Done.\n\n──────────\ndaemon-parity/1\nContext 42% (42k/100k)",
    );
  });

  test("/last resends the last Claude reply without sending it to the model", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const claude = env.latest();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-last-reply-"));
    const transcriptPath = path.join(directory, "session.jsonl");
    fs.writeFileSync(transcriptPath, `${JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "The last reply." }],
      },
    })}\n`);
    claude.state = { ...claude.state, transcriptPath };
    env.wechat.sent.length = 0;

    await send(daemon, "/last");

    const resent = env.texts().at(-1) ?? "";
    expect(resent).toContain("The last reply.");
    expect(resent).toContain("──────────");
    expect(resent).toContain("daemon-parity/1");
    expect(resent).not.toContain("Context 42%");
    expect(claude.inputs).toHaveLength(0);

    // With `/context on`, the resent reply carries the same usage line as a
    // normal final reply.
    claude.contextUsage = { percent: 42, detail: "42k/100k" };
    await send(daemon, "/context 1");
    env.wechat.sent.length = 0;
    await send(daemon, "/last");
    expect(env.texts().at(-1)).toContain("Context 42% (42k/100k)");
    expect(claude.inputs).toHaveLength(0);
    fs.rmSync(directory, { recursive: true, force: true });
  });

  test("/plan with text enters plan mode and sends the text", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const claude = env.latest();
    env.wechat.sent.length = 0;

    await send(daemon, "/plan 分析一下这个目录");
    expect(claude.planModes).toEqual([true]);
    expect(claude.inputs.at(-1)).toContain("分析一下这个目录");
  });

  test("a notice pushed by another window moves the current window too", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await openWorkspaceSlot(daemon, OTHER_CWD, "codex");
    await send(daemon, "/cd daemon-parity");
    expect(daemon.getStatus().cwd).toBe(TEST_CWD);
    env.wechat.sent.length = 0;

    // A compaction notice is a message the operator reads and may answer;
    // it must leave the next chat message with the window that sent it.
    env.runtimeIn(OTHER_CWD, "codex").emit(event("notice", {
      text: "Conversation was compacted. Bridge is ready for new WeChat messages.",
      level: "info",
    }));
    await tick(20);

    expect(daemon.getStatus().cwd).toBe(OTHER_CWD);
    expect(daemon.getStatus().activeAdapter).toBe("codex");
    expect(env.texts().at(-1)).toContain("Conversation was compacted.");
    expect(env.logs.some((line) =>
      line === `selection_followed: cwd=${OTHER_CWD} adapter=codex instance=1`
        + ` from_cwd=${TEST_CWD} previous_adapter=claude previous_instance=1`)).toBe(true);
  });

  test("a session switch pushed by another window moves the current window too", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await openWorkspaceSlot(daemon, OTHER_CWD, "codex");
    await send(daemon, "/cd daemon-parity");
    expect(daemon.getStatus().cwd).toBe(TEST_CWD);
    env.wechat.sent.length = 0;

    // A window that reconnects or switches sessions tells the chat about it;
    // that notice is the last message received, so the next reply goes there.
    const codex = env.runtimeIn(OTHER_CWD, "codex");
    codex.resumeTitles = { "thread-visible": "经营分析模型" };
    codex.emit(event("session_switched", {
      sessionId: "thread-visible",
      source: "local",
      reason: "local_follow",
    }));
    await tick(20);

    expect(daemon.getStatus().cwd).toBe(OTHER_CWD);
    expect(daemon.getStatus().activeAdapter).toBe("codex");
    // The notice names the session the way the CLI's resume picker does,
    // not just its identifier.
    expect(env.texts().some((text) => text.includes("经营分析模型"))).toBe(true);
  });

  test("a local turn alone does not move the current window", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await openWorkspaceSlot(daemon, OTHER_CWD, "codex");
    await send(daemon, "/cd daemon-parity");
    env.wechat.sent.length = 0;
    env.logs.length = 0;

    env.runtimeIn(OTHER_CWD, "codex").emit(
      event("mirrored_user_input", { text: "add a retry", origin: "local" }),
    );
    await tick(20);

    // The mirror is about the computer; it is not a message awaiting a reply.
    expect(daemon.getStatus().cwd).toBe(TEST_CWD);
    expect(env.logs.some((line) => line.startsWith("selection_followed:"))).toBe(false);
  });

  test("a local prompt is reported with its reply instead of on its own", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const claude = env.latest();
    env.wechat.sent.length = 0;

    claude.emit(event("mirrored_user_input", { text: "review the hooks flow", origin: "local" }));
    await tick(20);

    // Typing on the computer is not news on the phone.
    expect(env.texts()).toEqual([]);

    claude.emit(event("final_reply", { text: "Reviewed." }));
    await tick(20);

    expect(env.texts()).toEqual([
      withReplyFooter("Local Claude input:\nreview the hooks flow\n\nReviewed."),
    ]);
  });

  test("harness bookkeeping prompts are never reported", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const claude = env.latest();
    env.wechat.sent.length = 0;

    const taskNote = [
      "<task-notification>",
      "<task-id>b9fn5y2qv</task-id>",
      "<status>failed</status>",
      "</task-notification>",
    ].join("\n");
    claude.emit(event("mirrored_user_input", { text: taskNote, origin: "local" }));
    claude.emit(event("final_reply", { text: "The export failed." }));
    await tick(20);

    expect(env.texts()).toEqual([withReplyFooter("The export failed.")]);
  });

  test("a local prompt from a turn that ended without an answer is dropped", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const claude = env.latest();

    claude.emit(event("mirrored_user_input", { text: "run the export", origin: "local" }));
    claude.emit(event("task_complete", {}));
    await tick(20);
    env.wechat.sent.length = 0;

    claude.emit(event("final_reply", { text: "Unrelated later reply." }));
    await tick(20);

    expect(env.texts()).toEqual([withReplyFooter("Unrelated later reply.")]);
  });

  test("/cd wins over an older push and is only undone by the next one", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await openWorkspaceSlot(daemon, OTHER_CWD, "codex");
    env.runtimeIn(OTHER_CWD, "codex").emit(event("final_reply", { text: "Build finished." }));
    await tick(20);
    expect(daemon.getStatus().cwd).toBe(OTHER_CWD);

    await send(daemon, "/cd daemon-parity");
    expect(daemon.getStatus().cwd).toBe(TEST_CWD);

    // Trailing output of a push already followed does not move it back.
    env.runtimeIn(OTHER_CWD, "codex").emit(event("task_complete", {}));
    await tick(20);
    expect(daemon.getStatus().cwd).toBe(TEST_CWD);

    env.runtimeIn(OTHER_CWD, "codex").emit(event("final_reply", { text: "Tests pass." }));
    await tick(20);
    expect(daemon.getStatus().cwd).toBe(OTHER_CWD);
  });

  test("a push from a numbered window moves the selection to that window", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await send(daemon, "/pi");
    const first = env.latest();
    await send(daemon, "/open");
    const second = env.latest();
    expect(daemon.getStatus().activeInstance).toBe(2);
    env.wechat.sent.length = 0;

    first.emit(event("final_reply", { text: "Done here." }));
    await tick(20);

    // The selection follows the window, not just its directory: the operator
    // is answering the reply they just read. `activeInstance` is only reported
    // above 1, so 1 is checked through the selection itself.
    const active = (daemon as unknown as {
      slotManager: { getActiveSlot(): { instance: number } | null };
    }).slotManager.getActiveSlot();
    expect(active?.instance).toBe(1);
    expect(env.texts().some((text) => text === "Switched to daemon-parity/1. The next message goes there."))
      .toBe(true);
    expect(env.texts().at(-1)).toContain("[pi-1]");
    expect(env.logs.some((line) => line.startsWith("selection_followed:"))).toBe(true);

    await send(daemon, "run the tests");
    expect(first.inputs.at(-1)).toContain("run the tests");
    expect(second.inputs).toEqual([]);
  });

  test("a legacy six-digit approval code still confirms the current request", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const claude = env.latest();
    claude.state = { ...claude.state, pendingApproval: approvalRequest, status: "awaiting_approval" };
    claude.emit(event("approval_required", { request: approvalRequest }));
    await tick(20);

    await send(daemon, "/confirm 123456");

    expect(claude.approvals).toEqual(["confirm"]);
  });

  test("a question from another directory becomes current, so a plain /answer reaches it", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/codex");
    await openWorkspaceSlot(daemon, OTHER_CWD, "claude");
    const claude = env.runtimeIn(OTHER_CWD, "claude");
    claude.state = { ...claude.state, pendingUserInput: questionRequest, status: "awaiting_input" };
    claude.emit(event("user_input_required", { request: questionRequest }));
    await tick(20);
    env.wechat.sent.length = 0;

    // The question was pushed with its directory name; the window is now current.
    expect(daemon.getStatus().cwd).toBe(OTHER_CWD);

    await send(daemon, "/answer staging");
    expect(claude.answers).toEqual([{ env: ["staging"] }]);
  });

  test("/answer #<n> still answers a question in another directory", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/codex");
    await openWorkspaceSlot(daemon, OTHER_CWD, "claude");
    const claude = env.runtimeIn(OTHER_CWD, "claude");
    claude.state = { ...claude.state, pendingUserInput: questionRequest, status: "awaiting_input" };
    claude.emit(event("user_input_required", { request: questionRequest }));
    await tick(20);
    await send(daemon, "/cd daemon-parity");
    env.wechat.sent.length = 0;

    await send(daemon, "/answer staging");
    expect(claude.answers).toEqual([]);
    expect(env.texts().at(-1)).toContain("#1 other-app/1: Which environment?");

    await send(daemon, "/answer #1 staging");
    expect(claude.answers).toEqual([{ env: ["staging"] }]);
  });

  test("a question re-reported after its answer is not pushed again", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const claude = env.latest();
    claude.state = { ...claude.state, pendingUserInput: questionRequest, status: "awaiting_input" };
    claude.emit(event("user_input_required", { request: questionRequest }));
    await tick(20);
    expect(env.texts().filter((text) => text.includes("Which environment?"))).toHaveLength(1);

    await send(daemon, "/answer staging");
    expect(claude.answers).toEqual([{ env: ["staging"] }]);

    env.wechat.sent.length = 0;
    // The CLI reports the same question again while its tool settles.
    claude.state = { ...claude.state, pendingUserInput: questionRequest, status: "awaiting_input" };
    claude.emit(event("user_input_required", { request: questionRequest }));
    await tick(20);

    expect(env.texts().filter((text) => text.includes("Which environment?"))).toEqual([]);
    expect(env.logs).toContain("user_input_duplicate_ignored: adapter=claude request=question-1");
  });

  test("status reports the running turn and when the window last produced output", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await send(daemon, "sync the repos");

    const working = daemon.getStatus().slots[0]!;
    expect(working.hasActiveTask).toBe(true);
    expect(working.activeTaskStartedAt).toBeDefined();

    env.latest().emit(event("final_reply", { text: "done" }));
    await tick(20);
    expect(daemon.getStatus().slots[0]!.lastOutputAt).toBeDefined();

    env.latest().emit(event("task_complete", {}));
    await tick(20);
    const settled = daemon.getStatus().slots[0]!;
    expect(settled.hasActiveTask).toBe(false);
    expect(settled.activeTaskStartedAt).toBeUndefined();
  });

  test("a notice that already labels its window is not prefixed twice", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await openWorkspaceSlot(daemon, OTHER_CWD, "codex");
    const claude = env.runtimeIn(TEST_CWD, "claude");
    env.wechat.sent.length = 0;

    claude.emit(event("notice", {
      level: "info",
      text: "[daemon-parity]\n已经恢复最近的 Claude 会话：x。",
    }));
    await tick(20);
    expect(env.texts().at(-1)).toBe("[daemon-parity]\n已经恢复最近的 Claude 会话：x。");

    env.wechat.sent.length = 0;
    claude.emit(event("notice", { level: "info", text: "plain notice" }));
    await tick(20);
    expect(env.texts().at(-1)).toBe("[daemon-parity/claude]\nplain notice");
  });

  test("approvals elsewhere can be resolved even with no current terminal", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await openWorkspaceSlot(daemon, OTHER_CWD, "codex");
    const codex = env.runtimeIn(OTHER_CWD, "codex");
    codex.state = { ...codex.state, pendingApproval: approvalRequest, status: "awaiting_approval" };
    codex.emit(event("approval_required", { request: approvalRequest }));
    await tick(20);

    await send(daemon, "/deny 1");

    expect(codex.approvals).toEqual(["deny"]);
  });

  test("/all only reaches the current directory", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await openWorkspaceSlot(daemon, OTHER_CWD, "claude");
    await send(daemon, "/cd daemon-parity");

    await send(daemon, "/all compare the two plans");

    expect(env.runtimeIn(TEST_CWD, "claude").inputs.at(-1)).toContain("compare the two plans");
    expect(env.runtimeIn(OTHER_CWD, "claude").inputs).toHaveLength(0);
  });

  test("a directory disappears after its last slot dies and the current one falls back", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await openWorkspaceSlot(daemon, OTHER_CWD, "codex");
    await send(daemon, "/cd other-app");
    expect(daemon.getStatus().cwd).toBe(OTHER_CWD);

    env.runtimeIn(OTHER_CWD, "codex").emit(event("fatal_error", { message: "codex exited" }));
    await tick(20);

    expect(daemon.getStatus().cwd).toBe(TEST_CWD);
    expect(daemon.getStatus().workspaces).toBeUndefined();
  });

  test("queues WeChat input during a local Codex turn and drains it afterwards", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/codex");
    const codex = env.latest();
    codex.state = { ...codex.state, status: "busy", activeTurnOrigin: "local", activeTurnId: "local-1" };
    env.wechat.sent.length = 0;

    await send(daemon, "also update the README");
    expect(codex.inputs).toHaveLength(0);
    expect(env.texts().at(-1)).toContain("Queued for delivery");

    codex.state = { ...codex.state, status: "idle", activeTurnOrigin: undefined, activeTurnId: undefined };
    codex.emit(event("task_complete", {}));
    await tick(20);

    expect(codex.inputs.at(-1)).toContain("also update the README");
  });
});

describe("visibility fixes after the first field test", () => {
  test("a remote switch opens the window in the current directory", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await send(daemon, "/codex");
    await openWorkspaceSlot(daemon, OTHER_CWD, "pi");
    env.alive.add(`${OTHER_CWD}|pi`);
    await send(daemon, "/cd other-app");
    env.wechat.sent.length = 0;

    await send(daemon, "/codex");

    expect(env.opened.filter((entry) => entry.cwd === OTHER_CWD && entry.adapter === "codex"))
      .toHaveLength(1);
    expect(daemon.getStatus().cwd).toBe(OTHER_CWD);
    expect(daemon.getStatus().activeAdapter).toBe("codex");
  });

  test("a remote switch still opens a window in the home directory, titled with it", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();

    await send(daemon, "/claude");

    expect(env.opened).toEqual([
      { cwd: TEST_CWD, adapter: "claude", title: "wechat-claude · daemon-parity" },
    ]);
    expect(env.texts()).toContain("Opening daemon-parity/1. Please wait…");
  });

  test("switch replies name the window once several are open", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await openWorkspaceSlot(daemon, OTHER_CWD, "codex");
    await send(daemon, "/cd daemon-parity");

    await send(daemon, "/claude");

    // Two sessions can share a directory, so the reply names the window.
    expect(env.texts().at(-1)).toBe("daemon-parity/1");
  });

  test("the thread a new Codex window opens is not announced; later switches are", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/codex");
    const codex = env.latest();
    env.wechat.sent.length = 0;

    codex.emit(event("thread_switched", { threadId: "thread-1", source: "local", reason: "local_follow" }));
    await tick(20);
    expect(env.wechat.sent).toHaveLength(0);

    codex.emit(event("thread_switched", { threadId: "thread-2", source: "local", reason: "local_follow" }));
    await tick(20);
    expect(env.wechat.sent).toHaveLength(1);
  });

  test("a CLI exiting while the daemon shuts down is not reported as an error", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    env.wechat.sent.length = 0;

    env.latest().emit(event("fatal_error", { message: "app-server exited with code 0" }));
    await daemon.shutdown();

    expect(env.wechat.sent).toHaveLength(0);
    expect(env.logs).toContain("fatal_error_notice_skipped: adapter=claude reason=shutdown");
  });

  test("control commands are logged without prompt or answer text", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");

    await send(daemon, "/cd 1");
    await send(daemon, "/answer secret-value");
    await send(daemon, "plain prompt text");

    expect(env.logs).toContain("inbound_command: /cd 1");
    expect(env.logs).toContain("inbound_command: /answer");
    expect(env.logs.some((line) => line.includes("secret-value"))).toBe(false);
    expect(env.logs.some((line) => line.startsWith("inbound_command:") && line.includes("plain prompt"))).toBe(false);
  });
});

async function launcherSlot(
  daemon: BridgeDaemon,
  cwd: string,
  adapter: DaemonAdapterKind,
): Promise<Record<string, unknown>> {
  return await daemon.handleDaemonRequest({
    command: "ensure_slot",
    adapter,
    cwd,
    openVisible: false,
    sessionStartMode: "new",
    boundToWindow: true,
  }) as Record<string, unknown>;
}

function windowClosed(runtime: FakeRuntime): void {
  runtime.emit(event("shutdown_requested", {
    reason: "companion_closed",
    message: "companion closed",
  }));
}

describe("one engine, single-bridge and multi-CLI modes", () => {
  test("a launcher's slot is bound to its window and needs no window from the daemon", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();

    const claim = await launcherSlot(daemon, TEST_CWD, "pi");

    expect(claim.activated).toBe(true);
    expect(env.opened).toEqual([]);
    expect(env.latest().lifecycle).toBe("companion_bound");
    expect(daemon.getStatus().activeAdapter).toBe("pi");
  });

  test("an ephemeral daemon exits once the last window closes", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    daemon.setEphemeral(true);
    await launcherSlot(daemon, TEST_CWD, "pi");
    await launcherSlot(daemon, OTHER_CWD, "codex");

    windowClosed(env.runtimeIn(TEST_CWD, "pi"));
    await tick(20);
    expect(env.exitCodes).toEqual([]);
    expect(daemon.getStatus().slots.map((slot) => slot.adapter)).toEqual(["codex"]);

    windowClosed(env.runtimeIn(OTHER_CWD, "codex"));
    await tick(20);
    expect(env.exitCodes).toEqual([0]);
    expect(env.logs).toContain("ephemeral_idle_exit: no slot left");
  });

  test("in single-bridge mode a remote switch opens a window-bound CLI in the home directory", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    daemon.setEphemeral(true);
    await launcherSlot(daemon, TEST_CWD, "pi");

    await send(daemon, "/codex");

    expect(env.opened.map((entry) => `${entry.cwd}|${entry.adapter}`)).toEqual([`${TEST_CWD}|codex`]);
    expect(env.runtimeIn(TEST_CWD, "codex").lifecycle).toBe("companion_bound");
  });

  test("a persistent daemon keeps running after a launcher window closes", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await launcherSlot(daemon, OTHER_CWD, "codex");

    windowClosed(env.runtimeIn(OTHER_CWD, "codex"));
    await tick(20);

    expect(env.exitCodes).toEqual([]);
    expect(daemon.getStatus().slots).toEqual([]);
    expect(env.logs.some((line) => line.startsWith("slot_released: adapter=codex"))).toBe(true);
  });

  test("promote keeps an ephemeral daemon running; once empty it opens windows in the new home", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    daemon.setEphemeral(true);
    await launcherSlot(daemon, TEST_CWD, "pi");

    const promoted = await daemon.handleDaemonRequest({ command: "promote", cwd: OTHER_CWD });
    windowClosed(env.runtimeIn(TEST_CWD, "pi"));
    await tick(20);

    expect(promoted).toEqual({ pid: process.pid, wasEphemeral: true });
    expect(env.exitCodes).toEqual([]);
    expect(daemon.getStatus().mode).toBe("none");
    await send(daemon, "/claude");
    expect(env.opened.map((entry) => `${entry.cwd}|${entry.adapter}`)).toEqual([`${OTHER_CWD}|claude`]);
  });

  test("a closed window ends its slot even when the adapter never reports it (Codex)", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    daemon.setEphemeral(true);
    await launcherSlot(daemon, TEST_CWD, "codex");
    const slots = (daemon as unknown as {
      slotManager: { releaseClosedWindows(nowMs?: number): void };
    }).slotManager;

    env.alive.add(`${TEST_CWD}|codex`);
    slots.releaseClosedWindows();
    env.alive.delete(`${TEST_CWD}|codex`);
    slots.releaseClosedWindows();
    expect(daemon.getStatus().slots).toHaveLength(1);
    slots.releaseClosedWindows();
    await tick(20);

    expect(daemon.getStatus().slots).toEqual([]);
    expect(env.exitCodes).toEqual([0]);
  });

  test("a launcher slot whose window never connects is released after the grace period", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await launcherSlot(daemon, OTHER_CWD, "claude");
    const slots = (daemon as unknown as {
      slotManager: { releaseClosedWindows(nowMs?: number): void };
    }).slotManager;

    slots.releaseClosedWindows(Date.now() + 10_000);
    expect(daemon.getStatus().slots).toHaveLength(1);
    slots.releaseClosedWindows(Date.now() + 61_000);

    expect(daemon.getStatus().slots).toEqual([]);
    expect(env.logs.some((line) => line.startsWith("window_never_connected: adapter=claude"))).toBe(true);
  });

  test("a window the daemon opens itself is bound to that window", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");

    expect(env.latest().lifecycle).toBe("companion_bound");

    windowClosed(env.runtimeIn(TEST_CWD, "claude"));
    await tick(20);

    expect(daemon.getStatus().slots).toEqual([]);
    expect(daemon.getStatus().mode).toBe("none");
    expect(env.logs.some((line) => line.startsWith("slot_released: adapter=claude"))).toBe(true);
  });

  test("a daemon-opened window that vanishes is released by the window watch", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await send(daemon, "/codex");
    const slots = (daemon as unknown as {
      slotManager: { releaseClosedWindows(nowMs?: number): void };
    }).slotManager;

    slots.releaseClosedWindows();
    env.alive.delete(`${TEST_CWD}|codex`);
    slots.releaseClosedWindows();
    expect(daemon.getStatus().slots).toHaveLength(1);
    slots.releaseClosedWindows();

    expect(daemon.getStatus().slots).toEqual([]);
    expect(env.logs.some((line) => line.startsWith("slot_released: adapter=codex"))).toBe(true);
  });

  test("a second launcher of the same CLI opens a numbered instance without resetting the first", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await launcherSlot(daemon, TEST_CWD, "claude");
    env.alive.add(`${TEST_CWD}|claude`);
    const claude = env.latest();
    env.wechat.sent.length = 0;

    const claim = await launcherSlot(daemon, TEST_CWD, "claude");

    expect(claim.instance).toBe(2);
    expect(env.created).toHaveLength(2);
    expect(claude.inputs).toEqual([]);
    expect(env.texts().at(-1)).toContain("A second Claude Code window opened");
  });
});

describe("progressive bridge modes", () => {
  const status = (daemon: BridgeDaemon) =>
    (daemon as unknown as { slotManager: { mode: { kind: string } } }).slotManager.mode.kind;

  test("the first window is a clean single bridge", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    expect(status(daemon)).toBe("none");

    await launcherSlot(daemon, TEST_CWD, "pi");

    expect(status(daemon)).toBe("single");
    expect(env.texts().some((text) => text.includes("joined") || text.includes("opened"))).toBe(false);
  });

  test("another CLI type in the same directory moves to multi-CLI mode, which refuses a repeat", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await launcherSlot(daemon, TEST_CWD, "pi");
    env.alive.add(`${TEST_CWD}|pi`);

    await launcherSlot(daemon, TEST_CWD, "opencode");
    expect(status(daemon)).toBe("multi_type");
    expect(env.texts().at(-1)).toContain("opencode joined");
    expect(env.texts().at(-1)).toContain("/opencode /pi");

    const repeat = await launcherSlot(daemon, TEST_CWD, "pi");
    expect(repeat.refused).toBe("type_already_open");
    expect(env.created).toHaveLength(2);
  });

  test("multi-instance mode refuses another CLI type in its directory", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await launcherSlot(daemon, TEST_CWD, "pi");
    env.alive.add(`${TEST_CWD}|pi`);
    await launcherSlot(daemon, TEST_CWD, "pi");
    expect(status(daemon)).toBe("multi_instance");

    const other = await launcherSlot(daemon, TEST_CWD, "codex");

    expect(other.refused).toBe("instance_mode_type_locked");
    expect(env.created).toHaveLength(2);
  });

  test("a window in another directory moves any mode to the multi-directory mode", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await launcherSlot(daemon, TEST_CWD, "pi");
    env.alive.add(`${TEST_CWD}|pi`);
    await launcherSlot(daemon, TEST_CWD, "pi");

    const other = await launcherSlot(daemon, OTHER_CWD, "codex");

    expect(other.refused).toBeUndefined();
    expect(status(daemon)).toBe("multi_workspace");
    expect(env.texts().at(-1)).toContain("other-app/1 joined");
  });

  test("closing windows never steps down; a resident daemon left empty starts over", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await launcherSlot(daemon, TEST_CWD, "pi");
    env.alive.add(`${TEST_CWD}|pi`);
    await launcherSlot(daemon, TEST_CWD, "codex");
    env.alive.add(`${TEST_CWD}|codex`);
    const slots = (daemon as unknown as {
      slotManager: { releaseClosedWindows(nowMs?: number): void };
    }).slotManager;
    slots.releaseClosedWindows();

    env.alive.delete(`${TEST_CWD}|codex`);
    slots.releaseClosedWindows();
    slots.releaseClosedWindows();
    expect(status(daemon)).toBe("multi_type");

    env.alive.delete(`${TEST_CWD}|pi`);
    slots.releaseClosedWindows();
    slots.releaseClosedWindows();
    expect(status(daemon)).toBe("none");
  });
});

describe("remote commands per bridge mode", () => {
  test("/open in a single bridge opens a numbered window and moves to multi-instance mode", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await send(daemon, "/pi");

    await send(daemon, "/open");

    expect(env.opened.map((entry) => entry.title)).toEqual([
      "wechat-pi · daemon-parity",
      "wechat-pi-2 · daemon-parity",
    ]);
    expect(daemon.getStatus().mode).toBe("multi_instance");
    expect(daemon.getStatus().activeInstance).toBe(2);
    expect(env.texts().some((text) => text.includes("A second Pi window opened"))).toBe(true);
  });

  test("/open and /open new both open a clean session", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    expect(env.latest().sessionStartMode).toBe("latest");

    await send(daemon, "/open");
    expect(env.latest().sessionStartMode).toBe("new");

    // Two copies of a bound emoji resolve to `/open 1`; /open has no list, so
    // the index is the explicit clean-session spelling.
    await send(daemon, "/open 1");
    expect(env.latest().sessionStartMode).toBe("new");

    await send(daemon, "/open new");
    expect(env.latest().sessionStartMode).toBe("new");
  });

  test("/open starts a clean session when no window is open", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();

    await send(daemon, "/open");

    expect(env.latest().sessionStartMode).toBe("new");
  });

  test("/open here opens a clean window in the selected window's directory", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await openWorkspaceSlot(daemon, OTHER_CWD, "claude");
    expect(daemon.getStatus().cwd).toBe(OTHER_CWD);

    await send(daemon, "/open here");

    expect(env.latest().state.cwd).toBe(OTHER_CWD);
    expect(env.latest().sessionStartMode).toBe("new");
    expect(daemon.getStatus().cwd).toBe(OTHER_CWD);
    expect(currentInstance(daemon)).toBe(2);
  });

  test("/open . is an alias for /open here", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await openWorkspaceSlot(daemon, OTHER_CWD, "pi");
    expect(daemon.getStatus().cwd).toBe(OTHER_CWD);

    await send(daemon, "/open .");

    expect(env.latest().state.cwd).toBe(OTHER_CWD);
    expect(env.latest().sessionStartMode).toBe("new");
    expect(currentInstance(daemon)).toBe(2);
  });

  test("/open here with no window falls back to the home workspace", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();

    await send(daemon, "/open here");

    expect(env.latest().state.cwd).toBe(TEST_CWD);
    expect(env.latest().sessionStartMode).toBe("new");
  });

  test("/open with an unknown modifier answers with usage instead of forwarding it", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const created = env.created.length;

    await send(daemon, "/open 3");

    expect(env.created).toHaveLength(created);
    expect(env.texts().at(-1)).toContain("/open here");
  });

  test("/open from another workspace opens the default workspace", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await openWorkspaceSlot(daemon, OTHER_CWD, "claude");
    expect(daemon.getStatus().cwd).toBe(OTHER_CWD);

    await send(daemon, "/open");

    // A new session belongs to the default workspace, not to whatever
    // project window happened to be selected.
    expect(env.latest().state.cwd).toBe(TEST_CWD);
    expect(env.latest().sessionStartMode).toBe("new");
    expect(daemon.getStatus().cwd).toBe(TEST_CWD);
  });

  test("/open from another workspace opens a new clean window beside an existing home window", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const homeRuntime = env.latest();
    await openWorkspaceSlot(daemon, OTHER_CWD, "claude");
    expect(daemon.getStatus().cwd).toBe(OTHER_CWD);

    await send(daemon, "/open");

    // The default workspace already has window 1: `/open` stacks a new clean
    // window instead of returning to the existing one.
    expect(env.created).toHaveLength(3);
    expect(env.latest().state.cwd).toBe(TEST_CWD);
    expect(env.latest().sessionStartMode).toBe("new");
    expect(env.latest()).not.toBe(homeRuntime);
    expect(daemon.getStatus().cwd).toBe(TEST_CWD);
    expect(currentInstance(daemon)).toBe(2);
  });

  test("/open new from another workspace starts a clean session in the default workspace", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await openWorkspaceSlot(daemon, OTHER_CWD, "claude");
    expect(daemon.getStatus().cwd).toBe(OTHER_CWD);

    // Two OK emoji resolve to `/open 1`; a clean session must leave the
    // existing default-workspace window untouched, so it opens a new one.
    await send(daemon, "/open 1");

    expect(env.latest().state.cwd).toBe(TEST_CWD);
    expect(env.latest().sessionStartMode).toBe("new");
    expect(daemon.getStatus().cwd).toBe(TEST_CWD);
    expect(currentInstance(daemon)).toBe(2);
  });

  test("/1 and /2 switch between windows and prefix replies with the number", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await send(daemon, "/pi");
    const first = env.latest();
    await send(daemon, "/open");
    const second = env.latest();

    await send(daemon, "/1 run the tests");
    expect(first.inputs.at(-1)).toContain("run the tests");
    expect(second.inputs).toEqual([]);

    await send(daemon, "/3");
    expect(env.texts().at(-1)).toContain("There is no pi-3. Open: /1, /2");

    env.wechat.sent.length = 0;
    second.emit(event("final_reply", { text: "Done." }));
    await tick(20);
    // The push moves the selection back to the window that sent it.
    expect(env.texts().filter((text) => !text.startsWith("Switched to ")))
      .toEqual([withReplyFooter("[pi-2]\nDone.", TEST_CWD, 2)]);
    expect(daemon.getStatus().activeInstance).toBe(2);
  });

  test("multi-instance mode keeps the selected window when another one runs locally", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await send(daemon, "/pi");
    const first = env.latest();
    await send(daemon, "/open");
    const second = env.latest();
    expect(daemon.getStatus().activeInstance).toBe(2);

    first.emit(event("mirrored_user_input", { text: "try it here", origin: "local" }));
    await tick(20);

    // The operator stays on the window they chose; only pushes move it.
    expect(daemon.getStatus().activeInstance).toBe(2);
    expect(env.logs.some((line) => line.startsWith("selection_followed:"))).toBe(false);
    expect(second.inputs).toEqual([]);
  });

  test("multi-instance mode refuses switching to another CLI type", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/pi");
    await send(daemon, "/open");
    const created = env.created.length;

    await send(daemon, "/codex");

    expect(env.created).toHaveLength(created);
    expect(env.texts().at(-1)).toContain("several pi windows");
    expect(daemon.getStatus().activeAdapter).toBe("pi");
  });

  test("multi-CLI mode refuses /open and does not offer /1", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/pi");
    await send(daemon, "/codex");

    await send(daemon, "/open");
    expect(env.texts().at(-1)).toContain("this directory already has codex");

    await send(daemon, "/1");
    expect(env.texts().at(-1)).toContain("not available in this mode");
  });

  test("/all in multi-instance mode reaches every window", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/pi");
    const first = env.latest();
    await send(daemon, "/open");
    const second = env.latest();

    await send(daemon, "/all check status");

    expect(first.inputs.at(-1)).toContain("check status");
    expect(second.inputs.at(-1)).toContain("check status");
    expect(env.texts().at(-1)).not.toContain("codex");
  });

  test("/status of a single bridge names only the CLI it runs", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/pi");

    await send(daemon, "/status");

    const status = env.texts().at(-1)!;
    expect(status).toContain("Mode: single bridge");
    expect(status).toContain("pi: ");
    expect(status).not.toContain("codex");
  });
});

describe("closing one window", () => {
  test("/close closes the current window and its terminal, leaving the other session running", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const first = env.runtimeIn(TEST_CWD, "claude");
    await send(daemon, "/open");
    const second = env.latest();
    expect(second).not.toBe(first);
    env.wechat.sent.length = 0;

    await send(daemon, "/close");

    expect(second.disposed).toBe(true);
    expect(first.disposed).toBe(false);
    expect(env.closedWindows).toEqual(["wechat-claude-2 · daemon-parity"]);
    // The closed window's selection falls back to the one still running, and
    // the reply lists every remaining window with the current one marked, so
    // the operator knows where the next message lands.
    expect(env.texts().at(-1)).toBe(
      "Closed daemon-parity/2.\n\nWindows:\n👉 1️⃣ daemon-parity/1",
    );
    expect(env.created.filter((runtime) => !runtime.disposed)).toHaveLength(1);
    expect(currentInstance(daemon)).toBe(1);
    expect(env.logs.some((line) => line.startsWith("selection_restored: reason=auto_after_close")))
      .toBe(true);
  });

  test("/close falls back to the most recently used remaining window", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await send(daemon, "/open");
    await send(daemon, "/open");
    expect(currentInstance(daemon)).toBe(3);

    await send(daemon, "/close");

    expect(currentInstance(daemon)).toBe(2);
    // Closing a window other than the selected one leaves the selection alone.
    await send(daemon, "/close 1");
    expect(currentInstance(daemon)).toBe(2);
  });

  test("closing the selected terminal by hand falls back to the remaining window", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await send(daemon, "/open");
    const second = env.latest();
    expect(currentInstance(daemon)).toBe(2);

    windowClosed(second);
    await tick(20);

    // Closing a terminal by hand carries the same intent as `/close`: the
    // operator stays on a live window instead of losing the selection.
    expect(currentInstance(daemon)).toBe(1);
    expect(env.logs.some((line) => line.startsWith("selection_restored: reason=auto_after_close")))
      .toBe(true);
  });

  test("/close says when the terminal tab could not be closed", async () => {
    const env = new Env();
    env.allAlive = false;
    env.closeWindowResult = { closed: false, outcome: "unsupported" };
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    env.wechat.sent.length = 0;

    await send(daemon, "/close");

    expect(env.texts().at(-1)).toContain("cannot close tabs automatically");
    expect(env.texts().at(-1)).toContain("Trae or VS Code");
  });

  test("/close stays quiet when the tab already closed with its client", async () => {
    const env = new Env();
    env.allAlive = false;
    env.closeWindowResult = { closed: true, outcome: "gone" };
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    env.wechat.sent.length = 0;

    await send(daemon, "/close");

    expect(env.texts().at(-1)).not.toContain("close it manually");
  });

  test("/close <number> closes that window and keeps the current selection", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const first = env.runtimeIn(TEST_CWD, "claude");
    await send(daemon, "/open");
    const second = env.latest();
    env.wechat.sent.length = 0;

    await send(daemon, "/close 1");

    expect(first.disposed).toBe(true);
    expect(second.disposed).toBe(false);
    expect(env.closedWindows).toEqual(["wechat-claude · daemon-parity"]);
    expect(env.texts().at(-1)).toBe(
      "Closed daemon-parity/1.\n\nWindows:\n👉 1️⃣ daemon-parity/2",
    );
    expect(daemon.getStatus().activeInstance).toBe(2);
  });

  test("/close refuses a window with a running turn", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const runtime = env.latest();
    await send(daemon, "fix the failing test");
    env.wechat.sent.length = 0;

    await send(daemon, "/close");

    expect(runtime.disposed).toBe(false);
    expect(env.closedWindows).toEqual([]);
    expect(env.texts().at(-1)).toContain("is busy");
  });

  test("/close rejects a number no window uses", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    env.wechat.sent.length = 0;

    await send(daemon, "/close 9");

    expect(env.texts().at(-1)).toContain("No window is numbered 9");
  });

  test("/close without a selected window closes nothing", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    const runtime = env.latest();
    runtime.emit(event("fatal_error", { message: "claude exited" }));
    await tick(20);
    env.wechat.sent.length = 0;

    await send(daemon, "/close");

    expect(env.texts().at(-1)).toContain("No window is running");
  });
});

describe("Codex attach through the daemon", () => {
  const attach = (daemon: BridgeDaemon, threadId?: string) => daemon.handleDaemonRequest({
    command: "ensure_slot",
    adapter: "codex",
    cwd: OTHER_CWD,
    openVisible: false,
    sessionStartMode: "new",
    codexAttach: threadId ? { threadId } : {},
  }) as Promise<Record<string, unknown>>;

  test("attaching adds a windowless codex slot that outlives windows, even in single-bridge mode", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    daemon.setEphemeral(true);

    const claim = await attach(daemon, "thread-7");
    const slots = (daemon as unknown as {
      slotManager: { releaseClosedWindows(nowMs?: number): void };
    }).slotManager;
    slots.releaseClosedWindows(Date.now() + 120_000);

    expect(claim.sharedThreadId).toBe("thread-7");
    expect(env.opened).toEqual([]);
    expect(env.latest().attachThread).toBe("thread-7");
    expect(env.latest().lifecycle).toBe("persistent");
    expect(daemon.getStatus().slots).toHaveLength(1);
    expect(env.exitCodes).toEqual([]);
    expect(daemon.getStatus().mode).toBe("single");
  });

  test("attaching counts as a codex window: refused where multi-CLI mode already has codex", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await launcherSlot(daemon, OTHER_CWD, "codex");
    await launcherSlot(daemon, OTHER_CWD, "pi");

    const claim = await attach(daemon);

    expect(claim.refused).toBe("type_already_open");
    expect(env.created).toHaveLength(2);
  });

  test("attaching next to a single codex window opens a second codex instance", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await launcherSlot(daemon, OTHER_CWD, "codex");

    const claim = await attach(daemon);

    expect(claim.instance).toBe(2);
    expect(env.created).toHaveLength(2);
  });
});

class FakeTelegramTransport {
  readonly texts: { conversationId: string; text: string }[] = [];
  readonly attachments: { conversationId: string; path: string }[] = [];

  async sendText(target: ChannelConversationRef, text: string): Promise<boolean> {
    this.texts.push({ conversationId: target.conversationId, text });
    return true;
  }

  async sendAttachment(target: ChannelConversationRef, attachment: { path: string }): Promise<void> {
    this.attachments.push({ conversationId: target.conversationId, path: attachment.path });
  }

  async beginTyping(): Promise<void> {}
  async endTyping(): Promise<void> {}
  endAllTyping(): void {}
  async stop(): Promise<void> {}
}

describe("Telegram final replies through the daemon", () => {
  test("text and attachments go to the conversation that started the turn", async () => {
    const env = new Env();
    const telegram = new FakeTelegramTransport();
    const daemon = new BridgeDaemon({
      cwd: TEST_CWD,
      authorizedUserId: OPERATOR_ID,
      transport: null,
      channelId: "telegram",
      telegramTransport: telegram as unknown as TelegramTransport,
      deps: env.deps,
    });
    const forward = (adapter: DaemonAdapterKind, conversationId: string, text: string) =>
      daemon.handleDaemonRequest({
        command: "forward_input",
        adapter,
        senderId: OPERATOR_ID,
        conversationId,
        recipientId: conversationId,
        text,
      });
    await forward("codex", "chat-1", "write the report");

    env.runtimeIn(TEST_CWD, "codex").emit(event("final_reply", {
      text: ["Report ready.", "```wechat-attachments", "file /tmp/report.pdf", "```"].join("\n"),
    }));
    // Another conversation talks to another CLI before the reply is delivered.
    await forward("claude", "chat-2", "unrelated question");
    await tick(30);

    expect(telegram.texts.filter((entry) => entry.text.includes("Report ready."))).toEqual([
      {
        conversationId: "chat-1",
        text: withReplyFooter("[codex]\nReport ready.", TEST_CWD, 1, "daemon-parity/codex"),
      },
    ]);
    expect(telegram.attachments).toEqual([{ conversationId: "chat-1", path: "/tmp/report.pdf" }]);
  });
});

describe("help", () => {
  test("/help lists the live emoji routes and the enabled slash commands", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await openWorkspaceSlot(daemon, OTHER_CWD, "codex");
    env.wechat.sent.length = 0;

    await send(daemon, "/help");

    const text = env.texts().at(-1)!;
    expect(text).toContain("Emoji commands:");
    expect(text).toContain("Slash commands:");
  });

  test("/help works before any window is running", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    env.runtimeIn(TEST_CWD, "claude").emit(event("fatal_error", { message: "claude exited" }));
    await tick(20);
    env.wechat.sent.length = 0;

    await send(daemon, "/help");

    // No window is selected, so the single-window command set is listed, not
    // the window picker.
    expect(env.texts().at(-1)).toContain("Slash commands:");
    expect(env.texts().at(-1)).not.toContain("Available windows:");
  });
});

describe("selection without a live window", () => {
  test("a message after the window closed starts that CLI again in its workspace", async () => {
    const env = new Env();
    env.allAlive = false;
    const daemon = env.buildDaemon();
    await launcherSlot(daemon, TEST_CWD, "claude");
    const first = env.runtimeIn(TEST_CWD, "claude");

    windowClosed(first);
    await tick(20);
    expect(daemon.getStatus().slots).toEqual([]);
    env.opened.length = 0;

    await send(daemon, "are you there?");

    // The closed window is reopened instead of asking for /claude, and the
    // message goes into the fresh runtime, not the dead one.
    expect(env.opened.map((entry) => `${entry.cwd}|${entry.adapter}`)).toEqual([`${TEST_CWD}|claude`]);
    expect(env.created).toHaveLength(2);
    expect(env.latest()).not.toBe(first);
    expect(env.latest().inputs.at(-1)).toContain("are you there?");
    expect(env.logs.some((line) => line.startsWith("window_reopened:"))).toBe(true);
  });

  test("a window closing in a workspace that still runs one lists the windows", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await send(daemon, "/codex");
    env.wechat.sent.length = 0;

    env.runtimeIn(TEST_CWD, "codex").emit(event("fatal_error", { message: "codex exited" }));
    await tick(20);

    expect(env.logs.some((line) => line.startsWith("selection_cleared:"))).toBe(true);
    expect(daemon.getStatus().activeAdapter).toBeUndefined();

    env.wechat.sent.length = 0;
    await send(daemon, "are you there?");

    // Another window still runs here, so the message is not sent to a guess:
    // the operator gets the list.
    expect(env.runtimeIn(TEST_CWD, "claude").inputs).toEqual([]);
    expect(env.texts().at(-1)).toContain("Available windows:");
    expect(env.texts().at(-1)).toContain("daemon-parity");
  });

  test("a bare number picks a listed window, and the next message reaches it", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await send(daemon, "/codex");
    env.runtimeIn(TEST_CWD, "codex").emit(event("fatal_error", { message: "codex exited" }));
    await tick(20);

    env.wechat.sent.length = 0;
    await send(daemon, "hello");
    const list = env.texts().at(-1)!;
    expect(list).toContain("Available windows:");

    // The only live window is the claude one, listed as 1.
    await send(daemon, "1");
    expect(env.texts().at(-1)).toBe("Selected daemon-parity/1.");
    expect(env.logs.some((line) => line.startsWith("slot_picked:"))).toBe(true);

    env.wechat.sent.length = 0;
    await send(daemon, "and update the docs");
    expect(env.runtimeIn(TEST_CWD, "claude").inputs.at(-1)).toContain("and update the docs");
  });

  test("/cd into a workspace whose window closed reports it instead of switching", async () => {
    const env = new Env();
    const daemon = env.buildDaemon();
    await send(daemon, "/claude");
    await openWorkspaceSlot(daemon, OTHER_CWD, "codex");
    await send(daemon, "/cd daemon-parity");
    env.runtimeIn(OTHER_CWD, "codex").emit(event("fatal_error", { message: "codex exited" }));
    await tick(20);

    env.wechat.sent.length = 0;
    await send(daemon, "/cd other-app");

    // The workspace is no longer listed, so /cd offers what does exist.
    expect(env.texts().at(-1)).toContain("other-app");
    expect(daemon.getStatus().cwd).toBe(TEST_CWD);
  });
});

describe("per-slot session restore", () => {
  test("a slot saves the session it follows and an explicit restore resumes it", async () => {
    const env = new Env();
    env.allAlive = false;
    const first = env.buildDaemon();
    await launcherSlot(first, OTHER_CWD, "claude");
    const claude = env.runtimeIn(OTHER_CWD, "claude");
    claude.state = { ...claude.state, sharedSessionId: "session-42", transcriptPath: "/tmp/t.jsonl" };
    claude.emit(event("status", { status: "idle" }));
    await tick(20);
    expect(env.sessions.read(OTHER_CWD, "claude")).toEqual({
      sharedSessionId: "session-42",
      transcriptPath: "/tmp/t.jsonl",
    });

    const second = env.buildDaemon();
    await second.handleDaemonRequest({
      command: "ensure_slot",
      adapter: "claude",
      cwd: OTHER_CWD,
      openVisible: false,
      sessionStartMode: "restore",
      boundToWindow: true,
    });
    await second.handleDaemonRequest({
      command: "ensure_slot",
      adapter: "pi",
      cwd: OTHER_CWD,
      openVisible: false,
      sessionStartMode: "new",
      boundToWindow: true,
    });

    expect(env.restoredWith).toEqual([undefined, "session-42", undefined]);
  });
});
