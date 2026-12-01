---
status: accepted
date: 2026-09-30
---

# Assess each listing with a single combined Luna call

The only assessment pipeline is the combined one. For each listing that needs evaluation:

1. Fetch the listing's full details.
2. Reject a non-EUR price, or an item price above the budget, in code without calling the model.
3. Make one Codex call that reviews up to 12 photos (at most 20 MB of base64 image data), runs any web research it needs, and judges both fit and value. Photos that are omitted or unavailable are disclosed.

The call is guided by a criteria plan. Luna compiles the plan once for each criteria fingerprint, covering the original request, its amendments, the current criteria and the plan version. The plan is cached and shared by concurrent listings. It turns each rule into fact questions, research tasks and photo tasks. If plan compilation fails, the assessment runs without a plan and compilation pauses for five minutes.

Interpreting a request is still a separate call. Code still enforces the following after the model answers:

- one met, failed or unknown verdict per non-negotiable requirement, with evidence;
- actual web-tool use for requirements that need research;
- the price and currency constraints.

The previous multi-stage "legacy" pipeline and the `EVALUATION_PIPELINE` switch were removed.

## Context

The pipeline built on 2026-09-11 used a separate Codex call for each step:

1. preview screening;
2. a full-description text filter;
3. photo batches;
4. a final fit check with web research;
5. a separate valuation.

A production snapshot on 2026-09-16 counted these successful calls:

| Stage | Calls | Mean duration |
| --- | ---: | ---: |
| Preview screening | 2,613 | 14.9 s |
| Description filter | 919 | 10.0 s |
| Photos | 1,339 | 17.4 s |
| Fit | 689 | 37.1 s |
| Value | 37 | 40.1 s |

The two screening stages made up 63% of all calls. The daily allowance had to grow to 30,000 calls (see ADR 0006).

The combined call was developed during the Jev experiment (ADR 0009). In a replay of 100 historical listings with one Luna call each:

- 95 succeeded on the first attempt. Four exceeded a four-minute deadline and one returned incomplete output. All five succeeded when retried.
- The median time per listing was 32.1 s.
- 15 listings were recommended, against 17 historically. This compares outcomes; it does not measure accuracy.

The old pipeline was never rerun side by side, so no speedup has been measured.

## Considered options

- **Keep the legacy pipeline.** It makes several calls for every listing that passes screening, and the two code paths had to be maintained together.
- **Keep a cheap text pre-filter (Jev) in front of the combined call.** Retired; see ADR 0009.

## Consequences

- This replaces the two-stage screening of previews and then details from the original plan. Every listing that needs evaluation now gets a detail fetch and a full assessment, with no cheap pre-filter. Broad search terms therefore cost model calls directly.
- During regular polls, listings in the discovery baseline skip the model entirely.
- "One call" describes a successful attempt. Failed attempts are retried through the job queue.
- `/stats` reports plan compilation and the combined assessment as separate stages.
