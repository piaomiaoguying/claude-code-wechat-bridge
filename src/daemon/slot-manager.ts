// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import {
  sameSlotSession,
  toSlotSessionRecord,
  type SlotSessionStore,
} from "./slot-session-store.ts";
import { resolveDefaultAdapterCommand } from "../bridge/bridge-adapters.ts";
import { t } from "../i18n/index.ts";
import { getSharedSessionIdFromAdapterState } from "../bridge/bridge-adapters.shared.ts";
import { BridgeController } from "../bridge/bridge-controller.ts";
import type { BridgeAdapter, BridgeSessionStartMode, BridgeEvent } from "../bridge/bridge-types.ts";
import { formatDuration, OutputBatcher, truncatePreview } from "../bridge/bridge-utils.ts";
import { ResumeSessionCoordinator } from "../bridge/bridge-session-resume.ts";
import type { ChannelSendKind } from "../channels/wechat/wechat-forwarding.ts";
import { BRIDGE_LOG_FILE } from "../wechat/channel-config.ts";
import { createRuntimeHost } from "../runtime/create-runtime-host.ts";
import { TurnCoordinator } from "../core/turn-coordinator.ts";
import { invalidateModelSnapshot } from "../bridge/adapter-control.ts";
import type { BridgeChannelId, ChannelConversationRef } from "../core/channel-types.ts";
import {
  clearLocalCompanionEndpoint,
  readLocalCompanionEndpoint,
} from "../companion/local-companion-link.ts";
import { isPidAlive, type DaemonAdapterKind } from "./daemon-link.ts";
import { DAEMON_ADAPTERS, log } from "./daemon-shared.ts";
import { SessionTitles } from "./session-titles.ts";
import { defaultDaemonSessionStartMode, resolveDaemonSessionStartMode } from "./daemon-commands.ts";
import {
  VISIBLE_CLIENT_CONNECT_TIMEOUT_MS,
  type VisibleClientLaunch,
  formatLaunchPreview,
  openVisibleClient,
  closeVisibleClientWindow,
  closeVisibleClientWindowAndWait,
  visibleClientTty,
  type VisibleClientWindowCloseResult,
  shouldRestartDeadCodexVisibleRuntime,
  cleanupVisibleClientLauncher,
  waitForVisibleClientConnection,
  waitForCodexVisibleThread,
} from "./visible-client-launcher.ts";
import {
  NO_BRIDGE_MODE,
  admitWindow,
  modeAfterWindowClosed,
  windowSourceName,
  type BridgeMode,
  type BridgeModeKind,
  type BridgeWindow,
} from "./bridge-mode.ts";
import {
  type ActiveTask,
  type DaemonSlot,
  type EnsureSlotOptions,
  type EnsureSlotResult,
  isSameWorkspace,
  prefixSourceMessage,
  slotName,
  workspaceKeyOf,
  workspaceLabels,
} from "./daemon-slot.ts";

export type SlotManagerHost = {
  cwd: string;
  profile?: string;
  channelId: BridgeChannelId;
  operatorId: string;
  visibleClientConnectTimeoutMs?: number;
  createRuntime: (options: Parameters<typeof createRuntimeHost>[0]) => BridgeAdapter;
  isVisibleClientAlive: (cwd: string, adapter: DaemonAdapterKind, instance?: number) => boolean;
  openVisibleClient: (options: Parameters<typeof openVisibleClient>[0]) => VisibleClientLaunch;
  /** Close the terminal tab/window opened for a slot, by title or tty. */
  closeVisibleClientWindow?: (title: string, tty?: string) => VisibleClientWindowCloseResult;
  queueMessage: (
    senderId: string,
    text: string,
    context?: ChannelSendKind,
    targetOverride?: ChannelConversationRef,
  ) => Promise<boolean>;
  resolveSlotOutputTarget: (slot: DaemonSlot) => ChannelConversationRef;
  onSlotEvent: (slot: DaemonSlot, event: BridgeEvent) => void;
  /** Where slots save the session they follow, for later restores. */
  sessions: SlotSessionStore;
  /** An ephemeral daemon binds every slot to its visible window. */
  isEphemeral: () => boolean;
  /** A restart restore is reconnecting known windows; skip progress chatter. */
  isRestoring?: () => boolean;
  /** Called after a slot left the map (released or dead). */
  onSlotRemoved?: (slot: DaemonSlot) => void;
  /** A new slot moved the bridge up a mode; tell the operator what opened up. */
  onModeUpgraded?: (mode: BridgeModeKind, slot: DaemonSlot) => void;
  /**
   * The selection moved. Every path that changes what the next WeChat message
   * reaches reports here, so the channel can tell the operator where their
   * message will land.
   */
  onSelectionChanged?: (slot: DaemonSlot, previous: DaemonSlot, reason: string) => void;
  daemonLog: (message: string) => void;
};

/** How long a window-bound slot waits for its window to connect. */
const WINDOW_STARTUP_GRACE_MS = 60_000;

function slotKey(cwd: string, adapter: DaemonAdapterKind, instance = 1): string {
  return `${workspaceKeyOf(cwd)}\n${adapter}\n${instance}`;
}

/**
 * Owns the daemon's adapter slots across workspaces, the current workspace
 * and adapter, and per-slot serialization. Slots are keyed by workspace,
 * adapter, and instance number, so the same adapter can run in several
 * project directories (and, later, several times in one directory).
 */
export class SlotManager {
  private readonly slotMap = new Map<string, DaemonSlot>();
  // Per-slot serialization chains for ensureSlot (see ensureSlot comment).
  private readonly slotEnsureChains = new Map<string, Promise<unknown>>();
  private readonly slotInputChains = new Map<string, Promise<unknown>>();
  /** Workspaces that stay listed even without slots (startup, wechat-daemon). */
  private readonly registeredWorkspaces: string[] = [];
  /** Admitted windows whose slot is still being created. */
  private readonly reservedWindows: BridgeWindow[] = [];
  /** How much of the multi-bridge surface is exposed; only moves up. */
  mode: BridgeMode = NO_BRIDGE_MODE;
  /** Titles of the sessions windows follow, for naming them to the operator. */
  private readonly sessionTitles = new SessionTitles();
  private currentCwd: string;
  /** Home workspace: the current one while no window is open. */
  private home: string;
  /** CLI the operator last worked with in each workspace, for reopening. */
  private readonly lastAdapterByWorkspace = new Map<string, DaemonAdapterKind>();
  /** CLI used most recently anywhere; fallback for a workspace with no history. */
  private recentAdapter: DaemonAdapterKind | null = null;
  activeAdapter: DaemonAdapterKind | null = null;
  /** Which numbered window of the active adapter the operator is on. */
  activeInstance = 1;
  private activeAdapterVersion = 0;
  takenOverAdapter?: DaemonAdapterKind;
  private readonly host: SlotManagerHost;

  constructor(host: SlotManagerHost) {
    this.host = host;
    this.currentCwd = host.cwd;
    this.home = host.cwd;
    this.registeredWorkspaces.push(host.cwd);
  }

  /**
   * Current workspace. It is whatever the operator last aimed at — a `/cd`,
   * a launcher, or a window pushing a reply — and a workspace leaving the
   * list never silently moves it: `removeSlot` clears the selection with a
   * log line, and the channel then asks which window to use instead of
   * guessing. Only a daemon that has never selected anything reports `home`.
   */
  get activeCwd(): string {
    return this.currentCwd;
  }

  /** The daemon's startup directory: where remote opens start a new session. */
  get homeCwd(): string {
    return this.home;
  }

  /** Whether the selection still points at a live slot; used by dispatch. */
  hasSelection(): boolean {
    return this.getActiveSlot() !== null;
  }

  allSlots(): DaemonSlot[] {
    return Array.from(this.slotMap.values());
  }

  /**
   * A slot of `adapter` in `cwd`: the given instance, or without one the
   * instance the operator is on there, else the most recently used one.
   */
  getSlot(cwd: string, adapter: DaemonAdapterKind, instance?: number): DaemonSlot | undefined {
    if (instance !== undefined) {
      return this.slotMap.get(slotKey(cwd, adapter, instance));
    }
    const instances = this.instancesOf(cwd, adapter);
    const active = this.activeAdapter === adapter && isSameWorkspace(cwd, this.currentCwd)
      ? instances.find((slot) => slot.instance === this.activeInstance)
      : undefined;
    return active ??
      instances.reduce<DaemonSlot | undefined>(
        (latest, slot) => !latest || slot.activatedAtMs > latest.activatedAtMs ? slot : latest,
        undefined,
      );
  }

  /** Every window the bridge holds or is opening, for mode decisions. */
  windows(): BridgeWindow[] {
    return [
      ...this.allSlots().map(({ cwd, adapter, instance }) => ({ cwd, adapter, instance })),
      ...this.reservedWindows,
    ];
  }

  /** Every instance of `adapter` in `cwd`, lowest number first. */
  instancesOf(cwd: string, adapter: DaemonAdapterKind): DaemonSlot[] {
    return this.slotsIn(cwd).filter((slot) => slot.adapter === adapter);
  }

  /** Slots of one workspace in canonical adapter order, then instance. */
  slotsIn(cwd: string): DaemonSlot[] {
    return this.allSlots()
      .filter((slot) => isSameWorkspace(slot.cwd, cwd))
      .sort((left, right) =>
        DAEMON_ADAPTERS.indexOf(left.adapter) - DAEMON_ADAPTERS.indexOf(right.adapter) ||
        left.instance - right.instance);
  }

  /** `wechat-daemon` started in `cwd`: it becomes the home workspace. */
  setHome(cwd: string): void {
    this.home = cwd;
    this.registerWorkspace(cwd);
  }

  /** Listed workspaces: registered ones first, then any with a live slot. */
  workspaces(): string[] {
    const listed: string[] = [];
    for (const cwd of [...this.registeredWorkspaces, ...this.allSlots().map((slot) => slot.cwd)]) {
      if (!listed.some((existing) => isSameWorkspace(existing, cwd))) {
        listed.push(cwd);
      }
    }
    return listed;
  }

  hasWorkspace(cwd: string): boolean {
    return this.workspaces().some((existing) => isSameWorkspace(existing, cwd));
  }

  registerWorkspace(cwd: string): void {
    if (!this.registeredWorkspaces.some((existing) => isSameWorkspace(existing, cwd))) {
      this.registeredWorkspaces.push(cwd);
    }
  }

  isActiveWorkspace(cwd: string): boolean {
    return isSameWorkspace(cwd, this.activeCwd);
  }

  workspaceLabel(cwd: string): string {
    const listed = this.workspaces();
    const match = listed.find((existing) => isSameWorkspace(existing, cwd));
    return workspaceLabels(match ? listed : [...listed, cwd]).get(match ?? cwd) ?? cwd;
  }

  /**
   * How a slot is named to the operator: `codex`, or `workspace/codex` once
   * the bridge spans several workspaces.
   */
  sourceName(cwd: string, name: string): string {
    return this.mode.kind === "multi_workspace" ? `${this.workspaceLabel(cwd)}/${name}` : name;
  }

  /** Name of one slot for the operator, e.g. `pi-2` or `my-app/codex`. */
  slotSourceName(slot: DaemonSlot): string {
    return windowSourceName(
      this.mode,
      slot,
      this.allSlots(),
      (cwd) => this.workspaceLabel(cwd),
      { singleAdapter: this.usesSingleAdapter() },
    ) ?? slotName(slot);
  }

  /**
   * Prefix slot output with its source, e.g. `[codex]`, `[pi-1]`, or
   * `[my-app/codex]`; a single bridge adds none.
   */
  prefix(slot: DaemonSlot, text: string): string {
    const source = windowSourceName(
      this.mode,
      slot,
      this.allSlots(),
      (cwd) => this.workspaceLabel(cwd),
      { singleAdapter: this.usesSingleAdapter() },
    );
    if (!source) {
      return text;
    }
    const title = this.sessionTitleOf(slot);
    const label = title ? `${source} — ${truncatePreview(title, 40)}` : source;
    return prefixSourceMessage(label, text);
  }

  /** Whether every live window runs the same CLI, so its name adds nothing. */
  private usesSingleAdapter(): boolean {
    const adapters = new Set(this.windows().map((window) => window.adapter));
    return adapters.size <= 1;
  }

  /**
   * Make another listed workspace current. Keeps the same adapter when that
   * workspace runs it, otherwise picks its first running slot. A workspace
   * with no running window clears the selection; the channel then lists the
   * windows instead of sending into nothing.
   */
  switchWorkspace(cwd: string): DaemonSlot | null {
    const target = this.workspaces().find((existing) => isSameWorkspace(existing, cwd)) ?? cwd;
    const sameAdapter = this.activeAdapter ? this.getSlot(target, this.activeAdapter) : undefined;
    const next = sameAdapter ?? this.slotsIn(target)[0] ?? null;
    if (next) {
      this.selectSlot(next, "explicit_switch");
      return next;
    }
    const previousSlot = this.getActiveSlot();
    if (previousSlot) invalidateModelSnapshot(previousSlot.runtime);
    const previousCwd = this.currentCwd;
    this.currentCwd = target;
    this.activeAdapter = null;
    this.activeInstance = 1;
    this.activeAdapterVersion += 1;
    this.host.daemonLog(
      `selection_cleared: reason=explicit_switch cwd=${target} from_cwd=${previousCwd}`
        + ` previous_adapter=${previousSlot?.adapter ?? "(none)"} remaining_slots=${this.allSlots().length}`,
    );
    return null;
  }

  /**
   * Remove a slot whose runtime reported a fatal (terminal) error. The dead
   * runtime would otherwise stay in the slot map forever: every later message
   * would fail against it ("adapter is not running") with no path back to a
   * working adapter short of a manual /reset or daemon restart. After removal,
   * the next switch directive (/codex etc.) rebuilds the adapter from scratch.
   */
  disposeDeadSlot(slot: DaemonSlot): void {
    // A fatal runtime error leaves the operator with a dead window; do not
    // guess a replacement, clear the selection and let the channel list them.
    void this.removeSlot(slot, "dead_slot_disposed", false);
  }

  /** A window-bound slot whose visible window closed. */
  releaseSlot(slot: DaemonSlot): void {
    // Closing a terminal by hand is the same intent as `/close`: stay on a
    // live window instead of leaving the next message to reopen this one.
    void this.removeSlot(slot, "slot_released", true);
  }

  /**
   * `/close`: end one window. The runtime is disposed and the terminal
   * tab/window the daemon opened for it is closed, so neither the CLI process
   * nor a finished terminal tab is left behind. Other windows in the same
   * directory are untouched.
   *
   * Returns whether the terminal tab/window itself is gone. A tab that
   * already closed with its client counts as gone; `busy` and `unsupported`
   * say the tab survived and why.
   */
  async closeSlot(slot: DaemonSlot): Promise<VisibleClientWindowCloseResult> {
    const title = this.visibleWindowTitle(slot);
    // Read the companion's pid and tty before dispose clears the endpoint:
    // a restored launcher window does not carry the daemon's title, so the
    // tty is the only exact match once the CLI has overwritten it.
    const companionPid = readLocalCompanionEndpoint(slot.cwd, {
      adapter: slot.adapter,
      instance: slot.instance,
    })?.companionPid;
    const tty = visibleClientTty(companionPid);
    this.host.daemonLog(
      `slot_close: adapter=${slot.adapter} instance=${slot.instance} cwd=${slot.cwd} pid=${companionPid ?? "unknown"} tty=${tty ?? "unknown"}`,
    );
    await this.removeSlot(slot, "slot_closed", true);
    const result = await closeVisibleClientWindowAndWait(
      { title, tty, companionPid },
      {
        closeTab: this.host.closeVisibleClientWindow ?? closeVisibleClientWindow,
        log: (message) => this.host.daemonLog(message),
      },
    );
    this.host.daemonLog(
      `slot_window_closed: title=${truncatePreview(title)} tty=${tty ?? "unknown"} closed=${result.closed} outcome=${result.outcome}`,
    );
    return result;
  }

  /**
   * The remaining window the operator used most recently. Used after the
   * selected window goes away — `/close` or closing its terminal by hand —
   * so the next message does not reopen the workspace that just closed. A
   * fatal runtime error still clears the selection (see `disposeDeadSlot`).
   */
  private selectMostRecentSlot(reason: string): boolean {
    // `>=` keeps the later slot on a timestamp tie, which happens when
    // several windows were opened within the same millisecond.
    const latest = this.allSlots().reduce<DaemonSlot | null>(
      (best, slot) => (!best || slot.activatedAtMs >= best.activatedAtMs ? slot : best),
      null,
    );
    return latest ? this.selectSlot(latest, reason) : false;
  }

  /** Title the daemon gives the visible window it opens for this slot. */
  visibleWindowTitle(slot: DaemonSlot): string {
    return `${this.host.channelId}-${slotName(slot)} · ${this.workspaceLabel(slot.cwd)}`;
  }

  private removeSlot(
    slot: DaemonSlot,
    event: string,
    selectFallback: boolean,
  ): Promise<void> {
    const key = slotKey(slot.cwd, slot.adapter, slot.instance);
    if (this.slotMap.get(key) !== slot) {
      return Promise.resolve(); // Already replaced by a newer ensureSlot run.
    }
    this.slotMap.delete(key);
    const wasSelected =
      this.activeAdapter === slot.adapter &&
      this.activeInstance === slot.instance &&
      isSameWorkspace(slot.cwd, this.currentCwd);
    if (wasSelected) {
      this.activeAdapter = null;
    }
    this.host.daemonLog(`${event}: adapter=${slot.adapter} instance=${slot.instance} cwd=${slot.cwd}`);
    if (wasSelected) {
      // The selected window is gone. Keep the workspace as the operator left
      // it and report the cleared selection before any fallback moves it.
      this.host.daemonLog(
        `selection_cleared: reason=${event} adapter=${slot.adapter} instance=${slot.instance} cwd=${slot.cwd} remaining_slots=${this.allSlots().length}`,
      );
    }
    const mode = modeAfterWindowClosed(this.mode, this.windows().length, !this.host.isEphemeral());
    if (mode !== this.mode) {
      // A resident daemon left without windows starts over from its home.
      this.host.daemonLog(`bridge_mode_reset: from=${this.mode.kind}`);
      this.mode = mode;
      this.currentCwd = this.home;
      this.activeAdapter = null;
    }
    // Stay on a live window instead of leaving the next message to reopen the
    // one that just closed. Fatal runtime errors opt out: there the operator
    // should choose, since the replacement may be unhealthy too.
    if (wasSelected && selectFallback && this.selectMostRecentSlot("auto_after_close")) {
      this.host.daemonLog("selection_restored: reason=auto_after_close");
    }
    this.host.onSlotRemoved?.(slot);
    return (async () => {
      try {
        await slot.runtime.dispose();
      } catch {
        // Best effort: the runtime already stopped or is stopping.
      }
      slot.controller.clearLocalClientEndpoint();
    })();
  }

  /**
   * Make `slot` the current one without touching the bridge mode, right
   * after it pushed a message to the chat. The reply the operator sends next
   * answers what they just read, so it must land in this window instead of
   * wherever the current selection happened to be. The move is per window,
   * not per workspace: a push from a second instance in the same directory
   * moves the selection to that instance too. A single-window bridge has
   * nothing to move, and `selectSlot` reports that itself.
   */
  followPushedSlot(slot: DaemonSlot): boolean {
    if (this.slotMap.get(slotKey(slot.cwd, slot.adapter, slot.instance)) !== slot) {
      return false; // The slot was released while its message was being sent.
    }
    const previous = this.getActiveSlot();
    const previousCwd = this.currentCwd;
    if (!this.selectSlot(slot, "pushed_reply")) {
      return false;
    }
    this.host.daemonLog(
      `selection_followed: cwd=${slot.cwd} adapter=${slot.adapter} instance=${slot.instance}`
        + ` from_cwd=${previousCwd} previous_adapter=${previous?.adapter ?? "(none)"}`
        + ` previous_instance=${previous?.instance ?? "(none)"}`,
    );
    return true;
  }

  restoreActiveAdapterAfterRejectedInput(
    adapter: DaemonAdapterKind,
    activationVersion: number,
    previousActiveAdapter: DaemonAdapterKind | null,
    previousActiveCwd: string = this.currentCwd,
    previousActiveInstance = 1,
  ): void {
    if (this.activeAdapter === adapter && this.activeAdapterVersion === activationVersion) {
      this.activeAdapter = previousActiveAdapter;
      this.activeInstance = previousActiveInstance;
      this.currentCwd = previousActiveCwd;
      this.activeAdapterVersion += 1;
    }
  }

  serializeSlotInput<T>(slot: DaemonSlot, task: () => Promise<T>): Promise<T> {
    const key = slotKey(slot.cwd, slot.adapter, slot.instance);
    const tail = this.slotInputChains.get(key) ?? Promise.resolve();
    const run = tail.then(task, task);
    this.slotInputChains.set(key, run.then(() => undefined, () => undefined));
    return run;
  }

  async ensureSlot(
    adapter: DaemonAdapterKind,
    options: EnsureSlotOptions = {},
  ): Promise<EnsureSlotResult> {
    // Serialize ensureSlot runs per workspace and adapter. The IPC handler, the WeChat poll
    // loop, and startup can all call this concurrently; without serialization
    // two callers would both observe an empty slot map, create two runtimes,
    // and the second slots.set would orphan the first (duplicate PTY child,
    // double visible client, endpoint files overwriting each other).
    const cwd = options.cwd ?? this.activeCwd;
    let instance = options.instance ??
      (options.newInstance ? undefined : this.getSlot(cwd, adapter)?.instance);
    let reservation: BridgeWindow | undefined;
    let upgradedTo: BridgeModeKind | undefined;
    if (instance === undefined) {
      // A new window: the bridge mode decides whether it may join. Admission
      // is synchronous, so concurrent requests see each other's reservation.
      const admission = admitWindow(this.mode, this.windows(), { cwd, adapter });
      if (!admission.admitted) {
        this.host.daemonLog(`window_refused: adapter=${adapter} cwd=${cwd} mode=${this.mode.kind} reason=${admission.reason}`);
        return this.refusedResult(adapter, cwd, admission.reason);
      }
      if (admission.upgradedTo) {
        this.host.daemonLog(`bridge_mode_upgraded: from=${this.mode.kind} to=${admission.upgradedTo} adapter=${adapter} cwd=${cwd}`);
        upgradedTo = admission.upgradedTo;
      }
      this.mode = admission.mode;
      instance = admission.instance;
      reservation = { cwd, adapter, instance };
      this.reservedWindows.push(reservation);
    }
    const slotInstance = instance;
    const key = slotKey(cwd, adapter, slotInstance);
    const tail = this.slotEnsureChains.get(key) ?? Promise.resolve();
    const run = tail.then(
      () => this.runEnsureSlot(adapter, cwd, slotInstance, options),
      // A rejected predecessor must not block this run — start fresh either way.
      () => this.runEnsureSlot(adapter, cwd, slotInstance, options),
    );
    this.slotEnsureChains.set(
      key,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    if (!reservation) {
      return run;
    }
    const reserved = reservation;
    try {
      const result = await run;
      const slot = this.getSlot(cwd, adapter, slotInstance);
      if (upgradedTo && slot) {
        this.host.onModeUpgraded?.(upgradedTo, slot);
      }
      return upgradedTo ? { ...result, upgradedTo } : result;
    } finally {
      this.reservedWindows.splice(this.reservedWindows.indexOf(reserved), 1);
      if (!this.getSlot(cwd, adapter, slotInstance)) {
        // The window never got a slot; a resident daemon left empty starts over.
        this.mode = modeAfterWindowClosed(this.mode, this.windows().length, !this.host.isEphemeral());
      }
    }
  }

  private refusedResult(
    adapter: DaemonAdapterKind,
    cwd: string,
    refused: NonNullable<EnsureSlotResult["refused"]>,
  ): EnsureSlotResult {
    return {
      activeAdapter: adapter,
      cwd,
      instance: 0,
      created: false,
      openedVisible: false,
      visibleConnected: false,
      visibleReady: false,
      activated: false,
      activationVersion: this.activeAdapterVersion,
      previousActiveAdapter: this.activeAdapter ?? undefined,
      previousActiveInstance: this.activeInstance,
      previousActiveCwd: this.activeCwd,
      refused,
    };
  }

  private async runEnsureSlot(
    adapter: DaemonAdapterKind,
    cwd: string,
    instance: number,
    options: EnsureSlotOptions = {},
  ): Promise<EnsureSlotResult> {
    const previousActiveAdapter = this.activeAdapter ?? undefined;
    const previousActiveInstance = this.activeInstance;
    const previousActiveCwd = this.activeCwd;
    let slot = this.getSlot(cwd, adapter, instance);
    let created = false;
    if (!slot) {
      const takenOver = adapter === this.takenOverAdapter && isSameWorkspace(cwd, this.home);
      const createSessionStartMode =
        options.sessionStartMode ??
        (takenOver ? "restore" : defaultDaemonSessionStartMode(adapter));
      if (takenOver) {
        this.takenOverAdapter = undefined;
      }
      slot = await this.createSlot(adapter, cwd, instance, {
        profile: options.profile ?? this.host.profile,
        sessionStartMode: options.codexAttach ? "new" : createSessionStartMode,
        // A slot that opens or reuses a visible window follows that window, no
        // matter who asked for it: the daemon's own remote opens included.
        // Only a Codex attach and a `--no-open` slot live without a window.
        boundToWindow: !options.codexAttach && (
          options.boundToWindow === true ||
          options.openVisible !== false ||
          this.host.isEphemeral()
        ),
        codexAttach: options.codexAttach,
      });
      this.slotMap.set(slotKey(cwd, adapter, instance), slot);
      created = true;
    }
    this.rememberAdapter(cwd, adapter);

    let openedVisible = false;
    const visibleEndpointBeforeProbe = readLocalCompanionEndpoint(cwd, {
      adapter,
      instance,
    });
    const hadVisibleClient = Boolean(
      visibleEndpointBeforeProbe?.companionPid ||
        visibleEndpointBeforeProbe?.companionConnectedAt ||
        visibleEndpointBeforeProbe?.sharedThreadId ||
        visibleEndpointBeforeProbe?.sharedSessionId,
    );
    let visibleConnected = this.host.isVisibleClientAlive(cwd, adapter, instance);
    if (!visibleConnected && created && options.awaitCompanion === true) {
      // A restart keeps the old companion alive for its reconnect grace. Its
      // window is still open and it is about to connect to this fresh slot;
      // wait so the slot adopts that window instead of opening a duplicate.
      const reconnected = await this.waitForCompanionConnection(cwd, adapter, instance);
      if (reconnected) {
        visibleConnected = this.host.isVisibleClientAlive(cwd, adapter, instance);
        this.host.daemonLog(
          `surviving_companion_reconnected: adapter=${adapter} cwd=${cwd} instance=${instance}`,
        );
      }
    }
    if (
      shouldRestartDeadCodexVisibleRuntime({
        adapter,
        slotCreated: created,
        hadVisibleClient,
        visibleConnected,
      })
    ) {
      await this.startFreshSlotSession(slot);
      this.host.daemonLog(
        `dead_visible_codex_runtime_restarted: cwd=${cwd}`,
      );
    }
    const sharedSessionBeforeVisible = getSharedSessionIdFromAdapterState(
      slot.runtime.getState(),
    );
    const sessionStartMode = resolveDaemonSessionStartMode({
      adapter,
      explicitSessionStartMode: options.sessionStartMode,
      slotCreated: created,
      visibleConnected,
      sharedSessionId: getSharedSessionIdFromAdapterState(slot.runtime.getState()),
      reuseExistingVisible: options.reuseExistingVisible !== false,
    });
    if (
      !created &&
      (options.reuseExistingVisible === false ||
        options.sessionStartMode === "new") &&
      sessionStartMode === "new" &&
      (adapter === "claude" || adapter === "opencode" || adapter === "pi") &&
      visibleConnected
    ) {
      await this.startFreshSlotSession(slot);
      this.host.daemonLog(`fresh_session_started: adapter=${adapter} source=start_command`);
    }

    if (options.openVisible !== false && !visibleConnected) {
      const visibleClientTimeoutMs =
        this.host.visibleClientConnectTimeoutMs ?? VISIBLE_CLIENT_CONNECT_TIMEOUT_MS;
      slot.controller.syncLocalClientEndpoint();
      const source = this.slotDisplayName(slot);
      if (!this.host.isRestoring?.()) {
        void this.host.queueMessage(this.host.operatorId, t("daemon.opening", { source }));
      }
      const launch = this.host.openVisibleClient({
        adapter,
        cwd,
        instance,
        title: this.visibleWindowTitle(slot),
        // A freshly prepared blank thread is semantically a new session, but
        // the visible client must resume its id from the endpoint instead of
        // creating a second thread of its own.
        sessionStartMode,
        cliArgs: options.cliArgs,
        channelId: this.host.channelId,
        onError: (error) => {
          this.host.daemonLog(
            `visible_client_open_error: adapter=${adapter} error=${truncatePreview(error.message, 400)}`,
          );
        },
      });
      openedVisible = true;
      this.host.daemonLog(
        `visible_client_open_attempt: adapter=${adapter} cwd=${cwd} pid=${launch.pid ?? "unknown"} command=${truncatePreview(formatLaunchPreview(launch), 400)}`,
      );
      visibleConnected = await waitForVisibleClientConnection({
        cwd,
        adapter,
        instance,
        timeoutMs: this.host.visibleClientConnectTimeoutMs,
      }, {
        isAlive: (cwd, adapter, instance) => this.host.isVisibleClientAlive(cwd, adapter, instance),
      });
      if (visibleConnected) {
        this.host.daemonLog(`visible_client_connected: adapter=${adapter} cwd=${cwd}`);
      } else {
        log(
          `${adapter} visible CLI did not connect within ${formatDuration(visibleClientTimeoutMs)}. Check ${BRIDGE_LOG_FILE}.`,
        );
        const cleanedLauncher = cleanupVisibleClientLauncher(launch);
        this.host.daemonLog(
          `visible_client_connect_timeout: adapter=${adapter} cwd=${cwd} timeout_ms=${visibleClientTimeoutMs} cleaned_launcher=${cleanedLauncher}`,
        );
      }
    }

    let visibleReady = visibleConnected;
    if (adapter === "codex" && visibleConnected && !sharedSessionBeforeVisible) {
      const visibleThreadId = await waitForCodexVisibleThread({
        getThreadId: () => {
          const state = slot.runtime.getState();
          if (state.lastThreadSwitchSource !== "local") {
            return undefined;
          }
          return state.sharedThreadId ?? state.sharedSessionId;
        },
      });
      visibleReady = Boolean(visibleThreadId);
      if (visibleThreadId) {
        this.host.daemonLog(
          `visible_codex_thread_ready: thread=${visibleThreadId} cwd=${cwd}`,
        );
      } else {
        this.host.daemonLog(
          `visible_codex_thread_timeout: cwd=${cwd} timeout_ms=${VISIBLE_CLIENT_CONNECT_TIMEOUT_MS}`,
        );
      }
    }

    const activated = options.openVisible === false || (visibleConnected && visibleReady);
    if (activated && options.activate !== false) {
      this.selectSlot(slot, options.selectionReason ?? "ensure_slot");
    }

    this.host.daemonLog(
      `switch_adapter: adapter=${adapter} instance=${instance} created=${created} opened_visible=${openedVisible} visible_connected=${visibleConnected} visible_ready=${visibleReady} activated=${activated} activate_requested=${options.activate !== false} selection_reason=${options.selectionReason ?? "ensure_slot"} previous_active=${previousActiveAdapter ?? "(none)"} cwd=${cwd} session_start_mode=${sessionStartMode}`,
    );
    return {
      activeAdapter: adapter,
      cwd,
      instance,
      created,
      openedVisible,
      visibleConnected,
      visibleReady,
      activated,
      activationVersion: this.activeAdapterVersion,
      previousActiveAdapter,
      previousActiveInstance,
      previousActiveCwd,
      ...(slot.runtime.getState().sharedThreadId
        ? { sharedThreadId: slot.runtime.getState().sharedThreadId }
        : {}),
    };
  }

  /**
   * The new daemon writes a fresh companion endpoint; a companion that stayed
   * alive across the restart re-reads it and reconnects. Give it a moment so
   * the slot reuses that window instead of opening another one.
   */
  private async waitForCompanionConnection(
    cwd: string,
    adapter: DaemonAdapterKind,
    instance: number,
    timeoutMs = 10_000,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const endpoint = readLocalCompanionEndpoint(cwd, { adapter, instance });
      if (endpoint?.companionPid && isPidAlive(endpoint.companionPid)) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return false;
  }

  private async createSlot(
    adapter: DaemonAdapterKind,
    cwd: string,
    instance: number,
    options: {
      profile?: string;
      sessionStartMode?: BridgeSessionStartMode;
      boundToWindow: boolean;
      codexAttach?: { threadId?: string };
    },
  ): Promise<DaemonSlot> {
    clearLocalCompanionEndpoint(cwd, undefined, { adapter, instance });
    // An explicit restore resumes the session this slot followed last time.
    const restored = options.sessionStartMode === "restore"
      ? this.host.sessions.read(cwd, adapter, instance)
      : null;
    if (restored?.sharedSessionId) {
      this.host.daemonLog(`slot_session_restore: adapter=${adapter} cwd=${cwd} session=${restored.sharedSessionId}`);
    }
    const runtime = this.host.createRuntime({
      kind: adapter,
      command: resolveDefaultAdapterCommand(adapter),
      cwd,
      profile: options.profile,
      // A window-bound slot asks to stop when its visible client closes.
      lifecycle: options.boundToWindow ? "companion_bound" : "persistent",
      sessionStartMode: options.sessionStartMode,
      initialSharedSessionId: restored?.sharedSessionId,
      initialResumeConversationId: restored?.resumeConversationId,
      initialTranscriptPath: restored?.transcriptPath,
      ...(options.codexAttach
        ? { codexAttachDaemon: true, codexAttachThreadId: options.codexAttach.threadId }
        : {}),
      companionLaunchMode: "daemon_auto",
      ...(instance > 1 ? { slotInstance: instance } : {}),
    });
    const controller = new BridgeController(runtime, cwd, instance);
    const slot: DaemonSlot = {
      adapter,
      cwd,
      instance,
      boundToWindow: options.boundToWindow,
      attached: Boolean(options.codexAttach),
      createdAtMs: Date.now(),
      activatedAtMs: 0,
      runtime,
      controller,
      outputBatcher: new OutputBatcher(async (text) => {
        // Any output the operator sees is the last message they received;
        // the next chat message belongs to the window that produced it.
        this.followPushedSlot(slot);
        await this.host.queueMessage(
          this.host.operatorId,
          this.prefix(slot, text),
          "message",
          this.host.resolveSlotOutputTarget(slot),
        );
      }),
      pendingConfirmations: [],
      autoApprovals: {},
      pendingUserInput: null,
      resumeCoordinator: new ResumeSessionCoordinator({
        adapter,
        runtime,
      }),
      turns: new TurnCoordinator<ActiveTask>({
        restoreLastConversationOnFailure: true,
      }),
      lastOutputAt: 0,
      lastFinalReplyAtMs: 0,
      pendingLocalInputs: [],
      eventForwardChain: Promise.resolve(),
      deferredInputs: [],
      drainingDeferredInputs: false,
    };

    runtime.setEventSink((event) => {
      this.host.onSlotEvent(slot, event);
    });
    await runtime.start();
    controller.syncLocalClientEndpoint();
    this.host.daemonLog(
      `slot_started: adapter=${adapter} instance=${instance} command=${resolveDefaultAdapterCommand(adapter)} cwd=${cwd} session_start_mode=${options.sessionStartMode ?? "restore"}`,
    );
    return slot;
  }

  async startFreshSlotSession(slot: DaemonSlot): Promise<void> {
    await slot.outputBatcher.flushNow();
    slot.outputBatcher.clear();
    slot.pendingConfirmations = [];
    slot.pendingUserInput = null;
    slot.knownThreadId = undefined;
    slot.turns.complete();

    if (slot.adapter === "codex" || slot.adapter === "claude") {
      await slot.runtime.reset();
    } else if (slot.adapter === "opencode" || slot.adapter === "pi") {
      if (!slot.runtime.createSession) {
        throw new Error(t("bridge.newSession.unavailable", { adapter: slot.adapter }));
      }
      await slot.runtime.createSession();
    }

    slot.controller.syncLocalClientEndpoint();
  }

  getActiveSlot(): DaemonSlot | null {
    if (!this.activeAdapter) {
      return null;
    }
    return this.getSlot(this.currentCwd, this.activeAdapter, this.activeInstance) ?? null;
  }

  /**
   * Every live slot with the label and index the operator can address, in a
   * stable order. Used when the selection is empty, so the channel can offer
   * the windows instead of picking one, and by `/cd` to list them flat.
   */
  selectableSlots(): Array<{ index: number; slot: DaemonSlot; label: string }> {
    const listed = this.workspaces();
    return listed.flatMap((cwd) => this.slotsIn(cwd)).map((slot, index) => ({
      index: index + 1,
      slot,
      label: this.windowLocation(slot),
    }));
  }

  /** Whether `slot` is the window the next message would reach. */
  isCurrentSlot(slot: DaemonSlot): boolean {
    return this.getActiveSlot() === slot;
  }

  /** `directory/window`, how one window is named in lists and switch replies. */
  windowLabel(slot: DaemonSlot): string {
    const workspace = this.workspaceLabel(slot.cwd);
    if (!this.usesSingleAdapter()) {
      return `${workspace}/${slotName(slot)}`;
    }
    // One CLI in use: the directory is the name, unless that directory runs
    // several instances, which are told apart by their number.
    const instances = this.instancesOf(slot.cwd, slot.adapter);
    return instances.length > 1 ? `${workspace}/${slot.instance}` : workspace;
  }

  /**
   * Title the slot's session has in its CLI's own resume picker, when it is
   * already known. Never reads the CLI itself: call `refreshSessionTitles`
   * first, so listing windows stays instant.
   */
  sessionTitleOf(slot: DaemonSlot): string | undefined {
    const state = slot.runtime.getState();
    const sessionId = getSharedSessionIdFromAdapterState(state);
    // A restored window reports its title before the resume list lookup is
    // ready; the adapter keeps that title in its state as a fallback.
    return (sessionId ? this.sessionTitles.get(sessionId) : undefined) ?? state.sessionTitle;
  }

  /**
   * `directory/window · session title` for operator-facing window messages.
   * Falls back to the window label when the CLI has not reported a title.
   */
  slotDisplayName(slot: DaemonSlot): string {
    const label = this.windowLocation(slot);
    const title = this.sessionTitleOf(slot);
    return title ? `${label} — ${truncatePreview(title, 48)}` : label;
  }

  /**
   * `directory/instance` naming for lists, reply footers, and window
   * messages. Several adapters in one directory would collide on the instance
   * number, so those keep the adapter name instead.
   */
  windowLocation(slot: DaemonSlot): string {
    const workspace = this.workspaceLabel(slot.cwd);
    const adapters = new Set(this.slotsIn(slot.cwd).map((candidate) => candidate.adapter));
    return adapters.size > 1
      ? `${workspace}/${slotName(slot)}`
      : `${workspace}/${slot.instance}`;
  }

  /**
   * Read the titles of the sessions the windows follow, from the same
   * per-adapter session lists `/resume` shows. A CLI that is busy, gone, or
   * slow simply leaves its title out; the window keeps its number and path.
   * Bounded by `timeoutMs` so a chat reply never waits on a CLI.
   */
  async refreshSessionTitles(timeoutMs = 1500, retryMissing = false): Promise<boolean> {
    const pending = this.allSlots().filter((slot) => {
      const state = slot.runtime.getState();
      // A restored window whose companion has not connected yet cannot answer
      // the resume list. Asking anyway only floods the log and the chat with
      // "companion is not connected" until the window is released.
      if (state.status === "starting") {
        return false;
      }
      const sessionId = getSharedSessionIdFromAdapterState(state);
      if (!sessionId) {
        return false;
      }
      return retryMissing
        ? !this.sessionTitleOf(slot)
        : this.sessionTitles.needsLookup(sessionId);
    });
    if (pending.length === 0) {
      return false;
    }
    this.host.daemonLog(`session_titles_refresh: slots=${pending.length}`);
    let failed = false;
    const lookups = pending.map(async (slot) => {
      const sessionId = getSharedSessionIdFromAdapterState(slot.runtime.getState());
      if (!sessionId) {
        return;
      }
      try {
        const candidates = await slot.runtime.listResumeSessions(30);
        const match = candidates.find((candidate) => candidate.sessionId === sessionId);
        this.sessionTitles.remember(sessionId, match?.title);
      } catch (error) {
        failed = true;
        this.sessionTitles.remember(sessionId);
        this.host.daemonLog(
          `session_title_failed: adapter=${slot.adapter} instance=${slot.instance}`
            + ` error=${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(lookups),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    if (timer) {
      clearTimeout(timer);
    }
    return failed;
  }

  /**
   * Refresh titles and retry briefly while a companion is still reconnecting.
   * A window restored after a daemon restart reports no session title until
   * its CLI answers the resume list, and the announcement that follows would
   * otherwise name it by path only.
   */
  async refreshSessionTitlesUntilAvailable(timeoutMs = 3_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const failed = await this.refreshSessionTitles(1_500, true);
      // Only a lookup that actually failed is worth retrying: a CLI that
      // simply reports no title must not delay every `/cd`.
      if (!failed || !this.hasMissingSessionTitle() || Date.now() >= deadline) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }

  /**
   * The restart summary is sent once, right after the last window connected;
   * a restored CLI can still be publishing its resume list at that moment.
   * Retry missing titles (not only failed lookups) until every window names
   * its session, bounded so a title-less session cannot stall the summary.
   */
  async refreshSessionTitlesForAnnouncement(timeoutMs = 6_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await this.refreshSessionTitles(1_500, true);
      // Unlike the `/cd` path, a window that is still starting counts as
      // missing: the summary must wait for the session it just restored.
      if (!this.hasUnannouncedSessionTitle() || Date.now() >= deadline) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  /** A window with a session but no title, including one still starting. */
  private hasUnannouncedSessionTitle(): boolean {
    return this.allSlots().some((slot) => {
      const state = slot.runtime.getState();
      const sessionId = getSharedSessionIdFromAdapterState(state);
      return Boolean(sessionId) && !this.sessionTitleOf(slot);
    });
  }

  /** Whether a window follows a session whose title has not been read yet. */
  private hasMissingSessionTitle(): boolean {
    return this.allSlots().some((slot) => {
      const state = slot.runtime.getState();
      if (state.status === "starting") {
        return false;
      }
      const sessionId = getSharedSessionIdFromAdapterState(state);
      return Boolean(sessionId) && !this.sessionTitleOf(slot);
    });
  }

  /** Remember the CLI the operator works with in a workspace. */
  private rememberAdapter(cwd: string, adapter: DaemonAdapterKind): void {
    this.lastAdapterByWorkspace.set(workspaceKeyOf(cwd), adapter);
    this.recentAdapter = adapter;
  }

  /**
   * The CLI to start when a message arrives in a workspace with no running
   * window: the one the operator last used there, else the one used most
   * recently anywhere. `null` when this daemon never opened a window, so the
   * channel has nothing to guess with.
   */
  reopenAdapter(cwd: string): DaemonAdapterKind | null {
    return this.lastAdapterByWorkspace.get(workspaceKeyOf(cwd)) ?? this.recentAdapter;
  }

  /** Make `slot` current and report what changed, for the operator-facing log. */
  selectSlot(slot: DaemonSlot, reason: string): boolean {
    this.rememberAdapter(slot.cwd, slot.adapter);
    if (
      this.activeAdapter === slot.adapter &&
      this.activeInstance === slot.instance &&
      isSameWorkspace(slot.cwd, this.currentCwd)
    ) {
      return false;
    }
    const previous = this.getActiveSlot();
    if (previous && previous !== slot) invalidateModelSnapshot(previous.runtime);
    const previousCwd = this.currentCwd;
    this.currentCwd = slot.cwd;
    this.activeAdapter = slot.adapter;
    this.activeInstance = slot.instance;
    slot.activatedAtMs = Date.now();
    this.activeAdapterVersion += 1;
    this.host.daemonLog(
      `selection_changed: reason=${reason} cwd=${slot.cwd} adapter=${slot.adapter} instance=${slot.instance}`
        + ` from_cwd=${previousCwd} previous_adapter=${previous?.adapter ?? "(none)"}`
        + ` previous_instance=${previous?.instance ?? "(none)"}`,
    );
    // A first selection has nothing to compare against; only a move between
    // live windows is news the operator has to be told about.
    if (previous) {
      this.host.onSelectionChanged?.(slot, previous, reason);
    }
    return true;
  }

  /**
   * Release window-bound slots whose window is gone. Adapters do not all
   * report a closed window (Codex keeps its app-server in the daemon), so the
   * daemon checks the companion itself: a window seen once and then missing
   * on two checks in a row, or never seen within the startup grace, ends the
   * slot.
   */
  releaseClosedWindows(nowMs = Date.now()): void {
    for (const slot of this.allSlots()) {
      if (!slot.boundToWindow) {
        continue;
      }
      if (this.host.isVisibleClientAlive(slot.cwd, slot.adapter, slot.instance)) {
        slot.windowSeen = true;
        slot.windowMissingChecks = 0;
        continue;
      }
      if (!slot.windowSeen) {
        if (nowMs - slot.createdAtMs >= WINDOW_STARTUP_GRACE_MS) {
          this.host.daemonLog(`window_never_connected: adapter=${slot.adapter} cwd=${slot.cwd}`);
          this.releaseSlot(slot);
        }
        continue;
      }
      slot.windowMissingChecks = (slot.windowMissingChecks ?? 0) + 1;
      if (slot.windowMissingChecks >= 2) {
        this.releaseSlot(slot);
      }
    }
  }

  /** Save the session a slot follows whenever it changes. */
  syncSession(slot: DaemonSlot): void {
    const record = toSlotSessionRecord(slot.runtime.getState());
    if (!record.sharedSessionId || sameSlotSession(slot.savedSession ?? null, record)) {
      return;
    }
    try {
      this.host.sessions.write(slot.cwd, slot.adapter, record, slot.instance);
      slot.savedSession = record;
    } catch (error) {
      this.host.daemonLog(`slot_session_save_failed: adapter=${slot.adapter} error=${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Remove every slot (shutdown); returns the removed slots. */
  clear(): DaemonSlot[] {
    const removed = this.allSlots();
    this.slotMap.clear();
    return removed;
  }
}
