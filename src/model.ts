import { factPlanSchema, factPlannerPrompt, factSchemaFor } from "./facts.ts";
import {
  assessmentSchema,
  assessmentPrompt,
  evidencePrompt,
} from "./assessment.ts";
import type { AssessmentInput } from "./assessment.ts";
import { interpretationSchema, validate, WorkError } from "./domain.ts";
import { boundedBody } from "./http.ts";
export const schemas = {
  fact_plan: factPlanSchema,
  assess: assessmentSchema({
    currentCriteria: { nonNegotiables: [] },
    imageIds: [],
  }),
  interpret: interpretationSchema,
};
export type Stage = keyof typeof schemas;
export function schemaFor(stage: Stage, input: unknown) {
  if (stage === "fact_plan") {
    const data = input as {
      original: string;
      amendments: string[];
      currentCriteria: import("./domain.ts").Criteria;
    };
    return factSchemaFor({
      original: data.original,
      amendments: data.amendments,
      criteria: data.currentCriteria,
    });
  }
  if (stage === "assess") return assessmentSchema(input as AssessmentInput);
  return schemas[stage];
}
export interface ModelResult<T> {
  result: T;
  usage?: unknown;
  webResearchActions?: number;
}
export interface Model {
  call<T>(
    stage: Stage,
    input: unknown,
    images?: string[],
    signal?: AbortSignal,
  ): Promise<ModelResult<T>>;
}
// The combined assessment keeps the fit and valuation instructions of the
// former separate stages and adds the single-call evidence rules.
const fitPrompt =
  "Complete the listing fit evaluation using full description and all photo-batch observations. Use built-in live web search for a targeted cross-check when an external fact could affect the match: model release date, CPU generation, official specifications, compatibility or support. Prefer manufacturer documentation and other primary sources; use up to ten search/open actions when needed to resolve the buying decision. Look up the exact model number and regional variant when provided; do not leave the chipset unknown just because the seller did not spell it out. For upgrades compare the candidate with the named baseline across CPU/GPU performance, battery, camera and support; use credible measured reviews/benchmarks in addition to official specifications. GHz, a newer release date or marketing alone do not establish better performance. Do not turn a request for an upgrade with no downgrade into better camera alone when performance may be worse. Distinguish model launch date from this particular unit's manufacture or purchase date. Evaluate the meaning specified in current criteria: a model-generation/introduction cutoff is about the exact model generation, not this unit's manufacture date; do not demand a serial-number manufacture date for that requirement. For a model-generation requirement, verify the exact generation's introduction date using external sources; a source document revision date or an arbitrary processor-family date alone is not proof of model introduction. Verify the exact variant; facts about the base model do not prove an individual used unit's RAM, upgrades or condition. Keep references as up to three concise German claims with direct source URLs actually consulted, or [] when no lookup was needed or yielded usable evidence. Label card facts from those sources as web. If research fails, continue with seller evidence and clearly marked inference or material uncertainty; never invent verified dates or sources. Do not research obvious irrelevant listings or repeat price research here. Trust the seller description for specifications and stated functionality unless concrete evidence contradicts it. Photos provide additional context, chiefly visible condition; missing photos alone do not downgrade the result. Only report unresolved requirements that materially change the buying decision, not generic inability to independently verify claims or test Linux. Return match, possible_match or no_match, German reasons and decision-relevant unresolved requirements. Populate card with natural, complete German statements. Aim well BELOW each maximum, never fill the limit, never append foreign-language fragments or cut a sentence. Use short established fact labels: CPU, RAM, SSD for laptops; Maße or Material for furniture. Never shorten words by cutting letters. Target title 35 characters, each fact label 6 characters, each fact value 20 characters, condition 45 characters, suitability 60 characters and each risk 45 characters. Good condition: Funktionsfähig; normale Gebrauchsspuren. Good suitability: Vier Kerne und 16 GB RAM für parallele Agenten. Do not mention absent photos in condition unless a specific buying-relevant condition truly remains unresolved. Do not repeat shipping in risks unless it conflicts with a requirement. Return: a short exact model title, three most useful facts for this product type (for laptops CPU, RAM, SSD; for furniture dimensions/material as relevant), condition combining description and concrete visible observations, one specific suitability reason, and at most two material risks. Label fact provenance correctly and use k. A. for missing key facts. Do not repeat budget compliance, the request wording, or boilerplate assurances. Keep all material exclusions in card.risks. Hard failures exclude. Missing evidence can support a possible_match for ordinary requirements and preferences. For EVERY currentCriteria.nonNegotiables item return exactly one requirementChecks entry with the identical requirement string, status met/failed/unknown, a concrete evidence explanation and relevant sources (URLs also included in references, or [] for seller/photo-only evidence). A met verdict requires positive evidence, not the absence of a contradiction. Explicit seller statements such as unused, used once, or used for one week count without independent physical verification unless contradicted; good condition, no major scratches, carefully treated, like_new and OVP alone do not establish new or <=one-week use. A research=true item requires actual web use and a sourced comparison before met. Attempt to resolve missing external facts with web searches BEFORE marking unknown; researchRetry means the prior attempt performed no web actions and you must now investigate. If the exact item cannot be identified, searches fail or meaningful tradeoffs remain, record unknown honestly. Unknown or failed nonNegotiables cannot qualify for recommendation; remaining preference uncertainty can still yield possible_match when all nonNegotiables are met. Do not demand proof of a preferred powerbutton sensor or original box as if mandatory; never call unavailable pictures reviewed. Preserve conditional requirements. Conflicting reliable photo evidence can override seller claims. Ordinary wear is acceptable ONLY absent a stricter owner condition requirement; broken/locked/parts-only fails unless allowed. Include only actually reviewed image IDs.";
const valuePrompt =
  "Assess value for the actual item variant, condition and accessories. Use live web search for current German retail and comparable used Kleinanzeigen/eBay offers if possible. Seek several useful comparable observations; limit research to six tool actions. Distinguish new asking, used asking, sold and historical prices; never invent sold access. Include direct evidence URLs and price/cost-basis context. If unavailable, give an educated estimate and set estimated=true; even an explicit bargain request can qualify by an estimated bargain. Unknown only if no meaningful estimate is possible. Fill comparison with a plausible low/high used-value range, basis used_asking, sold, estimate or none, and one natural, complete German note explaining the verdict. Aim for 40–55 characters, well below the 80-character maximum; never fill the limit, truncate a sentence or append foreign-language fragments. Example note: Fair für diese Ausstattung; Akku schwach. Never present an estimate as observed market evidence. Use nullable endpoints and basis none when no meaningful range is possible. Include a meaningful exact-model new price only in sources when useful. German rationale. Do not invent current prices, sources, exact variant or certainty. Shipping stays separate from an item-price cap. No tools other than web search.";
export const prompts: Record<Stage, string> = {
  fact_plan: factPlannerPrompt,
  interpret:
    "Interpret the owner buying request and amendments into current criteria. German summary and readable name. Preserve all hard constraints, conditional requirements and unrelated existing criteria. Populate nonNegotiables ONLY for requirements the owner explicitly makes mandatory (must, non-negotiable, hard exclusion, muss, auf keinen Fall), including exceptions. Phrase each item as a positive condition that must hold, e.g. Gerät muss neu ODER höchstens eine Woche benutzt sein. Keep permitted exceptions in that same item, consolidate duplicate clauses, and never write the ambiguous Neuware ist ein Ausschlusskriterium (which could wrongly exclude new devices). Ordinary preferences and generic defaults stay in requirements and do not become nonNegotiables. Return [] when none are explicit. Each nonNegotiable has requirement (specific German wording) and research=true when verifying it needs external model facts/comparisons (upgrade, compatibility, support), false for seller-specific facts that explicit listing/photo evidence can establish: installed RAM quantity or type, installed storage, condition, usage duration and accessories. A false research flag does NOT forbid web research when a missing fact can be resolved externally; it means a direct seller/photo statement does not require a redundant web citation. Model launch/generation dates and comparative upgrade claims require external research. Never use model specifications as proof of an individual unit's installed memory. Preserve nonNegotiables on unrelated edits; change or remove them only when the owner amends those requirements. Keep the general uncertainty-tolerant default for everything else. When editing, copy every unchanged criteria field verbatim; a rename or schedule change must not rephrase requirements or regenerate queries. Default Germany-wide: when no place is requested or the request says Deutschland/Germany/bundesweit, set location=null and radiusKm=null. Germany is the nationwide search scope, never a local place to resolve. Set nationwideShipping=true when the owner explicitly accepts nationwide shipping OR collection in a named area (Mit Versand oder Hamburg Umfeld, wenn kein Versand dann nur Hamburg, either Hamburg or shipping). In that case location=null and radiusKm=null: these fields filter ALL source results, so a pickup area here would wrongly exclude distant shippable listings. Preserve the pickup place and radius as a conditional requirement: shipping is available OR pickup is within the requested area. When no pickup radius was given, use the 5 km default only in that conditional requirement. State nationwide retrieval and the pickup alternative accurately in the summary. Set nationwideShipping=false for local-only requests, no explicit shipping alternative, or when a later amendment requires local pickup only. Merely mentioning that shipping costs are unrestricted does not expand an explicitly local search. On edits preserve this field unless the owner changes delivery/location requirements. A named place without an explicit radius defaults to radiusKm=5; keep an explicitly requested radius. State the effective area in the summary. Use the established 5 km default for an omitted radius; a clearly nationwide request needs no radius. If the requested place or scope itself has materially different plausible interpretations, ask instead of choosing one silently. Other defaults: no shipping restriction, working usable item with cosmetic wear allowed ONLY when the owner has not specified stricter condition, item-price budget excluding shipping, interval 15 minutes. Never invent a location ID. Ask a concise clarification for ANY unresolved ambiguity or contradiction that materially changes retrieval or acceptance, not just a predefined category. Examples include intended use, item type, condition wording, dimensions, age, pickup/shipping alternatives, and whether a budget includes shipping. Prefer a short question explaining the plausible alternatives. Do not silently turn an ambiguous preference into a hard exclusion or pick one meaning of an unclear requirement. Use established defaults for merely omitted optional details; do not interrogate an otherwise clear request. Check the original request, amendments and current criteria first, and never repeat a clarification already answered. An ambiguous device-age cutoff such as Baujahr 2023 needs clarification between MODEL GENERATION/introduction and this INDIVIDUAL UNIT's manufacture/purchase age; a model generation explicitly confirmed by the owner must be written as Modellgeneration/Markteinführung in the criteria and must not be reinterpreted as unit manufacture date. If no material clarification is required question is null. Build marketplace queries from short seller-facing item names and, when useful, one identifying specification: usually 1–3 words. Use separate alternative queries, not a sentence or a checklist of requirements. Keep intended use, operating-system suitability, minimum/maximum wording, condition and bargain judgments in criteria for downstream AI evaluation, not as mandatory search words. For a 16 GB laptop intended as a Linux AI-agent server, good queries are Laptop 16GB and Notebook 16GB; do not search Laptop 16GB RAM Linux Mini-Server AI Agents or Laptop mindestens 16 GB Arbeitsspeicher. Price and location use structured filters. Retrieval may be broader than the final match criteria; never relax those criteria. The input contains original verbatim request and amendments; use the latest criteria.",
  assess: [fitPrompt, valuePrompt, assessmentPrompt, evidencePrompt].join("\n"),
};
export class RemoteModel implements Model {
  constructor(
    private url: string,
    private secret: string,
  ) {}
  async call<T>(
    stage: Stage,
    input: unknown,
    images: string[] = [],
    signal?: AbortSignal,
  ): Promise<ModelResult<T>> {
    let response: Response;
    try {
      response = await fetch(this.url + "/evaluate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + this.secret,
        },
        body: JSON.stringify({ stage, input, images }),
        signal: AbortSignal.any([
          AbortSignal.timeout(stage === "assess" ? 250_000 : 130_000),
          ...(signal ? [signal] : []),
        ]),
      });
    } catch {
      throw new WorkError(signal?.aborted ? "canceled" : "runner_network");
    }
    // All users share the runner; a full runner is a short wait, not a failure.
    if (response.status === 429) throw new WorkError("runner_busy");
    if (!response.ok) throw new WorkError(`runner_http_${response.status}`);
    const body = JSON.parse(
      (await boundedBody(response, 2_000_000)).toString(),
    ) as ModelResult<unknown>;
    return {
      result: validate<T>(schemaFor(stage, input), body.result),
      usage: body.usage,
      webResearchActions:
        Number.isSafeInteger(body.webResearchActions) &&
        (body.webResearchActions ?? 0) >= 0
          ? body.webResearchActions
          : 0,
    };
  }
}
