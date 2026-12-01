import type { Source } from "../source.ts";
import { boundedBody } from "../http.ts";
import { decodeHTML } from "entities";
import sharp from "sharp";
import { sourceArea, sourceAreas, sourceLocationOptions } from "../location.ts";
import { plain, shippingLabel } from "../presentation.ts";
import { WorkError } from "../domain.ts";
import type { Criteria, Listing } from "../domain.ts";
type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {};
const list = (v: unknown): unknown[] =>
  Array.isArray(v) ? v : v === undefined || v === null ? [] : [v];
function scalar(v: unknown): string {
  if (typeof v === "string" || typeof v === "number") return String(v);
  const o = obj(v);
  return o.value !== undefined ? scalar(o.value) : "";
}
function unbox(v: unknown): Obj {
  const o = obj(v);
  const key = Object.keys(o).find((k) => k.startsWith("{"));
  return key ? obj(obj(o[key]).value) : obj(o.value ?? o);
}
function links(v: unknown): Obj[] {
  return list(obj(v).link ?? v).map(obj);
}
export function parseListing(raw: unknown): Listing {
  const a = obj(raw);
  const key = scalar(a.id);
  if (!/^\d+$/.test(key)) throw new WorkError("invalid_listing_shape");
  const web = links(a.link).find(
    (l) =>
      ["self-public", "canonical", "canonicalUrl", "web"].includes(
        scalar(l.rel),
      ) || scalar(l.href).includes("www.kleinanzeigen.de/s-anzeige/"),
  );
  const url = publicUrl(
    scalar(web?.href) || `https://www.kleinanzeigen.de/s-anzeige/${key}`,
  );
  const priceObj = obj(a.price);
  const amount = scalar(priceObj.amount ?? priceObj.value);
  const price =
    amount.trim() !== "" && Number.isFinite(Number(amount))
      ? Number(amount)
      : null;
  const pics = list(obj(a.pictures).picture);
  const images = pics.flatMap((p) => {
    const choices = links(obj(p).link);
    const selected = ["XXL", "extraLarge", "large", "canonicalUrl", "teaser"]
      .map((rel) => choices.find((l) => scalar(l.rel) === rel))
      .find(Boolean);
    try {
      return selected ? [publicUrl(scalar(selected.href), true)] : [];
    } catch {
      return [];
    }
  });
  const areaCandidates = list(obj(a.locations).location)
    .map(sourceArea)
    .filter((p) => p !== undefined);
  const locations = list(obj(a.locations).location)
    .map((l) => scalar(obj(l)["localized-name"] ?? obj(l).name ?? obj(l).value))
    .filter(Boolean);
  const attributes = list(obj(a.attributes).attribute).map((v) => {
    const x = obj(v);
    return `${scalar(x.name)}: ${list(x.value).map(scalar).join(", ")}`;
  });
  const stamp = scalar(
    a["start-date-time"] ?? a["created-date-time"] ?? a["posted-date-time"],
  );
  const published =
    stamp && Number.isFinite(Date.parse(stamp)) ? Date.parse(stamp) : null;
  const shipping =
    attributes.filter((x) => /versand|shipping/i.test(x)).join("; ") ||
    (list(obj(a["shipping-options"])["shipping-option"]).length
      ? "Versand angeboten; Kosten unbekannt"
      : "Versandkosten unbekannt");
  return {
    id: key,
    url,
    title: plain(scalar(a.title)),
    description: decodeHTML(scalar(a.description)),
    price,
    priceType: scalar(priceObj["price-type"] ?? priceObj.type),
    currency: scalar(priceObj["currency-iso-code"]) || "EUR",
    location: locations.join(", "),
    ...(areaCandidates.length === 1 ? { locationArea: areaCandidates[0] } : {}),
    published,
    images: [...new Set(images)],
    attributes,
    shipping: shippingLabel(shipping),
  };
}
export function parsePage(raw: unknown): {
  listings: Listing[];
  next: string | null;
  total: number | null;
} {
  const a = unbox(raw);
  if (!("ad" in a) && !("paging" in a))
    throw new WorkError("invalid_search_shape");
  const paging = obj(a.paging);
  const next = links(paging.link).find((l) => scalar(l.rel) === "next");
  const total = scalar(paging.numFound ?? paging["num-found"] ?? paging.total);
  return {
    listings: list(a.ad).map(parseListing),
    next: next ? scalar(next.href) : null,
    total:
      total !== "" && Number.isFinite(Number(total)) ? Number(total) : null,
  };
}
export interface KleinanzeigenSourceOptions {
  state?: {
    read(): { blockedUntil: number } | undefined;
    write(state: { blockedUntil: number }): void;
  };
}
export class KleinanzeigenSource implements Source {
  private tail: Promise<unknown> = Promise.resolve();
  private last = 0;
  private blockedUntil: number;
  constructor(
    private authorization: string,
    private delay = 1000,
    private fetcher: typeof fetch = fetch,
    private options: KleinanzeigenSourceOptions = {},
  ) {
    this.blockedUntil = options.state?.read()?.blockedUntil ?? 0;
  }
  private async request(url: string, signal?: AbortSignal): Promise<unknown> {
    const u = new URL(url);
    if (
      u.origin !== "https://api.kleinanzeigen.de" ||
      !u.pathname.startsWith("/api/") ||
      u.username ||
      u.password
    )
      throw new WorkError("unsafe_api_url", undefined, true);
    const run = this.tail
      .catch(() => {})
      .then(async () => {
        if (this.blockedUntil > Date.now())
          throw new WorkError("source_backoff", this.blockedUntil);
        const wait = Math.max(0, this.last + this.delay - Date.now());
        if (wait) await new Promise((r) => setTimeout(r, wait));
        signal?.throwIfAborted();
        this.last = Date.now();
        let res: Response;
        try {
          res = await this.fetcher(u, {
            headers: {
              Authorization: this.authorization,
              Accept: "application/json",
            },
            redirect: "error",
            signal: AbortSignal.any([
              AbortSignal.timeout(30_000),
              ...(signal ? [signal] : []),
            ]),
          });
        } catch {
          throw new WorkError("source_network");
        }
        if (!res.ok) {
          let ipBlocked = false;
          if (res.status === 403) {
            try {
              const body = JSON.parse(
                (await boundedBody(res, 128_000)).toString(),
              );
              ipBlocked = /IP-Bereich vorübergehend gesperrt/i.test(
                String(body.title ?? ""),
              );
            } catch {
              /* An unknown denial must not be mistaken for a confirmed temporary block. */
            }
          }
          const retry = res.headers.get("retry-after") ?? "";
          const retryAt = /^\d+$/.test(retry)
            ? Date.now() + Number(retry) * 1000
            : Date.parse(retry);
          if ([401, 403, 429].includes(res.status) || res.status >= 500) {
            this.blockedUntil = Math.max(
              Date.now() +
                (ipBlocked
                  ? 3_600_000
                  : [401, 403].includes(res.status)
                    ? 900_000
                    : 30_000),
              Number.isFinite(retryAt) ? retryAt : Date.now() + 60_000,
            );
            this.options.state?.write({ blockedUntil: this.blockedUntil });
          }
          await res.body?.cancel().catch(() => {});
          throw new WorkError(
            ipBlocked
              ? "kleinanzeigen_ip_blocked"
              : `source_http_${res.status}`,
            this.blockedUntil > Date.now() ? this.blockedUntil : undefined,
            !ipBlocked && [401, 403, 404].includes(res.status),
          );
        }
        if (this.blockedUntil) {
          this.blockedUntil = 0;
          this.options.state?.write({ blockedUntil: 0 });
        }
        const bytes = await boundedBody(res, 12_000_000);
        return JSON.parse(bytes.toString());
      });
    this.tail = run;
    return run;
  }
  async search(
    term: string,
    criteria: Criteria,
    locationId: string | undefined,
    next: string | null,
    signal?: AbortSignal,
  ) {
    const url = new URL(next ?? "https://api.kleinanzeigen.de/api/ads.json");
    if (!next) {
      url.search = new URLSearchParams({
        q: term,
        adType: "OFFERED",
        sortType: "DATE_DESCENDING",
        page: "0",
        size: "50",
      }).toString();
      if (criteria.maxPrice !== null)
        url.searchParams.set("maxPrice", String(criteria.maxPrice));
      if (locationId) {
        url.searchParams.set("locationId", locationId);
        if (criteria.radiusKm !== null)
          url.searchParams.set("distance", String(criteria.radiusKm));
      }
    }
    return parsePage(await this.request(url.href, signal));
  }
  async detail(key: string, signal?: AbortSignal) {
    if (!/^\d+$/.test(key))
      throw new WorkError("invalid_listing_id", undefined, true);
    const a = unbox(
      await this.request(
        `https://api.kleinanzeigen.de/api/ads/${key}.json`,
        signal,
      ),
    );
    const ad = obj(a.ad ? list(a.ad)[0] : a);
    const result = parseListing(ad);
    if (result.id !== key) throw new WorkError("listing_id_mismatch");
    // Deleted advertisements can remain readable with HTTP 200.
    if (scalar(ad["ad-status"]) === "DELETED")
      throw new WorkError("listing_unavailable", undefined, true);
    return result;
  }
  async image(url: string, signal?: AbortSignal) {
    let res: Response;
    try {
      res = await this.fetcher(publicUrl(url, true), {
        redirect: "error",
        signal: AbortSignal.any([
          AbortSignal.timeout(30_000),
          ...(signal ? [signal] : []),
        ]),
      });
    } catch {
      throw new WorkError("image_network");
    }
    if (!res.ok)
      throw new WorkError(
        `image_http_${res.status}`,
        res.status === 429 ? Date.now() + 60_000 : undefined,
        [400, 404, 410].includes(res.status),
      );
    const data = await boundedBody(res, 12_000_000);
    try {
      return (
        await sharp(data, { limitInputPixels: 40_000_000 })
          .rotate()
          .resize({
            width: 2048,
            height: 2048,
            fit: "inside",
            withoutEnlargement: true,
          })
          .jpeg({ quality: 90 })
          .toBuffer()
      ).toString("base64");
    } catch {
      throw new WorkError("image_decode");
    }
  }
  async locations(name: string, signal?: AbortSignal) {
    const raw = await this.request(
      "https://api.kleinanzeigen.de/api/locations.json?" +
        new URLSearchParams({ q: name }),
      signal,
    );
    const areas = sourceAreas(raw);
    return sourceLocationOptions(raw, name).map((option) => ({
      ...option,
      ...(areas.find((a) => a.id === option.id)
        ? { area: areas.find((a) => a.id === option.id) }
        : {}),
    }));
  }
}
export function publicUrl(url: string, image = false): string {
  const u = new URL(url);
  const allowed = image
    ? ["img.kleinanzeigen.de", "img.classistatic.de"]
    : ["www.kleinanzeigen.de", "kleinanzeigen.de"];
  if (
    u.protocol !== "https:" ||
    !allowed.includes(u.hostname) ||
    u.username ||
    u.password ||
    u.port
  )
    throw new WorkError("unsafe_source_url", undefined, true);
  return u.href;
}
