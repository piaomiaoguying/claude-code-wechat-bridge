// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
//
// Whether the operator's screen is locked, and which channel answers Claude's
// questions while it is.
//
// Claude Code's AskUserQuestion can be driven two ways. The native panel takes
// keystrokes typed into the terminal; the hook channel writes the answers back
// over the hook socket and never touches the terminal. While the screen is
// locked macOS hands Secure Input to loginwindow, the terminal window stops
// repainting keystroke-driven panels, and stray bytes reach the bridge as local
// input and cancel the operation — so only the hook channel is dependable.

import { execFile } from "node:child_process";

/** Lock state moves on human timescales; a few seconds of staleness is harmless. */
const REFRESH_INTERVAL_MS = 5_000;

/** `auto` follows the screen lock; the other two force one channel. */
export type QuestionChannelPreference = "auto" | "native" | "hook";

let locked = false;
let timer: ReturnType<typeof setInterval> | null = null;
let probing = false;

function readMacOsLockState(): Promise<boolean | null> {
  return new Promise((resolve) => {
    execFile("/usr/sbin/ioreg", ["-n", "Root", "-d1"], { timeout: 2_000 }, (error, stdout) => {
      if (error || !stdout) {
        resolve(null);
        return;
      }
      // A machine with no console user (headless, pre-login) has neither key
      // and is not locked.
      const match = /"CGSSessionScreenIsLocked"\s*=\s*(Yes|No)/.exec(stdout);
      resolve(match ? match[1] === "Yes" : false);
    });
  });
}

async function probe(): Promise<void> {
  if (probing) return;
  probing = true;
  try {
    const value = await readMacOsLockState();
    if (value !== null) locked = value;
  } finally {
    probing = false;
  }
}

/**
 * Begin tracking the lock state. Only macOS exposes it without a native
 * helper; elsewhere the watcher never runs and the screen is never "locked".
 */
export function startScreenLockWatcher(): void {
  if (timer || process.platform !== "darwin") return;
  void probe();
  timer = setInterval(() => void probe(), REFRESH_INTERVAL_MS);
  timer.unref?.();
}

export function stopScreenLockWatcher(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

/** The most recent probe. Never blocks; the first answer is "not locked". */
export function isScreenLocked(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.CLI_BRIDGE_ASSUME_SCREEN_LOCKED === "1") return true;
  if (env.CLI_BRIDGE_ASSUME_SCREEN_LOCKED === "0") return false;
  return locked;
}

export function questionChannelPreference(
  env: NodeJS.ProcessEnv = process.env,
): QuestionChannelPreference {
  const raw = env.CLI_BRIDGE_LOCKED_SCREEN_QUESTIONS?.trim().toLowerCase();
  return raw === "hook" || raw === "native" ? raw : "auto";
}

/**
 * True when answers must go back over the hook instead of being typed into
 * the panel. Forcing `hook` matches the pre-1.0 behaviour; `auto` only falls
 * back while the screen is locked.
 */
export function preferHookQuestionChannel(env: NodeJS.ProcessEnv = process.env): boolean {
  const preference = questionChannelPreference(env);
  if (preference === "hook") return true;
  if (preference === "native") return false;
  return isScreenLocked(env);
}

/** Test seam: set the state a probe would have produced. */
export function setScreenLockedForTests(value: boolean): void {
  locked = value;
}
