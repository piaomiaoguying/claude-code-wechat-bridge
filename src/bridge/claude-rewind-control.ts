// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
//
// Drives Claude Code's native `/rewind` message selector from the chat.
//
// The selector is a TUI list: the newest message sits above a `(current)`
// entry, and Enter opens a numbered restore menu whose first option restores
// the conversation without touching files. Every step re-reads the rendered
// screen, so a Claude Code UI change degrades to an error instead of pressing
// keys in the wrong place.

import { t } from "../i18n/index.ts";
import type { BridgeRewindPoint } from "./bridge-types.ts";
import {
  readClaudePermissionMode,
  type NativeTerminalControl,
} from "./native-terminal-control.ts";
import {
  extractWechatPromptOpeningLine,
  isWechatBridgeNotePreview,
} from "./outbound-attachments.ts";
import { readClaudeTranscriptUserPrompts } from "./claude-hooks.ts";

export type ClaudeRewindRow = {
  preview: string;
  focused: boolean;
};

export type ClaudeRestoreOption = {
  index: number;
  label: string;
  focused: boolean;
};

/**
 * Diff stat Claude renders after the changed-file name: `+31`, or `+31 -4`.
 */
const REWIND_DIFF_STAT = String.raw`(?:\+\d+(?:\s+-\d+)?|-\d+)`;

/** The trailing caveats Claude appends to a change summary, e.g. `, other files not checked`. */
const REWIND_SUMMARY_TAIL = String.raw`(?:,\s*(?:other files not checked|can'?t restore \d+\s+more))?`;

/** Standalone summary lines that carry no message text. */
const REWIND_SUMMARY_ONLY_RE =
  /^(?:No code changes|Code changes unknown|No code restore|↑\s*\d+\s*more|Can'?t restore .+ changed while a command ran)$/i;

/** Summaries that also state the change size: `2 files changed +35` or `a.ts +3 -1`. */
const REWIND_SUMMARY_STATS_RE = new RegExp(
  String.raw`^(?:\d+\s+files?\s+changed(?:\s+${REWIND_DIFF_STAT})?|.+\.\w+\s+${REWIND_DIFF_STAT})${REWIND_SUMMARY_TAIL}$`,
  "i",
);

/**
 * The gray line Claude prints under a message row: its file change summary.
 * It is not a message, but a plain-text screen read cannot tell it apart by
 * color, so the shape of the summary identifies it.
 *
 * Claude Code 2.1.330 renders these as:
 *   `N files changed +X -Y[, other files not checked|, can't restore N more]`
 *   `name.ext +X -Y`
 *   `Can't restore <name> changed while a command ran`
 *   `Code changes unknown`  (files changed under a command it could not inspect)
 *   `No code changes`
 *   `No code restore`
 *   `↑ N more`
 */
function isRewindSummaryRow(line: string): boolean {
  return REWIND_SUMMARY_ONLY_RE.test(line) || REWIND_SUMMARY_STATS_RE.test(line);
}

/** Message rows of the open `Rewind` selector, oldest first. */
export function parseClaudeRewindPicker(text: string): ClaudeRewindRow[] {
  const lines = text.split("\n");
  const start = lines.findLastIndex((line) => line.trim() === "Rewind");
  if (start < 0) {
    return [];
  }
  const rows: ClaudeRewindRow[] = [];
  for (const line of lines.slice(start + 1)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (/^Enter to continue/i.test(trimmed)) {
      break;
    }
    if (trimmed.startsWith("⚠")) {
      continue;
    }
    if (/^Restore (?:the (?:code and\/or )?conversation )?to the point before/i.test(trimmed)) {
      continue;
    }
    if (isRewindSummaryRow(trimmed)) {
      continue;
    }
    const preview = trimmed.replace(/^❯\s*/, "").trim();
    if (!preview || /^\(current\)$/i.test(preview)) {
      continue;
    }
    rows.push({ preview, focused: trimmed.startsWith("❯") });
  }
  return rows;
}

/** Numbered options of the restore confirmation that follows a selection. */
export function parseClaudeRestoreOptions(text: string): ClaudeRestoreOption[] {
  // Claude Code renamed this heading twice: 2.1.326 uses "Restore to the
  // point before ...", 2.1.330 uses "Restore the conversation to the point
  // before ..." (or "Restore the code and/or conversation ...").
  const start = Math.max(
    text.lastIndexOf("Confirm you want to restore"),
    text.lastIndexOf("Restore to the point before"),
    text.lastIndexOf("Restore the conversation to the point before"),
    text.lastIndexOf("Restore the code and/or conversation to the point before"),
  );
  if (start < 0) {
    return [];
  }
  return text
    .slice(start)
    .split("\n")
    .flatMap((line) => {
      const match = /^\s*(❯)?\s*(\d+)\.\s+(.+?)\s*$/.exec(line);
      if (!match) {
        return [];
      }
      return [{
        index: Number(match[2]),
        label: match[3]!.trim(),
        focused: Boolean(match[1]),
      }];
    });
}

/**
 * Replace previews that only show the bridge's own attachment note with the
 * message's real opening line. The picker lists messages oldest first and the
 * transcript holds the same prompts in the same order, so the two line up by
 * position; when they do not, the note rows stay as they are.
 */
export function fillRewindNotePreviews(
  rows: ClaudeRewindRow[],
  prompts: readonly string[] | null,
): ClaudeRewindRow[] {
  if (!prompts || !rows.some((row) => isWechatBridgeNotePreview(row.preview))) {
    return rows;
  }
  if (prompts.length < rows.length) {
    return rows;
  }
  const offset = prompts.length - rows.length;
  return rows.map((row, index) => {
    if (!isWechatBridgeNotePreview(row.preview)) {
      return row;
    }
    const opening = extractWechatPromptOpeningLine(prompts[offset + index] ?? "");
    return opening ? { ...row, preview: opening } : row;
  });
}

export class ClaudeRewindControl {
  private readonly terminal: NativeTerminalControl;
  private readonly resolveTranscriptPath: () => string | null;

  constructor(
    terminal: NativeTerminalControl,
    resolveTranscriptPath: () => string | null = () => null,
  ) {
    this.terminal = terminal;
    this.resolveTranscriptPath = resolveTranscriptPath;
  }

  private withNotePreviews(rows: ClaudeRewindRow[]): ClaudeRewindRow[] {
    if (!rows.some((row) => isWechatBridgeNotePreview(row.preview))) {
      return rows;
    }
    const transcriptPath = this.resolveTranscriptPath();
    const prompts = transcriptPath ? readClaudeTranscriptUserPrompts(transcriptPath) : null;
    return fillRewindNotePreviews(rows, prompts);
  }

  /** Rewind points ordered the way the chat numbers them: 1 is the newest. */
  async list(): Promise<BridgeRewindPoint[]> {
    return this.terminal.run(async () => {
      await this.terminal.openMenu("/rewind", "Rewind");
      const rows = this.withNotePreviews(parseClaudeRewindPicker(this.terminal.text));
      await this.terminal.closeMenu();
      return rows
        .slice()
        .reverse()
        .map((row, index) => ({ index: index + 1, preview: row.preview }));
    });
  }

  /**
   * Rewind the conversation to before the `index`-th newest message. The
   * selector opens focused on `(current)`, so each point is one Up key.
   * Only the conversation is restored; files stay as they are.
   */
  async rewindTo(index: number): Promise<void> {
    await this.terminal.run(async () => {
      await this.terminal.openMenu("/rewind", "Rewind");
      const rows = parseClaudeRewindPicker(this.terminal.text);
      if (index < 1 || index > rows.length) {
        throw new Error(t("rewind.range", { max: rows.length }));
      }
      for (let step = 0; step < index; step += 1) {
        await this.terminal.key("\u001b[A");
      }
      await this.terminal.key("\r");
      await this.terminal.waitFor(
        () => parseClaudeRestoreOptions(this.terminal.text).length > 0,
      );
      const options = parseClaudeRestoreOptions(this.terminal.text);
      const conversation = options.find(
        (option) => /^Restore conversation$/i.test(option.label),
      );
      if (!conversation) {
        throw new Error(t("rewind.noConversationOption"));
      }
      let focused = options.find((option) => option.focused);
      while (focused && focused.index !== conversation.index) {
        await this.terminal.key(
          focused.index < conversation.index ? "\u001b[B" : "\u001b[A",
        );
        const next = parseClaudeRestoreOptions(this.terminal.text)
          .find((option) => option.focused);
        if (!next || next.index === focused.index) {
          break;
        }
        focused = next;
      }
      await this.terminal.key("\r");
      await this.terminal.waitFor(
        () => parseClaudeRestoreOptions(this.terminal.text).length === 0,
      );
      // Claude puts the rewound message back in the composer for editing.
      // Clear it, or the next chat message would be appended to it.
      await this.terminal.key("\u0015");
      await this.terminal.waitFor(
        () => readClaudePermissionMode(this.terminal.text) !== null,
      );
    });
  }
}
