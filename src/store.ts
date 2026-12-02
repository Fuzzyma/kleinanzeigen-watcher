import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DAY, id, WorkError } from "./domain.ts";
import type { Delivery, Entry, Run, Watcher } from "./domain.ts";

const transientSourceFailure = (code: string) =>
  /^(source_(backoff|network|http_(401|403|429|5\d\d))|kleinanzeigen_ip_blocked)$/.test(
    code,
  );

const cleanupCandidate = `bucket='outbox'
  AND json_extract(data,'$.status')='sent' AND json_extract(data,'$.telegramId') IS NOT NULL
  AND length(json_extract(data,'$.intent'))>0 AND json_extract(data,'$.intent') NOT GLOB '*[^0-9]*'
  AND coalesce(json_array_length(data,'$.collection'),0)=0 AND coalesce(json_extract(data,'$.message.editId'),0)=0
  AND (coalesce(json_extract(data,'$.availabilityCheck.done'),'')='' OR
    (json_extract(data,'$.availabilityCheck.done')='marked' AND coalesce(json_extract(data,'$.availabilityCheck.compact'),0)=0))`;

export interface Job {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
  runId: string;
  attempts: number;
  status: string;
  available: number;
  lastError: string | null;
}
// Read-only command view: discovery cursors and listing IDs stay in the run record.
export type RunView = Pick<
  Run,
  | "id"
  | "watcherId"
  | "revision"
  | "kind"
  | "status"
  | "created"
  | "expires"
  | "criteria"
  | "introductionLimit"
> & {
  queries: Pick<Run["queries"][number], "done" | "limited">[];
};
export class Store {
  readonly db: DatabaseSync;
  constructor(
    path: string,
    public now = () => Date.now(),
  ) {
    if (path !== ":memory:")
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS objects(bucket TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(bucket,id));
      CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,kind TEXT NOT NULL,payload TEXT NOT NULL,runId TEXT NOT NULL,status TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,available INTEGER NOT NULL,lease INTEGER NOT NULL DEFAULT 0,lastError TEXT);
      CREATE INDEX IF NOT EXISTS ready_jobs ON jobs(status,available);
      CREATE INDEX IF NOT EXISTS jobs_run ON jobs(runId);
      CREATE INDEX IF NOT EXISTS entry_stats ON objects(bucket,json_extract(data,'$.accepted'),json_array_length(data,'$.missing')) WHERE bucket='entries';
      CREATE INDEX IF NOT EXISTS entry_retention ON objects(json_extract(data,'$.retainedUntil')) WHERE bucket='entries';
      CREATE INDEX IF NOT EXISTS open_runs ON objects(json_extract(data,'$.status'),json_extract(data,'$.expires')) WHERE bucket='runs';
      CREATE INDEX IF NOT EXISTS expired_runs ON objects(json_extract(data,'$.expires')) WHERE bucket='runs';
      CREATE TABLE IF NOT EXISTS fairness(id TEXT PRIMARY KEY,served INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS usage(id TEXT PRIMARY KEY,day TEXT NOT NULL,stage TEXT NOT NULL,state TEXT NOT NULL,tokens TEXT,startedAt INTEGER,finishedAt INTEGER);
      CREATE INDEX IF NOT EXISTS usage_day ON usage(day);`);
    this.installCommandViews();
  }
  private installCommandViews() {
    // Triggers keep the compact view current, including for direct SQL writes.
    const projection = (record: string) => `json_object(
      'id',json_extract(${record},'$.id'),'watcherId',json_extract(${record},'$.watcherId'),
      'revision',json_extract(${record},'$.revision'),'kind',json_extract(${record},'$.kind'),
      'status',json_extract(${record},'$.status'),'created',json_extract(${record},'$.created'),
      'expires',json_extract(${record},'$.expires'),'criteria',json_extract(${record},'$.criteria'),
      'introductionLimit',coalesce(json_extract(${record},'$.introductionLimit'),3),
      'queries',json((SELECT json_group_array(json_object(
        'done',json_extract(value,'$.done'),'limited',json_extract(value,'$.limited')))
        FROM json_each(${record},'$.queries'))))`;
    const values = (
      record: string,
    ) => `json_extract(${record},'$.id'),json_extract(${record},'$.watcherId'),
      json_extract(${record},'$.revision'),json_extract(${record},'$.kind'),
      json_extract(${record},'$.status'),json_extract(${record},'$.expires'),${projection(record)}`;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS run_views(id TEXT PRIMARY KEY,watcherId TEXT,revision INTEGER,kind TEXT,status TEXT,expires INTEGER,data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS view_watcher ON run_views(watcherId,revision,kind);
      CREATE INDEX IF NOT EXISTS view_expiry ON run_views(expires);
      CREATE TRIGGER IF NOT EXISTS run_view_insert AFTER INSERT ON objects WHEN NEW.bucket='runs' BEGIN
        INSERT OR REPLACE INTO run_views VALUES(${values("NEW.data")}); END;
      CREATE TRIGGER IF NOT EXISTS run_view_update AFTER UPDATE OF data ON objects WHEN NEW.bucket='runs' BEGIN
        UPDATE run_views SET watcherId=json_extract(NEW.data,'$.watcherId'), revision=json_extract(NEW.data,'$.revision'),
          kind=json_extract(NEW.data,'$.kind'),status=json_extract(NEW.data,'$.status'),expires=json_extract(NEW.data,'$.expires'),
          data=${projection("NEW.data")} WHERE id=NEW.id; END;
      CREATE TRIGGER IF NOT EXISTS run_view_delete AFTER DELETE ON objects WHEN OLD.bucket='runs' BEGIN
        DELETE FROM run_views WHERE id=OLD.id; END;
      CREATE INDEX IF NOT EXISTS delivery_status ON objects(json_extract(data,'$.status'),json_extract(data,'$.available'),json_extract(data,'$.intent'),json_extract(data,'$.created')) WHERE bucket='outbox';
      CREATE INDEX IF NOT EXISTS alert_cleanup ON objects(coalesce(json_extract(data,'$.availabilityCheck.next'),0)) WHERE ${cleanupCandidate};
      CREATE INDEX IF NOT EXISTS interaction_expiry ON objects(json_extract(data,'$.expires')) WHERE bucket='interactions';
      CREATE INDEX IF NOT EXISTS inbox_expiry ON objects(json_extract(data,'$.at')) WHERE bucket='inbox';
      CREATE INDEX IF NOT EXISTS more_entries ON objects(json_extract(data,'$.runId')) WHERE bucket='entries' AND (json_extract(data,'$.stage')!='done' OR json_extract(data,'$.accepted')=1 OR (json_extract(data,'$.evaluatedAt') IS NULL AND coalesce(json_extract(data,'$.fit.outcome'),'')!='no_match'));
      CREATE INDEX IF NOT EXISTS catchup_entries ON objects(json_extract(data,'$.runId')) WHERE bucket='entries' AND (json_extract(data,'$.stage')!='done' OR json_extract(data,'$.accepted')=1);
      CREATE INDEX IF NOT EXISTS delivery_intent ON objects(json_extract(data,'$.intent'),json_extract(data,'$.status')) WHERE bucket='outbox';
      CREATE INDEX IF NOT EXISTS delivery_message ON objects(json_extract(data,'$.telegramId')) WHERE bucket='outbox';
      CREATE INDEX IF NOT EXISTS listing_timing ON objects(json_extract(data,'$.timing.startedAt'),json_type(data,'$.timing.processingMs'),json_extract(data,'$.timing.route'),json_extract(data,'$.timing.processingMs')) WHERE bucket='assessment-audits';
      CREATE INDEX IF NOT EXISTS accepted_entries ON objects(json_extract(data,'$.runId'),json_extract(data,'$.accepted')) WHERE bucket='entries';
    `);
  }
  runViews(watcher?: Pick<Watcher, "id" | "revision">): RunView[] {
    return this.db
      .prepare(
        "SELECT data FROM run_views WHERE expires>?" +
          (watcher ? " AND watcherId=? AND revision=?" : "") +
          " ORDER BY rowid",
      )
      .all(this.now(), ...(watcher ? [watcher.id, watcher.revision] : []))
      .map((r) => JSON.parse(String(r.data)) as RunView);
  }
  overviewRuns(watchers: Watcher[]): RunView[] {
    const result: RunView[] = [];
    for (const w of watchers) {
      const rows = this.db
        .prepare(
          `SELECT data FROM run_views WHERE watcherId=? AND revision=? AND expires>? AND status IN ('running','partial') ORDER BY rowid`,
        )
        .all(w.id, w.revision, this.now());
      result.push(...rows.map((r) => JSON.parse(String(r.data)) as RunView));
      const latest = this.db
        .prepare(
          `SELECT data FROM run_views WHERE watcherId=? AND revision=? AND expires>? AND status!='canceled'
        AND NOT EXISTS(SELECT 1 FROM json_each(data,'$.queries') WHERE coalesce(json_extract(value,'$.done'),0)=0)
        ORDER BY json_extract(data,'$.created') DESC,rowid DESC LIMIT 1`,
        )
        .get(w.id, w.revision, this.now());
      if (latest) {
        const run = JSON.parse(String(latest.data)) as RunView;
        if (!result.some((r) => r.id === run.id)) result.push(run);
      }
    }
    result.push(
      ...this.db
        .prepare(
          "SELECT data FROM run_views WHERE watcherId IS NULL AND expires>? AND status!='complete' ORDER BY rowid",
        )
        .all(this.now())
        .map((r) => JSON.parse(String(r.data)) as RunView),
    );
    return result;
  }
  watcherWorkRuns(watcher: Watcher): RunView[] {
    const rows = this.db
      .prepare(
        `SELECT data FROM run_views r WHERE watcherId=? AND revision=? AND expires>?
      AND EXISTS(SELECT 1 FROM jobs j WHERE j.runId=r.id AND j.status IN ('pending','running','failed'))
      ORDER BY json_extract(data,'$.created') DESC,r.rowid DESC`,
      )
      .all(watcher.id, watcher.revision, this.now());
    if (!rows.length) {
      const latest = this.db
        .prepare(
          "SELECT data FROM run_views WHERE watcherId=? AND revision=? AND expires>? ORDER BY json_extract(data,'$.created') DESC,rowid DESC LIMIT 1",
        )
        .get(watcher.id, watcher.revision, this.now());
      if (latest) rows.push(latest);
    }
    return rows.map((r) => JSON.parse(String(r.data)) as RunView);
  }
  latestIntroduction(watcher: Watcher): RunView | undefined {
    if (!watcher.active) return;
    const row = this.db
      .prepare(
        "SELECT data FROM run_views WHERE watcherId=? AND revision=? AND kind IN ('initial','edit') AND status!='canceled' AND expires>? ORDER BY rowid DESC LIMIT 1",
      )
      .get(watcher.id, watcher.revision, this.now());
    return row ? (JSON.parse(String(row.data)) as RunView) : undefined;
  }
  obsoleteRuns(watcher: Watcher): Pick<Run, "id" | "expires">[] {
    return this.db
      .prepare(
        "SELECT id,expires FROM run_views WHERE watcherId=? AND revision!=? ORDER BY rowid",
      )
      .all(watcher.id, watcher.revision)
      .map((r) => ({ id: String(r.id), expires: Number(r.expires) }));
  }
  deliveries(statuses: Delivery["status"][]): Delivery[] {
    return this.db
      .prepare(
        `SELECT data FROM objects INDEXED BY delivery_status WHERE bucket='outbox' AND json_extract(data,'$.status') IN (${statuses.map(() => "?").join(",")}) ORDER BY rowid`,
      )
      .all(...statuses)
      .map((r) => JSON.parse(String(r.data)) as Delivery);
  }
  nextDelivery(): Delivery | undefined {
    const row = this.db
      .prepare(
        "SELECT data FROM objects INDEXED BY delivery_status WHERE bucket='outbox' AND json_extract(data,'$.status')='pending' AND json_extract(data,'$.available')<=? ORDER BY rowid LIMIT 1",
      )
      .get(this.now());
    return row ? (JSON.parse(String(row.data)) as Delivery) : undefined;
  }
  cleanupDelivery(): Delivery | undefined {
    const row = this.db
      .prepare(
        `SELECT data FROM objects INDEXED BY alert_cleanup WHERE ${cleanupCandidate} AND coalesce(json_extract(data,'$.availabilityCheck.next'),0)<=? ORDER BY coalesce(json_extract(data,'$.availabilityCheck.next'),0),rowid LIMIT 1`,
      )
      .get(this.now());
    return row ? (JSON.parse(String(row.data)) as Delivery) : undefined;
  }
  *catchupEntries(watcher: Watcher, except: string): Generator<Entry> {
    const rows = this.db
      .prepare(
        `SELECT e.data FROM run_views r JOIN objects e INDEXED BY catchup_entries ON json_extract(e.data,'$.runId')=r.id
      WHERE r.watcherId=? AND r.revision=? AND r.expires>? AND r.id!=?
      AND e.bucket='entries' AND (json_extract(e.data,'$.stage')!='done' OR json_extract(e.data,'$.accepted')=1)
      AND json_extract(e.data,'$.listing.published')>?
      AND NOT EXISTS(SELECT 1 FROM objects a WHERE a.bucket='alerted' AND a.id=json_extract(e.data,'$.listing.id'))
      ORDER BY r.rowid,e.rowid`,
      )
      .all(watcher.id, watcher.revision, this.now(), except, watcher.boundary);
    for (const row of rows) yield JSON.parse(String(row.data)) as Entry;
  }
  deliveryBy(
    field: "intent" | "telegramId",
    value: string | number,
  ): Delivery | undefined {
    const index = field === "intent" ? "delivery_intent" : "delivery_message";
    const row = this.db
      .prepare(
        `SELECT data FROM objects INDEXED BY ${index} WHERE bucket='outbox' AND json_extract(data,'$.${field}')=? ORDER BY rowid LIMIT 1`,
      )
      .get(value);
    return row ? (JSON.parse(String(row.data)) as Delivery) : undefined;
  }
  moreEntries(runId: string): Entry[] {
    return this.db
      .prepare(
        `SELECT e.data FROM objects e INDEXED BY more_entries WHERE e.bucket='entries' AND json_extract(e.data,'$.runId')=?
      AND (json_extract(e.data,'$.stage')!='done' OR json_extract(e.data,'$.accepted')=1 OR (json_extract(e.data,'$.evaluatedAt') IS NULL AND coalesce(json_extract(e.data,'$.fit.outcome'),'')!='no_match'))
      AND NOT EXISTS(SELECT 1 FROM objects a WHERE a.bucket='alerted' AND a.id=json_extract(e.data,'$.listing.id'))
      AND NOT EXISTS(SELECT 1 FROM objects d INDEXED BY delivery_intent WHERE d.bucket='outbox' AND json_extract(d.data,'$.intent')=json_extract(e.data,'$.listing.id') AND json_extract(d.data,'$.status')!='withdrawn')
      ORDER BY e.rowid`,
      )
      .all(runId)
      .map((r) => JSON.parse(String(r.data)) as Entry);
  }
  sentAlertCount(): number {
    return Number(
      this.db
        .prepare(
          "SELECT count(*) n FROM objects INDEXED BY delivery_status WHERE bucket='outbox' AND json_extract(data,'$.status')='sent' AND json_extract(data,'$.intent') IS NOT NULL",
        )
        .get()!.n,
    );
  }
  job(id: string): Job | undefined {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id=?").get(id);
    return row
      ? ({ ...row, payload: JSON.parse(String(row.payload)) } as unknown as Job)
      : undefined;
  }
  close() {
    this.db.close();
  }
  transaction<T>(f: () => T): T {
    if (this.db.isTransaction) return f();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const v = f();
      this.db.exec("COMMIT");
      return v;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  get<T>(bucket: string, key: string): T | undefined {
    const r = this.db
      .prepare("SELECT data FROM objects WHERE bucket=? AND id=?")
      .get(bucket, key);
    return r ? (JSON.parse(String(r.data)) as T) : undefined;
  }
  all<T>(bucket: string): T[] {
    return this.db
      .prepare("SELECT data FROM objects WHERE bucket=? ORDER BY rowid")
      .all(bucket)
      .map((r) => JSON.parse(String(r.data)) as T);
  }
  unfinishedRuns(): Run[] {
    return this.db
      .prepare(
        "SELECT data FROM objects INDEXED BY open_runs WHERE bucket='runs' AND json_extract(data,'$.status') IN ('running','partial') AND json_extract(data,'$.expires')>? ORDER BY rowid",
      )
      .all(this.now())
      .map((r) => JSON.parse(String(r.data)) as Run);
  }
  *unfinishedRunsForWatcher(watcherId: string): Generator<Run> {
    // Select IDs before updating runs; never decode the full retained history.
    const ids = this.db
      .prepare(
        "SELECT id FROM objects INDEXED BY open_runs WHERE bucket='runs' AND json_extract(data,'$.status') IN ('running','partial') AND json_extract(data,'$.watcherId')=?",
      )
      .all(watcherId);
    for (const row of ids) {
      const run = this.get<Run>("runs", String(row.id));
      if (run) yield run;
    }
  }
  private expiredRuns(): { id: string; expires: number }[] {
    return this.db
      .prepare(
        "SELECT id,expires FROM run_views WHERE expires<=? ORDER BY rowid",
      )
      .all(this.now())
      .map((r) => ({ id: String(r.id), expires: Number(r.expires) }));
  }
  // Entry keys are runId:listingId. Restrict the indexed key range before
  // decoding JSON, and preserve discovery order for result pagination.
  *entriesForRun(runId: string, acceptedOnly = false): Generator<Entry> {
    for (const row of this.db
      .prepare(
        acceptedOnly
          ? "SELECT data FROM objects INDEXED BY accepted_entries WHERE bucket='entries' AND json_extract(data,'$.runId')=? AND json_extract(data,'$.accepted')=1 ORDER BY rowid"
          : "SELECT data FROM objects WHERE bucket='entries' AND id>=? AND id<? ORDER BY rowid",
      )
      .iterate(...(acceptedOnly ? [runId] : [runId + ":", runId + ";"])))
      yield JSON.parse(String(row.data)) as Entry;
  }
  entryStats() {
    const row = this.db
      .prepare(
        `SELECT count(*) total,
      coalesce(sum(json_extract(data,'$.accepted') = 1),0) accepted,
      coalesce(sum(json_array_length(data,'$.missing')),0) missing
      FROM objects INDEXED BY entry_stats WHERE bucket='entries'`,
      )
      .get()!;
    return {
      total: Number(row.total),
      accepted: Number(row.accepted),
      missing: Number(row.missing),
    };
  }
  put(bucket: string, key: string, data: unknown) {
    this.db
      .prepare(
        "INSERT INTO objects VALUES(?,?,?) ON CONFLICT(bucket,id) DO UPDATE SET data=excluded.data",
      )
      .run(bucket, key, JSON.stringify(data));
  }
  delete(bucket: string, key: string) {
    this.db
      .prepare("DELETE FROM objects WHERE bucket=? AND id=?")
      .run(bucket, key);
  }
  enqueue(
    key: string,
    kind: string,
    payload: Record<string, unknown>,
    runId = "commands",
  ) {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO jobs(id,kind,payload,runId,status,available) VALUES(?,?,?,?,'pending',?)",
      )
      .run(key, kind, JSON.stringify(payload), runId, this.now());
  }
  claim(): Job | undefined {
    return this.transaction(() => {
      this.db
        .prepare(
          "UPDATE jobs SET status='pending' WHERE status='running' AND lease<?",
        )
        .run(this.now());
      const row = this.db
        .prepare(
          "SELECT j.* FROM jobs j LEFT JOIN fairness f ON j.runId=f.id WHERE j.status='pending' AND j.available<=? ORDER BY coalesce(f.served,0),j.rowid LIMIT 1",
        )
        .get(this.now());
      if (!row) return;
      this.db
        .prepare(
          "UPDATE jobs SET status='running',attempts=attempts+1,lease=? WHERE id=?",
        )
        .run(this.now() + 900_000, row.id!);
      this.db
        .prepare(
          "INSERT INTO fairness VALUES(?,?) ON CONFLICT(id) DO UPDATE SET served=excluded.served",
        )
        .run(row.runId!, this.now());
      return {
        ...row,
        payload: JSON.parse(String(row.payload)),
        attempts: Number(row.attempts) + 1,
      } as unknown as Job;
    });
  }
  finish(job: Job) {
    this.db
      .prepare(
        "UPDATE jobs SET status='done',payload='{}',lastError=NULL WHERE id=? AND status='running'",
      )
      .run(job.id);
  }
  release(job: Job) {
    // A process shutdown is not completion. Explicitly canceled jobs stay canceled.
    this.db
      .prepare(
        "UPDATE jobs SET status='pending',lease=0 WHERE id=? AND status='running'",
      )
      .run(job.id);
  }
  retry(job: Job, e: WorkError) {
    const deferred = ["daily_limit", "source_backoff", "runner_busy"].includes(
      e.code,
    );
    const automatic =
      job.kind === "evaluate" ||
      job.kind === "interpret" ||
      (job.kind === "scan" && transientSourceFailure(e.code));
    const status =
      e.permanent || (!deferred && !automatic && job.attempts >= 3)
        ? "failed"
        : "pending";
    const delay = Math.min(
      3_600_000,
      30_000 * 2 ** Math.min(7, job.attempts - 1),
    );
    const available = deferred
      ? Math.max(
          this.now() + 1000,
          e.retryAt ??
            this.now() +
              ({ daily_limit: DAY, runner_busy: 15_000 }[e.code] ?? 60_000),
        )
      : Math.max(e.retryAt ?? 0, this.now() + delay);
    this.db
      .prepare(
        "UPDATE jobs SET status=?,available=?,attempts=?,lastError=? WHERE id=? AND status='running'",
      )
      .run(
        status,
        available,
        deferred ? Math.max(0, job.attempts - 1) : job.attempts,
        /^[a-z][a-z0-9_]{0,79}$/.test(e.code) ? e.code : "work_failed",
        job.id,
      );
  }
  jobs(runId?: string, unfinished = false): Job[] {
    const conditions = [
      ...(runId ? ["runId=?"] : []),
      ...(unfinished ? ["status IN ('pending','running','failed')"] : []),
    ];
    return this.db
      .prepare(
        "SELECT * FROM jobs" +
          (conditions.length ? " WHERE " + conditions.join(" AND ") : ""),
      )
      .all(...(runId ? [runId] : []))
      .map(
        (r) =>
          ({ ...r, payload: JSON.parse(String(r.payload)) }) as unknown as Job,
      );
  }
  resumeJobs(runId: string) {
    this.db
      .prepare(
        "UPDATE jobs SET status='pending',attempts=0,available=? WHERE runId=? AND status IN ('failed','canceled')",
      )
      .run(this.now(), runId);
  }
  cancelJobs(runId: string) {
    this.db
      .prepare(
        "UPDATE jobs SET status='canceled' WHERE runId=? AND status IN ('pending','running','failed')",
      )
      .run(runId);
  }
  reserve(stage: string, limit: number) {
    return this.transaction(() => {
      const day = new Date(this.now()).toISOString().slice(0, 10);
      const count = Number(
        this.db.prepare("SELECT count(*) n FROM usage WHERE day=?").get(day)!.n,
      );
      if (count >= limit)
        throw new WorkError("daily_limit", Date.parse(day) + DAY);
      const key = id();
      this.db
        .prepare(
          "INSERT INTO usage(id,day,stage,state,tokens,startedAt) VALUES(?,?,?,'running',NULL,?)",
        )
        .run(key, day, stage, this.now());
      return key;
    });
  }
  /** Forgets a reservation for a call the runner turned away before starting it. */
  usageDrop(key: string) {
    this.db
      .prepare("DELETE FROM usage WHERE id=? AND state='running'")
      .run(key);
  }
  usageDone(key: string, state: string, tokens?: unknown) {
    this.db
      .prepare(
        "UPDATE usage SET state=?,tokens=?,finishedAt=? WHERE id=? AND state='running'",
      )
      .run(state, tokens ? JSON.stringify(tokens) : null, this.now(), key);
  }
  stats() {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    return this.db
      .prepare(
        "SELECT stage,state,count(*) n FROM usage WHERE day=? GROUP BY stage,state",
      )
      .all(day);
  }
  durations(): {
    stage: string;
    state: string;
    n: number;
    averageMs: number;
    maxMs: number;
  }[] {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    return this.db
      .prepare(
        `SELECT stage,state,count(*) n,
      avg(max(0,finishedAt-startedAt)) averageMs,
      max(max(0,finishedAt-startedAt)) maxMs
      FROM usage WHERE day=? AND startedAt IS NOT NULL AND finishedAt IS NOT NULL
      GROUP BY stage,state`,
      )
      .all(day)
      .map((r) => ({
        stage: String(r.stage),
        state: String(r.state),
        n: Number(r.n),
        averageMs: Number(r.averageMs),
        maxMs: Number(r.maxMs),
      }));
  }
  listingDurations() {
    const since = Date.parse(new Date(this.now()).toISOString().slice(0, 10));
    return this.db
      .prepare(
        `SELECT json_extract(data,'$.timing.route') route,
      count(*) n, avg(json_extract(data,'$.timing.processingMs')) averageMs,
      max(json_extract(data,'$.timing.processingMs')) maxMs
      FROM objects INDEXED BY listing_timing WHERE bucket='assessment-audits'
      AND json_extract(data,'$.timing.startedAt')>=?
      AND json_type(data,'$.timing.processingMs') IN ('integer','real')
      GROUP BY json_extract(data,'$.timing.route')`,
      )
      .all(since)
      .map((r) => ({
        route: String(r.route),
        n: Number(r.n),
        averageMs: Number(r.averageMs),
        maxMs: Number(r.maxMs),
      }));
  }
  tokens() {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    return this.db
      .prepare("SELECT tokens FROM usage WHERE day=? AND tokens IS NOT NULL")
      .all(day)
      .reduce<{ input: number; output: number; cached: number }>(
        (sum, row) => {
          const t = JSON.parse(String(row.tokens));
          return {
            input: sum.input + (Number(t.input_tokens) || 0),
            output: sum.output + (Number(t.output_tokens) || 0),
            cached: sum.cached + (Number(t.cached_input_tokens) || 0),
          };
        },
        { input: 0, output: 0, cached: 0 },
      );
  }
  recover() {
    this.db
      .prepare("UPDATE jobs SET status='pending' WHERE status='running'")
      .run();
    this.db
      .prepare("UPDATE usage SET state='interrupted' WHERE state='running'")
      .run();
    for (const d of this.deliveries(["sending"]))
      if (d.status === "sending") {
        d.status = d.attempts >= 3 ? "uncertain" : "pending";
        d.error = "interrupted_send";
        d.available = this.now() + 5000;
        this.put("outbox", d.id, d);
      }
  }
  removeRun(run: Pick<Run, "id" | "expires">) {
    this.transaction(() => {
      // Keep listing evidence for existing Details buttons, independently of old work.
      this.db
        .prepare(
          "UPDATE objects SET data=json_set(data,'$.retainedUntil',?) WHERE bucket='entries' AND id>=? AND id<? AND json_extract(data,'$.runId')=?",
        )
        .run(run.expires, run.id + ":", run.id + ";", run.id);
      for (const delivery of this.deliveries([
        "pending",
        "failed",
        "uncertain",
      ])) {
        if (["sent", "sending", "withdrawn"].includes(delivery.status))
          continue;
        if (
          delivery.runId !== run.id &&
          !delivery.contributors.some((c) => c.runId === run.id)
        )
          continue;
        delivery.contributors = delivery.contributors.filter(
          (c) => c.runId !== run.id,
        );
        if (!delivery.contributors.length) delivery.status = "withdrawn";
        else if (delivery.runId === run.id)
          delivery.runId = delivery.contributors[0].runId;
        this.put("outbox", delivery.id, delivery);
      }
      this.db.prepare("DELETE FROM jobs WHERE runId=?").run(run.id);
      this.db.prepare("DELETE FROM fairness WHERE id=?").run(run.id);
      this.delete("runs", run.id);
    });
  }
  expire(runs?: Run[]) {
    if (
      (this.get<number>("settings", "last-cleanup") ?? 0) + 60_000 >
      this.now()
    )
      return;
    this.put("settings", "last-cleanup", this.now());
    for (const run of runs ?? this.expiredRuns())
      if (run.expires <= this.now()) {
        this.cancelJobs(run.id);
        this.delete("runs", run.id);
        this.db.prepare("DELETE FROM jobs WHERE runId=?").run(run.id);
        this.db
          .prepare(
            "DELETE FROM objects WHERE bucket='entries' AND id>=? AND id<?",
          )
          .run(run.id + ":", run.id + ";");
      }
    this.db
      .prepare(
        "DELETE FROM objects INDEXED BY entry_retention WHERE bucket='entries' AND json_extract(data,'$.retainedUntil') <= ?",
      )
      .run(this.now());
    this.db
      .prepare(
        "DELETE FROM objects INDEXED BY interaction_expiry WHERE bucket='interactions' AND json_extract(data,'$.expires')<=?",
      )
      .run(this.now());
    this.db
      .prepare(
        "DELETE FROM objects INDEXED BY delivery_status WHERE bucket='outbox' AND json_extract(data,'$.status') IN ('sent','withdrawn') AND json_extract(data,'$.created')<?",
      )
      .run(this.now() - 90 * DAY);
    this.db
      .prepare(
        "DELETE FROM objects INDEXED BY inbox_expiry WHERE bucket='inbox' AND json_extract(data,'$.at')<?",
      )
      .run(this.now() - 7 * DAY);
  }
  active(run: Run) {
    const w = run.watcherId
      ? this.get<Watcher>("watchers", run.watcherId)
      : undefined;
    return (
      run.expires > this.now() &&
      run.status !== "canceled" &&
      (!run.watcherId || (!!w && w.active && w.revision === run.revision))
    );
  }
}
