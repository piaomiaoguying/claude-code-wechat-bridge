# Privacy

This project is a local bridge. It has no backend service and does not send telemetry to the maintainers.

## Local data

Credentials and runtime state live under `~/.cli-bridge` (or `CLI_BRIDGE_DATA_DIR`), including:

- WeChat / WeCom / Telegram login credentials and the paired operator identity;
- sync cursors and context tokens;
- window/session mappings and restart plans;
- inbound attachments and logs.

These files are local-only. Do not commit them, upload them in issues, or include them in a public repository.

## Message flow

Messages are sent through the channel you configure (WeChat iLink, WeCom smart bot, Telegram Bot API). The bridge talks to those services directly; it does not route messages through a project-operated server. Your model requests go to the Claude Code installation and API endpoint you configured.

## Logs and screenshots

`bridge.log` and the restart logs can contain message previews, paths, session IDs, and error text. Redact credentials, phone numbers, WeChat IDs, internal paths, and private project names before sharing logs or screenshots publicly.

## Public release checklist

Before publishing a fork, scan tracked files and assets for personal paths (`/Users/<name>`, `C:\Users\<name>`), internal project names, tokens/webhooks, phone numbers, chat screenshots, and personal email addresses. Publish from a clean history rather than a local history that contains internal notes.
