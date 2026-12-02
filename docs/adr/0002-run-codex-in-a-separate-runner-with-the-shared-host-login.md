---
status: accepted
date: 2026-09-11
---

# Run Codex in a separate runner container with the shared host login

The owner asked for listings to be assessed by OpenAI's Luna model through Codex at low reasoning. All model work runs as `codex exec` subprocesses in a dedicated `runner` Compose service. The `app` service owns Telegram, SQLite and listing access and calls the runner over an internal network, authenticated with a shared runner secret. The runner holds no Telegram token and cannot write to the database. This keeps the subprocess that reads untrusted listing text and images away from those secrets. The runner bind-mounts the host's existing Codex login directory (`CODEX_AUTH_HOME`) instead of keeping its own login volume.

## Job contract

- Every job uses the fixed model `gpt-6-luna` with `model_reasoning_effort="low"`. It was `gpt-5.6-luna` until 2026-09-23.
- Every job runs with `--ignore-user-config`, a read-only sandbox and `--ephemeral`. Shell, apps, plugins, hooks and multi-agent are disabled. The instructions treat seller text, image text and fetched pages as untrusted evidence.
- Live web search is enabled only for tasks that need research.
- The runner image pins the Codex CLI version.
- A job succeeds only if all of these hold:
  - it was not canceled;
  - its turn completed;
  - it wrote fresh final output;
  - the output matches the JSON schema;
  - the output satisfies the app's own rules.

  Exit code 0 alone is not success. A validation run showed a canceled job exiting with 0 and no output.
- Deadlines are enforced outside Codex, and the job's process group is killed on deadline or cancellation.
- A timeout, a malformed result, or a quota or authentication error is a retryable failure, never a rejected listing. Retries back off from 30 seconds, doubling to an hourly cap, and continue hourly after that.

## Evidence

Bounded checks in September 2026 confirmed the following:

- An image-and-text fixture returned schema-valid output and rejected a hard mismatch even though the seller text contained instructions.
- Live web search found real eBay asking prices and correctly reported that no exact retail price was available.
- A fresh process reused the saved ChatGPT login.
- Four concurrent image jobs finished in 7.22 seconds in total.

Concurrency now defaults to 10 slots per user (`MODEL_CONCURRENCY`, at most 16). Since ADR 0011 the runner has its own cap for all users together (`RUNNER_CONCURRENCY`, default 16, at most 64).

## Considered options

- **Run Codex inside the app process.** Rejected because a model subprocess would then sit next to the Telegram token and the database.
- **A dedicated Codex login volume for the runner.** This was the original plan. At deployment the owner chose to reuse the existing host login instead.
- **Fall back silently to another model or reasoning effort.** Not allowed. Changing the model is an explicit decision, as in the 2026-09-23 migration.

## Consequences

- Logging in or out of Codex on the host affects the runner. The host Codex directory must be kept private, readable and writable by the container user (UID 1000), and backed up separately from the SQLite state.
- The service cannot see a per-call price or the provider's remaining quota. This is why usage is limited by a call count (see ADR 0006).
