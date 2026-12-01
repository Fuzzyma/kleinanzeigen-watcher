---
status: accepted
date: 2026-09-30
---

# Retire Jev fact extraction from production and keep it as an experiment

Jev is TypeSafe's text classification model (`jev-1.13.0`), priced at $0.042 per million input tokens with free output. It answers structured questions about text or JSON. It accepts no images and has no web search. Between 2026-09-18 and 2026-09-30 it ran in production as a cheap fact extractor ahead of the combined Luna assessment:

1. Luna compiled a fact-question plan for each set of criteria.
2. Jev answered the whole question set in one request per listing.
3. Confident answers (probability and confidence of at least 0.98) for a wrong item category or too little installed RAM ended the listing early.
4. All other listings went on to Luna.

We removed Jev from the production path because what it cost in money and API usage outweighed what it saved. The combined Luna assessment (ADR 0008) now runs without it. The client, question generation and benchmark tooling remain under `src/spikes/jev` as an experiment.

## Evidence

- **Accuracy benchmark.** 400 distinct real listings: one development set and three fresh holdout sets of 100 each, judged against references labeled by Luna. On the final holdout:

  | Measure | Result | Required |
  | --- | ---: | ---: |
  | Accepted-answer accuracy | 95.80% | 95% |
  | Coverage | 61.55% | 60% |
  | Supported precision | 96.36% | 97% |
  | Supported recall | 66.81% | 70% |

  Precision and recall missed their thresholds. Only 2 of 31 genuine hard contradictions were caught, although there were no false hard-rejection suggestions. Median Jev latency was about 0.3 s.
- **Production audit, 2026-09-23 to 2026-09-29.** Jev made 46,161 successful calls, used 64.8 million input tokens and cost about $2.72. That is about $0.39 a day, or $11.67 per 30 days. Our cost figure is calculated from reported tokens at the list price, not taken from an invoice.
  - Each call averaged about 1,404 input tokens, because the full question set is resent with every listing and the provider offers no prompt-cache discount.
  - Only 16.1% of assessments ended at Jev's early rejection. The other 83.9% still needed a full Luna call, so most listings were paid for twice.
  - One broad watcher with strict criteria accounted for 86.6% of the spend, producing 2 acceptable results from 40,617 assessed candidates. Its rejections depended on condition and on whether a phone was a real upgrade, which the early-rejection rules did not cover.
- **Other costs.** Jev was billed separately from the Codex login, through TypeSafe credits and a separate API key. Listing text also went to another third-party provider, hosted in the US with no fixed retention period.

## Consequences

- More listings now reach Luna, because the roughly 16% of early exits are gone. This is accepted, and it is covered by the daily allowance (ADR 0006).
- The criteria plan compiled by Luna stays in production. It now guides the combined call instead of driving Jev questions.
- Bringing Jev back requires a new decision. It would need to remove a meaningful share of candidates in the broad watchers that drive volume, pass the benchmark thresholds on a fresh holdout set, and have its own spending cap with a clean fallback to Luna.
