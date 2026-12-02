---
status: accepted
date: 2026-09-11
---

# Limit model usage with a daily call allowance

Codex runs on a subscription login (ADR 0002), so the service sees neither the cost of a call nor the provider's remaining quota. A broad watcher can still produce thousands of calls a day. We therefore count calls instead of tokens or money:

- Every model call is reserved atomically before dispatch against `DAILY_MODEL_LIMIT` per UTC day, across all of a user's workers. Since ADR 0011 each user has their own allowance. This includes every stage, plan compilation, interpretation, retries and calls that fail. Calls the shared runner turns away as busy are not counted, because they never started.
- When the allowance runs out, model work waits until 00:00 UTC or until the owner raises the limit. Work is never discarded.
- Commands that need the model reply that they are saved and waiting for the reset.
- `/stats` shows used, limit and remaining calls, the reset time, and per-stage counts and durations. These are the service's own counters, not the provider's quota.

## History

The allowance started at 500 calls a day. As watchers were broadened, the owner raised it to 1,000, 1,500, 3,000, 5,000, 10,000 and then 30,000 between 2026-09-12 and 2026-09-13. Each increase released the waiting jobs without resetting recorded usage.

## Consequences

- The allowance is a safety valve, not a cost forecast. Hitting it says nothing about Codex limits, and staying under it does not guarantee Codex will accept the calls.
- Changing the limit is a configuration change: edit `.env` and recreate the services.
- Broad search terms with strict criteria are what consume the allowance. The usual fix is to narrow the watcher's queries, not to raise the limit.
