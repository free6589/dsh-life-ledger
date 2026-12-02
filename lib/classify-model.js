/**
 * 模型抽取的接线层：**注入式 completer + 超时 + memo + 回落到关键词结果**。
 *
 * 三条边界先说死：
 *
 * 1. **零网络依赖。** 本文件不 import 任何 HTTP 客户端、SDK 或运行时服务，也不读
 *    环境变量、不碰时钟以外的 I/O。真正的模型调用是调用方注进来的一支函数
 *    （`createExtractor(complete)`）；测试拿假 completer 就能跑完所有分支，生产环境
 *    把宿主的那条调用注进来即可。**本波没有接任何真实服务**：仓库里唯一能拿到运行时
 *    llm 服务的地方是 `index.js` 的 Cordis 上下文，而这一波的写入链路在 `lib/memory.js`
 *    里，够不着它——所以这里只交注入式实现，接真服务是下一波改 `index.js` 一行的事。
 * 2. **默认关。** 开关是 `config.extractMode`（`'keyword' | 'model'`，默认 `'keyword'`）。
 *    关着的时候 {@link extractionOptionsOf} 返回 `null`，写入链路连抽取器都不建，
 *    一次模型调用都没有，落盘结果与改动前逐字节相同。
 * 3. **永不抛错。** 超时、completer 抛错、回包过不了 `validateExtraction` 三种情况
 *    一律回 `{ok: false, reason}`，由调用方保留关键词那一份。这里不 catch 调用方的
 *    错误，也不把模型的问题升级成写入失败——一条记录的字都不能因为模型没答上而丢。
 *
 * 模型回包的形状由 `lib/extract.js` 管：`docs/extract-prompt.md` §3 的 system prompt
 * 逐字在 `EXTRACT_SYSTEM_PROMPT` 里，§8 的 Schema 在 `validateExtraction` 里。本文件
 * 只负责"问、等、验、记"，不重写那两条。
 *
 * @module life-ledger/classify-model
 */

import {
  EXTRACT_SYSTEM_PROMPT,
  LEDGER_CLASS_IDS,
  parseExtractionReply,
  validateExtraction,
} from './extract.js'

/** 没配 `extractTimeoutMs` 时的默认预算（与 `lib/config.js` 的默认值一致）。 */
export const DEFAULT_EXTRACT_TIMEOUT_MS = 3000

/**
 * 13 个记账类 → 台账的 10 个主分类。
 *
 * 方向是 `lib/extract.js` 的 `LEGACY_CATEGORY_MAP` 反过来：那张表把旧主分类翻成记账
 * 类（`diet → meal`、`work → commute|work`…），这里把模型判的记账类翻回主分类，好让
 * 一条事实仍然落在 `config.categories` 认得的那十档里（`lib/fold.js` 的 `categoryKey`
 * 只认这十档）。
 *
 * 记账类与主分类不是一一对应，落回时取那张表的反向首项：
 *
 * - `meal → diet`、`clean → clean`、`release → release`、`violation → violation` 四项
 *   是原样对应；
 * - `commute` / `work` 都回 `work`（`work` 那两支在旧口径里本就是同一档）；
 * - `body` / `hospital` 都回 `body`；
 * - `housing` / `spending` / `social` / `bank` 在十档里没有对应项（`LEGACY_CATEGORY_MAP`
 *   里旧口径这几类本就散在 `other` 之外、没有记账类），回 `other`；
 * - `other` 回 `other`。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const LEDGER_CATEGORY_MAP = Object.freeze({
  meal: 'diet',
  housing: 'other',
  commute: 'work',
  body: 'body',
  clean: 'clean',
  spending: 'other',
  social: 'other',
  hospital: 'body',
  bank: 'other',
  work: 'work',
  release: 'release',
  violation: 'violation',
  other: 'other',
})

/**
 * 模型抽取的餐次枚举 → `diet` 细分表的 id。
 *
 * `lib/extract.js` 的 schema 把 `mealType` 限死在五个中文枚举（早饭 / 午饭 / 晚饭 /
 * 加餐 / 夜宵），这张表把它们落回 `lib/taxonomy.js` 的 `diet` 细分：
 * 早饭 → `breakfast`、午饭 → `lunch`、晚饭 → `dinner`、加餐 → `snack`、夜宵 → `snack`。
 *
 * **夜宵并进 `snack`，不另开 `night`。** `snack` 那一格的关键词本来就收着「宵夜 / 夜宵」
 * （`docs/METHOD.md` 第十一节），关键词判定判出来的夜宵一直落在 `snack`；抽取这一支若
 * 另开一格，同一句「晚上吃了点宵夜」会因为走哪条路落进两个不同的细分，历史记录、画像与
 * 查询的读法都跟着分叉。两支并成一格，映射写死在这里，METHOD 的归类表末段同步写明。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const MEAL_SUBTYPE = Object.freeze({
  早饭: 'breakfast',
  午饭: 'lunch',
  晚饭: 'dinner',
  加餐: 'snack',
  夜宵: 'snack',
})

/**
 * 抽取结果推导出来的二级细分。
 *
 * 模型只答 13 个记账类，不答这套二级细分（65 个格子是关键词口径的产物），所以能推导的
 * 只有 `meal` 一支：它带着 `mealType`，按 {@link MEAL_SUBTYPE} 落进餐次格。其余记账类
 * 没有可推导的细分信息，一律落 `general`——**不保留**关键词判出来的那一格，否则同一条
 * 记录的分类是模型判的、细分是关键词判的，两层口径混成一份，指纹上又看不出来。
 *
 * `meal` 缺 `mealType`（schema 要求必填，手搓的抽取结果可能没有）时同样落 `general`，
 * 不猜餐次。
 *
 * @param {string} category - `applyExtraction` 换算出来的主分类 id。
 * @param {object} extraction - `validateExtraction` 放行的那份结果。
 * @returns {string} 二级细分 id。
 */
export function deriveSubtype(category, extraction) {
  if (category !== 'diet') return 'general'
  const mealType = extraction?.fields?.mealType
  if (typeof mealType !== 'string') return 'general'
  const subtype = MEAL_SUBTYPE[mealType]
  return subtype === undefined ? 'general' : subtype
}

/**
 * 抽取的活配置：关着、或者配了开关却还没配模型时返回 `null`。
 *
 * 三道闸门缺一不可，顺序也就是"最省事的那道先挡"：
 *
 * 1. `extractMode !== 'model'` —— 默认档，一次模型都不调；
 * 2. `classifyModel` 去掉空白后为空 —— 开关开了但没点名模型，等于没开；
 * 3. 超时不是正整数就退回默认值（配置层已经拦过，这里防的是手搓的 config 对象）。
 *
 * @param {object} config - resolved（或 live）config 快照。
 * @returns {{model: string, timeoutMs: number}|null} 抽取器要的两项；关着时 `null`。
 */
export function extractionOptionsOf(config) {
  if (config?.extractMode !== 'model') return null
  const model = typeof config.classifyModel === 'string' ? config.classifyModel.trim() : ''
  if (model === '') return null
  const timeout = config.extractTimeoutMs
  const timeoutMs = Number.isInteger(timeout) && timeout > 0 ? timeout : DEFAULT_EXTRACT_TIMEOUT_MS
  return { model, timeoutMs }
}

/** 超时这条路的落点：与 completer 自己返回的值分开，免得撞上同形对象。 */
const TIMEOUT = Symbol('life-ledger extract timeout')

/**
 * 造一个抽取器：`complete` 是注入的模型面，`extract(text)` 是这一波唯一的入口。
 *
 * completer 的契约（越简单越好，测试与真实服务各实现一次）：
 *
 * ```js
 * complete({ model, systemPrompt, text, timeoutMs, signal }) => Promise<string|object>
 * ```
 *
 * 回包可以是模型原文（带不带代码围栏都行，`parseExtractionReply` 会剥）也可以已经
 * 是解析好的对象（直接进 `validateExtraction`）。抛错、超时、回包不合法都算"这次
 * 没拿到"，不抛给调用方。
 *
 * **memo 只记成功。** 同一段文本问第二次直接拿第一次的结论（`source: 'memo'`），
 * 不再调模型；超时与非法回包不记，免得一次网络抖动把这句话永久钉成关键词结果。
 *
 * @param {(request: {model: string, systemPrompt: string, text: string, timeoutMs: number,
 *   signal: AbortSignal|null}) => Promise<unknown>} complete - 注入的模型调用。
 * @param {object} [options]
 * @param {string} [options.model] - 模型 id，原样带进请求（有的服务按它选模型）。
 * @param {number} [options.timeoutMs] - 单次预算，正整数；默认 {@link DEFAULT_EXTRACT_TIMEOUT_MS}。
 * @param {string} [options.systemPrompt] - 覆盖 system prompt（默认 `lib/extract.js` 那份）。
 * @returns {{extract: (text: string, overrides?: object) => Promise<object>,
 *   clear: () => void, stats: () => object, size: () => number}}
 */
export function createExtractor(complete, options = {}) {
  if (typeof complete !== 'function') {
    throw new TypeError('createExtractor: complete must be a function')
  }
  const model = typeof options.model === 'string' ? options.model : ''
  const systemPrompt = typeof options.systemPrompt === 'string' ? options.systemPrompt : EXTRACT_SYSTEM_PROMPT
  const defaultTimeout = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_EXTRACT_TIMEOUT_MS
  /** 文本 → 已通过校验的抽取结果（只记成功，见函数头）。 */
  const memo = new Map()
  const counters = { calls: 0, memoHits: 0, timeouts: 0, failures: 0, invalid: 0, accepted: 0 }

  /**
   * 问一次模型，等到预算用完为止。
   *
   * 用 `Promise.race` 而不是 `AbortSignal` 收口：completer 爱不爱看 `signal` 是它的
   * 自由，这里的硬保证是"到点就返回"。
   *
   * 定时器**不** `unref()`：unref 掉之后它不能把事件循环撑住，一个永不落地的
   * completer 会让 Node 认为进程无事可做而退出——测试里表现为
   * `Promise resolution is still pending but the event loop has already resolved`
   * （机器越快越容易撞上），真实场景里则是超时保证被悄悄跳过。
   * 定时器必须活下去，直到 race 收口后由 `finally` 清掉。
   */
  const race = async (request, timeoutMs) => {
    let timer = null
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => resolve(TIMEOUT), timeoutMs)
    })
    const call = Promise.resolve()
      .then(() => complete(request))
      .then(value => ({ value }), error => ({ error }))
    try {
      return await Promise.race([call, deadline])
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  /**
   * 把一次回包读成抽取结果：对象直接验，字符串按 §1 的流水线剥围栏再解析。
   *
   * @param {unknown} reply - completer 的返回值。
   * @returns {{ok: true, extraction: object, reason: null}|{ok: false, extraction: null, reason: string}}
   */
  const readReply = reply => {
    const parsed = typeof reply === 'string' ? parseExtractionReply(reply) : validateExtraction(reply)
    if (parsed.ok !== true) {
      return { ok: false, extraction: null, reason: `invalid:${parsed.problem ?? 'unknown'}` }
    }
    return { ok: true, extraction: parsed.value, reason: null }
  }

  /**
   * 对一段文本做一次抽取。
   *
   * @param {string} text - 要归类的那句话（写入链路里就是记录的 `summary`）。
   * @param {object} [overrides] - `timeoutMs` / `model` 覆盖（测试与逐次预算用）。
   * @returns {Promise<{ok: boolean, extraction: object|null, reason: string|null,
   *   source: 'model'|'memo'|'fallback'}>} 三种落点：模型判出来了、memo 命中、回落。
   */
  const extract = async (text, overrides = {}) => {
    const body = typeof text === 'string' ? text : ''
    if (body.trim() === '') return { ok: false, extraction: null, reason: 'empty_text', source: 'fallback' }
    const hit = memo.get(body)
    if (hit !== undefined) {
      counters.memoHits += 1
      return { ok: true, extraction: hit, reason: null, source: 'memo' }
    }
    const timeoutMs = Number.isInteger(overrides.timeoutMs) && overrides.timeoutMs > 0
      ? overrides.timeoutMs
      : defaultTimeout
    const request = {
      model: typeof overrides.model === 'string' ? overrides.model : model,
      systemPrompt,
      text: body,
      timeoutMs,
      // 有的实现想真的掐断上游请求：给它一个信号，用不用随它。
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : null,
    }
    counters.calls += 1
    const settled = await race(request, timeoutMs)
    if (settled === TIMEOUT) {
      counters.timeouts += 1
      return { ok: false, extraction: null, reason: 'timeout', source: 'fallback' }
    }
    if (settled?.error !== undefined) {
      counters.failures += 1
      return { ok: false, extraction: null, reason: `error:${String(settled.error?.message ?? settled.error)}`, source: 'fallback' }
    }
    const read = readReply(settled?.value)
    if (read.ok !== true) {
      counters.invalid += 1
      return { ok: false, extraction: null, reason: read.reason, source: 'fallback' }
    }
    counters.accepted += 1
    memo.set(body, read.extraction)
    return { ok: true, extraction: read.extraction, reason: null, source: 'model' }
  }

  return {
    extract,
    /** 清空 memo（换口径、换模型时由调用方决定要不要重问）。 */
    clear() {
      memo.clear()
    },
    /** 调用计数：测试据此断言"关着时零调用"，不是实现自报。 */
    stats() {
      return { ...counters, memoSize: memo.size }
    },
    /** memo 里现在有几条。 */
    size() {
      return memo.size
    },
  }
}

/**
 * 把一份通过校验的抽取结果盖到一条投影记录上。
 *
 * 动三处：`category` 换成模型判的记账类换算出来的主分类；`subtype` 按抽取结果推导
 * （`deriveSubtype()`：`meal` 按 `mealType` 落餐次格，其余类落 `general`）；`fields` 换成
 * 模型那一份。`about` / `time` / `summary` 仍是关键词与事件层算的——模型只答 13 类的记账
 * 视角，这三样它一个字都不答。
 *
 * 细分为什么不保留关键词那一格：一条记录若分类是模型判的、细分是关键词判的，两层口径就
 * 混成了一份，而指纹只记"抽取开着"这一件事，读的人无从知道这一格是谁定的。推导出来的
 * 细分是模型那一路的证据（`mealType` 是它答的），落 `general` 也如实说明"这一路没有细分
 * 信息"，比留一格看起来像判过的关键词结果诚实。抽取关着或失败时不走这个函数，细分仍是
 * 关键词那一份（`lib/fold.js` 的 `describe()`），逐字节同旧口径。
 *
 * `ledgerClass` 原样挂进 `fields`：回放时能说清这条事实是哪个记账类判出来的，也是
 * 测试断言"用的是模型那份"的抓手。标准名（`standardName`）在 `validateExtraction` 里
 * 必须与 `ledgerClass` 逐字相同，所以只记一份就够。
 *
 * @param {object} record - 一条投影记录。
 * @param {object} extraction - `validateExtraction` 放行的那份结果。
 * @returns {object} 盖好的新记录；记账类不认识时原样返回（不猜）。
 */
export function applyExtraction(record, extraction) {
  const ledgerClass = typeof extraction?.ledgerClass === 'string' ? extraction.ledgerClass : ''
  const category = LEDGER_CATEGORY_MAP[ledgerClass]
  if (category === undefined || !LEDGER_CLASS_IDS.includes(ledgerClass)) return record
  const fields = extraction?.fields !== null && typeof extraction?.fields === 'object' ? extraction.fields : {}
  return { ...record, category, subtype: deriveSubtype(category, extraction), fields: { ...fields, ledgerClass } }
}
