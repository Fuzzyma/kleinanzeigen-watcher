import { detailText } from "./presentation.ts";
import type { BotCommand } from "./telegram.ts";
import { DAY, clip, statusLabel } from "./domain.ts";
import type {
  Action,
  Button,
  Criteria,
  Delivery,
  Entry,
  Interaction,
  Run,
  Watcher,
} from "./domain.ts";
import { Engine } from "./engine.ts";
import type { Job, RunView } from "./store.ts";
import type { Update } from "./telegram.ts";

// One list feeds both /help and the Telegram command menu.
export const commands: (BotCommand & { argument?: string })[] = [
  {
    command: "watch",
    argument: "Wunsch",
    description: "Suchauftrag beobachten",
  },
  { command: "search", argument: "Wunsch", description: "Einmal suchen" },
  { command: "watches", description: "Watcher anzeigen" },
  {
    command: "params",
    argument: "ID oder Name",
    description: "Suchparameter eines Watchers",
  },
  { command: "edit", argument: "ID oder Name", description: "Watcher ändern" },
  {
    command: "pause",
    argument: "ID oder Name",
    description: "Watcher pausieren",
  },
  {
    command: "resume",
    argument: "ID oder Name",
    description: "Watcher fortsetzen",
  },
  {
    command: "remove",
    argument: "ID oder Name",
    description: "Watcher entfernen",
  },
  { command: "stats", description: "Nutzung und Laufzeiten" },
  { command: "status", description: "Betrieb und Fortsetzung" },
  { command: "help", description: "Befehle anzeigen" },
];
export class Controller {
  constructor(
    public engine: Engine,
    private owner: string,
    private chat: string,
  ) {}
  handle(update: Update) {
    const s = this.engine.store;
    const user = update.callback_query?.from.id ?? update.message?.from?.id;
    const chat = update.callback_query?.message?.chat ?? update.message?.chat;
    if (
      String(user) !== this.owner ||
      String(chat?.id) !== this.chat ||
      chat?.type !== "private"
    )
      return;
    s.transaction(() => {
      if (s.get("inbox", String(update.update_id))) return;
      if (update.callback_query) {
        const callback = update.callback_query;
        const interaction = s.get<Interaction>(
          "interactions",
          callback.data ?? "",
        );
        if (
          !interaction ||
          interaction.expires <= s.now() ||
          (interaction.oneShot && interaction.used)
        )
          this.reply(
            update.update_id,
            "Dieser Knopf ist nicht mehr aktuell. Bitte den Befehl erneut senden.",
          );
        else {
          this.action(
            interaction.action,
            update.update_id,
            callback.message?.message_id,
          );
          if (interaction.oneShot) {
            interaction.used = true;
            s.put("interactions", interaction.id, interaction);
          }
        }
      } else if (update.message?.text)
        this.command(update.message.text, update.update_id);
      s.put("inbox", String(update.update_id), {
        id: String(update.update_id),
        at: s.now(),
      });
    });
  }
  reply(key: number | string, text: string) {
    this.engine.notify("reply:" + key, { text: clip(text, 3500) });
  }
  private quotaNotice(): string {
    const used = this.engine.store
      .stats()
      .reduce((n, row) => n + Number(row.n), 0);
    return used >= this.engine.limit
      ? `Tageslimit von ${this.engine.limit} Modellaufrufen erreicht. Weiter ab 00:00 UTC; /stats zeigt die Nutzung.`
      : "";
  }
  interpret(key: number | string, payload: Record<string, unknown>) {
    this.engine.store.enqueue("interpret:" + key, "interpret", payload);
    const quota = this.quotaNotice();
    this.reply(
      key,
      quota
        ? `Anfrage gespeichert. ${quota} Du musst sie nicht erneut senden.`
        : "Anfrage erhalten. Ich bereite die Suche/Änderung vor.",
    );
  }
  command(text: string, key: number) {
    const s = this.engine.store;
    if (!text.startsWith("/")) {
      const pending = s.get<Record<string, unknown>>("pending", "owner");
      if (!pending) {
        this.reply(
          key,
          "Mit /watch oder /search starten. /watches zeigt deine Watcher.",
        );
        return;
      }
      s.delete("pending", "owner");
      if (pending.type === "edit-text") {
        const w = s.get<Watcher>("watchers", String(pending.watcherId));
        if (!w || w.revision !== pending.revision) {
          this.reply(
            key,
            "Watcher wurde inzwischen geändert. Bitte /edit erneut senden.",
          );
          return;
        }
        this.interpret(key, {
          mode: "edit",
          watcherId: w.id,
          revision: w.revision,
          original: w.original,
          amendments: [...w.amendments, text],
        });
      } else
        this.interpret(key, {
          ...pending,
          amendments: [...((pending.amendments as string[]) ?? []), text],
        });
      return;
    }
    const match = text.match(/^\/(\w+)(?:@\w+)?(?:\s+([\s\S]*))?$/);
    if (!match) return;
    const verb = match[1].toLowerCase(),
      rest = (match[2] ?? "").trim();
    if (["watch", "search", "edit", "pause", "resume", "remove"].includes(verb))
      s.delete("picker", "owner");
    if (verb === "start" || verb === "help") {
      this.reply(
        key,
        commands
          .map(
            (c) =>
              `/${c.command}${c.argument ? ` <${c.argument}>` : ""} – ${c.description}`,
          )
          .join("\n"),
      );
      return;
    }
    if (verb === "watch" || verb === "search") {
      s.delete("pending", "owner");
      if (!rest) {
        s.put("pending", "owner", {
          type: "clarify",
          mode: verb,
          original: text,
          amendments: [],
        });
        this.reply(key, "Was suchst du?");
      } else
        this.interpret(key, { mode: verb, original: text, amendments: [] });
      return;
    }
    if (verb === "watches") {
      const watchers = s.all<Watcher>("watchers");
      if (!watchers.length)
        this.reply(key, "Noch keine Watcher. Mit /watch anlegen.");
      for (let i = 0; i < watchers.length; i += 8) {
        const page = watchers.slice(i, i + 8);
        this.engine.notify(`watches:${key}:${i}`, {
          text: page
            .map(
              (w) =>
                `${w.criteria.name} · ${w.id} · ${w.active ? "aktiv" : "pausiert"}\n${clip(w.criteria.summary, 250)}`,
            )
            .join("\n\n"),
          buttons: page.flatMap((w) => {
            const run = s.latestIntroduction(w);
            const parameters = [
              this.engine.button(`Parameter · ${clip(w.criteria.name, 40)}`, {
                type: "watcher-parameters",
                watcherId: w.id,
              }),
            ];
            return run
              ? [
                  parameters,
                  [
                    {
                      ...this.engine.moreButton(run),
                      text: `Mehr anzeigen · ${clip(w.criteria.name, 40)}`,
                    },
                  ],
                ]
              : [parameters];
          }),
        });
      }
      return;
    }
    if (verb === "stats") {
      const usage = s.stats(),
        used = usage.reduce((sum, r) => sum + Number(r.n), 0),
        tokens = s.tokens();
      const stages: Record<string, string> = {
        fact_plan: "Prüfplan",
        assess: "Gesamtprüfung",
        interpret: "Anfragen",
      };
      const durations = s.durations();
      const successes = durations.filter((r) => r.state === "complete");
      const samples = successes.reduce((n, r) => n + r.n, 0);
      const seconds = (ms: number) =>
        (ms / 1000).toFixed(1).replace(".", ",") + " s";
      const timing = samples
        ? [
            `Ø erfolgreiche KI-Aufrufe: ${seconds(successes.reduce((sum, r) => sum + r.averageMs * r.n, 0) / samples)} (${samples} gemessen)`,
            ...successes.map(
              (r) =>
                `${stages[r.stage] ?? r.stage}: Ø ${seconds(r.averageMs)} · max. ${seconds(r.maxMs)} · n=${r.n}`,
            ),
          ].join("\n")
        : "Laufzeiten: noch keine abgeschlossenen Messungen";
      const listingTimes = s.listingDurations();
      const listingCount = listingTimes.reduce((n, r) => n + r.n, 0);
      const routeNames: Record<string, string> = {
        luna: "Mit Luna",
        price: "Preisfilter",
      };
      const listingTiming = listingCount
        ? `\n\nArtikelprüfung ohne Prüfplan und Warteschlange: Ø ${seconds(listingTimes.reduce((n, r) => n + r.averageMs * r.n, 0) / listingCount)} (n=${listingCount})\n${listingTimes.map((r) => `${routeNames[r.route] ?? r.route}: Ø ${seconds(r.averageMs)} · max. ${seconds(r.maxMs)} · n=${r.n}`).join("\n")}`
        : "";
      const failures = durations.filter((r) => r.state !== "complete");
      const failedSamples = failures.reduce((n, r) => n + r.n, 0);
      const failedTiming = failedSamples
        ? `\nFehlgeschlagen/abgebrochen: Ø ${seconds(failures.reduce((sum, r) => sum + r.averageMs * r.n, 0) / failedSamples)} (${failedSamples} gemessen)`
        : "";
      const jobs = s.jobs(undefined, true),
        entries = s.entryStats();
      this.reply(
        key,
        `Heute: ${used} / ${this.engine.limit} Modellaufrufe · ${Math.max(0, this.engine.limit - used)} übrig\nReset: 00:00 UTC\n${usage.map((r) => `${stages[String(r.stage)] ?? r.stage} · ${statusLabel(String(r.state))}: ${r.n}`).join("\n")}\n\n${timing}${failedTiming}${listingTiming}\nGemeldete Tokens: ${tokens.input} Eingang (${tokens.cached} gecacht), ${tokens.output} Ausgabe\n\nParallelplätze: ${this.engine.concurrency}\nAktiv: ${jobs.filter((j) => j.status === "running").length} · Wartend: ${jobs.filter((j) => j.status === "pending").length} · Fehlgeschlagen: ${jobs.filter((j) => j.status === "failed").length}\nGespeicherte Anzeigenprüfungen: ${entries.total} · akzeptiert: ${entries.accepted}\nÜbersprungene Fotos: ${entries.missing}\nBestätigte automatische Alerts: ${s.sentAlertCount()}`,
      );
      return;
    }
    if (verb === "status") {
      this.status(key);
      return;
    }
    if (!["params", "edit", "pause", "resume", "remove"].includes(verb)) {
      this.reply(key, "Unbekannter Befehl. /help zeigt die Befehle.");
      return;
    }
    s.delete("pending", "owner");
    const all = s
      .all<Watcher>("watchers")
      .filter((w) =>
        verb === "pause" ? w.active : verb === "resume" ? !w.active : true,
      );
    const candidates = all.flatMap((w) =>
      [w.id, w.criteria.name].flatMap((name) => {
        const escaped = name
          .trim()
          .split(/\s+/)
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join("\\s+");
        const prefix = rest.match(
          new RegExp(
            "^" + escaped + (verb === "edit" ? "(?:\\s+|$)" : "$"),
            "i",
          ),
        );
        return prefix
          ? [
              {
                w,
                change: rest.slice(prefix[0].length),
                length: prefix[0].length,
              },
            ]
          : [];
      }),
    );
    const max = Math.max(0, ...candidates.map((c) => c.length));
    const selected = candidates
      .filter((c) => c.length === max)
      .filter((c, i, a) => a.findIndex((x) => x.w.id === c.w.id) === i);
    if (rest && selected.length === 1)
      this.target(verb, selected[0].w, selected[0].change, key);
    else {
      const choices = selected.length ? selected.map((c) => c.w) : all;
      if (!choices.length) {
        this.reply(key, "Keine passenden Watcher vorhanden.");
        return;
      }
      const picker = String(key);
      s.put("picker", "owner", picker);
      for (let i = 0; i < choices.length; i += 10)
        this.engine.notify(`pick:${key}:${i}`, {
          text: "Welchen Watcher meinst du?",
          buttons: choices.slice(i, i + 10).map((w) => [
            this.engine.button(
              `${w.criteria.name} · ${w.id} · ${clip(w.criteria.summary, 70)}`,
              {
                type: "target",
                verb,
                watcherId: w.id,
                revision: w.revision,
                active: w.active,
                change:
                  selected.find((c) => c.w.id === w.id)?.change ??
                  (verb === "edit" ? rest : ""),
                picker,
              },
              s.now() + DAY,
              true,
            ),
          ]),
        });
    }
  }
  target(verb: string, w: Watcher, change: string, key: number | string) {
    if (verb === "params") {
      this.watcherParameters(w, key);
      return;
    }
    if (verb === "edit") {
      if (!change.trim()) {
        this.engine.store.put("pending", "owner", {
          type: "edit-text",
          watcherId: w.id,
          revision: w.revision,
        });
        this.reply(key, `Was soll sich an „${w.criteria.name}“ ändern?`);
      } else
        this.interpret(key, {
          mode: "edit",
          watcherId: w.id,
          revision: w.revision,
          original: w.original,
          amendments: [...w.amendments, change],
        });
    } else {
      this.engine.change(w, verb);
      this.reply(
        key,
        `„${w.criteria.name}“ ${verb === "remove" ? "entfernt" : verb === "pause" ? "pausiert" : "fortgesetzt. Treffer aus der Pause werden geprüft"}.`,
      );
    }
  }
  action(a: Action, key: number, messageId?: number) {
    const s = this.engine.store;
    if (a.type === "target") {
      const w = s.get<Watcher>("watchers", String(a.watcherId));
      if (
        !w ||
        w.revision !== a.revision ||
        w.active !== a.active ||
        s.get("picker", "owner") !== a.picker
      ) {
        this.reply(key, "Auswahl veraltet. Bitte den Befehl erneut senden.");
        return;
      }
      s.delete("picker", "owner");
      this.target(String(a.verb), w, String(a.change), key);
      return;
    }
    if (a.type === "location") {
      this.engine.applyInterpretation(
        String(a.interpretKey),
        a.payload as Record<string, unknown>,
        a.criteria as Criteria,
        String(a.locationId),
      );
      return;
    }
    if (a.type === "retry-delivery") {
      const d = s.get<Delivery>("outbox", String(a.deliveryId));
      if (d && ["uncertain", "failed"].includes(d.status)) {
        d.status = "pending";
        d.attempts = 0;
        d.available = s.now();
        s.put("outbox", d.id, d);
        this.reply(
          key,
          "Erneuter Versand eingeplant; bei zuvor unklarer Zustellung ist ein Duplikat möglich.",
        );
      }
      return;
    }
    if (a.type === "retry-job") {
      const j = s.job(String(a.jobId));
      if (j && j.status === "failed") {
        s.db
          .prepare(
            "UPDATE jobs SET status='pending',attempts=0,available=? WHERE id=?",
          )
          .run(s.now(), j.id);
        this.reply(key, "Erneut eingeplant.");
      }
      return;
    }
    if (a.type === "details") {
      const e = s.get<Entry>("entries", String(a.entryId));
      const run = e && s.get<Run>("runs", e.runId);
      if (!e || (run?.expires ?? e.retainedUntil ?? 0) <= s.now()) {
        this.reply(key, "Ergebnis abgelaufen. Bitte /search erneut starten.");
        return;
      }
      this.engine.notify("details:" + key, {
        text: detailText(e),
        buttons: [
          [
            {
              text: "Anzeige mit vollständiger Beschreibung",
              url: e.listing.url,
            },
          ],
        ],
      });
      return;
    }
    if (a.type === "watcher-parameters") {
      const watcher = s.get<Watcher>("watchers", String(a.watcherId));
      if (!watcher) this.reply(key, "Watcher nicht mehr vorhanden.");
      else this.watcherParameters(watcher, key);
      return;
    }
    if (a.type === "watcher-status") {
      const watcher = s.get<Watcher>("watchers", String(a.watcherId));
      if (!watcher) this.reply(key, "Watcher nicht mehr vorhanden.");
      else this.watcherRuns(watcher, key);
      return;
    }
    const run = s.get<Run>("runs", String(a.runId));
    if (!run || run.expires <= s.now()) {
      this.reply(key, "Suche abgelaufen oder nicht mehr verfügbar.");
      return;
    }
    if ((a.type === "continue" || a.type === "cancel") && run.watcherId) {
      const watcher = s.get<Watcher>("watchers", run.watcherId);
      if (!watcher || watcher.revision !== run.revision) {
        this.reply(
          key,
          "Dieser alte Suchlauf wurde durch geänderte Suchkriterien ersetzt oder sein Watcher entfernt. /watches zeigt die aktuellen Watcher.",
        );
        return;
      }
      if (!watcher.active) {
        this.reply(
          key,
          "Der Watcher ist pausiert. Mit /resume kannst du ihn wieder aktivieren.",
        );
        return;
      }
    }
    if (a.type === "more") {
      const result = this.engine.more(run, Number(a.limit));
      this.reply(
        key,
        {
          started: "Ich suche bis zu 3 weitere passende Treffer heraus.",
          pending:
            "Diese zusätzlichen Treffer wurden bereits angefragt. Nutze den Button unter einem neueren Treffer oder /watches.",
          empty:
            "Keine weiteren passenden Bestandsanzeigen gefunden. Neue Anzeigen beobachte ich weiter.",
          inactive:
            "Dieser Suchlauf ist nicht mehr aktiv. /watches zeigt deine aktuellen Watcher.",
        }[result],
      );
      return;
    }
    if (a.type === "cancel") {
      this.engine.stopRun(run);
      this.engine.notify("cancel:" + key, {
        text: "Suche abgebrochen. Gefundene Ergebnisse bleiben verfügbar.",
        buttons: [
          [
            this.engine.button(
              "Treffer ansehen",
              { type: "page", runId: run.id, index: 0 },
              run.expires,
            ),
            this.engine.button(
              "Fortsetzen",
              { type: "continue", runId: run.id },
              run.expires,
            ),
          ],
        ],
      });
      return;
    }
    if (a.type === "continue") {
      this.engine.resume(run);
      this.reply(key, "Fortsetzung angefragt; /status zeigt den Fortschritt.");
      return;
    }
    const entries = this.engine.entries(run.id);
    if (!entries.length) {
      this.reply(
        key,
        `Bisher keine akzeptierten Treffer. Status: ${statusLabel(run.status)}.`,
      );
      return;
    }
    const index = Math.min(
      Math.max(0, Number(a.index) || 0),
      entries.length - 1,
    );
    if (a.type === "page") {
      const m = this.engine.card(entries[index], run, index);
      // Only edit photo messages originating from this browser, not arbitrary text menus.
      const previous =
        messageId === undefined
          ? undefined
          : s.deliveryBy("telegramId", messageId);
      if (previous?.message.photo && m.photo) {
        m.editId = messageId;
        m.photoEdit = true;
      }
      this.engine.notify("page:" + key, m);
      return;
    }
    if (a.type === "index") {
      const page = Math.floor(index / 10) * 10;
      this.engine.notify("index:" + key, {
        text:
          `Treffer ${page + 1}–${Math.min(page + 10, entries.length)} von ${entries.length}\n` +
          entries
            .slice(page, page + 10)
            .map(
              (e, i) =>
                `${page + i + 1}. ${clip(e.listing.title, 140)} · ${e.listing.price ?? "?"} €`,
            )
            .join("\n"),
        buttons: [
          ...entries
            .slice(page, page + 10)
            .map((_, i) => [
              this.engine.button(
                `Treffer ${page + i + 1}`,
                { type: "page", runId: run.id, index: page + i },
                run.expires,
              ),
            ]),
          [
            this.engine.button(
              "← Liste",
              { type: "index", runId: run.id, index: Math.max(0, page - 10) },
              run.expires,
            ),
            this.engine.button(
              "Liste →",
              {
                type: "index",
                runId: run.id,
                index: Math.min(entries.length - 1, page + 10),
              },
              run.expires,
            ),
          ],
        ],
      });
    }
  }
  watcherParameters(w: Watcher, key: number | string) {
    const c = w.criteria;
    const text = [
      `${c.name} · ${w.id} · ${w.active ? "aktiv" : "pausiert"}`,
      ...c.queries.map((q, i) => `${i + 1}. ${q}`),
      `Preisfilter: ${c.maxPrice === null ? "kein Höchstpreis" : `${c.maxPrice} EUR Artikelpreis`}`,
      `Ortsfilter: ${w.locationId ? `${c.location ?? "Gespeicherter Ort"} · Orts-ID ${w.locationId} · ${c.radiusKm === null ? "ohne Radiusangabe" : `${c.radiusKm} km`}` : "kein Ortsfilter"}`,
      "Sortierung: neueste zuerst · Angebote",
      ...(w.locationId
        ? [
            "Der Kleinanzeigen-Ortsfilter begrenzt auch Angebote mit Versand auf dieses Gebiet.",
          ]
        : []),
      `Intervall: ${c.intervalMinutes} Minuten`,
      `Nächste Suche: ${w.active ? this.statusTime(w.next) : "pausiert"}`,
      "",
      `Deutschlandweiter Versand als Alternative: ${c.nationwideShipping ? "ja" : "nicht separat gespeichert"}`,
      "KI-Prüfung nach dem Abruf",
      "Währung: EUR",
      c.summary,
      `Budgetbewertung: ${c.totalBudget ? "inklusive Versand" : "Artikelpreis; Versand separat"}`,
      `Schnäppchen erforderlich: ${c.bargain ? "ja" : "nein"}`,
      "Anforderungen / Präferenzen:",
      ...(c.requirements.length
        ? c.requirements.map((r) => `• ${r}`)
        : ["Keine weiteren gespeichert."]),
      "Zwingende Anforderungen (positive Belege erforderlich):",
      ...(c.nonNegotiables?.length
        ? c.nonNegotiables.map(
            (r) =>
              `• ${r.requirement}${r.research ? " [Web-Belege erforderlich]" : ""}`,
          )
        : ["Keine separat gespeichert."]),
      "",
      "Ursprüngliche Anfrage:",
      w.original,
      "Änderungen:",
      ...(w.amendments.length
        ? w.amendments.map((a, i) => `${i + 1}. ${a}`)
        : ["Keine."]),
    ].join("\n");
    // Preserve every saved parameter, including long requests, across messages.
    const characters = Array.from(text);
    for (let i = 0; i < characters.length; i += 1900)
      this.engine.notify(`parameters:${key}:${i}`, {
        text: characters.slice(i, i + 1900).join(""),
      });
  }
  private statusTime(time: number) {
    return (
      new Intl.DateTimeFormat("de-DE", {
        timeZone: "UTC",
        day: "2-digit",
        month: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }).format(new Date(time)) + " UTC"
    );
  }
  private jobStatus(jobs: Job[], label: string, quotaPaused: boolean) {
    const running = jobs.filter((j) => j.status === "running").length;
    const pending = jobs.filter((j) => j.status === "pending");
    const failed = jobs.filter((j) => j.status === "failed").length;
    const parts: string[] = [];
    if (running) parts.push(`${running} laufen`);
    if (pending.length) {
      const next = pending.reduce((a, b) =>
        a.available <= b.available ? a : b,
      );
      parts.push(`${pending.length} warten`);
      if (
        next.available > this.engine.store.now() &&
        !(quotaPaused && next.lastError === "daily_limit")
      )
        parts.push(`automatisch ab ${this.statusTime(next.available)}`);
    }
    if (failed)
      parts.push(`${failed} fehlgeschlagen · Fortsetzen erforderlich`);
    return `${label}: ${parts.join(" · ") || "keine offenen Prüfungen"}`;
  }
  private runButtons(run: RunView, jobs: Job[], title: string): Button[] {
    return [
      this.engine.button(
        title,
        { type: "page", runId: run.id, index: 0 },
        run.expires,
      ),
      ...(run.status === "canceled" ||
      run.queries.some((q) => q.limited) ||
      jobs.some((j) => j.status === "failed")
        ? [
            this.engine.button(
              "Fortsetzen",
              { type: "continue", runId: run.id },
              run.expires,
            ),
          ]
        : []),
      ...(jobs.some((j) => j.status === "pending" || j.status === "running")
        ? [
            this.engine.button(
              "Stop",
              { type: "cancel", runId: run.id },
              run.expires,
            ),
          ]
        : []),
    ];
  }
  private watcherRuns(watcher: Watcher, key: number) {
    const s = this.engine.store;
    const jobs = s.jobs(undefined, true);
    const selected = s.watcherWorkRuns(watcher);
    const names = {
      initial: "Erste Suche",
      edit: "Nach Änderung",
      poll: "Reguläre Suche",
      catchup: "Nachholsuche",
      search: "Einmalsuche",
    };
    const quotaPaused = !!this.quotaNotice();
    for (let i = 0; i < Math.max(1, selected.length); i += 8) {
      const page = selected.slice(i, i + 8);
      this.engine.notify(`watcher-runs:${key}:${i}`, {
        text: `${clip(watcher.criteria.name, 120)}\n${watcher.active ? "" : "Pausiert\n"}${quotaPaused ? this.quotaNotice() + "\n\n" : ""}${
          page
            .map((r) => {
              const ownJobs = jobs.filter((j) => j.runId === r.id);
              const error = ownJobs.find(
                (j) => j.kind === "scan" && j.lastError,
              );
              const sourceStatus = `Kleinanzeigen: ${error ? error.lastError : r.queries.every((q) => q.done) ? "Abruf abgeschlossen" : "Abruf offen"}`;
              return `${names[r.kind]} · ${this.statusTime(r.created)}\n${sourceStatus}\n${r.status === "canceled" ? "Suchlauf beendet" : this.jobStatus(ownJobs, "Arbeit", quotaPaused)}${r.queries.some((q) => q.limited) ? "\nQuelle: Ergebnisliste unvollständig" : ""}`;
            })
            .join("\n\n") || "Noch keine Suchläufe."
        }`,
        buttons: page.map((r) =>
          watcher.active
            ? this.runButtons(
                r,
                jobs.filter((j) => j.runId === r.id),
                `Treffer · ${this.statusTime(r.created)}`,
              )
            : [
                this.engine.button(
                  `Treffer · ${this.statusTime(r.created)}`,
                  { type: "page", runId: r.id, index: 0 },
                  r.expires,
                ),
              ],
        ),
      });
    }
  }
  status(key: number) {
    const s = this.engine.store;
    const watchers = s.all<Watcher>("watchers");
    const allJobs = s.jobs(undefined, true);
    const runs = s.overviewRuns(watchers);
    const quotaPaused = !!this.quotaNotice();
    const blocks: { text: string; buttons: Button[][] }[] = watchers.map(
      (w) => {
        const own = runs.filter(
          (r) => r.watcherId === w.id && r.revision === w.revision,
        );
        const openIds = new Set(
          own
            .filter((r) => r.status !== "complete" && r.status !== "canceled")
            .map((r) => r.id),
        );
        const jobs = allJobs.filter((j) => openIds.has(j.runId));
        const scans = jobs.filter(
          (j) =>
            j.kind === "scan" &&
            ["running", "pending", "failed"].includes(j.status),
        );
        const latest = own
          .filter(
            (r) => r.status !== "canceled" && r.queries.every((q) => q.done),
          )
          .reverse()
          .sort((a, b) => b.created - a.created)[0];
        const lines = !w.active
          ? ["pausiert"]
          : [
              scans.length
                ? this.jobStatus(scans, "Suche", quotaPaused)
                : `Nächste Suche: ${this.statusTime(Math.max(s.now(), w.next))}`,
              this.jobStatus(
                jobs.filter((j) => j.kind === "evaluate"),
                "KI",
                quotaPaused,
              ),
              ...(latest?.queries.some((q) => q.limited)
                ? ["Quelle: Ergebnisliste unvollständig"]
                : []),
            ];
        return {
          text: `${clip(w.criteria.name, 120)} · ${w.id}\n${lines.join("\n")}`,
          buttons: [
            [
              this.engine.button(`Details · ${clip(w.criteria.name, 45)}`, {
                type: "watcher-status",
                watcherId: w.id,
              }),
            ],
          ],
        };
      },
    );
    for (const run of runs.filter(
      (r) => !r.watcherId && r.status !== "complete",
    )) {
      const jobs = allJobs.filter((j) => j.runId === run.id);
      blocks.push({
        text: `Einmalsuche: ${clip(run.criteria.name, 120)}\n${run.status === "canceled" ? "beendet" : this.jobStatus(jobs, "Arbeit", quotaPaused)}${run.queries.some((q) => q.limited) ? "\nQuelle: Ergebnisliste unvollständig" : ""}`,
        buttons: [
          this.runButtons(
            run,
            jobs,
            "Treffer · " + clip(run.criteria.name, 45),
          ),
        ],
      });
    }
    const pendingRequests = allJobs.filter(
      (j) =>
        j.kind === "interpret" && ["pending", "running"].includes(j.status),
    ).length;
    const incidents = s.all<{ code: string }>("incidents");
    const header = [
      `Watcher: ${watchers.filter((w) => w.active).length} aktiv · ${watchers.filter((w) => !w.active).length} pausiert`,
      ...(quotaPaused
        ? [
            `Tageslimit ${this.engine.limit} erreicht · KI weiter ab ${this.statusTime(Date.parse(new Date(s.now()).toISOString().slice(0, 10)) + DAY)}`,
          ]
        : []),
      ...(pendingRequests
        ? [`Anfragen: ${pendingRequests} warten auf Bearbeitung`]
        : []),
      ...incidents.map((i) =>
        i.code === "kleinanzeigen_ip_blocked"
          ? "Kleinanzeigen: IP-Bereich vorübergehend gesperrt; automatische Wiederholung nach der Wartezeit."
          : `Störung: ${i.code}`,
      ),
    ].join("\n");
    for (let i = 0; i < Math.max(1, blocks.length); i += 8) {
      const page = blocks.slice(i, i + 8);
      this.engine.notify(i ? `status-watchers:${key}:${i}` : `reply:${key}`, {
        text: [i ? undefined : header, ...page.map((b) => b.text)]
          .filter(Boolean)
          .join("\n\n"),
        buttons: page.flatMap((b) => b.buttons),
      });
    }
    const failed = s.deliveries(["failed", "uncertain"]);
    for (let i = 0; i < failed.length; i += 10)
      this.engine.notify(`status-send:${key}:${i}`, {
        text: "Ungeklärte Zustellungen",
        buttons: failed
          .slice(i, i + 10)
          .map((d) => [
            this.engine.button(
              `${d.id} · erneut senden`,
              { type: "retry-delivery", deliveryId: d.id },
              undefined,
              true,
            ),
          ]),
      });
    const jobs = allJobs.filter(
      (j) => j.kind === "interpret" && j.status === "failed",
    );
    if (jobs.length)
      this.engine.notify("status-jobs:" + key, {
        text: "Unterbrochene Anfragen",
        buttons: jobs
          .slice(0, 10)
          .map((j) => [
            this.engine.button(
              j.id,
              { type: "retry-job", jobId: j.id },
              undefined,
              true,
            ),
          ]),
      });
  }
}
