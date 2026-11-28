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
  formatClaudeTokenCount,
  parseClaudeContextWindow,
  readLastClaudeUsage,
} from "../../src/bridge/bridge-adapters.claude.ts";

const tempDirectories: string[] = [];

function tempTranscript(content: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-usage-test-"));
  tempDirectories.push(directory);
  const filePath = path.join(directory, "session.jsonl");
  fs.writeFileSync(filePath, content, "utf8");
  return filePath;
}

afterEach(() => {
  while (tempDirectories.length > 0) {
    fs.rmSync(tempDirectories.pop()!, { recursive: true, force: true });
  }
});

describe("Claude transcript context usage", () => {
  test("reads the last assistant usage", () => {
    const filePath = tempTranscript([
      JSON.stringify({
        type: "assistant",
        message: { usage: { input_tokens: 1 } },
      }),
      JSON.stringify({ type: "user", message: { content: "hi" } }),
      JSON.stringify({
        type: "assistant",
        message: {
          usage: {
            input_tokens: 343,
            cache_read_input_tokens: 604288,
            cache_creation_input_tokens: 0,
          },
        },
      }),
    ].join("\n") + "\n");

    expect(readLastClaudeUsage(filePath)).toEqual({
      input_tokens: 343,
      cache_read_input_tokens: 604288,
      cache_creation_input_tokens: 0,
    });
  });

  test("parses the context window from the footer detail", () => {
    expect(parseClaudeContextWindow("0/1.0M")).toBe(1_000_000);
    expect(parseClaudeContextWindow("15k/200k")).toBe(200_000);
    expect(parseClaudeContextWindow("")).toBeNull();
  });

  test("formats token counts", () => {
    expect(formatClaudeTokenCount(604631)).toBe("604.6k");
    expect(formatClaudeTokenCount(1_000_000)).toBe("1.0M");
  });
});
