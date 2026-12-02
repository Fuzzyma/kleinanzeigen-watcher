import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import { Engine } from "../src/engine.ts";
import { Controller, commands } from "../src/controller.ts";
import { DAY, WorkError } from "../src/domain.ts";
import type {
  Criteria,
  Delivery,
  Entry,
  Fit,
  Listing,
  Message,
  Run,
  Value,
} from "../src/domain.ts";
import type { Model, Stage } from "../src/model.ts";
import type { AssessmentWire } from "../src/assessment.ts";
import type { Source } from "../src/source.ts";
import type { Messenger, Update } from "../src/telegram.ts";
import { TelegramError } from "../src/telegram.ts";

const criteria: Criteria = {
  name: "Laptop Schnäppchen",
  summary: "Laptops bis 130 €, Deutschland, funktionsfähig",
  queries: ["laptop"],
  maxPrice: 130,
  totalBudget: false,
  bargain: true,
  location: null,
  radiusKm: null,
  requirements: ["working", "MacBooks only M1"],
  intervalMinutes: 15,
};
const listing = (n: number): Listing => ({
  id: String(n),
  url: `https://www.kleinanzeigen.de/s-anzeige/${n}`,
  title: `Laptop ${n}`,
  description: "Working laptop",
  price: 100,
  priceType: "FIXED",
  currency: "EUR",
  location: "Hamburg",
  published: Date.UTC(2026, 8, 10),
  images: [],
  attributes: [],
  shipping: "Versand +6 €",
});
const fit: Fit = {
  outcome: "match",
  reasons: ["Passend"],
  uncertainties: [],
  reviewed: [],
};
const value: Value = {
  rating: "bargain",
  estimated: true,
  rationale: "Geschätzt anhand der Ausstattung",
  sources: [],
};
// Answers the planner with a minimal valid plan and every assessment with the
// shared fit and value, meeting each mandatory requirement by seller evidence.
function planFor(input: unknown) {
  const ids = (input as { rules: { id: string }[] }).rules.map((r) => r.id);
  return {
    plan: {
      facts: [
        {
          id: "item",
          itemCategory: true,
          question: "Was wird angeboten?",
          ruleIds: ["item"],
          options: [
            {
              id: "item",
              description: "Gesuchter Artikel",
              itemRelation: "requested_item",
            },
            {
              id: "other",
              description: "Anderer Artikel",
              itemRelation: "undetermined",
            },
            {
              id: "missing",
              description: "Unklar",
              itemRelation: "undetermined",
            },
          ],
          missingAction: "none",
          followup: "",
          ramCapacity: null,
        },
      ],
      deferred: [],
      codeRules: ids,
      photoTasks: [],
    },
    pickup: null,
  };
}
function assessment(
  input: unknown,
  result: Fit = fit,
  status: "met" | "failed" | "unknown" = "met",
): AssessmentWire {
  const keys = Object.keys(
    (input as { mandatoryCheckKeys: Record<string, string> })
      .mandatoryCheckKeys,
  );
  return {
    fit: {
      ...result,
      requirementChecks: Object.fromEntries(
        keys.map((key) => [
          key,
          { status, evidence: "Verkäuferangabe", sourceIds: [] },
        ]),
      ),
    },
    value,
    modelGeneration: null,
    evidenceSources: [],
    audit: { unresolvedResearch: [] },
  };
}
class FakeModel implements Model {
  calls: Stage[] = [];
  async call<T>(
    stage: Stage,
    input: unknown,
    _images?: string[],
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    this.calls.push(stage);
    return {
      result: (stage === "interpret"
        ? { question: null, criteria }
        : stage === "fact_plan"
          ? planFor(input)
          : assessment(input)) as T,
    };
  }
}
class FakeSource implements Source {
  pages: Listing[][] = [
    [listing(1), listing(2)],
    [listing(2), listing(3), listing(4)],
  ];
  async search(
    _term: string,
    _c: Criteria,
    _l: string | undefined,
    next: string | null,
  ) {
    const n = next ? Number(next) : 0;
    return {
      listings: this.pages[n] ?? [],
      next: n + 1 < this.pages.length ? String(n + 1) : null,
      total: new Set(this.pages.flat().map((l) => l.id)).size,
    };
  }
  async detail(key: string) {
    return this.pages.flat().find((l) => l.id === key)!;
  }
  async image() {
    return "";
  }
  async locations() {
    return [{ id: "7002", name: "Altona" }];
  }
}
class FakeTelegram implements Messenger {
  sent: Message[] = [];
  error?: TelegramError;
  async send(m: Message) {
    this.sent.push(structuredClone(m));
    if (this.error) throw this.error;
    return this.sent.length;
  }
  async updates() {
    return [];
  }
  async answerCallback() {}
}
function setup(path = ":memory:") {
  let now = Date.UTC(2026, 8, 11);
  const store = new Store(path, () => now),
    source = new FakeSource(),
    model = new FakeModel(),
    telegram = new FakeTelegram();
  const engine = new Engine(store, source, model, telegram),
    controller = new Controller(engine, "1", "1");
  return {
    store,
    source,
    model,
    telegram,
    engine,
    controller,
    advance: (n: number) => {
      now += n;
    },
  };
}
async function drain(x: ReturnType<typeof setup>) {
  for (let n = 0; n < 1000; n++) {
    const job = x.store.claim();
    if (!job) return;
    await x.engine.process(job);
  }
  throw new Error("queue did not drain");
}
const update = (key: number, text: string, owner = 1): Update => ({
  update_id: key,
  message: { text, from: { id: owner }, chat: { id: owner, type: "private" } },
});

test("owner restriction and replayed updates do not create extra watchers or model calls", async () => {
  const x = setup();
  x.controller.handle(update(1, "/watch laptop", 2));
  assert.equal(x.store.jobs().length, 0);
  const u = update(2, "/watch laptop");
  x.controller.handle(u);
  x.controller.handle(u);
  await drain(x);
  assert.equal(x.store.all("watchers").length, 1);
  assert.equal(x.model.calls.filter((c) => c === "interpret").length, 1);
  assert.equal(
    x.store.all<Delivery>("outbox").filter((d) => d.intent).length,
    3,
  );
  x.store.close();
});
test("/help lists exactly the commands in the Telegram menu, and each is handled", () => {
  const x = setup();
  x.controller.handle(update(1, "/help"));
  const help = x.store.get<Delivery>("outbox", "reply:1")!.message.text;
  assert.deepEqual(
    help.split("\n").map((line) => line.split(/[ –]/)[0]),
    commands.map((c) => "/" + c.command),
  );
  for (const [i, c] of commands.entries()) {
    assert.match(c.command, /^[a-z]{1,32}$/);
    x.controller.handle(update(100 + i, "/" + c.command));
    assert.doesNotMatch(
      x.store.get<Delivery>("outbox", `reply:${100 + i}`)?.message.text ?? "",
      /Unbekannter Befehl/,
    );
  }
  x.store.close();
});
test("one-time search follows all pages, deduplicates and includes already-alerted listings without changing history", async () => {
  const x = setup();
  x.store.put("alerted", "1", { id: "1" });
  const run = x.engine.startRun(undefined, "search", criteria, "original");
  await drain(x);
  assert.equal(x.engine.entries(run.id).length, 4);
  assert.equal(x.store.get<Run>("runs", run.id)?.status, "complete");
  assert.equal(x.store.all("alerted").length, 1);
  assert.equal(x.store.all("watchers").length, 0);
  assert.equal(
    x.store.all<Delivery>("outbox").filter((d) => d.intent).length,
    0,
  );
  x.store.close();
});
test("omitted target offers a picker even for one watcher; pending edit text survives selection", () => {
  const x = setup();
  const w = x.engine.createWatcher("original", [], criteria);
  x.controller.handle(update(1, "/edit Budget auf 180 Euro erhöhen"));
  const picker = x.store
    .all<Delivery>("outbox")
    .find((d) => d.id.startsWith("pick:"))!;
  assert.equal(picker.message.buttons!.length, 1);
  x.controller.handle({
    update_id: 2,
    callback_query: {
      id: "c1",
      data: picker.message.buttons![0][0].callback_data,
      from: { id: 1 },
      message: { message_id: 99, chat: { id: 1, type: "private" } },
    },
  });
  const job = x.store.jobs().find((j) => j.kind === "interpret")!;
  assert.equal(job.payload.watcherId, w.id);
  assert.deepEqual(job.payload.amendments, ["Budget auf 180 Euro erhöhen"]);
  x.store.close();
});
test("duplicate names require selection and stale pickers cannot remove a watcher", () => {
  const x = setup();
  x.engine.createWatcher("a", [], criteria);
  x.engine.createWatcher("b", [], criteria);
  x.controller.handle(update(1, "/remove Laptop Schnäppchen"));
  const first = x.store
    .all<Delivery>("outbox")
    .find((d) => d.id.startsWith("pick:"))!;
  assert.equal(first.message.buttons!.length, 2);
  x.controller.handle(update(2, "/pause"));
  x.controller.handle({
    update_id: 3,
    callback_query: {
      id: "c",
      data: first.message.buttons![0][0].callback_data,
      from: { id: 1 },
      message: { message_id: 99, chat: { id: 1, type: "private" } },
    },
  });
  assert.equal(x.store.all("watchers").length, 2);
  x.store.close();
});
test("daily allowance reservations survive reopening and racing clients", () => {
  const dir = mkdtempSync(join(tmpdir(), "watcher-test-"));
  const path = join(dir, "state.sqlite");
  const a = setup(path),
    b = new Store(path, a.store.now);
  a.store.reserve("fit", 2);
  b.reserve("fit", 2);
  assert.throws(
    () => a.store.reserve("value", 2),
    (e: unknown) => e instanceof WorkError && e.code === "daily_limit",
  );
  b.close();
  a.store.close();
  const reopened = new Store(path, () => Date.UTC(2026, 8, 11));
  assert.equal(
    reopened.stats().reduce((n, row) => n + Number(row.n), 0),
    2,
  );
  reopened.close();
  rmSync(dir, { recursive: true });
});
test("quota exhaustion preserves completed stages and continuation across reset", async () => {
  const x = setup();
  x.source.pages = [[listing(1)]];
  x.engine.limit = 1;
  const run = x.engine.startRun(undefined, "search", criteria);
  await drain(x);
  assert.equal(x.store.get<Run>("runs", run.id)?.status, "partial");
  const entry = x.store.get<Entry>("entries", run.id + ":1")!;
  assert.equal(entry.stage, "pending");
  assert.equal(entry.detailLoaded, true);
  assert.equal(entry.accepted, false);
  assert.equal(x.store.all<Delivery>("outbox").length, 0);
  x.advance(DAY);
  x.engine.limit = 10;
  await drain(x);
  assert.equal(x.engine.entries(run.id).length, 1);
  assert.equal(x.model.calls.filter((c) => c === "fact_plan").length, 1);
  assert.equal(x.model.calls.filter((c) => c === "assess").length, 1);
  x.store.close();
});
test("pause cancels jobs and suppresses unsent automatic notifications", async () => {
  const x = setup();
  const w = x.engine.createWatcher("original", [], criteria);
  await drain(x);
  x.engine.change(w, "pause");
  while (await x.engine.deliverOne()) {
    /* drain */
  }
  assert.equal(x.telegram.sent.length, 0);
  x.store.close();
});
test("global automatic intent merges watcher contributors and survives one watcher removal", async () => {
  const x = setup();
  x.source.pages = [[listing(1)]];
  const a = x.engine.createWatcher("a", [], criteria);
  x.engine.createWatcher("b", [], { ...criteria, name: "Second" });
  await drain(x);
  const alerts = x.store.all<Delivery>("outbox").filter((d) => d.intent);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].contributors.length, 2);
  x.engine.change(a, "remove");
  await x.engine.deliverOne();
  assert.equal(x.store.all("alerted").length, 1);
  x.store.close();
});
test("uncertain sends retry only twice; restart does not reset attempts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "watcher-delivery-"));
  const path = join(dir, "state.sqlite");
  const x = setup(path);
  x.engine.notify("m", { text: "alert" });
  x.telegram.error = new TelegramError("timeout", true);
  await x.engine.deliverOne();
  x.advance(5000);
  await x.engine.deliverOne();
  const d = x.store.get<Delivery>("outbox", "m")!;
  assert.equal(d.attempts, 2);
  d.status = "sending";
  x.store.put("outbox", "m", d);
  x.store.close();
  const y = setup(path);
  y.store.recover();
  y.advance(5000);
  y.telegram.error = new TelegramError("timeout", true);
  await y.engine.deliverOne();
  assert.equal(y.store.get<Delivery>("outbox", "m")?.status, "uncertain");
  assert.equal(y.store.get<Delivery>("outbox", "m")?.attempts, 3);
  y.store.close();
  rmSync(dir, { recursive: true });
});
test("cancel preserves results; continuation completes remaining work; expiry preserves dedup", async () => {
  const x = setup();
  const run = x.engine.startRun(undefined, "search", criteria);
  await x.engine.process(x.store.claim()!);
  const current = x.store.get<Run>("runs", run.id)!;
  x.engine.stopRun(current);
  await drain(x);
  assert.equal(x.engine.entries(run.id).length, 0);
  x.engine.resume(current);
  await drain(x);
  assert.equal(x.engine.entries(run.id).length, 4);
  x.store.put("alerted", "123", { id: "123" });
  x.advance(90 * DAY);
  x.store.expire();
  assert.equal(x.store.get("runs", run.id), undefined);
  assert.equal(x.store.all("alerted").length, 1);
  x.store.close();
});
test("permanent source failure remains partial, never reports empty success", async () => {
  const x = setup();
  x.source.search = async () => {
    throw new WorkError("source_http_401", undefined, true);
  };
  const run = x.engine.startRun(undefined, "search", criteria);
  await drain(x);
  assert.equal(x.store.get<Run>("runs", run.id)?.status, "partial");
  assert.equal(x.store.get("outbox", "complete:" + run.id), undefined);
  x.store.close();
});
test("outage reports once after thirty minutes and recovers quietly", () => {
  const x = setup();
  x.engine.incident("source", true, "offline");
  x.advance(29 * 60_000);
  x.engine.incident("source", true, "offline");
  assert.equal(x.store.all<Delivery>("outbox").length, 0);
  x.advance(60_000);
  x.engine.incident("source", true, "offline");
  x.engine.incident("source", true, "offline");
  x.engine.incident("source", false);
  x.engine.incident("source", false);
  assert.equal(
    x.store.all<Delivery>("outbox").filter((d) => d.id.startsWith("incident:"))
      .length,
    1,
  );
  assert.equal(
    x.store.all<Delivery>("outbox").filter((d) => d.id.startsWith("recovered:"))
      .length,
    0,
  );
  x.store.close();
});

test("source truncation is partial even when the last reachable page has no next link", async () => {
  const x = setup();
  x.source.search = async () => ({
    listings: [listing(1)],
    next: null,
    total: 100,
  });
  const run = x.engine.startRun(undefined, "search", criteria);
  await drain(x);
  assert.equal(x.store.get<Run>("runs", run.id)?.status, "partial");
  assert.equal(x.engine.entries(run.id).length, 1);
  assert.equal(x.store.get("outbox", "complete:" + run.id), undefined);
  x.store.close();
});
test("source page transaction survives replay of a claimed scan without losing continuation", async () => {
  const x = setup();
  x.source.pages.push([listing(5)]);
  const run = x.engine.startRun(undefined, "search", criteria);
  const first = x.store.claim()!;
  await x.engine.scan(run, first, new AbortController().signal); // crash after checkpoint, before job completion
  x.store.recover();
  await drain(x);
  assert.equal(x.store.get<Run>("runs", run.id)?.status, "complete");
  assert.equal(x.engine.entries(run.id).length, 5);
  x.store.close();
});
test("rename-only edit does not reintroduce existing listings", async () => {
  const x = setup();
  const w = x.engine.createWatcher("original", [], criteria);
  await drain(x);
  const count = x.store.all<Run>("runs").length;
  x.engine.applyInterpretation(
    "rename",
    {
      watcherId: w.id,
      revision: w.revision,
      original: w.original,
      amendments: ["name change"],
    },
    { ...criteria, name: "New name" },
  );
  assert.equal(x.store.all<Run>("runs").length, count);
  assert.equal(
    x.store.get<{ revision: number }>("watchers", w.id)?.revision,
    1,
  );
  x.store.close();
});
test("location buttons from one request cannot create multiple watchers", () => {
  const x = setup();
  const payload = { original: "original", amendments: [], mode: "watch" };
  x.controller.action(
    {
      type: "location",
      interpretKey: "request1",
      payload,
      criteria,
      locationId: "1",
    },
    1,
  );
  x.controller.action(
    {
      type: "location",
      interpretKey: "request1",
      payload,
      criteria,
      locationId: "2",
    },
    2,
  );
  assert.equal(x.store.all("watchers").length, 1);
  x.store.close();
});
test("text fallback after a confirmed photo failure does not keep resending the photo", async () => {
  const x = setup();
  x.source.pages = [[listing(1)]];
  x.engine.createWatcher("original", [], criteria);
  await drain(x);
  const e = x.store.all<Entry>("entries")[0];
  e.listing.images = ["https://img.kleinanzeigen.de/a.jpg"];
  x.store.put("entries", e.id, e);
  x.telegram.error = new TelegramError(
    "telegram_http_400",
    false,
    undefined,
    true,
  );
  await x.engine.deliverOne();
  x.advance(1000);
  delete x.telegram.error;
  await x.engine.deliverOne();
  assert.equal(x.telegram.sent[0].photo, "https://img.kleinanzeigen.de/a.jpg");
  assert.equal(x.telegram.sent[1].photo, undefined);
  assert.equal(x.store.get<Delivery>("outbox", "alert:1")?.status, "sent");
  x.store.close();
});
test("catch-up includes new gap listings without redisplaying the initial baseline", async () => {
  const x = setup();
  x.source.pages = [[listing(1)]];
  const w = x.engine.createWatcher("original", [], criteria);
  await drain(x);
  x.engine.change(w, "pause");
  x.advance(60_000);
  const fresh = { ...listing(2), published: x.store.now() };
  x.source.pages = [[listing(1), fresh]];
  x.engine.change(x.store.get("watchers", w.id)!, "resume");
  await drain(x);
  const run = x.store.all<Run>("runs").find((r) => r.kind === "catchup")!;
  assert.deepEqual(
    x.engine.entries(run.id).map((e) => e.listing.id),
    ["2"],
  );
  x.store.close();
});
test("paused during model work cannot emit a stale result", async () => {
  const x = setup();
  x.source.pages = [[listing(1)]];
  const w = x.engine.createWatcher("original", [], criteria);
  const original = x.model.call.bind(x.model);
  x.model.call = async <T>(
    stage: Stage,
    input: unknown,
    images?: string[],
    signal?: AbortSignal,
  ) => {
    const result = await original<T>(stage, input, images, signal);
    if (stage === "assess") x.engine.change(w, "pause");
    return result;
  };
  await drain(x);
  assert.equal(
    x.store.all<Delivery>("outbox").filter((d) => d.intent).length,
    0,
  );
  x.store.close();
});

test("catch-up reservation prevents a competing watcher from independently alerting the same listing", async () => {
  const x = setup();
  x.source.pages = [[]];
  const a = x.engine.createWatcher("a", [], criteria);
  await drain(x);
  x.engine.change(a, "pause");
  x.advance(60_000);
  x.source.pages = [[{ ...listing(10), published: x.store.now() }]];
  x.engine.change(x.store.get("watchers", a.id)!, "resume");
  await drain(x);
  x.engine.createWatcher("b", [], { ...criteria, name: "Other watcher" });
  await drain(x);
  assert.equal(
    x.store.all<Delivery>("outbox").filter((d) => d.intent === "10").length,
    0,
  );
  const summary = x.store
    .all<Delivery>("outbox")
    .find((d) => d.collection?.includes("10"))!;
  assert.ok(summary);
  assert.equal(summary.contributors.length, 2);
  x.engine.change(x.store.get("watchers", a.id)!, "pause");
  while (await x.engine.deliverOne()) {
    /* deliver summaries */
  }
  assert.ok(x.store.get("alerted", "10"));
  x.store.close();
});

test("shutdown during model work retains the job and resumes from its checkpoint", async () => {
  const x = setup();
  x.source.pages = [[listing(1)]];
  const run = x.engine.startRun(undefined, "search", criteria, "original");
  await x.engine.process(x.store.claim()!);
  const original = x.model.call.bind(x.model);
  x.model.call = async <T>(
    stage: Stage,
    input: unknown,
    images?: string[],
    signal?: AbortSignal,
  ) => {
    for (const abort of x.engine.running.values()) abort.abort();
    signal!.throwIfAborted();
    return original<T>(stage, input, images, signal);
  };
  const job = x.store.claim()!;
  await x.engine.process(job);
  const retained = x.store.jobs(run.id).find((j) => j.id === job.id)!;
  assert.equal(retained.status, "pending");
  assert.equal(retained.payload.entryId, run.id + ":1");
  assert.equal(x.store.all<Entry>("entries")[0].stage, "pending");
  x.model.call = original;
  x.store.recover();
  await drain(x);
  assert.equal(x.engine.entries(run.id).length, 1);
  assert.equal(x.store.get<Run>("runs", run.id)?.status, "complete");
  x.store.close();
});

test("resume retains unfinished pre-pause discoveries in its collection", async () => {
  const x = setup();
  x.source.pages = [[]];
  const w = x.engine.createWatcher("original", [], criteria);
  await drain(x);
  x.advance(60_000);
  x.source.pages = [[{ ...listing(9), published: x.store.now() }]];
  const poll = x.engine.startRun(w, "poll");
  await x.engine.process(x.store.claim()!); // Discover, before evaluating.
  x.advance(60_000);
  x.engine.change(x.store.get("watchers", w.id)!, "pause");
  assert.equal(
    x.store.jobs(poll.id).find((j) => j.kind === "evaluate")?.status,
    "canceled",
  );
  x.advance(60_000);
  x.engine.change(x.store.get("watchers", w.id)!, "resume");
  await drain(x);
  const run = x.store.all<Run>("runs").find((r) => r.kind === "catchup")!;
  assert.deepEqual(
    x.engine.entries(run.id).map((e) => e.listing.id),
    ["9"],
  );
  assert.equal(
    x.store
      .all<Delivery>("outbox")
      .filter((d) => d.intent && d.status === "pending").length,
    0,
  );
  assert.ok(
    x.store.all<Delivery>("outbox").some((d) => d.collection?.includes("9")),
  );
  x.store.close();
});

test("Germany-wide interpretation never asks for a radius or resolves a local ID", async () => {
  const x = setup();
  x.model.call = async <T>() => ({
    result: {
      question: null,
      criteria: { ...criteria, location: "Deutschland", radiusKm: null },
    } as T,
  });
  let resolutions = 0;
  x.source.locations = async () => {
    resolutions++;
    return [{ id: "7002", name: "Altona" }];
  };
  x.controller.handle(update(100, "/watch laptop"));
  await x.engine.process(x.store.claim()!);
  assert.equal(x.store.get("pending", "owner"), undefined);
  assert.equal(resolutions, 0);
  const watcher =
    x.store.all<import("../src/domain.ts").Watcher>("watchers")[0];
  assert.ok(
    watcher,
    "must create the watcher instead of asking about Germany's radius",
  );
  assert.equal(watcher.criteria.location, null);
  assert.equal(watcher.criteria.radiusKm, null);
  assert.equal(watcher.locationId, undefined);
  x.store.close();
});

for (const radius of [null, 20])
  test(`a named place uses ${radius ?? 5} km without a radius question`, async () => {
    const x = setup();
    x.model.call = async <T>() => ({
      result: {
        question: null,
        criteria: { ...criteria, location: "Altona", radiusKm: radius },
      } as T,
    });
    x.controller.handle(update(101, "/watch laptop in Altona"));
    await x.engine.process(x.store.claim()!);
    assert.equal(x.store.get("pending", "owner"), undefined);
    const watcher =
      x.store.all<import("../src/domain.ts").Watcher>("watchers")[0];
    assert.ok(watcher, "must use the default radius instead of asking");
    assert.equal(watcher.criteria.radiusKm, radius ?? 5);
    assert.equal(watcher.locationId, "7002");
    x.store.close();
  });

test("free-text replies continue a pending clarification and retain the original request", async () => {
  const x = setup();
  const original = "/watch laptop";
  const amendment = "Ganz Deutschland, ohne Umkreis";
  x.store.put("pending", "owner", {
    type: "clarify",
    mode: "watch",
    original,
    amendments: [],
  });
  let input: unknown;
  x.model.call = async <T>(_stage: Stage, data: unknown) => {
    input = data;
    return {
      result: {
        question: null,
        criteria: { ...criteria, location: "Deutschland", radiusKm: null },
      } as T,
    };
  };
  x.controller.handle(update(102, amendment));
  await x.engine.process(x.store.claim()!);
  assert.deepEqual(input, {
    original,
    amendments: [amendment],
    currentCriteria: undefined,
  });
  assert.equal(x.store.get("pending", "owner"), undefined);
  const watcher =
    x.store.all<import("../src/domain.ts").Watcher>("watchers")[0];
  assert.ok(watcher);
  assert.equal(watcher.original, original);
  assert.deepEqual(watcher.amendments, [amendment]);
  assert.equal(watcher.criteria.location, null);
  x.store.close();
});

test("a completed empty introduction reports its outcome once while empty polls stay quiet", async () => {
  const x = setup();
  x.source.pages = [[]];
  const watcher = x.engine.createWatcher("original", [], criteria);
  await drain(x);
  x.engine.completeRuns();
  const messages = x.store.all<Delivery>("outbox");
  assert.equal(
    messages.length,
    1,
    "an empty first check needs an explicit outcome",
  );
  assert.match(messages[0].message.text, /0 Anzeigen/);
  assert.match(messages[0].message.text, /keine.*Treffer/i);
  x.engine.startRun(watcher, "poll");
  await drain(x);
  assert.equal(
    x.store.all<Delivery>("outbox").length,
    1,
    "regular empty polls must not create repeated notices",
  );
  x.store.close();
});

test("several unavailable photos do not exhaust the listing job or spam the owner", async () => {
  const x = setup();
  const images = [
    "https://img.kleinanzeigen.de/a.jpg",
    "https://img.kleinanzeigen.de/b.jpg",
  ];
  x.source.pages = [[{ ...listing(1), images }]];
  const attempts = new Map<string, number>();
  x.source.image = async (url?: string) => {
    attempts.set(url!, (attempts.get(url!) ?? 0) + 1);
    throw new WorkError(
      url === images[0] ? "image_http_404" : "image_network",
      undefined,
      url === images[0],
    );
  };
  const run = x.engine.startRun(undefined, "search", criteria, "original");
  for (let episode = 0; episode < 4; episode++) {
    await drain(x);
    x.advance(120_000);
  }
  const entry = x.store.all<Entry>("entries")[0];
  assert.equal(
    entry.stage,
    "done",
    "description-based evaluation must complete despite unavailable photos",
  );
  assert.equal(entry.accepted, true);
  assert.equal(
    entry.fit?.outcome,
    "match",
    "missing photos alone must not downgrade a trusted description",
  );
  assert.equal(
    x.store.jobs(run.id).filter((j) => j.status === "failed").length,
    0,
  );
  assert.equal(
    x.store
      .all<Delivery>("outbox")
      .filter((d) => /job-failed|incident:|recovered:/.test(d.id)).length,
    0,
  );
  assert.equal(attempts.size, images.length);
  for (const count of attempts.values()) assert.equal(count, 1);
  assert.equal(x.engine.card(entry).photo, undefined);
  x.store.close();
});

test("more button resumes skipped introductions in batches of three without repeats, including after restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "watcher-more-"));
  const path = join(dir, "state.sqlite");
  let x = setup(path);
  const listings = Array.from({ length: 8 }, (_, i) => listing(i + 1));
  x.source.pages = [listings];
  x.engine.createWatcher("original", ["amendment"], criteria);
  await drain(x);
  while (await x.engine.deliverOne()) {}
  const alerts = () => x.store.all<Delivery>("outbox").filter((d) => d.intent);
  assert.equal(alerts().length, 3);
  const first = alerts()[2]
    .message.buttons!.flat()
    .find((b) => b.text === "Mehr anzeigen")!;
  assert.ok(first.callback_data);
  const callback = (id: number, data: string) => ({
    update_id: id,
    callback_query: {
      id: String(id),
      data,
      from: { id: 1 },
      message: { message_id: 3, chat: { id: 1, type: "private" } },
    },
  });
  x.controller.handle(callback(10, first.callback_data!));
  x.controller.handle(callback(11, first.callback_data!));
  const runId = x.store.all<Run>("runs")[0].id;
  assert.equal(x.store.get<Run>("runs", runId)!.introductionLimit, 6);
  x.store.close();
  x = setup(path);
  x.source.pages = [listings];
  await drain(x);
  while (await x.engine.deliverOne()) {}
  assert.equal(alerts().length, 6);
  assert.equal(x.store.all("watchers").length, 1);
  assert.equal(x.store.all("runs").length, 1);
  const next = alerts()[5]
    .message.buttons!.flat()
    .find((b) => b.text === "Mehr anzeigen")!;
  x.controller.handle(callback(12, next.callback_data!));
  await drain(x);
  while (await x.engine.deliverOne()) {}
  assert.equal(alerts().length, 8);
  assert.equal(new Set(alerts().map((d) => d.intent)).size, 8);
  assert.equal(
    x.store
      .all<Delivery>("outbox")
      .filter((d) => d.id.startsWith("more-complete:")).length,
    1,
  );
  assert.equal(x.engine.more(x.store.get<Run>("runs", runId)!, 9), "empty");
  assert.equal(x.store.get<Run>("runs", runId)!.original, "original");
  assert.deepEqual(x.store.get<Run>("runs", runId)!.amendments, ["amendment"]);
  x.store.close();
  rmSync(dir, { recursive: true });
});

test("more reuses accepted overflow and rejects stale or paused watcher actions", async () => {
  const x = setup();
  x.source.pages = [[listing(1), listing(2), listing(3), listing(4)]];
  const watcher = x.engine.createWatcher("original", [], criteria);
  await drain(x);
  const run = x.store.all<Run>("runs")[0];
  const overflow = x.store.get<Entry>("entries", run.id + ":4")!;
  overflow.accepted = true;
  overflow.fit = {
    ...fit,
    card: {
      title: "Laptop",
      facts: [],
      condition: "Funktionsfähig",
      suitability: "Passend",
      risks: [],
    },
  };
  overflow.value = value;
  overflow.evaluatedAt = x.store.now();
  x.store.put("entries", overflow.id, overflow);
  const before = x.model.calls.length;
  assert.equal(x.engine.more(run, 3), "started");
  await drain(x);
  assert.equal(x.model.calls.length, before);
  assert.equal(
    x.store.all<Delivery>("outbox").filter((d) => d.intent).length,
    4,
  );
  x.engine.change(watcher, "pause");
  assert.equal(x.engine.more(run, 6), "inactive");
  x.store.close();
});

test("a watch queued at the daily limit explains the wait and remains visible in status until reset", async () => {
  const x = setup();
  x.engine.limit = 1;
  x.store.usageDone(x.store.reserve("assess", 1), "complete");
  const original =
    "/watch mini computer mit mindestens 16GB RAM für max 130 Euro";
  x.controller.handle(update(100, original));
  const reply = x.store.get<Delivery>("outbox", "reply:100")!;
  assert.match(reply.message.text, /Tageslimit/);
  assert.match(reply.message.text, /00:00 UTC/);
  assert.doesNotMatch(reply.message.text, /bereite/);
  await drain(x);
  assert.equal(x.store.all("watchers").length, 0);
  assert.equal(
    x.store.jobs().find((j) => j.kind === "interpret")!.payload.original,
    original,
  );
  x.controller.handle(update(101, "/status"));
  const status = x.store.get<Delivery>("outbox", "reply:101")!.message.text;
  assert.match(status, /Anfragen.*1/);
  assert.match(status, /Tageslimit.*00:00(?::00)? UTC/);
  assert.equal(
    x.store.all<Delivery>("outbox").length,
    2,
    "no unsolicited budget notification",
  );
  x.advance(DAY);
  x.engine.limit = 20;
  await drain(x);
  assert.equal(x.store.all("watchers").length, 1);
  x.store.close();
});

test("status excludes runs superseded by an edit while showing the active watcher and current work", () => {
  const x = setup();
  const watcher = x.engine.createWatcher("original", [], criteria);
  const initial = x.store.all<Run>("runs")[0];
  const poll = x.engine.startRun(watcher, "poll");
  x.engine.applyInterpretation(
    "edit-status",
    {
      watcherId: watcher.id,
      revision: watcher.revision,
      original: "original",
      amendments: ["Raise budget"],
    },
    { ...criteria, maxPrice: 200 },
  );
  assert.equal(x.store.get<Run>("runs", initial.id), undefined);
  assert.equal(x.store.get<Run>("runs", poll.id), undefined);
  x.controller.handle(update(201, "/status"));
  const summary = x.store.get<Delivery>("outbox", "reply:201")!.message.text;
  assert.match(summary, /Watcher: 1 aktiv/);
  assert.equal(x.store.get("outbox", "status-runs:201:0"), undefined);
  x.controller.action({ type: "watcher-status", watcherId: watcher.id }, 201);
  const menu = x.store.get<Delivery>("outbox", "watcher-runs:201:0")!;
  assert.equal(menu.message.buttons!.length, 1);
  assert.doesNotMatch(JSON.stringify(menu.message), /abgebrochen/);
  assert.ok(!JSON.stringify(menu.message).includes(initial.id));
  assert.equal(
    x.store.all<import("../src/domain.ts").Watcher>("watchers")[0].active,
    true,
  );
  x.controller.action({ type: "continue", runId: initial.id }, 202);
  assert.match(
    x.store.get<Delivery>("outbox", "reply:202")!.message.text,
    /abgelaufen|nicht mehr/,
  );
  assert.equal(x.store.get<Run>("runs", initial.id), undefined);
  x.store.close();
});

test("status distinguishes paused watchers from a canceled current run that can still be resumed", () => {
  const x = setup();
  const watcher = x.engine.createWatcher("original", [], criteria);
  const run = x.store.all<Run>("runs")[0];
  x.engine.stopRun(run);
  x.controller.handle(update(203, "/status"));
  assert.match(
    x.store.get<Delivery>("outbox", "reply:203")!.message.text,
    /Watcher: 1 aktiv/,
  );
  x.controller.action({ type: "watcher-status", watcherId: watcher.id }, 203);
  assert.ok(
    x.store
      .get<Delivery>("outbox", "watcher-runs:203:0")!
      .message.buttons!.flat()
      .some((b) => b.text === "Fortsetzen"),
  );
  x.engine.change(watcher, "pause");
  x.controller.handle(update(204, "/status"));
  assert.match(
    x.store.get<Delivery>("outbox", "reply:204")!.message.text,
    /Watcher: 0 aktiv · 1 pausiert/,
  );
  assert.equal(x.store.get("outbox", "status-runs:204:0"), undefined);
  x.store.close();
});

test("status lists every current watcher including a lamp with completed checks and no open work", async () => {
  const x = setup();
  x.source.pages = [[]];
  for (const name of ["Laptop", "Mini-PC", "Stehlampe / Deckenfluter"])
    x.engine.createWatcher(name, [], { ...criteria, name });
  await drain(x);
  x.controller.handle(update(301, "/status"));
  const text = x.store.get<Delivery>("outbox", "reply:301")!.message.text;
  for (const name of ["Laptop", "Mini-PC", "Stehlampe / Deckenfluter"])
    assert.ok(text.includes(name));
  assert.match(text, /Watcher: 3 aktiv/);
  assert.equal(text.split("keine offenen Prüfungen").length - 1, 3);
  x.store.close();
});

test("editing updates one watcher and removes obsolete work while preserving listing details and delivery deduplication", async () => {
  const x = setup();
  const watcher = x.engine.createWatcher("original", [], criteria);
  await drain(x);
  while (await x.engine.deliverOne()) {}
  const old = x.store.all<Run>("runs")[0];
  const entry = x.store.get<Entry>("entries", old.id + ":1")!;
  const alerts = x.store.all("alerted").length;
  x.engine.applyInterpretation(
    "replace-work",
    {
      watcherId: watcher.id,
      revision: 1,
      original: "original",
      amendments: ["up to 200"],
    },
    { ...criteria, maxPrice: 200 },
  );
  const current = x.store.all<import("../src/domain.ts").Watcher>("watchers");
  assert.equal(current.length, 1);
  assert.equal(current[0].id, watcher.id);
  assert.equal(current[0].original, "original");
  assert.deepEqual(current[0].amendments, ["up to 200"]);
  assert.equal(x.store.get("runs", old.id), undefined);
  assert.equal(x.store.jobs(old.id).length, 0);
  assert.equal(x.store.all("runs").length, 1);
  assert.equal(
    x.store.get<Entry>("entries", entry.id)!.retainedUntil,
    old.expires,
  );
  x.controller.action({ type: "details", entryId: entry.id }, 302);
  assert.ok(x.store.get<Delivery>("outbox", "details:302"));
  assert.equal(x.store.all("alerted").length, alerts);
  x.advance(90 * DAY);
  x.store.expire();
  assert.equal(x.store.get("entries", entry.id), undefined);
  assert.equal(x.store.all("alerted").length, alerts);
  x.store.close();
});

test("removing pre-edit runs preserves a pending alert shared with another current watcher", async () => {
  const x = setup();
  x.source.pages = [[listing(1)]];
  const first = x.engine.createWatcher("first", [], criteria);
  const second = x.engine.createWatcher("second", [], {
    ...criteria,
    name: "second",
  });
  await drain(x);
  assert.equal(
    x.store.get<Delivery>("outbox", "alert:1")!.contributors.length,
    2,
  );
  x.engine.applyInterpretation(
    "shared-edit",
    {
      watcherId: first.id,
      revision: 1,
      original: "first",
      amendments: ["budget"],
    },
    { ...criteria, maxPrice: 200 },
  );
  const delivery = x.store.get<Delivery>("outbox", "alert:1")!;
  assert.equal(delivery.status, "pending");
  assert.deepEqual(
    delivery.contributors.map((c) => c.watcherId),
    [second.id],
  );
  await x.engine.deliverOne();
  assert.equal(x.store.get<Delivery>("outbox", "alert:1")!.status, "sent");
  assert.ok(x.store.get("alerted", "1"));
  x.store.close();
});

test("status explains exhausted retries and scheduled retries instead of claiming work is running", async () => {
  const x = setup();
  x.source.search = async () => {
    throw new WorkError("invalid_search_shape");
  };
  x.engine.createWatcher("Laptop", [], criteria);
  const run = x.store.all<Run>("runs")[0];
  await drain(x);
  x.controller.status(401);
  let text = x.store.get<Delivery>("outbox", "reply:401")!.message.text;
  assert.match(text, /automatisch ab 11.09., 00:00:30 UTC/);
  assert.doesNotMatch(text, /Prüfung läuft|keine bekannt/);
  x.advance(30_000);
  await drain(x);
  x.advance(60_000);
  await drain(x);
  x.controller.status(402);
  text = x.store.get<Delivery>("outbox", "reply:402")!.message.text;
  assert.match(text, /Suche: 1 fehlgeschlagen/);
  assert.match(text, /Fortsetzen erforderlich/);
  assert.doesNotMatch(text, /automatisch ab/);
  assert.doesNotMatch(text, /Prüfung läuft|keine bekannt/);
  assert.equal(x.store.claim(), undefined);
  assert.equal(x.store.jobs(run.id)[0].lastError, "invalid_search_shape");
  x.source.search = async () => ({ listings: [], next: null, total: 0 });
  x.engine.resume(x.store.get<Run>("runs", run.id)!);
  x.controller.status(403);
  assert.match(
    x.store.get<Delivery>("outbox", "reply:403")!.message.text,
    /Suche: 1 warten/,
  );
  await drain(x);
  assert.equal(x.store.get<Run>("runs", run.id)!.status, "complete");
  assert.equal(x.store.jobs(run.id)[0].lastError, null);
  x.controller.status(404);
  assert.match(
    x.store.get<Delivery>("outbox", "reply:404")!.message.text,
    /Nächste Suche/,
  );
  x.store.close();
});

test("confirmed Kleinanzeigen IP blocks stay quiet and recover", async () => {
  const x = setup();
  let blocked = true;
  const search = x.source.search.bind(x.source);
  x.source.search = async (...args) => {
    if (blocked)
      throw new WorkError(
        "kleinanzeigen_ip_blocked",
        x.store.now() + 3_600_000,
      );
    return search(...args);
  };
  const run = x.engine.startRun(undefined, "search", criteria);
  await drain(x);
  x.advance(31 * 60_000);
  x.engine.schedule();
  assert.ok(x.store.get("incidents", "source"));
  assert.equal(
    x.store.all<Delivery>("outbox").some((d) => d.id.startsWith("incident:")),
    false,
  );
  blocked = false;
  x.advance(30 * 60_000);
  await drain(x);
  assert.equal(x.store.get("incidents", "source"), undefined);
  assert.equal(x.store.get<Run>("runs", run.id)?.status, "complete");
  x.store.close();
});
test("AI backoff survives three failures while the watcher polls and evaluates new listings", async () => {
  const x = setup();
  x.source.pages = [[listing(1)]];
  const call = x.model.call.bind(x.model);
  let outage = true;
  x.model.call = async <T>(
    stage: Stage,
    input: unknown,
    images?: string[],
    signal?: AbortSignal,
  ) => {
    if (outage && JSON.stringify(input).includes("Laptop 1"))
      throw new WorkError("runner_http_502");
    return call<T>(stage, input, images, signal);
  };
  const watcher = x.engine.createWatcher("Laptop", [], criteria);
  const initial = x.store.all<Run>("runs")[0];
  await drain(x);
  for (const delay of [30_000, 60_000]) {
    x.advance(delay);
    await drain(x);
  }
  const retry = x.store.jobs(initial.id).find((j) => j.kind === "evaluate")!;
  assert.equal(
    retry.status,
    "pending",
    "AI failure must not become terminal after three attempts",
  );
  assert.equal(retry.available, x.store.now() + 120_000);
  const fresh = { ...listing(2), published: x.store.now() };
  x.source.pages = [[listing(1), fresh]];
  x.advance(15 * 60_000);
  x.engine.schedule();
  x.engine.schedule();
  assert.equal(
    x.store.all<Run>("runs").length,
    2,
    "exactly one new poll while the old AI check waits",
  );
  await drain(x);
  const poll = x.store.all<Run>("runs").find((r) => r.kind === "poll")!;
  assert.equal(x.store.get<Run>("runs", poll.id)!.status, "complete");
  assert.equal(x.store.get<Entry>("entries", poll.id + ":2")!.accepted, true);
  assert.equal(
    x.store.jobs(poll.id).filter((j) => j.kind === "evaluate").length,
    1,
    "retry listing is not re-evaluated in newer polls",
  );
  x.controller.status(410);
  const text = x.store.get<Delivery>("outbox", "reply:410")!.message.text;
  assert.match(text, /automatisch ab/);
  assert.match(text, /Nächste Suche:/);
  assert.doesNotMatch(text, /Fortsetzen erforderlich|keine bekannt/);
  const next = x.store.get<import("../src/domain.ts").Watcher>(
    "watchers",
    watcher.id,
  )!.next;
  outage = false;
  x.advance(5 * 60_000);
  await drain(x);
  assert.equal(x.store.get<Run>("runs", initial.id)!.status, "complete");
  assert.equal(
    x.store.get<import("../src/domain.ts").Watcher>("watchers", watcher.id)!
      .next,
    next,
    "late retry completion does not delay polling",
  );
  x.store.close();
});

test("AI retry delays double up to one hour and daily quota remains a midnight deferral", () => {
  const x = setup();
  x.store.enqueue("retry", "evaluate", {}, "run");
  for (let attempt = 1; attempt <= 15; attempt++) {
    const job = x.store.claim()!;
    assert.ok(job);
    x.store.retry(job, new WorkError("runner_network"));
    const saved = x.store.jobs()[0];
    const delay = Math.min(3_600_000, 30_000 * 2 ** (attempt - 1));
    assert.equal(saved.status, "pending");
    assert.equal(saved.available, x.store.now() + delay);
    assert.equal(x.store.claim(), undefined);
    x.advance(delay);
  }
  const job = x.store.claim()!;
  const tomorrow =
    Date.parse(new Date(x.store.now()).toISOString().slice(0, 10)) + DAY;
  x.store.retry(job, new WorkError("daily_limit", tomorrow));
  assert.equal(x.store.jobs()[0].available, tomorrow);
  assert.equal(x.store.jobs()[0].attempts, job.attempts - 1);
  x.store.close();
});

test("stats measures call duration by stage, excludes queue waits and separates failed attempts", async () => {
  const x = setup();
  const call = x.model.call.bind(x.model);
  let duration = 10_000;
  let fail = false;
  x.model.call = async <T>(
    stage: Stage,
    input: unknown,
    images?: string[],
    signal?: AbortSignal,
  ) => {
    x.advance(duration);
    if (fail) throw new WorkError("runner_network");
    return call<T>(stage, input, images, signal);
  };
  const signal = new AbortController().signal;
  x.advance(3_600_000); // Time before dispatch is not model runtime.
  await x.engine.call("interpret", {}, signal);
  duration = 30_000;
  await x.engine.call("interpret", {}, signal);
  duration = 50_000;
  await x.engine.call("fact_plan", { rules: [] }, signal);
  duration = 100_000;
  fail = true;
  await assert.rejects(
    x.engine.call("fact_plan", { rules: [] }, signal),
    /runner_network/,
  );
  const interpret = x.store.durations().find((r) => r.stage === "interpret")!;
  assert.deepEqual(interpret, {
    stage: "interpret",
    state: "complete",
    n: 2,
    averageMs: 20_000,
    maxMs: 30_000,
  });
  x.controller.handle(update(420, "/stats"));
  const text = x.store.get<Delivery>("outbox", "reply:420")!.message.text;
  assert.match(text, /Ø erfolgreiche KI-Aufrufe: 30,0 s \(3 gemessen\)/);
  assert.match(text, /Anfragen: Ø 20,0 s · max. 30,0 s · n=2/);
  assert.match(text, /Fehlgeschlagen\/abgebrochen: Ø 100,0 s \(1 gemessen\)/);
  assert.match(text, /Parallelplätze: 10/);
  assert.ok(text.length < 4096);
  x.advance(DAY);
  assert.deepEqual(x.store.durations(), []);
  x.store.close();
});

test("an over-budget detail price stops without a model call or photos", async () => {
  const x = setup();
  x.source.pages = [[listing(1)]];
  x.source.detail = async () => ({
    ...listing(1),
    price: 140,
    images: ["https://img.kleinanzeigen.de/one.jpg"],
  });
  x.source.image = async () => {
    assert.fail("must not download rejected listing photos");
  };
  const run = x.engine.startRun(undefined, "search", criteria);
  await drain(x);
  assert.deepEqual(x.model.calls, []);
  assert.equal(
    x.store.get<Entry>("entries", run.id + ":1")!.fit!.outcome,
    "no_match",
  );
  x.store.close();
});

test("status groups quota-delayed batches under one watcher and does not call completed truncated scans stopped", async () => {
  const x = setup();
  x.source.pages = [[]];
  const watcher = x.engine.createWatcher("Laptop", [], {
    ...criteria,
    name: "Laptop",
  });
  x.engine.createWatcher("Mini-PC", [], { ...criteria, name: "Mini-PC" });
  x.engine.createWatcher("Lampe", [], { ...criteria, name: "Lampe" });
  await drain(x);
  const batches = [
    x.engine.startRun(watcher, "edit"),
    x.engine.startRun(watcher, "poll"),
    x.engine.startRun(watcher, "poll"),
  ];
  for (const run of batches) {
    run.status = "partial";
    run.queries.forEach((q) => {
      q.done = true;
      q.limited = true;
    });
    x.store.put("runs", run.id, run);
    x.store.db
      .prepare("UPDATE jobs SET status='done' WHERE runId=?")
      .run(run.id);
  }
  for (const run of [batches[0], batches[2]]) {
    x.store.enqueue(
      "waiting:" + run.id,
      "evaluate",
      { entryId: run.id + ":1" },
      run.id,
    );
    x.store.db
      .prepare("UPDATE jobs SET available=?,lastError='daily_limit' WHERE id=?")
      .run(x.store.now() + DAY, "waiting:" + run.id);
  }
  x.engine.limit = 1;
  x.store.usageDone(x.store.reserve("assess", 1), "complete");
  x.controller.status(430);
  const messages = x.store
    .all<Delivery>("outbox")
    .filter((d) => d.id === "reply:430" || d.id.includes(":430:"));
  assert.equal(
    messages.length,
    1,
    "one compact status response, without separate internal-run menus",
  );
  const text = messages[0].message.text;
  assert.equal(text.split("Laptop").length - 1, 1);
  assert.match(text, /2 warten/);
  assert.match(text, /Ergebnisliste unvollständig/);
  assert.doesNotMatch(
    text,
    /angehalten|keine bekannt|Offene Suchläufe|T00:|\.000Z/,
  );
  for (const run of batches) assert.ok(!text.includes(run.id));
  assert.equal(
    x.store.all<import("../src/domain.ts").Watcher>("watchers").length,
    3,
  );
  x.store.close();
});

test("watcher result truncation stays visible in status without a new warning every poll", async () => {
  const x = setup();
  x.source.search = async () => ({ listings: [], next: null, total: 100 });
  const watcher = x.engine.createWatcher("Laptop", [], criteria);
  await drain(x);
  x.advance(15 * 60_000);
  x.engine.schedule();
  await drain(x);
  assert.equal(
    x.store
      .all<Delivery>("outbox")
      .filter((d) => d.id.startsWith("source-limited:")).length,
    0,
  );
  x.controller.status(440);
  assert.match(
    x.store.get<Delivery>("outbox", "reply:440")!.message.text,
    /Ergebnisliste unvollständig/,
  );
  x.controller.action({ type: "watcher-status", watcherId: watcher.id }, 441);
  const details = x.store.get<Delivery>("outbox", "watcher-runs:441:0")!;
  assert.match(details.message.text, /Reguläre Suche/);
  assert.doesNotMatch(details.message.text, /angehalten|abgebrochen/);
  assert.ok(
    details.message.buttons!.flat().some((b) => b.text === "Fortsetzen"),
  );
  x.store.close();
});

test("regular polls count seen listings without saving duplicate snapshots or evaluating them again", async () => {
  const x = setup();
  const watcher = x.engine.createWatcher("laptop", [], {
    ...criteria,
    queries: ["laptop", "notebook"],
  });
  await drain(x);
  const original = x.store.all<Entry>("entries");
  const calls = x.model.calls.length;
  for (let i = 0; i < 3; i++) {
    const run = x.engine.startRun(watcher, "poll");
    await drain(x);
    assert.equal(x.store.get<Run>("runs", run.id)!.checked, original.length);
    assert.equal(
      x.store.jobs(run.id).filter((j) => j.kind === "evaluate").length,
      0,
    );
  }
  assert.equal(x.store.all<Entry>("entries").length, original.length);
  assert.equal(x.model.calls.length, calls);
  x.store.close();
});

test("non-negotiables block unknown, failed and unresearched claims while soft uncertainty still passes", async () => {
  const requirement = "Upgrade gegenüber Poco F3";
  for (const scenario of [
    "soft",
    "unknown",
    "failed",
    "unresearched",
    "met",
  ] as const) {
    const x = setup();
    x.source.pages = [[{ ...listing(1), published: x.store.now() + 1 }]];
    const call = x.model.call.bind(x.model);
    x.model.call = async <T>(
      stage: Stage,
      input: unknown,
      images?: string[],
      signal?: AbortSignal,
    ) => {
      if (stage !== "assess") return call<T>(stage, input, images, signal);
      x.model.calls.push(stage);
      const wire = assessment(
        input,
        {
          ...fit,
          outcome: "possible_match",
          uncertainties: ["Powerbutton-Sensor offen"],
        },
        scenario === "unknown" || scenario === "failed" ? scenario : "met",
      );
      wire.evidenceSources = [
        {
          id: "s1",
          url: "https://manufacturer.example/comparison",
          claim: "Vergleich",
        },
      ];
      for (const check of Object.values(wire.fit.requirementChecks))
        check.sourceIds = ["s1"];
      return {
        result: wire as T,
        webResearchActions: scenario === "unresearched" ? 0 : 2,
      };
    };
    const watcher = x.engine.createWatcher("phone", [], {
      ...criteria,
      bargain: false,
      nonNegotiables:
        scenario === "soft" ? [] : [{ requirement, research: true }],
    });
    await drain(x);
    const run = x.store
      .all<Run>("runs")
      .find((r) => r.watcherId === watcher.id)!;
    const allowed = scenario === "soft" || scenario === "met";
    assert.equal(x.engine.entries(run.id).length, allowed ? 1 : 0, scenario);
    while (await x.engine.deliverOne()) {
      /* drain owner-authorized alerts */
    }
    assert.equal(
      x.store
        .all<Delivery>("outbox")
        .filter((d) => d.intent && d.status === "sent").length,
      allowed ? 1 : 0,
      scenario + " alert",
    );
    x.store.close();
  }
});

test("queued recommendations and result pages cannot bypass newly added mandatory checks", async () => {
  const x = setup();
  x.source.pages = [[{ ...listing(1), published: x.store.now() + 1 }]];
  const watcher = x.engine.createWatcher("phone", [], criteria);
  await drain(x);
  const run = x.store.all<Run>("runs").find((r) => r.watcherId === watcher.id)!;
  assert.ok(
    x.store
      .all<Delivery>("outbox")
      .some((d) => d.intent && d.status === "pending"),
  );
  run.criteria.nonNegotiables = [
    { requirement: "Neu oder höchstens eine Woche benutzt", research: false },
  ];
  x.store.put("runs", run.id, run);
  const restarted = new Engine(x.store, x.source, x.model, x.telegram);
  assert.equal(restarted.entries(run.id).length, 0);
  while (await restarted.deliverOne()) {
    /* drain queued deliveries */
  }
  assert.equal(
    x.store
      .all<Delivery>("outbox")
      .filter((d) => d.intent && d.status === "sent").length,
    0,
  );
  assert.ok(
    x.store
      .all<Delivery>("outbox")
      .some((d) => d.intent && d.status === "withdrawn"),
  );
  x.store.close();
});

test("adding the empty non-negotiable field during a legacy rename does not restart discovery", async () => {
  const x = setup();
  const watcher = x.engine.createWatcher("laptop", [], criteria);
  const runIds = x.store.all<Run>("runs").map((r) => r.id);
  const { intervalMinutes, ...rest } = watcher.criteria;
  x.engine.applyInterpretation(
    "legacy-rename",
    {
      watcherId: watcher.id,
      revision: watcher.revision,
      original: watcher.original,
      amendments: ["Nur umbenennen"],
    },
    { ...rest, nonNegotiables: [], intervalMinutes, name: "Neuer Name" },
  );
  assert.equal(
    x.store.get<import("../src/domain.ts").Watcher>("watchers", watcher.id)!
      .revision,
    watcher.revision,
  );
  assert.deepEqual(
    x.store.all<Run>("runs").map((r) => r.id),
    runIds,
  );
  x.store.close();
});

test("watcher parameters expose actual filters and complete criteria without changing the watcher", () => {
  const x = setup();
  const w = x.engine.createWatcher(
    "original " + "x".repeat(4200),
    ["With shipping"],
    {
      ...criteria,
      queries: ["Laptop 32GB", "Notebook 32GB"],
      location: "Hamburg",
      radiusKm: 5,
      nonNegotiables: [{ requirement: "Eight physical cores", research: true }],
    },
    "7001",
  );
  const before = JSON.stringify(x.store.get("watchers", w.id));
  x.controller.handle(update(901, `/params ${w.id}`));
  const messages = x.store
    .all<Delivery>("outbox")
    .filter((d) => d.id.startsWith("parameters:901:"));
  const text = messages.map((d) => d.message.text).join("");
  assert.match(text, /Laptop 32GB/);
  assert.match(text, /Notebook 32GB/);
  assert.match(text, /Orts-ID 7001 · 5 km/);
  assert.match(text, /begrenzt auch Angebote mit Versand/);
  assert.match(text, /Eight physical cores \[Web-Belege erforderlich\]/);
  assert.ok(text.includes(w.original));
  assert.ok(text.includes("With shipping"));
  assert.ok(messages.every((d) => d.message.text.length <= 3800));
  assert.equal(JSON.stringify(x.store.get("watchers", w.id)), before);
  assert.equal(x.model.calls.length, 0);
  x.controller.handle(update(902, "/watches"));
  const button = x.store
    .all<Delivery>("outbox")
    .find((d) => d.id === "watches:902:0")!
    .message.buttons!.flat()
    .find((b) => b.text.startsWith("Parameter"))!;
  const action = x.store.get<{ action: Parameters<Controller["action"]>[0] }>(
    "interactions",
    button.callback_data!,
  )!.action;
  x.controller.action(action, 903);
  assert.ok(
    x.store
      .all<Delivery>("outbox")
      .some((d) => d.id.startsWith("parameters:903:")),
  );
  x.store.close();
});

test("shipping or local pickup removes source location filters while preserving pickup requirements", async () => {
  const x = setup();
  const interpreted = {
    ...criteria,
    location: "Hamburg",
    radiusKm: 5,
    nationwideShipping: true,
    requirements: ["Versand oder Abholung in Hamburg + 5 km"],
  };
  x.model.call = async <T>() => ({
    result: { question: null, criteria: interpreted } as T,
  });
  x.source.locations = async () => {
    throw new Error("Must not resolve a pickup-only location");
  };
  x.controller.handle(
    update(910, "/watch Laptop mit Versand oder Hamburg Umfeld"),
  );
  await x.engine.process(x.store.claim()!);
  const w = x.store.all<import("../src/domain.ts").Watcher>("watchers")[0];
  assert.ok(w, "nationwide shipping must not trigger local resolution");
  assert.equal(w.criteria.location, null);
  assert.equal(w.criteria.radiusKm, null);
  assert.equal(w.locationId, undefined);
  assert.deepEqual(w.criteria.requirements, interpreted.requirements);
  const run = x.store.all<Run>("runs")[0];
  assert.equal(run.locationId, undefined);
  x.store.close();
});

test("retention housekeeping stays responsive with large listing history", () => {
  const x = setup();
  const payload = "x".repeat(256_000);
  x.store.transaction(() => {
    for (let i = 0; i < 1000; i++)
      x.store.put("entries", `history:${i}`, {
        id: `history:${i}`,
        listing: { description: payload },
      });
    x.store.put("entries", "expired", { id: "expired", retainedUntil: 0 });
    x.store.put("entries", "retained", {
      id: "retained",
      retainedUntil: Date.UTC(2030, 0, 1),
    });
  });
  const start = performance.now();
  x.store.expire();
  const elapsed = performance.now() - start;
  assert.equal(x.store.get("entries", "expired"), undefined);
  assert.ok(x.store.get("entries", "retained"));
  assert.ok(x.store.get("entries", "history:0"));
  assert.ok(
    elapsed < 50,
    `retention blocked message processing for ${Math.round(elapsed)}ms`,
  );
  x.store.close();
});

test("scheduler avoids completed run history when several watchers are due", () => {
  const x = setup();
  for (let i = 0; i < 5; i++) {
    const w = x.engine.createWatcher("request", [], {
      ...criteria,
      name: `Watcher ${i}`,
    });
    w.next = 0;
    x.store.put("watchers", w.id, w);
  }
  let reads = 0;
  const all = x.store.all.bind(x.store);
  x.store.all = <T>(bucket: string): T[] => {
    if (bucket === "runs") reads++;
    return all<T>(bucket);
  };
  x.engine.schedule();
  assert.equal(
    reads,
    0,
    "completed historical listing IDs must not be decoded by scheduling",
  );
  x.store.close();
});

test("stats stays responsive with large listing payloads and preserves counts after updates and deletes", () => {
  const x = setup();
  const description = "x".repeat(256_000);
  x.store.transaction(() => {
    for (let i = 0; i < 1000; i++)
      x.store.put("entries", String(i), {
        id: String(i),
        listing: { description },
        accepted: i % 2 === 0,
        missing: i % 2 === 0 ? ["photo"] : [],
      });
  });
  const t = performance.now();
  x.controller.handle(update(920, "/stats"));
  const elapsed = performance.now() - t;
  const reply = x.store.get<Delivery>("outbox", "reply:920")!;
  assert.match(reply.message.text, /Anzeigenprüfungen: 1000 · akzeptiert: 500/);
  assert.match(reply.message.text, /Übersprungene Fotos: 500/);
  assert.ok(
    elapsed < 80,
    `stats blocked message processing for ${Math.round(elapsed)}ms`,
  );
  x.store.put("entries", "0", { id: "0", accepted: false, missing: [] });
  x.store.delete("entries", "2");
  assert.deepEqual(x.store.entryStats(), {
    total: 999,
    accepted: 498,
    missing: 498,
  });
  x.store.close();
});

test("material non-age clarification pauses creation and resumes with the owner's answer", async () => {
  const x = setup();
  x.source.pages = [[]];
  const original = "/watch Sofa, Breite 180 oder 200 cm, maximal 100 Euro";
  const answer = "Höchstens 180 cm breit";
  const question =
    "Sind 180 cm die maximale Breite oder sind auch 200 cm möglich?";
  const previous = x.model.call.bind(x.model);
  x.model.call = async <T>(
    stage: Stage,
    input: unknown,
    images?: string[],
    signal?: AbortSignal,
  ) => {
    if (stage !== "interpret") return previous<T>(stage, input, images, signal);
    const data = input as { original: string; amendments: string[] };
    assert.equal(data.original, original);
    return {
      result: {
        question: data.amendments.includes(answer) ? null : question,
        criteria: {
          ...criteria,
          nationwideShipping: false,
          nonNegotiables: [],
          name: "Sofa bis 180 cm",
          requirements: ["Breite höchstens 180 cm"],
        },
      } as T,
    };
  };
  x.controller.handle(update(9871, original));
  await drain(x);
  assert.equal(x.store.all("watchers").length, 0);
  assert.equal(x.store.all("runs").length, 0);
  assert.ok(
    x.store.all<Delivery>("outbox").some((d) => d.message.text === question),
  );
  x.controller.handle(update(9872, answer));
  await drain(x);
  const watchers = x.store.all<import("../src/domain.ts").Watcher>("watchers");
  assert.equal(watchers.length, 1);
  assert.equal(watchers[0].original, original);
  assert.deepEqual(watchers[0].amendments, [answer]);
  assert.equal(x.store.get("pending", "owner"), undefined);
  x.store.close();
});

test("a lone fuzzy location suggestion still requires owner confirmation", async () => {
  const x = setup();
  x.model.call = async <T>() => ({
    result: {
      question: null,
      criteria: { ...criteria, location: "Hamburg Altona", radiusKm: 5 },
    } as T,
  });
  x.source.locations = async () => [
    { id: "7001", name: "Hamburg", requiresConfirmation: true },
  ];
  x.controller.handle(update(9873, "/watch Stuhl in Hamburg Altona"));
  await drain(x);
  assert.equal(x.store.all("watchers").length, 0);
  assert.ok(
    x.store
      .all<Delivery>("outbox")
      .some((d) => d.message.text === "Welchen Ort meinst du?"),
  );
  x.store.close();
});

test("source outages keep scans retryable across repeated cooldowns and resume automatically", async () => {
  const x = setup();
  let ready = false;
  let attempts = 0;
  x.source.search = async () => {
    if (!ready)
      throw new WorkError(
        attempts++ === 0 ? "source_http_429" : "source_backoff",
        x.store.now() + 900_000,
      );
    return { listings: [], next: null, total: 0 };
  };
  const run = x.engine.startRun(undefined, "search", criteria);
  await drain(x);
  for (let i = 0; i < 4; i++) {
    x.advance(900_000);
    await drain(x);
    const pending = x.store
      .jobs(run.id)
      .find((j) => j.kind === "scan" && j.lastError)!;
    assert.equal(
      pending.status,
      "pending",
      "cooldowns must not permanently fail discovery",
    );
    assert.equal(
      pending.attempts,
      1,
      "waiting must not count as a new upstream attempt",
    );
  }
  ready = true;
  x.advance(900_000);
  await drain(x);
  assert.equal(x.store.get<Run>("runs", run.id)?.status, "complete");
  assert.equal(x.store.get("incidents", "source"), undefined);
  x.store.close();
});

test("repeated transient upstream failures never exhaust scan retries", () => {
  for (const code of [
    "kleinanzeigen_ip_blocked",
    "source_http_429",
    "source_http_503",
    "source_network",
  ]) {
    const x = setup();
    x.store.enqueue("scan-retry", "scan", { queryIndex: 0 }, "run");
    for (let n = 0; n < 5; n++) {
      const job = x.store.claim()!;
      assert.ok(job);
      x.store.retry(job, new WorkError(code));
      const saved = x.store.jobs()[0];
      assert.equal(saved.status, "pending", code);
      x.advance(saved.available - x.store.now());
    }
    x.store.close();
  }
});

test("commands and recovery buttons avoid decoding unrelated retained history", async () => {
  const x = setup();
  x.source.pages = [[]];
  const w = x.engine.createWatcher("request", [], criteria);
  await drain(x);
  const run = x.store.all<Run>("runs")[0];
  const payload = "x".repeat(128_000);
  x.store.transaction(() => {
    for (let i = 0; i < 200; i++) {
      x.store.put("runs", `old:${i}`, {
        ...run,
        id: `old:${i}`,
        watcherId: "removed",
        status: "complete",
        original: payload,
        expires: x.store.now() + DAY,
      });
      x.store.put("outbox", `old:${i}`, {
        id: `old:${i}`,
        status: "sent",
        message: { text: payload },
        contributors: [],
        created: x.store.now(),
        available: 0,
      });
    }
  });
  const all = x.store.all.bind(x.store);
  x.store.all = <T>(bucket: string): T[] => {
    assert.ok(
      !["runs", "entries", "outbox"].includes(bucket),
      `full ${bucket} history read`,
    );
    return all<T>(bucket);
  };
  const jobs = x.store.jobs.bind(x.store);
  x.store.jobs = (runId, unfinished) => {
    assert.ok(runId || unfinished, "full job history read");
    return jobs(runId, unfinished);
  };
  let key = 3000;
  for (const command of [
    "/start",
    "/help",
    "/watches",
    "/stats",
    "/status",
    `/params ${w.id}`,
    `/edit ${w.id}`,
    "/search",
    "/watch",
    "/unknown",
  ])
    x.controller.handle(update(key++, command));
  x.controller.action({ type: "watcher-status", watcherId: w.id }, key++);
  x.controller.action({ type: "retry-job", jobId: "missing" }, key++);
  x.controller.handle(update(key++, `/pause ${w.id}`));
  x.controller.handle(update(key++, `/resume ${w.id}`));
  x.controller.handle(update(key++, `/remove ${w.id}`));
  assert.equal(x.store.get("watchers", w.id), undefined);
  x.store.close();
});

test("compact command views follow SQL writes and never retain discovery history", () => {
  const x = setup();
  const w = x.engine.createWatcher("request", [], criteria);
  const run = x.store.all<Run>("runs")[0];
  run.queries[0].seen = ["private-discovery-id"];
  run.queries[0].visited = ["private-cursor"];
  x.store.put("runs", run.id, run);
  assert.equal(x.store.runViews(w).length, 1);
  const compact = x.store.db.prepare("SELECT data FROM run_views").get()!;
  assert.ok(!String(compact.data).includes("private-"));
  x.store.db
    .prepare(
      "UPDATE objects SET data=json_set(data,'$.status','canceled') WHERE bucket='runs'",
    )
    .run();
  assert.equal(x.store.runViews(w)[0].status, "canceled");
  x.store.delete("runs", run.id);
  assert.equal(x.store.runViews(w).length, 0);
  x.store.close();
});
test("resuming a truncated scan restarts its pagination under a new generation", async () => {
  const x = setup();
  const run = x.engine.startRun(undefined, "search", {
    ...criteria,
    queries: ["laptop", "notebook"],
  });
  await drain(x);
  let saved = x.store.get<Run>("runs", run.id)!;
  assert.ok(saved.queries.every((q) => q.done && q.visited.length === 2));
  saved.status = "partial";
  saved.queries[0].limited = true;
  x.store.put("runs", saved.id, saved);
  x.engine.resume(saved);
  await drain(x);
  saved = x.store.get<Run>("runs", run.id)!;
  assert.equal(saved.status, "complete");
  assert.equal(saved.queries[0].visited.length, 2);
  assert.ok(saved.queries[0].generation);
  x.store.close();
});
test("browsing and background delivery skip large rejected entries and sent message bodies", async () => {
  const x = setup();
  const w = x.engine.createWatcher("request", [], criteria);
  const run = x.store.all<Run>("runs")[0];
  const good: Entry = {
    id: run.id + ":1",
    runId: run.id,
    listing: listing(1),
    stage: "done",
    accepted: true,
    fit,
    value,
  };
  x.store.put("entries", good.id, good);
  const payload = "x".repeat(128_000);
  x.store.transaction(() => {
    for (let i = 0; i < 200; i++) {
      x.store.put("entries", run.id + ":rejected:" + i, {
        ...good,
        id: run.id + ":rejected:" + i,
        accepted: false,
        listing: { ...listing(i + 10), description: payload },
      });
      x.store.put("outbox", "old:" + i, {
        id: "old:" + i,
        status: "sent",
        message: { text: payload },
        created: x.store.now(),
        contributors: [],
      });
      x.store.put("assessment-audits", "old:" + i, {
        payload,
        timing: { startedAt: 0, route: "luna", processingMs: 100 },
      });
    }
  });
  const start = performance.now();
  x.controller.action({ type: "page", runId: run.id, index: 0 }, 4000, 12);
  x.controller.action({ type: "index", runId: run.id, index: 0 }, 4001);
  x.controller.action({ type: "details", entryId: good.id }, 4002);
  x.controller.handle(update(4003, "/stats"));
  assert.ok(
    performance.now() - start < 150,
    "result browsing/stats decoded retained payloads",
  );
  assert.match(
    x.store.get<Delivery>("outbox", "page:4000")!.message.text,
    /1\/1/,
  );
  assert.deepEqual(
    x.engine.entries(run.id).map((e) => e.id),
    [good.id],
  );
  await x.engine.deliverOne();
  assert.equal(x.telegram.sent.length, 1);
  x.controller.action({ type: "more", runId: run.id, limit: 3 }, 4004);
  x.controller.action({ type: "cancel", runId: run.id }, 4005);
  x.controller.action({ type: "continue", runId: run.id }, 4006);
  x.controller.handle(update(4007, `/remove ${w.id}`));
  x.store.close();
});

test("a runner busy with other users' calls defers the listing without spending allowance, attempts or an incident", async () => {
  const x = setup();
  x.source.pages = [[listing(1)]];
  const call = x.model.call.bind(x.model);
  let busy = true;
  x.model.call = async <T>(
    stage: Stage,
    input: unknown,
    images?: string[],
    signal?: AbortSignal,
  ) => {
    if (busy && stage === "assess") throw new WorkError("runner_busy");
    return call<T>(stage, input, images, signal);
  };
  x.engine.createWatcher("Laptop", [], criteria);
  const run = x.store.all<Run>("runs")[0];
  await drain(x);
  const job = x.store.jobs(run.id).find((j) => j.kind === "evaluate")!;
  assert.equal(job.status, "pending");
  assert.equal(job.attempts, 0);
  assert.equal(job.available, x.store.now() + 15_000);
  assert.deepEqual(
    x.store.db
      .prepare("SELECT stage FROM usage ORDER BY rowid")
      .all()
      .map((r) => r.stage),
    ["fact_plan"],
    "only calls the runner accepted count against the daily allowance",
  );
  assert.equal(x.store.get("incidents", "model"), undefined);
  busy = false;
  x.advance(15_000);
  await drain(x);
  assert.equal(x.store.get<Run>("runs", run.id)!.status, "complete");
  assert.equal(x.store.get<Entry>("entries", run.id + ":1")!.accepted, true);
  x.store.close();
});

test("a busy runner during plan compilation retries instead of assessing without a plan", async () => {
  const x = setup();
  x.source.pages = [[listing(1)]];
  const call = x.model.call.bind(x.model);
  let busy = true;
  x.model.call = async <T>(
    stage: Stage,
    input: unknown,
    images?: string[],
    signal?: AbortSignal,
  ) => {
    if (busy && stage === "fact_plan") throw new WorkError("runner_busy");
    return call<T>(stage, input, images, signal);
  };
  x.engine.createWatcher("Laptop", [], criteria);
  await drain(x);
  assert.equal(x.model.calls.includes("assess"), false);
  assert.equal(x.store.all("fact-plan-failures").length, 0);
  busy = false;
  x.advance(15_000);
  await drain(x);
  assert.deepEqual(
    x.model.calls.filter((s) => s !== "interpret"),
    ["fact_plan", "assess"],
  );
  x.store.close();
});
