// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import { setLocale } from "../../src/i18n/index.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createBridgeAdapter } from "../../src/bridge/bridge-adapters.ts";
import { setScreenLockedForTests } from "../../src/bridge/screen-lock.ts";

beforeEach(() => setLocale("en"));
afterEach(() => { delete process.env.CLI_BRIDGE_CLAUDE_QUESTIONS; });

const payload = {
  hook_event_name: "PreToolUse",
  tool_name: "AskUserQuestion",
  tool_use_id: "question-tool",
  tool_input: {
    questions: [
      { header: "水果", question: "选哪些水果？", multiSelect: true,
        options: [{ label: "苹果", description: "甲" }, { label: "香蕉", description: "乙" }] },
      { header: "环境", question: "部署到哪个环境？", multiSelect: false,
        options: [{ label: "dev", description: "开发" }, { label: "prod", description: "生产" }] },
    ],
  },
};

/**
 * A companion adapter with a PTY-shaped terminal: `visible` decides whether the
 * adapter is allowed to drive Claude's own question panel.
 */
function companion(options: { visible: boolean }) {
  const adapter = createBridgeAdapter({ kind: "claude", command: "claude", cwd: process.cwd(), renderMode: "companion" }) as any;
  const events: any[] = [];
  const replies: any[] = [];
  adapter.setEventSink((event: any) => events.push(event));
  adapter.state.status = "busy";
  adapter.state.activeTurnOrigin = "wechat";
  if (options.visible) {
    adapter.pty = { write() {}, resize() {} };
    adapter.writeToPty = () => {};
  }
  const typed: { answers: Record<string, string[]> }[] = [];
  adapter.questionPicker.answer = async (_request: any, answers: Record<string, string[]>) => {
    typed.push({ answers });
  };
  const socket = {
    destroyed: false,
    writableEnded: false,
    end(reply: string) { replies.push(JSON.parse(reply)); },
    destroy() {},
  };
  const ask = (id: string, input: any = payload) =>
    adapter.handleClaudeHookEnvelope({ requestId: id, rawPayload: JSON.stringify(input), socket });
  return { adapter, events, replies, typed, ask };
}

describe("Claude questions on the native panel", () => {
  test("answers the hook at once and types remote answers into the panel", async () => {
    const { adapter, replies, typed, ask } = companion({ visible: true });
    ask("first");
    // The hook is released immediately so Claude renders its own panel.
    expect(replies).toEqual([{ requestId: "first" }]);
    expect(adapter.getState()).toMatchObject({ status: "awaiting_input" });
    expect(typed).toHaveLength(0);

    expect(await adapter.submitUserInput({ q1: ["苹果", "香蕉"], q2: ["prod"] }, "first")).toBe(true);
    expect(typed).toEqual([{ answers: { q1: ["苹果", "香蕉"], q2: ["prod"] } }]);
    expect(adapter.getState().pendingUserInput).toBeNull();
    expect(adapter.pendingHookUserInputs.size).toBe(0);
  });

  test("drops a question when typing fails so later messages are not swallowed", async () => {
    // While a question is pending, every plain message is treated as its
    // answer. Keeping the entry after the keystrokes failed would make the
    // operator's next messages disappear into a panel that cannot take them.
    const { adapter, events, ask } = companion({ visible: true });
    ask("first");
    adapter.questionPicker.answer = async () => { throw new Error("panel changed"); };
    expect(await adapter.submitUserInput({ q1: ["苹果"], q2: ["prod"] }, "first")).toBe(false);
    expect(adapter.getState().pendingUserInput).toBeNull();
    expect(adapter.pendingHookUserInputs.size).toBe(0);
    const notice = events.find((event) => event.type === "notice");
    expect(notice.level).toBe("warning");
    expect(notice.text).toContain("panel changed");
  });

  test("a closed hook socket does not drop a native question", () => {
    const { adapter, events, ask } = companion({ visible: true });
    const requestId = "first";
    ask(requestId);
    adapter.handleClosedClaudeHookUserInput(requestId);
    expect(adapter.getState().pendingUserInput?.requestId).toBe(requestId);
    expect(events.some((event) => event.type === "notice" && /expired or disconnected/.test(event.text))).toBe(false);
  });

  test("without a visible terminal the hook is held open and answered with updatedInput", async () => {
    const { adapter, replies, typed, ask } = companion({ visible: false });
    ask("first");
    expect(replies).toHaveLength(0);
    expect(await adapter.submitUserInput({ q1: ["苹果"], q2: ["prod"] }, "first")).toBe(true);
    expect(typed).toHaveLength(0);
    expect(JSON.parse(replies[0].stdout).hookSpecificOutput).toMatchObject({
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      updatedInput: { answers: { "选哪些水果？": "苹果", "部署到哪个环境？": "prod" } },
    });
  });

  test("the hook mode switch restores hook-held questions even with a terminal", async () => {
    process.env.CLI_BRIDGE_CLAUDE_QUESTIONS = "hook";
    const { adapter, replies, typed, ask } = companion({ visible: true });
    ask("first");
    expect(replies).toHaveLength(0);
    expect(await adapter.submitUserInput({ q1: ["苹果"], q2: ["prod"] }, "first")).toBe(true);
    expect(typed).toHaveLength(0);
    expect(replies[0].stdout).toBeTruthy();
  });

  test("a locked screen holds the hook open instead of drawing a panel", async () => {
    // Keystrokes cannot reach a panel under a lock screen, and once the hook
    // is answered it cannot be held again — so the channel is chosen here.
    setScreenLockedForTests(true);
    try {
      const { adapter, replies, typed, ask } = companion({ visible: true });
      ask("first");
      expect(replies).toHaveLength(0);
      expect(await adapter.submitUserInput({ q1: ["苹果"], q2: ["prod"] }, "first")).toBe(true);
      expect(typed).toHaveLength(0);
      expect(replies[0].stdout).toBeTruthy();
    } finally {
      setScreenLockedForTests(false);
    }
  });

  test("a PermissionRequest fallback never uses the native panel", () => {
    const { adapter, replies, ask } = companion({ visible: true });
    ask("fallback", { ...payload, hook_event_name: "PermissionRequest" });
    expect(replies).toHaveLength(0);
    expect(adapter.pendingHookUserInputs.get("fallback")?.nativePanel).toBeUndefined();
  });

  test("PostToolUse from the local terminal clears the remote question silently", () => {
    const { adapter, events, ask } = companion({ visible: true });
    ask("first");
    ask("post", { hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", tool_use_id: "question-tool" });
    expect(adapter.getState().pendingUserInput).toBeNull();
    expect(adapter.pendingHookUserInputs.size).toBe(0);
    expect(events.some((event) => event.type === "notice" && /expired or disconnected/.test(event.text))).toBe(false);
  });
});
