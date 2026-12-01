import { test } from "node:test";
import assert from "node:assert/strict";
import type { Entry } from "../src/domain.ts";
import { caption, detailText } from "../src/presentation.ts";

function laptop(): Entry {
  return {
    id: "run:1",
    runId: "run",
    stage: "done",
    accepted: true,
    listing: {
      id: "1",
      url: "https://www.kleinanzeigen.de/s-anzeige/1",
      title: "Dell Latitude 5400 14&quot;",
      description: "Working laptop\n".repeat(5000),
      price: 130,
      priceType: "FIXED",
      currency: "EUR",
      location: "22303 Winterhude",
      published: 0,
      images: [],
      attributes: [],
      shipping: "notebooks.versand: nein",
    },
    fit: {
      outcome: "match",
      reasons: ["Für Linux geeignet"],
      uncertainties: [],
      reviewed: [],
      card: {
        title: "Dell Latitude 5400 14&quot;",
        facts: [
          { label: "CPU", value: "i5-8265U", source: "description" },
          { label: "RAM", value: "16 GB", source: "description" },
          { label: "SSD", value: "256 GB NVMe", source: "description" },
        ],
        condition: "Funktionsfähig laut Anzeige; normale Gebrauchsspuren.",
        suitability: "Vier CPU-Kerne und 16 GB RAM für mehrere Agent-Prozesse.",
        risks: ["Akku hält laut Verkäufer nur 30 Minuten."],
      },
    },
    value: {
      rating: "fair",
      estimated: true,
      rationale: "Ausstattung und kurzer Akkubetrieb berücksichtigt.",
      sources: [],
      comparison: {
        low: 110,
        high: 150,
        basis: "estimate",
        note: "Fair; der schwache Akku drückt den Wert.",
      },
    },
  };
}
test("compact card includes buying facts, condition, material risks and an explicit estimated range", () => {
  const entry = laptop();
  const text = caption(entry);
  assert.ok(!text.startsWith("["));
  for (const expected of [
    'Dell Latitude 5400 14" · 130 €',
    "i5-8265U",
    "16 GB",
    "256 GB NVMe",
    "22303 Winterhude",
    "Nur Abholung",
    "Zustand:",
    "Passt:",
    "Achtung: Akku",
    "110–150 € (geschätzt)",
    "Fairer Preis",
  ])
    assert.ok(text.includes(expected), expected);
  assert.doesNotMatch(
    text,
    /&quot;|notebooks\.|…|Watcher:|unabhängig verifiziert/,
  );
  assert.ok(text.length <= 1024);
  const details = detailText(entry);
  assert.match(details, /CPU: i5-8265U \(Anzeige\)/);
  assert.doesNotMatch(details, /Working laptop/);
});
test("maximum-sized card and evidence stay within Telegram limits without cutting sentences", () => {
  const entry = laptop();
  const c = entry.fit!.card!;
  c.title = "T".repeat(90);
  c.facts = Array.from({ length: 3 }, () => ({
    label: "L".repeat(16),
    value: "V".repeat(32),
    source: "inference",
  }));
  c.condition = "C".repeat(80);
  c.suitability = "S".repeat(90);
  c.risks = ["R".repeat(70), "R".repeat(70)];
  entry.listing.location = "O".repeat(55);
  entry.listing.shipping = "S".repeat(50);
  entry.value!.comparison!.note = "N".repeat(80);
  entry.value!.rationale = "B".repeat(550);
  entry.value!.sources = Array.from({ length: 6 }, () => ({
    kind: "used_asking",
    identity: "I".repeat(100),
    price: 150,
    url: "https://example.com/" + "a".repeat(220),
  }));
  entry.fit!.references = Array.from({ length: 3 }, () => ({
    claim: "F".repeat(100),
    url: "https://example.com/" + "f".repeat(220),
  }));
  const text = caption(entry, "W".repeat(60), "1000/1000");
  assert.ok(text.length <= 1024, String(text.length));
  assert.ok(detailText(entry).length <= 4096, String(detailText(entry).length));
  assert.ok(text.includes(c.condition));
  assert.ok(text.includes(c.risks[1]));
  assert.doesNotMatch(text, /…/);
});
test("legacy long text gets a complete fallback rather than clipped sentences", () => {
  const entry = laptop();
  delete entry.fit!.card;
  entry.fit!.reasons = ["Langer Text. ".repeat(1000)];
  delete entry.value!.comparison;
  assert.ok(caption(entry).length <= 1024);
  assert.ok(detailText(entry).length <= 4096);
  assert.doesNotMatch(caption(entry), /…/);
  assert.match(caption(entry), /keine belastbare Spanne/);
});

test("researched facts show their sources in Details without expanding the alert", () => {
  const entry = laptop();
  const before = caption(entry);
  entry.fit!.references = [
    {
      claim: "Modell vorgestellt: 2019 (Beispiel)",
      url: "https://example.com/manufacturer-specification",
    },
  ];
  assert.equal(caption(entry), before);
  assert.match(detailText(entry), /Nachgeschlagen:/);
  assert.match(detailText(entry), /Modell vorgestellt: 2019/);
  assert.match(
    detailText(entry),
    /https:\/\/example.com\/manufacturer-specification/,
  );
});

test("alerts display seller location and explicitly label missing locations", () => {
  const entry = laptop();
  entry.listing.location = "Cassano D'Adda, Italien";
  assert.match(caption(entry), /📍 Cassano D'Adda, Italien/);
  entry.listing.location = "";
  assert.match(caption(entry), /📍 Ort nicht angegeben/);
});
