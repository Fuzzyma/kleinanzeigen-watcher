// Replay the frozen benchmark candidate; never sends alerts or accepts a purchase.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { secret } from "../../config.ts";
import type { Listing } from "../../domain.ts";
import { rules, JevClient } from "./jev.ts";
import type { WatchInput, Answer } from "./jev.ts";
import {
  hash,
  benchmarkRequest,
  benchmarkKnown,
  combineProbes,
  combineConsensus,
  implementationHash,
} from "./benchmark.ts";
import type { RubricPlan } from "./benchmark.ts";
import { acceptAnswer, metrics } from "./benchmark-score.ts";
import type { Thresholds } from "./benchmark-score.ts";
export function candidateRoutes(
  w: WatchInput,
  plan: RubricPlan,
  answers: Record<string, Answer>,
  known: Record<string, Answer>,
  threshold: Thresholds,
) {
  const classified = rules(w).map((rule) => {
    const answer = known[rule.id] ?? answers[rule.id];
    return {
      ...rule,
      rawChoice: answer?.choice ?? "missing",
      verdict: acceptAnswer(answer, rule.hard, threshold)
        ? answer.choice
        : "defer",
      probabilities: answer?.probabilities,
      source: known[rule.id] ? "code" : "jev",
    };
  });
  const tasks = plan.checks
    .filter(
      (c) =>
        c.missingAction === "web" &&
        classified.some(
          (r) => r.id === c.ruleId && ["missing", "defer"].includes(r.verdict),
        ),
    )
    .map((c) => c.researchTask);
  return {
    suggestion: classified.some((r) => r.hard && r.verdict === "contradicted")
      ? "reject_candidate"
      : "continue_to_existing_fit",
    facts: classified,
    researchBrief: {
      tasks: [...new Set(tasks)],
      instruction:
        "Resolve all external facts together in one Luna invocation. Keep the original criteria and mandatory-evidence gates. Do not infer individual-unit state from model-family specifications.",
    },
    sellerQuestions: classified
      .filter(
        (r) =>
          ["missing", "defer"].includes(r.verdict) &&
          plan.checks.find((c) => c.ruleId === r.id)?.missingAction ===
            "seller",
      )
      .map((r) => r.requirement),
  };
}
const read = async (p: string) => JSON.parse(await readFile(p, "utf8"));
async function main() {
  const [dir, watcherId, listingsPath, flag] = process.argv.slice(2);
  if (!dir || !watcherId || !listingsPath || (flag && flag !== "--live"))
    throw new Error(
      "Usage: benchmark:jev:replay <benchmark-dir> <watcher-id> <listings.json> [--live]",
    );
  const frozen = await read(join(dir, "freeze.json")),
    data = await read(join(dir, "dev.json"));
  if (
    frozen.implementationHash !== implementationHash() ||
    (frozen.metricsHash &&
      frozen.metricsHash !==
        hash([metrics.toString(), acceptAnswer.toString()]))
  )
    throw new Error("Frozen classifier code changed; run a new benchmark");
  const w: WatchInput = data.watchers[watcherId];
  if (!w) throw new Error("Unknown snapshot watcher");
  const saved = await read(
    join(dir, `plan-${frozen.variant}-${watcherId}.json`),
  );
  if (hash(saved) !== frozen.plans[watcherId] || hash(w) !== saved.watchHash)
    throw new Error("Frozen plan or watcher changed");
  const listings: Listing[] = await read(listingsPath);
  if (!Array.isArray(listings) || listings.length > 100)
    throw new Error("Supply at most 100 listings");
  const client =
    flag === "--live" ? new JevClient(secret("TYPESAFE_API_KEY")) : undefined;
  for (const listing of listings) {
    const c = {
      key: watcherId + ":" + listing.id,
      watcherId,
      listing,
      contentHash: hash(listing),
      detailLoaded: true,
      historicalOutcome: "unused",
      historicalAccepted: false,
    };
    const request = benchmarkRequest(saved.plan, c, w, frozen.variant);
    if (!client) {
      console.log(
        JSON.stringify({
          listingId: listing.id,
          request,
          thresholds: frozen.threshold,
        }),
      );
      continue;
    }
    try {
      const result = await client.evaluate(request),
        answers =
          frozen.variant === "consensus"
            ? combineConsensus(result.answers, saved.plan)
            : frozen.variant === "probes"
              ? combineProbes(result.answers)
              : result.answers;
      console.log(
        JSON.stringify({
          listingId: listing.id,
          ...result,
          routing: candidateRoutes(
            w,
            saved.plan,
            answers,
            benchmarkKnown(w, saved.plan, c, frozen.variant),
            frozen.threshold,
          ),
        }),
      );
    } catch {
      console.log(
        JSON.stringify({
          listingId: listing.id,
          fallback: "luna",
          error: "jev_failed",
        }),
      );
      process.exitCode = 1;
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
