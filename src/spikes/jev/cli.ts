// EXPERIMENT. Reads explicit snapshots only; no live DB writes or Telegram access.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { executeTask } from "../../runner.ts";
import { secret } from "../../config.ts";
import type { Listing } from "../../domain.ts";
import {
  checkedPlan,
  fingerprint,
  loadPlan,
  rules,
  plannerPrompt,
  planSchema,
  requestFor,
  route,
  JevClient,
  VERSION,
} from "./jev.ts";
import type { WatchInput, SavedPlan } from "./jev.ts";

const json = async (path: string) => JSON.parse(await readFile(path, "utf8"));
async function save(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
}
async function main() {
  const [command, watchPath, planPath, listingsPath, ...flags] =
    process.argv.slice(2);
  if (
    !["plan", "evaluate"].includes(command) ||
    !watchPath ||
    !planPath ||
    (command === "evaluate" && !listingsPath) ||
    flags.some((f) => f !== "--live")
  ) {
    console.log(
      "npm run spike:jev -- plan <watch.json> <plan.json>\nnpm run spike:jev -- evaluate <watch.json> <plan.json> <listings.json> [--live]\nDefault: print Jev request payloads only. --live calls Jev. Replay only: never changes alerts.",
    );
    process.exitCode = 1;
    return;
  }
  const raw = await json(watchPath);
  const watch: WatchInput = {
    original: raw.original,
    amendments: raw.amendments,
    criteria: raw.criteria,
  };
  if (command === "plan") {
    try {
      const cached: SavedPlan = await json(planPath);
      loadPlan(cached, watch);
      console.log(
        JSON.stringify({
          cached: true,
          fingerprint: cached.fingerprint,
          plan: planPath,
        }),
      );
      return;
    } catch (e) {
      // Missing or stale plans are regenerated; file/read errors other than ENOENT surface.
      if (e && typeof e === "object" && "code" in e && e.code !== "ENOENT")
        throw e;
    }
    const result = await executeTask(
      { schema: planSchema, prompt: plannerPrompt, research: false },
      { owner: watch, rules: rules(watch) },
      [],
      AbortSignal.timeout(130_000),
    );
    const plan = checkedPlan(result.result, watch);
    await save(planPath, {
      version: VERSION,
      fingerprint: fingerprint(watch),
      plan,
      plannerUsage: result.usage,
    });
    console.log(
      JSON.stringify({
        cached: false,
        fingerprint: fingerprint(watch),
        plan: planPath,
        questions: plan.checks.length + 1,
      }),
    );
    return;
  }
  const plan = loadPlan(await json(planPath), watch);
  const listings: Listing[] = await json(listingsPath);
  if (!Array.isArray(listings) || listings.length > 100)
    throw new Error("Supply an array of at most 100 listings per spike batch");
  const client = flags.includes("--live")
    ? new JevClient(secret("TYPESAFE_API_KEY"))
    : undefined;
  let inputTokens = 0,
    outputTokens = 0,
    failures = 0;
  for (const listing of listings) {
    const request = requestFor(plan, listing, watch);
    if (!client) {
      console.log(JSON.stringify({ listingId: listing.id, request }));
      continue;
    }
    try {
      const result = await client.evaluate(request);
      inputTokens += result.usage.input_tokens;
      outputTokens += result.usage.output_tokens;
      const routing = route(watch, plan, result, listing);
      // Deterministic item-price check; unknown currency/cost and total budgets stay with Luna.
      const overItemBudget =
        !watch.criteria.totalBudget &&
        watch.criteria.maxPrice !== null &&
        listing.currency === "EUR" &&
        listing.price !== null &&
        listing.price > watch.criteria.maxPrice;
      console.log(
        JSON.stringify({
          listingId: listing.id,
          ...result,
          routing,
          overItemBudget,
        }),
      );
    } catch {
      failures++;
      // Provider bodies/errors can contain secrets or seller data; never echo them.
      console.log(
        JSON.stringify({
          listingId: listing.id,
          fallback: "luna",
          error: "spike_evaluation_failed",
          note: "No rejection. Inspect API access or rerun through the existing Luna workflow.",
        }),
      );
    }
  }
  if (client)
    console.log(
      JSON.stringify({
        summary: true,
        listings: listings.length,
        failures,
        inputTokens,
        outputTokens,
        estimatedCostUsd: (inputTokens * 0.042) / 1_000_000,
      }),
    );
  if (failures) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(() => {
    console.error(
      "Jev spike failed. Check input files, plan freshness, API-key configuration and Luna access.",
    );
    process.exitCode = 1;
  });
