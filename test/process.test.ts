import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  readdir,
  readFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Store } from "../src/store.ts";

test("actual application process exposes health, stops cleanly and reopens persistent state without external calls", async () => {
  const root = await mkdtemp(join(tmpdir(), "watcher-process-"));
  const preload = join(root, "offline.mjs");
  await writeFile(
    preload,
    `globalThis.fetch=async()=>{await new Promise(r=>setTimeout(r,25));return new Response(JSON.stringify({ok:true,result:[]}));};`,
  );
  const socket = createServer();
  await new Promise<void>((r) => socket.listen(0, "127.0.0.1", r));
  const address = socket.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  await new Promise<void>((r) => socket.close(() => r()));
  const usersDir = join(root, "users"),
    stateDir = join(root, "state");
  for (const [name, n] of [
    ["me", 1],
    ["brother", 2],
  ] as const) {
    await mkdir(join(usersDir, name), { recursive: true });
    await writeFile(join(usersDir, name, "telegram-token"), `${n}:testsecret`);
    await writeFile(join(usersDir, name, "telegram-owner"), String(n));
  }
  const state = (name: string) =>
    join(stateDir, "users", name, "watcher.sqlite");
  await mkdir(join(stateDir, "users", "me"), { recursive: true });
  const initial = new Store(state("me"));
  initial.put("settings", "sentinel", "survives");
  initial.close();
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const child = spawn(
        process.execPath,
        [
          "--import",
          preload,
          fileURLToPath(new URL("../src/main.js", import.meta.url)),
        ],
        {
          env: {
            ...process.env,
            USERS_DIR: usersDir,
            KLEINANZEIGEN_AUTHORIZATION: "testsecret",
            KLEINANZEIGEN_AUTHORIZATION_FILE: "",
            RUNNER_SECRET: "testsecret",
            RUNNER_SECRET_FILE: "",
            RUNNER_URL: "http://127.0.0.1:1",
            STATE_DIR: stateDir,
            HEALTH_PORT: String(port),
          },
          stdio: "ignore",
        },
      );
      const exit = new Promise<number | null>((r) => child.once("exit", r));
      try {
        let healthy = false;
        for (let i = 0; i < 50; i++) {
          try {
            const r = await fetch(`http://127.0.0.1:${port}/healthz`);
            const body = await r.json();
            healthy = r.ok && body.ok && body.users === 2;
            if (healthy) break;
          } catch {
            /* starting */
          }
          await sleep(50);
        }
        assert.equal(healthy, true);
        child.kill("SIGTERM");
        const result = await Promise.race([
          exit,
          sleep(3000).then(() => "timeout"),
        ]);
        assert.equal(result, 0);
      } finally {
        child.kill("SIGKILL");
      }
      const reopened = new Store(state("me"));
      assert.equal(reopened.get("settings", "sentinel"), "survives");
      reopened.close();
      const other = new Store(state("brother"));
      assert.equal(
        other.get("settings", "sentinel"),
        undefined,
        "users never share a database",
      );
      other.close();
    }
    for (const name of ["me", "brother"]) {
      const logs = join(stateDir, "users", name, "logs");
      const files = await readdir(logs);
      assert.ok(files.length);
      for (const file of files)
        assert.equal(
          (await readFile(join(logs, file), "utf8")).includes("testsecret"),
          false,
        );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("stats and completed search results stay responsive with history larger than the JS heap", async () => {
  const root = await mkdtemp(join(tmpdir(), "watcher-history-"));
  const state = join(root, "watcher.sqlite");
  const store = new Store(state);
  try {
    store.transaction(() => {
      const description = "x".repeat(64 * 1024);
      for (let i = 0; i < 1200; i++)
        store.put("entries", `history:${i}`, {
          id: `history:${i}`,
          runId: "history",
          accepted: false,
          stage: "done",
          listing: { id: String(i), description },
        });
      for (let i = 0; i < 1200; i++)
        store.put("runs", `past:${i}`, {
          id: `past:${i}`,
          kind: "poll",
          status: "complete",
          expires: Date.now() + 86400000,
          queries: [{ done: true, seen: [description] }],
          criteria: { name: "Past run" },
        });
      for (const id of ["b", "a"])
        store.put("entries", `focus:${id}`, {
          id: `focus:${id}`,
          runId: "focus",
          accepted: true,
          stage: "done",
          missing: id === "b" ? ["1", "2", "3"] : [],
          listing: { id, description: "matching result" },
        });
      store.put("runs", "focus", {
        id: "focus",
        kind: "search",
        status: "running",
        expires: Date.now() + 86400000,
        queries: [{ done: true }],
        criteria: { name: "Focus" },
        checked: 2,
        introduced: 0,
      });
    });
    store.close();
    const source = (name: string) =>
      new URL(`../src/${name}.js`, import.meta.url).href;
    const script = `
      import assert from "node:assert/strict";
      import {Store} from ${JSON.stringify(source("store"))};
      import {Engine} from ${JSON.stringify(source("engine"))};
      import {Controller} from ${JSON.stringify(source("controller"))};
      const store = new Store(process.argv[1]);
      const engine = new Engine(store, null, null, null);
      const messages = [];
      let picker;
      engine.notify = (key, message) => {
        messages.push(message.text);
        if (key.startsWith("pick:")) picker = message;
      };
      const controller = new Controller(engine, "1", "1");
      controller.command("/stats", 1);
      assert.ok(messages.some(text => text.includes("1202 · akzeptiert: 2")));
      assert.ok(messages.some(text => text.includes("Übersprungene Fotos: 3")));
      assert.deepEqual(engine.entries("focus").map(e => e.listing.id), ["b", "a"]);
      engine.schedule();
      engine.completeRuns();
      assert.equal(store.get("runs", "focus").status, "complete");
      assert.ok(messages.some(text => text.includes("Suche abgeschlossen: 2 Treffer")));
      store.put("watchers", "remove-me", {id:"remove-me", revision:1, active:true, criteria:{name:"Remove me", summary:"Test"}});
      store.put("runs", "remove-run", {id:"remove-run", watcherId:"remove-me", status:"running", expires:Date.now()+86400000});
      store.enqueue("remove-job", "evaluate", {}, "remove-run");
      controller.command("/remove", 2);
      controller.handle({update_id:3,callback_query:{id:"remove",data:picker.buttons[0][0].callback_data,from:{id:1},message:{message_id:1,chat:{id:1,type:"private"}}}});
      assert.equal(store.get("watchers", "remove-me"), undefined);
      assert.equal(store.get("runs", "remove-run").status, "canceled");
      assert.equal(store.jobs("remove-run")[0].status, "canceled");
      assert.equal(store.get("runs", "past:0").status, "complete");
      assert.ok(messages.some(text=>text.includes("entfernt")));
      store.close();
      console.log("history-memory-check passed");
    `;
    const result = spawnSync(
      process.execPath,
      ["--max-old-space-size=64", "--input-type=module", "-e", script, state],
      { encoding: "utf8", timeout: 20000, maxBuffer: 100000 },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /history-memory-check passed/);
  } finally {
    if (store.db.isOpen) store.close();
    await rm(root, { recursive: true, force: true });
  }
});
