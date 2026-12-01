// Run against an isolated backup or a stopped app; every command write is rolled back.
// No Telegram requests, source requests or model calls are made.
import assert from "node:assert/strict";
import { Store } from "../dist/store.js";
import { Engine } from "../dist/engine.js";
import { Controller } from "../dist/controller.js";
const path = process.argv[2];
if (!path)
  throw new Error(
    "Usage: node scripts/check-command-latency.mjs /path/to/backup.sqlite",
  );
const start = performance.now();
const store = new Store(path);
console.log(
  JSON.stringify({
    phase: "open_and_migrate",
    ms: Math.round(performance.now() - start),
  }),
);
const engine = new Engine(store, {}, {}, {});
const controller = new Controller(engine, "1", "1");
const watcher = store.all("watchers")[0];
let key = -10000;
function measure(name, action) {
  store.db.exec("BEGIN IMMEDIATE");
  try {
    const start = performance.now();
    action();
    const ms = Math.round(performance.now() - start);
    console.log(JSON.stringify({ command: name, ms }));
    assert.ok(ms < 2000, `${name} blocked for ${ms}ms`);
  } finally {
    store.db.exec("ROLLBACK");
  }
}
try {
  for (const command of [
    "/start",
    "/help",
    "/watches",
    "/stats",
    "/status",
    "/watch test",
    "/search test",
    "/unknown",
  ])
    measure(command.split(" ")[0], () => controller.command(command, key--));
  if (watcher) {
    for (const verb of ["params", "edit", "pause", "resume", "remove"])
      measure(`/${verb}`, () =>
        controller.target(verb, structuredClone(watcher), "", key--),
      );
    measure("watcher-details", () =>
      controller.action(
        { type: "watcher-status", watcherId: watcher.id },
        key--,
      ),
    );
  }
  measure("retry-job", () =>
    controller.action(
      { type: "retry-job", jobId: "latency-probe-missing" },
      key--,
    ),
  );
  measure("housekeeping", () => {
    store.delete("settings", "last-cleanup");
    store.expire();
  });
} finally {
  store.close();
}
