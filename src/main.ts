import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.ts";
import type { UserConfig } from "./config.ts";
import { Store } from "./store.ts";
import { KleinanzeigenSource } from "./sources/kleinanzeigen.ts";
import type { Source } from "./source.ts";
import { RemoteModel } from "./model.ts";
import type { Model } from "./model.ts";
import { Telegram } from "./telegram.ts";
import { AlertCleanup } from "./alert-cleanup.ts";
import { Engine } from "./engine.ts";
import { Controller, commands } from "./controller.ts";
import { logger } from "./log.ts";

/** Source access state is shared by all users, so it lives outside their databases. */
function fileState(path: string) {
  return {
    read() {
      try {
        return JSON.parse(readFileSync(path, "utf8")) as {
          blockedUntil: number;
        };
      } catch {
        return undefined;
      }
    },
    write(state: { blockedUntil: number }) {
      writeFileSync(path + ".tmp", JSON.stringify(state), { mode: 0o600 });
      renameSync(path + ".tmp", path);
    },
  };
}

interface Shared {
  source: Source;
  model: Model;
  dailyLimit: number;
  concurrency: number;
}

/** Runs one user's bot: its own store, Telegram polling, sender and job workers. */
function startUser(user: UserConfig, shared: Shared, stop: AbortSignal) {
  const store = new Store(user.state);
  store.recover();
  const log = logger(user.logs);
  const telegram = new Telegram(user.token, user.owner);
  const engine = new Engine(
    store,
    shared.source,
    shared.model,
    telegram,
    shared.dailyLimit,
    shared.concurrency,
  );
  const controller = new Controller(engine, user.owner, user.owner);
  const cleanup = new AlertCleanup(store, shared.source, telegram);
  const state = { heartbeat: Date.now() };
  let menuReady = false;
  let lastLogDay = new Date().toISOString().slice(0, 10);
  const pause = (ms: number) =>
    sleep(ms, undefined, { signal: stop }).catch(() => {});
  const loops = [
    (async () => {
      while (!stop.aborted) {
        try {
          await cleanup.checkOne(stop);
        } catch {
          log("alert_cleanup_failed");
        }
        await pause(5000);
      }
    })(),
    (async () => {
      while (!stop.aborted) {
        try {
          engine.schedule();
          state.heartbeat = Date.now();
          const day = new Date().toISOString().slice(0, 10);
          if (day !== lastLogDay) {
            log("maintenance");
            lastLogDay = day;
          }
        } catch {
          log("schedule_failed");
        }
        await pause(1000);
      }
    })(),
    (async () => {
      while (!stop.aborted) {
        try {
          await engine.deliverOne();
        } catch {
          log("sender_failed");
        }
        await pause(1100);
      }
    })(),
    (async () => {
      while (!stop.aborted) {
        try {
          const offset = store.get<number>("settings", "telegram-offset") ?? 0;
          // Retried with polling until Telegram accepts the command menu.
          menuReady ||= await telegram.setCommands(commands).then(
            () => true,
            () => false,
          );
          const updates = await telegram.updates(offset, stop);
          for (const update of updates) {
            controller.handle(update);
            store.put("settings", "telegram-offset", update.update_id + 1);
            if (
              update.callback_query &&
              String(update.callback_query.from.id) === user.owner &&
              String(update.callback_query.message?.chat.id) === user.owner &&
              update.callback_query.message?.chat.type === "private"
            )
              await telegram
                .answerCallback(update.callback_query.id)
                .catch(() => {});
          }
          engine.incident("telegram-poll", false);
        } catch {
          if (!stop.aborted) {
            engine.incident("telegram-poll", true, "poll_failed");
            await pause(5000);
          }
        }
      }
    })(),
    ...Array.from({ length: shared.concurrency }, () =>
      (async () => {
        while (!stop.aborted) {
          const job = store.claim();
          if (job) await engine.process(job);
          else await pause(250);
        }
      })(),
    ),
  ];
  log("started", { model: "gpt-6-luna", concurrency: shared.concurrency });
  return { name: user.name, store, engine, state, loops };
}

async function main() {
  const c = config();
  if (process.argv[2] === "check-config") {
    console.log(
      JSON.stringify({
        ok: true,
        model: "gpt-6-luna",
        effort: "low",
        users: c.users.map((u) => u.name),
        concurrency: c.concurrency,
        dailyLimit: c.dailyLimit,
      }),
    );
    return;
  }
  mkdirSync(c.stateDir, { recursive: true, mode: 0o700 });
  const stop = new AbortController();
  const shared: Shared = {
    source: new KleinanzeigenSource(c.authorization, c.sourceDelay, fetch, {
      state: fileState(join(c.stateDir, "source-access.json")),
    }),
    model: new RemoteModel(c.runner, c.runnerSecret),
    dailyLimit: c.dailyLimit,
    concurrency: c.concurrency,
  };
  const bots = c.users.map((user) => startUser(user, shared, stop.signal));
  const server = createServer((req, res) => {
    if (req.url !== "/healthz") {
      res.writeHead(404).end();
      return;
    }
    const ok = bots.every((b) => Date.now() - b.state.heartbeat < 60_000);
    res.writeHead(ok ? 200 : 503, { "Content-Type": "application/json" }).end(
      JSON.stringify({
        ok,
        users: bots.length,
        runningJobs: bots.reduce((n, b) => n + b.engine.running.size, 0),
      }),
    );
  }).listen(c.port, "0.0.0.0");
  const halt = () => {
    stop.abort();
    for (const b of bots) for (const a of b.engine.running.values()) a.abort();
    server.close();
  };
  process.once("SIGTERM", halt);
  process.once("SIGINT", halt);
  const loops = bots.flatMap((b) => b.loops);
  try {
    await Promise.all(loops);
  } catch (e) {
    halt();
    await Promise.allSettled(loops);
    throw e;
  } finally {
    for (const b of bots) b.store.close();
  }
}
main().catch(() => {
  console.error(
    JSON.stringify({
      event: "fatal_startup_or_runtime_error",
      hint: "Check required secret files, user folders, state permissions and configuration.",
    }),
  );
  process.exitCode = 1;
});
