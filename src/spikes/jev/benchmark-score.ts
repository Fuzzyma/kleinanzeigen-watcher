import { readFile, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { rules } from "./jev.ts";
import type { WatchInput, Answer } from "./jev.ts";
import type { Case, Label } from "./benchmark.ts";
export interface ScoredFact {
  key: string;
  watcherId: string;
  ruleId: string;
  hard: boolean;
  expected: Label["label"];
  answer?: Answer;
  deterministic: boolean;
}
export interface Thresholds {
  supported: number;
  missing: number;
  contradicted: number;
  abstainSoftContradictions?: boolean;
}
export function acceptAnswer(
  answer: Answer | undefined,
  hard: boolean,
  threshold: number | Thresholds,
): boolean {
  if (!answer || answer.abstain) return false;
  if (
    typeof threshold !== "number" &&
    threshold.abstainSoftContradictions &&
    !hard &&
    answer.choice === "contradicted"
  )
    return false;
  const minimum =
    typeof threshold === "number"
      ? threshold
      : threshold[answer.choice as "supported" | "missing" | "contradicted"];
  return (
    Math.min(answer.probabilities[answer.choice], answer.agreementScore ?? 1) >=
    minimum
  );
}
export function metrics(facts: ScoredFact[], threshold: number | Thresholds) {
  const modeled = facts.filter((f) => !f.deterministic);
  const confident = (f: ScoredFact) =>
    acceptAnswer(f.answer, f.hard, threshold);
  const resolved = modeled.filter(confident);
  const support = resolved.filter((f) => f.answer!.choice === "supported");
  const contradicted = resolved.filter(
    (f) => f.answer!.choice === "contradicted",
  );
  const falseRejections = new Set(
    facts
      .filter(
        (f) =>
          f.hard &&
          confident(f) &&
          f.answer?.choice === "contradicted" &&
          f.expected !== "contradicted",
      )
      .map((f) => f.key),
  );
  const falseSupport = support.filter((f) => f.expected !== "supported");
  const correct = resolved.filter((f) => f.answer!.choice === f.expected);
  return {
    threshold,
    allFactAccuracy:
      facts.filter((f) => f.answer?.choice === f.expected).length /
      facts.length,
    facts: facts.length,
    modeledFacts: modeled.length,
    deterministicFacts: facts.length - modeled.length,
    rawAccuracy:
      modeled.filter((f) => f.answer?.choice === f.expected).length /
      modeled.length,
    coverage: resolved.length / modeled.length,
    selectiveAccuracy: resolved.length
      ? correct.length / resolved.length
      : null,
    supportedPrecision: support.length
      ? (support.length - falseSupport.length) / support.length
      : null,
    supportedRecall:
      modeled.filter(
        (f) =>
          f.expected === "supported" &&
          confident(f) &&
          f.answer?.choice === "supported",
      ).length /
      Math.max(1, modeled.filter((f) => f.expected === "supported").length),
    contradictedPrecision: contradicted.length
      ? contradicted.filter((f) => f.expected === "contradicted").length /
        contradicted.length
      : null,
    falseSupportedFacts: falseSupport.length,
    falseRejectedListings: falseRejections.size,
    acceptedHardContradictions: facts.filter(
      (f) => f.hard && confident(f) && f.answer?.choice === "contradicted",
    ).length,
    expectedHardContradictions: facts.filter(
      (f) => f.hard && f.expected === "contradicted",
    ).length,
    confidentFacts: resolved.length,
    missingRecall:
      modeled.filter(
        (f) =>
          f.expected === "missing" &&
          confident(f) &&
          f.answer?.choice === "missing",
      ).length /
      Math.max(1, modeled.filter((f) => f.expected === "missing").length),
  };
}
const read = async (p: string) => JSON.parse(await readFile(p, "utf8"));
async function score(dir: string, split: string, variant: string) {
  const data: { watchers: Record<string, WatchInput>; cases: Case[] } =
    await read(join(dir, split + ".json"));
  const names = await readdir(dir);
  const judges: Record<string, Map<string, Label>> = {
    a: new Map(),
    b: new Map(),
  };
  for (const judge of ["a", "b"])
    for (const name of names.filter(
      (n) => n.startsWith(`labels-${split}-${judge}-`) && n.endsWith(".json"),
    )) {
      const batch = await read(join(dir, name));
      for (const c of batch.cases)
        for (const l of c.labels) judges[judge].set(c.key + ":" + l.ruleId, l);
    }
  const reference: Record<string, Label> = await read(
    join(dir, `reference-${split}.json`),
  ).catch(() => ({}));
  const adjudicated: Record<string, Label> = await read(
    join(dir, `adjudicated-${split}.json`),
  ).catch(() => ({}));
  const evaluations = new Map();
  for (const name of names.filter(
    (n) => n.startsWith(`eval-${split}-${variant}-`) && n.endsWith(".json"),
  )) {
    const r = await read(join(dir, name));
    evaluations.set(r.key, r);
  }
  const facts: ScoredFact[] = [],
    disagreements: unknown[] = [],
    errors: unknown[] = [];
  for (const c of data.cases)
    for (const rule of rules(data.watchers[c.watcherId])) {
      const key = c.key + ":" + rule.id,
        a = judges.a.get(key),
        b = judges.b.get(key);
      if (!a || !b) {
        disagreements.push({
          key,
          caseKey: c.key,
          watcherId: c.watcherId,
          rule,
          ...(a ? { a } : {}),
          ...(b ? { b } : {}),
          reason: "unlabeled",
        });
        continue;
      }
      const label =
        reference[key] ?? (a.label === b.label ? a : adjudicated[key]);
      if (!label) {
        disagreements.push({
          key,
          caseKey: c.key,
          watcherId: c.watcherId,
          rule,
          a,
          b,
        });
        continue;
      }
      const evaluation = evaluations.get(c.key),
        known = evaluation?.known?.[rule.id],
        answer = known ?? evaluation?.answers?.[rule.id];
      const fact = {
        key: c.key,
        watcherId: c.watcherId,
        ruleId: rule.id,
        hard: rule.hard,
        expected: label.label,
        answer,
        deterministic: !!known,
      };
      facts.push(fact);
      if (answer?.choice !== label.label)
        errors.push({
          ...fact,
          requirement: rule.requirement,
          evidence: label.evidence,
          reason: label.reason,
        });
    }
  const resolvedEvaluations = [...evaluations.values()].filter((r) => r.usage);
  const frozen =
    split === "holdout" ? await read(join(dir, "freeze.json")) : null;
  const grid =
    split === "holdout"
      ? []
      : [0.6, 0.7, 0.8, 0.85, 0.9, 0.95].flatMap((supported) =>
          [0.8, 0.9, 0.95, 0.98, 0.99].flatMap((missing) =>
            [0.9, 0.95, 0.98, 0.99].map((contradicted) =>
              metrics(facts, { supported, missing, contradicted }),
            ),
          ),
        );
  const calibrated = grid.flatMap((m) => [
    m,
    metrics(facts, {
      ...(m.threshold as Thresholds),
      abstainSoftContradictions: true,
    }),
  ]);
  const candidates = calibrated
    .filter(
      (m) =>
        (m.selectiveAccuracy ?? 0) >= 0.95 &&
        (m.supportedPrecision ?? 0) >= 0.97 &&
        m.coverage >= 0.6 &&
        m.supportedRecall >= 0.7 &&
        m.falseRejectedListings === 0,
    )
    .sort((a, b) => b.coverage - a.coverage);
  const report = {
    split,
    variant,
    passingCandidates: candidates.slice(0, 10),
    conservativeCandidates: candidates
      .filter(
        (m) =>
          (m.selectiveAccuracy ?? 0) >= 0.97 &&
          (m.supportedPrecision ?? 0) >= 0.99,
      )
      .slice(0, 10),
    frozenMetrics: frozen ? metrics(facts, frozen.threshold) : undefined,
    cases: data.cases.length,
    labeledFacts: facts.length,
    unresolvedLabels: disagreements.length,
    failedOrAbsentCalls: data.cases.length - resolvedEvaluations.length,
    thresholds: (split === "holdout"
      ? []
      : [0.5, 0.6, 0.7, 0.8, 0.85, 0.9, 0.95, 0.98, 0.99]
    ).map((t) => metrics(facts, t)),
    byWatcher: Object.fromEntries(
      Object.keys(data.watchers).map((id) => [
        id,
        metrics(
          facts.filter((f) => f.watcherId === id),
          frozen?.threshold ?? 0.9,
        ),
      ]),
    ),
    tokens: resolvedEvaluations.reduce((n, r) => n + r.usage.input_tokens, 0),
    costUsd: resolvedEvaluations.reduce((n, r) => n + r.costUsd, 0),
    medianLatencyMs: resolvedEvaluations
      .map((r) => r.latencyMs)
      .sort((a, b) => a - b)[Math.floor(resolvedEvaluations.length / 2)],
    errors,
  };
  await writeFile(
    join(dir, `score-${split}-${variant}.json`),
    JSON.stringify(report, null, 2) + "\n",
    { mode: 0o600 },
  );
  await writeFile(
    join(dir, `disagreements-${split}.json`),
    JSON.stringify(disagreements, null, 2) + "\n",
    { mode: 0o600 },
  );
  console.log(JSON.stringify({ ...report, errors: errors.length }, null, 2));
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [dir = "state/jev-benchmark", split = "dev", variant = "baseline"] =
    process.argv.slice(2);
  score(dir, split, variant).catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
}
