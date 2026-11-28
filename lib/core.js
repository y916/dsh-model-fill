/**
 * Pure model-capability logic: catalog compaction, id matching, and the plan
 * that turns "what the catalog says" plus "what the user chose as defaults"
 * into settings path edits.
 *
 * Nothing here touches the network, the filesystem, or the settings service,
 * so every rule is unit-testable in plain Node.
 * @module dsh-model-fill/core
 */

/** Thinking levels the harness accepts as `reasoningEfforts` keys, weakest first. */
export const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** Vendors whose catalog entry is preferred when several resellers carry one id. */
const FIRST_PARTY = new Set([
  'openai', 'anthropic', 'google', 'deepseek', 'moonshotai', 'moonshot', 'qwen', 'alibaba',
  'meta', 'xai', 'mistral', 'minimax', 'nvidia', 'tencent', 'stepfun', 'zai-org', 'z-ai',
  'zhipuai', 'inclusionai', 'meituan', 'thinkingmachines', 'poolside', 'sakana', 'xiaomi',
])

/**
 * Reseller suffixes that do not change which model a gateway id names, so one
 * may be stripped before matching. Model-defining suffixes such as `-mini` or
 * `-flash` are absent on purpose: stripping them would match a different model.
 */
const VARIANT_PATTERN = /(?:[-_:](?:free|latest|preview|thinking|reasoning|tiered|disabled|official|stable|experimental|nitro|beta|chat))$/i

/** A positive integer, or nothing. */
function positiveInt(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined
}

/** Lowercase alphanumerics only, for loose vendor comparison. */
function alnum(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
}

/**
 * The effort levels a catalog entry declares, in canonical order.
 * @param model - one models.dev model record.
 * @returns accepted level ids; empty when the entry declares none.
 */
export function effortsOf(model) {
  const options = Array.isArray(model?.reasoning_options) ? model.reasoning_options : []
  const effort = options.find(option => option !== null && typeof option === 'object'
    && option.type === 'effort' && Array.isArray(option.values))
  const declared = new Set((effort?.values ?? []).filter(value => typeof value === 'string'))
  return LEVELS.filter(level => declared.has(level))
}

/**
 * Whether the catalog says the model accepts images.
 * @param model - one models.dev model record.
 * @returns `true` when either signal says image input is supported.
 */
export function imageOf(model) {
  if (model?.attachment === true) return true
  const input = model?.modalities?.input
  return Array.isArray(input) && input.includes('image')
}

/**
 * Squeeze the models.dev document into the facts this plugin reads.
 *
 * The full document is several megabytes; keeping only limits, image support
 * and effort levels makes the payload small enough to hand to the browser on
 * every analysis.
 * @param raw - parsed models.dev `api.json`.
 * @returns compact catalog: provider metadata plus `provider → model → facts`.
 */
export function compactCatalog(raw) {
  const providers = {}
  const models = {}
  for (const [providerId, provider] of Object.entries(raw ?? {})) {
    if (provider === null || typeof provider !== 'object') continue
    providers[providerId] = {
      name: typeof provider.name === 'string' ? provider.name : providerId,
      ...typeof provider.api === 'string' ? { api: provider.api } : {},
      env: Array.isArray(provider.env) ? provider.env.filter(value => typeof value === 'string') : [],
    }
    const bucket = {}
    for (const [modelId, model] of Object.entries(provider.models ?? {})) {
      if (model === null || typeof model !== 'object') continue
      // [contextWindow, maxTokens, image, "low,high", reasoning]
      bucket[modelId] = [
        positiveInt(model.limit?.context) ?? 0,
        positiveInt(model.limit?.output) ?? 0,
        imageOf(model) ? 1 : 0,
        effortsOf(model).join(','),
        model.reasoning === true ? 1 : 0,
      ]
    }
    models[providerId] = bucket
  }
  return { version: 1, providers, models }
}

/**
 * Count the models one compact catalog carries.
 * @param catalog - compact catalog.
 * @returns number of catalog model rows.
 */
export function catalogSize(catalog) {
  let total = 0
  for (const bucket of Object.values(catalog?.models ?? {})) total += Object.keys(bucket).length
  return total
}

/**
 * Index every catalog model id by its lowercase spelling and, when it carries
 * a vendor namespace, by the bare segment too.
 *
 * Gateways spell the same model both ways — `moonshotai/Kimi-K3` in the
 * catalog, `Kimi-K3` in a gateway list — so both spellings have to resolve.
 * The bare entry is added after the full one, which keeps a full-id hit a
 * stronger candidate than a bare-name hit.
 * @param catalog - compact catalog.
 * @returns lookup index keyed by lowercase model id.
 */
export function buildIndex(catalog) {
  const byLower = new Map()
  const add = (key, entry) => {
    const list = byLower.get(key)
    if (list === undefined) byLower.set(key, [entry])
    else list.push(entry)
  }
  for (const [providerId, bucket] of Object.entries(catalog?.models ?? {})) {
    for (const [modelId, facts] of Object.entries(bucket)) {
      const entry = { providerId, modelId, facts }
      const key = modelId.toLowerCase()
      add(key, entry)
      const slash = key.lastIndexOf('/')
      if (slash > 0) add(key.slice(slash + 1), entry)
    }
  }
  return { byLower }
}

/**
 * Lowercase lookup keys for one gateway model id, strongest first.
 *
 * The order matters: a full-id hit is better evidence than a hit after
 * dropping a reseller namespace, and the caller ranks matches by position.
 * @param id - gateway model id.
 * @returns candidate keys, deduplicated.
 */
export function idKeys(id) {
  const keys = []
  const push = (value) => {
    const key = String(value ?? '').trim().toLowerCase()
    if (key !== '' && !keys.includes(key)) keys.push(key)
  }
  const raw = String(id ?? '').trim()
  push(raw)
  let current = raw
  for (let step = 0; step < 4; step += 1) {
    const next = current.replace(VARIANT_PATTERN, '')
    if (next === current) break
    current = next
    push(current)
  }
  for (const base of [...keys]) {
    const slash = base.lastIndexOf('/')
    if (slash > 0) push(base.slice(slash + 1))
  }
  return keys
}

/**
 * Lowercase lookup keys derived from a display name.
 * @param name - configured model name.
 * @returns candidate keys; empty when the name is too generic to trust.
 */
export function nameKeys(name) {
  if (typeof name !== 'string') return []
  const cleaned = name.trim().toLowerCase()
    .replace(/[()[\]]/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  if (cleaned.length < 6) return []
  if (!/[0-9]/.test(cleaned) && !cleaned.includes('-')) return []
  return [cleaned]
}

/**
 * Derive the strings that identify one configured route in the catalog.
 * @param routeKey - provider key from the configuration (for example `command`).
 * @param providerConfig - that provider's configuration.
 * @returns lowercase hints.
 */
export function providerHints(routeKey, providerConfig) {
  const baseURL = typeof providerConfig?.baseURL === 'string' ? providerConfig.baseURL : ''
  let host = ''
  try {
    host = baseURL === '' ? '' : new URL(baseURL).host.toLowerCase()
  } catch {
    host = ''
  }
  return {
    key: String(routeKey ?? '').toLowerCase(),
    name: typeof providerConfig?.displayName === 'string' ? providerConfig.displayName.toLowerCase() : '',
    host,
    env: typeof providerConfig?.apiKeyEnv === 'string' ? providerConfig.apiKeyEnv.toLowerCase() : '',
  }
}

/**
 * The vendor namespace a gateway id carries, if any.
 * @param id - gateway model id, such as `zai-org/GLM-5.1`.
 * @returns the namespace, or an empty string.
 */
export function namespaceOf(id) {
  const text = String(id ?? '').trim()
  const slash = text.indexOf('/')
  return slash > 0 ? text.slice(0, slash) : ''
}

/**
 * How strongly a catalog provider id corresponds to one gateway namespace.
 *
 * A gateway may namespace a model after the vendor (`zai-org/GLM-5.1`) while
 * the catalog files it under a shorter vendor id (`z-ai` or `zhipuai`), so an
 * exact token and a containment relation both count — the latter less.
 * @param namespace - alphanumeric namespace of the gateway id.
 * @param providerId - catalog provider id.
 * @returns 1, 0.5 or 0.
 */
function namespaceAffinity(namespace, providerId) {
  if (namespace === '') return 0
  const token = alnum(providerId)
  if (token === '') return 0
  if (token === namespace) return 1
  return token.includes(namespace) || namespace.includes(token) ? 0.5 : 0
}

/**
 * Score how well one catalog provider identity matches a configured route.
 *
 * A gateway is often catalogued under a longer vendor id (`command` →
 * `commandcode`) or reachable at a host the catalog records, so identity is
 * compared loosely but only ever used to break ties between candidates.
 * @param providerId - catalog provider id.
 * @param provider - catalog provider metadata.
 * @param hint - hints from {@link providerHints}.
 * @returns score, 0 when nothing ties them.
 */
export function providerScore(providerId, provider, hint) {
  const token = alnum(hint.key) === '' ? alnum(hint.name) : alnum(hint.key)
  if (token === '') return 0
  let score = 0
  const idToken = alnum(providerId)
  if (idToken === token) score = 6
  else if (idToken !== '' && (idToken.includes(token) || token.includes(idToken))) score = 4
  const api = typeof provider?.api === 'string' ? provider.api.toLowerCase() : ''
  if (api !== '') {
    try {
      const apiHost = new URL(api).host.toLowerCase()
      if (hint.host !== '' && apiHost === hint.host) score = Math.max(score, 6)
      else if (apiHost.includes(token)) score = Math.max(score, 3)
    } catch {
      // A catalog URL that does not parse is not evidence.
    }
  }
  const env = Array.isArray(provider?.env) ? provider.env.map(value => value.toLowerCase()) : []
  if (hint.env !== '' && env.includes(hint.env)) score = Math.max(score, 6)
  return score
}

/** How much useful data one facts row carries; used only as a tiebreaker. */
function factsScore(facts) {
  const [context, output, image, efforts, reasoning] = facts ?? []
  return (context > 0 ? 1 : 0) + (output > 0 ? 1 : 0) + (image === 1 ? 1 : 0)
    + (efforts ? 1 : 0) + (reasoning === 1 ? 0.5 : 0)
}

/** A stable identity for one facts row, for ambiguity tests. */
function factsKey(facts) {
  return Array.isArray(facts) ? facts.join('|') : 'missing'
}

/**
 * Resolve one configured model against the catalog.
 *
 * Exact ids win over namespace-stripped ones, which win over display names.
 * Two equally strong candidates that state different facts are reported as
 * ambiguous instead of one being picked at random.
 * @param catalog - compact catalog.
 * @param index - index from {@link buildIndex}.
 * @param routeKey - provider key from the configuration.
 * @param providerConfig - that provider's configuration.
 * @param modelId - configured model id.
 * @param modelName - configured display name.
 * @returns a match, an ambiguity report, or `undefined` when nothing matches.
 */
export function matchModel(catalog, index, routeKey, providerConfig, modelId, modelName) {
  const hint = providerHints(routeKey, providerConfig)
  const candidates = []
  const seen = new Set()
  const collect = (keys, kind) => {
    for (const [position, key] of keys.entries()) {
      for (const hit of index.byLower.get(key) ?? []) {
        const identity = `${hit.providerId}\u0000${hit.modelId}`
        if (seen.has(identity)) continue
        seen.add(identity)
        candidates.push({ ...hit, kind, position })
      }
    }
  }
  collect(idKeys(modelId), 'id')
  if (candidates.length === 0) collect(nameKeys(modelName), 'name')
  if (candidates.length === 0) return undefined

  const namespace = alnum(namespaceOf(modelId))
  for (const candidate of candidates) {
    const provider = catalog.providers?.[candidate.providerId] ?? {}
    candidate.providerScore = providerScore(candidate.providerId, provider, hint)
    candidate.namespaceScore = namespaceAffinity(namespace, candidate.providerId)
    candidate.firstParty = FIRST_PARTY.has(candidate.providerId.toLowerCase()) ? 1 : 0
    candidate.completeness = factsScore(candidate.facts)
  }
  // Trust evidence about the vendor over the shape of the key: a reseller can
  // list `zai-org/GLM-5.1` verbatim while the first-party entry uses a bare id.
  candidates.sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === 'id' ? -1 : 1
    if (left.namespaceScore !== right.namespaceScore) return right.namespaceScore - left.namespaceScore
    if (left.providerScore !== right.providerScore) return right.providerScore - left.providerScore
    if (left.firstParty !== right.firstParty) return right.firstParty - left.firstParty
    if (left.completeness !== right.completeness) return right.completeness - left.completeness
    return left.position - right.position
  })

  const best = candidates[0]
  const second = candidates[1]
  if (second !== undefined && second.kind === best.kind
    && second.namespaceScore === best.namespaceScore && second.providerScore === best.providerScore
    && second.firstParty === best.firstParty && factsKey(best.facts) !== factsKey(second.facts)) {
    return {
      ambiguous: true,
      candidates: [best, second].map(candidate => `${candidate.providerId}/${candidate.modelId}`),
    }
  }
  return { providerId: best.providerId, modelId: best.modelId, how: best.kind, facts: best.facts }
}

/** Whether one field counts as "not filled in yet". */
function isEmpty(field, value) {
  if (field === 'contextWindow' || field === 'maxTokens') {
    return !(typeof value === 'number' && Number.isFinite(value) && value > 0)
  }
  if (field === 'input') return !(Array.isArray(value) && value.length > 0)
  return value === undefined || value === null
}

/**
 * The capability fields one model should carry.
 * @param facts - catalog facts row, when the model matched.
 * @param defaults - user-chosen defaults.
 * @returns proposed fields; a field the source says nothing about is absent.
 */
export function proposedFor(facts, defaults) {
  const proposed = {}
  const matched = Array.isArray(facts)
  const context = matched ? facts[0] : 0
  const output = matched ? facts[1] : 0
  const image = matched ? facts[2] === 1 : false
  const effortsText = matched && typeof facts[3] === 'string' ? facts[3] : ''
  const reasoning = matched ? facts[4] === 1 : false

  if (context > 0) proposed.contextWindow = context
  else if (defaults.contextWindow > 0) proposed.contextWindow = defaults.contextWindow

  if (output > 0) proposed.maxTokens = output
  else if (defaults.maxTokens > 0) proposed.maxTokens = defaults.maxTokens

  if (image) proposed.input = ['text', 'image']
  else if (!matched && defaults.image !== false) proposed.input = ['text', 'image']

  const efforts = effortsText === '' ? [] : effortsText.split(',').filter(level => LEVELS.includes(level))
  if (efforts.length > 0) proposed.reasoningEfforts = Object.fromEntries(efforts.map(level => [level, level]))
  else if (defaults.efforts !== undefined && Object.keys(defaults.efforts).length > 0) {
    // No declared levels: a toggle-style or unmatched model still gets the
    // configured ladder, because that is the only way the composer can offer
    // an effort at all.
    if (!matched || reasoning) proposed.reasoningEfforts = { ...defaults.efforts }
  }
  return proposed
}

/**
 * Build the plan: one row per configured model, with the fields still to write.
 * @param options - catalog, index, provider configurations, defaults and mode.
 * @returns plan rows plus their summary.
 */
export function buildPlan({ catalog, index, providers, defaults, onlyEmpty = true }) {
  const rows = []
  for (const [routeKey, providerConfig] of Object.entries(providers ?? {})) {
    const models = Array.isArray(providerConfig?.models) ? providerConfig.models : []
    models.forEach((model, position) => {
      const id = typeof model?.id === 'string' ? model.id : ''
      const name = typeof model?.name === 'string' ? model.name : ''
      const current = {
        contextWindow: model?.contextWindow,
        maxTokens: model?.maxTokens,
        input: model?.input,
        reasoningEfforts: model?.reasoningEfforts,
      }
      const match = id === '' ? undefined : matchModel(catalog, index, routeKey, providerConfig, id, name)
      const ambiguous = match?.ambiguous === true
      // A model the catalog states twice and disagrees about is no more known
      // than one it does not list, so it falls back to the defaults too; the
      // plan still reports it as ambiguous so the write stays explainable.
      const facts = match !== undefined && !ambiguous ? match.facts : undefined
      const proposed = id === '' ? {} : proposedFor(facts, defaults)
      const writes = {}
      for (const [field, value] of Object.entries(proposed)) {
        if (!onlyEmpty || isEmpty(field, current[field])) writes[field] = value
      }
      rows.push({
        provider: routeKey,
        index: position,
        id,
        name,
        match: ambiguous
          ? { ambiguous: true, candidates: match.candidates }
          : match === undefined
            ? null
            : { providerId: match.providerId, modelId: match.modelId, how: match.how },
        suggested: proposed,
        current,
        writes,
      })
    })
  }
  return { rows, summary: summarize(rows) }
}

/**
 * Count a plan's outcomes for the page header.
 * @param rows - plan rows.
 * @returns matched/unmatched/ambiguous counts and the size of the pending write.
 */
export function summarize(rows) {
  const summary = { total: rows.length, matched: 0, unmatched: 0, ambiguous: 0, rowsToWrite: 0, fieldsToWrite: 0 }
  for (const row of rows) {
    if (row.match === null) summary.unmatched += 1
    else if (row.match.ambiguous === true) summary.ambiguous += 1
    else summary.matched += 1
    const fields = Object.keys(row.writes).length
    if (fields > 0) {
      summary.rowsToWrite += 1
      summary.fieldsToWrite += fields
    }
  }
  return summary
}

/**
 * Turn pending writes into settings path operations.
 * @param rows - plan rows.
 * @returns path-addressed `set` operations.
 */
export function opsOf(rows) {
  const ops = []
  for (const row of rows) {
    for (const [field, value] of Object.entries(row.writes)) {
      ops.push({ op: 'set', path: ['providers', row.provider, 'models', String(row.index), field], value })
    }
  }
  return ops
}

/** A positive integer, or nothing (local copy for the sync planner). */
function countOf(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined
}

/**
 * Diff one provider's configured models against what its endpoint advertises.
 *
 * Comparison is case-insensitive because gateways spell ids inconsistently
 * between their listing and a hand-written config. A model absent from the
 * listing is only dropped when `prune` is on *and* the listing is non-empty:
 * an empty or failed listing says nothing about what the route can serve, so
 * it must never empty a working configuration.
 * @param existing - configured model entries.
 * @param discovered - models the endpoint advertises.
 * @param options - whether delisted models may be removed.
 * @returns additions, indices to remove, and the resulting count.
 */
export function planProviderSync(existing, discovered, { prune = true } = {}) {
  const entries = Array.isArray(existing) ? existing : []
  const listed = new Map()
  for (const candidate of Array.isArray(discovered) ? discovered : []) {
    const id = typeof candidate?.id === 'string' ? candidate.id : ''
    if (id === '') continue
    const key = id.toLowerCase()
    if (!listed.has(key)) listed.set(key, candidate)
  }
  const have = new Set()
  const ids = entries.map((model) => {
    const id = typeof model?.id === 'string' ? model.id : ''
    if (id !== '') have.add(id.toLowerCase())
    return id
  })
  const adds = []
  for (const [key, candidate] of listed) {
    if (!have.has(key)) adds.push(candidate)
  }
  const removals = []
  if (prune && listed.size > 0) {
    ids.forEach((id, index) => {
      if (id !== '' && !listed.has(id.toLowerCase())) removals.push(index)
    })
  }
  return { adds, removals, kept: entries.length - removals.length }
}

/**
 * Settings operations for one provider's discovery diff.
 *
 * Removals are unset from the highest index down so each index still names the
 * entry it was computed from; additions then land at the post-removal length,
 * which the settings service accepts only as a whole-object set.
 * @param provider - provider key.
 * @param existing - configured model entries.
 * @param sync - the diff from {@link planProviderSync}.
 * @returns path-addressed operations.
 */
export function syncOps(provider, existing, sync) {
  const entries = Array.isArray(existing) ? existing : []
  const ops = []
  for (const index of [...sync.removals].sort((left, right) => right - left)) {
    ops.push({ op: 'unset', path: ['providers', provider, 'models', String(index)] })
  }
  let position = entries.length - sync.removals.length
  for (const add of sync.adds) {
    const entry = { id: add.id, name: typeof add.name === 'string' && add.name !== '' ? add.name : add.id }
    const context = countOf(add.contextWindow)
    const output = countOf(add.maxTokens)
    if (context !== undefined) entry.contextWindow = context
    if (output !== undefined) entry.maxTokens = output
    if (Array.isArray(add.inputModalities) && add.inputModalities.includes('image')) entry.input = ['text', 'image']
    ops.push({ op: 'set', path: ['providers', provider, 'models', String(position)], value: entry })
    position += 1
  }
  return ops
}
