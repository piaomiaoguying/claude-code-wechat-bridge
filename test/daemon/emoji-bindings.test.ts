// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import { describe, expect, test } from "bun:test";

import {
  DEFAULT_EMOJI_BINDINGS,
  resolveEmojiCommand,
} from "../../src/daemon/emoji-bindings.ts";

// A fixed map keeps the test independent of the operator's binding file.
const BINDINGS = new Map([["[ok]", "/confirm"]]);

describe("resolveEmojiCommand", () => {
  test("one emoji runs the command without an index", () => {
    expect(resolveEmojiCommand("[OK]", BINDINGS)).toEqual({
      command: "/confirm",
      remainder: "",
    });
  });

  test("two copies select the first entry", () => {
    expect(resolveEmojiCommand("[OK][OK]", BINDINGS)).toEqual({
      command: "/confirm",
      remainder: "1",
    });
  });

  test("four copies select the third entry", () => {
    expect(resolveEmojiCommand("[OK][OK][OK][OK]", BINDINGS)).toEqual({
      command: "/confirm",
      remainder: "3",
    });
  });

  test("copies separated by spaces still count", () => {
    expect(resolveEmojiCommand("[OK] [OK] [OK]", BINDINGS)).toEqual({
      command: "/confirm",
      remainder: "2",
    });
  });

  test("a number after one emoji keeps its old meaning", () => {
    expect(resolveEmojiCommand("[OK] 2", BINDINGS)).toEqual({
      command: "/confirm",
      remainder: "2",
    });
  });

  test("other text after the emoji is not an index", () => {
    expect(resolveEmojiCommand("[OK] downloads", BINDINGS)).toEqual({
      command: "/confirm",
      remainder: "downloads",
    });
  });
});

describe("open repeat grammar", () => {
  const OPEN = new Map([["[色]", "/open"]]);

  test("one copy opens in the home workspace", () => {
    expect(resolveEmojiCommand("[色]", OPEN)).toEqual({
      command: "/open",
      remainder: "",
    });
  });

  test("two copies open in the selected window's directory", () => {
    expect(resolveEmojiCommand("[色][色]", OPEN)).toEqual({
      command: "/open",
      remainder: "here",
    });
  });

  test("three copies fall through to the usage reply", () => {
    expect(resolveEmojiCommand("[色][色][色]", OPEN)).toEqual({
      command: "/open",
      remainder: "3",
    });
  });
});

describe("default bindings", () => {
  const defaults = new Map(
    Object.entries(DEFAULT_EMOJI_BINDINGS)
      .map(([emoji, command]) => [emoji.toLowerCase(), command] as const),
  );

  test("the goodbye emoji closes a window instead of stopping the daemon", () => {
    expect(DEFAULT_EMOJI_BINDINGS["[再见]"]).toBe("/close");
    expect(resolveEmojiCommand("[再见]", defaults)).toEqual({
      command: "/close",
      remainder: "",
    });
  });

  test("default bindings only route to Claude Code commands", () => {
    expect(DEFAULT_EMOJI_BINDINGS["[拥抱]"]).toBe("/claude");
    expect(Object.values(DEFAULT_EMOJI_BINDINGS)).not.toContain("/codex");
    expect(Object.values(DEFAULT_EMOJI_BINDINGS)).not.toContain("/opencode");
    expect(Object.values(DEFAULT_EMOJI_BINDINGS)).not.toContain("/pi");
  });

  test("repeating the goodbye emoji names the window to close", () => {
    expect(resolveEmojiCommand("[再见][再见]", defaults)).toEqual({
      command: "/close",
      remainder: "1",
    });
  });
});
