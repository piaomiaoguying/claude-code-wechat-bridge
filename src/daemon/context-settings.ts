// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import fs from "node:fs";
import { CONTEXT_SETTINGS_FILE } from "../wechat/channel-config.ts";

type ContextSettings = {
  /** Whether replies end with the CLI's context usage. */
  replyUsage?: boolean;
};

/** Read the persisted `/context on` switch; missing or broken means off. */
export function readContextUsageOnReply(
  filePath: string = CONTEXT_SETTINGS_FILE,
): boolean {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as ContextSettings;
    return parsed?.replyUsage === true;
  } catch {
    return false;
  }
}

/** Persist the `/context on` switch; the in-memory value still applies. */
export function writeContextUsageOnReply(
  enabled: boolean,
  filePath: string = CONTEXT_SETTINGS_FILE,
): void {
  try {
    fs.writeFileSync(
      filePath,
      `${JSON.stringify({ replyUsage: enabled }, null, 2)}\n`,
      "utf8",
    );
  } catch {
    // Best effort: the switch still works for this daemon process.
  }
}
