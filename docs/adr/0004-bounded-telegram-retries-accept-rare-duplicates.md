---
status: accepted
date: 2026-09-11
---

# Retry uncertain Telegram sends a bounded number of times and accept rare duplicates

Telegram's `sendMessage` and `sendPhoto` take no idempotency key. If a send times out after the request went out, the bot cannot tell whether the message arrived. The owner chose reliable delivery over strict de-duplication:

- Outgoing messages go through a durable SQLite outbox with one sender per chat.
- After an uncertain send, the same stored message is retried at most twice, after 5 and 30 seconds, or later if Telegram's `retry_after` asks for it.
- After that, the message is marked uncertain and shown in `/status` for the owner to handle.

A duplicate message is therefore possible in this one failure case. The bot never claims exactly-once delivery.

## Related delivery rules

- Automatic alerts are de-duplicated across all watchers by source listing ID. The alert is reserved in the same transaction that creates the outbox entry, so model workers never send on their own.
- An edit to the same listing ID, including a price drop or a bump, is not new. A relist under a different ID is new. There is no fuzzy matching across IDs.
- The record of which listing IDs were delivered outlives the 90-day result retention and the removal of a watcher, so other watchers never repeat an alert.
- Before every attempt, the sender checks again that the watcher is still active, that the criteria revision is current, and that the search has not been canceled. Cancellation cannot recall a message Telegram has already received.
- Telegram receives the problem notices, never the noise:
  - Per-listing failures, skipped photos and allowance waits stay out of the chat.
  - A complete service outage produces one notice after 30 minutes.
  - Actionable authentication or configuration failures are reported immediately.
  - Recovery is silent.

## Considered options

- **Keep uncertain sends unsent until the owner resends them by hand.** This avoids duplicates but can silently lose alerts. The owner rejected it.
- **Retry without limit.** Rejected because it can send repeated duplicates or loop forever.
