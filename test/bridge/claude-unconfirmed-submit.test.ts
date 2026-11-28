// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
//
// A session that has just started can swallow the message typed into it: the
// SessionStart hook fires before the composer accepts text, the text lands in
// the PTY, and no UserPromptSubmit follows. These cover the three defences —
// holding input past SessionStart, a longer Enter budget, and re-typing the
// message when every spare Enter is swallowed.
import { setLocale } from "../../src/i18n/index.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createBridgeAdapter } from "../../src/bridge/bridge-adapters.ts";

beforeEach(() => setLocale("en"));
afterEach(() => setLocale("en"));

/** An adapter wired to a fake PTY that records every write. */
function companion() {
  const adapter = createBridgeAdapter({
    kind: "claude",
    command: "claude",
    cwd: process.cwd(),
    renderMode: "companion",
  }) as any;
  const writes: string[] = [];
  const events: any[] = [];
  adapter.setEventSink((event: any) => events.push(event));
  adapter.renderLocalOutput = () => undefined;
  adapter.state.status = "busy";
  adapter.pty = {
    pid: 1234,
    write(value: string) {
      writes.push(value);
    },
    kill() {},
  };
  return { adapter, writes, events };
}

describe("unconfirmed remote submissions", () => {
  test("holds new input for a moment after SessionStart", async () => {
    const { adapter } = companion();
    // Claude is up, but its composer is still settling: SessionStart must not
    // open the gate on its own.
    adapter.handleClaudeHookEnvelope({
      requestId: "start",
      rawPayload: JSON.stringify({ hook_event_name: "SessionStart", session_id: "s1" }),
      socket: { destroyed: false, writableEnded: false, end() {}, destroy() {} },
    });
    expect(adapter.interactiveReady).toBe(false);

    adapter.markInteractiveReady();
    expect(adapter.interactiveReady).toBe(true);
  });

  test("re-types a message Claude never acknowledged", async () => {
    const { adapter, writes } = companion();
    adapter.armRemoteSubmitRetry("请验证一下");
    adapter.pendingInjectedInputs.push({ normalizedText: "请验证一下", createdAtMs: Date.now() });

    // Every spare Enter is swallowed; the recovery path clears the composer
    // and types the message again rather than leaving it stranded.
    adapter.recoverUnconfirmedRemoteInput("请验证一下");
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(writes).toContain("\u0015");
    expect(writes.some((value: string) => value.includes("请验证一下"))).toBe(true);
  });

  test("stops re-typing after the recovery limit and warns the operator", async () => {
    const { adapter, events } = companion();
    adapter.unconfirmedRecoveryAttempts = 2;
    adapter.pendingInjectedInputs.push({ normalizedText: "hi", createdAtMs: Date.now() });

    adapter.recoverUnconfirmedRemoteInput("hi");

    expect(events.some((event) => event.type === "notice" && event.level === "warning")).toBe(true);
    expect(adapter.unconfirmedRecoveryAttempts).toBe(0);
  });

  test("an acknowledged message resets the recovery budget", async () => {
    const { adapter } = companion();
    adapter.unconfirmedRecoveryAttempts = 2;
    adapter.pendingInjectedInputs.push({ normalizedText: "继续", createdAtMs: Date.now() });
    adapter.handleClaudeUserPromptSubmit({ prompt: "继续" });
    expect(adapter.unconfirmedRecoveryAttempts).toBe(0);
  });
});
