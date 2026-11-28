// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { PendingMessageStore } from "../../src/core/pending-message-store.ts";
import { OutboundDispatcher } from "../../src/core/outbound-dispatcher.ts";
import type { ChannelDriver, ChannelSendResult } from "../../src/core/channel-driver.ts";
import type { ChannelConversationRef } from "../../src/core/channel-types.ts";

const OPERATOR = "owner@im.wechat";

const target: ChannelConversationRef = {
  channelId: "wechat",
  conversationId: OPERATOR,
  recipientId: OPERATOR,
};

type SendOutcome = (text: string) => ChannelSendResult;

function makeDispatcher(params: {
  filePath: string;
  sendOutcome: SendOutcome;
  isUnsendableMessageError?: (error: unknown) => boolean;
  sent?: string[];
  logs?: string[];
}) {
  const logs = params.logs ?? [];
  const sent: string[] = params.sent ?? [];
  const driver = {
    isUnsendableMessageError: params.isUnsendableMessageError,
    async sendText(payload: { text: string }): Promise<ChannelSendResult> {
      const result = params.sendOutcome(payload.text);
      if (result.status === "sent") {
        sent.push(payload.text);
      }
      return result;
    },
  } as unknown as ChannelDriver;

  const dispatcher = new OutboundDispatcher({
    driver,
    pending: new PendingMessageStore(params.filePath),
    resolveSendTarget: (_senderId, override) => override ?? target,
    resolveQueuedTarget: (_senderId, override) => override ?? target,
    describeError: (error) => (error instanceof Error ? error.message : String(error)),
    log: (entry) => logs.push(entry),
    logError: (message) => logs.push(`error: ${message}`),
  });
  return { dispatcher, sent, logs };
}

function withPendingFile(run: (filePath: string) => Promise<void>): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wechat-dispatch-"));
  const filePath = path.join(directory, "pending.json");
  return run(filePath).finally(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });
}

describe("outbound dispatcher pending flush", () => {
  test("drops an unsendable message instead of blocking the queue behind it", async () => {
    await withPendingFile(async (filePath) => {
      const store = new PendingMessageStore(filePath);
      const tooLong = store.enqueue(OPERATOR, "长".repeat(9_000), "final_reply", target)!;
      const first = store.enqueue(OPERATOR, "第一条", "final_reply", target)!;
      const second = store.enqueue(OPERATOR, "第二条", "final_reply", target)!;

      const tooLongError = new Error("message too long");
      const { dispatcher, sent, logs } = makeDispatcher({
        filePath,
        isUnsendableMessageError: (error) => error === tooLongError,
        sendOutcome: () =>
          // The stub rejects by text, so the oversized entry is recognisable
          // through its length rather than a shared error object.
          ({ status: "failed", error: tooLongError, target }),
      });

      await dispatcher.flushPending();

      expect(new PendingMessageStore(filePath).list()).toEqual([]);
      expect(sent).toEqual([]);
      expect(logs.filter((entry) => entry.includes("wechat_pending_dropped")).length).toBe(3);
      expect(tooLong.id).toBeDefined();
      expect(first.id).not.toBe(second.id);
    });
  });

  test("delivers the queue normally when every entry is accepted", async () => {
    await withPendingFile(async (filePath) => {
      const store = new PendingMessageStore(filePath);
      store.enqueue(OPERATOR, "第一条", "final_reply", target);
      store.enqueue(OPERATOR, "第二条", "final_reply", target);

      const { dispatcher, sent } = makeDispatcher({
        filePath,
        isUnsendableMessageError: () => false,
        sendOutcome: () => ({ status: "sent" }),
      });

      await dispatcher.flushPending();

      expect(sent).toEqual(["第一条", "第二条"]);
      expect(new PendingMessageStore(filePath).list()).toEqual([]);
    });
  });

  test("keeps delivering the queue once an unsendable entry is skipped", async () => {
    await withPendingFile(async (filePath) => {
      const store = new PendingMessageStore(filePath);
      store.enqueue(OPERATOR, "超长", "final_reply", target);
      store.enqueue(OPERATOR, "正常回复", "final_reply", target);

      const { dispatcher, sent } = makeDispatcher({
        filePath,
        isUnsendableMessageError: (error) => error instanceof Error && error.message === "too long",
        sendOutcome: (text) =>
          text === "超长"
            ? { status: "failed", error: new Error("too long"), target } as const
            : { status: "sent" } as const,
      });

      await dispatcher.flushPending();

      expect(sent).toEqual(["正常回复"]);
      expect(new PendingMessageStore(filePath).list()).toEqual([]);
    });
  });

  test("stops at a stale target so the queue survives for the next inbound message", async () => {
    await withPendingFile(async (filePath) => {
      const store = new PendingMessageStore(filePath);
      store.enqueue(OPERATOR, "第一条", "final_reply", target);
      store.enqueue(OPERATOR, "第二条", "final_reply", target);

      const { dispatcher, sent } = makeDispatcher({
        filePath,
        sendOutcome: () => ({ status: "target_stale", error: new Error("stale"), target }),
      });

      await dispatcher.flushPending();

      expect(sent).toEqual([]);
      expect(new PendingMessageStore(filePath).list().length).toBe(2);
    });
  });
});
