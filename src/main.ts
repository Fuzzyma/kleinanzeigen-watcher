import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { config } from "./config.ts";
import { Store } from "./store.ts";
import { KleinanzeigenSource } from "./sources/kleinanzeigen.ts";
import { RemoteModel } from "./model.ts";
import { Telegram } from "./telegram.ts";
import { AlertCleanup } from "./alert-cleanup.ts";
import { Engine } from "./engine.ts";
import { Controller, commands } from "./controller.ts";
import { dirname, join } from "node:path";
import { logger } from "./log.ts";

async function main() {
  const c = config();
  if (process.argv[2] === "check-config") {
    console.log(
      JSON.stringify({
        ok: true,
        model: "gpt-6-luna",
        effort: "low",
        concurrency: c.concurrency,
        dailyLimit: c.dailyLimit,
      }),
    );
    return;
  }
  const store = new Store(c.state);
  store.recover();
  const log = logger(join(dirname(c.state), "logs"));
  const telegram = new Telegram(c.token, c.chat);
  const engine = new Engine(
    store,
    new KleinanzeigenSource(c.authorization, c.sourceDelay, fetch, {
      state: {
        read: () => store.get("source-access", "kleinanzeigen"),
        write: (state) => store.put("source-access", "kleinanzeigen", state),
      },
    }),
    new RemoteModel(c.runner, c.runnerSecret),
    telegram,
    c.dailyLimit,
    c.concurrency,
  );
  const controller = new Controller(engine, c.owner, c.chat),
    stop = new AbortController();
  let heartbeat = Date.now();
  let menuReady = false;
  let lastLogDay = new Date().toISOString().slice(0, 10);
  const server = createServer((req, res) => {
    if (req.url !== "/healthz") {
      res.writeHead(404).end();
      return;
    }
    const ok = Date.now() - heartbeat < 60_000;
    res.writeHead(ok ? 200 : 503, { "Content-Type": "application/json" }).end(
      JSON.stringify({
        ok,
        runningJobs: engine.running.size,
        slots: c.concurrency,
      }),
    );
  }).listen(c.port, "0.0.0.0");
  const halt = () => {
    stop.abort();
    for (const a of engine.running.values()) a.abort();
    server.close();
  };
  process.once("SIGTERM", halt);
  process.once("SIGINT", halt);
  const cleanup = new AlertCleanup(store, engine.source, telegram);
  const loops = [
    (async () => {
      while (!stop.signal.aborted) {
        try {
          await cleanup.checkOne(stop.signal);
        } catch {
          log("alert_cleanup_failed");
        }
        await sleep(5000, undefined, { signal: stop.signal }).catch(() => {});
      }
    })(),
    (async () => {
      while (!stop.signal.aborted) {
        try {
          engine.schedule();
          heartbeat = Date.now();
          const day = new Date().toISOString().slice(0, 10);
          if (day !== lastLogDay) {
            log("maintenance");
            lastLogDay = day;
          }
        } catch {
          log("schedule_failed");
        }
        await sleep(1000, undefined, { signal: stop.signal }).catch(() => {});
      }
    })(),
    (async () => {
      while (!stop.signal.aborted) {
        try {
          await engine.deliverOne();
        } catch {
          log("sender_failed");
        }
        await sleep(1100, undefined, { signal: stop.signal }).catch(() => {});
      }
    })(),
    (async () => {
      while (!stop.signal.aborted) {
        try {
          const offset = store.get<number>("settings", "telegram-offset") ?? 0;
          // Retried with polling until Telegram accepts the command menu.
          menuReady ||= await telegram.setCommands(commands).then(
            () => true,
            () => false,
          );
          const updates = await telegram.updates(offset, stop.signal);
          for (const update of updates) {
            controller.handle(update);
            store.put("settings", "telegram-offset", update.update_id + 1);
            if (
              update.callback_query &&
              String(update.callback_query.from.id) === c.owner &&
              String(update.callback_query.message?.chat.id) === c.chat &&
              update.callback_query.message?.chat.type === "private"
            )
              await telegram
                .answerCallback(update.callback_query.id)
                .catch(() => {});
          }
          engine.incident("telegram-poll", false);
        } catch {
          if (!stop.signal.aborted) {
            engine.incident("telegram-poll", true, "poll_failed");
            await sleep(5000, undefined, { signal: stop.signal }).catch(
              () => {},
            );
          }
        }
      }
    })(),
    ...Array.from({ length: c.concurrency }, () =>
      (async () => {
        while (!stop.signal.aborted) {
          const job = store.claim();
          if (job) await engine.process(job);
          else
            await sleep(250, undefined, { signal: stop.signal }).catch(
              () => {},
            );
        }
      })(),
    ),
  ];
  log("started", { model: "gpt-6-luna", concurrency: c.concurrency });
  try {
    await Promise.all(loops);
  } catch (e) {
    halt();
    await Promise.allSettled(loops);
    throw e;
  } finally {
    store.close();
  }
}
main().catch(() => {
  console.error(
    JSON.stringify({
      event: "fatal_startup_or_runtime_error",
      hint: "Check required secret files, state permissions and configuration.",
    }),
  );
  process.exitCode = 1;
});
