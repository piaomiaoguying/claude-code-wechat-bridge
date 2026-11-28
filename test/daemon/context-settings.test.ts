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
  readContextUsageOnReply,
  writeContextUsageOnReply,
} from "../../src/daemon/context-settings.ts";

const tempDirectories: string[] = [];

function tempFile(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "context-settings-test-"));
  tempDirectories.push(directory);
  return path.join(directory, "context-settings.json");
}

afterEach(() => {
  while (tempDirectories.length > 0) {
    fs.rmSync(tempDirectories.pop()!, { recursive: true, force: true });
  }
});

describe("context settings", () => {
  test("persists the reply usage switch", () => {
    const filePath = tempFile();
    expect(readContextUsageOnReply(filePath)).toBe(false);

    writeContextUsageOnReply(true, filePath);
    expect(readContextUsageOnReply(filePath)).toBe(true);

    writeContextUsageOnReply(false, filePath);
    expect(readContextUsageOnReply(filePath)).toBe(false);
  });

  test("treats a broken file as off", () => {
    const filePath = tempFile();
    fs.writeFileSync(filePath, "{not json", "utf8");
    expect(readContextUsageOnReply(filePath)).toBe(false);
  });
});
