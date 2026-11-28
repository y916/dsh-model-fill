import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compactCatalog } from '../lib/core.js'

/** A tiny models.dev document. */
const RAW = {
  commandcode: {
    name: 'Command Code',
    api: 'https://api.commandcode.ai/provider/v1',
    env: ['COMMAND_API_KEY'],
    models: {
      'deepseek/deepseek-v4.1-flash': {
        id: 'deepseek/deepseek-v4.1-flash',
        reasoning: true,
        reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }],
        attachment: true,
        limit: { context: 1000000, output: 128000 },
      },
    },
  },
}

/** Point DSH_HOME at a throwaway directory holding one catalog cache file. */
function withCache() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-model-fill-'))
  mkdirSync(join(home, 'model-fill'), { recursive: true })
  writeFileSync(join(home, 'model-fill', 'catalog.json'), JSON.stringify({
    fetchedAt: '2026-11-28T00:00:00.000Z',
    catalog: compactCatalog(RAW),
  }))
  return home
}

/** A settings service stub that records writes. */
function fakeSettings({ providers, revision = 4, onMutate } = {}) {
  const state = {
    calls: [],
    revision,
    providers,
  }
  const service = {
    describe() {
      return [{
        ns: 'llm-pi-ai',
        revision: state.revision,
        value: { providers: state.providers },
        user: { providers: state.providers },
        schema: {},
      }]
    },
    async mutate(ns, ops, expected) {
      state.calls.push({ ns, ops, expected })
      if (onMutate !== undefined) await onMutate(state)
      state.providers = applyOps(state.providers, ops)
      state.revision += 1
    },
  }
  return { service, state }
}

/** A discovery stub: one listing per provider, or a thrown failure. */
function fakeLlm(listings = {}) {
  const calls = []
  return {
    calls,
    async discoverModels(namespace, request) {
      calls.push({ namespace, request })
      const entry = listings[request.provider]
      if (entry instanceof Error) throw entry
      return entry ?? []
    },
  }
}

/** Apply settings path operations to a provider map, for the test double. */
function applyOps(providers, ops) {
  const next = structuredClone(providers)
  for (const op of ops) {
    const [, provider, collection, index, field] = op.path
    if (collection !== 'models') throw new Error(`unexpected path ${op.path.join('.')}`)
    const models = next[provider].models
    if (op.op === 'unset') models.splice(Number(index), 1)
    else if (field === undefined) models[Number(index)] = structuredClone(op.value)
    else models[Number(index)][field] = structuredClone(op.value)
  }
  return next
}

/** Drive the real plugin entry and hand back its RPC dispatcher. */
async function boot(settingsService, llm = fakeLlm(), config = { onStartup: false, daily: false }) {
  const host = await import('../lib/index.js')
  let handler
  const ctx = {
    get: name => (name === 'connection'
      ? { register: (_owner, channel, dispatch) => { handler = dispatch; return () => {} } }
      : name === 'settings' ? settingsService : name === 'llm' ? llm : undefined),
    effect: callback => { callback() },
    logger: { warn() {} },
  }
  host.apply(ctx, config)
  assert.ok(handler !== undefined, 'apply registered a channel handler')
  return handler
}

const DEFAULTS = {
  contextWindow: 1_000_000,
  maxTokens: 64_000,
  image: true,
  efforts: { low: 'low', medium: 'medium', high: 'high' },
}

test('plan reads the cached catalog and reports both sources', async () => {
  process.env.DSH_HOME = withCache()
  const original = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('offline') }
  try {
    const { service } = fakeSettings({
      providers: {
        command: {
          baseURL: 'https://api.commandcode.ai/provider/v1',
          apiKeyEnv: 'COMMAND_API_KEY',
          models: [
            { id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
            { id: 'no-such-model', name: 'Unknown' },
          ],
        },
      },
    })
    const handler = await boot(service, fakeLlm())
    const answer = await handler('plan', { defaults: DEFAULTS, onlyEmpty: true }, undefined)
    assert.equal(answer.ok, true)
    assert.equal(answer.value.catalog.source, 'cache')
    assert.equal(answer.value.summary.matched, 1)
    assert.equal(answer.value.summary.unmatched, 1)
    const matched = answer.value.rows[0]
    assert.deepEqual(matched.writes, {
      contextWindow: 1000000,
      maxTokens: 128000,
      input: ['text', 'image'],
      reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
    })
    const unknown = answer.value.rows[1]
    assert.deepEqual(unknown.writes, {
      contextWindow: 1000000,
      maxTokens: 64000,
      input: ['text', 'image'],
      reasoningEfforts: DEFAULTS.efforts,
    })
  } finally {
    globalThis.fetch = original
  }
})

test('apply writes through the settings service with the read revision', async () => {
  process.env.DSH_HOME = withCache()
  const original = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('offline') }
  try {
    const { service, state } = fakeSettings({
      providers: {
        command: {
          baseURL: 'https://api.commandcode.ai/provider/v1',
          apiKeyEnv: 'COMMAND_API_KEY',
          models: [{ id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }],
        },
      },
    })
    const handler = await boot(service, fakeLlm())
    const answer = await handler('apply', { defaults: DEFAULTS, onlyEmpty: true }, undefined)
    assert.equal(answer.ok, true)
    assert.equal(answer.value.applied, 4)
    assert.equal(state.calls.length, 1)
    assert.equal(state.calls[0].ns, 'llm-pi-ai')
    assert.equal(state.calls[0].expected, 4)
    assert.deepEqual(state.calls[0].ops.map(op => op.path.join('.')), [
      'providers.command.models.0.contextWindow',
      'providers.command.models.0.maxTokens',
      'providers.command.models.0.input',
      'providers.command.models.0.reasoningEfforts',
    ])
  } finally {
    globalThis.fetch = original
  }
})

test('a revision conflict is recomputed and retried once', async () => {
  process.env.DSH_HOME = withCache()
  const original = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('offline') }
  let thrown = false
  try {
    const { service, state } = fakeSettings({
      providers: {
        command: { models: [{ id: 'deepseek/deepseek-v4.1-flash' }] },
      },
      onMutate: async (inner) => {
        if (thrown) return
        thrown = true
        inner.revision += 1
        throw new Error('settings namespace "llm-pi-ai" changed since it was read (expected revision 4, now 5)')
      },
    })
    const handler = await boot(service, fakeLlm())
    const answer = await handler('apply', { defaults: DEFAULTS, onlyEmpty: true }, undefined)
    assert.equal(answer.ok, true)
    assert.equal(state.calls.length, 2, 'one rejected write plus one retry')
    assert.equal(state.calls[1].expected, 5, 'the retry uses the fresh revision')
  } finally {
    globalThis.fetch = original
  }
})

test('providers from a lower layer are never rewritten', async () => {
  const home = withCache()
  process.env.DSH_HOME = home
  const original = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('offline') }
  try {
    const settings = {
      describe: () => [{
        ns: 'llm-pi-ai',
        revision: 2,
        value: { providers: { command: { models: [{ id: 'x' }] } } },
        user: {},
        schema: {},
      }],
      mutate: async () => { throw new Error('must not write') },
    }
    const handler = await boot(settings, fakeLlm())
    const answer = await handler('apply', { defaults: DEFAULTS }, undefined)
    assert.equal(answer.ok, false)
    assert.match(answer.error.message, /lower configuration layer/)
  } finally {
    globalThis.fetch = original
    rmSync(home, { recursive: true, force: true })
  }
})

test('sync adds gateway models, drops delisted ones, and fills capabilities', async () => {
  process.env.DSH_HOME = withCache()
  const original = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('offline') }
  try {
    const { service, state } = fakeSettings({
      providers: {
        command: {
          baseURL: 'https://api.commandcode.ai/provider/v1',
          apiKeyEnv: 'COMMAND_API_KEY',
          models: [
            { id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
            { id: 'old-model', name: 'Old' },
          ],
        },
        gateway: {
          baseURL: 'https://gateway.example/v1',
          models: [{ id: 'kept' }],
        },
        catalogless: {
          models: [{ id: 'x' }],
        },
      },
    })
    const llm = fakeLlm({
      command: [
        { id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
        { id: 'new-model', name: 'New Model', contextWindow: 200000, maxTokens: 32000, inputModalities: ['text', 'image'] },
      ],
      gateway: new Error('listing endpoint refused'),
    })
    const handler = await boot(service, llm)
    const answer = await handler('sync', { defaults: DEFAULTS, onlyEmpty: true, prune: true }, undefined)
    assert.equal(answer.ok, true, JSON.stringify(answer))
    assert.equal(answer.value.added, 1)
    assert.equal(answer.value.removed, 1)

    const models = state.providers.command.models
    assert.deepEqual(models.map(model => model.id), ['deepseek/deepseek-v4.1-flash', 'new-model'])
    const added = models[1]
    assert.equal(added.contextWindow, 200000)
    assert.equal(added.maxTokens, 32000)
    assert.deepEqual(added.input, ['text', 'image'])
    assert.deepEqual(added.reasoningEfforts, DEFAULTS.efforts, 'the fill pass supplies the thinking ladder')

    const gateway = answer.value.providers.find(report => report.provider === 'gateway')
    assert.equal(gateway.status, 'error')
    assert.deepEqual(state.providers.gateway.models.map(model => model.id), ['kept'],
      'a failed listing never prunes')
    const catalogless = answer.value.providers.find(report => report.provider === 'catalogless')
    assert.equal(catalogless.status, 'skipped')
    assert.deepEqual(state.providers.catalogless.models.map(model => model.id), ['x'])
    assert.ok(llm.calls.some(call => call.namespace === 'llm-pi-ai' && call.request.provider === 'command'))
  } finally {
    globalThis.fetch = original
  }
})

test('sync honours the prune switch', async () => {
  process.env.DSH_HOME = withCache()
  const original = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('offline') }
  try {
    const { service, state } = fakeSettings({
      providers: {
        command: { baseURL: 'https://gw.example/v1', models: [{ id: 'old-model' }] },
      },
    })
    const llm = fakeLlm({ command: [{ id: 'brand-new' }] })
    const handler = await boot(service, llm)
    const answer = await handler('sync', { defaults: DEFAULTS, onlyEmpty: true, prune: false }, undefined)
    assert.equal(answer.ok, true)
    assert.equal(answer.value.removed, 0)
    assert.deepEqual(state.providers.command.models.map(model => model.id), ['old-model', 'brand-new'])
  } finally {
    globalThis.fetch = original
  }
})

test('a request without defaults inherits the row configuration', async () => {
  process.env.DSH_HOME = withCache()
  const original = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('offline') }
  try {
    const { service } = fakeSettings({
      providers: { command: { models: [{ id: 'some-model' }] } },
    })
    const handler = await boot(service, fakeLlm(), {
      onStartup: false,
      daily: false,
      contextWindow: 500000,
      maxTokens: 32000,
      efforts: { high: 'high' },
    })
    const answer = await handler('plan', {}, undefined)
    assert.equal(answer.ok, true)
    assert.deepEqual(answer.value.defaults, {
      contextWindow: 500000,
      maxTokens: 32000,
      image: true,
      efforts: { high: 'high' },
    })
    assert.equal(answer.value.schedule.daily, false)
    assert.equal(answer.value.schedule.onStartup, false)
    assert.equal(answer.value.schedule.lastAuto, undefined)
  } finally {
    globalThis.fetch = original
  }
})
