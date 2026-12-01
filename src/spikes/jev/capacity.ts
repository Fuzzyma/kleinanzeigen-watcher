// Candidate extraction is deterministic; Jev chooses the semantic role.
import type { Listing } from "../../domain.ts";
import type { Answer } from "./jev.ts";
import { decodeHTML } from "entities";

export function capacityCandidates(listing: Listing) {
  const fields = [
    listing.title,
    listing.description,
    ...(listing.attributes ?? []),
  ];
  const byValue = new Map<
    string,
    { id: string; gb: number; occurrences: { span: string; context: string }[] }
  >();
  for (const field of fields) {
    const s = decodeHTML(String(field ?? "").replace(/<[^>]*>/g, " "));
    // Over-find capacities, including storage. Jev must distinguish their role.
    const re =
      /(?<![\d.,])(?:([1-9]\d?)\s*[x×]\s*)?(\d+(?:[.,]\d+)?)\s*(TB|GB|MB|GiB|MiB)\b/gi;
    for (const m of s.matchAll(re)) {
      const unit = m[3].toLowerCase();
      const perModule = Number(m[2].replace(",", "."));
      const gb =
        Number(m[1] ?? 1) *
        perModule *
        (unit === "tb" ? 1024 : /^(mb|mib)$/.test(unit) ? 1 / 1024 : 1);
      if (!Number.isFinite(gb) || gb < 0 || gb > 65536) continue;
      const key = "gb_" + String(gb).replace(".", "_");
      const occurrence = {
        span: m[0],
        context: s.slice(Math.max(0, m.index - 55), m.index + m[0].length + 55),
      };
      const current = byValue.get(key) ?? { id: key, gb, occurrences: [] };
      if (current.occurrences.length < 5) current.occurrences.push(occurrence);
      byValue.set(key, current);
    }
  }
  return [...byValue.values()];
}

export function capacityQuestion(listing: Listing) {
  const candidates = capacityCandidates(listing);
  // Never silently remove candidate values. Oversized inputs explicitly defer.
  const overflow = candidates.length > 24;
  return {
    candidates,
    overflow,
    question: {
      type: "choice" as const,
      instructions:
        "Which single total RAM capacity is consistently stated as currently installed in the offered computer?",
      criteria: {
        ...Object.fromEntries(
          (overflow ? [] : candidates.filter((c) => c.gb > 0)).map((c) => [
            c.id,
            `${c.gb} GB currently installed, with no incompatible installed amount elsewhere. Original spans: ${c.occurrences.map((o) => JSON.stringify(o.span) + " in " + JSON.stringify(o.context)).join("; ")}. Excludes storage and maximum upgrade capacity.`,
          ]),
        ),
        absent:
          "The offered computer explicitly has no RAM installed (for example 'ohne RAM' or 0 GB RAM).",
        conflicting:
          "Incompatible current installed-RAM amounts are stated, or several offered configurations prevent selecting one. Upgrade capacity is not a conflict.",
        missing: overflow
          ? "Too many candidate values; extraction requires review."
          : "Installed RAM is not stated, is ambiguous, or cannot be represented by the supplied capacity choices. An accessory's capacity is not installed computer RAM.",
      },
    },
  };
}

export function resolveCapacity(
  selection: Answer | undefined,
  extraction: ReturnType<typeof capacityQuestion>,
  minimumGb: number,
  threshold = 0.9,
) {
  if (!Number.isFinite(minimumGb) || minimumGb < 0)
    throw new Error("Invalid RAM threshold");
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1)
    throw new Error("Invalid confidence threshold");
  if (
    !selection ||
    extraction.overflow ||
    !Number.isFinite(selection.confidence) ||
    selection.confidence < threshold
  )
    return { status: "defer", reason: "uncertain" };
  if (!Object.hasOwn(extraction.question.criteria, selection.choice))
    return { status: "defer", reason: "invalid_choice" };
  if (["missing", "conflicting"].includes(selection.choice))
    return { status: "defer", reason: selection.choice };
  const gb =
    selection.choice === "absent"
      ? 0
      : extraction.candidates.find((c) => c.id === selection.choice)?.gb;
  if (gb === undefined) return { status: "defer", reason: "invalid_choice" };
  return {
    status: gb >= minimumGb ? "meets_minimum" : "below_minimum",
    gb,
    minimumGb,
  };
}
