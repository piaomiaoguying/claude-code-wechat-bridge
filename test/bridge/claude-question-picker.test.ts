// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import { describe, expect, test } from "bun:test";
import {
  claudeQuestionMode,
  parseClaudeQuestionPicker,
  parseClaudeReviewAnswers,
  planClaudeQuestionAnswer,
} from "../../src/bridge/claude-question-picker.ts";

// Screens below are real Claude Code 2.1.317 renders captured from a PTY.

const SINGLE_MULTI = [
  "∴ The user asks to immediately call AskUserQuestion with one question.",
  "────────────────────────────────────────────────────────────────────────────────────────────────────",
  "←  ☐ 水果  ✔ Submit  →",
  "",
  "选哪些水果？",
  "",
  "❯ 1. [ ] 苹果",
  "         选择苹果",
  "  2. [ ] 香蕉",
  "         选择香蕉",
  "  3. [ ] Type something",
  "     Submit",
  "────────────────────────────────────────────────────────────────────────────────────────────────────",
  "  4. Chat about this",
  "",
  "Enter to select · ↑/↓ to navigate · Esc to cancel",
  "",
];

const SINGLE_MULTI_CHECKED = [
  "────────────────────────────────────────────────────────────────────────────────────────────────────",
  "←  ☒ 水果  ✔ Submit  →",
  "",
  "选哪些水果？",
  "",
  "  1. [✔] 苹果",
  "         选择苹果",
  "❯ 2. [✔] 香蕉",
  "         选择香蕉",
  "  3. [ ] Type something",
  "     Submit",
  "────────────────────────────────────────────────────────────────────────────────────────────────────",
  "  4. Chat about this",
  "",
  "Enter to select · ↑/↓ to navigate · Esc to cancel",
];

const MULTI_QUESTION_FIRST = [
  "────────────────────────────────────────────────────────────────────────────────────────────────────",
  "←  ☐ 水果  ☐ 环境  ☐ 回滚  ✔ Submit  →",
  "",
  "选哪些水果？",
  "",
  "❯ 1. [ ] 苹果",
  "         苹果",
  "  2. [ ] 香蕉",
  "         香蕉",
  "  3. [ ] Type something",
  "     Next",
  "────────────────────────────────────────────────────────────────────────────────────────────────────",
  "  4. Chat about this",
  "",
  "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
];

const MULTI_QUESTION_SECOND = [
  "────────────────────────────────────────────────────────────────────────────────────────────────────",
  "←  ☒ 水果  ☐ 环境  ☐ 回滚  ✔ Submit  →",
  "",
  "部署到哪个环境？",
  "",
  "❯ 1. dev ",
  "     dev ",
  "  2. prod",
  "     prod",
  "  3. Type something.",
  "────────────────────────────────────────────────────────────────────────────────────────────────────",
  "  4. Chat about this",
  "",
  "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
];

const REVIEW = [
  "────────────────────────────────────────────────────────────────────────────────────────────────────",
  "←  ☒ 水果  ☒ 环境  ☒ 回滚  ✔ Submit  →",
  "",
  "Review your answers",
  "  ",
  " ● 选哪些水果？",
  "   → 苹果",
  " ● 部署到哪个环境？",
  "   → dev",
  " ● 要回滚吗？",
  "   → 不要 ",
  "",
  "Ready to submit your answers?",
  "",
  "❯ 1. Submit answers",
  "  2. Cancel",
];

// Claude renders questions wider than 80 columns inside a `│` gutter, and the
// gutter is still there on the review page.
const REVIEW_LONG_QUESTION = [
  "────────────────────────────────────────────────────────────────────────────────────────────────────",
  "←  ☒ 授权对象  ☒ 权限范围  ✔ Submit  →",
  "",
  "Review your answers",
  "  ",
  " │ ● 工单姓名栏写张思博、账户栏写 wangjian6（王健的二级分销商账号），两人不同。这单的权限到底开给谁？",
  "   → 王健 wangjian6（建造1001）",
  " ● 如果对象是 wangjian6，代理列表这块开到哪一步？",
  "   → 781+782+786（推荐）",
  "",
  "Ready to submit your answers?",
  "",
  "❯ 1. Submit answers",
  "  2. Cancel",
];

// An option-preview question paints the preview box to the right of the
// option labels, on the same rows; this is the Claude Code 2.1.319 render.
const PREVIEW_OPTIONS = [
  "────────────────────────────────────────────────────────────────────────────────────────────────────",
  " ☐ 实现方式",
  "",
  "异步任务的结果获取方式，你选哪种？",
  "",
  "❯ 1. 同步轮询                     ┌─────────────────────────────────────────────┐",
  "  2. Webhook 回调                 │ def wait_job(job_id):                       │",
  "  3. 消息队列                     │     while True:                             │",
  "                                  │         job = get_job(job_id)               │",
  "                                  │         if job.status == \"done\":            │",
  "                                  │             return job.result               │",
  "                                  │         time.sleep(5)                       │",
  "                                  └─────────────────────────────────────────────┘",
  "",
  "                                  Notes: press n to add notes",
  "",
  "────────────────────────────────────────────────────────────────────────────────────────────────────",
  "  Chat about this",
  "",
  "Enter to select · ↑/↓ to navigate · n to add notes · Esc to cancel",
];

const SINGLE_LONG_QUESTION = [
  "────────────────────────────────────────────────────────────────────────────────────────────────────",
  "←  ☐ 授权对象  →",
  "",
  " │ 工单姓名栏写张思博、账户栏写 wangjian6（王健的二级分销商账号），两人不同。这单的权限到底开给谁？",
  "",
  "❯ 1. 王健 wangjian6（建造1001）",
  "     按账户栏的账号开权限。",
  "  2. 张思博 zhangsibo（1001+1003）",
  "     按姓名栏开权限。",
  "  3. Type something.",
  "────────────────────────────────────────────────────────────────────────────────────────────────────",
  "  4. Chat about this",
  "",
  "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
];

describe("parseClaudeQuestionPicker", () => {
  test("reads a multi-select question with its tab strip and options", () => {
    const view = parseClaudeQuestionPicker(SINGLE_MULTI)!;
    expect(view.kind).toBe("question");
    expect(view.question).toBe("选哪些水果？");
    expect(view.tabs).toEqual([{ label: "水果", answered: false }]);
    expect(view.options).toEqual([
      { index: 1, label: "苹果", checked: false, focused: true, custom: false },
      { index: 2, label: "香蕉", checked: false, focused: false, custom: false },
      { index: 3, label: "Type something", checked: false, focused: false, custom: true },
    ]);
  });

  test("reads the checked state and focus of a later question", () => {
    const checked = parseClaudeQuestionPicker(SINGLE_MULTI_CHECKED)!;
    expect(checked.options.filter((option) => option.checked).map((option) => option.label))
      .toEqual(["苹果", "香蕉"]);
    expect(checked.options.find((option) => option.focused)?.index).toBe(2);

    const second = parseClaudeQuestionPicker(MULTI_QUESTION_SECOND)!;
    expect(second.question).toBe("部署到哪个环境？");
    expect(second.tabs.map((tab) => tab.answered)).toEqual([true, false, false]);
    expect(second.options.map((option) => option.label)).toEqual(["dev", "prod", "Type something."]);
  });

  test("reads the review page answers and treats it as review", () => {
    const view = parseClaudeQuestionPicker(REVIEW)!;
    expect(view.kind).toBe("review");
    expect(view.options.map((option) => option.label)).toEqual(["Submit answers", "Cancel"]);
    expect(view.reviewAnswers).toEqual([
      { question: "选哪些水果？", answer: "苹果" },
      { question: "部署到哪个环境？", answer: "dev" },
      { question: "要回滚吗？", answer: "不要" },
    ]);
  });

  test("reads a review page whose long question is rendered behind a gutter", () => {
    const view = parseClaudeQuestionPicker(REVIEW_LONG_QUESTION)!;
    expect(view.kind).toBe("review");
    expect(view.reviewAnswers).toEqual([
      { question: "工单姓名栏写张思博、账户栏写 wangjian6（王健的二级分销商账号），两人不同。这单的权限到底开给谁？", answer: "王健 wangjian6（建造1001）" },
      { question: "如果对象是 wangjian6，代理列表这块开到哪一步？", answer: "781+782+786（推荐）" },
    ]);
  });

  test("reads option labels beside a preview box", () => {
    const view = parseClaudeQuestionPicker(PREVIEW_OPTIONS)!;
    expect(view.kind).toBe("question");
    expect(view.options.map((option) => option.label)).toEqual(["同步轮询", "Webhook 回调", "消息队列"]);
    expect(view.options.every((option) => !option.custom)).toBe(true);
    // Preview panels offer notes instead of a `Type something.` row.
    expect(view.notesSupported).toBe(true);
    expect(parseClaudeQuestionPicker(SINGLE_MULTI)!.notesSupported).toBe(false);
  });

  test("strips the gutter from a long question page", () => {
    const view = parseClaudeQuestionPicker(SINGLE_LONG_QUESTION)!;
    expect(view.kind).toBe("question");
    expect(view.question).toBe("工单姓名栏写张思博、账户栏写 wangjian6（王健的二级分销商账号），两人不同。这单的权限到底开给谁？");
  });

  test("returns null when no panel is on screen", () => {
    expect(parseClaudeQuestionPicker(["❯ ", "", "⏵⏵ bypass permissions on"])).toBeNull();
    expect(parseClaudeQuestionPicker([...MULTI_QUESTION_FIRST.slice(0, 6)])).toBeNull();
  });

  test("ignores review-style lines outside a review page", () => {
    expect(parseClaudeReviewAnswers([" ● 问题", "   → 答案"])).toEqual([{ question: "问题", answer: "答案" }]);
    expect(parseClaudeReviewAnswers([" │ ● 问题", "   → 答案"])).toEqual([{ question: "问题", answer: "答案" }]);
    expect(parseClaudeReviewAnswers(["no markers here"])).toEqual([]);
  });
});

describe("planClaudeQuestionAnswer", () => {
  const view = parseClaudeQuestionPicker(SINGLE_MULTI)!;

  test("maps labels onto panel row indexes", () => {
    expect(planClaudeQuestionAnswer(view, ["苹果"], false)).toEqual({ kind: "options", indexes: [1] });
    expect(planClaudeQuestionAnswer(view, ["香蕉"], true)).toEqual({ kind: "options", indexes: [2] });
    expect(planClaudeQuestionAnswer(view, ["苹果", "香蕉"], true))
      .toEqual({ kind: "options", indexes: [1, 2] });
  });

  test("falls back to the custom row for free text", () => {
    expect(planClaudeQuestionAnswer(view, ["自定义"], false)).toEqual({ kind: "custom", text: "自定义" });
  });

  test("refuses answers the panel cannot express", () => {
    expect(planClaudeQuestionAnswer(view, [], false).kind).toBe("unsupported");
    expect(planClaudeQuestionAnswer(view, ["苹果", "香蕉"], false).kind).toBe("unsupported");
    const withoutCustom = { ...view, options: view.options.filter((option) => !option.custom) };
    expect(planClaudeQuestionAnswer(withoutCustom, ["自定义"], false).kind).toBe("unsupported");
  });

  test("never targets the custom row by label", () => {
    expect(planClaudeQuestionAnswer(view, ["Type something"], false)).toEqual({ kind: "custom", text: "Type something" });
  });

  test("maps a label shown beside a preview box", () => {
    const preview = parseClaudeQuestionPicker(PREVIEW_OPTIONS)!;
    expect(planClaudeQuestionAnswer(preview, ["Webhook 回调"], false))
      .toEqual({ kind: "options", indexes: [2] });
  });

  test("splits an option+note reply for a preview panel", () => {
    const preview = parseClaudeQuestionPicker(PREVIEW_OPTIONS)!;
    expect(planClaudeQuestionAnswer(preview, ["Webhook 回调 (优先保证移动端可用)"], false))
      .toEqual({ kind: "options", indexes: [2], note: "优先保证移动端可用" });
  });

  test("sends free text to the notes editor of a preview panel", () => {
    const preview = parseClaudeQuestionPicker(PREVIEW_OPTIONS)!;
    expect(planClaudeQuestionAnswer(preview, ["就用 Webhook 吧"], false))
      .toEqual({ kind: "notes", text: "就用 Webhook 吧" });
  });

  test("attaches extra multi-select text as a note for a preview panel", () => {
    const preview = parseClaudeQuestionPicker(PREVIEW_OPTIONS)!;
    expect(planClaudeQuestionAnswer(preview, ["同步轮询", "Webhook 回调", "再确认一下"], true))
      .toEqual({ kind: "options", indexes: [1, 2], note: "再确认一下" });
  });
});

describe("claudeQuestionMode", () => {
  test("defaults to the native panel and honours the hook opt-out", () => {
    expect(claudeQuestionMode({})).toBe("native");
    expect(claudeQuestionMode({ CLI_BRIDGE_CLAUDE_QUESTIONS: "native" })).toBe("native");
    expect(claudeQuestionMode({ CLI_BRIDGE_CLAUDE_QUESTIONS: "HOOK" })).toBe("hook");
  });
});
