import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { AlertCleanup } from "../src/alert-cleanup.ts";
import { Store } from "../src/store.ts";
import { DAY, WorkError } from "../src/domain.ts";
import type { Delivery } from "../src/domain.ts";
import { KleinanzeigenSource } from "../src/sources/kleinanzeigen.ts";
import { Telegram, TelegramError } from "../src/telegram.ts";

function setup(t: TestContext) {
  let now = 1_800_000_000_000;
  const store = new Store(":memory:", () => now);
  t.after(() => store.close());
  const d: Delivery = {
    id: "alert:123",
    intent: "123",
    telegramId: 42,
    sentAt: now,
    message: { text: "Laptop", photo: "https://example.com/photo.jpg" },
    status: "sent",
    attempts: 1,
    available: now,
    created: now,
    contributors: [],
  };
  store.put("outbox", d.id, d);
  let status = 404,
    reads = 0;
  const source = new KleinanzeigenSource("test", 0, async () => {
    reads++;
    return status === 200
      ? Response.json({ ad: { id: "123", title: "Laptop" } })
      : new Response(null, { status });
  });
  const removed: number[] = [],
    marked: number[] = [];
  const messages = {
    async deleteMessage(id: number) {
      removed.push(id);
    },
    async markUnavailable(id: number) {
      marked.push(id);
    },
  };
  return {
    store,
    d,
    source,
    messages,
    removed,
    marked,
    cleanup: new AlertCleanup(store, source, messages),
    advance: (ms: number) => {
      now += ms;
    },
    status: (s: number) => {
      status = s;
    },
    reads: () => reads,
    saved: () => store.get<Delivery>("outbox", d.id)!,
  };
}

test("confirmed missing recent alert is deleted once; deduplication survives", async (t) => {
  const f = setup(t);
  f.store.put("alerted", "123", { at: f.d.sentAt });
  await f.cleanup.checkOne();
  assert.deepEqual(f.removed, [42]);
  assert.equal(f.saved().availabilityCheck?.done, "deleted");
  assert.ok(f.store.get("alerted", "123"));
  f.advance(DAY);
  assert.equal(
    await new AlertCleanup(f.store, f.source, f.messages).checkOne(),
    false,
  );
});

for (const status of [200, 401, 403, 429, 500]) {
  test(`HTTP ${status} leaves the alert intact and schedules another check`, async (t) => {
    const f = setup(t);
    f.status(status);
    await f.cleanup.checkOne();
    assert.deepEqual(f.removed, []);
    assert.deepEqual(f.marked, []);
    assert.equal(f.saved().availabilityCheck?.missing, undefined);
    assert.equal(await f.cleanup.checkOne(), false);
  });
}

test("an old gone alert is marked instead of deleted", async (t) => {
  const f = setup(t);
  f.status(410);
  f.advance(2 * DAY);
  await f.cleanup.checkOne();
  assert.deepEqual(f.removed, []);
  assert.deepEqual(f.marked, [42]);
  assert.equal(f.saved().availabilityCheck?.done, "marked");
});

test("a gone alert Telegram refuses to delete is marked instead", async (t) => {
  const f = setup(t);
  f.status(410);
  f.messages.deleteMessage = async () => {
    throw new TelegramError("telegram_http_400", false, undefined, true);
  };
  await f.cleanup.checkOne();
  assert.deepEqual(f.removed, []);
  assert.deepEqual(f.marked, [42]);
  assert.equal(f.saved().availabilityCheck?.done, "marked");
});

test("Telegram retry state survives a new cleaner and does not refetch a known missing listing", async (t) => {
  const f = setup(t);
  f.messages.deleteMessage = async () => {
    throw new TelegramError(
      "telegram_http_429",
      false,
      f.store.now() + 2 * DAY,
    );
  };
  await f.cleanup.checkOne();
  assert.equal(f.saved().availabilityCheck?.done, undefined);
  f.advance(DAY);
  assert.equal(await f.cleanup.checkOne(), false);
  f.advance(DAY);
  await new AlertCleanup(f.store, f.source, f.messages).checkOne();
  assert.deepEqual(f.marked, [42]);
  assert.equal(f.reads(), 1);
});

test("permanent deletion rejection falls back to marking; removed messages stop retrying", async (t) => {
  const f = setup(t);
  f.messages.deleteMessage = async () => {
    throw new TelegramError("telegram_http_400", false, undefined, true);
  };
  f.messages.markUnavailable = async () => {
    throw new TelegramError("telegram_http_400", false, undefined, true);
  };
  await f.cleanup.checkOne();
  assert.equal(f.saved().availabilityCheck?.done, "uneditable");
});

test("network and malformed source failures never remove an alert", async (t) => {
  const f = setup(t);
  for (const code of ["source_network", "invalid_listing_shape"]) {
    const cleanup = new AlertCleanup(
      f.store,
      {
        async detail() {
          throw new WorkError(code);
        },
      },
      f.messages,
    );
    await cleanup.checkOne();
    f.advance(DAY);
  }
  assert.deepEqual(f.removed, []);
  assert.deepEqual(f.marked, []);
});

test("summaries, non-listing intents, unsent messages and result browsers are excluded", async (t) => {
  const f = setup(t);
  for (const patch of [
    { collection: ["123"] },
    { intent: "other:123" },
    { intent: undefined },
    { status: "pending" as const },
    { message: { text: "Browser", editId: 42 } },
  ]) {
    f.store.put("outbox", f.d.id, { ...f.d, ...patch });
    assert.equal(await f.cleanup.checkOne(), false);
  }
  assert.equal(f.reads(), 0);
});

test("Telegram cleanup edits captions or text and tolerates already removed/marked messages", async () => {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const telegram = new Telegram("test", "123", async (url, init) => {
    calls.push({
      method: String(url).split("/").at(-1)!,
      body: JSON.parse(String(init?.body)),
    });
    return Response.json({
      ok: false,
      error_code: 400,
      description: String(url).endsWith("deleteMessage")
        ? "Bad Request: message to delete not found"
        : "Bad Request: message is not modified",
    });
  });
  await telegram.deleteMessage(42);
  await telegram.markUnavailable(42, { text: "Laptop", photo: "photo" });
  await telegram.markUnavailable(43, { text: "Laptop" });
  assert.deepEqual(
    calls.map((c) => c.method),
    ["deleteMessage", "editMessageCaption", "editMessageText"],
  );
  assert.equal(calls[1].body.caption, "Laptop\nNicht mehr verfügbar");
  assert.equal(calls[2].body.text, "Laptop\nNicht mehr verfügbar");
  assert.deepEqual(calls[1].body.reply_markup, { inline_keyboard: [] });
});

test("rate limits pause cleanup for other alerts too", async (t) => {
  const f = setup(t);
  f.store.put("outbox", "alert:456", {
    ...f.d,
    id: "alert:456",
    intent: "456",
    telegramId: 43,
  });
  f.messages.deleteMessage = async () => {
    throw new TelegramError(
      "telegram_http_429",
      false,
      f.store.now() + 120_000,
    );
  };
  await f.cleanup.checkOne();
  assert.equal(
    await new AlertCleanup(f.store, f.source, f.messages).checkOne(),
    false,
  );
  assert.equal(f.reads(), 1);
});

test("deletion permission failure can still mark an alert", async (t) => {
  const f = setup(t);
  f.messages.deleteMessage = async () => {
    throw new TelegramError("telegram_http_400", false, undefined, true);
  };
  await f.cleanup.checkOne();
  assert.deepEqual(f.marked, [42]);
  assert.equal(f.saved().availabilityCheck?.done, "marked");
});

test("shutdown after the source response does not delete the message", async (t) => {
  const f = setup(t),
    stop = new AbortController();
  const cleanup = new AlertCleanup(
    f.store,
    {
      async detail() {
        stop.abort();
        throw new WorkError("source_http_404");
      },
    },
    f.messages,
  );
  await cleanup.checkOne(stop.signal);
  assert.deepEqual(f.removed, []);
  assert.deepEqual(f.marked, []);
  assert.equal(f.saved().availabilityCheck?.done, undefined);
});

test("HTTP 200 with Kleinanzeigen ad-status DELETED removes the stale alert", async (t) => {
  const f = setup(t);
  const source = new KleinanzeigenSource("test", 0, async () =>
    Response.json({
      "{http://www.ebayclassifiedsgroup.com/schema/ad/v1}ad": {
        value: {
          id: "123",
          title: "Laptop",
          "ad-status": { value: "DELETED" },
        },
      },
    }),
  );
  await new AlertCleanup(f.store, source, f.messages).checkOne();
  assert.deepEqual(f.removed, [42]);
  assert.equal(f.saved().availabilityCheck?.done, "deleted");
});

for (const status of ["ACTIVE", "RESERVED", "UNKNOWN", undefined]) {
  test(`status ${status} and seller text mentioning deleted do not remove alerts`, async (t) => {
    const f = setup(t);
    const source = new KleinanzeigenSource("test", 0, async () =>
      Response.json({
        ad: {
          id: "123",
          title: "Laptop",
          description: "Anzeige gelöscht DELETED",
          "ad-status": status,
        },
      }),
    );
    await new AlertCleanup(f.store, source, f.messages).checkOne();
    assert.deepEqual(f.removed, []);
    assert.deepEqual(f.marked, []);
  });
}

test("explicitly deleted older listing edits its alert even though the API returns HTTP 200", async (t) => {
  const f = setup(t);
  f.advance(3 * DAY);
  const source = new KleinanzeigenSource("test", 0, async () =>
    Response.json({
      ad: {
        id: "123",
        title: "Laptop",
        "ad-status": { value: "DELETED" },
      },
    }),
  );
  await new AlertCleanup(f.store, source, f.messages).checkOne();
  assert.deepEqual(f.marked, [42]);
  assert.equal(f.saved().availabilityCheck?.done, "marked");
});

test("tombstone contains only the title and unavailable status", async () => {
  let body: Record<string, unknown> = {};
  const telegram = new Telegram("test", "123", async (_url, init) => {
    body = JSON.parse(String(init?.body));
    return Response.json({ ok: true, result: true });
  });
  await telegram.markUnavailable(42, {
    text: "HP 2in1 Notebook · 150 €\nZustand: gut\nPasst: günstig",
  });
  assert.equal(body.text, "HP 2in1 Notebook\nNicht mehr verfügbar");
});

test("previously marked alerts get compacted once without rechecking or deleting", async (t) => {
  const f = setup(t);
  f.d.availabilityCheck = { next: 0, missing: true, done: "marked" };
  f.store.put("outbox", f.d.id, f.d);
  await f.cleanup.checkOne();
  assert.deepEqual(f.marked, [42]);
  assert.deepEqual(f.removed, []);
  assert.equal(f.reads(), 0);
  assert.equal(f.saved().availabilityCheck?.compact, true);
  f.advance(DAY);
  assert.equal(
    await new AlertCleanup(f.store, f.source, f.messages).checkOne(),
    false,
  );
});
