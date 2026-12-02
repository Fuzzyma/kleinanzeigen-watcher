---
status: accepted
date: 2026-12-02
---

# One bot and one database per user, in one app

The service was built for one owner (ADR 0003). The owner then wanted to run it for a family member as well. We considered two separate deployments, but chose to let one app serve several users. Each user still has their own Telegram bot and their own SQLite database. The app runs all their bots side by side and shares only what is safe and useful to share.

## Decision

- **A user is a folder** under `USERS_DIR` (`secrets/users/<name>/`). It holds that user's bot token (`telegram-token`) and Telegram user ID (`telegram-owner`). The setup wizard creates it: `scripts/setup.sh <name>`. Two users can't share a bot, because only one poller can read a bot's updates.
- **Everything about a watcher stays per user.** Each bot keeps the single-owner rules of ADR 0003. It accepts only its paired private chat and keeps its own database at `users/<name>/watcher.sqlite` in the state volume. Its watchers, results, alerts, interactions, incidents, statistics and logs live there. No command can see or change another user's data, and there is no admin user.
- **Limits are per user.** `MODEL_CONCURRENCY` sets each user's job workers, and `DAILY_MODEL_LIMIT` applies to each user's database separately (ADR 0006). A busy or over-budget user can't use up another user's allowance or slots.
- **Kleinanzeigen access is shared.** All bots use one source object: one request queue, one minimum gap (`SOURCE_DELAY_MS`) and one backoff (ADR 0001). Adding a user doesn't raise the request rate from the host. An IP block pauses every user, and each user's `/status` shows it. The backoff state lives in `source-access.json` in the state volume, outside the user databases.
- **The runner is shared, with its own cap.** All bots call one runner on one Codex login (ADR 0002). `RUNNER_CONCURRENCY` caps the calls running at once on the host. It is separate from the per-user setting because the users' combined workers can exceed it. When the runner is full it answers HTTP 429. The app treats that as `runner_busy`: the job waits 15 seconds, the call is removed from the daily allowance, the attempt counter stays unchanged, and no model incident is raised.

## Considered options

- **A second Compose deployment per user**, either a second clone or a Compose override with a second app service. This needs no code, but each deployment paces Kleinanzeigen on its own, which multiplies traffic and the risk of a block. Every update and log check is also repeated per deployment.
- **Several users in one bot and one database.** This would need user IDs on every record, authorization on every command and button, and shared listing caches. ADR 0003 already noted that this means redesigning authorization and state. Separate bots and databases give the same result for a few people with much less risk.

## Consequences

- Adding a user means running the wizard and restarting the app. Removing one means deleting their folder, and later their database.
- Users share the Codex account's usage limits. The per-user allowance stops one user from using all of the service's own budget, but not the provider's quota.
- Listings that several users look at are fetched and assessed once per user. With a few users this costs less than the cross-user caching it would replace.
- The app container stays healthy only while every user's scheduler is running. One user's bad configuration stops the app at startup instead of silently dropping that user.
