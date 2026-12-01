import { decodeHTML } from "entities";
import type { Entry } from "./domain.ts";
import { valueLabel } from "./domain.ts";

export const plain = (text: string) =>
  decodeHTML(text).replace(/\s+/g, " ").trim();
const field = (text: string | undefined, limit: number, fallback: string) => {
  const clean = plain(text ?? "");
  return clean && clean.length <= limit ? clean : fallback;
};
export function shippingLabel(value: string) {
  const text = plain(value);
  if (/^(?:[a-z_]+\.)?versand:\s*(?:nein|no|false)$/i.test(text))
    return "Nur Abholung";
  if (/^(?:[a-z_]+\.)?versand:\s*(?:ja|yes|true)$/i.test(text))
    return "Versand möglich";
  return field(text, 50, "Versand: siehe Anzeige");
}
export function priceLines(entry: Entry): string[] {
  const value = entry.value;
  if (!value) return ["Preisvergleich: noch offen"];
  const comparison = value.comparison;
  if (
    comparison &&
    comparison.low !== null &&
    comparison.high !== null &&
    comparison.low >= 0 &&
    comparison.high >= comparison.low &&
    comparison.basis !== "none"
  ) {
    const basis = {
      used_asking: "Angebote",
      sold: "Verkäufe",
      estimate: "geschätzt",
    }[comparison.basis];
    return [
      `Gebrauchtwert: ${comparison.low}–${comparison.high} € (${basis})`,
      `${valueLabel(value.rating)} · ${field(comparison.note, 80, "Begründung in Details")}`,
    ];
  }
  return [
    "Preisvergleich: keine belastbare Spanne",
    field(comparison?.note, 80, "Einschätzung und Quellen in Details"),
  ];
}
export function caption(
  entry: Entry,
  watchNames?: string,
  position?: string,
): string {
  const l = entry.listing,
    c = entry.fit?.card;
  const facts =
    c?.facts
      .map(
        (f) =>
          `${field(f.label, 16, "Merkmal")}: ${field(f.value, 32, "k. A.")}${f.source === "inference" ? " (vermutlich)" : ""}`,
      )
      .join(" · ") || "Technische Angaben: siehe Details";
  const lines = [
    `${field(c?.title ?? l.title, 90, "Anzeige – vollständiger Titel in Details")} · ${l.price === null ? "Preis offen" : l.price + " €"}`,
    facts,
    `📍 ${field(l.location, 55, "Ort nicht angegeben")} · ${shippingLabel(l.shipping)}`,
    `Zustand: ${field(c?.condition, 80, "siehe Beschreibung und Fotos")}`,
    `Passt: ${field(c?.suitability, 90, "Begründung in Details")}`,
    ...(c?.risks ?? []).map(
      (r) =>
        `Achtung: ${field(r, 70, "Kaufentscheidende Einschränkung – siehe Details")}`,
    ),
    ...priceLines(entry),
    ...(watchNames
      ? [`Suche: ${field(watchNames, 60, "mehrere Suchaufträge")}`]
      : []),
    ...(position ? [position] : []),
  ];
  // Whole fields have explicit limits; never cut a sentence to meet Telegram's caption limit.
  return lines.join("\n");
}
export function detailText(entry: Entry): string {
  const c = entry.fit?.card,
    v = entry.value;
  const provenance = {
    description: "Anzeige",
    photo: "Foto",
    web: "Quelle",
    inference: "Einschätzung",
    unknown: "unbekannt",
  };
  const facts = c?.facts
    .map(
      (f) => `${plain(f.label)}: ${plain(f.value)} (${provenance[f.source]})`,
    )
    .join("\n");
  const references = entry.fit?.references?.slice(0, 3) ?? [];
  const sources = v?.sources
    .slice(0, references.length ? 3 : 6)
    .map(
      (s) =>
        `${{ new_asking: "Neupreisangebot", used_asking: "Gebrauchtangebot", sold: "Verkaufspreis", historical: "Historischer Preis" }[s.kind]}: ${s.price ?? "?"} € · ${field(s.identity, 100, "Vergleichsangebot")}\n${field(s.url, 240, "Quellenlink zu lang")}`,
    )
    .join("\n\n");
  return [
    field(c?.title ?? entry.listing.title, 150, "Anzeige"),
    facts,
    `Zustand: ${plain(c?.condition ?? "Siehe Anzeige")}`,
    `Eignung: ${field(c?.suitability ?? entry.fit?.reasons.join("; "), 400, "Siehe Anzeige")}`,
    ...(c?.risks ?? []).map((r) => `Achtung: ${plain(r)}`),
    priceLines(entry).join("\n"),
    field(
      v?.rationale,
      550,
      "Ausführliche Preisbegründung nicht kompakt verfügbar.",
    ),
    references.length
      ? "Nachgeschlagen:\n" +
        references
          .map(
            (r) =>
              `${field(r.claim, 100, "Angabe siehe Quelle")}\n${field(r.url, 240, "Quellenlink zu lang")}`,
          )
          .join("\n\n")
      : "",
    sources,
    `Fotos geprüft: ${entry.fit?.reviewed.length ?? 0}; nicht verfügbar: ${entry.missing?.length ?? 0}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}
