import { test } from "node:test";
import assert from "node:assert/strict";
import {
  sourceArea,
  sourceAreas,
  distanceKm,
  pickupDistance,
} from "../src/location.ts";
const origin = {
  id: "7002",
  name: "Altona",
  latitude: 53.5505,
  longitude: 9.9265,
  radiusKm: 2.88,
};
test("source coordinates require explicit finite values and retain uncertainty", () => {
  assert.equal(
    sourceArea({ latitude: { value: "" }, longitude: "10" }),
    undefined,
  );
  assert.equal(sourceArea({ latitude: "91", longitude: "10" }), undefined);
  const child = {
    id: "7003",
    "localized-name": { value: "20095 Altstadt" },
    latitude: { value: "53.5505" },
    longitude: { value: "10.0014" },
    radius: { value: "0.89" },
  };
  const areas = sourceAreas({
    "{schema}locations": { value: { location: [child, child] } },
  });
  assert.equal(areas.length, 1);
  assert.equal(areas[0].radiusKm, 0.89);
  assert.equal(sourceArea({ ...child, radius: undefined })?.radiusKm, null);
});
test("distance uses coordinates and does not treat a near-boundary district centre as an exact address", () => {
  const destination = {
    id: "7003",
    name: "20095 Altstadt",
    latitude: 53.5505,
    longitude: 10.0014,
    radiusKm: 0.89,
  };
  assert.ok(
    distanceKm(origin, destination) > 4.9 &&
      distanceKm(origin, destination) < 5,
  );
  assert.equal(pickupDistance(origin, destination, 5).status, "uncertain");
  assert.equal(
    pickupDistance(origin, { ...origin, radiusKm: 1 }, 5).status,
    "within",
  );
  assert.equal(
    pickupDistance(origin, { ...destination, longitude: 14 }, 5).status,
    "outside",
  );
  assert.equal(pickupDistance(origin, undefined, 5).status, "unavailable");
  assert.equal(
    pickupDistance(origin, { ...destination, radiusKm: null }, 5).status,
    "uncertain",
  );
  assert.throws(() => distanceKm(origin, { latitude: NaN, longitude: 1 }));
});

test("compound place queries resolve nested district names rather than silently selecting the city", async () => {
  const { sourceLocationOptions } = await import("../src/location.ts");
  const raw = {
    location: [
      {
        id: "7001",
        "id-name": "Hamburg",
        "localized-name": "Hamburg",
        location: [
          {
            id: "7002",
            "id-name": "Altona",
            "localized-name": "Altona (Mitte)",
            regions: { region: [{ "localized-name": "Hamburg" }] },
            location: [
              {
                id: "7004",
                "id-name": "22765",
                "localized-name": "22765 Altona",
                regions: { region: [{ "localized-name": "Hamburg" }] },
              },
            ],
          },
        ],
      },
    ],
  };
  assert.deepEqual(sourceLocationOptions(raw, "Hamburg Altona"), [
    { id: "7002", name: "Altona (Mitte)" },
  ]);
  assert.deepEqual(sourceLocationOptions(raw, "Hamburg-Altona"), [
    { id: "7002", name: "Altona (Mitte)" },
  ]);
  assert.deepEqual(sourceLocationOptions(raw, "Hamburg"), [
    { id: "7001", name: "Hamburg" },
  ]);
  assert.deepEqual(sourceLocationOptions(raw, "22765"), [
    { id: "7004", name: "22765 Altona" },
  ]);
  assert.equal(
    sourceLocationOptions(raw, "Hamburg Unbekannt")[0].requiresConfirmation,
    true,
  );
});
