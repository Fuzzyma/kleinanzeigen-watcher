import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.ts";
import { Engine } from "../src/engine.ts";
import {
  checkedFactPlan,
  planFingerprint,
  factSchemaFor,
} from "../src/facts.ts";
import type { FactPlan } from "../src/facts.ts";
import { assessmentSchema, finalizeAssessment } from "../src/assessment.ts";
import type { AssessmentWire } from "../src/assessment.ts";
import { validate } from "../src/domain.ts";
import type { Criteria, Entry, Listing, Run } from "../src/domain.ts";
import type { Model, Stage } from "../src/model.ts";
import type { Source } from "../src/source.ts";
import { factQuestions } from "../src/spikes/jev/fact-questions.ts";
const criteria: Criteria = {
  name: "Laptop",
  summary: "Laptop",
  queries: ["Laptop"],
  requirements: [],
  nonNegotiables: [{ requirement: "32 GB RAM", research: false }],
  maxPrice: 500,
  totalBudget: false,
  bargain: false,
  location: null,
  radiusKm: null,
  intervalMinutes: 15,
};
const listing: Listing = {
  id: "123",
  url: "https://www.kleinanzeigen.de/s-anzeige/123",
  title: "Laptop 32 GB",
  description: "32 GB RAM",
  attributes: [],
  price: 200,
  priceType: "FIXED",
  currency: "EUR",
  shipping: "Versand möglich",
  location: "Berlin",
  published: 100,
  images: ["https://img/1"],
};
const plan: FactPlan = {
  plan: {
    facts: [
      {
        id: "item",
        itemCategory: true,
        question: "What is offered?",
        ruleIds: ["item", "mandatory_0"],
        options: [
          {
            id: "laptop",
            description: "Laptop",
            itemRelation: "requested_item",
          },
          { id: "other", description: "Other", itemRelation: "undetermined" },
          {
            id: "missing",
            description: "Unclear",
            itemRelation: "undetermined",
          },
        ],
        missingAction: "seller",
        followup: "",
        ramCapacity: null,
      },
    ],
    deferred: [],
    codeRules: [],
    photoTasks: [],
  },
  pickup: null,
};
function wire(): AssessmentWire {
  return {
    fit: {
      outcome: "match",
      reasons: ["Passend"],
      uncertainties: [],
      reviewed: [],
      requirementChecks: {
        r0: {
          status: "met",
          evidence: "32 GB RAM seller statement",
          sourceIds: [],
        },
      },
      card: {
        title: "Laptop",
        facts: [
          { label: "RAM", value: "32 GB", source: "description" },
          { label: "CPU", value: "k. A.", source: "unknown" },
          { label: "SSD", value: "k. A.", source: "unknown" },
        ],
        condition: "Gut",
        suitability: "32 GB RAM",
        risks: [],
      },
    },
    value: null,
    modelGeneration: null,
    evidenceSources: [],
    audit: { unresolvedResearch: [] },
  };
}
function setup() {
  const store = new Store(":memory:", () => 1000);
  const run: Run = {
    id: "run",
    kind: "search",
    criteria: structuredClone(criteria),
    original: "Laptop",
    amendments: [],
    boundary: 0,
    revision: 1,
    status: "running",
    expires: 1e12,
    created: 0,
    checked: 0,
    introduced: 0,
    notified: false,
    lastProgress: 0,
    queries: [],
  };
  store.put("runs", run.id, run);
  const calls: Stage[] = [];
  let failLuna = false,
    failImages = false,
    actions = 1,
    output = wire();
  const model: Model = {
    async call<T>(stage: Stage) {
      calls.push(stage);
      if (stage === "assess" && failLuna) throw new Error("temporary");
      return {
        result: structuredClone(stage === "fact_plan" ? plan : output) as T,
        webResearchActions: actions,
      };
    },
  };
  const source: Source = {
    async search() {
      return { listings: [], next: null, total: 0 };
    },
    async detail(id) {
      return { ...listing, id };
    },
    async image() {
      if (failImages) throw new Error("image unavailable");
      return "eA==";
    },
    async locations() {
      return [];
    },
  };
  const engine = new Engine(
    store,
    source,
    model,
    {
      async send() {
        throw new Error("Unexpected delivery");
      },
      async updates() {
        return [];
      },
      async answerCallback() {},
    },
    100,
    2,
  );
  const add = (id: string) => {
    const entry: Entry = {
      id,
      runId: run.id,
      listing: { ...listing, id },
      stage: "pending",
      accepted: false,
    };
    store.put("entries", id, entry);
    return entry;
  };
  return {
    store,
    run,
    engine,
    calls,
    add,
    failLuna: (v: boolean) => {
      failLuna = v;
    },
    failImages: () => {
      failImages = true;
    },
    output: (v: AssessmentWire) => {
      output = v;
    },
    actions: (v: number) => {
      actions = v;
    },
  };
}
test("one cached plan and one combined assessment per listing", async () => {
  const x = setup();
  try {
    x.failImages();
    x.add("1");
    x.add("2");
    await Promise.all(
      ["1", "2"].map((id) =>
        x.engine.evaluate(x.run, id, new AbortController().signal),
      ),
    );
    assert.equal(x.calls.filter((s) => s === "fact_plan").length, 1);
    assert.equal(x.calls.filter((s) => s === "assess").length, 2);
    assert.equal(x.calls.length, 3);
    assert.equal(x.store.get<Entry>("entries", "1")?.accepted, true);
    assert.equal(x.store.get<Entry>("entries", "1")?.missing?.length, 1);
    assert.equal(x.store.all("assessment-audits").length, 2);
    assert.equal(x.store.all("outbox").length, 0);
    await x.engine.evaluate(x.run, "1", new AbortController().signal);
    assert.equal(x.calls.length, 3);
  } finally {
    x.store.close();
  }
});
test("failed assessment retry reuses the plan; cancellation cannot complete entry", async () => {
  const x = setup();
  try {
    x.add("1");
    x.failLuna(true);
    await assert.rejects(
      x.engine.evaluate(x.run, "1", new AbortController().signal),
    );
    assert.equal(x.store.get<Entry>("entries", "1")?.stage, "pending");
    x.failLuna(false);
    await x.engine.evaluate(x.run, "1", new AbortController().signal);
    assert.equal(x.calls.filter((s) => s === "fact_plan").length, 1);
    x.add("2");
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(x.engine.evaluate(x.run, "2", controller.signal));
    assert.equal(x.store.get<Entry>("entries", "2")?.accepted, false);
  } finally {
    x.store.close();
  }
});
test("unknown mandatory evidence and absent actual research withhold despite match", async () => {
  const x = setup();
  try {
    const w = wire();
    w.fit.requirementChecks.r0.status = "unknown";
    x.output(w);
    x.add("1");
    await x.engine.evaluate(x.run, "1", new AbortController().signal);
    assert.equal(x.store.get<Entry>("entries", "1")?.accepted, false);
    x.run.criteria.nonNegotiables![0].research = true;
    const v = wire();
    v.evidenceSources = [
      { id: "s1", url: "https://example.com/spec", claim: "RAM" },
    ];
    v.fit.requirementChecks.r0.sourceIds = ["s1"];
    x.output(v);
    x.actions(0);
    x.add("2");
    await x.engine.evaluate(x.run, "2", new AbortController().signal);
    assert.equal(x.store.get<Entry>("entries", "2")?.accepted, false);
  } finally {
    x.store.close();
  }
});
test("baseline suppression spends no calls and unresolved local distance cannot qualify", async () => {
  const x = setup();
  try {
    x.run.kind = "poll";
    x.run.boundary = 200;
    x.add("1");
    await x.engine.evaluate(x.run, "1", new AbortController().signal);
    assert.equal(x.calls.length, 0);
    x.run.kind = "search";
    x.run.criteria.location = "Wedding";
    x.run.criteria.radiusKm = 5;
    x.add("2");
    await x.engine.evaluate(x.run, "2", new AbortController().signal);
    assert.equal(x.store.get<Entry>("entries", "2")?.accepted, false);
  } finally {
    x.store.close();
  }
});
test("mandatory keys, source consistency and reviewed image validation", () => {
  const input = { currentCriteria: criteria, imageIds: [] };
  validate(assessmentSchema(input), wire());
  const missing = wire();
  delete missing.fit.requirementChecks.r0;
  assert.throws(() => validate(assessmentSchema(input), missing));
  const bad = wire();
  bad.fit.requirementChecks.r0.sourceIds = ["s1"];
  assert.equal(
    finalizeAssessment(bad, input, 1).fit.requirementChecks![0].status,
    "unknown",
  );
  bad.fit.reviewed = ["invented"];
  assert.throws(() => finalizeAssessment(bad, input, 1));
});
test("criteria changes invalidate plans, cosmetic renames do not, incomplete plan fails", () => {
  const watch = { original: "Laptop", amendments: [], criteria };
  assert.equal(
    planFingerprint(watch),
    planFingerprint({ ...watch, criteria: { ...criteria, name: "Other" } }),
  );
  assert.notEqual(
    planFingerprint(watch),
    planFingerprint({ ...watch, criteria: { ...criteria, maxPrice: 300 } }),
  );
  const bad = structuredClone(plan);
  bad.plan.facts[0].ruleIds = ["item"];
  assert.throws(() => checkedFactPlan(bad, watch));
});
test("planner restricts rule IDs without restricting prose and normalizes missing aliases", () => {
  const watch = { original: "Laptop", amendments: [], criteria };
  validate(factSchemaFor(watch), plan);
  assert.equal(
    "enum" in
      factSchemaFor(watch).properties.plan.properties.facts.items.properties
        .question,
    false,
  );
  const p = structuredClone(plan);
  p.plan.facts[0].options[2] = {
    id: "no_operating_statement",
    itemRelation: "undetermined",
    description: "No operating statement is given or it is unclear",
  };
  assert.equal(
    checkedFactPlan(p, watch).plan.facts[0].options.at(-1)?.id,
    "missing",
  );
  const broken = structuredClone(plan);
  broken.plan.codeRules = ["mandatory_0: RAM"];
  assert.throws(() => validate(factSchemaFor(watch), broken));
});
test("RAM candidates bind directly to their own fact", () => {
  const p = structuredClone(plan);
  p.plan.facts[0].ramCapacity = { minimumGb: 32 };
  const q = factQuestions(p, {
    ...listing,
    description: "32 GB RAM, 512 GB SSD",
  });
  assert.equal(q.extractions.item.minimumGb, 32);
  assert.ok(q.request.questions.item.criteria.gb_32);
  assert.ok(q.request.questions.item.criteria.gb_512);
  assert.ok(q.request.questions.item.criteria.missing);
});
test("generation metadata never promotes unknown evidence or accepts a revision date", () => {
  const c = {
    ...criteria,
    nonNegotiables: [
      { requirement: "Modellgeneration ab 2023", research: true },
    ],
  };
  const input = { currentCriteria: c, imageIds: [] };
  const w = wire();
  w.evidenceSources = [
    { id: "s1", url: "https://example.com/model", claim: "Introduced 2024" },
  ];
  w.fit.requirementChecks.r0.sourceIds = ["s1"];
  w.modelGeneration = {
    model: "Model X",
    dateSubject: "model_generation",
    introductionYear: 2024,
    evidenceKind: "document_revision",
    sourceIds: ["s1"],
  };
  assert.equal(
    finalizeAssessment(w, input, 1).fit.requirementChecks![0].status,
    "unknown",
  );
  w.modelGeneration.evidenceKind = "explicit_introduction";
  w.fit.requirementChecks.r0.status = "unknown";
  assert.equal(
    finalizeAssessment(w, input, 1).fit.requirementChecks![0].status,
    "unknown",
  );
  w.fit.requirementChecks.r0.status = "met";
  assert.equal(
    finalizeAssessment(w, input, 1).fit.requirementChecks![0].status,
    "met",
  );
  assert.equal(
    finalizeAssessment(w, input, 0).fit.requirementChecks![0].status,
    "unknown",
  );
});
test("over-budget details skip providers; a replacement assessor reuses the saved plan", async () => {
  const x = setup();
  try {
    x.run.criteria.maxPrice = 100;
    x.add("price");
    await x.engine.evaluate(x.run, "price", new AbortController().signal);
    assert.equal(x.calls.length, 0);
    assert.equal(
      x.store.get<Entry>("entries", "price")?.fit?.outcome,
      "no_match",
    );
    x.run.criteria.maxPrice = 500;
    const watch = {
      original: x.run.original,
      amendments: x.run.amendments,
      criteria: x.run.criteria,
    };
    await x.engine.assessor.plan(watch, new AbortController().signal);
    const replacement = new Engine(
      x.store,
      x.engine.source,
      x.engine.model,
      x.engine.messenger,
      100,
      2,
    );
    await replacement.assessor.plan(watch, new AbortController().signal);
    assert.equal(x.calls.filter((s) => s === "fact_plan").length, 1);
  } finally {
    x.store.close();
  }
});
