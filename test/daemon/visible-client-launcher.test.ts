// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import { describe, expect, test } from "bun:test";

import {
  buildCloseVisibleClientWindowScript,
  closeVisibleClientWindowAndWait,
  resolveVisibleClientWindowCloseOutcome,
  waitForProcessExit,
  waitForTtyExit,
} from "../../src/daemon/visible-client-launcher.ts";
import type { VisibleClientWindowCloseResult } from "../../src/daemon/visible-client-launcher.ts";

describe("buildCloseVisibleClientWindowScript", () => {
  test("matches the companion tty before the title", () => {
    const script = buildCloseVisibleClientWindowScript("wechat-claude · app", "/dev/ttys037");

    expect(script).toContain('if ((tty of t) as text) is "/dev/ttys037" then set isMatch to true');
    expect(script.indexOf("/dev/ttys037")).toBeLessThan(script.indexOf("wechat-claude"));
  });

  test("falls back to the title when no tty is known", () => {
    const script = buildCloseVisibleClientWindowScript("wechat-claude · app");

    expect(script).not.toContain("tty of t");
    expect(script).toContain('if (custom title of t) is "wechat-claude · app" then set isMatch to true');
    expect(script).toContain('if (name of t) is "wechat-claude · app" then set isMatch to true');
  });

  test("waits for the tab to go idle before closing it", () => {
    const script = buildCloseVisibleClientWindowScript("wechat-claude · app", "/dev/ttys037");

    expect(script).toContain("if not (busy of t) then");
    expect(script).toContain("delay 0.1");
    expect(script).toContain('do script "exit" in t');
    // A tab that never goes idle is left open rather than prompting.
    expect(script.indexOf("if isIdle then")).toBeLessThan(script.lastIndexOf('do script "exit" in t'));
  });

  test("never uses the reserved word idle as a variable", () => {
    // `idle` is an AppleScript reserved word (the `on idle` handler);
    // `set idle to false` fails with error -10006 and the whole script
    // never runs, which used to be reported as an unsupported terminal.
    const script = buildCloseVisibleClientWindowScript("wechat-claude · app", "/dev/ttys037");

    expect(script).not.toContain("set idle to");
    expect(script).toContain("set isIdle to false");
    expect(script).toContain("set isIdle to true");
  });

  test("ends the tab with exit instead of the unsupported close command", () => {
    // Terminal's `close` only accepts windows/documents; `close t` on a tab
    // errors with "doesn't understand the close message".
    const script = buildCloseVisibleClientWindowScript("wechat-claude · app", "/dev/ttys037");

    expect(script).not.toContain("close t");
  });

  test("reports how many tabs matched and how many were closed", () => {
    const script = buildCloseVisibleClientWindowScript("wechat-claude · app", "/dev/ttys037");

    expect(script).toContain('return ((count of matched) as text) & ":" & (closedCount as text)');
  });

  test("escapes quotes and backslashes in the title", () => {
    const script = buildCloseVisibleClientWindowScript('a "quoted" \\ title');

    expect(script).toContain('"a \\"quoted\\" \\\\ title"');
  });
});

describe("resolveVisibleClientWindowCloseOutcome", () => {
  test("reports a tab this call closed", () => {
    expect(
      resolveVisibleClientWindowCloseOutcome({
        matched: 1,
        closed: 1,
        ttyAlive: true,
        ttyKnown: true,
      }),
    ).toEqual({ closed: true, outcome: "closed" });
  });

  test("treats a tab that already went away with its client as closed", () => {
    expect(
      resolveVisibleClientWindowCloseOutcome({
        matched: 0,
        closed: 0,
        ttyAlive: false,
        ttyKnown: true,
      }),
    ).toEqual({ closed: true, outcome: "gone" });
  });

  test("reports a tab that matched but stayed busy", () => {
    expect(
      resolveVisibleClientWindowCloseOutcome({
        matched: 1,
        closed: 0,
        ttyAlive: true,
        ttyKnown: true,
      }),
    ).toEqual({ closed: false, outcome: "busy" });
  });

  test("reports a tab left alive in an unsupported terminal", () => {
    expect(
      resolveVisibleClientWindowCloseOutcome({
        matched: 0,
        closed: 0,
        ttyAlive: true,
        ttyKnown: true,
      }),
    ).toEqual({ closed: false, outcome: "unsupported" });
  });

  test("does not claim success when the tty is unknown", () => {
    expect(
      resolveVisibleClientWindowCloseOutcome({
        matched: 0,
        closed: 0,
        ttyAlive: false,
        ttyKnown: false,
      }),
    ).toEqual({ closed: false, outcome: "unsupported" });
  });
});

describe("waitForProcessExit", () => {
  const instantSleep = async () => {};

  test("returns as soon as the process is gone", async () => {
    let alive = true;
    const exited = await waitForProcessExit(4242, {
      timeoutMs: 1_000,
      isAlive: () => alive,
      sleepFn: async () => {
        alive = false;
      },
    });

    expect(exited).toBe(true);
  });

  test("returns false when the process outlives the timeout", async () => {
    const exited = await waitForProcessExit(4242, {
      timeoutMs: 5,
      isAlive: () => true,
      sleepFn: instantSleep,
    });

    expect(exited).toBe(false);
  });

  test("treats an already dead process as exited", async () => {
    expect(
      await waitForProcessExit(4242, { timeoutMs: 0, isAlive: () => false }),
    ).toBe(true);
  });
});

describe("waitForTtyExit", () => {
  test("returns true when no tty is known", async () => {
    expect(await waitForTtyExit(undefined, { timeoutMs: 0 })).toBe(true);
  });

  test("returns as soon as the tty is released", async () => {
    let alive = true;
    const gone = await waitForTtyExit("/dev/ttys007", {
      timeoutMs: 1_000,
      isTtyAlive: () => alive,
      sleepFn: async () => {
        alive = false;
      },
    });

    expect(gone).toBe(true);
  });
});

describe("closeVisibleClientWindowAndWait", () => {
  const closedResult: VisibleClientWindowCloseResult = { closed: true, outcome: "closed" };
  const busyResult: VisibleClientWindowCloseResult = { closed: false, outcome: "busy" };
  const goneResult: VisibleClientWindowCloseResult = { closed: true, outcome: "gone" };

  test("waits for the client to exit before closing the tab", async () => {
    const closedTabs: Array<{ title: string; tty?: string; polls?: number }> = [];
    let alive = true;

    const result = await closeVisibleClientWindowAndWait(
      { title: "wechat-claude-2 · app", tty: "/dev/ttys007", companionPid: 4242 },
      {
        tabGraceMs: 0,
        isPidAlive: () => alive,
        readTty: () => "/dev/ttys007",
        isTtyAlive: () => true,
        sleepFn: async () => {
          alive = false;
        },
        closeTab: (title, tty, options) => {
          closedTabs.push({ title, tty, polls: options?.idlePolls });
          return closedResult;
        },
      },
    );

    expect(result).toEqual(closedResult);
    expect(closedTabs).toHaveLength(1);
    // The client is confirmed gone, so the tab needs the short idle wait.
    expect(closedTabs[0]?.polls).toBe(10);
  });

  test("reaps a client that will not exit on its own", async () => {
    const killed: number[] = [];
    let alive = true;

    const result = await closeVisibleClientWindowAndWait(
      { title: "wechat-claude-2 · app", tty: "/dev/ttys007", companionPid: 4242 },
      {
        tabGraceMs: 0,
        clientExitTimeoutMs: 2,
        reapTimeoutMs: 2,
        isPidAlive: () => alive,
        readTty: () => "/dev/ttys007",
        isTtyAlive: () => true,
        sleepFn: async () => {},
        killProcessTree: (pid) => {
          killed.push(pid);
          alive = false;
        },
        closeTab: () => goneResult,
      },
    );

    expect(killed).toEqual([4242]);
    expect(result).toEqual(goneResult);
  });

  test("does not reap a pid that no longer owns the tab's tty", async () => {
    const killed: number[] = [];

    await closeVisibleClientWindowAndWait(
      { title: "wechat-claude-2 · app", tty: "/dev/ttys007", companionPid: 4242 },
      {
        tabGraceMs: 0,
        clientExitTimeoutMs: 0,
        reapTimeoutMs: 0,
        isPidAlive: () => true,
        readTty: () => "/dev/ttys099",
        isTtyAlive: () => true,
        sleepFn: async () => {},
        killProcessTree: (pid) => killed.push(pid),
        closeTab: () => busyResult,
      },
    );

    expect(killed).toEqual([]);
  });

  test("treats a tab that already closed with its client as gone", async () => {
    let ttyAlive = true;

    const result = await closeVisibleClientWindowAndWait(
      { title: "wechat-claude-2 · app", tty: "/dev/ttys007" },
      {
        tabGraceMs: 0,
        isTtyAlive: () => ttyAlive,
        sleepFn: async () => {
          ttyAlive = false;
        },
        closeTab: () => busyResult,
      },
    );

    expect(result).toEqual(goneResult);
  });

  test("retries the close script once when the tab stays busy", async () => {
    const attempts: Array<number | undefined> = [];
    let calls = 0;

    const result = await closeVisibleClientWindowAndWait(
      { title: "wechat-claude-2 · app", tty: "/dev/ttys007" },
      {
        tabGraceMs: 0,
        ttyExitTimeoutMs: 2,
        isTtyAlive: () => true,
        sleepFn: async () => {},
        closeTab: (_title, _tty, options) => {
          attempts.push(options?.idlePolls);
          calls += 1;
          return calls === 1 ? busyResult : closedResult;
        },
      },
    );

    expect(result).toEqual(closedResult);
    expect(attempts).toEqual([30, 10]);
  });

  test("reports the reason when the tab cannot be closed at all", async () => {
    const result = await closeVisibleClientWindowAndWait(
      { title: "wechat-claude-2 · app", tty: "/dev/ttys007" },
      {
        tabGraceMs: 0,
        ttyExitTimeoutMs: 2,
        isTtyAlive: () => true,
        sleepFn: async () => {},
        closeTab: () => busyResult,
      },
    );

    expect(result).toEqual(busyResult);
  });

  test("keeps an unsupported tab when its tty is still alive", async () => {
    const result = await closeVisibleClientWindowAndWait(
      { title: "wechat-claude-2 · app", tty: "/dev/ttys007" },
      {
        tabGraceMs: 0,
        isTtyAlive: () => true,
        sleepFn: async () => {},
        closeTab: () => ({ closed: false, outcome: "unsupported" }),
      },
    );

    expect(result).toEqual({ closed: false, outcome: "unsupported" });
  });
});
