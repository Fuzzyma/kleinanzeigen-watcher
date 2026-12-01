import type { Listing, Criteria } from "../../domain.ts";
import type { FactPlan } from "../../facts.ts";
import { factQuestions } from "./fact-questions.ts";
import type { Evaluation, Answer } from "./jev.ts";
import { resolveCapacity } from "./capacity.ts";
export const EARLY_REJECTION_VERSION = 1;
// Provisional pilot threshold. Confidence is not an accuracy guarantee.
const certain = (a: Answer | undefined) =>
  !!a &&
  !a.abstain &&
  a.confidence >= 0.98 &&
  a.probabilities[a.choice] >= 0.98;
export interface EarlyRejection {
  kind: "wrong_item" | "installed_ram";
  factId: string;
  choice: string;
  reason: string;
  requirement?: string;
}
export function ramMinimum(requirement: string): number | null {
  if (
    /\b(?:oder|or|wenn|if|unless|außer|except|optional|maximal|maximum)\b|[<>]|\b(?:SSD|DDR\d?|TB)\b/i.test(
      requirement,
    )
  )
    return null;
  const m = requirement.match(
    /(?:mindestens|minimum|at least)\s*(\d+)\s*(?:GB|GiB)\s*(?:installierte[rmns]?\s+)?(?:RAM|Arbeitsspeicher)/i,
  );
  if (!m || (requirement.match(/\d+/g) ?? []).length !== 1) return null;
  return Number(m[1]);
}
export function earlyRejection(
  plan: FactPlan | null,
  listing: Listing,
  criteria: Criteria,
  evaluation: Evaluation | null,
): EarlyRejection | null {
  if (!plan || !evaluation) return null;
  const category = plan.plan.facts.find(
    (f) => f.itemCategory && f.ruleIds.includes("item"),
  );
  if (!category) return null; // Legacy/unannotated plans cannot authorize rejection.
  const identity = evaluation.answers[category.id];
  if (!certain(identity)) return null;
  const relation = category.options.find(
    (o) => o.id === identity.choice,
  )?.itemRelation;
  if (["missing", "conflicting"].includes(identity.choice)) return null;
  if (relation === "wrong_item")
    return {
      kind: "wrong_item",
      factId: category.id,
      choice: identity.choice,
      reason: `Angebotene Artikelart passt nicht zur Suche: ${category.options.find((o) => o.id === identity.choice)!.description}`,
    };
  if (relation !== "requested_item") return null;
  const questions = factQuestions(plan, listing);
  for (const [i, rule] of (criteria.nonNegotiables ?? []).entries()) {
    const minimum = ramMinimum(rule.requirement);
    if (minimum === null) continue;
    for (const fact of plan.plan.facts) {
      if (
        !fact.ruleIds.includes(`mandatory_${i}`) ||
        fact.ramCapacity?.minimumGb !== minimum
      )
        continue;
      const answer = evaluation.answers[fact.id],
        extraction = questions.extractions[fact.id];
      if (!certain(answer) || !extraction) continue;
      const capacity = resolveCapacity(answer, extraction, minimum, 0.98);
      if (capacity.status !== "below_minimum") continue;
      return {
        kind: "installed_ram",
        factId: fact.id,
        choice: answer.choice,
        requirement: rule.requirement,
        reason: `Angegeben sind ${capacity.gb} GB installierter RAM; erforderlich sind mindestens ${minimum} GB.`,
      };
    }
  }
  return null;
}
