import { checkedFactPlan, rules, planFingerprint } from "./facts.ts";
import type { FactPlan, WatchInput } from "./facts.ts";
import { finalizeAssessment, generationRule } from "./assessment.ts";
import type { AssessmentWire } from "./assessment.ts";
import { meetsNonNegotiables, WorkError } from "./domain.ts";
import type { Entry, Run } from "./domain.ts";
import type { Store } from "./store.ts";
import type { Source } from "./source.ts";
import type { Stage } from "./model.ts";
import { pickupDistance } from "./location.ts";
import type { LocationArea } from "./location.ts";

type Call = <T>(
  stage: Stage,
  input: unknown,
  signal: AbortSignal,
  images?: string[],
) => Promise<T>;
export class ListingAssessor {
  private compiling = new Map<string, Promise<FactPlan>>();
  constructor(
    private store: Store,
    private source: Source,
    private call: Call,
  ) {}
  async plan(watch: WatchInput, signal: AbortSignal): Promise<FactPlan | null> {
    const key = planFingerprint(watch);
    const saved = this.store.get<FactPlan>("fact-plans", key);
    if (saved) return checkedFactPlan(saved, watch);
    const failed = this.store.get<{ until: number }>("fact-plan-failures", key);
    if (failed && failed.until > this.store.now()) return null;
    let pending = this.compiling.get(key);
    if (!pending) {
      pending = (async () => {
        const raw = await this.call<unknown>(
          "fact_plan",
          {
            original: watch.original,
            amendments: watch.amendments,
            currentCriteria: watch.criteria,
            rules: rules(watch),
          },
          signal,
        );
        const plan = checkedFactPlan(raw, watch);
        signal.throwIfAborted();
        this.store.put("fact-plans", key, plan);
        return plan;
      })();
      this.compiling.set(key, pending);
    }
    try {
      return await pending;
    } catch (error) {
      signal.throwIfAborted();
      // A busy runner says nothing about the plan; the job retries shortly.
      if (error instanceof WorkError && error.code === "runner_busy")
        throw error;
      this.store.put("fact-plan-failures", key, {
        reason: error instanceof Error ? error.message : "plan_failed",
        until: this.store.now() + 5 * 60_000,
      });
      return null;
    } finally {
      if (this.compiling.get(key) === pending) this.compiling.delete(key);
    }
  }
  private async area(
    name: string,
    signal: AbortSignal,
  ): Promise<LocationArea | undefined> {
    const saved = this.store.get<{ at: number; area?: LocationArea }>(
      "source-areas",
      name,
    );
    if (saved && saved.at + 86400_000 > this.store.now()) return saved.area;
    try {
      const options = await this.source.locations(name, signal);
      const area =
        options.length === 1 && !options[0].requiresConfirmation
          ? options[0].area
          : undefined;
      this.store.put("source-areas", name, { at: this.store.now(), area });
      return area;
    } catch {
      signal.throwIfAborted();
      return undefined;
    }
  }
  private async delivery(
    run: Run,
    plan: FactPlan | null,
    entry: Entry,
    signal: AbortSignal,
  ) {
    const fallback = run.criteria.location
      ? {
          place: run.criteria.location,
          radiusKm: run.criteria.radiusKm ?? 5,
          shippingAlternative: false,
        }
      : null;
    const rule = plan?.pickup ?? fallback;
    const shipping =
      /^(?:Versand möglich|Versand angeboten|Versand \+\d)/i.test(
        entry.listing.shipping,
      );
    if (
      (rule?.shippingAlternative ||
        (!rule && run.criteria.nationwideShipping)) &&
      shipping
    )
      return {
        status: "satisfied",
        reason: "Shipping satisfies pickup alternative",
      };
    if (!rule)
      return {
        status: run.criteria.nationwideShipping ? "unresolved" : "not_required",
        reason: "No resolved pickup restriction",
      };
    const origin = await this.area(rule.place, signal);
    const destination =
      entry.listing.locationArea ??
      (await this.area(entry.listing.location, signal));
    const distance = pickupDistance(origin, destination, rule.radiusKm);
    return {
      status:
        distance.status === "within"
          ? "satisfied"
          : distance.status === "outside"
            ? "failed"
            : "unresolved",
      rule,
      origin,
      destination,
      distance,
    };
  }
  async evaluate(run: Run, entry: Entry, signal: AbortSignal) {
    const started = performance.now(),
      startedAt = this.store.now();
    let planWaitMs = 0;
    const timing = (route: string) => ({
      startedAt,
      route,
      elapsedMs: Math.round(performance.now() - started),
      planWaitMs: Math.round(planWaitMs),
      processingMs: Math.max(
        0,
        Math.round(performance.now() - started - planWaitMs),
      ),
    });
    if (!entry.detailLoaded) {
      entry.listing = await this.source.detail(entry.listing.id, signal);
      signal.throwIfAborted();
      entry.detailLoaded = true;
      this.store.put("entries", entry.id, entry);
    }
    if (
      entry.listing.currency !== "EUR" ||
      (entry.listing.price !== null &&
        run.criteria.maxPrice !== null &&
        entry.listing.price > run.criteria.maxPrice)
    ) {
      entry.fit = {
        outcome: "no_match",
        reasons: ["Preis/Währung erfüllt die Vorgabe nicht."],
        uncertainties: [],
        reviewed: [],
      };
      entry.accepted = false;
      entry.stage = "done";
      entry.evaluatedAt = this.store.now();
      this.store.put("assessment-audits", entry.id, {
        version: 2,
        timing: timing("price"),
      });
      this.store.put("entries", entry.id, entry);
      return;
    }
    const watch: WatchInput = {
      original: run.original,
      amendments: run.amendments,
      criteria: run.criteria,
    };
    const needsPlan = !this.store.get("fact-plans", planFingerprint(watch));
    const planStarted = performance.now();
    const plan = await this.plan(watch, signal);
    if (needsPlan) planWaitMs = performance.now() - planStarted;
    signal.throwIfAborted();
    const delivery = await this.delivery(run, plan, entry, signal);
    const imageIds: string[] = [],
      images: string[] = [],
      missing: string[] = [];
    // Bound one assessment's image payload. Images beyond this are explicitly omitted.
    let bytes = 0;
    for (const url of entry.listing.images.slice(0, 12)) {
      try {
        const image = await this.source.image(url, signal);
        if (bytes + image.length > 20_000_000) {
          missing.push(url);
          continue;
        }
        bytes += image.length;
        imageIds.push(url);
        images.push(image);
      } catch {
        signal.throwIfAborted();
        missing.push(url);
      }
    }
    missing.push(...entry.listing.images.slice(12));
    const input = {
      original: run.original,
      amendments: run.amendments,
      currentCriteria: run.criteria,
      observedAt: new Date(this.store.now()).toISOString(),
      listing: entry.listing,
      imageIds,
      observations: [],
      unavailablePhotos: missing,
      factTasks:
        plan?.plan.facts.map(
          ({ question, ruleIds, missingAction, followup }) => ({
            question,
            ruleIds,
            missingAction,
            followup,
          }),
        ) ?? [],
      deferredTasks: plan?.plan.deferred ?? [],
      photoTasks: plan?.plan.photoTasks ?? [],
      deliveryAssessment: delivery,
      modelGenerationRule: generationRule(run.criteria) ?? null,
      mandatoryCheckKeys: Object.fromEntries(
        (run.criteria.nonNegotiables ?? []).map((r, i) => [
          `r${i}`,
          r.requirement,
        ]),
      ),
    };
    const response = await this.call<
      AssessmentWire & { researchActions: number }
    >("assess", input, signal, images);
    const result = finalizeAssessment(
      response,
      input,
      response.researchActions,
    );
    signal.throwIfAborted();
    entry.fit = result.fit;
    entry.value = result.value ?? undefined;
    entry.missing = [
      ...new Set([
        ...missing,
        ...imageIds.filter((id) => !result.fit.reviewed.includes(id)),
      ]),
    ];
    entry.accepted =
      ["satisfied", "not_required"].includes(delivery.status) &&
      result.fit.outcome !== "no_match" &&
      meetsNonNegotiables(run.criteria, result.fit) &&
      (!run.criteria.bargain || result.value?.rating === "bargain");
    entry.stage = "done";
    entry.evaluatedAt = this.store.now();
    this.store.transaction(() => {
      this.store.put("assessment-audits", entry.id, {
        version: 2,
        timing: timing("luna"),
        planFingerprint: planFingerprint(watch),
        delivery,
        audit: result.audit,
        wire: response,
      });
      this.store.put("entries", entry.id, entry);
    });
  }
}
