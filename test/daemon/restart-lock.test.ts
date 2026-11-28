// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  clearDaemonRestartLock,
  readDaemonRestartLock,
  writeDaemonRestartLock,
} from "../../src/daemon/daemon-link.ts";

let dir: string;
let lockPath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-restart-lock-"));
  lockPath = path.join(dir, "daemon-restarting.json");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("daemon restart lock", () => {
  test("reads a live lock", () => {
    writeDaemonRestartLock(
      { oldPid: 123, createdAtMs: 1_000, expiresAtMs: 2_000 },
      lockPath,
    );

    expect(readDaemonRestartLock(1_500, lockPath)).toEqual({
      oldPid: 123,
      createdAtMs: 1_000,
      expiresAtMs: 2_000,
    });
  });

  test("expires and removes a stale lock", () => {
    writeDaemonRestartLock(
      { oldPid: 123, createdAtMs: 1_000, expiresAtMs: 2_000 },
      lockPath,
    );

    expect(readDaemonRestartLock(2_000, lockPath)).toBeNull();
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  test("clears the lock", () => {
    writeDaemonRestartLock(
      { oldPid: 123, createdAtMs: 1_000, expiresAtMs: 2_000 },
      lockPath,
    );

    clearDaemonRestartLock(lockPath);

    expect(fs.existsSync(lockPath)).toBe(false);
  });

  test("ignores malformed locks", () => {
    fs.writeFileSync(lockPath, "{not json", "utf8");

    expect(readDaemonRestartLock(1_500, lockPath)).toBeNull();
  });

  test("ignores a lock without the required fields", () => {
    fs.writeFileSync(lockPath, JSON.stringify({ oldPid: 123 }), "utf8");

    expect(readDaemonRestartLock(1_500, lockPath)).toBeNull();
  });
});
