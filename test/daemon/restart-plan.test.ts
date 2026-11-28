// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import {
  clearRestartPlan,
  readRestartPlan,
  writeRestartPlan,
} from "../../src/daemon/restart-plan.ts";

const tempDirectories: string[] = [];

function tempFile(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "restart-plan-test-"));
  tempDirectories.push(directory);
  return path.join(directory, "restart-plan.json");
}

afterEach(() => {
  while (tempDirectories.length > 0) {
    fs.rmSync(tempDirectories.pop()!, { recursive: true, force: true });
  }
});

describe("restart plan", () => {
  test("round-trips the active window and slots", () => {
    const filePath = tempFile();
    const plan = {
      activeCwd: "/tmp/project",
      slots: [{ cwd: "/tmp/project", adapter: "claude" as const, instance: 1 }],
      createdAtMs: 1_000,
    };

    writeRestartPlan(plan, filePath);
    expect(readRestartPlan(filePath, 2_000)).toEqual(plan);

    clearRestartPlan(filePath);
    expect(readRestartPlan(filePath, 2_000)).toBeNull();
  });

  test("ignores an expired plan", () => {
    const filePath = tempFile();
    writeRestartPlan({
      activeCwd: "/tmp/project",
      slots: [],
      createdAtMs: 1_000,
    }, filePath);

    expect(readRestartPlan(filePath, 1_000 + 5 * 60_000 + 1)).toBeNull();
  });
});
