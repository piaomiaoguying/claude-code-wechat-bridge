// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import fs from "node:fs";

import { t } from "../i18n/index.ts";
import { truncatePreview } from "../core/text-utils.ts";
import { NOTIFICATIONS_FILE } from "./channel-config.ts";

/** Keyword required by the DingTalk custom robot's keyword security setting. */
export const DEFAULT_DINGTALK_KEYWORD = "桥接告警";
/** 0 = alert on every undeliverable send, which is what an expired token needs. */
const DEFAULT_COOLDOWN_SECONDS = 0;
const REQUEST_TIMEOUT_MS = 5_000;

type NotificationsConfig = {
  dingtalkWebhook?: unknown;
  dingtalkKeyword?: unknown;
  dingtalkCooldownSeconds?: unknown;
};

type DingTalkConfig = {
  webhook: string;
  keyword: string;
  cooldownMs: number;
};

let lastNotifiedAtMs = Number.NEGATIVE_INFINITY;

function readDingTalkConfig(filePath: string): DingTalkConfig | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as NotificationsConfig;
    const webhook =
      typeof parsed?.dingtalkWebhook === "string" ? parsed.dingtalkWebhook.trim() : "";
    if (!webhook) {
      return null;
    }
    const keyword =
      typeof parsed.dingtalkKeyword === "string" && parsed.dingtalkKeyword.trim()
        ? parsed.dingtalkKeyword.trim()
        : DEFAULT_DINGTALK_KEYWORD;
    const cooldownSeconds =
      typeof parsed.dingtalkCooldownSeconds === "number" &&
      Number.isFinite(parsed.dingtalkCooldownSeconds) &&
      parsed.dingtalkCooldownSeconds >= 0
        ? parsed.dingtalkCooldownSeconds
        : DEFAULT_COOLDOWN_SECONDS;
    return { webhook, keyword, cooldownMs: cooldownSeconds * 1_000 };
  } catch {
    return null;
  }
}

export type NotifyWechatContextStaleParams = {
  log: (entry: string) => void;
  logError: (message: string) => void;
  /** Overridable for tests; defaults to ~/.cli-bridge/notifications.json. */
  configPath?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

/**
 * Alert the operator over DingTalk when WeChat's context token expires.
 *
 * The bridge cannot refresh the token by itself: only a new inbound WeChat
 * message carries one. Without an out-of-band alert the operator has no way
 * to notice that replies are piling up in the pending queue. Best effort and
 * fire-and-forget; the optional cooldown defaults to zero so every message the
 * CLI fails to push produces an alert. It never throws and never blocks a send.
 */
export async function notifyWechatContextStale(
  params: NotifyWechatContextStaleParams,
): Promise<void> {
  const config = readDingTalkConfig(params.configPath ?? NOTIFICATIONS_FILE);
  if (!config) {
    return;
  }

  const now = params.now?.() ?? Date.now();
  if (config.cooldownMs > 0 && now - lastNotifiedAtMs < config.cooldownMs) {
    return;
  }
  // Set before the request so concurrent stale sends do not fan out.
  lastNotifiedAtMs = now;

  const content = `${config.keyword}：${t("notify.wechat.contextStale")}`;
  try {
    const response = await (params.fetchImpl ?? fetch)(config.webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ msgtype: "text", text: { content } }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const body = (await response.json().catch(() => null)) as {
      errcode?: unknown;
      errmsg?: unknown;
    } | null;
    if (typeof body?.errcode === "number" && body.errcode !== 0) {
      throw new Error(`errcode=${body.errcode} errmsg=${String(body.errmsg ?? "")}`);
    }
    params.log("dingtalk_notify_sent: context=wechat_context_stale");
  } catch (error) {
    const description = error instanceof Error ? error.message : String(error);
    params.logError(`DingTalk notification failed: ${description}`);
    params.log(
      `dingtalk_notify_failed: error=${truncatePreview(description, 200)}`,
    );
  }
}

/** Reset the debounce window; tests call this between cases. */
export function resetDingTalkNotificationState(): void {
  lastNotifiedAtMs = Number.NEGATIVE_INFINITY;
}
