// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import { beforeEach, describe, expect, test } from "bun:test";
import { setLocale } from "../../src/i18n/index.ts";

import {
  buildClaudeFailureMessage,
  buildClaudeHookScript,
  buildClaudeHookSettings,
  buildClaudePermissionDecisionHookOutput,
  buildClaudePermissionApprovalRequest,
  CLAUDE_OUTBOUND_ATTACHMENT_DENY_MESSAGE,
  extractClaudeAssistantMessageText,
  extractClaudeResumeConversationId,
  extractClaudeTranscriptFinalReply,
  extractClaudeTranscriptLastAssistantText,
  extractClaudeTranscriptPromptsSince,
  extractClaudeTranscriptReplyBeforeRewind,
  extractClaudeTranscriptUserPrompts,
  findInjectedClaudePromptIndex,
  getClaudePermissionAutoResponse,
  getClaudeOutboundAttachmentDenyMessage,
  matchesInjectedClaudePrompt,
  normalizeClaudeAssistantMessage,
  parseClaudeHookPayload,
} from "../../src/bridge/claude-hooks.ts";

beforeEach(() => setLocale("en"));

describe("parseClaudeHookPayload", () => {
  test("parses JSON hook payloads", () => {
    expect(
      parseClaudeHookPayload(
        JSON.stringify({
          hook_event_name: "SessionStart",
          session_id: "session-123",
        }),
      ),
    ).toEqual({
      hook_event_name: "SessionStart",
      session_id: "session-123",
    });
  });

  test("returns null for invalid payloads", () => {
    expect(parseClaudeHookPayload("not-json")).toBeNull();
  });
});

describe("buildClaudeHookSettings", () => {
  test("registers the expected hook events", () => {
    const settings = buildClaudeHookSettings('"C:\\hook.cmd"') as {
      hooks: Record<string, unknown>;
    };

    expect(Object.keys(settings.hooks)).toEqual([
      "SessionStart",
      "SessionEnd",
      "UserPromptSubmit",
      "PermissionRequest",
      "Notification",
      "Stop",
      "StopFailure",
      "PreToolUse",
      "PostToolUse",
      "PostToolUseFailure",
      "PreCompact",
      "PostCompact",
      "SubagentStop",
    ]);
  });
});

describe("buildClaudeHookScript", () => {
  test("preserves stdout on Windows so Claude can read remote approval decisions", () => {
    const script = buildClaudeHookScript({
      platform: "win32",
      runtimeExecPath: "C:\\Program Files\\nodejs\\node.exe",
      hookEntryPath: "C:\\repo\\src\\bridge\\claude-hook.ts",
      hookPort: 43123,
      hookToken: "token-123",
    });

    expect(script).toContain('set "CLAUDE_WECHAT_HOOK_PORT=43123"');
    expect(script).toContain('set "CLAUDE_WECHAT_HOOK_TOKEN=token-123"');
    expect(script).toContain('2>nul');
    expect(script).not.toContain('>nul 2>nul');
  });

  test("switches Windows batch parsing to UTF-8 before lines that embed paths", () => {
    const script = buildClaudeHookScript({
      platform: "win32",
      runtimeExecPath: "C:\\Users\\张三\\node\\node.exe",
      hookEntryPath: "C:\\Users\\张三\\repo\\dist\\bridge\\claude-hook.js",
      hookPort: 43123,
      hookToken: "token-123",
    });

    const lines = script.split("\r\n");
    const chcpIndex = lines.findIndex((line) => line.startsWith("chcp 65001"));
    const commandIndex = lines.findIndex((line) => line.includes("claude-hook.js"));
    expect(chcpIndex).toBeGreaterThan(-1);
    expect(commandIndex).toBeGreaterThan(chcpIndex);
  });

  test("preserves stdout on POSIX so Claude can read remote approval decisions", () => {
    const script = buildClaudeHookScript({
      platform: "linux",
      runtimeExecPath: "/usr/local/bin/node",
      hookEntryPath: "/repo/src/bridge/claude-hook.ts",
      hookPort: 43123,
      hookToken: "token-123",
    });

    expect(script).toContain("export CLAUDE_WECHAT_HOOK_PORT='43123'");
    expect(script).toContain("export CLAUDE_WECHAT_HOOK_TOKEN='token-123'");
    expect(script).toContain("2>/dev/null || true");
    expect(script).not.toContain(">/dev/null 2>&1");
  });

  test("runs compiled hook entries without TypeScript stripping", () => {
    const script = buildClaudeHookScript({
      platform: "linux",
      runtimeExecPath: "/usr/local/bin/node",
      hookEntryPath: "/repo/dist/bridge/claude-hook.js",
      hookPort: 43123,
      hookToken: "token-123",
    });

    expect(script).toContain("/repo/dist/bridge/claude-hook.js");
    expect(script).not.toContain("--experimental-strip-types");
  });
});

describe("buildClaudePermissionApprovalRequest", () => {
  test("formats Bash permission requests", () => {
    expect(
      buildClaudePermissionApprovalRequest({
        tool_name: "Bash",
        tool_input: {
          command: "npm test",
        },
      }),
    ).toMatchObject({
      source: "cli",
      summary: "Claude permission is required for Bash.",
      commandPreview: "Bash: npm test",
      toolName: "Bash",
      detailLabel: "command",
      detailPreview: "npm test",
    });
  });

  test("summarizes ExitPlanMode plans instead of dumping raw JSON", () => {
    expect(
      buildClaudePermissionApprovalRequest({
        tool_name: "ExitPlanMode",
        tool_input: {
          plan: "# 示例任务：创建项目初始化脚本\n\n创建一个 Python 项目初始化脚本，用于快速设置新项目的基础结构。\n\n## 实现方案\n1. 创建主脚本",
        },
      }),
    ).toMatchObject({
      source: "cli",
      summary: "Claude permission is required for ExitPlanMode.",
      toolName: "ExitPlanMode",
      detailLabel: "plan",
      detailPreview:
        "示例任务：创建项目初始化脚本 - 创建一个 Python 项目初始化脚本，用于快速设置新项目的基础结构。",
      commandPreview:
        "ExitPlanMode: 示例任务：创建项目初始化脚本 - 创建一个 Python 项目初始化脚本，用于快速设置新项目的基础结构。",
    });
  });
});

describe("buildClaudePermissionDecisionHookOutput", () => {
  test("builds an allow decision for remote confirmation", () => {
    expect(JSON.parse(buildClaudePermissionDecisionHookOutput("confirm"))).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: {
          behavior: "allow",
        },
      },
    });
  });

  test("builds a deny decision for remote rejection", () => {
    expect(JSON.parse(buildClaudePermissionDecisionHookOutput("deny"))).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: {
          behavior: "deny",
          message: "Permission denied from WeChat bridge.",
          interrupt: false,
        },
      },
    });
  });

  test("uses a custom deny message when provided", () => {
    expect(JSON.parse(buildClaudePermissionDecisionHookOutput("deny", "Use the source path."))).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: {
          behavior: "deny",
          message: "Use the source path.",
          interrupt: false,
        },
      },
    });
  });
});

describe("getClaudeOutboundAttachmentDenyMessage", () => {
  test("denies file mutation tools targeting legacy WeChat outbound directories", () => {
    expect(
      getClaudeOutboundAttachmentDenyMessage({
        tool_name: "Write",
        tool_input: {
          file_path:
            "C:\\Users\\unlin\\.claude\\channels\\wechat\\outbound-attachments\\2026-05-22\\report.docx",
        },
      }),
    ).toBe(CLAUDE_OUTBOUND_ATTACHMENT_DENY_MESSAGE);
  });

  test("denies write-like Bash commands targeting outbound directories", () => {
    expect(
      getClaudeOutboundAttachmentDenyMessage({
        tool_name: "Bash",
        tool_input: {
          command:
            'cp "C:/Users/unlin/Desktop/report.docx" "C:/Users/unlin/.cli-bridge/outbound-attachments/2026-05-22/report.docx"',
        },
      }),
    ).toBe(CLAUDE_OUTBOUND_ATTACHMENT_DENY_MESSAGE);
  });

  test("allows source file references and non-mutating commands", () => {
    expect(
      getClaudeOutboundAttachmentDenyMessage({
        tool_name: "Write",
        tool_input: {
          file_path: "C:\\Users\\unlin\\Desktop\\report.docx",
        },
      }),
    ).toBeNull();
    expect(
      getClaudeOutboundAttachmentDenyMessage({
        tool_name: "Bash",
        tool_input: {
          command:
            'ls "C:/Users/unlin/.cli-bridge/outbound-attachments/2026-05-22"',
        },
      }),
    ).toBeNull();
  });
});

describe("getClaudePermissionAutoResponse", () => {
  const context = { workspace: "/repo", env: {} };
  const auto = (tool_name: string, tool_input: Record<string, unknown>, extra: Partial<ClaudeHookPayload> = {}) =>
    getClaudePermissionAutoResponse({ tool_name, tool_input, ...extra }, context);

  test("forwards everything to WeChat when strict approval mode is enabled", () => {
    const payload = { tool_name: "Read", tool_input: { file_path: "/repo/note.md" } };
    expect(getClaudePermissionAutoResponse(payload, { workspace: "/repo", env: { CLI_BRIDGE_STRICT_APPROVAL: "1" } })).toBeNull();
    expect(getClaudePermissionAutoResponse(payload, { workspace: "/repo", env: { CLI_BRIDGE_STRICT_APPROVAL: "" } }))
      .toMatchObject({ action: "confirm" });
  });

  test("auto-approves low-risk Bash searches and listings, even outside the workspace", () => {
    expect(auto("Bash", {
      command: 'find /c/Nonlinear/ob/ -type f -name "*.md" 2>/dev/null | xargs grep -l -i -E "reinforcement|RL" 2>/dev/null | head -10',
    })).toMatchObject({ action: "confirm" });
    expect(auto("Bash", { command: "ls -la /c/Nonlinear/ob 2>&1 | head -30" })).toMatchObject({ action: "confirm" });
    expect(auto("Bash", { command: "cat ~/.ssh/config" })).toMatchObject({ action: "confirm" });
  });

  test("auto-approves read tools, web access, and edits inside the workspace", () => {
    expect(auto("Read", { file_path: "/etc/hosts" })).toMatchObject({ action: "confirm" });
    expect(auto("Glob", { pattern: "**/*.md" })).toMatchObject({ action: "confirm" });
    expect(auto("WebFetch", { url: "https://example.com" })).toMatchObject({ action: "confirm" });
    expect(auto("Write", { file_path: "/repo/src/note.md" })).toMatchObject({ action: "confirm" });
    expect(auto("Edit", { file_path: "src/note.md" })).toMatchObject({ action: "confirm" });
  });

  test("keeps dangerous, outward, outside-workspace, MCP, and plan requests on the approval path", () => {
    expect(auto("Bash", { command: "rm -rf /tmp/demo" })).toBeNull();
    expect(auto("Bash", { command: "find /tmp/demo -type f -delete" })).toBeNull();
    expect(auto("Bash", { command: "npm publish --access public" })).toBeNull();
    expect(auto("Bash", { command: "echo hi > ~/.zshrc" })).toBeNull();
    expect(auto("Bash", { command: "npm test" }, { cwd: "/elsewhere" })).toMatchObject({ action: "confirm" });
    expect(auto("Bash", { command: "touch notes.txt" }, { cwd: "/elsewhere" })).toBeNull();
    expect(auto("Write", { file_path: "/Users/me/.zshrc" })).toBeNull();
    expect(auto("NotebookEdit", { notebook_path: "../other/n.ipynb" })).toBeNull();
    expect(auto("mcp__github__create_pull_request", { title: "x" })).toBeNull();
    expect(auto("ExitPlanMode", { plan: "do it" })).toBeNull();
    expect(auto("AskUserQuestion", { questions: [] })).toBeNull();
  });
});

describe("extractClaudeResumeConversationId", () => {
  test("extracts the resume conversation id from a transcript path", () => {
    expect(
      extractClaudeResumeConversationId(
        "C:\\Users\\tester\\.claude\\projects\\repo\\3622cdda-de96-4ba3-9982-66f1dd56c676.jsonl",
      ),
    ).toBe("3622cdda-de96-4ba3-9982-66f1dd56c676");
  });

  test("returns null when the transcript path is missing or malformed", () => {
    expect(extractClaudeResumeConversationId(undefined)).toBeNull();
    expect(extractClaudeResumeConversationId("C:\\tmp\\session.txt")).toBeNull();
  });
});

describe("normalizeClaudeAssistantMessage", () => {
  test("normalizes final replies", () => {
    expect(
      normalizeClaudeAssistantMessage({
        last_assistant_message: "Done.\r\n\r\nSummary",
      }),
    ).toBe("Done.\n\nSummary");
  });

  test("returns the placeholder when the hook omits the final reply", () => {
    expect(normalizeClaudeAssistantMessage({})).toBe("(no final reply)");
  });
});

describe("extractClaudeAssistantMessageText", () => {
  test("returns an empty string when the hook omits the final reply", () => {
    expect(extractClaudeAssistantMessageText({})).toBe("");
  });
});

describe("extractClaudeTranscriptFinalReply", () => {
  // A paragraph long enough (or structured enough) to carry real content, as
  // opposed to the one-line progress notes a tool-driven turn emits.
  const SUBSTANTIVE = [
    "I checked both documents and every paragraph about the warning.",
    "",
    "| # | where | now | becomes |",
    "|---|---|---|---|",
    "| 1 | 2.1 flow | no render and warn | no render |",
    "| 2 | 3.1.3 table | record a warning | nothing |",
    "",
    "The remaining warnings belong to failures, so they stay.",
  ].join("\n");
  const FULL_CHANGE_LIST = [
    "Here is the full change list:",
    "",
    "| # | where | now | becomes |",
    "|---|---|---|---|",
    "| 1 | 2.1 flow | no render and warn | no render |",
    "| 2 | 3.2.2 rules | record a warning | nothing |",
  ].join("\n");

  const userPrompt = (text: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      type: "user",
      message: { role: "user", content: text },
      ...extra,
    });
  const toolResult = () =>
    JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call_1", content: "ok" }],
      },
    });
  const assistantText = (text: string, stopReason: string | null = null) =>
    JSON.stringify({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text }], stop_reason: stopReason },
    });
  const assistantToolUse = () =>
    JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Inspecting files" },
          { type: "tool_use", id: "call_1", name: "Read", input: {} },
        ],
        stop_reason: "tool_use",
      },
    });

  test("extracts the last end-turn assistant text from a Claude transcript", () => {
    const transcript = [
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "thinking", thinking: "Inspecting files" }],
          stop_reason: null,
        },
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "call_1", name: "Read", input: {} }],
          stop_reason: "tool_use",
        },
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Recovered.\r\n\r\nSummary" }],
          stop_reason: "end_turn",
        },
      }),
      JSON.stringify({
        type: "last-prompt",
        lastPrompt: "hello",
      }),
    ].join("\n");

    expect(extractClaudeTranscriptFinalReply(transcript)).toBe("Recovered.\n\nSummary");
  });

  test("keeps the narration written before a tool call", () => {
    const transcript = [
      userPrompt("check the docs"),
      assistantText(FULL_CHANGE_LIST),
      assistantToolUse(),
      toolResult(),
      assistantText("Saved as a draft. Confirm the two points?", "end_turn"),
    ].join("\n");

    expect(extractClaudeTranscriptFinalReply(transcript)).toBe(
      `${FULL_CHANGE_LIST}\n\nSaved as a draft. Confirm the two points?`,
    );
  });

  test("stops at the operator prompt that opened the turn", () => {
    const transcript = [
      userPrompt("first question"),
      assistantText("Answer to the first question.", "end_turn"),
      userPrompt("second question"),
      assistantText(SUBSTANTIVE),
      assistantToolUse(),
      toolResult(),
      assistantText("Part two of the second answer.", "end_turn"),
    ].join("\n");

    expect(extractClaudeTranscriptFinalReply(transcript)).toBe(
      `${SUBSTANTIVE}\n\nPart two of the second answer.`,
    );
  });

  test("does not merge a completed earlier turn when the prompt is outside the tail", () => {
    const transcript = [
      assistantText("Answer from the previous turn.", "end_turn"),
      assistantText(SUBSTANTIVE),
      assistantToolUse(),
      toolResult(),
      assistantText("Closing line of the current turn.", "end_turn"),
    ].join("\n");

    expect(extractClaudeTranscriptFinalReply(transcript)).toBe(
      `${SUBSTANTIVE}\n\nClosing line of the current turn.`,
    );
  });

  test("reports only the tail while a turn is still streaming", () => {
    const transcript = [
      userPrompt("do the work"),
      assistantText("Starting the scan."),
      assistantToolUse(),
      toolResult(),
      assistantText("Half-written narration"),
    ].join("\n");

    expect(extractClaudeTranscriptFinalReply(transcript)).toBe("Half-written narration");
  });

  test("ignores sidechain assistant text", () => {
    const transcript = [
      userPrompt("delegate this"),
      assistantText(SUBSTANTIVE),
      JSON.stringify({
        type: "assistant",
        isSidechain: true,
        message: { role: "assistant", content: [{ type: "text", text: "Subagent chatter" }], stop_reason: "end_turn" },
      }),
      assistantText("The subagent finished.", "end_turn"),
    ].join("\n");

    expect(extractClaudeTranscriptFinalReply(transcript)).toBe(
      `${SUBSTANTIVE}\n\nThe subagent finished.`,
    );
  });

  test("treats a harness-injected skill body as part of the same turn", () => {
    const transcript = [
      userPrompt("handle the todo"),
      assistantText(SUBSTANTIVE),
      JSON.stringify({
        type: "user",
        isMeta: true,
        turnCompanion: true,
        message: { role: "user", content: [{ type: "text", text: "Base directory for this skill: /x" }] },
      }),
      assistantText("Done. The todo was closed.", "end_turn"),
    ].join("\n");

    expect(extractClaudeTranscriptFinalReply(transcript)).toBe(
      `${SUBSTANTIVE}\n\nDone. The todo was closed.`,
    );
  });

  test("returns null when the prompt produced no reply", () => {
    const transcript = [
      userPrompt("ping"),
      assistantText("No response requested.", "stop_sequence"),
    ].join("\n");

    expect(extractClaudeTranscriptFinalReply(transcript)).toBeNull();
  });

  test("drops one-line progress notes that carry no content", () => {
    const transcript = [
      userPrompt("handle the todo"),
      assistantText("先加载 skill。"),
      assistantToolUse(),
      toolResult(),
      assistantText(SUBSTANTIVE),
      assistantToolUse(),
      toolResult(),
      assistantText("Done, the todo is closed.", "end_turn"),
    ].join("\n");

    expect(extractClaudeTranscriptFinalReply(transcript)).toBe(
      `${SUBSTANTIVE}\n\nDone, the todo is closed.`,
    );
  });

  test("returns null when the turn wrote no text", () => {
    const transcript = [userPrompt("run it"), assistantToolUse(), toolResult()].join("\n");
    expect(extractClaudeTranscriptFinalReply(transcript)).toBeNull();
  });
});

describe("extractClaudeTranscriptReplyBeforeRewind", () => {
  const userEntry = (uuid: string, parentUuid: string | null, text: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      type: "user",
      uuid,
      parentUuid,
      isSidechain: false,
      message: { role: "user", content: text },
      ...extra,
    });

  const assistantEntry = (
    uuid: string,
    parentUuid: string | null,
    text: string,
    stopReason = "end_turn",
  ) =>
    JSON.stringify({
      type: "assistant",
      uuid,
      parentUuid,
      isSidechain: false,
      message: {
        role: "assistant",
        content: text ? [{ type: "text", text }] : [{ type: "thinking", thinking: "..." }],
        stop_reason: stopReason,
      },
    });

  const transcript = [
    userEntry("u1", null, "first"),
    assistantEntry("a1", "u1", "one"),
    userEntry("u2", "a1", "second"),
    assistantEntry("a2", "u2", "two"),
    userEntry("u3", "a2", "third"),
    assistantEntry("a3", "u3", "three"),
  ].join("\n");

  test("returns the reply before the message the rewind targets", () => {
    expect(extractClaudeTranscriptReplyBeforeRewind(transcript, 1)).toEqual({
      text: "two",
      depth: 1,
      anchorUuid: "u3",
    });
    expect(extractClaudeTranscriptReplyBeforeRewind(transcript, 2)).toEqual({
      text: "one",
      depth: 2,
      anchorUuid: "u3",
    });
  });

  test("returns no reply when the rewind removes the first exchange", () => {
    expect(extractClaudeTranscriptReplyBeforeRewind(transcript, 3)).toEqual({
      text: null,
      depth: 3,
      anchorUuid: "u3",
    });
  });

  test("does not count tool results, meta rows, or interrupted prompts as messages", () => {
    const withNoise = [
      userEntry("u1", null, "first"),
      assistantEntry("tool1", "u1", "", "tool_use"),
      JSON.stringify({
        type: "user",
        uuid: "tr1",
        parentUuid: "tool1",
        isSidechain: false,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "ok" }] },
      }),
      assistantEntry("a1", "tr1", "one"),
      userEntry("meta1", "a1", "<local-command-caveat>ignored</local-command-caveat>", { isMeta: true }),
      userEntry("int1", "meta1", "[Request interrupted by user]", { isMeta: false }),
      userEntry("u2", "int1", "second"),
      assistantEntry("a2", "u2", "two"),
    ].join("\n");

    expect(extractClaudeTranscriptReplyBeforeRewind(withNoise, 1)).toEqual({
      text: "one",
      depth: 1,
      anchorUuid: "u2",
    });
  });

  test("keeps counting across rewinds that happen before a new turn", () => {
    const first = extractClaudeTranscriptReplyBeforeRewind(transcript, 1)!;
    const second = extractClaudeTranscriptReplyBeforeRewind(transcript, 1, first)!;
    const third = extractClaudeTranscriptReplyBeforeRewind(transcript, 1, second)!;

    expect(first.text).toBe("two");
    expect(second).toEqual({ text: "one", depth: 2, anchorUuid: "u3" });
    expect(third).toEqual({ text: null, depth: 3, anchorUuid: "u3" });
  });

  test("starts counting afresh when a new message has been written", () => {
    const nextTurn = [
      transcript,
      userEntry("u4", "a3", "fourth"),
      assistantEntry("a4", "u4", "four"),
    ].join("\n");

    expect(
      extractClaudeTranscriptReplyBeforeRewind(nextTurn, 1, { anchorUuid: "u3", depth: 2 }),
    ).toEqual({ text: "three", depth: 1, anchorUuid: "u4" });
  });

  test("returns null when the index exceeds the transcript", () => {
    expect(extractClaudeTranscriptReplyBeforeRewind(transcript, 4)).toBeNull();
  });
});

describe("extractClaudeTranscriptUserPrompts", () => {
  const userEntry = (uuid: string, parentUuid: string | null, text: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      type: "user",
      uuid,
      parentUuid,
      isSidechain: false,
      message: { role: "user", content: text },
      ...extra,
    });

  const assistantEntry = (uuid: string, parentUuid: string | null, text: string) =>
    JSON.stringify({
      type: "assistant",
      uuid,
      parentUuid,
      isSidechain: false,
      message: { role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn" },
    });

  test("lists the live chain's prompts oldest first and skips tool noise", () => {
    const transcript = [
      userEntry("u1", null, "first"),
      assistantEntry("a1", "u1", "one"),
      JSON.stringify({
        type: "user",
        uuid: "tr1",
        parentUuid: "a1",
        isSidechain: false,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "ok" }] },
      }),
      assistantEntry("a2", "tr1", "two"),
      userEntry("meta1", "a2", "<local-command-caveat>ignored</local-command-caveat>", { isMeta: true }),
      userEntry("int1", "meta1", "[Request interrupted by user]"),
      userEntry("u2", "int1", "second"),
      assistantEntry("a3", "u2", "three"),
    ].join("\n");

    expect(extractClaudeTranscriptUserPrompts(transcript)).toEqual(["first", "second"]);
  });

  test("walks the parent chain so rewound rows are ignored", () => {
    // u2/a2 were rewound away: the file keeps them, but the chain from the
    // newest row no longer reaches them.
    const transcript = [
      userEntry("u1", null, "first"),
      assistantEntry("a1", "u1", "one"),
      userEntry("u2", "a1", "rewound"),
      assistantEntry("a2", "u2", "dropped"),
      userEntry("u3", "a1", "second"),
      assistantEntry("a3", "u3", "two"),
    ].join("\n");

    expect(extractClaudeTranscriptUserPrompts(transcript)).toEqual(["first", "second"]);
  });
});

describe("buildClaudeFailureMessage", () => {
  test("prefers rendered error text when present", () => {
    expect(
      buildClaudeFailureMessage({
        last_assistant_message: "API Error: Rate limit reached",
        error_details: "429 Too Many Requests",
      }),
    ).toContain("API Error: Rate limit reached");
  });
});

describe("findInjectedClaudePromptIndex", () => {
  test("matches recent injected prompts", () => {
    const now = Date.now();
    expect(
      findInjectedClaudePromptIndex(
        "Review the README",
        [{ normalizedText: "Review the README", createdAtMs: now - 1000 }],
        now,
      ),
    ).toBe(0);
  });

  test("ignores stale prompts", () => {
    const now = Date.now();
    expect(
      findInjectedClaudePromptIndex(
        "Review the README",
        [{ normalizedText: "Review the README", createdAtMs: now - 20_000 }],
        now,
      ),
    ).toBe(-1);
  });

  test("matches a slash command reported inside Claude's command wrapper", () => {
    const now = Date.now();
    expect(
      findInjectedClaudePromptIndex(
        "<command-name>/compact</command-name>             <command-message>compact</command-message>             <command-args></command-args>",
        [{ normalizedText: "/compact", createdAtMs: now - 1_000 }],
        now,
      ),
    ).toBe(0);
  });

  test("matches a multi-line paste reported inside Claude's pasted_content wrapper", () => {
    const now = Date.now();
    const injected = "第一行\n第二行\n第三行";
    expect(
      findInjectedClaudePromptIndex(
        `\n\n<pasted_content id="2dde">\n${injected}\n</pasted_content id="2dde">\n`,
        [{ normalizedText: injected, createdAtMs: now - 1_000 }],
        now,
      ),
    ).toBe(0);
  });
});

describe("Claude transcript helpers", () => {
  function transcript(entries: unknown[]): string {
    return entries.map((entry) => JSON.stringify(entry)).join("\n");
  }

  test("the last assistant text after the last prompt is the question context", () => {
    const raw = transcript([
      { type: "user", message: { role: "user", content: "处理一下权限审批" }, timestamp: "2026-11-28T01:12:39.305Z" },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "我先确认环境登录态。" }] }, timestamp: "2026-11-28T01:12:44.144Z" },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "本单已判完，结论如下：" }] }, timestamp: "2026-11-28T01:15:20.157Z" },
      { type: "user", isMeta: true, message: { role: "user", content: "<task-notification>x</task-notification>" } },
    ]);
    expect(extractClaudeTranscriptLastAssistantText(raw)).toBe("本单已判完，结论如下：");
  });

  test("assistant text from before the newest prompt is not reused as context", () => {
    const raw = transcript([
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "上一轮的回复" }] } },
      { type: "user", message: { role: "user", content: "新问题" }, timestamp: "2026-11-28T02:00:00.000Z" },
    ]);
    expect(extractClaudeTranscriptLastAssistantText(raw)).toBeNull();
  });

  test("prompts written since the injection carry the delivered text", () => {
    const raw = transcript([
      { type: "user", message: { role: "user", content: "旧消息" }, timestamp: "2026-11-28T01:00:00.000Z" },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", content: "x" }] }, timestamp: "2026-11-28T01:10:00.000Z" },
      { type: "user", message: { role: "user", content: '\n\n<pasted_content id="2dde">\n新消息\n</pasted_content id="2dde">\n' }, timestamp: "2026-11-28T01:19:05.660Z" },
    ]);
    const prompts = extractClaudeTranscriptPromptsSince(raw, Date.parse("2026-11-28T01:19:00.000Z"));
    expect(prompts.map((prompt) => prompt.text)).toEqual(['<pasted_content id="2dde">\n新消息\n</pasted_content id="2dde">']);
    expect(matchesInjectedClaudePrompt(prompts[0]!.text, "新消息")).toBe(true);
  });
});
