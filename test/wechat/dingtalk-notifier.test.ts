// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { setLocale } from "../../src/i18n/index.ts";
import {
  DEFAULT_DINGTALK_KEYWORD,
  notifyWechatContextStale,
  resetDingTalkNotificationState,
} from "../../src/wechat/dingtalk-notifier.ts";

let dir: string;
let configPath: string;

beforeEach(() => {
  setLocale("zh");
  resetDingTalkNotificationState();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "dingtalk-notifier-"));
  configPath = path.join(dir, "notifications.json");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeConfig(value: unknown): void {
  fs.writeFileSync(configPath, JSON.stringify(value), "utf8");
}

function makeFetch(response: { ok?: boolean; status?: number; body?: unknown } = {}) {
  const calls: Array<{ url: string; body: string }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: String(init.body ?? "") });
    return {
      ok: response.ok ?? true,
      status: response.status ?? 200,
      json: async () => response.body ?? { errcode: 0, errmsg: "ok" },
    };
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function makeLoggers() {
  const logs: string[] = [];
  const errors: string[] = [];
  return {
    logs,
    errors,
    log: (entry: string) => logs.push(entry),
    logError: (message: string) => errors.push(message),
  };
}

describe("DingTalk context-stale notification", () => {
  test("does nothing without a webhook", async () => {
    const { fetchImpl, calls } = makeFetch();
    const { log, logError, logs } = makeLoggers();

    await notifyWechatContextStale({ configPath, fetchImpl, log, logError });

    expect(calls).toHaveLength(0);
    expect(logs).toHaveLength(0);
  });

  test("sends the keyword-prefixed alert to the webhook", async () => {
    writeConfig({
      dingtalkWebhook: "https://example.test/robot/send?access_token=abc",
      dingtalkKeyword: "桥接告警",
    });
    const { fetchImpl, calls } = makeFetch();
    const { log, logError, logs } = makeLoggers();

    await notifyWechatContextStale({ configPath, fetchImpl, log, logError });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://example.test/robot/send?access_token=abc");
    const payload = JSON.parse(calls[0]?.body ?? "{}");
    expect(payload.msgtype).toBe("text");
    expect(payload.text.content).toContain("桥接告警");
    expect(payload.text.content).toContain("微信上下文已失效");
    expect(logs).toContain("dingtalk_notify_sent: context=wechat_context_stale");
  });

  test("falls back to the default keyword", async () => {
    writeConfig({ dingtalkWebhook: "https://example.test/robot/send?access_token=abc" });
    const { fetchImpl, calls } = makeFetch();
    const { log, logError } = makeLoggers();

    await notifyWechatContextStale({ configPath, fetchImpl, log, logError });

    const payload = JSON.parse(calls[0]?.body ?? "{}");
    expect(payload.text.content.startsWith(DEFAULT_DINGTALK_KEYWORD)).toBe(true);
  });

  test("suppresses repeats inside the cooldown window", async () => {
    writeConfig({
      dingtalkWebhook: "https://example.test/robot/send?access_token=abc",
      dingtalkCooldownSeconds: 600,
    });
    const { fetchImpl, calls } = makeFetch();
    const { log, logError } = makeLoggers();

    await notifyWechatContextStale({ configPath, fetchImpl, log, logError, now: () => 1_000 });
    await notifyWechatContextStale({ configPath, fetchImpl, log, logError, now: () => 2_000 });
    expect(calls).toHaveLength(1);

    await notifyWechatContextStale({ configPath, fetchImpl, log, logError, now: () => 602_000 });
    expect(calls).toHaveLength(2);
  });

  test("logs a DingTalk errcode without throwing", async () => {
    writeConfig({ dingtalkWebhook: "https://example.test/robot/send?access_token=abc" });
    const { fetchImpl } = makeFetch({
      body: { errcode: 310000, errmsg: "keywords not in content" },
    });
    const { log, logError, errors, logs } = makeLoggers();

    await notifyWechatContextStale({ configPath, fetchImpl, log, logError });

    expect(errors[0]).toContain("errcode=310000");
    expect(logs.some((entry) => entry.startsWith("dingtalk_notify_failed"))).toBe(true);
  });

  test("swallows network failures", async () => {
    writeConfig({ dingtalkWebhook: "https://example.test/robot/send?access_token=abc" });
    const fetchImpl = (async () => {
      throw new Error("connect ECONNREFUSED");
    }) as unknown as typeof fetch;
    const { log, logError, errors, logs } = makeLoggers();

    await notifyWechatContextStale({ configPath, fetchImpl, log, logError });

    expect(errors[0]).toContain("ECONNREFUSED");
    expect(logs.some((entry) => entry.startsWith("dingtalk_notify_failed"))).toBe(true);
  });
});
