import {
  detailedFitSchema,
  objectSchema,
  valueSchema,
  WorkError,
} from "./domain.ts";
import type { Criteria, Fit, Value } from "./domain.ts";
export interface AssessmentInput {
  currentCriteria: Pick<Criteria, "nonNegotiables">;
  imageIds: string[];
}
type Check = NonNullable<Fit["requirementChecks"]>[number];
export interface AssessmentWire {
  fit: Omit<Fit, "requirementChecks" | "references"> & {
    requirementChecks: Record<
      string,
      Omit<Check, "requirement" | "sources"> & { sourceIds: string[] }
    >;
  };
  evidenceSources: { id: string; url: string; claim: string }[];
  modelGeneration: {
    model: string;
    dateSubject: string;
    introductionYear: number | null;
    evidenceKind: string;
    sourceIds: string[];
  } | null;
  value: Value | null;
  audit: { unresolvedResearch: string[] };
}
const strings = { type: "array", items: { type: "string" } };
const ids = {
  type: "array",
  items: {
    type: "string",
    enum: Array.from({ length: 12 }, (_, i) => `s${i + 1}`),
  },
};
export function generationRule(criteria: Pick<Criteria, "nonNegotiables">) {
  return criteria.nonNegotiables
    ?.map((r) => ({
      requirement: r.requirement,
      minimumYear: Number(r.requirement.match(/\b(?:19|20)\d{2}\b/)?.[0]),
    }))
    .find(
      (r) =>
        /Modellgeneration|Markteinführung|model generation|introduced/i.test(
          r.requirement,
        ) &&
        /\bab\b|mindestens|oder später|oder neuer|at least|or later|or newer|\bfrom\b/i.test(
          r.requirement,
        ) &&
        r.minimumYear >= 1900,
    );
}
export function assessmentSchema(input: AssessmentInput) {
  const {
    references: _references,
    requirementChecks: _checks,
    reviewed: _reviewed,
    ...properties
  } = detailedFitSchema.properties;
  return objectSchema({
    fit: objectSchema({
      ...properties,
      reviewed: {
        type: "array",
        items: input.imageIds.length
          ? { type: "string", enum: input.imageIds }
          : { type: "string" },
        ...(!input.imageIds.length ? { maxItems: 0 } : {}),
      },
      requirementChecks: objectSchema(
        Object.fromEntries(
          (input.currentCriteria.nonNegotiables ?? []).map((_, i) => [
            `r${i}`,
            objectSchema({
              status: { enum: ["met", "failed", "unknown"] },
              evidence: { type: "string" },
              sourceIds: ids,
            }),
          ]),
        ),
      ),
    }),
    value: { anyOf: [valueSchema, { type: "null" }] },
    audit: objectSchema({
      unresolvedResearch: strings,
    }),
    evidenceSources: {
      type: "array",
      maxItems: 12,
      items: objectSchema({
        id: ids.items,
        url: { type: "string", pattern: "^https?://", maxLength: 500 },
        claim: { type: "string", maxLength: 180 },
      }),
    },
    modelGeneration: {
      anyOf: [
        { type: "null" },
        objectSchema({
          model: { type: "string" },
          dateSubject: {
            enum: [
              "model_generation",
              "retail_configuration",
              "individual_unit",
              "unknown",
            ],
          },
          introductionYear: {
            type: ["integer", "null"],
            minimum: 1900,
            maximum: 2100,
          },
          evidenceKind: {
            enum: [
              "explicit_introduction",
              "first_market_availability",
              "retailer_listing",
              "configuration_announcement",
              "document_revision",
              "review_publication_only",
              "seller_claim_only",
              "unknown",
            ],
          },
          sourceIds: ids,
        }),
      ],
    },
  });
}
export function finalizeAssessment(
  wire: AssessmentWire,
  input: AssessmentInput,
  researchActions: number,
) {
  const result = structuredClone(wire);
  const byId = new Map(result.evidenceSources.map((s) => [s.id, s]));
  const duplicate = new Set(
    result.evidenceSources
      .filter((s, i, all) => all.findIndex((x) => x.id === s.id) !== i)
      .map((s) => s.id),
  );
  const valid = (id: string) => byId.has(id) && !duplicate.has(id);
  const links = (ids: string[]) => [
    ...new Set(ids.filter(valid).map((id) => byId.get(id)!.url)),
  ];
  for (const url of [
    ...result.evidenceSources.map((s) => s.url),
    ...(result.value?.sources.map((s) => s.url) ?? []),
  ]) {
    const u = new URL(url);
    if (!["http:", "https:"].includes(u.protocol) || u.username || u.password)
      throw new WorkError("invalid_fit_evidence");
  }
  if (result.fit.reviewed.some((id) => !input.imageIds.includes(id)))
    throw new WorkError("invented_reviewed_image");
  const fit: Fit = {
    ...result.fit,
    researchActions,
    references: result.evidenceSources
      .filter((s) => valid(s.id))
      .map((s) => ({ url: s.url, claim: s.claim })),
    requirementChecks: (input.currentCriteria.nonNegotiables ?? []).map(
      (rule, i) => {
        const c = result.fit.requirementChecks[`r${i}`];
        if (!c) throw new WorkError("missing_mandatory_check");
        return {
          requirement: rule.requirement,
          status: c.sourceIds.every(valid) ? c.status : "unknown",
          evidence: c.evidence,
          sources: links(c.sourceIds),
        };
      },
    ),
  };
  const rule = generationRule(input.currentCriteria),
    g = result.modelGeneration;
  if (rule) {
    const c = fit.requirementChecks!.find(
      (c) => c.requirement === rule.requirement,
    )!;
    const supported =
      g &&
      g.model.trim() &&
      g.dateSubject === "model_generation" &&
      g.introductionYear !== null &&
      Number.isInteger(g.introductionYear) &&
      g.introductionYear <= new Date().getUTCFullYear() &&
      ["explicit_introduction", "first_market_availability"].includes(
        g.evidenceKind,
      ) &&
      g.sourceIds.length > 0 &&
      g.sourceIds.every(valid) &&
      researchActions > 0;
    // Never promote a model-reported failed/unknown check based on metadata alone.
    if (!supported) {
      c.status = "unknown";
      c.sources = [];
    } else if (g.introductionYear! < rule.minimumYear) c.status = "failed";
    else c.sources = links(g.sourceIds);
    if (c.status === "failed") fit.outcome = "no_match";
    else if (c.status === "unknown" && fit.outcome === "match")
      fit.outcome = "possible_match";
  }
  const value = result.value;
  if (value?.comparison) {
    const c = value.comparison;
    if (c.low !== null && c.high !== null && c.low > c.high)
      throw new WorkError("invalid_price_range");
    if (
      ["used_asking", "sold"].includes(c.basis) &&
      !value.sources.some(
        (s) => s.kind === c.basis && s.price !== null && s.price >= 0,
      )
    ) {
      c.basis = "estimate";
      value.estimated = true;
    }
  }
  return { fit, value, audit: result.audit };
}

export const assessmentPrompt = `
Complete BOTH fit and (only if potentially recommendable) valuation in THIS SINGLE invocation. Inspect the attached images directly; imageIds lists their order. Previously retained photo observations are explicitly marked historical, not newly inspected images. Resolve all material external gaps together with built-in web search, sharing sources between fit and value; at most sixteen search/open actions total. Do not launch a separate research task for each field. Return value=null for a clear no_match or unresolved mandatory requirement. No need for price research on a rejected item. If research fails or time is exhausted, return unresolved facts honestly; there is no automatic second call.
Never let a component's capacity, condition or form factor establish properties of a whole computer. First identify what is actually sold. Mixed bundles can contain the requested complete item; assess the relevant bundle price and contents rather than treating everything as unknown.
Assess the advertised base configuration and its price. Do not construct alternate configurations or calculate bundles from optional RAM/storage upgrades. Optional upgrades do not establish the base unit's installed capacity. Model launch year is not the manufacture year of an individual unit. Structured condition 'ok' is a general condition claim, not proof of no wear or a precise usage duration. Normal signs of use establish prior use, not how long it was used. Like-new alone does not establish new or <=one-week use. Vague usage classifications matter only when the buyer's actual requirements make them relevant. Shipping is the supplied source field; preserve pickup alternatives.
The factTasks, deferredTasks and photoTasks lists are advisory; some generated tasks may misinterpret requirements. Use factTasks to check seller evidence directly. The original request, amendments and currentCriteria govern. Do not invent requirements from tasks. Only claim to have reviewed supplied imageIds or retained observations. Record unresolved research in the audit. Do not reproduce seller contact details.`;
export const evidencePrompt = `
Use a single evidenceSources registry with IDs s1 through s12 for fit evidence. Each mandatoryCheckKeys key is required and represents exactly that mandatory requirement, including price. Cite sourceIds from the registry; do not substitute ordinary preferences. Code restores requirement text and reference URLs. Every cited ID must exist exactly once. Put valuation-only comparisons in value.sources.
When modelGenerationRule is present, research the exact offered model generation's introduction or first market availability. Distinguish generation launch from a later configuration, regional SKU, shop listing, review publication, document revision or individual unit age. A processor launch date does not establish laptop generation age. Preserve exact model suffixes. Set dateSubject and evidenceKind honestly; unavailable introductionYear is null. For other watches return modelGeneration=null; do not research unrequested dates.
The deliveryAssessment is computed from source location areas and shipping. A failed or unresolved required pickup distance cannot be overridden by guessing from district names. Missing photos and omitted photos are disclosed in input; review only attached imageIds. No researchRetry is performed in this pipeline.`;
