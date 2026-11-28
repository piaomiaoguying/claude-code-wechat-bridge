// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import { describe, expect, test } from "bun:test";

import type { BridgeEvent } from "../../src/bridge/bridge-types.ts";
import {
  LOCAL_COMPANION_RECONNECT_RETRY_MS,
  resolveInitialCompanionSession,
  shouldCloseCompanionOnEvent,
  shouldReconnectLocalCompanion,
} from "../../src/companion/local-companion.ts";

describe("local companion initial session", () => {
  const endpoint = {
    sharedSessionId: "11111111-1111-4111-8111-111111111111",
    sharedThreadId: undefined,
    resumeConversationId: "11111111-1111-4111-8111-111111111111",
    transcriptPath: "/sessions/11111111-1111-4111-8111-111111111111.jsonl",
  };
  const explicitId = "1a1ec452-6ed8-462b-a3c9-b50c81a023f7";

  test("an explicit launcher session wins over the slot endpoint", () => {
    expect(
      resolveInitialCompanionSession(
        {
          sessionStartMode: "latest",
          resumeSessionId: explicitId,
          resumeTranscriptPath: `/sessions/${explicitId}.jsonl`,
        },
        endpoint,
      ),
    ).toEqual({
      initialSharedSessionId: explicitId,
      initialResumeConversationId: explicitId,
      initialTranscriptPath: `/sessions/${explicitId}.jsonl`,
    });
  });

  test("without an explicit session the endpoint's session is followed", () => {
    expect(
      resolveInitialCompanionSession({ sessionStartMode: "latest" }, endpoint),
    ).toEqual({
      initialSharedSessionId: endpoint.sharedSessionId,
      initialResumeConversationId: endpoint.resumeConversationId,
      initialTranscriptPath: endpoint.transcriptPath,
    });
    expect(
      resolveInitialCompanionSession({ sessionStartMode: "restore" }, endpoint),
    ).toEqual({
      initialSharedSessionId: endpoint.sharedSessionId,
      initialResumeConversationId: endpoint.resumeConversationId,
      initialTranscriptPath: endpoint.transcriptPath,
    });
  });

  test("-new starts fresh and ignores the stored session", () => {
    expect(
      resolveInitialCompanionSession({ sessionStartMode: "new" }, endpoint),
    ).toEqual({
      initialSharedSessionId: undefined,
      initialResumeConversationId: undefined,
      initialTranscriptPath: undefined,
    });
  });
});

describe("local companion reconnect policy", () => {
  test("reconnects only for unexpected bridge disconnects", () => {
    expect(
      shouldReconnectLocalCompanion({
        shuttingDown: false,
        closeReason: null,
      }),
    ).toBe(true);

    expect(
      shouldReconnectLocalCompanion({
        shuttingDown: true,
        closeReason: null,
      }),
    ).toBe(false);

    expect(
      shouldReconnectLocalCompanion({
        shuttingDown: false,
        closeReason: "worker_exit",
      }),
    ).toBe(false);
  });

  test("keeps reconnect retries short for the grace window loop", () => {
    expect(LOCAL_COMPANION_RECONNECT_RETRY_MS).toBe(250);
  });
});

describe("local companion worker lifecycle", () => {
  const stopped: BridgeEvent = {
    type: "status",
    status: "stopped",
    timestamp: new Date().toISOString(),
  };

  test("a stopped worker closes the companion, unless /reset is restarting it", () => {
    expect(shouldCloseCompanionOnEvent(stopped, { workerRestarting: false })).toBe(true);
    expect(shouldCloseCompanionOnEvent(stopped, { workerRestarting: true })).toBe(false);
  });

  test("other status changes leave the companion running", () => {
    expect(
      shouldCloseCompanionOnEvent(
        { type: "status", status: "idle", timestamp: new Date().toISOString() },
        { workerRestarting: false },
      ),
    ).toBe(false);
  });
});
