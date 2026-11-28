# Model capability fill

## What it does

`dsh-model-fill` adds the four capability fields a custom pi-ai model often
lacks — `contextWindow`, `maxTokens`, `input` and `reasoningEfforts` — from two
sources, in one pass:

1. **Facts**, when the model is known. The host downloads
   [models.dev](https://models.dev), keeps only the limits, image support and
   thinking levels, and matches every configured model id against it. Matching
   is exact id first, then the id with a reseller suffix or vendor namespace
   removed, then the display name. When several catalog entries carry one id,
   the route's vendor wins: its namespace, its `baseURL` host and its
   `apiKeyEnv` are compared with the catalog provider identity, and a
   first-party vendor is preferred over a reseller. Two equally strong entries
   that state *different* facts are reported as unconfirmed rather than guessed.
2. **Defaults**, when the model is not known (or the catalog contradicts
   itself): the context window, output cap, image toggle and thinking ladder
   typed into the card.

The card sits at the bottom of **Settings → Models** and shows the plan before
anything is written: every row names its source (`vendor/model`, `unlisted` or
`unconfirmed`) and the fields it would receive.

## Usage

1. Open **Settings → Models**.
2. Adjust the defaults if the shipped ones (1M context, 64K output, image on,
   `low,medium,high`) do not fit.
3. Leave **Fill blank fields only** on to keep every value you already set, or
   clear it to let the catalog restate them.
4. Press **Apply**.

Writes go through the official settings service, which is the same path the
Models page itself uses: only `providers.*.models.*` fields change, the rest of
the profile patch — comments, other plugins, `!!js` expressions — is preserved.
A revision conflict (the Models page saved while this ran) is retried once
against the fresh revision.

## Behaviour worth knowing

- **Nothing is written for a model whose catalog entry declares no reasoning**:
  such a model is left with no `reasoningEfforts` instead of being pinned to
  `false`, so a gateway that does reason is not disabled by a catalog fact.
- **A toggle-only reasoning entry** (the catalog says "thinks" but lists no
  levels) receives the configured default ladder.
- **Only models in the user configuration layer are written.** Providers that
  arrive from a lower layer are reported but left alone, because rewriting them
  by array index would be unsound.
- **The catalog is cached** for twelve hours under `$DSH_HOME/model-fill/`;
  **Refresh catalog** forces a new download, and a network failure falls back
  to the cached copy.

## Limits

- models.dev describes the official model. A gateway may route an id to a
  different upstream, so the catalog answer is the most likely one, not a
  measured one. The unconfirmed rows exist precisely for that case.
- Matching cannot invent a model the catalog never listed; those rows always
  take the defaults.
- The card edits defaults per browser (`localStorage`), which is where they are
  typed; the capability writes themselves live in the profile.

## Development

```sh
node --test test/                       # 15 pure-logic tests, offline
node scripts/smoke.mjs <api.json> <cordis.patch.yml> [provider]
```

The smoke script replays the planner against a real models.dev snapshot and a
profile's provider block; it fetches nothing and writes nothing.

MIT.
