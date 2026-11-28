// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import { afterEach, describe, expect, test } from "bun:test";

import {
  isScreenLocked,
  preferHookQuestionChannel,
  questionChannelPreference,
  setScreenLockedForTests,
} from "../../src/bridge/screen-lock.ts";

afterEach(() => {
  setScreenLockedForTests(false);
  delete process.env.CLI_BRIDGE_ASSUME_SCREEN_LOCKED;
  delete process.env.CLI_BRIDGE_LOCKED_SCREEN_QUESTIONS;
});

describe("questionChannelPreference", () => {
  test("defaults to auto and accepts either explicit channel", () => {
    expect(questionChannelPreference({})).toBe("auto");
    expect(questionChannelPreference({ CLI_BRIDGE_LOCKED_SCREEN_QUESTIONS: "hook" })).toBe("hook");
    expect(questionChannelPreference({ CLI_BRIDGE_LOCKED_SCREEN_QUESTIONS: " NATIVE " })).toBe("native");
    expect(questionChannelPreference({ CLI_BRIDGE_LOCKED_SCREEN_QUESTIONS: "nonsense" })).toBe("auto");
  });
});

describe("preferHookQuestionChannel", () => {
  test("follows the lock state when set to auto", () => {
    const env = { CLI_BRIDGE_LOCKED_SCREEN_QUESTIONS: "auto" };
    setScreenLockedForTests(false);
    expect(preferHookQuestionChannel(env)).toBe(false);
    setScreenLockedForTests(true);
    expect(preferHookQuestionChannel(env)).toBe(true);
  });

  test("forces a channel regardless of the lock state", () => {
    setScreenLockedForTests(true);
    expect(preferHookQuestionChannel({ CLI_BRIDGE_LOCKED_SCREEN_QUESTIONS: "native" })).toBe(false);
    setScreenLockedForTests(false);
    expect(preferHookQuestionChannel({ CLI_BRIDGE_LOCKED_SCREEN_QUESTIONS: "hook" })).toBe(true);
  });
});

describe("isScreenLocked", () => {
  test("honours the manual override before the probed value", () => {
    setScreenLockedForTests(true);
    process.env.CLI_BRIDGE_ASSUME_SCREEN_LOCKED = "0";
    expect(isScreenLocked()).toBe(false);
    process.env.CLI_BRIDGE_ASSUME_SCREEN_LOCKED = "1";
    setScreenLockedForTests(false);
    expect(isScreenLocked()).toBe(true);
  });

  test("auto mode trusts the override when the probe cannot run", () => {
    // The probe is macOS-only; the override is how other platforms and
    // unattended hosts opt into the hook channel.
    setScreenLockedForTests(false);
    expect(preferHookQuestionChannel({
      CLI_BRIDGE_ASSUME_SCREEN_LOCKED: "1",
      CLI_BRIDGE_LOCKED_SCREEN_QUESTIONS: "auto",
    })).toBe(true);
    expect(preferHookQuestionChannel({
      CLI_BRIDGE_ASSUME_SCREEN_LOCKED: "0",
      CLI_BRIDGE_LOCKED_SCREEN_QUESTIONS: "auto",
    })).toBe(false);
  });
});
