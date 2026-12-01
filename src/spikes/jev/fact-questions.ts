import type { Listing } from "../../domain.ts";
import type { FactPlan } from "../../facts.ts";
import { capacityQuestion } from "./capacity.ts";
import { MODEL, requestFor } from "./jev.ts";

export function factQuestions(spec: FactPlan, listing: Listing) {
  const facts = structuredClone(spec.plan.facts);
  const extractions: Record<
    string,
    ReturnType<typeof capacityQuestion> & { minimumGb: number | null }
  > = {};
  for (const f of facts) {
    if (!f.ramCapacity) continue;
    const e = f.ramCapacity;
    const x = capacityQuestion(listing);
    f.question = x.question.instructions;
    f.options = Object.entries(x.question.criteria).map(
      ([id, description]) => ({ id, description }),
    );
    extractions[f.id] = { ...x, minimumGb: e.minimumGb };
  }
  const request: ReturnType<typeof requestFor> = {
    model: MODEL,
    state: requestFor({ checks: [], photoQuestion: "unused" }, listing).state,
    questions: Object.fromEntries(
      facts.map((f) => [
        f.id,
        {
          type: "choice" as const,
          instructions: f.question,
          criteria: Object.fromEntries(
            f.options.map((o) => [o.id, o.description]),
          ),
        },
      ]),
    ),
  };
  return { facts, extractions, request };
}
