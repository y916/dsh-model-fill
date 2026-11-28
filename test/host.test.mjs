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
      state.revision += 1
    },
  }
  return { service, state }
}

/** Drive the real plugin entry and hand back its RPC dispatcher. */
async function boot(settingsService) {
  const host = await import('../lib/index.js')
  let handler
  const ctx = {
    get: name => (name === 'connection'
      ? { register: (_owner, channel, dispatch) => { handler = dispatch; return () => {} } }
      : name === 'settings' ? settingsService : undefined),
    effect: callback => { callback() },
    logger: { warn() {} },
  }
  host.apply(ctx)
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
    const handler = await boot(service)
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
    const handler = await boot(service)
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
    const handler = await boot(service)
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
    const handler = await boot(settings)
    const answer = await handler('apply', { defaults: DEFAULTS }, undefined)
    assert.equal(answer.ok, false)
    assert.match(answer.error.message, /lower configuration layer/)
  } finally {
    globalThis.fetch = original
    rmSync(home, { recursive: true, force: true })
  }
})
