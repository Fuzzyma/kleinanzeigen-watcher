import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkedPlan,
  fingerprint,
  loadPlan,
  requestFor,
  route,
  checkedEvaluation,
  JevClient,
  VERSION,
} from "../src/spikes/jev/jev.ts";
import type { WatchInput, Plan, Evaluation } from "../src/spikes/jev/jev.ts";
import type { Listing } from "../src/domain.ts";
const watch: WatchInput = {
  original: "Laptop mit mindestens 8 physischen Kernen",
  amendments: [],
  criteria: {
    name: "Laptop",
    summary: "Laptop",
    queries: ["Laptop"],
    maxPrice: 300,
    totalBudget: false,
    bargain: false,
    location: null,
    radiusKm: null,
    requirements: ["SSD bevorzugt"],
    nonNegotiables: [
      { requirement: "Mindestens 8 physische Kerne", research: true },
    ],
    intervalMinutes: 15,
  },
};
const plan: Plan = {
  checks: [
    {
      ruleId: "item",
      checkType: "evidence",
      question: "Is this a complete laptop?",
      missingAction: "seller",
      researchTask: "",
    },
    {
      ruleId: "requirement_0",
      checkType: "evidence",
      question: "Is an SSD installed?",
      missingAction: "seller",
      researchTask: "",
    },
    {
      ruleId: "mandatory_0",
      checkType: "evidence",
      question: "Does the CPU have at least 8 physical cores?",
      missingAction: "web",
      researchTask:
        "Verify the exact CPU's physical core count from manufacturer documentation; threads do not count.",
    },
  ],
  photoQuestion: "Could photos reveal display or case damage?",
};
const listing: Listing = {
  id: "1",
  url: "https://www.kleinanzeigen.de/s-anzeige/1",
  title: "Laptop",
  description: "Ryzen 7 5850U",
  price: 200,
  priceType: "FIXED",
  currency: "EUR",
  location: "Hamburg",
  published: null,
  images: ["https://img.kleinanzeigen.de/a.jpg"],
  attributes: [],
  shipping: "Versand möglich",
};
function response(): Evaluation {
  const request = requestFor(plan, listing);
  return {
    model: request.model,
    answers: Object.fromEntries(
      Object.entries(request.questions).map(([id, q]) => {
        const choice = id === "photo_route" ? "useful" : "supported";
        return [
          id,
          {
            type: "choice",
            choice,
            confidence: 0.98,
            probabilities: Object.fromEntries(
              Object.keys(q.criteria).map((k) => [
                k,
                k === choice ? 0.98 : 0.01,
              ]),
            ),
          },
        ];
      }),
    ),
    usage: { input_tokens: 600, output_tokens: 0 },
  };
}
test("Jev plans cover every rule and invalidate after criteria or prompt-version changes", () => {
  assert.deepEqual(checkedPlan(plan, watch), plan);
  assert.throws(() =>
    checkedPlan({ ...plan, checks: plan.checks.slice(0, 2) }, watch),
  );
  assert.throws(() =>
    checkedPlan(
      { ...plan, checks: [plan.checks[0], plan.checks[0], plan.checks[2]] },
      watch,
    ),
  );
  const saved = { version: VERSION, fingerprint: fingerprint(watch), plan };
  assert.deepEqual(loadPlan(saved, watch), plan);
  assert.throws(() =>
    loadPlan(saved, { ...watch, amendments: ["Now 16 cores"] }),
  );
  assert.throws(() => loadPlan({ ...saved, version: -1 }, watch));
});
test("Jev missing facts form one research brief; preferences and uncertainty cannot reject", () => {
  const r = response();
  r.answers.mandatory_0 = {
    type: "choice",
    choice: "missing",
    confidence: 0.98,
    probabilities: { supported: 0.01, contradicted: 0.01, missing: 0.98 },
  };
  r.answers.requirement_0 = {
    type: "choice",
    choice: "contradicted",
    confidence: 0.98,
    probabilities: { supported: 0.01, contradicted: 0.98, missing: 0.01 },
  };
  const result = route(watch, plan, r);
  assert.equal(result.suggestion, "luna_review");
  assert.deepEqual(result.researchBrief.tasks, [plan.checks[2].researchTask]);
  assert.deepEqual(result.contradictions, ["SSD bevorzugt"]);
  r.answers.mandatory_0 = {
    type: "choice",
    choice: "contradicted",
    confidence: 0.5,
    probabilities: { supported: 0.2, contradicted: 0.6, missing: 0.2 },
  };
  assert.equal(route(watch, plan, r).suggestion, "luna_review");
  r.answers.mandatory_0 = {
    type: "choice",
    choice: "contradicted",
    confidence: 0.98,
    probabilities: { supported: 0.01, contradicted: 0.98, missing: 0.01 },
  };
  assert.equal(route(watch, plan, r).suggestion, "reject_candidate");
});
test("Jev rejects missing, invented or internally inconsistent answers", () => {
  const request = requestFor(plan, listing);
  assert.deepEqual(checkedEvaluation(response(), request), response());
  const incomplete = response();
  delete incomplete.answers.item;
  assert.throws(() => checkedEvaluation(incomplete, request));
  const invented = response();
  invented.answers.item.choice = "looks_good";
  assert.throws(() => checkedEvaluation(invented, request));
  const inconsistent = response();
  inconsistent.answers.item.probabilities.supported = 0.1;
  assert.throws(() => checkedEvaluation(inconsistent, request));
});
test("Jev batches questions with one narrow state and records actual usage without sending photos or owner history", async () => {
  let calls = 0;
  const transport: typeof fetch = async (url, options) => {
    calls++;
    assert.equal(url, "https://api.typesafe.ai/v1/systemone");
    assert.equal(options?.redirect, "error");
    const sent = JSON.parse(String(options?.body));
    assert.equal(Object.keys(sent.questions).length, 4);
    assert.equal(sent.state.photo_count, 1);
    assert.ok(!JSON.stringify(sent).includes("img.kleinanzeigen.de"));
    assert.ok(!Object.hasOwn(sent, "original"));
    return new Response(JSON.stringify(response()));
  };
  const result = await new JevClient("fake-test-key", transport).evaluate(
    requestFor(plan, listing),
  );
  assert.equal(calls, 1);
  assert.ok(Math.abs(result.costUsd - 0.0000252) < 1e-12);
  assert.equal(result.usage.input_tokens, 600);
  const broken = new JevClient(
    "fake-test-key",
    async () => new Response("private provider error", { status: 429 }),
  );
  await assert.rejects(
    broken.evaluate(requestFor(plan, listing)),
    /Jev HTTP 429; use Luna/,
  );
});

test("explicit shipping and item price are resolved by code and omitted from Jev questions", () => {
  const w: WatchInput = {
    ...watch,
    criteria: {
      ...watch.criteria,
      nationwideShipping: true,
      requirements: ["Versand ODER Hamburg"],
      nonNegotiables: [
        { requirement: "Artikelpreis maximal 300 EUR", research: false },
      ],
    },
  };
  const p: Plan = {
    ...plan,
    checks: plan.checks.map((c) => ({
      ...c,
      checkType:
        c.ruleId === "requirement_0"
          ? "shipping_or_pickup"
          : c.ruleId === "mandatory_0"
            ? "item_price"
            : "evidence",
    })),
  };
  checkedPlan(p, w);
  const request = requestFor(p, listing, w);
  assert.deepEqual(Object.keys(request.questions), ["item", "photo_route"]);
  const r = response();
  delete r.answers.requirement_0;
  delete r.answers.mandatory_0;
  checkedEvaluation(r, request);
  const result = route(w, p, r, listing);
  assert.equal(result.suggestion, "continue");
  assert.deepEqual(result.deterministicChecks, [
    "requirement_0",
    "mandatory_0",
  ]);
  assert.equal(
    route(w, p, r, { ...listing, price: 301 }).suggestion,
    "reject_candidate",
  );
  assert.ok(
    requestFor(p, { ...listing, shipping: "Nur Abholung" }, w).questions
      .requirement_0,
  );
  assert.ok(
    requestFor(p, { ...listing, price: null }, w).questions.mandatory_0,
  );
});

test("Jev accepts rounded probability totals but does not invent available photos", () => {
  const r = response();
  r.answers.item.probabilities = {
    supported: 0.98,
    contradicted: 0.02,
    missing: 0.01,
  };
  checkedEvaluation(r, requestFor(plan, listing));
  assert.equal(
    route(watch, plan, r, { ...listing, images: [] }).photoReviewSuggested,
    false,
  );
});
