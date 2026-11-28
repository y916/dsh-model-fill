/**
 * Development smoke check: run the planner against a real models.dev snapshot
 * and one profile's provider configuration.
 *
 * Usage:
 *   node scripts/smoke.mjs <models-dev.json> <cordis.patch.yml> [providers]
 *
 * Both inputs are read locally; nothing is fetched or written. Kept out of the
 * published `files` list.
 */
import { readFileSync } from 'node:fs'
import { buildIndex, buildPlan, catalogSize, compactCatalog } from '../lib/core.js'

const [, , catalogPath, patchPath, only] = process.argv
if (catalogPath === undefined || patchPath === undefined) {
  console.error('usage: node scripts/smoke.mjs <models-dev.json> <cordis.patch.yml> [provider]')
  process.exit(2)
}

/** Load YAML through the dsh installation's js-yaml. */
async function loadYaml() {
  const base = process.env.DSH_PACKAGE_DIR
    ?? '/home/yf/.nvm/versions/node/v26.8.2/lib/node_modules/@deepseek-ai/dsh/node_modules/'
  const { createRequire } = await import('node:module')
  return createRequire(base)('js-yaml')
}

const yaml = await loadYaml()
const patch = yaml.load(readFileSync(patchPath, 'utf8'))
const entry = patch.find(row => row.id === 'llm-pi-ai')
if (entry === undefined) throw new Error('no llm-pi-ai entry in that patch')
const providers = entry.config.providers
const catalog = compactCatalog(JSON.parse(readFileSync(catalogPath, 'utf8')))
const index = buildIndex(catalog)
const defaults = {
  contextWindow: 1_000_000,
  maxTokens: 64_000,
  image: true,
  efforts: { low: 'low', medium: 'medium', high: 'high' },
}
const plan = buildPlan({ catalog, index, providers, defaults, onlyEmpty: true })
console.log('catalog models:', catalogSize(catalog))
console.log('summary:', plan.summary)

const stats = {}
for (const row of plan.rows) {
  if (only !== undefined && row.provider !== only) continue
  const stat = stats[row.provider] ??= { total: 0, matched: 0, unmatched: 0, ambiguous: 0, fields: 0, samples: [] }
  stat.total += 1
  if (row.match === null) stat.unmatched += 1
  else if (row.match.ambiguous === true) stat.ambiguous += 1
  else stat.matched += 1
  stat.fields += Object.keys(row.writes).length
  if (stat.samples.length < 4) {
    const source = row.match === null
      ? 'none'
      : row.match.ambiguous === true
        ? `AMBIG ${row.match.candidates.join(' | ')}`
        : `${row.match.providerId}/${row.match.modelId}`
    stat.samples.push(`${row.id} -> ${source} :: ${Object.keys(row.writes).join(',') || '-'}`)
  }
}
console.log(JSON.stringify(stats, null, 1))
console.log('ambiguous:', plan.rows.filter(row => row.match?.ambiguous === true).map(row => row.id).join(', ') || '(none)')
console.log('unmatched:', plan.rows.filter(row => row.match === null).map(row => row.id).join(', ') || '(none)')
const shrinks = plan.rows.filter(row => typeof row.current.contextWindow === 'number'
  && typeof row.writes.contextWindow === 'number' && row.writes.contextWindow < row.current.contextWindow)
console.log('rows that would shrink context:', shrinks.length)
