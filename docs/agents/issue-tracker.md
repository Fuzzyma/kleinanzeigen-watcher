# Issue tracker: Local Markdown

Issues and specs live as Markdown files in `.scratch/`.

## Conventions

- One feature per directory: `.scratch/<feature-slug>/`.
- Spec: `.scratch/<feature-slug>/spec.md`.
- Tickets: `.scratch/<feature-slug>/issues/<NN>-<slug>.md`,
  numbered from `01`, one file per ticket.
- Record triage state in a `Status:` line near the top.
  Use the role strings from `triage-labels.md`.
- Append conversation history under `## Comments`.

## Publish and fetch

When publishing, create the appropriate spec or ticket file using
these conventions, creating directories as needed.

When fetching a ticket, read its referenced path. Resolve ticket
numbers within the relevant feature directory.

## Wayfinding operations

- Map: `.scratch/<effort>/map.md`, containing Notes,
  Decisions-so-far, and Fog.
- Child tickets: `.scratch/<effort>/issues/NN-<slug>.md`.
  Include the question and a `Type:` line:
  `research`, `prototype`, `grilling`, or `task`.
- Wayfinding lifecycle uses `Status: open`, `Status: claimed`,
  and `Status: resolved`.
- Dependencies: `Blocked by: NN, NN`.
  A ticket is unblocked when all listed tickets are resolved.
- Frontier: choose the lowest-numbered open, unblocked ticket.
- Claim: save `Status: claimed` before starting work.
- Resolve: append the answer under `## Answer`, set
  `Status: resolved`, and add a gist and link to the map's
  Decisions-so-far section.
