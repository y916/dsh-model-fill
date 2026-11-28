# Model capability fill

## What it does

`dsh-model-fill` works on the model entries of every configured pi-ai
provider, in two steps.

**Capabilities.** `contextWindow`, `maxTokens`, `input` and `reasoningEfforts`
come from [models.dev](https://models.dev) when the model is known there, and
from the defaults on the card otherwise. Matching is exact id first, then the
id with a reseller suffix or vendor namespace removed, then the display name.
When several catalog entries carry one id, the route's vendor decides — its
namespace, its `baseURL` host and its `apiKeyEnv` are compared with the catalog
provider identity, and a first-party vendor is preferred over a reseller. Two
equally strong entries stating different facts are reported as unconfirmed and
take the defaults.

**Model list sync.** Every provider that declares a `baseURL` is asked what
models it currently serves. Ids the configuration lacks are appended (with the
context window, output cap and image support the gateway declared); configured
ids the gateway no longer lists are removed, unless that switch is off. A
failed or empty listing never adds or removes anything, and a provider without
an endpoint — a pi-ai catalog route — is skipped rather than guessed at.

## When it runs

| Trigger | Behaviour |
|---|---|
| Ten seconds after DSH starts | refresh catalog, sync lists, fill capabilities, write directly |
| Daily at the configured local time (03:30) | same |
| **Sync all** on the card | same, immediately |
| **Apply** on the card | re-fill capabilities only, never touches the list |

Automatic runs use the row's `config` from the profile patch:

```yaml
- id: dsh-model-fill
  name: 'dsh-model-fill'
  config:
    onStartup: true
    daily: true
    dailyAt: '03:30'
    onlyEmpty: true
    prune: true
    contextWindow: 1000000
    maxTokens: 64000
    image: true
    efforts: { low: low, medium: medium, high: high }
```

The card's defaults and switches are stored per browser and govern manual
actions; the automatic runs read the configuration above.

## Behaviour worth knowing

- **A model whose catalog entry declares no reasoning** is left with no
  `reasoningEfforts` instead of being pinned to `false`, so a gateway that does
  reason is not disabled by a catalog fact.
- **A toggle-only reasoning entry** receives the configured default ladder.
- **Only providers in the user configuration layer are written.** Providers that
  arrive from a lower layer are reported but left alone, because rewriting them
  by array index would be unsound.
- **Pruning is skipped** when a listing fails, comes back empty, or the route
  declares no endpoint. That is the difference between "the gateway dropped
  these" and "we could not ask".
- **Revision conflicts** (the Models page saving while this runs) recompute and
  retry once instead of overwriting.
- **The catalog is cached** for twelve hours under `$DSH_HOME/model-fill/`;
  **Refresh catalog** forces a new download and falls back to the cache offline.

## Limits

- models.dev describes the official model. A gateway may route an id to a
  different upstream, so the catalog answer is the most likely one, not a
  measured one.
- Matching cannot invent a model the catalog never listed; those rows take the
  defaults.
- Defaults are edited in the browser (`localStorage`), so they do not travel
  between browsers; the capability writes themselves live in the profile.
- Automatic runs write without asking. They are idempotent when
  `onlyEmpty: true`, but a gateway that temporarily reports a short list would
  make pruning remove models; set `prune: false` to opt out of removals.

## Development

```sh
node --test test/                       # 24 pure and mocked-host tests, offline
node scripts/smoke.mjs <api.json> <cordis.patch.yml> [provider]
```

The smoke script replays the planner against a real models.dev snapshot and a
profile's provider block; it fetches nothing and writes nothing.

MIT.
