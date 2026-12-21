# Kleinanzeigen watcher

A personal Telegram bot that runs one-time searches and recurring watchers on Kleinanzeigen. It assesses each candidate listing's description, photos, fit and price with **gpt-6-luna through Codex at low reasoning**. Only listings that fit your request reach your chat. One install can serve a few people, each with their own bot.

- **[Set up](#set-up)** · **[Use it](#use-it)** · **[Operate it](#operate-it)** · **[Develop](#develop)**
- Design decisions and their evidence: [`docs/adr/`](docs/adr/)
- Domain vocabulary: [`GLOSSARY.md`](GLOSSARY.md)

> **Before you use it:** the watcher reads Kleinanzeigen through the undocumented API of its Android app. Kleinanzeigen's terms require express written consent for automated data collection, and this project has no such agreement ([ADR 0001](docs/adr/0001-read-listings-through-the-android-app-api.md)). You are responsible for how you use it. Keep the default pacing, and never work around a block.

> **AI-developed:** this project was developed heavily with AI. Before you run it, review the code and decide whether the risk is acceptable to you. It comes without any warranty ([MIT license](LICENSE)).

## How it works

```
Telegram bot per user ──▶ app ──▶ Kleinanzeigen app API (search, details, photos)
                           │
                           └──▶ runner ──▶ Codex (gpt-6-luna): interpret requests, plan criteria, assess listings
```

- **app** (`src/main.ts`) runs one bot per user. Each bot polls its own Telegram chat, schedules that user's searches and keeps them in the user's own SQLite database. It delivers alerts through a durable outbox. All users share one paced Kleinanzeigen connection ([ADR 0011](docs/adr/0011-one-bot-and-database-per-user-in-one-app.md)).
- **runner** (`src/runner.ts`) is a separate container that runs bounded Codex jobs on the host's Codex login. Only the app can reach it.
- For each listing that may be new, the app fetches its details and rejects non-EUR or over-budget prices in code. Every remaining listing gets **one combined assessment call**, which reviews up to 12 photos, does web research and judges fit and value. A criteria plan compiled once per watcher revision guides that call ([ADR 0008](docs/adr/0008-single-combined-luna-assessment-per-listing.md)).

| Path                                                           | Contents                                                               |
| -------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `src/engine.ts`                                                | Runs, scans, evaluation, delivery, incidents                           |
| `src/controller.ts`                                            | Telegram commands and buttons                                          |
| `src/listing-assessor.ts`, `src/assessment.ts`, `src/facts.ts` | Combined assessment, its schema and the criteria plan                  |
| `src/model.ts`, `src/runner.ts`                                | Model stages and prompts; the Codex runner service                     |
| `src/sources/kleinanzeigen.ts`                                 | Kleinanzeigen API adapter with pacing and backoff                      |
| `src/store.ts`                                                 | SQLite state, queues and retention                                     |
| `src/alert-cleanup.ts`                                         | Removes alerts for listings that are no longer available               |
| `src/spikes/jev/`                                              | Retired Jev pre-filter experiment ([README](src/spikes/jev/README.md)) |
| `scripts/`                                                     | Setup wizard, backup, and a command-latency check                      |

## Set up

The watcher runs on a Linux computer or server and sends results to a private Telegram chat. That machine must stay running and online for recurring searches.

### Before you start

- Install Docker Engine with the Compose plugin, and Node.js 24 (24.21.0 or newer within 24). Docker runs the watcher and Node.js runs the setup wizard. [Docker](https://docs.docker.com/engine/install/) · [Node.js](https://nodejs.org/en/download)
- Have Telegram and a Codex login that can run the model. You can connect both during setup. Every assessment counts against that account's usage limits.
- Have the Kleinanzeigen Android app on a phone you can connect by USB. The app contains the non-personal client credential the watcher needs to read listings ([ADR 0001](docs/adr/0001-read-listings-through-the-android-app-api.md)).

```sh
node --version
docker compose version
docker info --format '{{.ServerVersion}}'
```

If the last command fails, make sure Docker is running and your user can access it.

### 1. Create and pair your Telegram bot

Pick a short name for yourself, such as `anna`. It names your folder under `secrets/users/` and your database; nobody sees it in Telegram.

```sh
bash scripts/setup.sh anna
```

1. In Telegram, open **@BotFather**, send `/newbot` and follow the prompts. BotFather gives you a **bot token**.
2. Paste the token into the wizard and press Enter. The terminal may not show what you paste.
3. The wizard prints a link and a `/start` message with a one-time code. From the Telegram account that should control the watcher, open the link and tap **Start**. If Telegram sends a plain `/start`, send the full message from the wizard instead.
4. Return to the terminal and press Enter. The wizard saves the bot token and paired chat ID in `secrets/users/anna/`. It also creates the shared secret the two services use with each other.

### 2. Save the Kleinanzeigen credential

The listing API uses a client credential built into every installation of the Kleinanzeigen Android app. It is not your username, password, login token or device ID. The watcher needs the complete HTTP authorization value (`Basic ...`). It is deliberately not included in this repository.

Install [ADB](https://developer.android.com/tools/adb) and [JADX](https://github.com/skylot/jadx). On the phone, enable **Developer options** and **USB debugging**, connect it, and approve the debugging prompt. Then extract the app:

```sh
adb devices
mkdir -p /tmp/kleinanzeigen-app
APP_APK=$(adb shell pm path com.ebay.kleinanzeigen | tr -d '\r' | sed -n 's/^package:\(.*\/base\.apk\)$/\1/p')
test -n "$APP_APK"
adb pull "$APP_APK" /tmp/kleinanzeigen-app/base.apk
jadx --no-res --output-dir /tmp/kleinanzeigen-app/decompiled /tmp/kleinanzeigen-app/base.apk
```

`adb devices` must list one device as `device`, and `test -n "$APP_APK"` must succeed. Otherwise unlock the phone, accept the debugging prompt, and retry.

The app joins two built-in strings as `client-id:client-secret` and Base64-encodes the result with Android's `NO_WRAP` flag. Find the method that does this:

```sh
rg -n 'NO_WRAP|Base64\.encodeToString|"Basic "' /tmp/kleinanzeigen-app/decompiled/sources
```

Follow the method used by the `"Basic "` authorization branch until you reach the two joined strings. Names are obfuscated and change between releases. In app version `2026.36.0` the path ended at `ebk.util.e.c()`. Never post either value in an issue, chat, screenshot or commit.

Write the secret file without putting the values in your shell history. The prompts don't echo what you type:

```sh
mkdir -p secrets && chmod 700 secrets
read -r -s -p 'App client ID: ' APP_CLIENT_ID; printf '\n'
read -r -s -p 'App client secret: ' APP_CLIENT_SECRET; printf '\n'
umask 077
printf 'Basic %s' "$(printf '%s:%s' "$APP_CLIENT_ID" "$APP_CLIENT_SECRET" | base64 | tr -d '\n')" > secrets/kleinanzeigen-authorization
unset APP_CLIENT_ID APP_CLIENT_SECRET
chmod 600 secrets/kleinanzeigen-authorization
rm -rf /tmp/kleinanzeigen-app
```

### 3. Configure Codex

```sh
test -f .env || cp .env.example .env
```

In `.env`, set `CODEX_AUTH_HOME` to the absolute path of the folder holding your Codex login, usually `~/.codex`. For a new login, run `mkdir -p ~/.codex && realpath ~/.codex` and use the printed path.

Build the services and check that the runner sees your login:

```sh
docker compose config --quiet
docker compose build
docker compose run --rm --no-deps --entrypoint codex runner login status
```

If it reports that you are signed out, enable device-code login in your ChatGPT security settings and sign in. Then run the status check again. [Codex sign-in help](https://learn.chatgpt.com/docs/auth?surface=cli#login-on-headless-devices)

```sh
docker compose run --rm --no-deps --entrypoint codex runner login --device-auth
```

The containers run as UID 1000, which must be able to read `secrets/` and read and write the Codex folder.

### 4. Start

```sh
docker compose run --rm --no-deps app node dist/main.js check-config   # expect "ok":true and your user
docker compose up -d
docker compose ps                                                       # both services healthy
```

In the private chat with your bot, send `/help`. Then try `/search Lego bis 50 Euro` for a one-time search, or `/watch Lego bis 50 Euro` for ongoing alerts. If the bot doesn't reply, check that you are using the paired Telegram account, and look at `docker compose logs --tail=50 app runner`.

## Use it

Each bot accepts only the private chat of the user it was paired with ([ADR 0011](docs/adr/0011-one-bot-and-database-per-user-in-one-app.md)). The app registers these commands with Telegram on startup, so they also appear in the chat's command menu. A command sent without its argument asks for it or offers a picker.

| Command                                 | Effect                                                                                    |
| --------------------------------------- | ----------------------------------------------------------------------------------------- |
| `/watch <request>`                      | Create a watcher, which polls every 15 minutes unless you ask otherwise                   |
| `/search <request>`                     | Search once and browse the results                                                        |
| `/watches`                              | List watchers with parameter and "more" buttons                                           |
| `/params <ID or name>`                  | Show the saved queries, filters, requirements, original request and amendments            |
| `/edit`, `/pause`, `/resume`, `/remove` | Change a watcher. Each takes an ID or name, and offers a picker when omitted or ambiguous |
| `/stats`                                | Daily allowance, call durations by stage, queues                                          |
| `/status`                               | Watchers, next polls, unfinished work and recovery controls                               |

Requests are written in plain language and interpreted into **current criteria** ([GLOSSARY](GLOSSARY.md)). Interpretation follows these rules:

- **Clarification.** The bot asks a question when an ambiguity would change retrieval or acceptance. It never asks the same question twice.
- **Location.** No place, or an explicit Germany-wide request, means no location filter. A named place without a radius uses 5 km.
- **Shipping or pickup.** "Shipping or pickup near X" keeps retrieval nationwide and turns the pickup area into a conditional requirement.
- **Budget.** A budget caps the item price. Shipping is separate.
- **Defaults.** Working condition is assumed unless you say otherwise.
- **Non-negotiables.** Explicitly mandatory requirements need a positive, evidenced verdict before a listing can be shown. Facts that depend on outside sources also need actual web research. Ordinary preferences may stay uncertain if the alert discloses it.
- **Bargains.** An explicit bargain request can qualify on a clearly labeled price estimate when no market comparison is available.

When the bot asks a clarification question, answer it by replying in plain text. Buttons pick between options, such as which place you meant or which watcher a command targets.

A new or edited watcher introduces up to three existing matches; **Mehr anzeigen** fetches three more. After that, only newly published listings alert. Alerts are deduplicated per listing across watchers. A resumed watcher sends one catch-up summary for its paused period. Alerts show key facts, condition, one suitability reason, material risks and a used-price range; **Details** lists the evidence and sources.

## Operate it

- **Restarts.** All state, checkpoints and outgoing messages survive restarts. An uncertain Telegram send is retried at most twice, so a rare duplicate is possible ([ADR 0004](docs/adr/0004-bounded-telegram-retries-accept-rare-duplicates.md)).
- **Failures.** Source, auth and model failures stay visible as errors or partial work. They never become empty results or rejected listings. Failed AI calls retry after 30 s, 1, 2, 4, 8, 16 and 32 minutes, then hourly.
- **Notifications.** A service outage is reported once after 30 minutes. Actionable auth and config failures are reported immediately, and recovery is silent. A temporary Kleinanzeigen IP-range block pauses the source for at least an hour and shows only in `/status`.
- **Daily allowance.** Each user has their own `DAILY_MODEL_LIMIT` (default 30,000 calls, reset at 00:00 UTC). Reaching it defers that user's work rather than dropping it, and never blocks other users ([ADR 0006](docs/adr/0006-daily-model-call-allowance.md)).
- **Alert cleanup.** Alerts are rechecked hourly. If a listing is gone (HTTP 404 or 410, or `ad-status: DELETED`), its alert is deleted while Telegram still allows that (48 hours). Older alerts are shortened to "Nicht mehr verfügbar". Network errors and blocks never count as deletion.
- **Retention.** Results are kept for 90 days ([ADR 0005](docs/adr/0005-sqlite-state-with-retention-and-compact-views.md)).

### Add another user

Every user needs their own Telegram bot. Run the wizard with their name, have them open the printed link from their own Telegram account, and restart the app:

```sh
bash scripts/setup.sh ben       # skip its last stage; Codex is already connected
docker compose restart app
```

Users can't see each other's watchers, results or alerts. They share your Codex login and its usage limits, and one Kleinanzeigen connection whose pacing applies to everyone together. To remove a user, stop the app, delete `secrets/users/<name>/`, and start it again. Their database stays in the state volume under `users/<name>/` until you delete it.

### Day to day

```sh
docker compose logs --tail=100 app runner    # service output
docker compose stop                          # pause everything; watchers are kept
docker compose up -d                         # start again, or apply .env changes
git pull && docker compose build && docker compose up -d   # update
```

The app also writes structured event logs (no payloads or secrets) to `users/<name>/logs/` in the state volume and keeps them for 7 days. Both services expose `/healthz`, which Compose uses for its health checks.

### Settings

Set these in `.env`. Compose sets the remaining paths and secret files itself.

| Variable             | Default  | Purpose                                                                  |
| -------------------- | -------- | ------------------------------------------------------------------------ |
| `CODEX_AUTH_HOME`    | required | Host folder with the Codex login, mounted into the runner                |
| `MODEL_CONCURRENCY`  | `10`     | Parallel model calls per user (1–16)                                     |
| `DAILY_MODEL_LIMIT`  | `30000`  | Model calls per user and UTC day before that user's work is deferred     |
| `RUNNER_CONCURRENCY` | `16`     | Model calls running at once across all users (1–64)                      |
| `SOURCE_DELAY_MS`    | `1000`   | Minimum gap between Kleinanzeigen requests, for all users (at least 100) |

When the runner is full, a user's call waits a few seconds and tries again. That wait doesn't count against the daily allowance.

### Backups

Each user has their own database. Back it up consistently, not by copying the file:

```sh
docker compose exec app node scripts/backup.mjs anna /tmp/anna.sqlite
docker compose cp app:/tmp/anna.sqlite ./anna.sqlite
```

Restore only while the app is stopped. Back up the Codex login folder separately. Never delete volumes during an upgrade.

The Kleinanzeigen API is undocumented. It was verified with bounded reads, and sustained access is not guaranteed. Don't raise source traffic just because model concurrency is higher.

## Develop

Requires Node 24.21.x and pnpm.

```sh
pnpm install
pnpm check      # type check
pnpm test       # unit and integration tests
pnpm format     # Prettier
pnpm build
```

The integration tests use temporary SQLite databases and fake source, model and Telegram services. The runner tests drive a fake Codex executable to check process lifecycle, output validation and cleanup. Nothing contacts real services.

To run outside Docker, install the `codex` CLI on your `PATH` and build with `pnpm build`. Then:

1. Start the runner with `RUNNER_SECRET_FILE` and `CODEX_HOME` set: `pnpm runner`. It listens on `RUNNER_PORT`, default 8765.
2. Start the app with `pnpm start` and these variables set:
   - `KLEINANZEIGEN_AUTHORIZATION_FILE`;
   - `RUNNER_SECRET_FILE`;
   - `RUNNER_URL=http://127.0.0.1:8765`.

   Users are read from `USERS_DIR`, default `./secrets/users`, with one folder per user holding `telegram-token` and `telegram-owner`. State goes to `STATE_DIR`, default `./state`, and the health endpoint listens on `HEALTH_PORT`, default 8080. Both secrets can also be passed directly as the variable without `_FILE`. `pnpm check-config` validates the settings without printing secrets.

`node scripts/check-command-latency.mjs <backup.sqlite>` replays Telegram commands against a database backup and rolls back every write. Run it after `pnpm build` to catch commands that would read too much history.

Record new architectural decisions as ADRs in [`docs/adr/`](docs/adr/). Contributor and agent conventions are in [`AGENTS.md`](AGENTS.md).

## Contributing

Contributions are welcome, but there is no guarantee that they will be accepted.

## License

[MIT](LICENSE)
