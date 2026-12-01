# Domain Docs

## Layout and reading rules

This repo uses a single-context layout:

- `GLOSSARY.md` at the repo root contains domain terminology.
- `docs/adr/` contains architecture decision records.

Before exploring the codebase, read `GLOSSARY.md` and ADRs relevant
to the area being explored.

If these files are absent, proceed silently. The domain-modeling
skill creates them when terminology or decisions are resolved.

## Domain vocabulary

Use the terms defined in `GLOSSARY.md` when naming domain concepts
in issues, proposals, hypotheses, and tests.

When a needed concept is missing, reconsider whether it belongs
in the domain or note the gap for domain-modeling.

## ADR conflicts

Explicitly identify any existing ADR your proposal contradicts
and explain why the decision should be reconsidered.
