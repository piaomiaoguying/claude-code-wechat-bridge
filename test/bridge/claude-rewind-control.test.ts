// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import { describe, expect, test } from "bun:test";

import {
  fillRewindNotePreviews,
  parseClaudeRestoreOptions,
  parseClaudeRewindPicker,
} from "../../src/bridge/claude-rewind-control.ts";

const PICKER = [
  "  Rewind",
  "",
  "  Restore the code and/or conversation to the point before…",
  "",
  "    reply with the single word ok",
  "    ⚠ No code restore",
  "",
  "  ❯ (current)",
  "",
  "  Enter to continue · Esc to cancel",
].join("\n");

/** Claude Code 2.1.330 drops "code and/or" from the picker subtitle. */
const PICKER_2_1_330 = [
  "  Rewind",
  "",
  "  Restore the conversation to the point before…",
  "",
  "    older prompt",
  "  ❯ newer prompt",
  "    ⚠ No code restore",
  "",
  "    (current)",
  "",
  "  Enter to continue · Esc to cancel",
].join("\n");

const PICKER_WITH_HISTORY = [
  "  Rewind",
  "",
  "  Restore the code and/or conversation to the point before…",
  "",
  "    older prompt",
  "  ❯ newer prompt",
  "    ⚠ No code restore",
  "",
  "    (current)",
  "",
  "  Enter to continue · Esc to cancel",
].join("\n");

const PICKER_WITH_SUMMARIES = [
  "  Rewind",
  "",
  "  Restore the code and/or conversation to the point before…",
  "",
  "    提交吧",
  "    No code changes",
  "",
  "  ❯ 再问我几个问题",
  "    slot-event-forwarder.ts +1 -1",
  "",
  "    重启并恢复两个会话",
  "    2 files changed +35",
  "",
  "    (current)",
  "",
  "  Enter to continue · Esc to cancel",
].join("\n");

const RESTORE_OPTIONS = [
  "  Rewind",
  "",
  "  Confirm you want to restore the conversation to the point before you sent this message:",
  "",
  "  │ reply with the single word ok",
  "  │ (1m ago)",
  "",
  "  This message and everything after it will be removed.",
  "  The code will be unchanged.",
  "",
  "  ❯ 1. Restore conversation",
  "    2. Summarize from here",
  "    3. Summarize up to here",
  "    4. Never mind",
].join("\n");

/** Claude Code 2.1.326+ heading; the numbered options are unchanged. */
const RESTORE_OPTIONS_NEW_HEADING = [
  "  Rewind",
  "",
  "  Restore to the point before you sent this message:",
  "",
  "  │ reply with the word second",
  "  │ (26s ago)",
  "",
  "  The conversation goes back to before this message.",
  "  The code will be unchanged.",
  "",
  "  ❯ 1. Restore conversation",
  "    2. Summarize from here",
  "    3. Summarize up to here",
  "    4. Never mind",
].join("\n");

/** Claude Code 2.1.330 heading when only the conversation can be restored. */
const RESTORE_OPTIONS_2_1_330_HEADING = [
  "  Rewind",
  "",
  "  Restore the conversation to the point before…",
  "",
  "  │ reply with the word second",
  "  │ (26s ago)",
  "",
  "  The conversation goes back to before this message.",
  "  The code will be unchanged.",
  "",
  "  ❯ 1. Restore conversation",
  "    2. Never mind",
].join("\n");

/** Claude Code 2.1.330 heading when code and conversation can be restored. */
const RESTORE_OPTIONS_2_1_330_BOTH = [
  "  Rewind",
  "",
  "  Restore the code and/or conversation to the point before…",
  "",
  "  │ reply with the word second",
  "  │ (26s ago)",
  "",
  "  The conversation goes back to before this message.",
  "",
  "  ❯ 1. Restore code and conversation",
  "    2. Restore conversation",
  "    3. Restore code",
  "    4. Never mind",
].join("\n");

/** Claude Code 2.1.330 summary lines that carry no message text. */
const PICKER_2_1_330_SUMMARIES = [
  "  Rewind",
  "",
  "  Restore the code and/or conversation to the point before…",
  "",
  "    提交吧",
  "    Code changes unknown",
  "",
  "  ❯ 继续",
  "    test_customer_study.py +31",
  "",
  "    继续",
  "    02_长耗时离线任务性能分析.md +12 -3",
  "",
  "    No code restore",
  "    2 files changed, can't restore 3 more",
  "",
  "    (current)",
  "",
  "  Enter to continue · Esc to cancel",
].join("\n");

describe("parseClaudeRewindPicker", () => {
  test("reads message rows and ignores the current entry", () => {
    expect(parseClaudeRewindPicker(PICKER)).toEqual([
      { preview: "reply with the single word ok", focused: false },
    ]);
  });

  test("keeps history order and the focused row", () => {
    expect(parseClaudeRewindPicker(PICKER_WITH_HISTORY)).toEqual([
      { preview: "older prompt", focused: false },
      { preview: "newer prompt", focused: true },
    ]);
  });

  test("ignores the 2.1.330 picker subtitle", () => {
    expect(parseClaudeRewindPicker(PICKER_2_1_330)).toEqual([
      { preview: "older prompt", focused: false },
      { preview: "newer prompt", focused: true },
    ]);
  });

  test("skips the gray change summary under each message", () => {
    expect(parseClaudeRewindPicker(PICKER_WITH_SUMMARIES)).toEqual([
      { preview: "提交吧", focused: false },
      { preview: "再问我几个问题", focused: true },
      { preview: "重启并恢复两个会话", focused: false },
    ]);
  });

  test("skips every 2.1.330 summary wording, including Code changes unknown", () => {
    expect(parseClaudeRewindPicker(PICKER_2_1_330_SUMMARIES)).toEqual([
      { preview: "提交吧", focused: false },
      { preview: "继续", focused: true },
      { preview: "继续", focused: false },
    ]);
  });
});

describe("parseClaudeRestoreOptions", () => {
  test("reads the numbered restore menu", () => {
    expect(parseClaudeRestoreOptions(RESTORE_OPTIONS)).toEqual([
      { index: 1, label: "Restore conversation", focused: true },
      { index: 2, label: "Summarize from here", focused: false },
      { index: 3, label: "Summarize up to here", focused: false },
      { index: 4, label: "Never mind", focused: false },
    ]);
  });

  test("reads the menu with the 2.1.326+ heading", () => {
    expect(parseClaudeRestoreOptions(RESTORE_OPTIONS_NEW_HEADING)).toEqual([
      { index: 1, label: "Restore conversation", focused: true },
      { index: 2, label: "Summarize from here", focused: false },
      { index: 3, label: "Summarize up to here", focused: false },
      { index: 4, label: "Never mind", focused: false },
    ]);
  });

  test("reads the menu with the 2.1.330 conversation-only heading", () => {
    expect(parseClaudeRestoreOptions(RESTORE_OPTIONS_2_1_330_HEADING)).toEqual([
      { index: 1, label: "Restore conversation", focused: true },
      { index: 2, label: "Never mind", focused: false },
    ]);
  });

  test("reads the menu with the 2.1.330 code-and-conversation heading", () => {
    expect(parseClaudeRestoreOptions(RESTORE_OPTIONS_2_1_330_BOTH)).toEqual([
      { index: 1, label: "Restore code and conversation", focused: true },
      { index: 2, label: "Restore conversation", focused: false },
      { index: 3, label: "Restore code", focused: false },
      { index: 4, label: "Never mind", focused: false },
    ]);
  });

  test("returns nothing outside the confirmation screen", () => {
    expect(parseClaudeRestoreOptions(PICKER)).toEqual([]);
  });
});

describe("fillRewindNotePreviews", () => {
  const NOTE = { preview: "[WeChat bridge note]", focused: false };

  test("uses the transcript's opening line when the picker only shows the note", () => {
    const rows = [
      { preview: "把桌面的pdf发给我", focused: false },
      NOTE,
      { preview: "继续", focused: false },
    ];
    const prompts = [
      "older message",
      "把桌面的pdf发给我，发送微信\n\n[WeChat bridge note]\nYour final reply…",
      "继续",
    ];

    expect(fillRewindNotePreviews(rows, prompts)).toEqual([
      { preview: "把桌面的pdf发给我", focused: false },
      { preview: "把桌面的pdf发给我，发送微信", focused: false },
      { preview: "继续", focused: false },
    ]);
  });

  test("recovers messages written before the note moved to the end", () => {
    // Older transcripts keep the note first and the user's words after the
    // `[User request]` marker; those rows must read the same way.
    const rows = [NOTE];
    const prompts = [
      "[WeChat bridge note]\nYour final reply will be forwarded…\n\n[User request]\n那现在这个重启恢复的逻辑是怎么样的？",
    ];

    expect(fillRewindNotePreviews(rows, prompts)).toEqual([
      { preview: "那现在这个重启恢复的逻辑是怎么样的？", focused: false },
    ]);
  });

  test("leaves rows alone when the transcript is shorter than the picker", () => {
    const rows = [NOTE, { preview: "继续", focused: false }];
    expect(fillRewindNotePreviews(rows, ["only one prompt"])).toEqual(rows);
    expect(fillRewindNotePreviews(rows, null)).toEqual(rows);
  });

  test("does not touch previews that are not the note", () => {
    const rows = [{ preview: "继续", focused: false }];
    expect(fillRewindNotePreviews(rows, ["继续"])).toEqual(rows);
  });
});
