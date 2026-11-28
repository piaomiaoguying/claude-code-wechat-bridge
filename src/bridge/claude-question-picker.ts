// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
//
// Drives Claude Code's native AskUserQuestion panel from remote answers.
//
// The bridge answers the PreToolUse hook immediately so Claude renders its own
// question panel; remote answers are then delivered as keystrokes. Every step
// re-reads the rendered panel and refuses to act when the screen does not match
// what the recorded tool input promised, so a Claude Code UI change degrades to
// "answer in the terminal" instead of pressing keys in the wrong place.

import type { UserInputRequest } from "./bridge-types.ts";
import type { NativeTerminalControl } from "./native-terminal-control.ts";

/** Boxed tab chips in the question strip. */
const TAB_UNANSWERED = "☐";
const TAB_ANSWERED = "☒";
/** Option check boxes used by multi-select questions. */
const OPTION_CHECKED = "[✔]";
/**
 * Claude puts long question text behind a vertical gutter. The gutter shows up
 * on the review page too (`│ ● question`), so it must not hide the bullet from
 * the answer parser.
 */
const GUTTER_PREFIX = /^[│┃]\s*/;

const CUSTOM_OPTION_PATTERN = /^Type something\.?$/i;

export type ClaudeQuestionPickerTab = {
  label: string;
  answered: boolean;
};

export type ClaudeQuestionPickerOption = {
  /** 1-based index exactly as the panel shows it. */
  index: number;
  label: string;
  checked: boolean;
  focused: boolean;
  custom: boolean;
};

export type ClaudeQuestionPickerView = {
  kind: "question" | "review";
  tabs: ClaudeQuestionPickerTab[];
  /** Question text of the active page; empty for the review page. */
  question: string;
  options: ClaudeQuestionPickerOption[];
  /** Filled on the review page: the answers Claude will submit. */
  reviewAnswers?: { question: string; answer: string }[];
  /**
   * The panel accepts `n` notes instead of a `Type something.` row. Preview
   * questions use this: `n` opens a text field whose Enter submits a
   * notes-only answer.
   */
  notesSupported: boolean;
};

/** Environment switch; anything but `hook` keeps the native panel usable. */
export function claudeQuestionMode(env: NodeJS.ProcessEnv = process.env): "native" | "hook" {
  return env.CLI_BRIDGE_CLAUDE_QUESTIONS?.trim().toLowerCase() === "hook" ? "hook" : "native";
}

function parseTabChips(line: string): ClaudeQuestionPickerTab[] {
  const tabs: ClaudeQuestionPickerTab[] = [];
  const pattern = /([☐☒])\s*([^☐☒✔←→]+)/g;
  for (const match of line.matchAll(pattern)) {
    const label = match[2]!.trim();
    if (!label || /^submit$/i.test(label)) continue;
    tabs.push({ label, answered: match[1] === TAB_ANSWERED });
  }
  return tabs;
}

function parseOptionLine(line: string): ClaudeQuestionPickerOption | null {
  // `❯ 1. [ ] label`, `  2. label`, `  3. [ ] Type something`
  const match = /^\s*(❯)?\s*(\d+)\.\s+(?:\[(.)\]\s*)?(.*)$/.exec(line);
  if (!match) return null;
  // A question with option previews paints the preview box on the same rows,
  // right of the labels (`❯ 1. Sync polling      ┌─────────`). Cut the label
  // at the box so it still equals the option text the operator was shown.
  const label = match[4]!.replace(/\s{2,}(?=[┌│├└┐┘])[\s\S]*$/, "").trim();
  if (!label) return null;
  const box = match[3];
  return {
    index: Number.parseInt(match[2]!, 10),
    label,
    checked: box !== undefined && `[${box}]` === OPTION_CHECKED,
    focused: Boolean(match[1]),
    custom: CUSTOM_OPTION_PATTERN.test(label),
  };
}

/**
 * Reads the answers a panel is about to submit. The review page is the only
 * place where Claude shows the exact text it will return, so it doubles as the
 * confirmation the keystrokes landed on the intended options.
 */
export function parseClaudeReviewAnswers(lines: string[]): { question: string; answer: string }[] {
  const answers: { question: string; answer: string }[] = [];
  let pending: string | null = null;
  for (const line of lines) {
    const trimmed = line.trim().replace(GUTTER_PREFIX, "");
    const question = /^●\s+(.+)$/.exec(trimmed);
    if (question) {
      pending = question[1]!.trim();
      continue;
    }
    const answer = /^→\s+(.+)$/.exec(trimmed);
    if (answer && pending !== null) {
      answers.push({ question: pending, answer: answer[1]!.trim() });
      pending = null;
    }
  }
  return answers;
}

/**
 * Reads the AskUserQuestion panel out of a rendered terminal viewport.
 * Returns null when no panel is on screen.
 */
export function parseClaudeQuestionPicker(lines: string[]): ClaudeQuestionPickerView | null {
  const hintIndex = lines.findLastIndex(
    (line) => /Enter to select/i.test(line) && /Esc to cancel/i.test(line),
  );
  const reviewIndex = lines.findIndex((line) => /Ready to submit your answers\?/i.test(line));
  if (hintIndex < 0 && reviewIndex < 0) return null;

  // The tab strip is the last chip line above the footer; the review page has
  // no footer at all.
  const searchEnd = hintIndex >= 0 ? hintIndex : reviewIndex;
  let tabIndex = -1;
  for (let index = searchEnd - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (line.includes(TAB_UNANSWERED) || line.includes(TAB_ANSWERED)) {
      tabIndex = index;
      break;
    }
  }
  const tabs = tabIndex >= 0 ? parseTabChips(lines[tabIndex]!) : [];

  // Options live above the panel's closing rule and below the tab strip.
  let optionEnd = searchEnd;
  for (let index = searchEnd - 1; index > tabIndex; index -= 1) {
    if (/^─{10,}$/.test(lines[index]!.trim())) {
      optionEnd = index;
      break;
    }
  }

  const options: ClaudeQuestionPickerOption[] = [];
  const questionLines: string[] = [];
  // The review page puts its option rows below the prompt instead of above a
  // closing rule, so its scan runs to the end of the viewport.
  const optionLimit = reviewIndex >= 0 ? lines.length : optionEnd;
  for (let index = tabIndex + 1; index < optionLimit; index += 1) {
    const line = lines[index]!;
    const option = parseOptionLine(line);
    if (option) {
      options.push(option);
      continue;
    }
    if (!options.length) questionLines.push(line);
  }

  const question = questionLines
    .map((line) => line.trim().replace(GUTTER_PREFIX, ""))
    .filter(Boolean)
    .join(" ");
  const isReview = /^Review your answers$/i.test(question) || reviewIndex >= 0;
  if (!options.length && !isReview) return null;

  return {
    kind: isReview ? "review" : "question",
    tabs,
    question: isReview ? "" : question,
    options,
    notesSupported: lines.some((line) => /n to add notes/i.test(line)),
    ...(isReview ? { reviewAnswers: parseClaudeReviewAnswers(lines) } : {}),
  };
}

/** Answer text for questions the panel renders as check-box lists. */
export type ClaudeQuestionAnswerPlan =
  | { kind: "options"; indexes: number[]; note?: string }
  | { kind: "custom"; text: string }
  | { kind: "notes"; text: string }
  | { kind: "unsupported"; reason: string };

/**
 * Maps remote answers onto panel rows. The panel's row order comes from
 * `options` in the view; anything that does not map cleanly is refused.
 */
export function planClaudeQuestionAnswer(
  view: ClaudeQuestionPickerView,
  values: string[],
  multiple: boolean,
): ClaudeQuestionAnswerPlan {
  const normalize = (value: string) => value.replace(/\s+/g, "").toLowerCase();
  const stayOnScreen = view.options.filter((option) => !option.custom);
  if (!values.length) return { kind: "unsupported", reason: "empty answer" };

  // `parseUserInputQuestionAnswer` joins "option + note" replies as
  // `label (note)` for Claude's single-select value mode. Split it back so the
  // note can go through the panel's `n` editor.
  const withNote = (value: string): { option: ClaudeQuestionPickerOption; note: string } | null => {
    for (const option of stayOnScreen) {
      const prefix = `${option.label} (`;
      if (value.startsWith(prefix) && value.endsWith(")")) {
        const note = value.slice(prefix.length, -1).trim();
        if (note) return { option, note };
      }
    }
    return null;
  };

  if (multiple) {
    const indexes: number[] = [];
    let note: string | undefined;
    for (const value of values) {
      const option = stayOnScreen.find((candidate) => normalize(candidate.label) === normalize(value));
      if (option) {
        indexes.push(option.index);
        continue;
      }
      // A multi-select note reply carries the extra text as a separate value;
      // attach it to the last selected option.
      if (view.notesSupported && note === undefined) {
        note = value;
        continue;
      }
      return { kind: "unsupported", reason: `unknown option: ${value}` };
    }
    if (!indexes.length) return { kind: "unsupported", reason: "no option selected" };
    return { kind: "options", indexes, ...(note ? { note } : {}) };
  }

  if (values.length > 1) return { kind: "unsupported", reason: "single-select question" };
  const value = values[0]!;
  const option = stayOnScreen.find((candidate) => normalize(candidate.label) === normalize(value));
  if (option) return { kind: "options", indexes: [option.index] };
  const noted = withNote(value);
  if (noted) return { kind: "options", indexes: [noted.option.index], note: noted.note };
  if (view.options.some((candidate) => candidate.custom)) {
    return { kind: "custom", text: value };
  }
  // Preview panels replace the custom row with notes: `n`, the answer text and
  // Enter submit the operator's own answer without selecting an option.
  if (view.notesSupported) return { kind: "notes", text: value };
  return { kind: "unsupported", reason: "no custom answer row" };
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Keystroke driver for the panel, bounded by the terminal mirror's state. */
export class ClaudeQuestionPickerControl {
  private readonly terminal: NativeTerminalControl;

  constructor(terminal: NativeTerminalControl) {
    this.terminal = terminal;
  }

  view(): ClaudeQuestionPickerView | null {
    return parseClaudeQuestionPicker(this.terminal.lines);
  }

  /**
   * Answers every question in order and submits the review page. Throws when
   * the panel does not match the recorded tool input, leaving the panel for the
   * local terminal.
   */
  async answer(
    request: UserInputRequest,
    answers: Record<string, string[]>,
    assertReady: () => void,
  ): Promise<void> {
    const expected: string[] = [];
    await this.terminal.run(async () => {
      for (const question of request.questions) {
        await this.waitForQuestion(question.question);
        const values = answers[question.id] ?? [];
        const view = this.view();
        if (!view || view.kind !== "question") {
          throw new Error("Claude question panel is no longer open.");
        }
        const plan = planClaudeQuestionAnswer(view, values, question.multiple === true);
        if (plan.kind === "unsupported") {
          throw new Error(`Remote answer cannot be applied: ${plan.reason}`);
        }
        if (plan.kind === "options") {
          if (question.multiple === true) {
            // Space toggles the *focused* row, so each option is focused and
            // toggled in the same pass.
            for (const index of plan.indexes) {
              await this.focus(index);
              await this.toggle(index);
            }
            if (plan.note) {
              await this.focus(plan.indexes[plan.indexes.length - 1]!);
              await this.addNote(plan.note);
            }
            await this.terminal.key("\t");
          } else {
            await this.focus(plan.indexes[0]!);
            if (plan.note) await this.addNote(plan.note);
            await this.terminal.key("\r");
          }
          expected.push(plan.indexes
            .map((index) => view.options.find((option) => option.index === index)?.label ?? "")
            .join(", "));
        } else if (plan.kind === "notes") {
          await this.submitNotesOnly(plan.text);
          // The review page lists a notes-only answer as "(notes only)".
          expected.push("(notes only)");
        } else {
          await this.focusCustomRow();
          await this.terminal.key(`\u001b[200~${plan.text}\u001b[201~`);
          await this.terminal.key("\r");
          expected.push(plan.text);
        }
      }
      await this.submitReviewIfShown(expected);
    }, { assertReady, deadlineMs: 60_000 });
  }

  private async waitForQuestion(text: string): Promise<void> {
    const expected = text.replace(/\s+/g, "");
    const until = Date.now() + 15_000;
    while (Date.now() < until) {
      await this.terminal.flush();
      const view = this.view();
      if (view?.kind === "question" && view.question.replace(/\s+/g, "").includes(expected)) return;
      await delay(100);
    }
    throw new Error("Claude question panel did not show the expected question.");
  }

  private async focus(index: number): Promise<void> {
    for (let guard = 0; guard < 16; guard += 1) {
      const view = this.view();
      const focused = view?.options.find((option) => option.focused);
      if (!focused) throw new Error("Claude question panel lost keyboard focus.");
      if (focused.index === index) return;
      await this.terminal.key(focused.index < index ? "\u001b[B" : "\u001b[A");
    }
    throw new Error("Claude question panel did not reach the target row.");
  }

  private async focusCustomRow(): Promise<void> {
    const custom = this.view()?.options.find((option) => option.custom);
    if (!custom) throw new Error("Claude question panel has no custom answer row.");
    await this.focus(custom.index);
  }

  /** `n` opens the notes editor; Enter there submits a notes-only answer. */
  private async submitNotesOnly(text: string): Promise<void> {
    await this.terminal.key("n");
    await this.terminal.waitFor(() => this.notesEditorOpen());
    await this.terminal.key(`\u001b[200~${text}\u001b[201~`);
    await this.terminal.key("\r");
  }

  /** Type a note for the focused option, then leave the editor with it kept. */
  private async addNote(text: string): Promise<void> {
    await this.terminal.key("n");
    await this.terminal.waitFor(() => this.notesEditorOpen());
    await this.terminal.key(`\u001b[200~${text}\u001b[201~`);
    await this.terminal.key("\u001b");
    await this.terminal.waitFor(() => !this.notesEditorOpen());
  }

  /** The footer grows a Vim hint only while the notes editor is open. */
  private notesEditorOpen(): boolean {
    return /ctrl\+g to edit in Vim/i.test(this.terminal.text);
  }

  private async toggle(index: number): Promise<void> {
    const option = this.view()?.options.find((candidate) => candidate.index === index);
    if (!option) throw new Error("Claude question option disappeared.");
    if (!option.checked) await this.terminal.key(" ");
  }

  private async submitReviewIfShown(expectedAnswers: string[]): Promise<void> {
    const until = Date.now() + 10_000;
    while (Date.now() < until) {
      await this.terminal.flush();
      const view = this.view();
      if (!view) return;
      if (view.kind === "review") {
        // Claude can paint the review page across frames. Comparing an
        // incomplete frame would reject answers that did land, so let the
        // last frame settle before checking what the page lists.
        await delay(250);
        await this.terminal.flush();
        const settled = this.view();
        this.assertReviewMatches(settled?.kind === "review" ? settled : view, expectedAnswers);
        await this.focus(1);
        await this.terminal.key("\r");
        for (let wait = 0; wait < 100; wait += 1) {
          await this.terminal.flush();
          if (!this.view()) return;
          await delay(100);
        }
        throw new Error("Claude question panel stayed open after submitting answers.");
      }
      await delay(100);
    }
    throw new Error("Claude question panel did not reach the review page.");
  }

  /**
   * The review page lists the exact answers Claude will submit. Comparing
   * against what we typed turns a mis-aimed keystroke into a cancelled submit
   * instead of a wrong answer the model acts on.
   */
  private assertReviewMatches(view: ClaudeQuestionPickerView, expected: string[]): void {
    const shown = (view.reviewAnswers ?? []).map((entry) => entry.answer.replace(/\s+/g, ""));
    const wanted = expected.map((answer) => answer.replace(/\s+/g, ""));
    if (shown.length !== wanted.length) {
      throw new Error(`review page lists ${shown.length} answers, expected ${wanted.length}`);
    }
    for (const [index, answer] of wanted.entries()) {
      if (shown[index] !== answer) {
        throw new Error(`review page shows "${shown[index]}" where "${answer}" was typed`);
      }
    }
  }
}
