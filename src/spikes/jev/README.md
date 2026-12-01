# Jev pre-filter experiment

[Jev](https://docs.typesafe.ai) is TypeSafe's low-cost text classifier. This experiment tested Jev as a cheap fact extractor ahead of the combined Luna assessment: it answered a listing's fact questions so that obvious mismatches could be rejected without a Luna call. It ran in production from 2026-09-18 to 2026-09-30 and was then retired. [ADR 0009](../../../docs/adr/0009-retire-jev-fact-extraction-from-production.md) has the results and the reason.

The watcher service does not import anything from this folder. The code is kept so the experiment can be repeated against a newer Jev release.

## Contents

| File                               | Purpose                                                                    |
| ---------------------------------- | -------------------------------------------------------------------------- |
| `jev.ts`                           | Bounded TypeSafe client, routing plan and answer validation                |
| `fact-questions.ts`, `capacity.ts` | Turn a criteria plan into Jev questions, including RAM-capacity candidates |
| `early-rejection.ts`               | The rejection policy that ran in production                                |
| `cli.ts`                           | Plan a watch and replay listings through Jev                               |
| `benchmark*.ts`                    | Split, label, adjudicate, evaluate, freeze and score a labeled benchmark   |
| `examples/`                        | A fictional watch, plan and listings for dry runs                          |

## Run

The default dry run prints Jev request payloads and needs no credentials:

```sh
pnpm spike:jev evaluate src/spikes/jev/examples/watch.json src/spikes/jev/examples/plan.json src/spikes/jev/examples/listings.json
```

For live calls, create a key in the [TypeSafe console](https://console.typesafe.ai/settings/keys). Store it in an ignored file such as `secrets/typesafe_api_key`, then pass `--live`:

```sh
TYPESAFE_API_KEY_FILE=secrets/typesafe_api_key pnpm spike:jev evaluate <watch.json> <plan.json> <listings.json> --live
pnpm spike:jev plan <watch.json> <plan.json>   # compiles a plan through the local Codex login
```

The benchmark commands are `pnpm benchmark:jev <split|label|adjudicate|reference|plans|evaluate|freeze> …`, `pnpm benchmark:jev:score`, `pnpm benchmark:jev:review` and `pnpm benchmark:jev:replay`. Keep private datasets and results under the ignored `state/` folder. Never relabel or retune a frozen holdout so that it passes.

Jev requests time out after 15 seconds and are never retried automatically. The client rejects redirects, caps response size and validates answer keys, probabilities and usage. Any failure leaves the listing for Luna; a failure never counts as a rejection.
