# dsh-model-fill

**为 DSH 的自定义模型提供商补全能力参数，并让模型列表跟着网关走：查得到就按 [models.dev](https://models.dev) 的事实写，查不到就按你能改的默认值填；启动、每天定时、点按钮时自动重新同步。**

在 **设置 → 模型** 页底部加一张卡片。写入走官方设置服务，和模型页自己保存时是同一条路径。

## 它做两件事

**1. 补能力**（`providers.*.models` 的四个字段）

| 情况 | 写入 |
|---|---|
| 目录里查得到 | `limit.context` → `contextWindow`、`limit.output` → `maxTokens`、图片支持 → `input: [text,image]`、`reasoning_options` → `reasoningEfforts` |
| 查不到，或几条目录记录互相矛盾 | 卡片上的默认值（默认 1M / 64K / 图片 / low,medium,high） |
| 目录说「不思考」 | 不写 `reasoningEfforts`，不把模型钉成 `false` |
| 只有 toggle、没列档位 | 写默认档位表 |

匹配顺序：精确 id → 去变体后缀（`:free`/`-preview`…）→ 去 `vendor/` 命名空间 → 显示名。同一 id 多家目录时先看你的路由身份（命名空间、`baseURL` 主机、`apiKeyEnv`），再看第一方厂商；证据相同但数字打架的标「未确认」，按默认值填。

**2. 同步模型列表**（`providers.*.models` 增删）

对每个**带 `baseURL` 的供应商**向它自己的 `/models` 拉一次列表：

- 网关新增、你配置里没有的 → 追加，并把网关声明的上下文/输出/图片一起带上；
- 网关已下架、你配置里还有的 → 删除（可在卡片里关掉这个开关）；
- 网关拉取失败（key 失效、地址不通、协议不支持）→ **整个 provider 不动**，既不删也不加；
- 没有 `baseURL` 的 provider（pi-ai 自带目录路由）→ 跳过，不去猜。

## 触发时机

| 触发 | 做什么 |
|---|---|
| DSH 启动后 10 秒 | 刷新目录 + 同步列表 + 补能力，**直接写入**（只补空白字段） |
| 每天定时（默认 03:30 本地时间） | 同上 |
| 卡片上的 **同步全部** | 同上，立即执行 |
| 卡片上的 **应用写入** | 只重新补能力，不动模型列表 |

自动运行的参数来自 profile patch 里这一行的 `config`：

```yaml
- id: dsh-model-fill
  name: 'dsh-model-fill'
  config:
    onStartup: true      # 启动后自动同步
    daily: true          # 每天定时同步
    dailyAt: '03:30'     # 本地时间 HH:MM
    onlyEmpty: true      # 只补空白字段（不覆盖你手填的值）
    prune: true          # 删除网关已下架的模型
    contextWindow: 1000000
    maxTokens: 64000
    image: true
    efforts: { low: low, medium: medium, high: high }
```

卡片里的默认值和两个开关存在浏览器 `localStorage`，影响**手动**操作；自动运行用上面这份 `config`。两者都改也行，互不冲突。

## 安装

```sh
dsh plugin --profile web add github:y916/dsh-model-fill
```

装完刷新页面。之后每次打开 DSH 都会自动跑一遍。

## 安全边界

- 只写**用户配置层**里的 provider；来自更低层的只报告不写。
- 列表同步只在拿到**非空**结果时才可能删除；失败或空列表一律不动。
- 修订冲突（你在模型页保存的同时它在写）会重算一次再写，不会盲目覆盖。
- 所有写入都经过官方 `settings.mutate`，profile patch 里的注释、其它插件、`!!js` 表达式保持原样。
- 目录缓存 12 小时：`$DSH_HOME/model-fill/catalog.json`，**刷新目录**强制重下，断网回落缓存。

## 开发

```sh
node --test test/                       # 24 条测试，离线
node scripts/smoke.mjs <api.json> <cordis.patch.yml> [provider]
```

## 许可

MIT
