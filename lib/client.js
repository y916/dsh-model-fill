/**
 * Browser half: one card at the bottom of the official Models settings page.
 *
 * It shows what would be written (catalog facts where models.dev knows the
 * model, the configured defaults otherwise), lets the user tune those defaults
 * and the overwrite mode, and performs the write through the host half.
 * @module dsh-model-fill/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-model-fill',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Copy + state namespace. */
    const NS = 'model-fill'
    /** Host RPC channel. */
    const CHANNEL = '/dsh-model-fill'
    /** Defaults persist per browser, which is where they are edited. */
    const DEFAULTS_KEY = 'dsh-model-fill/defaults/v2'
    /** Overwrite-mode toggle, remembered like the defaults. */
    const MODE_KEY = 'dsh-model-fill/only-empty/v2'
    /** Whether a sync may also drop models the gateway no longer lists. */
    const PRUNE_KEY = 'dsh-model-fill/prune/v2'

    const EMPTY_DEFAULTS = { context: '1M', output: '64K', image: true, efforts: 'low,medium,high' }

    const CSS = `
.mf-card {
  display: flex; flex-direction: column; gap: 10px;
  margin: 16px 0 8px; padding: 14px 16px;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
}
.mf-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.mf-title { margin: 0; font-size: 14px; font-weight: 600; }
.mf-hint { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.mf-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.mf-field { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.mf-input {
  box-sizing: border-box; width: 96px; padding: 4px 8px; border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px;
}
.mf-input--wide { width: 148px; }
.mf-check { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.mf-button {
  padding: 5px 12px; border-radius: 6px; font: inherit; font-size: 12px;
  border: 1px solid var(--dsw-alias-border-l2); background: transparent;
  color: var(--dsw-alias-label-primary); cursor: pointer;
}
.mf-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.mf-button:disabled { opacity: 0.4; cursor: default; }
.mf-button--primary {
  border-color: transparent;
  background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-foreground);
}
.mf-button--primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
.mf-status { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.mf-status--error { color: var(--dsw-alias-state-error-primary); }
.mf-status--ok { color: var(--dsw-alias-state-success-primary, var(--dsw-alias-label-secondary)); }
.mf-list {
  max-height: 320px; overflow: auto; border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
}
.mf-table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 12px; table-layout: fixed; }
.mf-table col.mf-col-model { width: 34%; }
.mf-table col.mf-col-source { width: 26%; }
.mf-table col.mf-col-writes { width: 40%; }
.mf-table th {
  position: sticky; top: 0; z-index: 1; text-align: left; font-weight: 500;
  color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-1);
  padding: 6px 8px; border-bottom: 1px solid var(--dsw-alias-border-l2); white-space: nowrap;
}
.mf-table td {
  padding: 5px 8px; border-bottom: 1px solid var(--dsw-alias-border-l2);
  vertical-align: top; word-break: break-all;
}
.mf-table tr:last-child td { border-bottom: none; }
.mf-id { font-family: var(--dsw-font-family-mono, ui-monospace, monospace); font-size: 11px; }
.mf-chip {
  display: inline-block; padding: 0 6px; border-radius: 9px; font-size: 11px; line-height: 17px;
  border: 1px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary);
}
.mf-chip--match { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }
.mf-chip--warn { border-color: var(--dsw-alias-state-warning-primary, var(--dsw-alias-border-l2)); }
.mf-writes { color: var(--dsw-alias-label-secondary); }
.mf-dim { color: var(--dsw-alias-label-tertiary); }
`

    /** Parse `1M`, `128K`, `1,000,000` or a plain number. */
    function parseCount(text, fallback) {
      if (typeof text === 'number' && Number.isFinite(text) && text > 0) return Math.round(text)
      const cleaned = String(text ?? '').trim().replace(/[, ]/g, '').toLowerCase()
      const match = /^([0-9]*\.?[0-9]+)([kmb])?$/.exec(cleaned)
      if (match === null) return fallback
      const unit = { k: 1e3, m: 1e6, b: 1e9 }[match[2]] ?? 1
      const value = Number(match[1]) * unit
      return Number.isFinite(value) && value > 0 ? Math.round(value) : fallback
    }

    /** Render a token count the way the Models page does. */
    function formatCount(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      if (value >= 1e6 && value % 1e5 === 0) return `${String(value / 1e6)}M`
      if (value >= 1e3) return `${String(Math.round(value / 1e3))}K`
      return String(value)
    }

    /** Parse `low,medium,high` into the wire map the adapter stores. */
    function parseEfforts(text) {
      const efforts = {}
      for (const raw of String(text ?? '').split(',')) {
        const level = raw.trim().toLowerCase()
        if (level === '' || level === 'off') continue
        if (!['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(level)) continue
        efforts[level] = level
      }
      return efforts
    }

    /** Read the stored defaults, falling back to the shipped ones. */
    function readDefaults() {
      try {
        const parsed = JSON.parse(window.localStorage.getItem(DEFAULTS_KEY) ?? 'null')
        if (parsed === null || typeof parsed !== 'object') return { ...EMPTY_DEFAULTS }
        return {
          context: typeof parsed.context === 'string' ? parsed.context : EMPTY_DEFAULTS.context,
          output: typeof parsed.output === 'string' ? parsed.output : EMPTY_DEFAULTS.output,
          efforts: typeof parsed.efforts === 'string' ? parsed.efforts : EMPTY_DEFAULTS.efforts,
          image: parsed.image !== false,
        }
      } catch {
        return { ...EMPTY_DEFAULTS }
      }
    }

    /** Read the stored overwrite mode. */
    function readOnlyEmpty() {
      try {
        return window.localStorage.getItem(MODE_KEY) !== 'false'
      } catch {
        return true
      }
    }

    /** Read whether a sync may prune delisted models. */
    function readPrune() {
      try {
        return window.localStorage.getItem(PRUNE_KEY) !== 'false'
      } catch {
        return true
      }
    }

    /** `2026-11-28T12:30:00Z` → `11-28 20:30` in the browser's zone. */
    function formatStamp(iso) {
      if (typeof iso !== 'string') return ''
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return ''
      const pad = value => String(value).padStart(2, '0')
      return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    /** Open a Remote envelope; the host answers `{ ok, value }`. */
    function unwrap(answer) {
      if (answer === null || typeof answer !== 'object') return answer
      if (answer.ok === false) {
        throw new Error(typeof answer.error?.message === 'string' ? answer.error.message : '请求被拒绝')
      }
      return 'value' in answer ? answer.value : answer
    }

    /** One capability field as short text. */
    function fieldText(t, field, value) {
      if (field === 'contextWindow' || field === 'maxTokens') return formatCount(value)
      if (field === 'input') return Array.isArray(value) && value.includes('image') ? t('textImage') : t('textOnly')
      if (field === 'reasoningEfforts') {
        const levels = Object.values(value ?? {}).filter(level => typeof level === 'string')
        return levels.join('/')
      }
      return String(value)
    }

    /** The card shown in the Models page footer. */
    function ModelFillCard(props) {
      const { call, t } = props
      const [defaults, setDefaults] = React.useState(readDefaults)
      const [onlyEmpty, setOnlyEmpty] = React.useState(readOnlyEmpty)
      const [prune, setPrune] = React.useState(readPrune)
      const [plan, setPlan] = React.useState(null)
      const [busy, setBusy] = React.useState('')
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [showAll, setShowAll] = React.useState(false)

      React.useEffect(() => {
        try {
          window.localStorage.setItem(DEFAULTS_KEY, JSON.stringify(defaults))
        } catch {
          // A blocked localStorage only costs remembering the values.
        }
      }, [defaults])

      React.useEffect(() => {
        try {
          window.localStorage.setItem(MODE_KEY, onlyEmpty ? 'true' : 'false')
        } catch {
          // Same as above.
        }
      }, [onlyEmpty])

      React.useEffect(() => {
        try {
          window.localStorage.setItem(PRUNE_KEY, prune ? 'true' : 'false')
        } catch {
          // Same as above.
        }
      }, [prune])

      const requestDefaults = React.useMemo(() => ({
        contextWindow: parseCount(defaults.context, 1_000_000),
        maxTokens: parseCount(defaults.output, 64_000),
        image: defaults.image !== false,
        efforts: parseEfforts(defaults.efforts),
      }), [defaults])

      const run = React.useCallback(async (endpoint) => {
        setBusy(endpoint)
        setError('')
        setNotice('')
        try {
          const planPayload = { defaults: requestDefaults, onlyEmpty }
          if (endpoint === 'sync') {
            const report = unwrap(await call('sync', { ...planPayload, prune }))
            setNotice(`${t('syncDone')} +${report.added} / -${report.removed} / ${report.filled} ${t('fields')}`)
            setPlan(unwrap(await call('plan', planPayload)))
            return
          }
          if (endpoint === 'apply') {
            const result = unwrap(await call('apply', planPayload))
            setNotice(`${result.applied > 0 ? t('applied') : t('nothingToDo')} (${result.applied})`)
            setPlan(unwrap(await call('plan', planPayload)))
            return
          }
          setPlan(unwrap(await call(endpoint, planPayload)))
        } catch (problem) {
          setError(problem instanceof Error ? problem.message : String(problem))
        } finally {
          setBusy('')
        }
      }, [call, requestDefaults, onlyEmpty, prune, t])

      React.useEffect(() => {
        run('plan')
        // Analyse once when the card mounts; re-run is an explicit action.
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [])

      const rows = plan?.rows ?? []
      const visible = showAll ? rows : rows.filter(row => Object.keys(row.writes).length > 0)
      const summary = plan?.summary
      const schedule = plan?.schedule
      const stamp = plan?.catalog?.fetchedAt
      const stampText = typeof stamp === 'string' ? stamp.slice(0, 16).replace('T', ' ') : '—'
      const busyNow = busy !== ''
      const inherited = plan?.layer === 'inherited'

      const autoLine = schedule === undefined ? '' : [
        `${t('lastAuto')} ${schedule.lastAuto === undefined ? t('never') : `${formatStamp(schedule.lastAuto.at)}${schedule.lastAuto.ok === false ? ` (${t('failed')})` : ` +${schedule.lastAuto.added} / -${schedule.lastAuto.removed} / ${schedule.lastAuto.filled}`}`}`,
        schedule.daily
          ? `${t('dailyAt')} ${schedule.dailyAt} · ${t('next')} ${formatStamp(schedule.nextDailyAt)}`
          : t('dailyOff'),
        schedule.onStartup ? t('onStartupOn') : t('onStartupOff'),
      ].join(' · ')

      const chip = (row) => {
        if (row.match === null) return h('span', { className: 'mf-chip mf-chip--warn' }, t('unmatched'))
        if (row.match.ambiguous === true) return h('span', { className: 'mf-chip mf-chip--warn' }, t('ambiguous'))
        return h('span', { className: 'mf-chip mf-chip--match' }, `${row.match.providerId}/${row.match.modelId}`)
      }

      return h('section', { className: 'mf-card', 'aria-label': t('title') }, [
        h('div', { className: 'mf-head' }, [
          h('h3', { className: 'mf-title', key: 'title' }, t('title')),
          h('span', { className: 'mf-chip', key: 'layer' }, inherited ? t('readOnly') : t('layerUser')),
        ]),
        h('p', { className: 'mf-hint', key: 'hint' }, t('hint')),

        h('div', { className: 'mf-row', key: 'defaults' }, [
          h('label', { className: 'mf-field', key: 'context' }, [
            t('defaultContext'),
            h('input', {
              className: 'mf-input',
              value: defaults.context,
              onChange: event => setDefaults({ ...defaults, context: event.target.value }),
              'aria-label': t('defaultContext'),
            }),
          ]),
          h('label', { className: 'mf-field', key: 'output' }, [
            t('defaultOutput'),
            h('input', {
              className: 'mf-input',
              value: defaults.output,
              onChange: event => setDefaults({ ...defaults, output: event.target.value }),
              'aria-label': t('defaultOutput'),
            }),
          ]),
          h('label', { className: 'mf-field', key: 'efforts' }, [
            t('defaultEfforts'),
            h('input', {
              className: 'mf-input mf-input--wide',
              value: defaults.efforts,
              onChange: event => setDefaults({ ...defaults, efforts: event.target.value }),
              'aria-label': t('defaultEfforts'),
            }),
          ]),
          h('label', { className: 'mf-check', key: 'image' }, [
            h('input', {
              type: 'checkbox',
              checked: defaults.image !== false,
              onChange: event => setDefaults({ ...defaults, image: event.target.checked }),
            }),
            t('defaultImage'),
          ]),
        ]),

        h('div', { className: 'mf-row', key: 'actions' }, [
          h('button', {
            key: 'sync',
            type: 'button',
            className: 'mf-button mf-button--primary',
            disabled: busyNow || inherited,
            onClick: () => run('sync'),
          }, busy === 'sync' ? t('syncing') : t('sync')),
          h('button', {
            key: 'apply',
            type: 'button',
            className: 'mf-button',
            disabled: busyNow || plan === null || (summary?.fieldsToWrite ?? 0) === 0 || inherited,
            onClick: () => run('apply'),
          }, busy === 'apply' ? t('applying') : t('apply')),
          h('button', {
            key: 'plan',
            type: 'button',
            className: 'mf-button',
            disabled: busyNow,
            onClick: () => run('plan'),
          }, busy === 'plan' ? t('analyzing') : t('reanalyze')),
          h('button', {
            key: 'refresh',
            type: 'button',
            className: 'mf-button',
            disabled: busyNow,
            onClick: () => run('refresh'),
          }, busy === 'refresh' ? t('refreshing') : t('refresh')),
        ]),

        h('div', { className: 'mf-row', key: 'modes' }, [
          h('label', { className: 'mf-check', key: 'mode' }, [
            h('input', {
              type: 'checkbox',
              checked: onlyEmpty,
              onChange: event => setOnlyEmpty(event.target.checked),
            }),
            t('onlyEmpty'),
          ]),
          h('label', { className: 'mf-check', key: 'prune' }, [
            h('input', {
              type: 'checkbox',
              checked: prune,
              onChange: event => setPrune(event.target.checked),
            }),
            t('prune'),
          ]),
        ]),

        h('p', { className: 'mf-status', key: 'summary' }, [
          `${t('catalog')} ${stampText} · ${t('models')} ${plan?.catalog?.models ?? 0}`,
          summary === undefined ? '' : ` · ${t('matched')} ${summary.matched} · ${t('unmatched')} ${summary.unmatched} · ${t('ambiguous')} ${summary.ambiguous}`,
          summary === undefined ? '' : ` · ${t('pending')} ${summary.rowsToWrite} ${t('rows')} / ${summary.fieldsToWrite} ${t('fields')}`,
          plan?.catalog?.source === 'cache' ? ` · ${t('cachedCatalog')}` : '',
        ].join('')),

        autoLine === '' ? null : h('p', { className: 'mf-status', key: 'auto' }, autoLine),
        error === '' ? null : h('p', { className: 'mf-status mf-status--error', key: 'error' }, error),
        notice === '' ? null : h('p', { className: 'mf-status mf-status--ok', key: 'notice' }, notice),

        rows.length === 0 ? null : h('div', { className: 'mf-list', key: 'list' }, [
          h('table', { className: 'mf-table', key: 'table' }, [
            h('colgroup', { key: 'cols' }, [
              h('col', { className: 'mf-col-model', key: 'model' }),
              h('col', { className: 'mf-col-source', key: 'source' }),
              h('col', { className: 'mf-col-writes', key: 'writes' }),
            ]),
            h('thead', { key: 'head' }, h('tr', null, [
              h('th', { key: 'model' }, t('colModel')),
              h('th', { key: 'source' }, t('colSource')),
              h('th', { key: 'writes' }, t('colWrites')),
            ])),
            h('tbody', { key: 'body' }, visible.slice(0, 400).map(row => h('tr', { key: `${row.provider}/${row.index}` }, [
              h('td', { key: 'model' }, [
                h('span', { className: 'mf-id', key: 'id' }, row.id),
                h('div', { className: 'mf-dim', key: 'provider' }, row.provider),
              ]),
              h('td', { key: 'source' }, chip(row)),
              h('td', { key: 'writes' }, h('span', { className: 'mf-writes' },
                Object.entries(row.writes)
                  .map(([field, value]) => `${field} ${fieldText(t, field, value)}`)
                  .join(' · ') || h('span', { className: 'mf-dim' }, t('complete')))),
            ]))),
          ]),
        ]),
        rows.length === 0 ? null : h('label', { className: 'mf-check', key: 'showAll' }, [
          h('input', {
            type: 'checkbox',
            checked: showAll,
            onChange: event => setShowAll(event.target.checked),
          }),
          `${t('showAll')} (${rows.length})`,
        ]),
      ])
    }

    const zh = {
      title: '模型能力补全',
      hint: '查得到的模型按 models.dev 的事实写入上下文、输出上限、图片输入与思考档位；查不到或说法不一致的按下面的默认值补齐。「同步全部」还会先向每个带 API 地址的供应商重新拉模型列表：新增网关上的新模型，并按开关删除已下架的模型。',
      layerUser: '用户配置层',
      readOnly: '只读 · 配置来自更低层',
      defaultContext: '默认上下文',
      defaultOutput: '默认输出上限',
      defaultEfforts: '默认思考档位',
      defaultImage: '默认图片输入',
      onlyEmpty: '只填空字段（不覆盖已填写的值）',
      prune: '删除已下架的模型',
      sync: '同步全部',
      syncing: '同步中…',
      syncDone: '同步完成：新增/删除/补齐',
      apply: '应用写入',
      applying: '写入中…',
      reanalyze: '重新分析',
      analyzing: '分析中…',
      refresh: '刷新目录',
      refreshing: '刷新中…',
      catalog: '目录',
      models: '模型',
      matched: '命中',
      unmatched: '未收录',
      ambiguous: '未确认',
      pending: '将写入',
      rows: '行',
      fields: '字段',
      cachedCatalog: '使用本机缓存',
      applied: '已写入完成',
      nothingToDo: '没有需要写入的字段。',
      complete: '已完整',
      showAll: '显示全部模型',
      colModel: '模型',
      colSource: '来源',
      colWrites: '将写入',
      textOnly: '文本',
      textImage: '文本+图片',
      lastAuto: '上次自动更新',
      never: '尚未运行',
      failed: '失败',
      dailyAt: '每天',
      next: '下次',
      dailyOff: '每日定时已关闭',
      onStartupOn: '启动时更新',
      onStartupOff: '启动时更新已关闭',
    }

    const en = {
      title: 'Model capability fill',
      hint: 'Models the catalog knows get its real context window, output cap, image input and thinking levels; unknown or contradictory ones fall back to the defaults below. Sync also re-reads every provider endpoint first: new gateway models are added, and delisted ones are removed when that switch is on.',
      layerUser: 'user config layer',
      readOnly: 'read-only · providers come from a lower layer',
      defaultContext: 'Default context',
      defaultOutput: 'Default output cap',
      defaultEfforts: 'Default efforts',
      defaultImage: 'Default image input',
      onlyEmpty: 'Fill blank fields only (keep values you already set)',
      prune: 'Remove delisted models',
      sync: 'Sync all',
      syncing: 'Syncing…',
      syncDone: 'Synced: added/removed/filled',
      apply: 'Apply',
      applying: 'Applying…',
      reanalyze: 'Analyze again',
      analyzing: 'Analyzing…',
      refresh: 'Refresh catalog',
      refreshing: 'Refreshing…',
      catalog: 'Catalog',
      models: 'models',
      matched: 'matched',
      unmatched: 'unlisted',
      ambiguous: 'unconfirmed',
      pending: 'to write',
      rows: 'rows',
      fields: 'fields',
      cachedCatalog: 'using local cache',
      applied: 'Written',
      nothingToDo: 'Nothing left to write.',
      complete: 'complete',
      showAll: 'Show every model',
      colModel: 'Model',
      colSource: 'Source',
      colWrites: 'Will write',
      textOnly: 'text',
      textImage: 'text+image',
      lastAuto: 'Last automatic run',
      never: 'not yet',
      failed: 'failed',
      dailyAt: 'Daily at',
      next: 'next',
      dailyOff: 'daily run is off',
      onStartupOn: 'runs at startup',
      onStartupOff: 'startup run is off',
    }

    return {
      inject: ['slots', 'locale', 'connection'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-model-fill: copy')

        if (typeof document !== 'undefined') {
          ctx.effect(() => {
            const element = document.createElement('style')
            element.textContent = CSS
            document.head.append(element)
            return () => { element.remove() }
          }, 'dsh-model-fill: styles')
        }

        const t = ctx.locale.bind(NS)
        const call = async (endpoint, payload) => {
          const connection = ctx.get('connection')
          if (connection === undefined || typeof connection.rpc?.call !== 'function') {
            throw new Error('connection service is unavailable')
          }
          return connection.rpc.call(CHANNEL, endpoint, payload)
        }

        ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
          name: 'settings.models.footer',
          id: 'model-fill',
          order: 10,
          label: () => t('title'),
          locale: NS,
          inject: () => ({ call, t }),
        }, ModelFillCard))
      },
    }
  },
})
