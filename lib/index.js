/**
 * Host half: fetch and cache the models.dev catalog, answer "what would you
 * write?" and perform the write through the official settings service.
 *
 * No provider route is registered and no LLM call is made: this plugin only
 * supplies configuration facts to the settings document the user already has.
 * @module dsh-model-fill
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  buildIndex, buildPlan, catalogSize, compactCatalog, LEVELS, opsOf, summarize,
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

/** The catalog the browser is offered: compact facts plus provenance. */
let memory = undefined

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

/**
 * Validate the defaults a browser sends.
 *
 * The browser is trusted (same-origin owner), but a stored setting can be
 * stale or hand-edited, so every field is checked before it can reach a write.
 * @param input - untrusted defaults object.
 * @returns sanitized defaults.
 */
function sanitizeDefaults(input) {
  const source = input !== null && typeof input === 'object' ? input : {}
  const efforts = {}
  if (source.efforts !== null && typeof source.efforts === 'object') {
    for (const [level, wire] of Object.entries(source.efforts)) {
      if (!LEVELS.includes(level) || level === 'off') continue
      if (typeof wire !== 'string' || wire.trim() === '') continue
      efforts[level] = wire.trim()
    }
  }
  return {
    contextWindow: positiveInt(source.contextWindow, 1_000_000),
    maxTokens: positiveInt(source.maxTokens, 64_000),
    image: source.image !== false,
    efforts,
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
 * @returns the printable catalog, its source and its timestamp.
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

/**
 * Build the plan the page renders and the apply step executes.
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
      const message = error instanceof Error ? error.message : String(error)
      if (!message.includes('changed since it was read')) throw error
    }
  }
  throw lastError ?? new Error('the settings write failed')
}

/** One RPC envelope; the transport turns a thrown value into an opaque 500. */
function failure(code, message) {
  return { ok: false, error: { code, message, details: {} } }
}

/**
 * Build the channel dispatcher around one settings service.
 * @param settings - host settings service.
 * @returns endpoint dispatcher.
 */
function createHandler(settings) {
  return async (endpoint, payload, signal) => {
    const request = payload !== null && typeof payload === 'object' ? payload : {}
    try {
      if (endpoint === 'plan') return { ok: true, value: await makePlan(settings, request, { signal }) }
      if (endpoint === 'refresh') return { ok: true, value: await makePlan(settings, request, { signal, force: true }) }
      if (endpoint === 'apply') return { ok: true, value: await applyPlan(settings, request, signal) }
      return failure('unknown-endpoint', `dsh-model-fill: unknown endpoint ${JSON.stringify(endpoint)}`)
    } catch (error) {
      return failure('model-fill', error instanceof Error ? error.message : String(error))
    }
  }
}

/** Required host services. */
export const inject = ['connection', 'webServer', 'settings']

/**
 * Register the RPC channel on the calling fiber, so a plugin reload or removal
 * withdraws it together with everything else this plugin owns.
 * @param ctx - host context.
 */
export function apply(ctx) {
  const connection = ctx.get('connection')
  const settings = ctx.get('settings')
  if (connection === undefined || settings === undefined) {
    ctx.logger?.warn?.('dsh-model-fill: connection or settings service is unavailable; the card is inert')
    return
  }
  const handler = createHandler(settings)
  ctx.effect(() => connection.register(ctx, CHANNEL, handler), 'dsh-model-fill: RPC channel')
}

export { summarize }
