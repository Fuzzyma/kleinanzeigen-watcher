---
status: accepted
date: 2026-09-11
---

# SQLite state in one app instance, with retention and compact command views

All durable state lives in one SQLite database (WAL mode), and a single app instance makes every write. Records are JSON documents in an `objects` table keyed by bucket and ID. Queues and accounting have their own tables, such as `jobs` and `usage`. Queries over JSON fields use expression indexes. One instance on one host needs no database server, and a consistent backup is a single file. Use `scripts/backup.mjs` for backups, not a raw file copy.

## Retention

| Data | Kept for |
| --- | --- |
| Search results, listing evidence, continuation state | 90 days |
| Original requests and amendments | Until the watcher is removed |
| Delivered listing IDs | Until an explicit history reset, independent of the two rows above |
| Application logs | 7 days |
| Downloaded images | Deleted once no longer needed |

## Rule: commands and background work must never decode full history

Retained history grew to more than half a million listing records within days. Each fix below was forced by a production incident:

- **2026-09-14.** 511,394 listing records, about 700 MB of JSON, exhausted the app's heap of about 1.9 GB. Regular polls had saved a full snapshot for every listing they had already seen, and stats decoded every record. Now polls only count already-seen listings, and stats aggregate in SQL.
- **2026-09-16.**
  - An expiry predicate took 33.7 s on the message-handling thread.
  - The `/stats` aggregate took 44 s over 528,026 records. Dedicated expression indexes brought it to about 124 ms.
- **Later in September.** Each completed job reloaded every run, about 153 MB of run JSON across 2,829 runs, which starved health checks. Completion now checks only that job's run, and scheduling queries only open runs through an index.
- **2026-11-05.** `/watches` took 27.4 s because it decoded 27,255 runs (642 MB) once per watcher. A compact `run_views` table now holds run metadata without discovery IDs or cursors. SQLite triggers keep it up to date, including for direct SQL writes and older binaries. Replayed against production data, `/watches` took about 3 ms, `/stats` about 130 to 180 ms, and `/status` about 200 ms.

## Consequences

- New command paths and periodic jobs must use indexed queries or the compact views. They must not load and filter whole buckets in JavaScript.
- Only one app instance may run against a database. Scaling out would need a different store.
