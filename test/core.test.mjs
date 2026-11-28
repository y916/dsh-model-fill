import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildIndex, buildPlan, catalogSize, compactCatalog, effortsOf, idKeys, imageOf,
  matchModel, nameKeys, opsOf, planProviderSync, proposedFor, summarize, syncOps,
} from '../lib/core.js'

/** A miniature models.dev document with the shapes the real one uses. */
const RAW = {
  commandcode: {
    name: 'Command Code',
    api: 'https://api.commandcode.ai/provider/v1',
    env: ['COMMAND_API_KEY'],
    models: {
      'deepseek/deepseek-v4.1-flash': {
        id: 'deepseek/deepseek-v4.1-flash',
        reasoning: true,
        reasoning_options: [{ type: 'toggle' }, { type: 'effort', values: ['low', 'high', 'max'] }],
        attachment: true,
        limit: { context: 1000000, output: 128000 },
      },
      'z-ai/glm-5.3': {
        id: 'z-ai/glm-5.3',
        reasoning: true,
        reasoning_options: [{ type: 'toggle' }],
        attachment: true,
        limit: { context: 1000000, output: 64000 },
      },
      'plain-text-model': {
        id: 'plain-text-model',
        reasoning: false,
        attachment: false,
        limit: { context: 128000, output: 16000 },
      },
    },
  },
  openai: {
    name: 'OpenAI',
    api: 'https://api.openai.com/v1',
    env: ['OPENAI_API_KEY'],
    models: {
      'gpt-5.4-mini': {
        id: 'gpt-5.4-mini',
        reasoning: true,
        reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high'] }],
        modalities: { input: ['text', 'image'], output: ['text'] },
        limit: { context: 400000, output: 128000 },
      },
      'gpt-5.4': {
        id: 'gpt-5.4',
        reasoning: true,
        reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high'] }],
        modalities: { input: ['text'], output: ['text'] },
        limit: { context: 400000, output: 128000 },
      },
    },
  },
  reseller: {
    name: 'Reseller',
    api: 'https://reseller.example/v1',
    env: ['RESELLER_API_KEY'],
    models: {
      'gpt-5.4': {
        id: 'gpt-5.4',
        reasoning: false,
        attachment: false,
        limit: { context: 400000, output: 32000 },
      },
      // Only listed by two non-first-party resellers, and they disagree.
      'aggregate-only-model': {
        id: 'aggregate-only-model',
        reasoning: true,
        attachment: false,
        limit: { context: 100000, output: 8000 },
      },
    },
  },
  aggregator: {
    name: 'Aggregator',
    api: 'https://aggregator.example/v1',
    env: ['AGGREGATOR_API_KEY'],
    models: {
      'aggregate-only-model': {
        id: 'aggregate-only-model',
        reasoning: true,
        attachment: true,
        limit: { context: 200000, output: 16000 },
      },
    },
  },
}

const catalog = compactCatalog(RAW)
const index = buildIndex(catalog)
const DEFAULTS = { contextWindow: 1000000, maxTokens: 64000, image: true, efforts: { low: 'low', medium: 'medium', high: 'high' } }

test('compact catalog keeps only the facts the plugin reads', () => {
  assert.equal(catalogSize(catalog), 8)
  assert.deepEqual(catalog.models.commandcode['deepseek/deepseek-v4.1-flash'], [1000000, 128000, 1, 'low,high,max', 1])
  assert.deepEqual(catalog.models.commandcode['plain-text-model'], [128000, 16000, 0, '', 0])
  assert.equal(catalog.providers.commandcode.api, 'https://api.commandcode.ai/provider/v1')
  assert.deepEqual(catalog.providers.commandcode.env, ['COMMAND_API_KEY'])
})

test('image and effort readers accept both catalog shapes', () => {
  assert.equal(imageOf(RAW.openai.models['gpt-5.4-mini']), true)
  assert.equal(imageOf(RAW.openai.models['gpt-5.4']), false)
  assert.deepEqual(effortsOf(RAW.openai.models['gpt-5.4']), ['low', 'medium', 'high'])
  assert.deepEqual(effortsOf(RAW.commandcode.models['z-ai/glm-5.3']), [])
})

test('id keys fall back from namespace to bare id', () => {
  assert.deepEqual(idKeys('moonshotai/Kimi-K3:free'), ['moonshotai/kimi-k3:free', 'moonshotai/kimi-k3', 'kimi-k3:free', 'kimi-k3'])
  // A model-defining suffix is never stripped.
  assert.ok(!idKeys('gpt-5.4-mini').includes('gpt-5.4'))
})

test('name keys are only trusted when distinctive', () => {
  assert.deepEqual(nameKeys('Qwen3.8 Flash'), ['qwen3.8-flash'])
  assert.deepEqual(nameKeys('Flash'), [])
})

test('exact id matches the catalog entry', () => {
  const match = matchModel(catalog, index, 'command', RAW.commandcode, 'z-ai/glm-5.3', 'GLM-5.3')
  assert.equal(match.providerId, 'commandcode')
  assert.equal(match.modelId, 'z-ai/glm-5.3')
  assert.equal(match.how, 'id')
})

test('namespace stripping matches a gateway id', () => {
  const match = matchModel(catalog, index, 'command', RAW.commandcode, 'Kimi-K3:free', 'Kimi K3')
  assert.equal(match, undefined, 'the fixture has no Kimi entry')
  const glm = matchModel(catalog, index, 'command', RAW.commandcode, 'glm-5.3', 'GLM')
  assert.equal(glm.providerId, 'commandcode')
  assert.equal(glm.modelId, 'z-ai/glm-5.3')
})

test('display name matches when the id has no catalog entry', () => {
  const match = matchModel(catalog, index, 'command', RAW.commandcode, 'opaque-code', 'GPT-5.4 Mini')
  assert.equal(match.providerId, 'openai')
  assert.equal(match.modelId, 'gpt-5.4-mini')
  assert.equal(match.how, 'name')
})

test('vendor identity breaks ties between resellers', () => {
  const gateway = { baseURL: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY' }
  const match = matchModel(catalog, index, 'openai', gateway, 'gpt-5.4', 'GPT-5.4')
  assert.equal(match.providerId, 'openai')
  assert.equal(match.facts[2], 0, 'the first-party entry is text-only')
})

test('equally strong candidates with different facts are ambiguous', () => {
  const gateway = { baseURL: 'https://unknown.example/v1', apiKeyEnv: 'UNKNOWN_KEY' }
  const match = matchModel(catalog, index, 'unknown', gateway, 'aggregate-only-model', 'Aggregate Only')
  assert.equal(match.ambiguous, true)
  assert.equal(match.candidates.length, 2)
})

test('proposed fields prefer catalog facts and fall back to defaults', () => {
  const matched = proposedFor(catalog.models.commandcode['deepseek/deepseek-v4.1-flash'], DEFAULTS)
  assert.deepEqual(matched, {
    contextWindow: 1000000,
    maxTokens: 128000,
    input: ['text', 'image'],
    reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
  })
  const unmatched = proposedFor(undefined, DEFAULTS)
  assert.deepEqual(unmatched, {
    contextWindow: 1000000,
    maxTokens: 64000,
    input: ['text', 'image'],
    reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' },
  })
  const toggleOnly = proposedFor(catalog.models.commandcode['z-ai/glm-5.3'], DEFAULTS)
  assert.deepEqual(toggleOnly.reasoningEfforts, DEFAULTS.efforts, 'toggle-only models use the configured ladder')
  const noReasoning = proposedFor(catalog.models.commandcode['plain-text-model'], DEFAULTS)
  assert.equal(noReasoning.reasoningEfforts, undefined, 'a catalog "no reasoning" model is left unset')
})

test('plan only fills blank fields by default', () => {
  const providers = {
    command: {
      baseURL: 'https://api.commandcode.ai/provider/v1',
      apiKeyEnv: 'COMMAND_API_KEY',
      models: [
        { id: 'z-ai/glm-5.3', name: 'GLM-5.3', contextWindow: 200000, input: ['text', 'image'] },
        { id: 'mystery-model', name: 'Mystery' },
      ],
    },
  }
  const plan = buildPlan({ catalog, index, providers, defaults: DEFAULTS, onlyEmpty: true })
  assert.deepEqual(plan.summary, {
    total: 2, matched: 1, unmatched: 1, ambiguous: 0, rowsToWrite: 2, fieldsToWrite: 6,
  })
  const [glm, mystery] = plan.rows
  assert.deepEqual(glm.writes, { maxTokens: 64000, reasoningEfforts: DEFAULTS.efforts },
    'existing context window and image input are preserved')
  assert.deepEqual(mystery.writes, {
    contextWindow: 1000000, maxTokens: 64000, input: ['text', 'image'], reasoningEfforts: DEFAULTS.efforts,
  })
})

test('override mode rewrites every field the catalog states', () => {
  const providers = {
    command: {
      baseURL: 'https://api.commandcode.ai/provider/v1',
      apiKeyEnv: 'COMMAND_API_KEY',
      models: [{ id: 'z-ai/glm-5.3', contextWindow: 200000, input: ['text', 'image'] }],
    },
  }
  const plan = buildPlan({ catalog, index, providers, defaults: DEFAULTS, onlyEmpty: false })
  assert.deepEqual(plan.rows[0].writes, {
    contextWindow: 1000000, maxTokens: 64000, input: ['text', 'image'], reasoningEfforts: DEFAULTS.efforts,
  })
})

test('ambiguous models fall back to defaults but stay reported as ambiguous', () => {
  const providers = {
    unknown: { models: [{ id: 'aggregate-only-model' }] },
  }
  const plan = buildPlan({ catalog, index, providers, defaults: DEFAULTS, onlyEmpty: true })
  assert.equal(plan.summary.ambiguous, 1)
  assert.equal(plan.summary.matched, 0)
  assert.deepEqual(plan.rows[0].writes, {
    contextWindow: 1000000, maxTokens: 64000, input: ['text', 'image'], reasoningEfforts: DEFAULTS.efforts,
  })
})

test('ops address the provider array by index', () => {
  const rows = [
    { provider: 'command', index: 2, writes: { contextWindow: 1000000, input: ['text', 'image'] } },
  ]
  assert.deepEqual(opsOf(rows), [
    { op: 'set', path: ['providers', 'command', 'models', '2', 'contextWindow'], value: 1000000 },
    { op: 'set', path: ['providers', 'command', 'models', '2', 'input'], value: ['text', 'image'] },
  ])
})

test('summarize counts rows and fields', () => {
  const rows = [
    { match: { providerId: 'a', modelId: 'b' }, writes: { contextWindow: 1 } },
    { match: null, writes: { contextWindow: 1, input: ['text'] } },
    { match: { ambiguous: true }, writes: {} },
  ]
  assert.deepEqual(summarize(rows), {
    total: 3, matched: 1, unmatched: 1, ambiguous: 1, rowsToWrite: 2, fieldsToWrite: 3,
  })
})

test('provider sync adds new models and prunes delisted ones', () => {
  const existing = [
    { id: 'z-ai/glm-5.3' },
    { id: 'Kimi-K2.6' },
    { id: 'gone-model' },
  ]
  const discovered = [
    { id: 'z-ai/glm-5.3', name: 'GLM-5.3', contextWindow: 1000000, inputModalities: ['text', 'image'] },
    { id: 'kimi-k2.6', name: 'Kimi K2.6' },
    { id: 'brand-new', name: 'Brand New', maxTokens: 32000 },
  ]
  const sync = planProviderSync(existing, discovered, { prune: true })
  assert.deepEqual(sync.adds.map(model => model.id), ['brand-new'])
  assert.deepEqual(sync.removals, [2], 'only the model absent from the listing is dropped')
  assert.equal(sync.kept, 2)
})

test('provider sync keeps delisted models when pruning is off or the listing is empty', () => {
  const existing = [{ id: 'a' }, { id: 'b' }]
  assert.deepEqual(planProviderSync(existing, [{ id: 'a' }], { prune: false }).removals, [])
  assert.deepEqual(planProviderSync(existing, [], { prune: true }).removals, [],
    'an empty listing says nothing and must not empty the configuration')
  assert.deepEqual(planProviderSync(existing, undefined, { prune: true }).removals, [])
})

test('sync ops unset from the tail, then append whole entries', () => {
  const existing = [{ id: 'keep' }, { id: 'gone-a' }, { id: 'gone-b' }]
  const sync = { adds: [{ id: 'new-one', name: 'New One', contextWindow: 200000, inputModalities: ['text', 'image'] }], removals: [1, 2] }
  assert.deepEqual(syncOps('gateway', existing, sync), [
    { op: 'unset', path: ['providers', 'gateway', 'models', '2'] },
    { op: 'unset', path: ['providers', 'gateway', 'models', '1'] },
    {
      op: 'set',
      path: ['providers', 'gateway', 'models', '1'],
      value: { id: 'new-one', name: 'New One', contextWindow: 200000, input: ['text', 'image'] },
    },
  ])
})
