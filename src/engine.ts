import { ListingAssessor } from "./listing-assessor.ts";
import { Store } from "./store.ts";
import type { Job, RunView } from "./store.ts";
import type { Source } from "./source.ts";
import type { Model, Stage } from "./model.ts";
import type { Messenger } from "./telegram.ts";
import { TelegramError } from "./telegram.ts";
import { caption } from "./presentation.ts";
import { DAY, clip, id, WorkError, meetsNonNegotiables } from "./domain.ts";
import type {
  Action,
  Button,
  Criteria,
  Delivery,
  Entry,
  Fit,
  Interaction,
  Message,
  Run,
  Watcher,
} from "./domain.ts";

export class Engine {
  readonly assessor: ListingAssessor;
  readonly running = new Map<string, AbortController>();
  constructor(
    public store: Store,
    public source: Source,
    public model: Model,
    public messenger: Messenger,
    public limit = 30000,
    public concurrency = 10,
  ) {
    this.assessor = new ListingAssessor(store, source, this.call.bind(this));
  }
  button(
    text: string,
    action: Action,
    expires = this.store.now() + DAY,
    oneShot = false,
  ): Button {
    const key = id();
    this.store.put("interactions", key, {
      id: key,
      action,
      expires,
      oneShot,
      used: false,
    } satisfies Interaction);
    return { text, callback_data: key };
  }
  notify(key: string, message: Message, extra: Partial<Delivery> = {}) {
    if (this.store.get("outbox", key)) return;
    this.store.put("outbox", key, {
      id: key,
      message,
      status: "pending",
      attempts: 0,
      available: this.store.now(),
      created: this.store.now(),
      contributors: [],
      ...extra,
    } satisfies Delivery);
  }
  startRun(
    w: Watcher | undefined,
    kind: Run["kind"],
    criteria?: Criteria,
    original = "",
    amendments: string[] = [],
    locationId?: string,
  ): Run {
    const now = this.store.now();
    const c = w?.criteria ?? criteria!;
    const run: Run = {
      id: id(),
      kind,
      watcherId: w?.id,
      revision: w?.revision ?? 1,
      original: w?.original ?? original,
      amendments: w?.amendments ?? amendments,
      criteria: c,
      locationId: w?.locationId ?? locationId,
      queries: c.queries.map((term) => ({
        term,
        next: null,
        started: false,
        done: false,
        visited: [],
      })),
      status: "running",
      created: now,
      expires: now + 90 * DAY,
      boundary:
        kind === "catchup"
          ? (w?.pausedAt ?? w?.boundary ?? now)
          : (w?.boundary ?? now),
      checked: 0,
      introduced: 0,
      notified: false,
      lastProgress: now,
    };
    this.store.put("runs", run.id, run);
    run.queries.forEach((_, qi) => this.enqueueScan(run, qi));
    return run;
  }
  private enqueueScan(run: Run, qi: number) {
    const query = run.queries[qi];
    this.store.enqueue(
      `scan:${run.id}:${qi}:${query.generation ?? "0"}:${query.visited.length}`,
      "scan",
      { runId: run.id, queryIndex: qi },
      run.id,
    );
  }
  createWatcher(
    original: string,
    amendments: string[],
    criteria: Criteria,
    locationId?: string,
  ): Watcher {
    return this.store.transaction(() => {
      const now = this.store.now();
      const w: Watcher = {
        id: id().slice(0, 6),
        original,
        amendments,
        criteria,
        revision: 1,
        active: true,
        created: now,
        boundary: now,
        next: now + criteria.intervalMinutes * 60_000,
        locationId,
      };
      this.store.put("watchers", w.id, w);
      this.startRun(w, "initial");
      return w;
    });
  }
  stopRun(run: Run) {
    run.status = "canceled";
    this.store.put("runs", run.id, run);
    this.store.cancelJobs(run.id);
    for (const [key, abort] of this.running)
      if (key.startsWith(run.id + ":")) abort.abort();
  }
  removeSupersededRuns(w: Watcher) {
    return this.store.transaction(() => {
      const obsolete = this.store.obsoleteRuns(w);
      for (const run of obsolete) {
        for (const [key, abort] of this.running)
          if (key.startsWith(run.id + ":")) abort.abort();
        this.store.removeRun(run);
      }
      return obsolete.length;
    });
  }
  change(w: Watcher, verb: string) {
    if (verb === "resume") {
      w.active = true;
      this.store.put("watchers", w.id, w);
      const catchup = this.startRun(w, "catchup");
      // Preserve eligible work discovered before the pause, without promoting
      // the original baseline into new results. Reuse completed checkpoints.
      for (const entry of this.store.catchupEntries(w, catchup.id)) {
        const entryId = catchup.id + ":" + entry.listing.id;
        if (this.store.get("entries", entryId)) continue;
        const copy: Entry = {
          ...entry,
          id: entryId,
          runId: catchup.id,
          accepted: false,
          stage: "pending",
        };
        if (entry.evaluatedAt && entry.evaluatedAt + DAY < this.store.now()) {
          copy.detailLoaded = false;
          copy.missing = [];
        }
        this.store.put("entries", entryId, copy);
        this.store.enqueue(
          "eval:" + entryId,
          "evaluate",
          { entryId },
          catchup.id,
        );
        catchup.checked++;
      }
      this.store.put("runs", catchup.id, catchup);
      return;
    }
    for (const run of this.store.unfinishedRunsForWatcher(w.id))
      this.stopRun(run);
    if (verb === "remove") this.store.delete("watchers", w.id);
    else {
      w.active = false;
      w.pausedAt = this.store.now();
      this.store.put("watchers", w.id, w);
    }
    for (const delivery of this.store.deliveries([
      "pending",
      "failed",
      "uncertain",
    ])) {
      if (
        (!delivery.intent && !delivery.collection) ||
        ["sent", "sending", "withdrawn"].includes(delivery.status)
      )
        continue;
      if (
        delivery.contributors.some((c) => {
          const r = this.store.get<Run>("runs", c.runId);
          return !!r && this.store.active(r);
        })
      )
        continue;
      delivery.status = "withdrawn";
      this.store.put("outbox", delivery.id, delivery);
    }
  }
  resume(run: Run) {
    if (run.expires <= this.store.now()) return;
    if (run.watcherId) {
      const w = this.store.get<Watcher>("watchers", run.watcherId);
      if (!w?.active || w.revision !== run.revision) return;
    }
    for (const [qi, q] of run.queries.entries())
      if (q.limited) {
        q.generation = id();
        q.limited = false;
        q.done = false;
        q.next = null;
        q.visited = [];
        q.seen = [];
        this.store.enqueue(
          "rescan:" + run.id + ":" + id(),
          "scan",
          { runId: run.id, queryIndex: qi },
          run.id,
        );
      }
    run.status = "running";
    run.notified = false;
    this.store.put("runs", run.id, run);
    this.store.resumeJobs(run.id);
  }
  async call<T>(
    stage: Stage,
    input: unknown,
    signal: AbortSignal,
    images: string[] = [],
  ): Promise<T> {
    signal.throwIfAborted();
    const usage = this.store.reserve(stage, this.limit);
    try {
      const result = await this.model.call<T>(stage, input, images, signal);
      this.store.usageDone(usage, "complete", result.usage);
      this.incident("model", false);
      return stage === "assess"
        ? ({
            ...(result.result as Fit),
            researchActions: result.webResearchActions ?? 0,
          } as T)
        : result.result;
    } catch (e) {
      if (e instanceof WorkError && e.code === "runner_busy")
        this.store.usageDrop(usage);
      else this.store.usageDone(usage, signal.aborted ? "canceled" : "failed");
      throw e;
    }
  }
  async process(job: Job) {
    const controller = new AbortController();
    const key = job.runId + ":" + job.id;
    this.running.set(key, controller);
    const lease = setInterval(
      () =>
        this.store.db
          .prepare("UPDATE jobs SET lease=? WHERE id=? AND status='running'")
          .run(this.store.now() + 900_000, job.id),
      30_000,
    );
    try {
      if (job.kind === "interpret")
        await this.interpret(job, controller.signal);
      else {
        const run = this.store.get<Run>("runs", job.runId);
        if (!run || !this.store.active(run)) {
          this.store.finish(job);
          return;
        }
        if (run.status === "partial") {
          run.status = "running";
          this.store.put("runs", run.id, run);
        }
        if (job.kind === "scan") await this.scan(run, job, controller.signal);
        else
          await this.evaluate(
            run,
            String(job.payload.entryId),
            controller.signal,
          );
      }
      this.store.finish(job);
      if (job.kind === "scan") this.incident("source", false);
    } catch (error) {
      if (controller.signal.aborted) {
        this.store.release(job);
        return;
      }
      const e =
        error instanceof WorkError ? error : new WorkError("work_failed");
      this.store.retry(job, e);
      const run = this.store.get<Run>("runs", job.runId);
      if (run) {
        run.status = "partial";
        this.store.put("runs", run.id, run);
      }
      if (
        /^(kleinanzeigen_ip_blocked|source_network|source_backoff|source_http_(401|403|429|5\d\d))$/.test(
          e.code,
        )
      )
        this.incident("source", true, e.code, /_(401|403)$/.test(e.code));
      else if (/^(runner_|codex_)/.test(e.code) && e.code !== "runner_busy")
        this.incident("model", true, e.code, /_(401|403)$/.test(e.code));
    } finally {
      clearInterval(lease);
      this.running.delete(key);
    }
    const finishedRun = this.store.get<Run>("runs", job.runId);
    if (finishedRun) this.completeRuns([finishedRun]);
  }
  async interpret(job: Job, signal: AbortSignal) {
    const p = job.payload;
    const original = String(p.original);
    const amendments = p.amendments as string[];
    const w = p.watcherId
      ? this.store.get<Watcher>("watchers", String(p.watcherId))
      : undefined;
    if (p.watcherId && (!w || w.revision !== p.revision)) return;
    const cached = this.store.get<{
      question: string | null;
      criteria: Criteria;
    }>("interpretations", job.id);
    const interpreted =
      cached ??
      (await this.call<{ question: string | null; criteria: Criteria }>(
        "interpret",
        { original, amendments, currentCriteria: w?.criteria },
        signal,
      ));
    const c = { ...interpreted.criteria };
    const location = c.location?.trim().replace(/\s+/g, " ") ?? "";
    const nationwide =
      c.nationwideShipping === true ||
      !location ||
      /^(?:deutschland|ganz(?:es)? deutschland|germany|all germany|germany-wide|bundesweit|deutschlandweit|bundesrepublik deutschland|de)$/i.test(
        location,
      );
    c.location = nationwide ? null : location;
    c.radiusKm = nationwide ? null : (c.radiusKm ?? 5);
    this.store.put("interpretations", job.id, { ...interpreted, criteria: c });
    if (
      (c.maxPrice !== null && c.maxPrice < 0) ||
      (c.radiusKm !== null && c.radiusKm <= 0) ||
      c.queries.some((q) => !q.trim())
    )
      throw new WorkError("invalid_criteria");
    if (interpreted.question) {
      this.store.put("pending", "owner", {
        ...p,
        type: "clarify",
        revision: w?.revision,
      });
      this.notify("question:" + job.id, {
        text: interpreted.question,
      });
      return;
    }
    let locationId =
      c.location && p.locationId ? String(p.locationId) : undefined;
    if (c.location && !locationId) {
      const locations = await this.source.locations(c.location, signal);
      if (locations.length !== 1 || locations[0]?.requiresConfirmation) {
        if (!locations.length) {
          this.store.put("pending", "owner", { ...p, type: "clarify" });
          this.notify("location:" + job.id, {
            text: `Ort „${c.location}“ nicht eindeutig gefunden. Bitte genauer angeben.`,
          });
        } else
          this.notify("location:" + job.id, {
            text: "Welchen Ort meinst du?",
            buttons: locations.slice(0, 20).map((l) => [
              this.button(
                l.name,
                {
                  type: "location",
                  interpretKey: job.id,
                  payload: p,
                  criteria: c,
                  locationId: l.id,
                },
                undefined,
                true,
              ),
            ]),
          });
        return;
      }
      locationId = locations[0].id;
    }
    signal.throwIfAborted();
    this.applyInterpretation(job.id, p, c, locationId);
  }
  applyInterpretation(
    key: string,
    p: Record<string, unknown>,
    criteria: Criteria,
    locationId?: string,
  ) {
    this.store.transaction(() => {
      if (this.store.get("applied", key)) return;
      const original = String(p.original),
        amendments = p.amendments as string[];
      if (p.watcherId) {
        const w = this.store.get<Watcher>("watchers", String(p.watcherId));
        if (!w || w.revision !== p.revision) return;
        const old = {
            ...w.criteria,
            nationwideShipping: w.criteria.nationwideShipping ?? false,
            nonNegotiables: w.criteria.nonNegotiables ?? [],
            name: "",
            summary: "",
            intervalMinutes: 0,
          },
          updated = {
            ...criteria,
            nationwideShipping: criteria.nationwideShipping ?? false,
            nonNegotiables: criteria.nonNegotiables ?? [],
            name: "",
            summary: "",
            intervalMinutes: 0,
          };
        const changed =
          Object.entries(old).some(
            ([key, value]) =>
              JSON.stringify(value) !==
              JSON.stringify(updated[key as keyof typeof updated]),
          ) || w.locationId !== locationId;
        if (changed)
          for (const run of this.store.unfinishedRunsForWatcher(w.id))
            if (run.status !== "complete") this.stopRun(run);
        w.criteria = criteria;
        w.amendments = amendments;
        w.locationId = locationId;
        w.next = this.store.now() + criteria.intervalMinutes * 60_000;
        if (changed) {
          w.revision++;
          w.boundary = this.store.now();
        }
        this.store.put("watchers", w.id, w);
        if (changed) this.removeSupersededRuns(w);
        if (w.active && changed) this.startRun(w, "edit");
        this.notify("applied:" + key, {
          text: `„${criteria.name}“ aktualisiert · ${w.id}\n${criteria.summary}\nPrüfung alle ${criteria.intervalMinutes} Minuten.`,
        });
      } else if (p.mode === "watch") {
        const now = this.store.now();
        const w: Watcher = {
          id: id().slice(0, 6),
          original,
          amendments,
          criteria,
          revision: 1,
          active: true,
          created: now,
          boundary: now,
          next: now + criteria.intervalMinutes * 60_000,
          locationId,
        };
        this.store.put("watchers", w.id, w);
        this.startRun(w, "initial");
        this.notify("applied:" + key, {
          text: `Watcher „${criteria.name}“ angelegt · ${w.id}\n${criteria.summary}\nAlle ${criteria.intervalMinutes} Minuten. Bis zu 3 bestehende Treffer folgen.`,
        });
      } else {
        const run = this.startRun(
          undefined,
          "search",
          criteria,
          original,
          amendments,
          locationId,
        );
        this.notify("applied:" + key, {
          text: `Suche gestartet · ${criteria.summary}`,
          buttons: [
            [
              this.button(
                "Abbrechen",
                { type: "cancel", runId: run.id },
                run.expires,
              ),
            ],
          ],
        });
      }
      this.store.put("applied", key, true);
    });
  }
  async scan(run: Run, job: Job, signal: AbortSignal) {
    const qi = Number(job.payload.queryIndex);
    const query = run.queries[qi];
    if (!query || query.done) return;
    const pageKey = query.next ?? "first:" + query.term;
    if (query.visited.includes(pageKey))
      throw new WorkError("paging_cycle", undefined, true);
    const page = await this.source.search(
      query.term,
      run.criteria,
      run.locationId,
      query.next,
      signal,
    );
    signal.throwIfAborted();
    const fresh = this.store.get<Run>("runs", run.id);
    if (!fresh || !this.store.active(fresh)) return;
    this.store.transaction(() => {
      const seenInRun = new Set(fresh.queries.flatMap((q) => q.seen ?? []));
      for (const listing of page.listings) {
        const entryId = run.id + ":" + listing.id;
        if (this.store.get("entries", entryId)) continue;
        const history = run.watcherId
          ? this.store.get<{ revision: number; first: number }>(
              "observed",
              run.watcherId + ":" + listing.id,
            )
          : undefined;
        const beforePause =
          listing.published === null || listing.published <= run.boundary;
        const skip =
          (run.kind === "poll" &&
            !!history &&
            history.revision === run.revision) ||
          (run.kind === "catchup" && beforePause);
        // Regular polls need only discovery counts for already observed items.
        // Keep the original evidence instead of another full snapshot each time.
        if (skip && run.kind === "poll") {
          if (!seenInRun.has(listing.id)) fresh.checked++;
          seenInRun.add(listing.id);
          continue;
        }
        this.store.put("entries", entryId, {
          id: entryId,
          runId: run.id,
          listing,
          stage: skip ? "done" : "pending",
          accepted: false,
        } satisfies Entry);
        if (run.watcherId)
          this.store.put("observed", run.watcherId + ":" + listing.id, {
            revision: run.revision,
            first: history?.first ?? this.store.now(),
          });
        if (!skip)
          this.store.enqueue(
            "eval:" + entryId,
            "evaluate",
            { entryId },
            run.id,
          );
        fresh.checked++;
      }
      const q = fresh.queries[qi];
      q.visited.push(pageKey);
      q.started = true;
      q.next = page.next;
      q.done = !page.next;
      q.seen = [
        ...new Set([...(q.seen ?? []), ...page.listings.map((l) => l.id)]),
      ];
      if (!page.next && page.total !== null && page.total > q.seen.length) {
        q.limited = true;
        fresh.status = "partial";
        if (!run.watcherId)
          this.notify("source-limited:" + run.id + ":" + qi, {
            text: "Die Quelle meldet mehr Anzeigen als erreichbar waren. Suche bleibt unvollständig; /status bietet Fortsetzung.",
          });
      }
      this.store.put("runs", fresh.id, fresh);
      if (!q.done) this.enqueueScan(fresh, qi);
      if (
        fresh.kind === "search" &&
        this.store.now() - fresh.lastProgress > 30_000
      ) {
        fresh.lastProgress = this.store.now();
        this.store.put("runs", fresh.id, fresh);
        this.notify(
          "progress:" + job.id,
          {
            text: `${fresh.checked} Anzeigen gefunden; Prüfung läuft.`,
            buttons: [
              [
                this.button(
                  "Treffer ansehen",
                  { type: "page", runId: run.id, index: 0 },
                  run.expires,
                ),
                this.button(
                  "Abbrechen",
                  { type: "cancel", runId: run.id },
                  run.expires,
                ),
              ],
            ],
          },
          { runId: run.id },
        );
      }
    });
  }
  async evaluate(run: Run, entryId: string, signal: AbortSignal) {
    const entry = this.store.get<Entry>("entries", entryId);
    if (!entry || entry.stage === "done") return;
    const baseline =
      entry.listing.published === null ||
      entry.listing.published <= run.boundary;
    if (
      baseline &&
      (run.kind === "poll" ||
        ((run.kind === "initial" || run.kind === "edit") &&
          (this.store.get<Run>("runs", run.id)?.introduced ?? 0) >=
            (this.store.get<Run>("runs", run.id)?.introductionLimit ?? 3)))
    ) {
      // Baseline suppression is not a model rejection. Keep its identity without
      // spending the daily allowance on results that cannot be introduced.
      entry.stage = "done";
      this.store.put("entries", entry.id, entry);
      return;
    }
    await this.assessor.evaluate(run, entry, signal);
    const current = this.store.get<Run>("runs", run.id);
    if (current && this.store.active(current) && entry.accepted)
      this.offer(current, entry);
  }
  entries(runId: string) {
    const run = this.store.get<Run>("runs", runId);
    return [...this.store.entriesForRun(runId, true)].filter(
      (e) =>
        e.runId === runId &&
        e.accepted &&
        (!run || meetsNonNegotiables(run.criteria, e.fit)) &&
        (!run?.members || run.members.includes(e.listing.id)),
    );
  }
  moreButton(run: RunView): Button {
    return this.button(
      "Mehr anzeigen",
      {
        type: "more",
        runId: run.id,
        limit: run.introductionLimit ?? 3,
      },
      run.expires,
    );
  }
  more(
    run: Run,
    expectedLimit: number,
  ): "started" | "pending" | "empty" | "inactive" {
    return this.store.transaction(() => {
      run = this.store.get<Run>("runs", run.id)!;
      if (
        !run ||
        !this.store.active(run) ||
        !["initial", "edit"].includes(run.kind)
      )
        return "inactive";
      if ((run.introductionLimit ?? 3) !== expectedLimit) return "pending";
      const jobs = this.store.jobs(run.id, true);
      const remaining = this.store.moreEntries(run.id);
      if (!remaining.length && run.queries.every((q) => q.done)) return "empty";
      run.introductionLimit = expectedLimit + 3;
      run.status = "running";
      this.store.put("runs", run.id, run);
      for (const entry of remaining) {
        if (entry.accepted && entry.fit?.card) {
          this.offer(this.store.get<Run>("runs", run.id)!, entry);
          continue;
        }
        if (entry.stage === "done") {
          entry.stage = "pending";
          this.store.put("entries", entry.id, entry);
        }
        const existing = jobs.find(
          (j) =>
            j.kind === "evaluate" &&
            j.payload.entryId === entry.id &&
            ["pending", "running", "failed"].includes(j.status),
        );
        if (existing?.status === "failed")
          this.store.db
            .prepare(
              "UPDATE jobs SET status='pending',attempts=0,available=? WHERE id=?",
            )
            .run(this.store.now(), existing.id);
        if (!existing)
          this.store.enqueue(
            `more:${run.id}:${run.introductionLimit}:${entry.id}`,
            "evaluate",
            { entryId: entry.id },
            run.id,
          );
      }
      return "started";
    });
  }
  card(entry: Entry, run?: Run, index = 0): Message {
    const l = entry.listing;
    const names = this.store
      .deliveryBy("intent", l.id)
      ?.contributors.map(
        (c) => this.store.get<Watcher>("watchers", c.watcherId)?.criteria.name,
      )
      .filter(Boolean)
      .join(", ");
    const text = caption(
      entry,
      this.store.all("watchers").length > 1 ? names : undefined,
      run ? `${index + 1}/${this.entries(run.id).length}` : undefined,
    );
    const expires = run?.expires ?? this.store.now() + 90 * DAY;
    const buttons: Button[][] = [
      [
        { text: "Anzeige öffnen", url: l.url },
        this.button("Details", { type: "details", entryId: entry.id }, expires),
      ],
    ];
    const origin = this.store.get<Run>("runs", entry.runId);
    if (
      origin &&
      ["initial", "edit"].includes(origin.kind) &&
      this.store.active(origin)
    )
      buttons.push([this.moreButton(origin)]);
    if (run)
      buttons.push([
        this.button(
          "←",
          { type: "page", runId: run.id, index: index - 1 },
          expires,
        ),
        this.button(
          "→",
          { type: "page", runId: run.id, index: index + 1 },
          expires,
        ),
        this.button(
          "Alle Treffer",
          { type: "index", runId: run.id, index: 0 },
          expires,
        ),
      ]);
    return {
      text,
      photo: l.images.find((url) => !entry.missing?.includes(url)),
      buttons,
    };
  }
  offer(run: Run, entry: Entry) {
    if (!meetsNonNegotiables(run.criteria, entry.fit)) return;
    if (run.kind === "search" || run.kind === "catchup") return;
    this.store.transaction(() => {
      if (this.store.get("alerted", entry.listing.id)) return;
      const reserved = this.store.get<string>("reservations", entry.listing.id);
      const held = reserved
        ? this.store.get<Delivery>("outbox", reserved)
        : undefined;
      if (held && !["withdrawn", "sent"].includes(held.status)) {
        if (
          !held.contributors.some(
            (c) =>
              c.watcherId === run.watcherId &&
              c.revision === run.revision &&
              c.entryId === entry.id,
          )
        )
          held.contributors.push({
            watcherId: run.watcherId!,
            revision: run.revision,
            runId: run.id,
            entryId: entry.id,
          });
        this.store.put("outbox", held.id, held);
        return;
      }
      const key = "alert:" + entry.listing.id;
      const existing = this.store.get<Delivery>("outbox", key);
      const contributor = {
        watcherId: run.watcherId!,
        revision: run.revision,
        runId: run.id,
        entryId: entry.id,
      };
      if (existing && !["withdrawn", "sent"].includes(existing.status)) {
        if (
          !existing.contributors.some(
            (c) =>
              c.watcherId === contributor.watcherId &&
              c.revision === contributor.revision,
          )
        )
          existing.contributors.push(contributor);
        this.store.put("outbox", key, existing);
        return;
      }
      const initial =
        entry.listing.published === null ||
        entry.listing.published <= run.boundary;
      if (initial && entry.fit?.outcome !== "match") return;
      if (
        initial &&
        (run.kind === "poll" || run.introduced >= (run.introductionLimit ?? 3))
      )
        return;
      if (initial) {
        run.introduced++;
        this.store.put("runs", run.id, run);
      }
      if (existing?.status === "withdrawn") this.store.delete("outbox", key);
      this.notify(key, this.card(entry), {
        intent: entry.listing.id,
        contributors: [contributor],
      });
    });
  }
  completeRuns(runs = this.store.unfinishedRuns()) {
    this.store.transaction(() => {
      for (const run of runs) {
        if (run.status === "complete" || !this.store.active(run)) continue;
        const jobs = this.store.jobs(run.id, true);
        if (
          jobs.some((j) => j.status === "running" || j.status === "pending") ||
          run.queries.some((q) => !q.done)
        )
          continue;
        if (
          jobs.some((j) => j.status === "failed") ||
          run.queries.some((q) => q.limited)
        ) {
          if (run.status !== "partial") {
            run.status = "partial";
            this.store.put("runs", run.id, run);
          }
          continue;
        }
        run.status = "complete";
        this.store.put("runs", run.id, run);
        let entries = this.entries(run.id);
        if (run.kind === "catchup") {
          entries = entries.filter((e) => {
            if (this.store.get("alerted", e.listing.id)) return false;
            const reserved = this.store.get<string>(
              "reservations",
              e.listing.id,
            );
            const held = this.store.get<Delivery>(
              "outbox",
              reserved ?? "alert:" + e.listing.id,
            );
            if (held && !["withdrawn", "sent"].includes(held.status)) {
              held.contributors.push({
                watcherId: run.watcherId!,
                revision: run.revision,
                runId: run.id,
                entryId: e.id,
              });
              this.store.put("outbox", held.id, held);
              return false;
            }
            this.store.put("reservations", e.listing.id, "complete:" + run.id);
            return true;
          });
          run.members = entries.map((e) => e.listing.id);
          this.store.put("runs", run.id, run);
        }
        if (run.kind === "search" || run.kind === "catchup")
          this.notify(
            "complete:" + run.id,
            {
              text: `${run.kind === "search" ? "Suche abgeschlossen" : "Während deiner Pause"}: ${entries.length} Treffer.\n${run.checked} Anzeigen erfasst; alle erreichbaren Seiten und ihre Prüfungen abgeschlossen.`,
              buttons: entries.length
                ? [
                    [
                      this.button(
                        "Treffer ansehen",
                        { type: "page", runId: run.id, index: 0 },
                        run.expires,
                      ),
                      this.button(
                        "Alle Treffer",
                        { type: "index", runId: run.id, index: 0 },
                        run.expires,
                      ),
                    ],
                  ]
                : [],
            },
            {
              runId: run.id,
              collection:
                run.kind === "catchup"
                  ? entries.map((e) => e.listing.id)
                  : undefined,
              contributors:
                run.kind === "catchup"
                  ? entries.map((e) => ({
                      watcherId: run.watcherId!,
                      revision: run.revision,
                      runId: run.id,
                      entryId: e.id,
                    }))
                  : [],
            },
          );
        if (
          (run.kind === "initial" || run.kind === "edit") &&
          run.introduced === 0
        )
          this.notify(
            "introduction-empty:" + run.id,
            {
              text: `Erste Prüfung für „${clip(run.criteria.name, 120)}“ abgeschlossen: ${run.checked} Anzeigen erfasst, keine neuen sicheren bestehenden Treffer für einen Hinweis. Ich suche alle ${run.criteria.intervalMinutes} Minuten weiter. /status zeigt den Stand.`,
            },
            { runId: run.id },
          );
        if (
          (run.introductionLimit ?? 3) > 3 &&
          run.introduced < run.introductionLimit!
        )
          this.notify(
            `more-complete:${run.id}:${run.introductionLimit}`,
            {
              text: "Keine weiteren passenden Bestandsanzeigen gefunden. Neue Anzeigen beobachte ich weiter.",
            },
            { runId: run.id },
          );
      }
    });
  }
  schedule() {
    this.store.expire();
    const runs = this.store.unfinishedRuns();
    for (const row of this.store.db
      .prepare("SELECT id,data FROM objects WHERE bucket='incidents'")
      .all()) {
      const incident = JSON.parse(String(row.data));
      if (
        !incident.reported &&
        this.store.now() - incident.opened >= 30 * 60_000
      )
        this.incident(String(row.id), true, incident.code);
    }
    // Only an unfinished scan blocks discovery. AI retries keep their own queue
    // and cannot postpone the watcher's polling cadence.
    for (const w of this.store.all<Watcher>("watchers")) {
      if (!w.active || w.next > this.store.now()) continue;
      const scanning = runs.some(
        (r) =>
          r.watcherId === w.id &&
          r.revision === w.revision &&
          r.status !== "complete" &&
          r.status !== "canceled" &&
          r.queries.some((q) => !q.done),
      );
      if (!scanning) {
        runs.push(this.startRun(w, "poll"));
        w.next = this.store.now() + w.criteria.intervalMinutes * 60_000;
        this.store.put("watchers", w.id, w);
      }
    }
    this.completeRuns(runs);
  }
  incident(key: string, failed: boolean, code = "", immediate = false) {
    const now = this.store.now();
    const current = this.store.get<{
      opened: number;
      reported: boolean;
      code: string;
    }>("incidents", key);
    if (!failed) {
      this.store.delete("incidents", key);
      return;
    }
    if (code === "source_backoff") return;
    const x = current ?? { opened: now, reported: false, code };
    x.code = code;
    if (
      code !== "kleinanzeigen_ip_blocked" &&
      !x.reported &&
      (immediate || now - x.opened >= 30 * 60_000)
    ) {
      this.notify(`incident:${key}:${x.opened}`, {
        text: immediate
          ? `${key === "source" ? "Kleinanzeigen" : "Die Verbindung"} benötigt Aufmerksamkeit. Bitte /status öffnen und die Anmeldung bzw. Konfiguration prüfen. Deine Suchaufträge bleiben gespeichert.`
          : `${key === "source" ? "Kleinanzeigen ist für die Suche" : key === "model" ? "Die KI-Prüfung ist" : "Die Telegram-Verbindung ist"} seit 30 Minuten nicht verfügbar. Deine Suchaufträge bleiben gespeichert. Details unter /status.`,
      });
      x.reported = true;
    }
    this.store.put("incidents", key, x);
  }
  async deliverOne() {
    const now = this.store.now();
    const d = this.store.nextDelivery();
    if (!d) return false;
    if (d.collection?.length) {
      const valid = d.contributors.filter((c) => {
        const r = this.store.get<Run>("runs", c.runId),
          e = this.store.get<Entry>("entries", c.entryId);
        return (
          !!r &&
          this.store.active(r) &&
          !!e?.accepted &&
          meetsNonNegotiables(r.criteria, e.fit)
        );
      });
      const allowed = new Set(
        valid.map(
          (c) => this.store.get<Entry>("entries", c.entryId)!.listing.id,
        ),
      );
      const oldCount = d.collection.length;
      d.collection = d.collection.filter(
        (key) => allowed.has(key) && !this.store.get("alerted", key),
      );
      if (!d.collection.length) {
        d.status = "withdrawn";
        this.store.put("outbox", d.id, d);
        return true;
      }
      if (oldCount !== d.collection.length) {
        d.message.text = d.message.text.replace(
          `${oldCount} Treffer.`,
          `${d.collection.length} Treffer.`,
        );
        const original = d.runId && this.store.get<Run>("runs", d.runId);
        if (original) {
          original.members = d.collection;
          this.store.put("runs", original.id, original);
        }
      }
      d.contributors = valid;
    }
    if (d.runId) {
      const run = this.store.get<Run>("runs", d.runId);
      if (!run || !this.store.active(run)) {
        const replacement = d.collection?.length
          ? d.contributors.find((c) => {
              const r = this.store.get<Run>("runs", c.runId);
              return !!r && this.store.active(r);
            })
          : undefined;
        if (replacement) d.runId = replacement.runId;
        else {
          d.status = "withdrawn";
          this.store.put("outbox", d.id, d);
          return true;
        }
      }
    }
    if (d.intent) {
      d.contributors = d.contributors.filter((c) => {
        const w = this.store.get<Watcher>("watchers", c.watcherId);
        const run = this.store.get<Run>("runs", c.runId);
        return (
          w?.active &&
          w.revision === c.revision &&
          !!run &&
          this.store.active(run) &&
          meetsNonNegotiables(
            run.criteria,
            this.store.get<Entry>("entries", c.entryId)?.fit,
          )
        );
      });
      if (!d.contributors.length || this.store.get("alerted", d.intent)) {
        d.status = "withdrawn";
        this.store.put("outbox", d.id, d);
        return true;
      }
      const e = this.store.get<Entry>("entries", d.contributors[0].entryId);
      if (!e) {
        d.status = "withdrawn";
        this.store.put("outbox", d.id, d);
        return true;
      }
      if (e.evaluatedAt && e.evaluatedAt + DAY < now) {
        const refresh = "refresh:" + e.id + ":" + e.evaluatedAt;
        if (!this.store.job(refresh)) {
          e.stage = "pending";
          e.detailLoaded = false;
          e.missing = [];
          e.accepted = false;
          this.store.put("entries", e.id, e);
          this.store.enqueue(refresh, "evaluate", { entryId: e.id }, e.runId);
        }
        d.available = now + 30_000;
        this.store.put("outbox", d.id, d);
        return true;
      }
      if (!e.accepted) {
        d.status = "withdrawn";
        this.store.put("outbox", d.id, d);
        return true;
      }
      this.store.put("outbox", d.id, d);
      d.message = this.card(e);
      if (d.photoFailed) delete d.message.photo;
    }
    d.status = "sending";
    d.attempts++;
    this.store.put("outbox", d.id, d);
    try {
      const messageId = await this.messenger.send(d.message);
      this.store.transaction(() => {
        d.status = "sent";
        d.telegramId = messageId;
        d.sentAt = this.store.now();
        this.store.put("outbox", d.id, d);
        for (const key of [
          ...(d.intent ? [d.intent] : []),
          ...(d.collection ?? []),
        ])
          this.store.put("alerted", key, { id: key, at: now, messageId });
      });
      this.incident("telegram", false);
    } catch (error) {
      const e =
        error instanceof TelegramError
          ? error
          : new TelegramError("telegram_unknown", true);
      d.error = e.code;
      if (d.message.photo && !e.uncertain && e.code === "telegram_http_400") {
        d.photoFailed = true;
        delete d.message.photo;
        d.status = "pending";
        d.available = now + 1000;
      } else {
        d.status = e.permanent
          ? "failed"
          : d.attempts >= 3
            ? e.uncertain
              ? "uncertain"
              : "failed"
            : "pending";
        d.available = Math.max(
          e.retryAt ?? 0,
          now + (d.attempts === 1 ? 5000 : 30_000),
        );
      }
      this.store.put("outbox", d.id, d);
      if (e.code !== "telegram_http_400")
        this.incident("telegram", true, e.code, /_(401|403)$/.test(e.code));
    }
    return true;
  }
}
