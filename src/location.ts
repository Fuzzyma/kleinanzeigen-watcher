// Public source area centres; never represent these as exact pickup addresses.
export interface LocationArea {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  radiusKm: number | null;
}
type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {};
const scalar = (v: unknown): string =>
  typeof v === "string" || typeof v === "number"
    ? String(v)
    : String(obj(v).value ?? "");
export function sourceArea(value: unknown): LocationArea | undefined {
  const v = obj(value),
    lat = scalar(v.latitude),
    lon = scalar(v.longitude),
    radius = scalar(v.radius);
  if (!lat.trim() || !lon.trim()) return;
  const latitude = Number(lat),
    longitude = Number(lon),
    radiusKm = radius.trim() ? Number(radius) : null;
  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    Math.abs(latitude) > 90 ||
    Math.abs(longitude) > 180 ||
    (radiusKm !== null && (!Number.isFinite(radiusKm) || radiusKm < 0))
  )
    return;
  return {
    id: scalar(v.id),
    name: scalar(v["localized-name"] ?? v.name),
    latitude,
    longitude,
    radiusKm,
  };
}
export function sourceAreas(raw: unknown): LocationArea[] {
  const result: LocationArea[] = [];
  function visit(v: unknown) {
    if (Array.isArray(v)) {
      v.forEach(visit);
      return;
    }
    const o = obj(v),
      area = sourceArea(o);
    if (area) result.push(area);
    for (const [k, x] of Object.entries(o))
      if (
        k === "location" ||
        k === "locations" ||
        k === "value" ||
        k.startsWith("{")
      )
        visit(x);
  }
  visit(raw);
  return [...new Map(result.map((a) => [a.id, a])).values()];
}
export function distanceKm(
  a: Pick<LocationArea, "latitude" | "longitude">,
  b: Pick<LocationArea, "latitude" | "longitude">,
): number {
  for (const p of [a, b])
    if (
      !Number.isFinite(p.latitude) ||
      !Number.isFinite(p.longitude) ||
      Math.abs(p.latitude) > 90 ||
      Math.abs(p.longitude) > 180
    )
      throw new Error("Invalid coordinates");
  const rad = (n: number) => (n * Math.PI) / 180;
  const h =
    Math.sin(rad(b.latitude - a.latitude) / 2) ** 2 +
    Math.cos(rad(a.latitude)) *
      Math.cos(rad(b.latitude)) *
      Math.sin(rad(b.longitude - a.longitude) / 2) ** 2;
  return (
    6371.0088 *
    2 *
    Math.atan2(Math.sqrt(Math.min(1, h)), Math.sqrt(Math.max(0, 1 - h)))
  );
}
export function pickupDistance(
  origin: LocationArea | undefined,
  destination: LocationArea | undefined,
  limitKm: number,
) {
  if (!Number.isFinite(limitKm) || limitKm <= 0)
    throw new Error("Invalid pickup radius");
  if (!origin || !destination)
    return {
      status: "unavailable" as const,
      limitKm,
      reason: "No unambiguous source coordinates",
    };
  const centreKm = distanceKm(origin, destination);
  const spread = destination.radiusKm;
  if (spread === null)
    return {
      status: "uncertain" as const,
      centreKm,
      limitKm,
      reason: "Source area has no size estimate",
    };
  if (!Number.isFinite(spread) || spread < 0)
    throw new Error("Invalid area radius");
  const estimatedMinKm = Math.max(0, centreKm - spread),
    estimatedMaxKm = centreKm + spread;
  return {
    status:
      estimatedMaxKm <= limitKm
        ? ("within" as const)
        : estimatedMinKm > limitKm
          ? ("outside" as const)
          : ("uncertain" as const),
    centreKm,
    estimatedMinKm,
    estimatedMaxKm,
    limitKm,
    reason:
      "Distance from saved source centre; destination radius is a source area estimate, not a verified pickup-address bound",
  };
}

export function sourceLocationOptions(
  raw: unknown,
  query: string,
): { id: string; name: string; requiresConfirmation?: boolean }[] {
  let root = obj(raw);
  const envelope = Object.keys(root).find((k) => k.startsWith("{"));
  if (envelope) root = obj(obj(root[envelope]).value);
  else root = obj(root.value ?? root);
  const asList = (v: unknown): unknown[] =>
    Array.isArray(v) ? v : v === undefined ? [] : [v];
  const roots = asList(root.location ?? obj(root.locations).location).map(obj);
  const all: Obj[] = [];
  const visit = (v: Obj) => {
    all.push(v);
    asList(v.location).map(obj).forEach(visit);
  };
  roots.forEach(visit);
  const norm = (s: string) =>
    s
      .toLocaleLowerCase()
      .replace(/[(),-]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const q = norm(query),
    words = q.split(" "),
    postal = /\b\d{5}\b/.test(q);
  const valid = all.filter(
    (v) => /^\d+$/.test(scalar(v.id)) && scalar(v["localized-name"] ?? v.name),
  );
  const exact = valid.filter((v) =>
    [scalar(v["id-name"]), scalar(v["localized-name"] ?? v.name)].some(
      (s) => norm(s) === q,
    ),
  );
  const contextual = valid.filter((v) => {
    const name = scalar(v["localized-name"] ?? v.name),
      short = scalar(v["id-name"]);
    if (!postal && /^\d{5}\b/.test(name)) return false;
    const region = asList(obj(v.regions).region).map((r) =>
      scalar(obj(r)["localized-name"] ?? obj(r).name),
    );
    const terms = new Set(norm([name, short, ...region].join(" ")).split(" "));
    return words.every((word) => terms.has(word));
  });
  const matches = exact.length ? exact : contextual;
  const selected = matches.length ? matches : roots;
  return [
    ...new Map(
      selected.map((v) => [
        scalar(v.id),
        {
          id: scalar(v.id),
          name: scalar(v["localized-name"] ?? v.name),
          ...(!matches.length ? { requiresConfirmation: true } : {}),
        },
      ]),
    ).values(),
  ].filter((v) => /^\d+$/.test(v.id) && v.name);
}
