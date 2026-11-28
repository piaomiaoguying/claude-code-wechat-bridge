#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
//
// Wait for the restarted daemon, restore every window in the plan, then make
// the window the operator was chatting in current again. Windows are grouped
// by workspace and adapter, and every numbered instance in a group is restored
// in order — three instances in one directory must come back as three windows,
// not as one.
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const dataDir = process.env.CLI_BRIDGE_DATA_DIR?.trim()
  || path.join(os.homedir(), ".cli-bridge");
const endpointPath = path.join(dataDir, "daemon-endpoint.json");
const planPath = path.join(dataDir, "restart-plan.json");
const restartLockPath = path.join(dataDir, "daemon-restarting.json");
const logPath = "/tmp/restore-restart-plan.log";
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Launchers must stop waiting as soon as this helper is done, on any exit.
process.on("exit", () => {
  try {
    fs.rmSync(restartLockPath, { force: true });
  } catch {
    // Best effort.
  }
});

/** PID launchd reports for the resident service; null when it is not loaded. */
function launchdServicePid() {
  try {
    const output = execFileSync("launchctl", ["list", "com.cli-bridge.wechat-daemon"], {
      encoding: "utf8",
    });
    const match = /"PID"\s*=\s*(\d+)/.exec(output);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function log(message) {
  try {
    fs.appendFileSync(logPath, `${new Date().toISOString()} ${message}\n`);
  } catch {
    // Best effort.
  }
}

function readEndpoint() {
  try {
    return JSON.parse(fs.readFileSync(endpointPath, "utf8"));
  } catch {
    return null;
  }
}

function request(endpoint, payload, timeoutMs = 30_000) {
  return new Promise((resolve) => {
    const id = crypto.randomUUID();
    const socket = net.connect({ host: "127.0.0.1", port: endpoint.port });
    let buffer = "";
    let settled = false;
    const finish = (response) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(response);
    };
    socket.setEncoding("utf8");
    socket.once("connect", () => {
      socket.write(`${JSON.stringify({ id, token: endpoint.token, payload })}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      while (true) {
        const index = buffer.indexOf("\n");
        if (index < 0) return;
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        try {
          const frame = JSON.parse(line);
          if (frame.id === id) finish(frame.response);
        } catch {
          // Ignore malformed frames.
        }
      }
    });
    socket.once("error", () => finish({ ok: false, error: "daemon unreachable" }));
    setTimeout(() => finish({ ok: false, error: "daemon timeout" }), timeoutMs);
  });
}

function samePath(left, right) {
  return path.resolve(left) === path.resolve(right);
}

function shellQuotePosix(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function resolveWechatClaude() {
  const candidates = [];
  try {
    candidates.push(execFileSync("which", ["wechat-claude"], { encoding: "utf8" }).trim());
  } catch {
    // Not on PATH for this process; fall through to the usual install path.
  }
  candidates.push(path.join(os.homedir(), ".npm-global", "bin", "wechat-claude"));
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) ?? "wechat-claude";
}

const wechatClaude = resolveWechatClaude();

function openInTrae(cwd) {
  const command = `cd ${shellQuotePosix(cwd)} && ${shellQuotePosix(wechatClaude)} --session-start-mode restore`;
  const script = `
tell application "Trae CN" to activate
delay 1.5
tell application "System Events"
  -- A new terminal: the panel may still be focused on the CLI a previous
  -- restore just opened, and pasting there would type into its prompt.
  keystroke "\`" using {control down, shift down}
  delay 1.5
  set the clipboard to ${JSON.stringify(command)}
  keystroke "v" using command down
  delay 0.5
  key code 36
end tell
`;
  log(`openInTrae: ${cwd}`);
  try {
    execFileSync("osascript", ["-e", script], { stdio: "pipe" });
    log(`openInTrae ok: ${cwd}`);
  } catch (error) {
    log(`openInTrae failed: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}

/**
 * Fallback for an extra window the daemon did not open. The launcher asks the
 * daemon for the next free instance, so it must name the exact session: a
 * generic `--session-start-mode restore` would read that instance's saved slot
 * session and can resurrect a window the operator already closed.
 */
function openInTerminal(cwd, title, sessionId) {
  const resume = sessionId
    ? `--resume ${shellQuotePosix(sessionId)}`
    : "--session-start-mode restore";
  const command = `cd ${shellQuotePosix(cwd)} && exec ${shellQuotePosix(wechatClaude)} ${resume}`;
  const script = `tell application "Terminal"
activate
set clientTab to do script ${JSON.stringify(command)}
set custom title of clientTab to ${JSON.stringify(title)}
end tell`;
  log(`openInTerminal: ${cwd}${sessionId ? ` session=${sessionId.slice(0, 8)}` : ""}`);
  try {
    execFileSync("osascript", ["-e", script], { stdio: "pipe" });
    log(`openInTerminal ok: ${cwd}`);
  } catch (error) {
    log(`openInTerminal failed: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}

/** Close Terminal windows whose tab uses one of the recorded ttys. */
function closeTerminalWindowsByTty(targets) {
  if (targets.length === 0) {
    return;
  }
  const script = `tell application "Terminal"
set targets to {${targets.map((tty) => JSON.stringify(tty)).join(", ")}}
set victims to {}
repeat with w in windows
set hit to false
repeat with t in tabs of w
try
if targets contains ((tty of t) as text) then set hit to true
end try
end repeat
if hit and (count of tabs of w) is 1 then set end of victims to w
end repeat
repeat with w in victims
try
close w
end try
end repeat
end tell`;
  try {
    execFileSync("osascript", ["-e", script], { stdio: "pipe" });
    log(`closed old terminal windows: ${targets.join(", ")}`);
  } catch (error) {
    log(`close old terminal windows failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function terminalBridgeProcesses() {
  try {
    const output = execFileSync("ps", ["-axo", "pid=,tty=,command="], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    });
    const rows = [];
    for (const line of output.split("\n")) {
      const match = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      const tty = match[2];
      const command = match[3];
      // Match every published package name (`cli-chat-bridge`,
      // `cli-wechat-bridge`, scoped mirrors) that hosts the same entrypoint.
      if (tty === "??" || !command.includes("dist/companion/local-companion")) {
        continue;
      }
      rows.push({ pid, tty });
    }
    return rows;
  } catch {
    return [];
  }
}

function ttyDevice(tty) {
  return tty ? `/dev/${tty.replace(/^\/dev\//, "")}` : null;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Close Terminal windows left by companions that are really gone, and stop
 * bridge companions that were never part of the restart plan. A live companion
 * from the plan is left alone: the new daemon adopts it and keeps its tab.
 * A window that also holds operator tabs is left alone.
 */
async function settleOldCompanions() {
  const status = await readStatus();
  const livePids = new Set(
    (status?.slots ?? [])
      .map((slot) => slot.companionPid)
      .filter((pid) => Number.isInteger(pid)),
  );
  const processes = terminalBridgeProcesses();
  const plannedTtys = new Set(
    (plan.slots ?? [])
      .map((slot) => ttyDevice(slot.companionTty))
      .filter(Boolean),
  );
  const targets = new Set();
  for (const proc of processes) {
    const device = ttyDevice(proc.tty);
    if (!device) continue;
    if (!plannedTtys.has(device) && !livePids.has(proc.pid)) {
      targets.add(device);
      try {
        process.kill(proc.pid, "SIGTERM");
      } catch {
        // Already gone.
      }
    }
  }
  for (const slot of plan.slots ?? []) {
    if (slot.terminal === "vscode") {
      continue;
    }
    const device = ttyDevice(slot.companionTty);
    if (!device) continue;
    const stillLive = processes.some((proc) => ttyDevice(proc.tty) === device);
    if (!stillLive) {
      targets.add(device);
    }
  }
  if (targets.size === 0) {
    return;
  }
  await delay(500);
  closeTerminalWindowsByTty([...targets]);
}

function groupKey(cwd, adapter) {
  return `${path.resolve(cwd)}\u0000${adapter}`;
}

/** Same per-workspace state directory the bridge derives from a cwd. */
function workspaceDir(cwd) {
  const dataDir = process.env.CLI_BRIDGE_DATA_DIR?.trim()
    || path.join(os.homedir(), ".cli-bridge");
  const normalized = path.resolve(cwd);
  const comparable = process.platform === "win32" ? normalized.toLowerCase() : normalized;
  const digest = crypto.createHash("sha256").update(comparable).digest("hex").slice(0, 12);
  const label = path.basename(normalized)
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "workspace";
  return path.join(dataDir, "workspaces", `${label}-${digest}`);
}

/**
 * Seed a reopened window's session record. Windows are renumbered from 1
 * after a restart, so the daemon would otherwise read the session once saved
 * for that number instead of the one the operator actually had. Writing the
 * planned record first keeps the renumbered window on the right session.
 */
function readSlotSession(cwd, adapter, instance) {
  const name = instance > 1 ? `${adapter}-${instance}` : adapter;
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(workspaceDir(cwd), `slot-session-${name}.json`), "utf8"),
    );
    return {
      sharedSessionId: typeof raw?.sharedSessionId === "string" ? raw.sharedSessionId : undefined,
      resumeConversationId:
        typeof raw?.resumeConversationId === "string" ? raw.resumeConversationId : undefined,
      transcriptPath: typeof raw?.transcriptPath === "string" ? raw.transcriptPath : undefined,
    };
  } catch {
    return null;
  }
}

function seedSlotSession(cwd, adapter, instance, slot) {
  // Plans written by an older daemon carry no session ids; its slot file is
  // still authoritative, and it lives under the old instance number.
  const planned = slot?.sharedSessionId || slot?.resumeConversationId
    ? slot
    : readSlotSession(cwd, adapter, slot?.instance ?? 1) ?? slot;
  const sharedSessionId = planned?.sharedSessionId;
  const resumeConversationId = planned?.resumeConversationId;
  const transcriptPath = planned?.transcriptPath;
  if (!sharedSessionId && !resumeConversationId) {
    return false;
  }
  const name = instance > 1 ? `${adapter}-${instance}` : adapter;
  const filePath = path.join(workspaceDir(cwd), `slot-session-${name}.json`);
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify({
      ...(sharedSessionId ? { sharedSessionId } : {}),
      ...(resumeConversationId ? { resumeConversationId } : {}),
      ...(transcriptPath ? { transcriptPath } : {}),
      updatedAt: new Date().toISOString(),
    }, null, 2)}\n`, "utf8");
    log(`seeded slot session: ${cwd} #${instance} -> ${sharedSessionId ?? resumeConversationId}`);
    return true;
  } catch (error) {
    log(`seed slot session failed: ${cwd} #${instance}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

function buildGroups(slots) {
  const groups = new Map();
  for (const raw of slots) {
    const adapter = raw.adapter ?? "claude";
    const key = groupKey(raw.cwd, adapter);
    let group = groups.get(key);
    if (!group) {
      group = { cwd: raw.cwd, adapter, slots: [] };
      groups.set(key, group);
    }
    group.slots.push({ ...raw, adapter, instance: raw.instance ?? 1 });
  }
  for (const group of groups.values()) {
    group.slots.sort((left, right) => left.instance - right.instance);
  }
  return [...groups.values()];
}

log("restore script started");
const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
log(`plan: active=${plan.activeCwd} slots=${(plan.slots ?? []).length}`);
const groups = buildGroups(plan.slots ?? []);
if (process.argv.includes("--dry-run")) {
  for (const group of groups) {
    console.log(`${group.cwd} ${group.adapter}: ${group.slots.map((slot) => `#${slot.instance} (${slot.terminal ?? "unknown"})`).join(", ")}`);
  }
  process.exit(0);
}
const initialEndpoint = readEndpoint();
const oldPid = Number(process.env.RESTART_OLD_PID ?? initialEndpoint?.pid ?? 0);
let endpoint = null;
for (let attempt = 0; attempt < 60; attempt += 1) {
  await delay(2_000);
  const candidate = readEndpoint();
  if (!candidate || candidate.pid === oldPid) continue;
  // A launcher-started ephemeral daemon may own the endpoint briefly. Restore
  // only into the resident launchd service, never into that stand-in.
  const residentPid = launchdServicePid();
  if (residentPid !== null && candidate.pid !== residentPid) continue;
  const status = await request(candidate, { command: "status" }, 2_000);
  if (status.ok) {
    endpoint = candidate;
    break;
  }
}
if (!endpoint) {
  log("restarted daemon did not become ready");
  console.error("restarted daemon did not become ready");
  process.exit(1);
}
const home = endpoint.cwd;
const active = plan.activeCwd;
const activeCandidates = groups.filter((group) => samePath(group.cwd, active));
const activeGroup = activeCandidates.find((group) => group.adapter === plan.activeAdapter)
  ?? activeCandidates.find((group) => group.adapter === "claude")
  ?? activeCandidates[0]
  ?? null;
const otherGroups = groups.filter((group) => group !== activeGroup);
log(`daemon ready: pid=${endpoint.pid} home=${home} active=${active} groups=${groups.length} others=${otherGroups.length}`);
await settleOldCompanions();

async function readStatus() {
  const response = await request(endpoint, { command: "status" }, 2_000);
  return response.ok ? response.result : null;
}

function instancesIn(status, cwd, adapter) {
  return (status?.slots ?? [])
    .filter((slot) => samePath(slot.cwd, cwd) && (slot.adapter ?? "claude") === adapter)
    .map((slot) => slot.instance ?? 1)
    .sort((left, right) => left - right);
}

async function waitForInstances(cwd, adapter, expectedCount, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await readStatus();
    if (instancesIn(status, cwd, adapter).length >= expectedCount) {
      return true;
    }
    await delay(1_500);
  }
  return false;
}

/** A slot only counts as a restored window once a companion connected to it. */
function hasConnectedCompanion(status, cwd, adapter, instance) {
  return (status?.slots ?? []).some(
    (candidate) =>
      samePath(candidate.cwd, cwd)
      && (candidate.adapter ?? "claude") === adapter
      && (instance === undefined || (candidate.instance ?? 1) === instance)
      && Number.isInteger(candidate.companionPid),
  );
}

async function waitForConnectedInstance(cwd, adapter, instance, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await readStatus();
    if (hasConnectedCompanion(status, cwd, adapter, instance)) {
      return true;
    }
    await delay(1_500);
  }
  return false;
}

/** The instance currently holding this exact session, once a companion owns it. */
async function waitForSessionConnected(cwd, adapter, sessionId, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await readStatus();
    const match = (status?.slots ?? []).find(
      (candidate) =>
        samePath(candidate.cwd, cwd)
        && (candidate.adapter ?? "claude") === adapter
        && candidate.sharedSessionId === sessionId
        && Number.isInteger(candidate.companionPid),
    );
    if (match) {
      return match.instance ?? 1;
    }
    await delay(1_500);
  }
  return null;
}

/**
 * Let the daemon open the planned Terminal window itself. Opening a second
 * `wechat-claude` launcher next to it races the daemon's companion: the loser
 * takes the next free instance and restores that instance's saved slot
 * session, which is how a window the operator closed comes back.
 */
async function openExtraViaDaemon(group, expected, sessionId, claimed) {
  const response = await request(endpoint, {
    command: "ensure_slot",
    adapter: group.adapter,
    cwd: group.cwd,
    openVisible: true,
    boundToWindow: true,
    sessionStartMode: "restore",
    awaitCompanion: claimed,
  });
  if (!response.ok) {
    log(`daemon open failed: ${group.cwd} #${expected}: ${response.error}`);
    return false;
  }
  if (sessionId) {
    // A connected window is not enough: it must be the planned session.
    const instance = await waitForSessionConnected(group.cwd, group.adapter, sessionId, 30_000);
    if (instance !== null) {
      log(`window restored (daemon): ${group.cwd} #${instance} session=${sessionId.slice(0, 8)}`);
      return true;
    }
  } else if (
    response.result?.visibleConnected === true
    || await waitForConnectedInstance(group.cwd, group.adapter, expected, 30_000)
  ) {
    log(`window restored (daemon): ${group.cwd} #${expected}`);
    return true;
  }
  log(`daemon did not connect the planned window: ${group.cwd} #${expected}`);
  return false;
}

/**
 * Drop a planned window that never connected. Its old companion can only
 * reach the previous daemon (its endpoint points at the old process), so it
 * exits after the reconnect grace and leaves an empty shell tab behind.
 * Stopping it now frees the tty and lets the replacement window take over.
 */
async function discardUnclaimedWindow(slot) {
  const pid = slot?.companionPid;
  if (isPidAlive(pid)) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && isPidAlive(pid)) {
      await delay(100);
    }
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  const tty = ttyDevice(slot?.companionTty);
  if (tty) {
    closeTerminalWindowsByTty([tty]);
  }
}

/** Reopen the first window of a group. The daemon opens it, as before. */
async function openBaseWindow(group, label, sessionStartMode = "restore", forceDaemon = false) {
  const base = group.slots[0];
  const claimed = await waitForSurvivingCompanion(group.cwd, group.adapter, base);
  // The first window of a group always comes back as instance 1.
  seedSlotSession(group.cwd, group.adapter, 1, base);
  const status = await readStatus();
  const existing = instancesIn(status, group.cwd, group.adapter);
  // The daemon creates a slot for every planned window before a companion
  // connects. That slot alone does not mean the window is back: if the old
  // companion never reaches the new daemon, the slot is released later and
  // its tab is left as an empty shell. Only a claimed session or a
  // connected companion counts.
  const connected = hasConnectedCompanion(status, group.cwd, group.adapter);
  if (existing.length > 0 && (claimed || connected)) {
    log(`${label}: already open (${group.cwd})`);
    console.log(`${label}: already open (${group.cwd})`);
    return true;
  }
  if (existing.length > 0) {
    log(`${label}: planned window never connected, reopening (${group.cwd})`);
    console.log(`${label}: reopening ${group.cwd}`);
    await discardUnclaimedWindow(base);
  }
  const terminal = base?.terminal;
  const awaitCompanion = claimed;
  log(`${label}: ${group.cwd} (terminal=${terminal ?? "unknown"}${awaitCompanion ? ", surviving companion" : ""})`);
  console.log(`${label}: ${group.cwd}`);
  if (!forceDaemon && terminal === "vscode") {
    // Create the slot without opening a Terminal window. A companion that
    // survived the restart reconnects and keeps its Trae tab; only when that
    // does not happen is a new Trae terminal needed.
    const adopt = await request(endpoint, {
      command: "ensure_slot",
      adapter: group.adapter,
      cwd: group.cwd,
      openVisible: false,
      boundToWindow: true,
      sessionStartMode,
      awaitCompanion,
    });
    const adopted = adopt.ok && adopt.result?.visibleConnected === true;
    if (adopted) {
      log(`adopted surviving window: ${group.cwd}`);
    } else {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          openInTrae(group.cwd);
          break;
        } catch (error) {
          console.error(`open failed (attempt ${attempt + 1}): ${error}`);
          await delay(2_000);
        }
      }
    }
    if (await waitForConnectedInstance(group.cwd, group.adapter, 1)) {
      log(`window restored: ${group.cwd}`);
      return true;
    }
    log(`Trae window did not join; opening it from the daemon: ${group.cwd}`);
  }
  log(`daemon opens window (terminal=${terminal ?? "unknown"}): ${group.cwd}`);
  const response = await request(endpoint, {
    command: "ensure_slot",
    adapter: group.adapter,
    cwd: group.cwd,
    openVisible: true,
    sessionStartMode,
    awaitCompanion,
  });
  if (!response.ok) {
    log(`daemon open failed: ${response.error}`);
    console.error(`daemon open failed: ${response.error}`);
    return false;
  }
  if (await waitForConnectedInstance(group.cwd, group.adapter, 1)) {
    log(`window restored: ${group.cwd}`);
    return true;
  }
  log(`window still missing after the daemon opened it: ${group.cwd}`);
  return false;
}

/** Reopen one numbered instance of a group with a launcher window. */
/** The session a planned window should carry, from the plan or its old file. */
function resolvePlannedSession(cwd, adapter, slot) {
  if (slot?.sharedSessionId || slot?.resumeConversationId) {
    return slot;
  }
  return readSlotSession(cwd, adapter, slot?.instance ?? 1) ?? slot;
}

/**
 * A surviving companion reconnects to the new daemon asynchronously. Opening
 * a replacement window before it reconnects duplicates the conversation: the
 * daemon then adopts the surviving window as a second slot with the same
 * session. Wait for it to claim its session first.
 */
async function waitForSurvivingCompanion(cwd, adapter, slot) {
  if (!isPidAlive(slot?.companionPid)) {
    return false;
  }
  const sessionId = resolvePlannedSession(cwd, adapter, slot)?.sharedSessionId;
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const status = await readStatus();
    const slots = (status?.slots ?? []).filter(
      (candidate) =>
        samePath(candidate.cwd, cwd) && (candidate.adapter ?? "claude") === adapter,
    );
    if (sessionId) {
      // The restarted daemon eagerly creates a slot from the plan, so a slot
      // carrying the planned session is not proof that the old companion
      // reconnected. Require the same companion PID and a non-starting state;
      // otherwise a dead companion's stale endpoint makes us skip the window
      // and the daemon later releases it as never connected.
      const claimed = slots.some((candidate) =>
        candidate.sharedSessionId === sessionId
        && candidate.status !== "starting"
        && (slot?.companionPid === undefined || candidate.companionPid === slot.companionPid));
      if (claimed) {
        log(`surviving companion claimed session: ${cwd} ${sessionId.slice(0, 8)}`);
        return true;
      }
    } else if (slots.some((candidate) => candidate.status !== "starting")) {
      return true;
    }
    await delay(400);
  }
  log(`surviving companion did not claim its session in time: ${cwd} #${slot?.instance ?? 1}`);
  return false;
}

async function openExtraWindow(group, slot) {
  const claimed = await waitForSurvivingCompanion(group.cwd, group.adapter, slot);
  const status = await readStatus();
  const current = instancesIn(status, group.cwd, group.adapter);
  const plannedSession = resolvePlannedSession(group.cwd, group.adapter, slot);
  const plannedSessionId = plannedSession?.sharedSessionId;
  // A surviving companion reconnects before this helper runs and may already
  // hold the planned session under a new instance number. Opening another
  // window for the same session would duplicate the conversation.
  const sessionMatch = (status?.slots ?? []).find(
    (candidate) =>
      samePath(candidate.cwd, group.cwd) &&
      (candidate.adapter ?? "claude") === group.adapter &&
      plannedSessionId &&
      candidate.sharedSessionId === plannedSessionId,
  );
  if (sessionMatch) {
    const matchedInstance = sessionMatch.instance ?? 1;
    if (hasConnectedCompanion(status, group.cwd, group.adapter, matchedInstance)) {
      log(`window already restored with this session: ${group.cwd} #${matchedInstance}`);
      return true;
    }
    // The daemon eagerly created this slot from the plan, but no companion
    // claimed it. Wait for the surviving companion, then open a replacement
    // instead of leaving a window entry that cannot receive input.
    if (await waitForConnectedInstance(group.cwd, group.adapter, matchedInstance, 8_000)) {
      log(`window already restored with this session: ${group.cwd} #${matchedInstance}`);
      return true;
    }
    log(`planned window never connected, reopening: ${group.cwd} #${matchedInstance}`);
    await discardUnclaimedWindow(slot);
    if (slot.terminal !== "vscode"
      && await openExtraViaDaemon(group, matchedInstance, plannedSessionId, false)) {
      return true;
    }
    const title = `wechat-claude · ${path.basename(group.cwd)} (${matchedInstance})`;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        if (slot.terminal === "vscode") {
          openInTrae(group.cwd);
        } else {
          openInTerminal(group.cwd, title, plannedSessionId);
        }
      } catch (error) {
        console.error(`open failed (attempt ${attempt + 1}): ${error}`);
        await delay(2_000);
        continue;
      }
      const ready = plannedSessionId
        ? (await waitForSessionConnected(group.cwd, group.adapter, plannedSessionId, 15_000)) !== null
        : await waitForConnectedInstance(group.cwd, group.adapter, matchedInstance, 15_000);
      if (ready) {
        log(`window restored: ${group.cwd} #${matchedInstance}`);
        return true;
      }
      await delay(1_000);
    }
    log(`window still missing after reopening: ${group.cwd} #${matchedInstance}`);
    return false;
  }
  const instanceConnected = hasConnectedCompanion(status, group.cwd, group.adapter, slot.instance);
  if (current.includes(slot.instance) && instanceConnected) {
    log(`window already present: ${group.cwd} #${slot.instance}`);
    return true;
  }
  // The planned instance exists only as a waiting slot the daemon created
  // from the restart plan; no companion ever connected to it.
  const reusingInstance = current.includes(slot.instance);
  if (reusingInstance) {
    log(`planned window never connected, reopening: ${group.cwd} #${slot.instance}`);
    await discardUnclaimedWindow(slot);
  }
  const expected = reusingInstance
    ? slot.instance
    : current.length === 0 ? 1 : current[current.length - 1] + 1;
  if (!reusingInstance && expected !== slot.instance) {
    log(`instance order changed for ${group.cwd}: plan=#${slot.instance} next=#${expected}`);
  }
  seedSlotSession(group.cwd, group.adapter, expected, slot);
  const title = `wechat-claude · ${path.basename(group.cwd)} (${slot.instance})`;
  log(`restore window: ${group.cwd} #${slot.instance} (terminal=${slot.terminal ?? "unknown"})`);
  console.log(`restore window: ${group.cwd} #${slot.instance}`);
  if (slot.terminal !== "vscode"
    && await openExtraViaDaemon(group, expected, plannedSessionId, claimed)) {
    return true;
  }
  if (slot.terminal === "vscode") {
    const adopt = await request(endpoint, {
      command: "ensure_slot",
      adapter: group.adapter,
      cwd: group.cwd,
      openVisible: false,
      boundToWindow: true,
      sessionStartMode: "restore",
      awaitCompanion: claimed,
    });
    if (adopt.ok && adopt.result?.visibleConnected === true) {
      log(`adopted surviving window: ${group.cwd} #${slot.instance}`);
      return true;
    }
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      if (slot.terminal === "vscode") {
        openInTrae(group.cwd);
      } else {
        openInTerminal(group.cwd, title, plannedSessionId);
      }
    } catch (error) {
      console.error(`open failed (attempt ${attempt + 1}): ${error}`);
      await delay(2_000);
      continue;
    }
    const ready = plannedSessionId
      ? (await waitForSessionConnected(group.cwd, group.adapter, plannedSessionId, 15_000)) !== null
      : reusingInstance
        ? await waitForConnectedInstance(group.cwd, group.adapter, expected)
        : await waitForInstances(group.cwd, group.adapter, current.length + 1);
    if (ready) {
      log(`window restored: ${group.cwd} #${slot.instance}`);
      return true;
    }
    await delay(1_000);
  }
  log(`window still missing after opening it: ${group.cwd} #${slot.instance}`);
  return false;
}

async function restoreGroup(group, label, options = {}) {
  const sessionStartMode = options.sessionStartMode ?? "restore";
  const baseOk = await openBaseWindow(group, label, sessionStartMode, options.forceDaemon === true);
  if (!baseOk) {
    return false;
  }
  let ok = true;
  for (const slot of group.slots.slice(1)) {
    if (!(await openExtraWindow(group, slot))) {
      ok = false;
    }
  }
  return ok;
}

/** Make the group's first window current again after its extra windows opened. */
async function activateGroup(group, sessionStartMode) {
  const response = await request(endpoint, {
    command: "ensure_slot",
    adapter: group.adapter,
    cwd: group.cwd,
    openVisible: true,
    sessionStartMode,
  });
  if (!response.ok) {
    log(`activate failed: ${response.error}`);
    return false;
  }
  log(`active window selected: ${group.cwd}`);
  return true;
}

/**
 * The chat follows the last window the operator heard from, so restore the
 * active group last. When that group has several instances, the extra windows
 * would otherwise leave the chat on the highest-numbered one; switch back to
 * the instance that was current before the restart (or the first one when the
 * old daemon did not report it).
 */
async function reselectActiveWindow(group) {
  if (group.slots.length < 2) {
    return true;
  }
  const status = await readStatus();
  if (status?.mode !== "multi_instance" && status?.mode !== "multi_workspace") {
    return true;
  }
  const baseInstance = group.slots[0].instance;
  const planned = Number.isInteger(plan.activeInstance) ? plan.activeInstance : baseInstance;
  // Instance numbers are reassigned from 1 after a restart. Prefer matching
  // the actual session: a surviving companion may have reconnected under a
  // different number. Fall back to the planned position, then the first
  // window.
  const plannedSlot = group.slots.find((slot) => slot.instance === planned) ?? group.slots[0];
  const plannedSession = resolvePlannedSession(group.cwd, group.adapter, plannedSlot);
  const sessionMatch = (status?.slots ?? []).find(
    (candidate) =>
      samePath(candidate.cwd, group.cwd) &&
      (candidate.adapter ?? "claude") === group.adapter &&
      plannedSession?.sharedSessionId &&
      candidate.sharedSessionId === plannedSession.sharedSessionId,
  );
  const plannedIndex = group.slots.findIndex((slot) => slot.instance === planned);
  const actualInstances = instancesIn(status, group.cwd, group.adapter);
  const targetInstance = sessionMatch?.instance
    ?? (plannedIndex >= 0 && plannedIndex < actualInstances.length
      ? actualInstances[plannedIndex]
      : actualInstances[0] ?? baseInstance);
  if (!actualInstances.includes(targetInstance)) {
    log(`reselect active window skipped: ${group.cwd} #${targetInstance} is not open`);
    return false;
  }
  // Select the window directly. Sending `/2` through the message path let a
  // busy or half-ready CLI treat the switch as chat text and warn about it.
  const response = await request(endpoint, {
    command: "select_slot",
    adapter: group.adapter,
    cwd: group.cwd,
    instance: targetInstance,
  });
  if (!response.ok) {
    log(`reselect active window failed: ${response.error}`);
    return false;
  }
  log(`reselect active window: ${group.cwd} #${targetInstance}`);
  return true;
}

for (const group of otherGroups) {
  await restoreGroup(group, "restore other window");
}

if (activeGroup) {
  const activeIsHome = samePath(activeGroup.cwd, home);
  const hasPlannedSessions = activeGroup.slots.some(
    (slot) =>
      slot.sharedSessionId ||
      slot.resumeConversationId ||
      readSlotSession(activeGroup.cwd, activeGroup.adapter, slot.instance) !== null,
  );
  // Reopen each window on the exact session recorded in the plan. "latest"
  // is only the fallback for a plan written by a daemon that did not report
  // session ids.
  const sessionStartMode = activeIsHome && !hasPlannedSessions ? "latest" : "restore";
  await restoreGroup(activeGroup, "restore active window last", {
    sessionStartMode,
    forceDaemon: activeIsHome,
  });
  await activateGroup(activeGroup, sessionStartMode);
  await reselectActiveWindow(activeGroup);
}

const summary = await request(endpoint, { command: "announce_restore" }, 15_000);
log(`restore summary: ${summary.ok ? "sent" : summary.error ?? "failed"}`);

fs.rmSync(planPath, { force: true });
log("restart restore complete");
console.log("restart restore complete");
