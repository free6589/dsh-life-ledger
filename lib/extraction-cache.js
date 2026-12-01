/**
 * 抽取结果缓存：`(sessionId, seq) → 一次通过校验的抽取结果`。
 *
 * 为什么要有这一层：写入链路每一轮 `turn/end` 收到的都是这条会话的**整条时间线**
 * （`lib/memory.js` 的 `sync`），判重要靠"这条 seq 以什么内容入的库"。模型抽取是
 * 非纯函数的（一次网络往返、一次额度），所以"同一事件写两次"不能变成"问两次模型"：
 * 结果按事件身份缓存，第二次直接拿第一次那份。
 *
 * 三条性质：
 *
 * 1. **按 `(sessionId, seq)` 幂等。** key 由会话 id 与事件序号拼成，同一条事件重复写入
 *    只落一行；重复 `set` 不覆盖、只记一笔 `duplicates`——先落的那份才是这条事件的
 *    结论（与 `lib/memory.js` 里版本行"保住首次入库时间"同一个道理）。
 * 2. **可以没有库。** 默认只在内存里（进程内的回放就够用了）；注入了域句柄
 *    （`attach(handle)`）才顺带落盘。没有库时行为一样，只是重启之后要重新问模型。
 * 3. **坏行跳过，不炸整份缓存。** 从域里读回来的行逐条过 schema，过不了的跳过并记
 *    一笔账（域自己打开时已经按 `backup-and-skip` 把坏行挪走过；这里再挡一道，是因为
 *    缓存不是事实来源，不值得为一行坏数据让整条写入链路失败）。
 *
 * @module @local/control-ledger/extraction-cache
 */

import { validateExtraction } from './extract.js'

/** 缓存域的名字（受 domain 的 `UNIT_NAME_RE` 约束：小写字母开头、只含小写/数字/下划线）。 */
export const EXTRACTION_DOMAIN_NAME = 'control_ledger_extractions'

/** 缓存域的格式版本：值形状变了就加一（与 `lib/memory.js` 的 `MEMORY_DOMAIN_VERSION` 各算各的）。 */
export const EXTRACTION_DOMAIN_VERSION = 1

/** 表名（per-record 布局下，一行一条缓存）。 */
export const EXTRACTION_TABLE = 'extractions'

/** 一份缓存行必须有且只有的五个键。 */
export const EXTRACTION_ROW_KEYS = Object.freeze(['sessionId', 'seq', 'extraction', 'version', 'at'])

/** 内存里最多留多少条：够一整条时间线的回放，又不至于把老会话全揣在内存里。 */
export const DEFAULT_CACHE_LIMIT = 4096

const KEY_ESCAPED = /[^A-Za-z0-9-]/gu
const KEY_ESCAPE = '_'

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 一条缓存行的校验：形状 + 里面那份抽取结果本身还得再过一次 `validateExtraction`。
 *
 * 只看这一行说不说得清它是谁的、抽到的是什么、按哪一代缓存格式写下的、什么时候写的。
 * 语义对不对不在这里管（`lib/extract.js` 文件头第 3 条已经说过：校验器不判语义）。
 *
 * @param {unknown} value - 待校验的缓存行。
 * @returns {string|null} 失败描述；合法时 `null`。
 */
export function extractionIssue(value) {
  if (!isPlainObject(value)) return 'must be an object'
  for (const key of Object.keys(value)) {
    if (!EXTRACTION_ROW_KEYS.includes(key)) return `unexpected key "${key}"`
  }
  for (const key of EXTRACTION_ROW_KEYS) {
    if (!(key in value)) return `missing key "${key}"`
  }
  if (typeof value.sessionId !== 'string' || value.sessionId === '') {
    return 'sessionId must be a non-empty string'
  }
  if (!Number.isInteger(value.seq) || value.seq < 0) return 'seq must be a non-negative integer'
  const checked = validateExtraction(value.extraction)
  if (checked.ok !== true) return `extraction is not a valid row: ${checked.problem}`
  if (!Number.isInteger(value.version) || value.version < 1) return 'version must be a positive integer'
  if (typeof value.at !== 'string' || Number.isNaN(Date.parse(value.at))) {
    return 'at must be an ISO 8601 timestamp'
  }
  return null
}

/** 与 `lib/memory.js` 的 `FACT_SCHEMA` 同形的值 schema：只实现域层调用到的 `parse`。 */
export const EXTRACTION_SCHEMA = {
  parse(value) {
    const problem = extractionIssue(value)
    if (problem !== null) throw new Error(`extraction cache row: ${problem}`)
    return value
  },
}

/**
 * 缓存域的声明，与 `lib/memory.js` 的 `DOMAIN_SPEC` 同一个契约形状。
 *
 * `layout: 'per-record'`：一行一条缓存，key 是 `(sessionId, seq)` 编出来的字符串；
 * `invalidRecords: 'backup-and-skip'`：坏行由域在打开时备份后跳过，整份域不因此打不开。
 *
 * 本波只在测试里用假的 `storageDomain` 打开过它（见 `scripts/classify-model-test.mjs`），
 * 生产侧仍是内存缓存——挂域是下一波的事：`storageDomain.open(EXTRACTION_DOMAIN_SPEC)`
 * 之后把返回的句柄交给 `createExtractionCache({ domain })` 即可，其余代码不用改。
 */
export const EXTRACTION_DOMAIN_SPEC = Object.freeze({
  name: EXTRACTION_DOMAIN_NAME,
  version: EXTRACTION_DOMAIN_VERSION,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: Object.freeze({
    [EXTRACTION_TABLE]: Object.freeze({ valueSchema: EXTRACTION_SCHEMA }),
  }),
})

/**
 * 一条缓存行的 key：`<转义后的 sessionId>_<seq>`。
 *
 * 转义与 `lib/memory.js` 的 `safeKeyPart` 同构（`[A-Za-z0-9-]` 原样、其余写成
 * `_<码点十六进制>_`），但这里是**自己实现的一份**：`lib/memory.js` 要 import 本文件，
 * 反过来 import 会成环。两份实现的一致性由测试钉住（`extractionKey` 与 `factKey`
 * 对同一对入参必须给出同一个串）。
 *
 * @param {unknown} sessionId - 会话 id。
 * @param {unknown} seq - 事件序号。
 * @returns {string|null} 可作 per-record key 的字符串；构不成时 `null`（调用方跳过这条）。
 */
export function extractionKey(sessionId, seq) {
  if (typeof sessionId !== 'string' || sessionId === '') return null
  if (!Number.isInteger(seq) || seq < 0 || seq >= 1e21) return null
  const head = sessionId.replace(KEY_ESCAPED, char => `${KEY_ESCAPE}${char.codePointAt(0).toString(16)}${KEY_ESCAPE}`)
  return `${head}_${seq}`
}

/**
 * 造一份抽取缓存。
 *
 * @param {object} [options]
 * @param {object|null} [options.domain] - 已打开的缓存域句柄（`.table(name)` 那形状）；缺省只走内存。
 * @param {number} [options.limit] - 内存里最多留几条；超出按写入顺序淘汰最老的。
 * @param {() => Date} [options.clock] - 时间来源（落盘的 `at` 用），测试可注入。
 * @param {object} [options.logger] - 可选 logger，只用来报落盘失败。
 * @returns {object} 缓存句柄，见各方法注释。
 */
export function createExtractionCache({
  domain = null,
  limit = DEFAULT_CACHE_LIMIT,
  clock = () => new Date(),
  logger = null,
} = {}) {
  /** key → 行；Map 的插入顺序就是淘汰顺序。 */
  const rows = new Map()
  const counters = { hits: 0, misses: 0, stores: 0, duplicates: 0, evictions: 0, persistFailures: 0, skipped: 0 }
  let handle = domain

  const evict = () => {
    if (!Number.isInteger(limit) || limit <= 0) return
    while (rows.size > limit) {
      const oldest = rows.keys().next()
      if (oldest.done === true) return
      rows.delete(oldest.value)
      counters.evictions += 1
    }
  }

  /**
   * 读一条缓存。
   *
   * @param {string} sessionId - 会话 id。
   * @param {number} seq - 事件序号。
   * @returns {{sessionId: string, seq: number, extraction: object, version: number, at: string}|null}
   *   那一行；没有时 `null`。
   */
  const get = (sessionId, seq) => {
    const key = extractionKey(sessionId, seq)
    if (key === null) return null
    const row = rows.get(key)
    if (row === undefined) {
      counters.misses += 1
      return null
    }
    counters.hits += 1
    return row
  }

  /**
   * 写一条缓存；同一条事件第二次写不覆盖，只记一笔重复。
   *
   * @param {string} sessionId - 会话 id。
   * @param {number} seq - 事件序号。
   * @param {object} extraction - `validateExtraction` 放行的那份结果。
   * @returns {Promise<{key: string, duplicate: boolean, row: object}|null>} 这次写的结果；
   *   入参构不成 key 或结果不合法时 `null`（不抛错——缓存不是写入链路的必经之路）。
   */
  const set = async (sessionId, seq, extraction) => {
    const key = extractionKey(sessionId, seq)
    if (key === null) return null
    const held = rows.get(key)
    if (held !== undefined) {
      counters.duplicates += 1
      return { key, duplicate: true, row: held }
    }
    const checked = validateExtraction(extraction)
    if (checked.ok !== true) {
      counters.skipped += 1
      return null
    }
    const row = {
      sessionId,
      seq,
      extraction: checked.value,
      version: EXTRACTION_DOMAIN_VERSION,
      at: clock().toISOString(),
    }
    rows.set(key, row)
    counters.stores += 1
    evict()
    if (handle !== null && handle !== undefined) {
      try {
        await handle.table(EXTRACTION_TABLE).put(key, row)
      } catch (cause) {
        counters.persistFailures += 1
        logger?.warn?.('control-ledger: writing one extraction cache row failed: %s', String(cause?.message ?? cause))
      }
    }
    return { key, duplicate: false, row }
  }

  /**
   * 把域里已有的行读进内存（重启之后的第一件事）。
   *
   * 坏行跳过并计数，不抛错：域打开时按 `backup-and-skip` 已经挪走过一次，这里是第二道。
   *
   * @param {object} [from] - 域句柄；缺省用 `attach` 过的那一个。
   * @returns {Promise<{loaded: number, skipped: number}>} 读进来几条、跳了几条。
   */
  const hydrate = async (from = handle) => {
    if (from === null || from === undefined) return { loaded: 0, skipped: 0 }
    let loaded = 0
    let skipped = 0
    let entries
    try {
      entries = [...from.table(EXTRACTION_TABLE).entries()]
    } catch (cause) {
      counters.persistFailures += 1
      logger?.warn?.('control-ledger: reading the extraction cache failed: %s', String(cause?.message ?? cause))
      return { loaded: 0, skipped: 0 }
    }
    for (const [key, value] of entries) {
      if (extractionIssue(value) !== null || key !== extractionKey(value.sessionId, value.seq)) {
        skipped += 1
        counters.skipped += 1
        continue
      }
      rows.set(key, value)
      loaded += 1
    }
    evict()
    return { loaded, skipped }
  }

  return {
    get,
    set,
    hydrate,
    /** 换一个域句柄（或传 `null` 关掉落盘）。 */
    attach(next) {
      handle = next ?? null
    },
    /** 现在有几条。 */
    size() {
      return rows.size
    },
    /** 清空内存（不动库）。 */
    clear() {
      rows.clear()
    },
    /** 调用计数：测试据此断言"第二次命中缓存、没有再问模型"。 */
    stats() {
      return { ...counters, size: rows.size }
    },
  }
}
