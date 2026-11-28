// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { parseBridgeControlCommand } from "../../src/core/bridge-control.ts";
import { formatFullHelpText } from "../../src/daemon/control-commands.ts";
import { resolveEmojiCommand } from "../../src/daemon/emoji-bindings.ts";
import { setLocale } from "../../src/i18n/index.ts";

const SINGLE: Parameters<typeof formatFullHelpText>[0]["mode"] = {
  kind: "single",
  anchorCwd: "/tmp/project",
  adapter: "claude",
};

beforeEach(() => {
  setLocale("zh");
});

afterEach(() => {
  setLocale("zh");
});

describe("/help parsing", () => {
  test("a bare /help stays the short help", () => {
    expect(parseBridgeControlCommand("/help")).toEqual({ type: "help" });
  });

  test("two help emoji and explicit arguments request the full list", () => {
    expect(resolveEmojiCommand("[疑问][疑问]", new Map([["[疑问]", "/help"]]))).toEqual({
      command: "/help",
      remainder: "1",
    });
    for (const text of ["/help 1", "/help 2", "/help all", "/help full", "/help 完整"]) {
      expect(parseBridgeControlCommand(text)).toEqual({ type: "help", full: true });
    }
  });

  test("/last and its aliases resend the previous reply", () => {
    for (const text of ["/last", "/last-reply", "/lastreply", "/LAST"]) {
      expect(parseBridgeControlCommand(text)).toEqual({ type: "last_reply" });
    }
  });
});

describe("formatFullHelpText", () => {
  test("groups bridge commands and lists Claude Code built-ins once", () => {
    const text = formatFullHelpText({ mode: SINGLE, activeAdapter: "claude" });
    expect(text).toContain("斜杠命令全集");
    expect(text).toContain("【会话】");
    expect(text).toContain("【窗口】");
    expect(text).toContain("【审批与回答】");
    expect(text).toContain("/claude [prompt]");
    expect(text).not.toContain("/codex");
    expect(text).not.toContain("/opencode");
    expect(text).not.toContain("/pi");
    expect(text).toContain("【Claude Code 内置命令】");
    expect(text).toContain("/last");
    expect(text).toContain("/compact");
    expect(text).toContain("/permissions");
    // Commands the bridge parses itself must not be advertised twice.
    expect(text.match(/\/cd\b/g)).toHaveLength(1);
    expect(text.match(/\/model\b/g)).toHaveLength(1);
    expect(text.match(/\/mode\b/g)).toHaveLength(1);
  });

  test("marks commands the current mode does not allow", () => {
    const single = formatFullHelpText({ mode: SINGLE, activeAdapter: "claude" });
    expect(single).not.toContain("/open [new|here] — 在默认工作区或当前目录新开干净会话（/open here）；已有窗口时也新开（当前模式不可用）");
    const multiType = formatFullHelpText({
      mode: { kind: "multi_type", anchorCwd: "/tmp/project" },
      activeAdapter: "claude",
    });
    expect(multiType).toContain("/open [new|here] — 在默认工作区或当前目录新开干净会话（/open here）；已有窗口时也新开（当前模式不可用）");
  });

  test("omits the Claude Code section for other CLIs", () => {
    const text = formatFullHelpText({ mode: SINGLE, activeAdapter: "codex" });
    expect(text).not.toContain("【Claude Code 内置命令】");
    expect(text).toContain("当前 CLI：Codex");
  });

  test("renders in English when the bridge language is English", () => {
    setLocale("en");
    const text = formatFullHelpText({ mode: SINGLE, activeAdapter: "claude" });
    expect(text).toContain("All slash commands");
    expect(text).toContain("[Claude Code built-in commands]");
    expect(text).toContain("CLI: Claude Code");
  });
});
