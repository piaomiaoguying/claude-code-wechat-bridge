#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
//
// Record the window the operator is chatting in, then restart the daemon.
// The daemon reads the plan on startup and defers its home window when that
// window is the active one; restore-restart-plan.mjs restores it last.
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const dataDir = process.env.CLI_BRIDGE_DATA_DIR?.trim()
  || path.join(os.homedir(), ".cli-bridge");
const endpointPath = path.join(dataDir, "daemon-endpoint.json");
const planPath = path.join(dataDir, "restart-plan.json");
const restartLockPath = path.join(dataDir, "daemon-restarting.json");

function readEndpoint() {
  return JSON.parse(fs.readFileSync(endpointPath, "utf8"));
}

/**
 * Tell launchers a restart is in progress. Without it, a launcher that runs in
 * the few seconds when the endpoint is gone starts an ephemeral daemon and
 * takes ownership away from the resident one.
 */
function writeRestartLock(oldPid) {
  const now = Date.now();
  fs.writeFileSync(
    restartLockPath,
    `${JSON.stringify({ oldPid, createdAtMs: now, expiresAtMs: now + 180_000 }, null, 2)}\n`,
    "utf8",
  );
}

function request(endpoint, payload) {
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
    setTimeout(() => finish({ ok: false, error: "daemon timeout" }), 2_000);
  });
}

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(
    "Usage: node scripts/restart-with-restore.mjs [--no-restore] [--only <cwd>]... [--restart-companions]\n"
    + "  (default)   restart and restore every window\n"
    + "  --no-restore  restart only; the daemon opens its home window\n"
    + "  --only <cwd>  restore only this window (repeatable); the active window is always restored last\n"
    + "  --only-instance <n>  with --only, restore just that numbered window of the directory\n"
    + "  --restart-companions  stop the old companions first so restored windows reload the\n"
    + "                        companion code, instead of reconnecting the running processes",
  );
  process.exit(0);
}
const noRestore = args.includes("--no-restore");
const restartCompanions = args.includes("--restart-companions");
const only = [];
let onlyInstance;
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--only-instance") {
    const value = Number(args[index + 1]);
    if (!Number.isInteger(value) || value < 1) {
      console.error("--only-instance needs a positive window number");
      process.exit(1);
    }
    onlyInstance = value;
    index += 1;
    continue;
  }
  if (args[index] !== "--only") {
    continue;
  }
  const value = args[index + 1];
  if (!value) {
    console.error("--only needs a directory");
    process.exit(1);
  }
  only.push(path.resolve(value));
  index += 1;
}

const endpoint = readEndpoint();
const status = await request(endpoint, { command: "status" });
if (!status.ok) {
  console.error(`status failed: ${status.error}`);
  process.exit(1);
}
function formatAge(iso) {
  if (!iso) {
    return "never";
  }
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (seconds < 60) {
    return `${seconds}s ago`;
  }
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes}m ago` : `${Math.round(minutes / 60)}h ago`;
}

/**
 * The terminal hosting a window's companion. Trae-hosted windows are reopened
 * with keystrokes; every other terminal goes through the daemon, which opens
 * Terminal windows itself.
 */
function detectTerminal(companionPid) {
  if (!companionPid) {
    return null;
  }
  try {
    const output = execFileSync("ps", ["eww", "-p", String(companionPid)], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    });
    const match = output.match(/\bTERM_PROGRAM=(\S+)/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/** The companion's controlling terminal, e.g. `ttys048`; used to find its tab. */
function detectTty(companionPid) {
  if (!companionPid) {
    return null;
  }
  try {
    const tty = execFileSync("ps", ["-o", "tty=", "-p", String(companionPid)], {
      encoding: "utf8",
    }).trim();
    return tty && tty !== "??" ? tty : null;
  } catch {
    return null;
  }
}

function describeWindow(slot) {
  const name = `${slot.cwd} ${slot.adapter}${(slot.instance ?? 1) > 1 ? `-${slot.instance}` : ""}`;
  const notes = [
    slot.hasActiveTask ? `active turn, started ${formatAge(slot.activeTaskStartedAt)}` : "",
    slot.pendingApproval ? "pending approval" : "",
    slot.pendingUserInput ? "pending question" : "",
    `last output ${formatAge(slot.lastOutputAt)}`,
    `terminal=${slot.terminal ?? "unknown"}`,
  ].filter(Boolean);
  return `  ${name}: ${slot.status} (${notes.join(", ")})`;
}

const slotSummaries = (status.result.slots ?? []).map((slot) => ({
  ...slot,
  terminal: detectTerminal(slot.companionPid),
}));
if (slotSummaries.length > 0) {
  console.log("window state:");
  for (const slot of slotSummaries) {
    console.log(describeWindow(slot));
  }
  if (slotSummaries.some((slot) => slot.hasActiveTask || slot.pendingApproval || slot.pendingUserInput)) {
    console.log("busy windows are interrupted by the restart.");
  }
}

const activeCwd = status.result.cwd;
const allSlots = slotSummaries.map((slot) => ({
  cwd: slot.cwd,
  adapter: slot.adapter,
  instance: slot.instance ?? 1,
  terminal: slot.terminal,
  companionPid: slot.companionPid,
  companionTty: detectTty(slot.companionPid),
  // The exact session this window followed. The restarted daemon renumbers
  // windows from 1, so the restore helper writes this record to the new
  // instance instead of trusting whatever the number used to mean.
  sharedSessionId: slot.sharedSessionId,
  resumeConversationId: slot.resumeConversationId,
  transcriptPath: slot.transcriptPath,
}));
const slots = only.length === 0 && onlyInstance === undefined
  ? allSlots
  : allSlots.filter((slot) => {
    const inScope = only.length === 0
      ? path.resolve(slot.cwd) === path.resolve(activeCwd)
      : only.includes(path.resolve(slot.cwd))
        || path.resolve(slot.cwd) === path.resolve(activeCwd);
    return inScope && (onlyInstance === undefined || (slot.instance ?? 1) === onlyInstance);
  });

const DAEMON_LABEL = "com.cli-bridge.wechat-daemon";

/** PID launchd reports for the resident service; null while it is not running. */
function launchdServicePid() {
  try {
    const output = execFileSync("launchctl", ["list", DAEMON_LABEL], { encoding: "utf8" });
    const match = /"PID"\s*=\s*(\d+)/.exec(output);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * A launcher in an editor terminal starts an ephemeral daemon, which
 * `launchctl kickstart` cannot replace: the resident service would start
 * beside it and the restore helper would wait for an endpoint that never
 * changes. Stop the ephemeral daemon so the resident one takes over.
 */
async function stopUnmanagedDaemon(daemonPid) {
  if (!daemonPid || launchdServicePid() === daemonPid) {
    return;
  }
  console.log(`stopping ephemeral daemon ${daemonPid} before the restart`);
  try {
    process.kill(daemonPid, "SIGTERM");
  } catch {
    // Already gone.
  }
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && isPidAlive(daemonPid)) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (isPidAlive(daemonPid)) {
    try {
      process.kill(daemonPid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

/**
 * Stop the planned companions so the restore helper opens fresh windows.
 * A surviving companion reconnects to the new daemon with the code it loaded
 * when it started, which silently keeps old companion bugs alive across a
 * restart. Run with `--restart-companions` after companion changes.
 */
async function stopPlannedCompanions(plannedSlots) {
  const pids = [...new Set(
    plannedSlots
      .map((slot) => slot.companionPid)
      .filter((pid) => Number.isInteger(pid) && pid > 0),
  )];
  if (pids.length === 0) {
    console.log("restart companions: none connected");
    return;
  }
  console.log(`restart companions: ${pids.join(", ")}`);
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && pids.some((pid) => isPidAlive(pid))) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  for (const pid of pids) {
    if (!isPidAlive(pid)) {
      continue;
    }
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

if (noRestore) {
  fs.rmSync(planPath, { force: true });
  console.log(`restart without restore: active=${activeCwd}`);
  writeRestartLock(endpoint.pid);
  await stopUnmanagedDaemon(endpoint.pid);
  execFileSync(
    "launchctl",
    ["kickstart", "-k", `gui/${process.getuid()}/com.cli-bridge.wechat-daemon`],
    { stdio: "inherit" },
  );
  process.exit(0);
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

function readSlotSessionFile(cwd, adapter, instance) {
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

function writeSlotSessionFile(cwd, adapter, instance, session) {
  const name = instance > 1 ? `${adapter}-${instance}` : adapter;
  const filePath = path.join(workspaceDir(cwd), `slot-session-${name}.json`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify({
    ...(session.sharedSessionId ? { sharedSessionId: session.sharedSessionId } : {}),
    ...(session.resumeConversationId
      ? { resumeConversationId: session.resumeConversationId }
      : {}),
    ...(session.transcriptPath ? { transcriptPath: session.transcriptPath } : {}),
    updatedAt: new Date().toISOString(),
  }, null, 2)}\n`, "utf8");
}

function clearSlotSessionFile(cwd, adapter, instance) {
  const name = instance > 1 ? `${adapter}-${instance}` : adapter;
  fs.rmSync(path.join(workspaceDir(cwd), `slot-session-${name}.json`), { force: true });
}

/**
 * A full restart plans every live window. Saved sessions for higher instance
 * numbers belong to windows the operator already closed; leaving them behind
 * lets a stray launcher restore one of those closed conversations.
 */
function clearUnplannedSlotSessionFiles(cwd, adapter, plannedCount) {
  let entries;
  try {
    entries = fs.readdirSync(workspaceDir(cwd));
  } catch {
    return;
  }
  const prefix = `slot-session-${adapter}`;
  for (const name of entries) {
    if (!name.startsWith(prefix) || !name.endsWith(".json")) {
      continue;
    }
    const suffix = name.slice(prefix.length, -".json".length);
    const instance = suffix === ""
      ? 1
      : /^-\d+$/.test(suffix) ? Number(suffix.slice(1)) : null;
    if (!Number.isInteger(instance) || instance <= plannedCount) {
      continue;
    }
    fs.rmSync(path.join(workspaceDir(cwd), name), { force: true });
    console.log(`cleared closed window session: ${cwd} ${adapter} #${instance}`);
  }
}

/**
 * Windows are renumbered from 1 after a restart, so every planned window's
 * session must be written under its new number before the daemon stops. Seeding
 * only instance 1 leaves the later numbers on whatever window last used them —
 * including a window the operator already closed — and the daemon eagerly
 * adopts those stale sessions from the plan.
 */
function seedPlannedSlotSessions(plannedSlots, clearUnplanned = false) {
  const groups = new Map();
  for (const slot of plannedSlots) {
    const key = `${path.resolve(slot.cwd)}\u0000${slot.adapter}`;
    const list = groups.get(key) ?? [];
    list.push(slot);
    groups.set(key, list);
  }
  for (const list of groups.values()) {
    list.sort((left, right) => (left.instance ?? 1) - (right.instance ?? 1));
    for (let index = 0; index < list.length; index += 1) {
      const slot = list[index];
      const instance = index + 1;
      const session = slot.sharedSessionId || slot.resumeConversationId
        ? slot
        : readSlotSessionFile(slot.cwd, slot.adapter, slot.instance ?? 1);
      if (!session?.sharedSessionId && !session?.resumeConversationId) {
        clearSlotSessionFile(slot.cwd, slot.adapter, instance);
        continue;
      }
      writeSlotSessionFile(slot.cwd, slot.adapter, instance, session);
      const label = index === 0 ? "base window session" : "window session";
      console.log(`${label}: ${slot.cwd} #${instance} <- #${slot.instance ?? 1}`);
    }
    if (clearUnplanned) {
      const first = list[0];
      clearUnplannedSlotSessionFiles(first.cwd, first.adapter, list.length);
    }
  }
}

const plan = {
  activeCwd,
  activeAdapter: status.result.activeAdapter,
  activeInstance: status.result.activeInstance,
  slots,
  createdAtMs: Date.now(),
};
fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
console.log(`restart plan: active=${plan.activeCwd} slots=${plan.slots.length}`);
writeRestartLock(endpoint.pid);
seedPlannedSlotSessions(plan.slots, only.length === 0 && onlyInstance === undefined);
if (restartCompanions) {
  await stopPlannedCompanions(plan.slots);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const restoreScript = path.join(here, "restore-restart-plan.mjs");
// `spawn({ detached: true })` still dies with the daemon's process tree when
// `kickstart -k` fires. Python's start_new_session=True leaves the helper in
// its own session, which survives the restart.
execFileSync("python3", ["-c", [
  "import subprocess, sys",
  `subprocess.Popen([${JSON.stringify(process.execPath)}, ${JSON.stringify(restoreScript)}],`,
  "  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)",
].join("\n")]);
await stopUnmanagedDaemon(endpoint.pid);
await new Promise((resolve) => setTimeout(resolve, 1_000));

execFileSync(
  "launchctl",
  ["kickstart", "-k", `gui/${process.getuid()}/com.cli-bridge.wechat-daemon`],
  { stdio: "inherit" },
);
