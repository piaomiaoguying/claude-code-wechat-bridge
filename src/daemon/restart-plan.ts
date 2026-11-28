// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import fs from "node:fs";
import { RESTART_PLAN_FILE } from "../wechat/channel-config.ts";
import type { DaemonAdapterKind } from "./daemon-link.ts";

export type RestartPlanSlot = {
  cwd: string;
  adapter: DaemonAdapterKind;
  instance: number;
  /** Companion process alive when the plan was written, if known. */
  companionPid?: number;
};

export type RestartPlan = {
  /** The window the operator was chatting in when the restart was approved. */
  activeCwd: string;
  /** Adapter/instance of that window; older plans omit them. */
  activeAdapter?: DaemonAdapterKind;
  activeInstance?: number;
  slots: RestartPlanSlot[];
  createdAtMs: number;
};

/** How long a plan is trusted; an abandoned plan must not defer every start. */
const RESTART_PLAN_TTL_MS = 5 * 60 * 1000;

export function writeRestartPlan(
  plan: RestartPlan,
  filePath: string = RESTART_PLAN_FILE,
): void {
  try {
    fs.writeFileSync(filePath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
  } catch {
    // Best effort; the restart still works without a plan.
  }
}

export function readRestartPlan(
  filePath: string = RESTART_PLAN_FILE,
  nowMs = Date.now(),
): RestartPlan | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as RestartPlan;
    if (
      typeof parsed?.activeCwd !== "string" ||
      !Array.isArray(parsed.slots) ||
      typeof parsed.createdAtMs !== "number" ||
      nowMs - parsed.createdAtMs > RESTART_PLAN_TTL_MS
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function clearRestartPlan(filePath: string = RESTART_PLAN_FILE): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Best effort.
  }
}
