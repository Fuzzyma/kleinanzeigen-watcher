import { test } from "node:test";
import assert from "node:assert/strict";
import {
  sourceArea,
  sourceAreas,
  distanceKm,
  pickupDistance,
} from "../src/location.ts";
const origin = {
  id: "3503",
  name: "Wedding",
  latitude: 52.54783,
  longitude: 13.35472,
  radiusKm: 2.88,
};
test("source coordinates require explicit finite values and retain uncertainty", () => {
  assert.equal(
    sourceArea({ latitude: { value: "" }, longitude: "13" }),
    undefined,
  );
  assert.equal(sourceArea({ latitude: "91", longitude: "13" }), undefined);
  const child = {
    id: "3347",
    "localized-name": { value: "10585 Charlottenburg" },
    latitude: { value: "52.515106" },
    longitude: { value: "13.3053055" },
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
    id: "3347",
    name: "10585 Charlottenburg",
    latitude: 52.515106,
    longitude: 13.3053055,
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
        id: "3331",
        "id-name": "Berlin",
        "localized-name": "Berlin",
        location: [
          {
            id: "3503",
            "id-name": "Wedding",
            "localized-name": "Wedding (Mitte)",
            regions: { region: [{ "localized-name": "Berlin" }] },
            location: [
              {
                id: "9665",
                "id-name": "13351",
                "localized-name": "13351 Wedding",
                regions: { region: [{ "localized-name": "Berlin" }] },
              },
            ],
          },
        ],
      },
    ],
  };
  assert.deepEqual(sourceLocationOptions(raw, "Berlin Wedding"), [
    { id: "3503", name: "Wedding (Mitte)" },
  ]);
  assert.deepEqual(sourceLocationOptions(raw, "Berlin-Wedding"), [
    { id: "3503", name: "Wedding (Mitte)" },
  ]);
  assert.deepEqual(sourceLocationOptions(raw, "Berlin"), [
    { id: "3331", name: "Berlin" },
  ]);
  assert.deepEqual(sourceLocationOptions(raw, "13351"), [
    { id: "9665", name: "13351 Wedding" },
  ]);
  assert.equal(
    sourceLocationOptions(raw, "Berlin Unbekannt")[0].requiresConfirmation,
    true,
  );
});
