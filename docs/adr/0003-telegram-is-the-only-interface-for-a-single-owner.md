---
status: superseded by 0011
date: 2026-09-11
---

# Telegram is the only interface, for a single owner

This is a personal service for one buyer. A Telegram bot is the only user interface. There is no web UI, no public inbound endpoint and no account system. The app receives `message` and `callback_query` updates through outbound long polling (`getUpdates`). Configuration requires the owner's user ID to equal the chat ID, which means a private chat with exactly one person. Updates from anyone else are rejected before any model work or state change. Pairing uses a one-time `/start` code from the setup wizard. Bot messages are in German, but requests can be written in any language.

## Consequences

- Every management and diagnostic view has to fit Telegram's limits: photo captions of 1,024 characters after parsing, callback data of 64 bytes, and per-chat send pacing. These views are `/watches`, `/params`, `/status`, `/stats` and the result browser. Long output is split across several messages rather than truncated.
- Callbacks use short opaque tokens bound to the owner, the action, a stable entity or run ID and its revision. Stale buttons explain how to refresh instead of applying a different action. Telegram update IDs are stored so that a redelivered update cannot repeat a change.
- Read-only commands and simple controls work without a model call. This includes status, stats, result browsing, pause and remove. They keep working when the daily allowance is used up.
- Multiple users, public onboarding, billing, buying items and contacting sellers are out of scope. Supporting other users would mean redesigning authorization and state, not just changing configuration.

## Superseded

ADR 0011 lets one app serve several users. Each user still gets their own bot and database, and within each bot the rules above still apply.
