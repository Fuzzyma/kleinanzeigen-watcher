import { createHash } from "node:crypto";
import { objectSchema, validate } from "./domain.ts";
import type { Watcher } from "./domain.ts";

export type WatchInput = Pick<Watcher, "original" | "amendments" | "criteria">;
export function rules(w: WatchInput) {
  return [
    {
      id: "item",
      requirement:
        "The offered item is of the requested kind, rather than an accessory or unrelated item.",
      hard: true,
    },
    ...w.criteria.requirements.map((requirement, i) => ({
      id: `requirement_${i}`,
      requirement,
      hard: false,
    })),
    ...(w.criteria.nonNegotiables ?? []).map((r, i) => ({
      id: `mandatory_${i}`,
      requirement: r.requirement,
      hard: true,
    })),
  ];
}
export interface FactPlan {
  plan: {
    facts: {
      id: string;
      question: string;
      ruleIds: string[];
      options: {
        id: string;
        description: string;
        itemRelation?: "requested_item" | "wrong_item" | "undetermined";
      }[];
      itemCategory?: boolean;
      missingAction: "seller" | "web" | "photos" | "none";
      followup: string;
      ramCapacity: { minimumGb: number | null } | null;
    }[];
    deferred: { ruleId: string; reason: string; task: string }[];
    codeRules: string[];
    photoTasks: string[];
  };
  pickup: {
    place: string;
    radiusKm: number;
    shippingAlternative: boolean;
  } | null;
}
const text = { type: "string", minLength: 1, maxLength: 1200 };
const strings = { type: "array", items: text, maxItems: 40 };
export const factPlanSchema = objectSchema({
  plan: objectSchema({
    facts: {
      type: "array",
      minItems: 1,
      maxItems: 20,
      items: objectSchema({
        id: { type: "string", pattern: "^[a-z][a-z0-9_]*$", maxLength: 60 },
        question: text,
        itemCategory: { type: "boolean" },
        ruleIds: strings,
        options: {
          type: "array",
          minItems: 3,
          maxItems: 8,
          items: objectSchema({
            id: { type: "string", pattern: "^[a-z][a-z0-9_]*$" },
            description: text,
            itemRelation: {
              enum: ["requested_item", "wrong_item", "undetermined"],
            },
          }),
        },
        missingAction: { enum: ["seller", "web", "photos", "none"] },
        followup: { type: "string", maxLength: 1200 },
        ramCapacity: {
          anyOf: [
            { type: "null" },
            objectSchema({
              minimumGb: { type: ["number", "null"], minimum: 0 },
            }),
          ],
        },
      }),
    },
    deferred: {
      type: "array",
      maxItems: 40,
      items: objectSchema({ ruleId: text, reason: text, task: text }),
    },
    codeRules: strings,
    photoTasks: strings,
  }),
  pickup: {
    anyOf: [
      { type: "null" },
      objectSchema({
        place: text,
        radiusKm: { type: "number", minimum: 0.1, maximum: 20000 },
        shippingAlternative: { type: "boolean" },
      }),
    ],
  },
});
const basePlanner = `Create a reusable factual extraction plan for this watcher. No listings are supplied and no research is requested. Write one small, concrete multiple-choice question per fact for the listing assessment. This plan gathers evidence; it does not decide whether to buy.
Use concise English questions and short, mutually exclusive descriptions for 3–6 answer options. Every question MUST have an option id "missing" for unstated, ambiguous or conflicting evidence; other IDs must be descriptive lowercase identifiers. Write self-contained questions and options. Avoid redundant questions, generic safety boilerplate, repeated supported/contradicted probes, and generic verdict labels. A fact can cover several original rule IDs; merge duplicate requirements.
Use only directly observable seller-stated facts: installed RAM range, installed RAM type, SSD presence, explicitly stated physical core count, dimensions, material, brand, item category, stated usage duration. Use exact owner thresholds without inventing new requirements. Do not ask "Linux suitability", "AI-agent suitability", "good quality", "usable", "worth buying", "upgrade", or any other compound/opinion judgment. Put those original rules in deferred with a specific research/assessment task for Luna; relevant separately asked facts can still reference that rule. An exact model name alone is not a stated core count. Missing model-spec facts can route to web; installed configuration routes to seller.
Ask item category with concrete competing categories appropriate to the requested item, including accessory/parts and toy/replica where relevant. Specifications describe the offered item; final target-item applicability is a separate Luna decision. For condition, ask about DISCLOSED functional defects (reported defect / explicit no functional defects or working claim / unstated or conflicting), and cosmetic damage separately when relevant. A reported defect takes precedence over a simultaneous works claim. Do not decide whether a loose hinge or weak battery is acceptable. A cosmetic blemish is not a functional defect. Do not require furniture sellers to state "works" to qualify; collect evidence and defer overall usability. Newness does not automatically prove absence of cosmetic wear; capture the explicit condition description.
Numeric price and explicit shipping availability stay in codeRules. Distance verification and budget including shipping remain deferred if needed. Every original rule ID must occur in facts.ruleIds, deferred.ruleId, or codeRules. photoTasks must contain specific visual questions Luna could inspect, without assuming images resolve hidden functionality. No per-listing photo routing question in this experiment.
Mark exactly one identity fact itemCategory=true, linked to rule item; all other facts itemCategory=false. For each identity answer, set itemRelation=requested_item when it clearly contains a requested complete item, wrong_item only when it unambiguously excludes every requested kind, and undetermined for missing, conflicting, generic other, hybrid, unclear or mixed-bundle answers. A bundle containing the requested item is NOT wrong_item. A faulty laptop is still a laptop. Preserve all permitted alternatives; a convertible/detachable is not automatically a wrong laptop. Identity questions and options must contain no RAM, condition, brand preference or suitability restriction. Every non-identity answer has itemRelation=undetermined. Keep uncertain category boundaries undetermined.`;
const refinePrompt = `Create the plan directly in one pass. The following refinements apply only to relevant dimensions for this requested item. Keep one short factual question per dimension and no redundant probes or generic instruction suffix. Preserve every original rule through factual mappings, code, or explicit deferred Luna assessment; do not introduce buyer requirements. For every question the single unstated/unclear/no-statement fallback must be id missing; do not add another unclear option alongside missing.
Make categories mutually exclusive. For lamps: uplighter (including floor-standing uplighter); OTHER floor lamp excluding uplighters; other complete lamp excluding both; parts/accessory; unrelated; unclear. For computers explicitly distinguish laptop (including faulty units) from tablet/detachable tablet (including Microsoft Surface tablet), desktop/mini PC, accessories/parts, toy/replica, other, unclear. Do NOT put functionality in the identity question or require a computer to work to count as a computer. Include a general hybrid/unclear option if boundaries require it; do not infer acceptance from category.
For condition, extract statements, not usability: functional defect disclosed (takes precedence); explicit overall operating claim and no disclosed defect; no operating statement/unclear. A new/like-new/good source condition is not itself an explicit operating claim. Cosmetic condition should distinguish explicit wear/damage, explicit no wear, new/like-new claim without either, generally good condition without either, and unstated/unclear; give precedence to disclosed wear. Include structured source condition codes in the relevant descriptive categories. Never treat merely good condition as like-new. Normalize obvious unambiguous spelling errors such as SDD for SSD. An SSD plus HDD is still SSD present: do not create overlapping presence categories. A functional light bulb alone does not establish the complete lamp's operation.
Usage duration categories must distinguish explicitly unused, explicit bounded duration, explicitly secondhand/used with duration unstated, and no usable statement. New/unused may count as unused; like-new does not prove unused. Do not require a duration number for the used-duration-unstated category. Merge redundant questions and omit irrelevant optional trivia while retaining original rule coverage. Picture tasks must concern observable visible features only, never smells or hidden functionality. Existing shipping and price checks belong in code.
For each installed-RAM CAPACITY fact, set that fact's ramCapacity to {minimumGb: the owner's minimum, or null if none}. For every other fact set ramCapacity=null. Ask about the advertised configuration and include explicit absent, conflicting and missing options. Do not list RAM type, GPU memory, storage or merely model maximum capacity as installed RAM. The assessment will interpret the installed capacity from the listing. Do not generate numeric buckets for that question. Output the full plan. Option IDs must be distinct lowercase identifiers and include missing. No listing-specific examples or answers.`;
export const factPlannerPrompt =
  basePlanner +
  "\n" +
  refinePrompt +
  `
Return {plan, pickup}. Compile once from current criteria; do not perform web research. Populate pickup with the named pickup place and radius for ANY local-only or shipping-OR-local-pickup rule, otherwise null. Preserve an explicit radius; default to 5 km only when omitted. shippingAlternative=true only when shipping independently satisfies that location rule. For criteria.location use that place and criteria.radiusKm. Never invent a pickup restriction. Do not construct optional configuration bundles. Price and shipping belong in code; subjective judgments and model-generation dates belong in deferred Luna tasks.`;
export function factSchemaFor(watch: WatchInput) {
  const schema = structuredClone(factPlanSchema);
  const allowed = rules(watch).map((r) => r.id);
  // Replace branches: structuredClone preserves shared references to the text schema.
  // Mutating items would also constrain question prose, options and place names.
  const constrained = { ...text, enum: allowed };
  schema.properties.plan.properties.codeRules = {
    ...strings,
    items: constrained,
  };
  schema.properties.plan.properties.facts.items.properties.ruleIds = {
    ...strings,
    items: constrained,
  };
  schema.properties.plan.properties.deferred.items.properties.ruleId =
    constrained;
  return schema;
}
export function planFingerprint(w: WatchInput) {
  const {
    name: _name,
    summary: _summary,
    intervalMinutes: _interval,
    ...criteria
  } = w.criteria;
  return createHash("sha256")
    .update(
      JSON.stringify({
        version: 4,
        prompt: factPlannerPrompt,
        original: w.original,
        amendments: w.amendments,
        criteria,
      }),
    )
    .digest("hex");
}
export function checkedFactPlan(value: unknown, watch: WatchInput): FactPlan {
  const p = validate<FactPlan>(factPlanSchema, value);
  // Normalize the same unstated-answer aliases accepted by the offline pilot.
  for (const f of p.plan.facts) {
    const fallback = f.options.filter(
      (o) =>
        o.id === "missing" ||
        (/_missing$|^no_(?:usable|operating)_statement/.test(o.id) &&
          /unstated|not stated|not given|not specified|unclear|ambiguous|conflicting|no usable|no operating/i.test(
            o.description,
          )),
    );
    if (fallback.length) {
      f.options = f.options.filter((o) => !fallback.includes(o));
      f.options.push({
        id: "missing",
        itemRelation: "undetermined",
        description: [...new Set(fallback.map((o) => o.description))].join(" "),
      });
    } else
      f.options.push({
        id: "missing",
        itemRelation: "undetermined",
        description:
          "The requested fact is unstated, ambiguous or conflicting.",
      });
  }
  validate(factPlanSchema, p);

  const expected = new Set(rules(watch).map((r) => r.id));
  const covered = [
    ...p.plan.codeRules,
    ...p.plan.deferred.map((d) => d.ruleId),
    ...p.plan.facts.flatMap((f) => f.ruleIds),
  ];
  if (
    covered.some((id) => !expected.has(id)) ||
    [...expected].some((id) => !covered.includes(id))
  )
    throw new Error("Incomplete fact-plan rule coverage");
  const facts = new Set(p.plan.facts.map((f) => f.id));
  if (
    facts.size !== p.plan.facts.length ||
    p.plan.facts.some(
      (f) =>
        !f.options.some((o) => o.id === "missing") ||
        new Set(f.options.map((o) => o.id)).size !== f.options.length,
    )
  )
    throw new Error("Invalid fact options");
  const identity = p.plan.facts.filter((f) => f.itemCategory);
  if (
    identity.length !== 1 ||
    !identity[0].ruleIds.includes("item") ||
    identity[0].ramCapacity ||
    p.plan.facts.some((f) =>
      f.options.some(
        (o) =>
          (!f.itemCategory ||
            /missing|conflict|unclear|^other$|hybrid/.test(o.id)) &&
          o.itemRelation !== "undetermined",
      ),
    )
  )
    throw new Error("Invalid item classification");
  // A structured local restriction cannot be omitted or widened by the compiler.
  if (watch.criteria.location)
    p.pickup = {
      place: watch.criteria.location,
      radiusKm: watch.criteria.radiusKm ?? 5,
      shippingAlternative: false,
    };
  return p;
}
