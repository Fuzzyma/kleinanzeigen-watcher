import { randomUUID } from "node:crypto";
import { Ajv } from "ajv";
import type { LocationArea } from "./location.ts";

export const DAY = 86_400_000;
export const id = () => randomUUID().replaceAll("-", "").slice(0, 12);
export const normalize = (s: string) =>
  s.trim().toLocaleLowerCase().replace(/\s+/g, " ");
export const statusLabel = (s: string) =>
  ({
    running: "läuft",
    complete: "abgeschlossen",
    partial: "unvollständig",
    canceled: "abgebrochen",
    failed: "fehlgeschlagen",
    pending: "wartend",
    interrupted: "unterbrochen",
  })[s] ?? s;
export const valueLabel = (s: string) =>
  ({
    bargain: "Schnäppchen",
    fair: "Fairer Preis",
    expensive: "Teuer",
    unknown: "Preis nicht bewertbar",
  })[s] ?? s;
export const objectSchema = <T extends Record<string, unknown>>(
  properties: T,
) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const text = { type: "string" };
const strings = { type: "array", items: text };
const nullableNumber = { type: ["number", "null"] };
export const criteriaSchema = objectSchema({
  name: text,
  summary: text,
  queries: { type: "array", minItems: 1, maxItems: 12, items: text },
  maxPrice: nullableNumber,
  totalBudget: { type: "boolean" },
  bargain: { type: "boolean" },
  nationwideShipping: { type: "boolean" },
  location: { type: ["string", "null"] },
  radiusKm: nullableNumber,
  requirements: strings,
  nonNegotiables: {
    type: "array",
    items: objectSchema({ requirement: text, research: { type: "boolean" } }),
  },
  intervalMinutes: { type: "integer", minimum: 1, maximum: 10080 },
});
export interface Criteria {
  name: string;
  summary: string;
  queries: string[];
  maxPrice: number | null;
  totalBudget: boolean;
  bargain: boolean;
  nationwideShipping?: boolean;
  location: string | null;
  radiusKm: number | null;
  requirements: string[];
  nonNegotiables?: { requirement: string; research: boolean }[];
  intervalMinutes: number;
}
export interface Watcher {
  id: string;
  original: string;
  amendments: string[];
  criteria: Criteria;
  revision: number;
  active: boolean;
  created: number;
  boundary: number;
  next: number;
  pausedAt?: number;
  locationId?: string;
}
export interface Listing {
  id: string;
  url: string;
  title: string;
  description: string;
  price: number | null;
  priceType: string;
  currency: string;
  location: string;
  locationArea?: LocationArea;
  published: number | null;
  images: string[];
  attributes: string[];
  shipping: string;
}
export interface Fit {
  outcome: "match" | "possible_match" | "no_match";
  reasons: string[];
  uncertainties: string[];
  reviewed: string[];
  references?: { claim: string; url: string }[];
  requirementChecks?: {
    requirement: string;
    status: "met" | "failed" | "unknown";
    evidence: string;
    sources: string[];
  }[];
  researchActions?: number;
  card?: {
    title: string;
    facts: {
      label: string;
      value: string;
      source: "description" | "photo" | "web" | "inference" | "unknown";
    }[];
    condition: string;
    suitability: string;
    risks: string[];
  };
}
export function meetsNonNegotiables(
  criteria: Criteria,
  fit: Fit | undefined,
): boolean {
  const required = criteria.nonNegotiables ?? [];
  if (!required.length) return true;
  if (!fit || fit.requirementChecks?.length !== required.length) return false;
  const references = new Set(fit.references?.map((r) => r.url));
  return required.every((rule) => {
    const checks = fit.requirementChecks!.filter(
      (c) => c.requirement === rule.requirement,
    );
    if (checks.length !== 1) return false;
    const check = checks[0];
    return (
      check.status === "met" &&
      !!check.evidence.trim() &&
      (!rule.research ||
        ((fit.researchActions ?? 0) > 0 &&
          check.sources.length > 0 &&
          check.sources.every((url) => references.has(url))))
    );
  });
}

export interface Value {
  rating: "bargain" | "fair" | "expensive" | "unknown";
  estimated: boolean;
  rationale: string;
  comparison?: {
    low: number | null;
    high: number | null;
    basis: "used_asking" | "sold" | "estimate" | "none";
    note: string;
  };
  sources: {
    url: string;
    price: number | null;
    kind: "new_asking" | "used_asking" | "sold" | "historical";
    identity: string;
  }[];
}
export interface Query {
  generation?: string;
  term: string;
  next: string | null;
  started: boolean;
  done: boolean;
  visited: string[];
  seen?: string[];
  limited?: boolean;
}
export interface Run {
  id: string;
  kind: "search" | "initial" | "edit" | "poll" | "catchup";
  watcherId?: string;
  revision: number;
  original: string;
  amendments: string[];
  criteria: Criteria;
  locationId?: string;
  queries: Query[];
  status: "running" | "partial" | "complete" | "canceled";
  created: number;
  expires: number;
  boundary: number;
  checked: number;
  introduced: number;
  introductionLimit?: number;
  notified: boolean;
  lastProgress: number;
  members?: string[];
}
export interface Entry {
  id: string;
  runId: string;
  listing: Listing;
  stage: "pending" | "done";
  fit?: Fit;
  value?: Value;
  accepted?: boolean;
  missing?: string[];
  detailLoaded?: boolean;
  evaluatedAt?: number;
  retainedUntil?: number;
}
export interface Button {
  text: string;
  callback_data?: string;
  url?: string;
}
export interface Message {
  text: string;
  photo?: string;
  buttons?: Button[][];
  editId?: number;
  photoEdit?: boolean;
  buttonsOnly?: boolean;
}
export interface Delivery {
  id: string;
  message: Message;
  status: "pending" | "sending" | "sent" | "failed" | "uncertain" | "withdrawn";
  attempts: number;
  available: number;
  created: number;
  intent?: string;
  contributors: {
    watcherId: string;
    revision: number;
    runId: string;
    entryId: string;
  }[];
  runId?: string;
  collection?: string[];
  telegramId?: number;
  sentAt?: number;
  availabilityCheck?: {
    next: number;
    missing?: boolean;
    compact?: boolean;
    done?: "deleted" | "marked" | "uneditable";
    error?: string;
  };
  error?: string;
  photoFailed?: boolean;
}
export interface Action {
  type: string;
  [key: string]: unknown;
}
export interface Interaction {
  id: string;
  action: Action;
  expires: number;
  oneShot: boolean;
  used: boolean;
}
export const interpretationSchema = objectSchema({
  question: { type: ["string", "null"] },
  criteria: criteriaSchema,
});
export const fitSchema = objectSchema({
  outcome: { enum: ["match", "possible_match", "no_match"] },
  reasons: strings,
  uncertainties: strings,
  reviewed: strings,
});
export const detailedFitSchema = objectSchema({
  ...fitSchema.properties,
  requirementChecks: {
    type: "array",
    items: objectSchema({
      requirement: text,
      status: { enum: ["met", "failed", "unknown"] },
      evidence: text,
      sources: {
        type: "array",
        items: { type: "string", pattern: "^https?://" },
      },
    }),
  },
  references: {
    type: "array",
    maxItems: 3,
    items: objectSchema({
      claim: { type: "string", maxLength: 100 },
      url: { type: "string", maxLength: 500, pattern: "^https?://" },
    }),
  },
  card: objectSchema({
    title: { type: "string", maxLength: 70 },
    facts: {
      type: "array",
      maxItems: 3,
      items: objectSchema({
        label: { type: "string", maxLength: 16 },
        value: { type: "string", maxLength: 32 },
        source: {
          enum: ["description", "photo", "web", "inference", "unknown"],
        },
      }),
    },
    condition: { type: "string", maxLength: 80 },
    suitability: { type: "string", maxLength: 90 },
    risks: {
      type: "array",
      maxItems: 2,
      items: { type: "string", maxLength: 70 },
    },
  }),
});
export const valueSchema = objectSchema({
  rating: { enum: ["bargain", "fair", "expensive", "unknown"] },
  estimated: { type: "boolean" },
  rationale: text,
  comparison: objectSchema({
    low: nullableNumber,
    high: nullableNumber,
    basis: { enum: ["used_asking", "sold", "estimate", "none"] },
    note: { type: "string", maxLength: 80 },
  }),
  sources: {
    type: "array",
    items: objectSchema({
      url: text,
      price: nullableNumber,
      kind: { enum: ["new_asking", "used_asking", "sold", "historical"] },
      identity: text,
    }),
  },
});
const ajv = new Ajv({ strict: false, allErrors: true });
export function validate<T>(schema: object, value: unknown): T {
  const check = ajv.compile(schema);
  if (!check(value)) throw new Error("Invalid structured response");
  return value as T;
}
export class WorkError extends Error {
  constructor(
    public code: string,
    public retryAt?: number,
    public permanent = false,
  ) {
    super(code);
  }
}
export const clip = (s: string, n: number) =>
  s.length > n ? s.slice(0, n - 1).replace(/[\uD800-\uDBFF]$/, "") + "…" : s;
