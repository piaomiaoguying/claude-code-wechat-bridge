// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
export type BridgeControlCommand =
  | { type: "help"; full?: boolean }
  | { type: "last_reply" }
  | { type: "language"; target?: string }
  | { type: "status" }
  | { type: "resume"; target?: string }
  | { type: "rewind"; target?: string }
  | { type: "new_session" }
  | { type: "stop" }
  | { type: "reset" }
  | { type: "close"; index?: number; invalid?: boolean }
  | { type: "auto"; enabled?: boolean; invalid?: boolean }
  | { type: "confirm"; index?: number }
  | { type: "always"; index?: number }
  | { type: "deny"; index?: number; reason?: string }
  | { type: "abort"; index?: number }
  | { type: "answer"; raw: string }
  | { type: "model"; target?: string }
  | { type: "plan"; enabled: boolean; prompt?: string }
  | { type: "mode"; target?: string }
  | { type: "context"; target?: string }
  | { type: "broadcast"; text: string };

/**
 * `/confirm 2` targets the second entry of the pending-approval list. Only
 * one- or two-digit numbers count, so a legacy six-digit approval code
 * (`/confirm 123456`) still confirms the current request.
 */
function withPendingIndex<T extends { type: "confirm" | "always" | "deny" | "abort" }>(
  command: T,
  argument: string,
): T & { index?: number } {
  return /^[1-9]\d?$/.test(argument) ? { ...command, index: Number(argument) } : command;
}

/** `/deny [number] [reason]`: the text after an optional list number is the reason. */
function parseDenyCommand(argument: string): Extract<BridgeControlCommand, { type: "deny" }> {
  const match = /^([1-9]\d?)(?:\s+([\s\S]+))?$/.exec(argument);
  if (match) return { type: "deny", index: Number(match[1]), ...(match[2] ? { reason: match[2].trim() } : {}) };
  if (!argument || /^\d{6}$/.test(argument)) return { type: "deny" };
  return { type: "deny", reason: argument };
}

/** Parse the canonical control command grammar shared by all channels. */
export function parseBridgeControlCommand(
  text: string,
): BridgeControlCommand | null {
  const [rawCommand, ...rest] = text.trim().split(/\s+/);
  if (!rawCommand?.startsWith("/")) {
    return null;
  }

  const command = rawCommand.toLowerCase();
  const argument = rest.join(" ").trim();

  switch (command) {
    case "/help":
      // A repeated help emoji (`[疑问][疑问]` → `/help 1`) or an explicit
      // `/help all` asks for the complete command list instead of the short
      // help.
      return /^\d+$/.test(argument) || /^(all|full|完整)$/i.test(argument)
        ? { type: "help", full: true }
        : { type: "help" };
    case "/last":
    case "/last-reply":
    case "/lastreply":
      return { type: "last_reply" };
    case "/lang":
    case "/language":
      return { type: "language", target: argument || undefined };
    case "/status":
      return { type: "status" };
    case "/resume":
      return argument ? { type: "resume", target: argument } : { type: "resume" };
    case "/rewind":
      return argument ? { type: "rewind", target: argument } : { type: "rewind" };
    case "/new":
    case "/new-session":
      return { type: "new_session" };
    case "/stop":
      return { type: "stop" };
    case "/reset":
      return { type: "reset" };
    case "/close":
      if (!argument) return { type: "close" };
      if (/^[1-9]\d?$/.test(argument)) return { type: "close", index: Number(argument) };
      return { type: "close", invalid: true };
    case "/auto": {
      const value = argument.toLowerCase();
      if (!value) return { type: "auto" };
      if (["on", "开", "开启"].includes(value)) return { type: "auto", enabled: true };
      if (["off", "关", "关闭"].includes(value)) return { type: "auto", enabled: false };
      return { type: "auto", invalid: true };
    }
    case "/confirm":
    case "/yes":
      return withPendingIndex({ type: "confirm" }, argument);
    case "/always":
      return withPendingIndex({ type: "always" }, argument);
    case "/deny":
    case "/no":
      return parseDenyCommand(argument);
    case "/abort":
      return withPendingIndex({ type: "abort" }, argument);
    case "/answer":
      // A bare /answer lists the waiting questions.
      return { type: "answer", raw: argument };
    case "/model":
      return { type: "model", target: argument || undefined };
    case "/plan": {
      const value = argument.toLowerCase();
      if (!argument || value === "on") return { type: "plan", enabled: true };
      if (value === "off") return { type: "plan", enabled: false };
      // `/plan <text>` enters plan mode and sends the text as the next message.
      return { type: "plan", enabled: true, prompt: argument };
    }
    case "/mode":
      return argument ? { type: "mode", target: argument } : { type: "mode" };
    case "/context":
      return argument ? { type: "context", target: argument } : { type: "context" };
    case "/all":
      return argument ? { type: "broadcast", text: argument } : null;
    default:
      return null;
  }
}
