/**
 * Host half: fetch and cache the models.dev catalog, answer "what would you
 * write?", perform the write through the official settings service, and keep
 * the configured model lists in step with what each gateway advertises.
 *
 * No provider route is registered and no LLM call is made: discovery uses the
 * registry's own model-listing operation, and writes go through the settings
 * service the Models page already uses.
 * @module dsh-model-fill
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  buildIndex, buildPlan, catalogSize, compactCatalog, LEVELS, opsOf,
  planProviderSync, syncOps,
} from './core.js'

/** RPC channel the browser half calls. */
const CHANNEL = '/dsh-model-fill'
/** Catalog source. */
const CATALOG_URL = 'https://models.dev/api.json'
/** Settings namespace owned by the official pi-ai adapter. */
const NS = 'llm-pi-ai'
/** How long a fetched catalog stays fresh. */
const TTL_MS = 12 * 60 * 60 * 1000
/** Fetch ceiling. */
const FETCH_TIMEOUT_MS = 45_000
/** Settings revision conflicts retry this many extra times. */
const APPLY_ATTEMPTS = 2
/** How long after boot the first automatic sync waits. */
const STARTUP_DELAY_MS = 10_000
/** Per-provider listing ceiling; a hanging endpoint must not stall the queue. */
const DISCOVERY_TIMEOUT_MS = 25_000

/** The loaded catalog plus its provenance. */
let memory = undefined

/** Process-local runtime facts the card shows. */
const runtime = {
  /** Outcome of the newest automatic run. */
  lastAuto: undefined,
  /** Instant the daily run is armed for. */
  nextDailyAt: undefined,
}

/** Write the newest run outcome next to the catalog, for post-mortems. */
async function recordRun(entry) {
  try {
    const path = join(dirname(cachePath()), 'last-run.json')
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, JSON.stringify(entry, null, 2))
  } catch {
    // Diagnostics must never fail the run itself.
  }
}

/** Where the on-disk catalog cache lives. */
function cachePath() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'model-fill', 'catalog.json')
}

/** A positive integer, or the fallback. */
function positiveInt(value, fallback) {
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(number) && number > 0 ? Math.round(number) : fallback
}

/** Normalize one software-documented effort map. */
function sanitizeEfforts(input) {
  const efforts = {}
  if (input !== null && typeof input === 'object') {
    for (const [level, wire] of Object.entries(input)) {
      if (!LEVELS.includes(level) || level === 'off') continue
      if (typeof wire !== 'string' || wire.trim() === '') continue
      efforts[level] = wire.trim()
    }
  }
  return efforts
}

/**
 * Validate the defaults a browser or the profile config sends.
 *
 * Both callers are trusted, but a stored setting can be stale or hand-edited,
 * so every field is checked before it can reach a write.
 * @param input - untrusted defaults object.
 * @returns sanitized defaults.
 */
function sanitizeDefaults(input) {
  const source = input !== null && typeof input === 'object' ? input : {}
  return {
    contextWindow: positiveInt(source.contextWindow, 1_000_000),
    maxTokens: positiveInt(source.maxTokens, 64_000),
    image: source.image !== false,
    efforts: sanitizeEfforts(source.efforts),
  }
}

/**
 * Read the plugin row's own configuration.
 * @param raw - the row's `config` from `cordis.patch.yml`.
 * @returns resolved schedule, defaults and write mode.
 */
function pluginConfig(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const dailyAt = typeof source.dailyAt === 'string' && /^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(source.dailyAt)
    ? source.dailyAt
    : '03:30'
  return {
    onStartup: source.onStartup !== false,
    daily: source.daily !== false,
    dailyAt,
    onlyEmpty: source.onlyEmpty !== false,
    prune: source.prune !== false,
    defaults: sanitizeDefaults({
      contextWindow: source.contextWindow,
      maxTokens: source.maxTokens,
      image: source.image,
      // An omitted ladder must still offer thinking levels to models the
      // catalog does not list, so the shipped default is used instead of none.
      efforts: source.efforts === undefined
        ? { low: 'low', medium: 'medium', high: 'high' }
        : source.efforts,
    }),
  }
}

/** Read the disk cache, if any. */
async function readCache() {
  try {
    const parsed = JSON.parse(await readFile(cachePath(), 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return undefined
    if (!Number.isFinite(parsed.catalog?.version)) return undefined
    return parsed
  } catch {
    return undefined
  }
}

/** Persist the catalog next to the other DSH caches; failure is not fatal. */
async function writeCache(entry) {
  try {
    const path = cachePath()
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, JSON.stringify(entry))
  } catch {
    // A read-only home directory only costs a refetch on the next start.
  }
}

/** Combine an external abort with a timeout. */
function deadline(signal) {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS)
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
}

/**
 * Load the catalog: memory, then network, then disk.
 * @param options - force a network refresh and carry the caller's cancellation.
 * @returns the compact catalog, its source and its timestamp.
 */
async function loadCatalog({ force = false, signal } = {}) {
  const now = Date.now()
  if (!force && memory !== undefined && now - memory.at < TTL_MS) return memory
  try {
    const response = await fetch(CATALOG_URL, {
      signal: deadline(signal),
      headers: { accept: 'application/json' },
    })
    if (!response.ok) throw new Error(`catalog endpoint answered ${response.status}`)
    const catalog = compactCatalog(await response.json())
    memory = {
      at: now,
      fetchedAt: new Date(now).toISOString(),
      source: 'network',
      catalog,
      count: catalogSize(catalog),
    }
    await writeCache({ fetchedAt: memory.fetchedAt, catalog: memory.catalog })
    return memory
  } catch (error) {
    const cached = await readCache()
    if (cached !== undefined) {
      memory = {
        at: now,
        fetchedAt: cached.fetchedAt,
        source: 'cache',
        catalog: cached.catalog,
        count: catalogSize(cached.catalog),
      }
      return memory
    }
    throw error
  }
}

/**
 * Locate the pi-ai settings namespace and the layer its providers live in.
 * @param settings - host settings service.
 * @returns namespace, revision, providers and which layer they came from.
 */
function locateProviders(settings) {
  const descriptors = settings.describe()
  const target = descriptors.find(descriptor => descriptor.ns === NS)
    ?? descriptors.find(descriptor => descriptor.value !== null && typeof descriptor.value === 'object'
      && descriptor.value.providers !== null && typeof descriptor.value.providers === 'object')
  if (target === undefined) throw new Error('no configurable llm-pi-ai provider namespace is active')
  const userProviders = target.user?.providers
  if (userProviders !== null && typeof userProviders === 'object' && Object.keys(userProviders).length > 0) {
    return { ns: target.ns, revision: target.revision, providers: userProviders, layer: 'user' }
  }
  const inherited = target.value?.providers
  if (inherited === null || typeof inherited !== 'object' || Object.keys(inherited).length === 0) {
    throw new Error('no configured model providers were found')
  }
  return { ns: target.ns, revision: target.revision, providers: inherited, layer: 'inherited' }
}

/** Whether a settings failure is a revision conflict worth retrying. */
function isConflict(error) {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('changed since it was read')
}

/**
 * Build the plan the page renders and the fill step executes.
 * @param settings - host settings service.
 * @param payload - `{ defaults, onlyEmpty }` from the browser.
 * @param options - catalog refresh and cancellation.
 * @returns plan rows with provenance and summary.
 */
async function makePlan(settings, payload, options = {}) {
  const defaults = sanitizeDefaults(payload.defaults)
  const loaded = await loadCatalog({ force: options.force === true, signal: options.signal })
  const located = locateProviders(settings)
  const index = buildIndex(loaded.catalog)
  const built = buildPlan({
    catalog: loaded.catalog,
    index,
    providers: located.providers,
    defaults,
    onlyEmpty: payload.onlyEmpty !== false,
  })
  return {
    ns: located.ns,
    layer: located.layer,
    revision: located.revision,
    catalog: {
      fetchedAt: loaded.fetchedAt,
      source: loaded.source,
      models: loaded.count,
    },
    defaults,
    onlyEmpty: payload.onlyEmpty !== false,
    rows: built.rows,
    summary: built.summary,
  }
}

/**
 * Apply a plan through the settings service.
 *
 * A revision conflict is the normal outcome of the user saving the Models page
 * while this runs, so the plan is recomputed once against the new revision
 * instead of surfacing a failure.
 * @param settings - host settings service.
 * @param payload - `{ defaults, onlyEmpty }` from the browser.
 * @param signal - caller cancellation.
 * @returns the executed plan with the number of writes.
 */
async function applyPlan(settings, payload, signal) {
  let lastError
  for (let attempt = 0; attempt < APPLY_ATTEMPTS; attempt += 1) {
    const plan = await makePlan(settings, payload, { signal })
    if (plan.layer !== 'user') {
      throw new Error('these providers come from a lower configuration layer, so this plugin will not rewrite them')
    }
    const ops = opsOf(plan.rows)
    if (ops.length === 0) return { ...plan, applied: 0 }
    try {
      await settings.mutate(plan.ns, ops, plan.revision)
      return { ...plan, applied: ops.length }
    } catch (error) {
      lastError = error
      if (!isConflict(error)) throw error
    }
  }
  throw lastError ?? new Error('the settings write failed')
}

/**
 * Ask every route with an endpoint what models it currently serves.
 *
 * A route without a `baseURL` is skipped rather than guessed at: pi-ai catalog
 * routes answer from their installed catalog, which is not the same question a
 * gateway listing answers. A failed interrogation leaves that provider's
 * configuration untouched.
 * @param llm - the LLM registry's discovery operation.
 * @param providers - configured providers.
 * @param signal - caller cancellation.
 * @returns one report per provider, with the discovered models when it worked.
 */
async function discoverProviders(llm, providers, signal) {
  const reports = []
  for (const [key, providerConfig] of Object.entries(providers ?? {})) {
    const baseURL = typeof providerConfig?.baseURL === 'string' ? providerConfig.baseURL.trim() : ''
    if (baseURL === '') {
      reports.push({ provider: key, status: 'skipped', reason: 'no-endpoint' })
      continue
    }
    try {
      const timeout = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)
      const discovered = await llm.discoverModels(NS, {
        provider: key,
        baseURL,
        ...typeof providerConfig.api === 'string' ? { api: providerConfig.api } : {},
      }, signal === undefined ? timeout : AbortSignal.any([signal, timeout]))
      reports.push({ provider: key, status: 'ok', models: Array.isArray(discovered) ? discovered : [] })
    } catch (error) {
      reports.push({
        provider: key,
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return reports
}

/**
 * One synchronization pass: discover, then add and prune, then fill.
 *
 * Additions and removals land first so the fill pass sees the final list; each
 * step goes through the settings service with its own revision, and the caller
 * retries the whole pass when the page saved in between.
 * @param settings - host settings service.
 * @param llm - discovery operation owner.
 * @param payload - `{ defaults, onlyEmpty, prune }`.
 * @param options - catalog refresh and cancellation.
 * @returns a report of what changed.
 */
async function syncOnce(settings, llm, payload, options = {}) {
  const defaults = sanitizeDefaults(payload.defaults)
  const optionsUsed = {
    onlyEmpty: payload.onlyEmpty !== false,
    prune: payload.prune !== false,
  }
  const loaded = await loadCatalog({ force: options.forceCatalog === true, signal: options.signal })
  const located = locateProviders(settings)
  if (located.layer !== 'user') {
    throw new Error('these providers come from a lower configuration layer, so this plugin will not rewrite them')
  }
  const discovered = await discoverProviders(llm, located.providers, options.signal)

  const ops = []
  const reports = []
  let added = 0
  let removed = 0
  for (const report of discovered) {
    if (report.status !== 'ok') {
      reports.push(report)
      continue
    }
    const existing = located.providers[report.provider]?.models
    const sync = planProviderSync(existing, report.models, { prune: optionsUsed.prune })
    ops.push(...syncOps(report.provider, existing, sync))
    added += sync.adds.length
    removed += sync.removals.length
    reports.push({
      provider: report.provider,
      status: 'ok',
      discovered: report.models.length,
      added: sync.adds.length,
      removed: sync.removals.length,
      kept: sync.kept,
    })
  }

  if (ops.length > 0) await settings.mutate(located.ns, ops, located.revision)

  const fill = await applyPlan(settings, { defaults, onlyEmpty: optionsUsed.onlyEmpty }, options.signal)
  return {
    ns: located.ns,
    catalog: { fetchedAt: loaded.fetchedAt, source: loaded.source, models: loaded.count },
    providers: reports,
    added,
    removed,
    filled: fill.applied,
    summary: fill.summary,
    at: new Date().toISOString(),
  }
}

/**
 * Run one synchronization pass with conflict retry.
 * @param settings - host settings service.
 * @param llm - discovery operation owner.
 * @param payload - `{ defaults, onlyEmpty, prune }`.
 * @param options - catalog refresh and cancellation.
 * @returns a report of what changed.
 */
async function syncWithRetry(settings, llm, payload, options = {}) {
  let lastError
  for (let attempt = 0; attempt < APPLY_ATTEMPTS; attempt += 1) {
    try {
      return await syncOnce(settings, llm, payload, options)
    } catch (error) {
      lastError = error
      if (!isConflict(error)) throw error
    }
  }
  throw lastError ?? new Error('the synchronization failed')
}

/** Milliseconds until the next occurrence of a local `HH:MM`. */
function msUntil(hhmm) {
  const [hours, minutes] = hhmm.split(':').map(Number)
  const now = new Date()
  const next = new Date(now)
  next.setHours(hours ?? 3, minutes ?? 30, 0, 0)
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1)
  return next.getTime() - now.getTime()
}

/**
 * Build the per-process runner: one serialized queue, shared by the card's
 * manual sync and the scheduled runs, so two passes can never interleave their
 * index-addressed writes.
 * @param settings - host settings service.
 * @param llm - discovery operation owner.
 * @param config - resolved plugin configuration.
 * @returns manual runner and the automatic trigger.
 */
function createRunner(settings, llm, config) {
  let queue = Promise.resolve()
  const serialize = (task) => {
    const next = queue.then(task, task)
    queue = next.then(() => {}, () => {})
    return next
  }
  const run = (trigger, payload, options = {}) => serialize(async () => {
    void recordRun({ at: new Date().toISOString(), trigger, ok: false, phase: 'running' })
    try {
      const result = await syncWithRetry(settings, llm, payload, options)
      if (trigger !== 'manual') {
        runtime.lastAuto = {
          at: result.at,
          trigger,
          ok: true,
          added: result.added,
          removed: result.removed,
          filled: result.filled,
        }
        void recordRun({ ...runtime.lastAuto, providers: result.providers })
      }
      return result
    } catch (error) {
      void recordRun({
        at: new Date().toISOString(),
        trigger,
        ok: false,
        error: error instanceof Error ? error.stack ?? error.message : String(error),
      })
      throw error
    }
  })
  const auto = async (trigger) => {
    try {
      const result = await run(trigger, {
        defaults: config.defaults,
        onlyEmpty: config.onlyEmpty,
        prune: config.prune,
      }, { forceCatalog: true })
      return result
    } catch (error) {
      runtime.lastAuto = {
        at: new Date().toISOString(),
        trigger,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }
      return undefined
    }
  }
  return { run, auto }
}

/**
 * Escape the HMR transaction context attached to timers scheduled from `apply`.
 *
 * `apply` runs inside the HMR's exclusive transaction, and Node carries that
 * AsyncLocalStorage context into every callback scheduled from it — seconds
 * later, a settings write then looks like a *nested* transaction and is
 * refused. The HMR service exposes the same escape its own config watcher uses;
 * when it is absent (headless compositions) there is nothing to escape.
 * @param ctx - host context.
 * @returns a wrapper that runs one callback outside any attached transaction.
 */
function outsideTransactions(ctx) {
  const hmr = ctx.get('hmr')
  const storage = hmr !== null && typeof hmr === 'object' ? hmr.executing : undefined
  if (storage === undefined || typeof storage.exit !== 'function') return (task) => task()
  return (task) => storage.exit(task)
}

/** One RPC envelope; the transport turns a thrown value into an opaque 500. */
function failure(code, message) {
  return { ok: false, error: { code, message, details: {} } }
}

/**
 * Build the channel dispatcher.
 * @param settings - host settings service.
 * @param llm - discovery operation owner.
 * @param runner - process runner.
 * @param config - resolved plugin configuration.
 * @returns endpoint dispatcher.
 */
function createHandler(settings, llm, runner, config) {
  const schedule = () => ({
    onStartup: config.onStartup,
    daily: config.daily,
    dailyAt: config.dailyAt,
    nextDailyAt: runtime.nextDailyAt,
    lastAuto: runtime.lastAuto,
  })
  return async (endpoint, payload, signal) => {
    const rawRequest = payload !== null && typeof payload === 'object' ? payload : {}
    // A caller that omits the defaults inherits the row configuration, so the
    // profile can be the single place that decides them.
    const request = rawRequest.defaults === undefined
      ? { ...rawRequest, defaults: config.defaults }
      : rawRequest
    try {
      if (endpoint === 'plan') {
        const plan = await makePlan(settings, request, { signal })
        return { ok: true, value: { ...plan, schedule: schedule() } }
      }
      if (endpoint === 'refresh') {
        const plan = await makePlan(settings, request, { signal, force: true })
        return { ok: true, value: { ...plan, schedule: schedule() } }
      }
      if (endpoint === 'apply') return { ok: true, value: await applyPlan(settings, request, signal) }
      if (endpoint === 'sync') {
        const result = await runner.run('manual', {
          defaults: request.defaults,
          onlyEmpty: request.onlyEmpty !== false,
          prune: request.prune !== false,
        }, { forceCatalog: true })
        return { ok: true, value: { ...result, schedule: schedule() } }
      }
      return failure('unknown-endpoint', `dsh-model-fill: unknown endpoint ${JSON.stringify(endpoint)}`)
    } catch (error) {
      return failure('model-fill', error instanceof Error ? error.message : String(error))
    }
  }
}

/** Required host services. */
export const inject = ['connection', 'webServer', 'settings', 'llm']

/**
 * Register the RPC channel and the automatic synchronization schedule on the
 * calling fiber, so a plugin reload or removal withdraws all of it together.
 * @param ctx - host context.
 * @param rawConfig - the row's `config` from the profile patch.
 */
export function apply(ctx, rawConfig) {
  const connection = ctx.get('connection')
  const settings = ctx.get('settings')
  const llm = ctx.get('llm')
  if (connection === undefined || settings === undefined || llm === undefined) {
    ctx.logger?.warn?.('dsh-model-fill: connection, settings or llm is unavailable; the card is inert')
    return
  }
  const config = pluginConfig(rawConfig)
  const outside = outsideTransactions(ctx)
  const runner = createRunner(settings, llm, config)
  const handler = createHandler(settings, llm, runner, config)

  ctx.effect(() => connection.register(ctx, CHANNEL, handler), 'dsh-model-fill: RPC channel')

  if (config.onStartup) {
    ctx.effect(() => {
      const timeout = setTimeout(() => {
        outside(() => { void runner.auto('startup') })
      }, STARTUP_DELAY_MS)
      return () => clearTimeout(timeout)
    }, 'dsh-model-fill: startup sync')
  }

  if (config.daily) {
    ctx.effect(() => {
      let timeout
      let disposed = false
      const arm = () => {
        const delay = msUntil(config.dailyAt)
        runtime.nextDailyAt = new Date(Date.now() + delay).toISOString()
        timeout = setTimeout(() => {
          if (disposed) return
          outside(() => {
            void runner.auto('daily').finally(() => { if (!disposed) arm() })
          })
        }, delay)
      }
      arm()
      return () => {
        disposed = true
        clearTimeout(timeout)
        runtime.nextDailyAt = undefined
      }
    }, 'dsh-model-fill: daily sync')
  }
}
