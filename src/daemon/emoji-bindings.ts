// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import fs from "node:fs";
import { EMOJI_BINDINGS_FILE } from "../wechat/channel-config.ts";
import { t } from "../i18n/index.ts";

export const DEFAULT_EMOJI_BINDINGS: Record<string, string> = {
  "[OK]": "/confirm",
  "[闭嘴]": "/stop",
  "[拥抱]": "/claude",
  "[再见]": "/close",
};

/**
 * Defaults from older releases that switched to CLIs this bridge no longer
 * advertises. Remove them only when the file still carries the exact default
 * pair, so a binding the operator edited is never touched.
 */
const RETIRED_DEFAULT_BINDINGS: ReadonlyArray<readonly [string, string]> = [
  ["[强]", "/codex"],
  ["[胜利]", "/opencode"],
];

function dropRetiredDefaults(bindings: Record<string, string>): boolean {
  let changed = false;
  for (const [emoji, command] of RETIRED_DEFAULT_BINDINGS) {
    const key = Object.keys(bindings).find(
      (candidate) => candidate.toLowerCase() === emoji.toLowerCase(),
    );
    if (key && bindings[key] === command) {
      delete bindings[key];
      changed = true;
    }
  }
  return changed;
}

export type EmojiBindingsConfig = {
  bindings: Record<string, string>;
};

let bindingsMap: Map<string, string> | null = null;

function buildMap(bindings: Record<string, string>): Map<string, string> {
  const map = new Map<string, string>();
  for (const [emoji, command] of Object.entries(bindings)) {
    map.set(emoji.toLowerCase(), command);
  }
  return map;
}

/**
 * Matching is case-insensitive, so listings key on lowercase (`[ok]`). Show the
 * spelling the operator actually types; this only restores ASCII casing and
 * leaves CJK emoji names untouched.
 */
export function displayBindingEmoji(emoji: string): string {
  return /^\[[a-z][a-z0-9]*\]$/i.test(emoji) ? emoji.toUpperCase() : emoji;
}

export function loadEmojiBindings(): Map<string, string> {
  if (bindingsMap) {
    return bindingsMap;
  }
  try {
    if (fs.existsSync(EMOJI_BINDINGS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(EMOJI_BINDINGS_FILE, "utf-8")) as EmojiBindingsConfig;
      if (raw.bindings && typeof raw.bindings === "object") {
        // `[再见]` used to stop the whole daemon. Files written before the
        // binding moved to `/close` still carry that value; migrate it so an
        // upgrade does not accidentally stop every window.
        const staleGoodbye = Object.entries(raw.bindings)
          .find(([emoji, command]) => emoji.toLowerCase() === "[再见]" && command === "/daemon-stop");
        let changed = false;
        if (staleGoodbye) {
          raw.bindings[staleGoodbye[0]] = "/close";
          changed = true;
        }
        changed = dropRetiredDefaults(raw.bindings) || changed;
        bindingsMap = buildMap(raw.bindings);
        if (changed) {
          saveEmojiBindings(bindingsMap);
        }
        return bindingsMap;
      }
    }
  } catch {
    // Fall through to defaults on parse error.
  }
  bindingsMap = buildMap(DEFAULT_EMOJI_BINDINGS);
  return bindingsMap;
}

export function saveEmojiBindings(map: Map<string, string>): void {
  const bindings: Record<string, string> = {};
  for (const [emoji, command] of map) {
    bindings[emoji] = command;
  }
  const data: EmojiBindingsConfig = { bindings };
  fs.writeFile(EMOJI_BINDINGS_FILE, JSON.stringify(data, null, 2) + "\n", () => {});
}

export function setBinding(emoji: string, command: string): void {
  const map = loadEmojiBindings();
  map.set(emoji.toLowerCase(), command);
  bindingsMap = map;
  saveEmojiBindings(map);
}

export function removeBinding(emoji: string): boolean {
  const map = loadEmojiBindings();
  const key = emoji.toLowerCase();
  if (!map.has(key)) {
    return false;
  }
  map.delete(key);
  bindingsMap = map;
  saveEmojiBindings(map);
  return true;
}

export function listBindings(): Map<string, string> {
  return loadEmojiBindings();
}

export type EmojiCommandMatch = {
  command: string;
  remainder: string;
};

export function resolveEmojiCommand(
  text: string,
  bindings: Map<string, string> = loadEmojiBindings(),
): EmojiCommandMatch | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("[")) {
    return null;
  }
  const map = bindings;
  const lower = trimmed.toLowerCase();
  for (const [emoji, command] of map) {
    if (lower.startsWith(emoji)) {
      const remainder = trimmed.slice(emoji.length).trim();
      // Repeating the binding is a shortcut for a list index: `[x][x]`
      // means 1, `[x][x][x][x]` means 3. The first emoji marks the command;
      // every extra copy is one position further down the list.
      const repeated = countRepeatedEmoji(remainder, emoji);
      if (repeated > 0) {
        return { command, remainder: repeatedBindingRemainder(command, repeated) };
      }
      return { command, remainder };
    }
  }
  return null;
}

/**
 * Extra copies normally encode a 1-based list index (`[x][x]` → 1).
 * `/open` has its own grammar: two copies mean "here" (the selected window's
 * directory); three or more are passed through as a number so the command
 * handler answers with usage instead of treating it as a list index.
 */
function repeatedBindingRemainder(command: string, repeated: number): string {
  if (command.trim().toLowerCase() === "/open") {
    return repeated === 1 ? "here" : String(repeated + 1);
  }
  return String(repeated);
}

/** Extra copies of `emoji` in `remainder`, or 0 when anything else is there. */
function countRepeatedEmoji(remainder: string, emoji: string): number {
  let rest = remainder;
  let count = 0;
  while (rest.toLowerCase().startsWith(emoji)) {
    rest = rest.slice(emoji.length).trim();
    count += 1;
  }
  return rest.length === 0 ? count : 0;
}

// --- Emoji bindings command parsing (shared by daemon and single bridge) ---

export type EmojiBindingsCommand =
  | { type: "bind"; emoji: string; command: string }
  | { type: "unbind"; emoji: string }
  | { type: "list" };

export function parseEmojiBindingsCommand(text: string): EmojiBindingsCommand | null {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "/bindings") {
    return { type: "list" };
  }
  const bindMatch = trimmed.match(/^\/bind\s+(\[[^\]]+\])\s+(.+)$/i);
  if (bindMatch) {
    return { type: "bind", emoji: bindMatch[1]!, command: bindMatch[2]!.trim() };
  }
  const unbindMatch = trimmed.match(/^\/unbind\s+(\[[^\]]+\])$/i);
  if (unbindMatch) {
    return { type: "unbind", emoji: unbindMatch[1]! };
  }
  return null;
}

export function isBindCommandPrefix(text: string): boolean {
  const lower = text.trim().toLowerCase();
  return lower.startsWith("/bind") || lower.startsWith("/unbind");
}

export function formatBindCommandUsage(): string {
  return t("binding.usage");
}

export function formatBindingsListMessage(map: Map<string, string>): string {
  if (map.size === 0) {
    return t("binding.listEmpty");
  }
  const lines = Array.from(map.entries()).map(
    ([emoji, command]) => `${displayBindingEmoji(emoji)} → ${command}`,
  );
  return `${t("binding.listHeader")}\n${lines.join("\n")}`;
}

/**
 * The binding list as a trailing reminder for startup messages, so the
 * operator can see the current emoji routes without sending `/bindings`.
 * Empty when nothing is bound.
 */
export function formatBindingsReminder(map: Map<string, string>): string {
  if (map.size === 0) {
    return "";
  }
  const lines = Array.from(map.entries()).map(
    ([emoji, command]) => `${displayBindingEmoji(emoji)} → ${command}`,
  );
  return `${t("binding.reminderHeader")}\n${lines.join("\n")}`;
}
