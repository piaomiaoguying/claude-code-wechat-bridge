// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.

/** How long a found title stays fresh before it is read again. */
const TITLE_FRESH_MS = 60_000;
/** A lookup that found nothing is retried sooner than a fresh title is re-read. */
const TITLE_RETRY_MS = 15_000;

type TitleEntry = {
  title?: string;
  atMs: number;
};

/**
 * Titles of the sessions the daemon's windows follow, keyed by session id.
 * The title is the one each CLI already shows in its own resume picker
 * (Claude's ai/custom title or first prompt, Codex's thread name, OpenCode's
 * session title, Pi's session name), so `/cd` can name a window the way the
 * operator remembers it instead of only by its number.
 */
export class SessionTitles {
  private readonly entries = new Map<string, TitleEntry>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** The last title found for `sessionId`, however old; undefined when none. */
  get(sessionId: string): string | undefined {
    return this.entries.get(sessionId)?.title;
  }

  /** Whether looking the title up again is worthwhile (missing, stale, or failed). */
  needsLookup(sessionId: string): boolean {
    const entry = this.entries.get(sessionId);
    if (!entry) {
      return true;
    }
    const ttl = entry.title ? TITLE_FRESH_MS : TITLE_RETRY_MS;
    return entry.atMs + ttl <= this.now();
  }

  /** Record what a lookup found; no title records the miss and delays a retry. */
  remember(sessionId: string, title?: string): void {
    this.entries.set(sessionId, { title: title?.trim() || undefined, atMs: this.now() });
  }
}
