import { test } from "node:test";
import assert from "node:assert/strict";
import {
  earlyRejection,
  ramMinimum,
} from "../src/spikes/jev/early-rejection.ts";
import type { FactPlan } from "../src/facts.ts";
import type { Listing, Criteria } from "../src/domain.ts";
import type { Evaluation, Answer } from "../src/spikes/jev/jev.ts";
const plan: FactPlan = {
  plan: {
    facts: [
      {
        id: "category",
        itemCategory: true,
        question: "What item is offered?",
        ruleIds: ["item"],
        options: [
          {
            id: "laptop",
            description: "A complete laptop",
            itemRelation: "requested_item",
          },
          {
            id: "charger",
            description: "Only a charger, no computer",
            itemRelation: "wrong_item",
          },
          {
            id: "missing",
            description: "Unclear or mixed bundle",
            itemRelation: "undetermined",
          },
        ],
        missingAction: "seller",
        followup: "",
        ramCapacity: null,
      },
      {
        id: "ram",
        itemCategory: false,
        question: "Installed RAM?",
        ruleIds: ["mandatory_0"],
        options: [],
        missingAction: "seller",
        followup: "",
        ramCapacity: { minimumGb: 32 },
      },
    ],
    deferred: [],
    codeRules: [],
    photoTasks: [],
  },
  pickup: null,
};
const listing: Listing = {
  id: "1",
  url: "https://www.kleinanzeigen.de/s-anzeige/1",
  title: "Laptop",
  description: "16 GB RAM, 512 GB SSD",
  price: 100,
  priceType: "FIXED",
  currency: "EUR",
  location: "Hamburg",
  published: 1,
  images: [],
  attributes: [],
  shipping: "Versand möglich",
};
const criteria: Criteria = {
  name: "Laptop",
  summary: "Laptop",
  queries: ["Laptop"],
  maxPrice: 500,
  totalBudget: false,
  bargain: false,
  location: null,
  radiusKm: null,
  requirements: [],
  nonNegotiables: [
    {
      requirement: "Das Gerät muss mindestens 32 GB RAM haben.",
      research: false,
    },
  ],
  intervalMinutes: 15,
};
const answer = (choice: string): Answer => ({
  type: "choice",
  choice,
  confidence: 0.99,
  probabilities: { [choice]: 0.99, missing: 0.01 },
});
const evaluation = (): Evaluation => ({
  model: "test",
  answers: { category: answer("laptop"), ram: answer("gb_16") },
  usage: { input_tokens: 1, output_tokens: 1 },
});
test("confident wrong item and explicit below-minimum installed RAM can exit early", () => {
  const e = evaluation();
  assert.equal(
    earlyRejection(plan, listing, criteria, e)?.kind,
    "installed_ram",
  );
  e.answers.category = answer("charger");
  assert.equal(earlyRejection(plan, listing, criteria, e)?.kind, "wrong_item");
});
test("missing, conflicting, abstaining, low-confidence and failed extraction go to Luna", () => {
  for (const change of [
    { choice: "missing" },
    { choice: "conflicting" },
    { confidence: 0.97 },
    { probabilities: { gb_16: 0.9, missing: 0.1 } },
    { abstain: true },
  ]) {
    const e = evaluation();
    Object.assign(e.answers.ram, change);
    assert.equal(earlyRejection(plan, listing, criteria, e), null);
  }
  assert.equal(earlyRejection(plan, listing, criteria, null), null);
  const e = evaluation();
  e.answers.category.confidence = 0.5;
  assert.equal(earlyRejection(plan, listing, criteria, e), null);
});
test("ordinary preferences, exceptions, mismatched thresholds and unannotated plans cannot reject", () => {
  assert.equal(
    earlyRejection(
      plan,
      listing,
      { ...criteria, nonNegotiables: [] },
      evaluation(),
    ),
    null,
  );
  const p = structuredClone(plan);
  p.plan.facts[0].itemCategory = undefined;
  assert.equal(earlyRejection(p, listing, criteria, evaluation()), null);
  p.plan.facts[0].itemCategory = true;
  p.plan.facts[1].ramCapacity = { minimumGb: 64 };
  assert.equal(earlyRejection(p, listing, criteria, evaluation()), null);
  for (const rule of [
    "Mindestens 32 GB RAM oder aufrüstbar",
    "Mindestens 32 GB RAM und 512 GB SSD",
    "Mindestens 32 GB RAM wenn möglich",
  ])
    assert.equal(ramMinimum(rule), null);
});
test("ambiguous identity, alternate capacities and unrepresented values defer", () => {
  const e = evaluation();
  e.answers.category = answer("missing");
  assert.equal(earlyRejection(plan, listing, criteria, e), null);
  e.answers.category = answer("laptop");
  e.answers.ram = answer("gb_8");
  assert.equal(earlyRejection(plan, listing, criteria, e), null);
  e.answers.ram = answer("conflicting");
  assert.equal(
    earlyRejection(
      plan,
      { ...listing, description: "16 GB RAM oder 32 GB RAM" },
      criteria,
      e,
    ),
    null,
  );
  e.answers.ram = answer("gb_32");
  assert.equal(
    earlyRejection(plan, { ...listing, description: "32 GB RAM" }, criteria, e),
    null,
  );
});

test("listing runtime stats exclude setup and ignore records without timing", async () => {
  const { Store } = await import("../src/store.ts");
  const now = Date.UTC(2026, 8, 18, 12);
  const s = new Store(":memory:", () => now);
  try {
    s.put("assessment-audits", "old", { version: 1 });
    s.put("assessment-audits", "a", {
      timing: {
        startedAt: now,
        route: "luna",
        elapsedMs: 65000,
        planWaitMs: 30000,
        processingMs: 35000,
      },
    });
    s.put("assessment-audits", "b", {
      timing: {
        startedAt: now,
        route: "jev_rejection",
        elapsedMs: 800,
        planWaitMs: 0,
        processingMs: 800,
      },
    });
    s.put("assessment-audits", "yesterday", {
      timing: { startedAt: now - 86400000, route: "luna", processingMs: 90000 },
    });
    assert.deepEqual(
      s.listingDurations().sort((a, b) => a.route.localeCompare(b.route)),
      [
        { route: "jev_rejection", n: 1, averageMs: 800, maxMs: 800 },
        { route: "luna", n: 1, averageMs: 35000, maxMs: 35000 },
      ],
    );
  } finally {
    s.close();
  }
});
