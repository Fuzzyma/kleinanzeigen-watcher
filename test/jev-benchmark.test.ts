import { test } from "node:test";
import assert from "node:assert/strict";
import { splitPool, freshHoldout } from "../src/spikes/jev/benchmark.ts";
import { metrics } from "../src/spikes/jev/benchmark-score.ts";
import type { ScoredFact } from "../src/spikes/jev/benchmark-score.ts";
import type { Listing } from "../src/domain.ts";
const listing: Listing = {
  id: "",
  url: "",
  title: "",
  description: "",
  price: 10,
  priceType: "FIXED",
  currency: "EUR",
  location: "Hamburg",
  published: null,
  images: [],
  attributes: [],
  shipping: "Versand möglich",
};
test("benchmark splits are deterministic, exclude prior pilots and do not leak listing IDs or duplicate text", () => {
  const watch = {
    id: "watch",
    original: "lamp",
    amendments: [],
    criteria: {
      name: "lamp",
      summary: "lamp",
      queries: ["lamp"],
      maxPrice: 20,
      totalBudget: false,
      bargain: false,
      location: null,
      radiusKm: null,
      requirements: [],
      intervalMinutes: 15,
    },
  };
  const pool = {
    asOf: "fixed",
    watchers: [watch],
    pool: Array.from({ length: 60 }, (_, i) => ({
      key: "watch:" + i,
      watcherId: "watch",
      listing: { ...listing, id: String(i) },
      contentHash: "text" + Math.floor(i / 2),
      detailLoaded: true,
      historicalOutcome: i % 3 === 0 ? "match" : "no_match",
      historicalAccepted: false,
    })),
  };
  const s = splitPool(pool, ["0", "1"]);
  assert.deepEqual(s, splitPool(pool, ["0", "1"]));
  assert.equal(s.dev.cases.length, 10);
  assert.equal(s.holdout.cases.length, 10);
  const all = [...s.dev.cases, ...s.holdout.cases];
  assert.equal(new Set(all.map((c) => c.listing.id)).size, 20);
  assert.equal(new Set(all.map((c) => c.contentHash)).size, 20);
  assert.ok(all.every((c) => !["0", "1"].includes(c.listing.id)));
  const fresh = freshHoldout(pool, all, ["0", "1"], "next-cohort", 5);
  assert.equal(fresh.cases.length, 5);
  assert.ok(
    fresh.cases.every(
      (c) =>
        !all.some(
          (old) =>
            old.listing.id === c.listing.id ||
            old.contentHash === c.contentHash,
        ) &&
        !["0", "1"].includes(c.listing.id) &&
        c.contentHash !== "text0",
    ),
  );
  assert.throws(
    () => freshHoldout(pool, pool.pool, [], "empty", 1),
    /Not enough/,
  );
});
test("benchmark counts absent predictions as deferrals and detects confident false rejection/support", () => {
  const facts: ScoredFact[] = [
    {
      key: "a",
      watcherId: "w",
      ruleId: "x",
      hard: true,
      expected: "missing",
      deterministic: false,
      answer: {
        type: "choice",
        choice: "contradicted",
        confidence: 0.99,
        probabilities: { supported: 0, contradicted: 0.99, missing: 0.01 },
      },
    },
    {
      key: "b",
      watcherId: "w",
      ruleId: "x",
      hard: true,
      expected: "contradicted",
      deterministic: false,
      answer: {
        type: "choice",
        choice: "supported",
        confidence: 0.99,
        probabilities: { supported: 0.99, contradicted: 0, missing: 0.01 },
      },
    },
    {
      key: "c",
      watcherId: "w",
      ruleId: "x",
      hard: true,
      expected: "supported",
      deterministic: false,
    },
  ];
  const m = metrics(facts, 0.9);
  assert.equal(m.modeledFacts, 3);
  assert.equal(m.coverage, 2 / 3);
  assert.equal(m.selectiveAccuracy, 0);
  assert.equal(m.supportedRecall, 0);
  assert.equal(m.falseRejectedListings, 1);
  assert.equal(m.falseSupportedFacts, 1);
});

test("calibrated acceptance can defer preference contradictions without weakening mandatory rejection checks", async () => {
  const { acceptAnswer } = await import("../src/spikes/jev/benchmark-score.ts");
  const answer = {
    type: "choice" as const,
    choice: "contradicted",
    confidence: 0.99,
    probabilities: { supported: 0, contradicted: 0.99, missing: 0.01 },
  };
  const thresholds = {
    supported: 0.9,
    missing: 0.8,
    contradicted: 0.99,
    abstainSoftContradictions: true,
  };
  assert.equal(acceptAnswer(answer, false, thresholds), false);
  assert.equal(acceptAnswer(answer, true, thresholds), true);
  assert.equal(
    acceptAnswer(
      {
        ...answer,
        probabilities: { supported: 0, contradicted: 0.98, missing: 0.02 },
      },
      true,
      thresholds,
    ),
    false,
  );
});

test("consensus defers disagreeing answers, unsupported pickup distances and properties of the wrong item", async () => {
  const { combineConsensus } = await import("../src/spikes/jev/benchmark.ts");
  const { acceptAnswer } = await import("../src/spikes/jev/benchmark-score.ts");
  const choice = (value: string) => ({
    type: "choice" as const,
    choice: value,
    confidence: 1,
    probabilities: {
      supported: value === "supported" ? 1 : 0,
      contradicted: value === "contradicted" ? 1 : 0,
      missing: value === "missing" ? 1 : 0,
    },
  });
  const probe = (yes: number) => ({
    type: "choice" as const,
    choice: yes > 0.5 ? "yes" : "no",
    confidence: 1,
    probabilities: { yes, no: 1 - yes },
  });
  const plan = {
    checks: [
      {
        ruleId: "item",
        question: "Laptop",
        checkType: "evidence" as const,
        missingAction: "none" as const,
        researchTask: "",
      },
      {
        ruleId: "ram",
        question: "RAM",
        checkType: "evidence" as const,
        missingAction: "seller" as const,
        researchTask: "",
      },
      {
        ruleId: "delivery",
        question: "Shipping or local pickup",
        checkType: "shipping_or_pickup" as const,
        missingAction: "none" as const,
        researchTask: "",
      },
    ],
    photoQuestion: "Photos",
  };
  const raw = {
    item: choice("contradicted"),
    item_supported: probe(0),
    item_contradicted: probe(1),
    ram: choice("supported"),
    ram_supported: probe(1),
    ram_contradicted: probe(0),
    delivery: choice("supported"),
    delivery_supported: probe(1),
    delivery_contradicted: probe(0),
    photo_route: choice("missing"),
  };
  const r = combineConsensus(raw, plan);
  assert.equal(acceptAnswer(r.item, true, 0.98), true);
  assert.equal(acceptAnswer(r.ram, true, 0.7), false);
  assert.equal(acceptAnswer(r.delivery, false, 0.7), false);
  const conflict = combineConsensus(
    { ...raw, item: choice("supported") },
    plan,
  );
  assert.equal(acceptAnswer(conflict.item, true, 0.7), false);
});
