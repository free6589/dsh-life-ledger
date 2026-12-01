/**
 * 裁决先例库的数据层：单开一个域 `control_ledger_verdicts`，里面一张 `verdicts` 表。
 *
 * 不塞进 `control_ledger_memory`（§4.5 的口径）：账本记"发生了什么"，先例库记
 * "同类的事以前怎么判的"，两者的读法、生命周期、淘汰方式都不同，混一张表以后翻旧账
 * 会互相撑坏。
 *
 * 每次惩戒 / 奖励留一张「裁决卡」——
 * 因为什么（`reason`）、判了什么（`punishment`）、依据哪条规矩（`ruleReference`）；
 * 下次同类违规发生时把旧裁决端上来做参考。归堆看**错在哪**，不看差事种类：
 * 没做（`lazy`）、报假（`fake`）、拖（`late`），三种之外一律拒收。参考制不是判例法：
 * 先例只回给用户当参考，判多重仍由用户当场定，也可以不引用任何规矩自创一条
 * （`ruleReference` 因此允许为 `null`）。
 *
 * 本文件只做数据层：
 *
 * - 纯函数（`recordVerdict` / `recallByType` / `listAll`）在内存里的裁决数组上工作，
 *   可单独测、可被上层拿去投影；
 * - 域句柄（`createVerdictStore`）把同一套语义落到 storageDomain 上，读回时再校验一遍。
 *
 * 关于「确定性 verdictId」：一条裁决的身份是**它源于哪个事件**，不是落账时间。
 * `verdictIdOf(sessionId, seq)` 用 UUIDv5（固定命名空间 + SHA-1）从这两个值派生，
 * 于是同一事件无论被记几次都是同一个 key、同一行——幂等的根据在这里，不在调用方
 * 记不记得查重。键形如 `0f6a...`，天然满足 `per-record` 布局要求的
 * `[a-zA-Z0-9_-]+`（见 lib/memory.js 顶部那段说明）。
 *
 * 关于「zod」：规格写的是 zod，但本仓库没有 zod 依赖（`package.json` 无
 * `dependencies`，`lib/memory.js` 也刻意零依赖）。domain 层对 `valueSchema` 的全部要求
 * 是一个带 `parse()` 的对象（见 lib/memory.js 的 `schemaOf()`），所以这里沿用同一形状：
 * 手写判定函数 + `{ parse }` 包装。校验强度不打折，换来的仍是「包体零依赖」。
 * （`npm test` 的 pretest 会去核宿主依赖，凭空多一个包会直接变成装不上。）
 *
 * 关于磁盘上的样子：`per-record` + `invalidRecords: 'backup-and-skip'` 是照抄
 * lib/memory.js 的组合——一条坏记录被后端挪成 `.bak` 并记日志，open 继续，整库不炸。
 * 目录与权限由后端给，不由本文件设：实测现有域
 * `~/.dsh/storages/control_ledger_memory/` 是 `700`、每个记录文件 `600`、
 * 一张表一个子目录（`facts/` `profile/` `versions/`），本域声明同一布局后得到
 * `~/.dsh/storages/control_ledger_verdicts/verdicts/<verdictId>.json`。
 *
 * domain 层只在 **open 时** 校验存量记录，`put` 自己不跑 schema（见 lib/memory.js
 * 同一段注释）。所以写入前必须自己 parse：坏值留在盘上只会变成下次 open 时被跳过的
 * 一条，等于静默丢账。`record()` 与读侧都各 parse 一次。
 *
 * @module @local/control-ledger/verdicts
 */

import { createHash } from 'node:crypto'

/** Domain 名（`UNIT_NAME_RE` 是 `^[a-z][a-z0-9_]*$`，连字符不被接受）。 */
export const DOMAIN_NAME = 'control_ledger_verdicts'

/** Domain 格式版本。字段集变了就 bump：存量行不会因为读侧放宽而迁就。 */
export const VERDICT_DOMAIN_VERSION = 1

/** 表名。 */
export const TABLE_VERDICTS = 'verdicts'

/**
 * 归堆口径：按「错在哪」分，不按差事种类分（§4.4）。
 *
 * 顺序即枚举顺序，写进报错文案；调用方（运行时模型）负责判定，数据层只认这三个值。
 */
export const CASE_TYPES = Object.freeze(['lazy', 'fake', 'late'])

/** 三个枚举值的短标签，供注入文案用。 */
export const CASE_TYPE_LABELS = Object.freeze({
  lazy: '没做（懒）',
  fake: '报假（坏）',
  late: '超时（拖）',
})

/** 裁决卡的字段全集；多一个键就是契约变了。 */
const VERDICT_KEYS = Object.freeze([
  'verdictId',
  'createdAt',
  'caseType',
  'reason',
  'punishment',
  'ruleReference',
  'sessionId',
  'sourceEventRef',
])

/** 固定命名空间：换掉它等于换一套 verdictId，存量行会全部对不上号。 */
const VERDICT_NAMESPACE = '8f1f7c26-6b0e-4c4a-9c2d-3f5a9b1d7e84'

/** UUIDv5 的形状：版本位固定 5，变体位 8/9/a/b。 */
const UUID_V5 = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u

/** `per-record` 的 key 字符集；也是 uuid 的形状，这里只用来兜底检查。 */
const RECORD_KEY = /^[A-Za-z0-9_-]+$/u

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isText(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function isSeq(value) {
  return Number.isInteger(value) && value >= 0
}

function isTime(value) {
  return typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Date.parse(value))
}

function hex(bytes) {
  let text = ''
  for (const byte of bytes) text += byte.toString(16).padStart(2, '0')
  return text
}

/** 把 16 字节排成标准 uuid 文本。 */
function formatUuid(bytes) {
  const text = hex(bytes)
  return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20, 32)}`
}

/** 把 uuid 文本还原成 16 字节，给命名空间用。 */
function uuidBytes(uuid) {
  return Buffer.from(uuid.replaceAll('-', ''), 'hex')
}

/**
 * 一条裁决的身份：从「哪个会话的第几个事件」派生。
 *
 * UUIDv5 = SHA-1(命名空间字节 + 名字字节)，再把版本位 / 变体位改成 v5 的样子。
 * 选 v5 不选 v4 是因为要**确定性**：同一事件重放、重记、跨进程再算一次，都得到同一串，
 * 幂等才有根。名字取 `sessionId#seq`：seq 是整数，`#` 两侧不会互相吃掉歧义。
 *
 * @param {string} sessionId - 事件所在会话。
 * @param {number} seq - 会话内的正整数事件序号。
 * @returns {string} 小写 uuid，同时满足 `per-record` 的 key 字符集。
 */
export function verdictIdOf(sessionId, seq) {
  if (!isText(sessionId)) throw new TypeError('verdictIdOf: sessionId 必须是非空字符串')
  if (!isSeq(seq)) throw new TypeError('verdictIdOf: seq 必须是非负整数')
  const hash = createHash('sha1')
  hash.update(uuidBytes(VERDICT_NAMESPACE))
  hash.update(`${sessionId}#${seq}`, 'utf8')
  const bytes = Buffer.from(hash.digest().subarray(0, 16))
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  return formatUuid(bytes)
}

/** 枚举报错文案：把允许值列全，调用方不用去翻源码。 */
function caseTypeProblem(value) {
  return `caseType 只允许 ${CASE_TYPES.join('|')}（按错在哪归堆），收到 ${JSON.stringify(value)}`
}

/**
 * 校验一张裁决卡，返回失败描述；合法时返回 `null`。
 *
 * 逐字段查，不靠 `JSON.stringify` 的键序；未知键也拒收——字段集是契约，
 * 改它就得 bump `VERDICT_DOMAIN_VERSION`，不能让一条带着别的字段的行混进先例库。
 *
 * @param {unknown} value - 待校验的值。
 * @returns {string|null} 失败描述，合法时 `null`。
 */
export function verdictIssue(value) {
  if (!isPlainObject(value)) return '裁决卡必须是对象'
  for (const key of Object.keys(value)) {
    if (!VERDICT_KEYS.includes(key)) return `裁决卡不接受字段 "${key}"`
  }
  for (const key of VERDICT_KEYS) {
    if (!Object.hasOwn(value, key)) return `裁决卡缺字段 "${key}"`
  }
  if (typeof value.verdictId !== 'string' || !UUID_V5.test(value.verdictId)) {
    return 'verdictId 必须是从 sourceEventRef 派生的 uuid v5'
  }
  if (!isTime(value.createdAt)) return 'createdAt 必须是可解析的时间字符串'
  if (!CASE_TYPES.includes(value.caseType)) return caseTypeProblem(value.caseType)
  if (!isText(value.reason)) return 'reason 必须是非空字符串（因为什么）'
  if (!isText(value.punishment)) return 'punishment 必须是非空字符串（判了什么）'
  // 参考制：用户可以自创新裁决，不引用任何规矩；但一旦引用就得是条能指认的规矩。
  if (value.ruleReference !== null && !isText(value.ruleReference)) {
    return 'ruleReference 必须是非空字符串或 null（自创裁决）'
  }
  if (!isText(value.sessionId)) return 'sessionId 必须是非空字符串'
  const source = value.sourceEventRef
  if (!isPlainObject(source)) return 'sourceEventRef 必须是 { sessionId, seq }'
  for (const key of Object.keys(source)) {
    if (key !== 'sessionId' && key !== 'seq') return `sourceEventRef 不接受字段 "${key}"`
  }
  if (source.sessionId !== value.sessionId) {
    return 'sourceEventRef.sessionId 必须与顶层 sessionId 一致'
  }
  if (!isSeq(source.seq)) return 'sourceEventRef.seq 必须是非负整数'
  // 身份必须真的是从事件派生的：手写的 id 会让同一条裁决落成两行，幂等就没了。
  const derived = verdictIdOf(source.sessionId, source.seq)
  if (value.verdictId !== derived) {
    return `verdictId 与 sourceEventRef 不符（应为 ${derived}）`
  }
  if (!RECORD_KEY.test(value.verdictId)) return 'verdictId 不能当 per-record 的 key'
  return null
}

/**
 * 裁决卡的 schema，形状与 lib/memory.js 的 `FACT_SCHEMA` 一致（只暴露 domain 层
 * 实际调用到的 `parse`，非法即抛）。
 */
export const VERDICT_SCHEMA = {
  parse(value) {
    const problem = verdictIssue(value)
    if (problem !== null) throw new Error(`control-ledger verdicts: ${problem}`)
    return value
  },
}

/** 把 `now` 参数（函数或 Date 或可解析的时间）统一成 ISO 串。 */
function nowIso(now) {
  const value = typeof now === 'function' ? now() : now
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) throw new TypeError('now 不是可解析的时间')
  return date.toISOString()
}

/**
 * 把调用方给的草稿补成一张能落账的裁决卡，并校验。
 *
 * `verdictId` 与 `sourceEventRef.sessionId` 可以省略，由 `sessionId` + `seq` 补齐；
 * `createdAt` 省略时取 `now`。补完仍要过 `VERDICT_SCHEMA`——补齐是省调用方的
 * 重复劳动，不是放宽校验。
 *
 * @param {object} input - 裁决草稿。
 * @param {object} [options] - `now`：时间源（默认 `() => new Date()`）。
 * @returns {object} 校验过的裁决卡，键序固定。
 */
export function verdictOf(input, { now = () => new Date() } = {}) {
  if (!isPlainObject(input)) throw new TypeError('verdictOf: 裁决卡必须是对象')
  const source = isPlainObject(input.sourceEventRef) ? input.sourceEventRef : {}
  const sessionId = isText(input.sessionId) ? input.sessionId : source.sessionId
  const seq = source.seq
  const verdictId = isText(input.verdictId)
    ? input.verdictId
    : isText(sessionId) && isSeq(seq)
      ? verdictIdOf(sessionId, seq)
      : undefined
  const draft = {
    verdictId,
    createdAt: isText(input.createdAt) ? input.createdAt : nowIso(now),
    caseType: input.caseType,
    reason: input.reason,
    punishment: input.punishment,
    ruleReference: input.ruleReference === undefined ? null : input.ruleReference,
    sessionId,
    sourceEventRef: {
      sessionId: isText(source.sessionId) ? source.sessionId : sessionId,
      seq,
    },
  }
  return VERDICT_SCHEMA.parse(draft)
}

/** 倒序：先按 createdAt，再按事件 seq，最后按 id——比较器必须是全序，结果才稳定。 */
function sortNewest(records) {
  return [...records].sort((left, right) => {
    const byTime = Date.parse(right?.createdAt) - Date.parse(left?.createdAt)
    if (byTime !== 0 && !Number.isNaN(byTime)) return byTime
    const leftSeq = left?.sourceEventRef?.seq ?? -1
    const rightSeq = right?.sourceEventRef?.seq ?? -1
    if (leftSeq !== rightSeq) return rightSeq - leftSeq
    const leftId = String(left?.verdictId ?? '')
    const rightId = String(right?.verdictId ?? '')
    if (leftId === rightId) return 0
    return leftId < rightId ? 1 : -1
  })
}

function assertCaseType(caseType) {
  if (!CASE_TYPES.includes(caseType)) throw new TypeError(`recallByType: ${caseTypeProblem(caseType)}`)
}

function assertLimit(limit) {
  if (!Number.isInteger(limit) || limit < 0) {
    throw new TypeError(`limit 必须是非负整数，收到 ${JSON.stringify(limit)}`)
  }
}

/**
 * 记一张裁决卡（纯函数，幂等）。
 *
 * 幂等的判据是 `verdictId`，也就是事件身份：同一事件第二次记，先落的那张原样回来，
 * 数组不增长——重复的惩戒记录比漏记更糟，它会让先例被算出双倍分量。
 *
 * @param {readonly object[]} records - 现有裁决数组。
 * @param {object} input - 裁决草稿（见 `verdictOf`）。
 * @param {object} [options] - `now`：时间源。
 * @returns {{records: object[], verdict: object, created: boolean}} 新数组（未新增时是原数组）、
 *   生效的那张、以及这次是否真的落了账。
 */
export function recordVerdict(records, input, { now } = {}) {
  if (!Array.isArray(records)) throw new TypeError('recordVerdict: records 必须是数组')
  const verdict = verdictOf(input, now === undefined ? {} : { now })
  const existing = records.find(entry => entry?.verdictId === verdict.verdictId)
  if (existing !== undefined) {
    // 同一个事件已经有账：以先落的为准，不覆盖、不追加。存量行仍要过一遍 schema——
    // 库里那张如果已经坏了，这里是能喊出来的最近一处。
    return { records, verdict: VERDICT_SCHEMA.parse(existing), created: false }
  }
  return { records: [...records, verdict], verdict, created: true }
}

/**
 * 同类召回：只回同一 `caseType` 的裁决，按 `createdAt` 倒序取最近 N 条。
 *
 * 空库、没有同类旧账都返回空数组——没有先例是常态（第一次犯），不是错误；
 * 上层拿空数组就是「这次没先例可参考」，不必写字面判断。
 *
 * @param {readonly object[]} records - 现有裁决数组。
 * @param {'lazy'|'fake'|'late'} caseType - 按错在哪归堆的那一堆。
 * @param {number} [limit=5] - 取最近几条；`0` 是合法的（等于不取）。
 * @returns {object[]} 最近的同类裁决，倒序。
 */
export function recallByType(records, caseType, limit = 5) {
  if (!Array.isArray(records)) throw new TypeError('recallByType: records 必须是数组')
  assertCaseType(caseType)
  assertLimit(limit)
  if (limit === 0) return []
  return sortNewest(records.filter(entry => entry?.caseType === caseType)).slice(0, limit)
}

/**
 * 全部裁决，倒序。
 *
 * @param {readonly object[]} records - 现有裁决数组。
 * @returns {object[]} 倒序副本（不动入参）。
 */
export function listAll(records) {
  if (!Array.isArray(records)) throw new TypeError('listAll: records 必须是数组')
  return sortNewest(records)
}

/**
 * 本域声明，与 lib/memory.js 的 `DOMAIN_SPEC` 同形。
 *
 * 校验规则自带一份（不改 `lib/memory.js`、也不 import 它）：数据层不该为了一个
 * 十五行的形状检查把 160KB 的记忆模块连同 remote / profile / taxonomy 整条载入，
 * 也免得将来 memory 反过来 import verdicts 时绕成环。规则与 `defineDomain()`
 * 的运行时约束对齐，写错在模块加载时就抛。
 */
export const DOMAIN_SPEC = {
  name: DOMAIN_NAME,
  version: VERDICT_DOMAIN_VERSION,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: {
    [TABLE_VERDICTS]: { valueSchema: VERDICT_SCHEMA },
  },
}

/** backend 对 domain / 表名的约束。 */
const UNIT_NAME = /^[a-z][a-z0-9_]*$/u

/**
 * 校验 domain 声明（等价于 `defineDomain()` 的检查）。
 *
 * @param {object} spec - 待检查的声明。
 * @returns {string|null} 失败描述，合法时 `null`。
 */
export function assertDomainSpec(spec) {
  if (!isPlainObject(spec)) return 'domain spec must be an object'
  if (typeof spec.name !== 'string' || !UNIT_NAME.test(spec.name)) {
    return `domain name "${spec.name}" must match ${String(UNIT_NAME)}`
  }
  if (!Number.isInteger(spec.version) || spec.version < 0) {
    return `domain "${spec.name}" version must be a non-negative integer`
  }
  if (spec.layout !== undefined && spec.layout !== 'single' && spec.layout !== 'per-record') {
    return `domain "${spec.name}" layout must be 'single' or 'per-record'`
  }
  if (spec.invalidRecords !== undefined && spec.invalidRecords !== 'backup-and-skip') {
    return 'invalidRecords must be "backup-and-skip" when present'
  }
  if (spec.global !== undefined) return 'this domain declares no global slot'
  for (const [table, declaration] of Object.entries(spec.tables ?? {})) {
    if (!UNIT_NAME.test(table)) return `table "${table}" must match ${String(UNIT_NAME)}`
    if (!isPlainObject(declaration) || typeof declaration.valueSchema?.parse !== 'function') {
      return `table "${table}" must declare a valueSchema with parse()`
    }
  }
  return null
}

const SPEC_PROBLEM = assertDomainSpec(DOMAIN_SPEC)
if (SPEC_PROBLEM !== null) throw new Error(`control-ledger verdicts: ${SPEC_PROBLEM}`)

function describeError(cause) {
  return cause instanceof Error ? cause.message : String(cause)
}

/**
 * 裁决先例库的域句柄：把上面的纯函数语义落到 storageDomain 上。
 *
 * 读侧同步（后端的 `get` / `entries` 就是同步的，见 lib/memory.js 的 `rescanFacts`），
 * 写侧异步（`put` 是）。挂载走的也是 memory 那条路：同一个 facility 重复挂载不重开；
 * 第二个实例撞上 `already-open` 就共享那个已开的连接，且**不拥有**它（关闭权归开出
 * 它的那一代，擅自关掉会把别人的库抽走）。
 *
 * 读回来的行再校验一遍：domain 只在 open 时校验，盘上被改过的行不该被当成先例念出去。
 * 校验不过的跳过并计数（`stats().skipped`），一份坏文件不该让整库召回变瞎。
 *
 * @param {object} [options] - `now`：时间源；`logger`：可选，用来记打不开的原因。
 * @returns {object} 域句柄。
 */
export function createVerdictStore({ now = () => new Date(), logger = undefined } = {}) {
  let facility = null
  let domain = null
  let ownsDomain = false
  let openPromise = null
  let lastError = null
  let skipped = 0

  const unavailable = () => new Error(
    `裁决先例库未挂载 storageDomain${lastError === null ? '' : `（${lastError}）`}`,
  )

  /** 读全库并逐行校验；坏行跳过、计数，不抛。 */
  function readAll() {
    if (domain === null) throw unavailable()
    const verdicts = []
    let bad = 0
    for (const [key, value] of domain.table(TABLE_VERDICTS).entries()) {
      let verdict = null
      try {
        verdict = VERDICT_SCHEMA.parse(value)
      } catch {
        bad += 1
        continue
      }
      // 键是身份：对不上说明这行不是按 verdictId 落的，不能当成那条先例。
      if (verdict.verdictId !== key) {
        bad += 1
        continue
      }
      verdicts.push(verdict)
    }
    skipped = bad
    return verdicts
  }

  const handle = {
    /**
     * 挂上 storageDomain 并打开 domain。
     *
     * @param {object} storageDomain - `ctx.storageDomain`。
     * @returns {Promise<object|null>} 成功时是句柄本身，打不开时 `null`（原因见 `stats().error`）。
     */
    attach(storageDomain) {
      if (storageDomain === undefined || storageDomain === null) {
        lastError = 'storageDomain 未注入'
        return Promise.resolve(null)
      }
      // 同一 facility 上重复挂载（fiber 重跑、开关 off→on 的重放）不该把库再开一次。
      if (openPromise !== null && facility === storageDomain) return openPromise
      facility = storageDomain
      openPromise = (async () => {
        let opened = null
        let owned = false
        try {
          // 另一个挂载点（预设里的子实例）先开了这个域：共享，而不是降级成不可用。
          try {
            opened = await storageDomain.open(DOMAIN_SPEC)
            owned = true
          } catch (cause) {
            const shared = cause?.code === 'already-open' && typeof storageDomain.get === 'function'
              ? storageDomain.get(DOMAIN_NAME)
              : undefined
            if (shared === undefined) throw cause
            opened = shared
            owned = false
          }
          domain = opened
          ownsDomain = owned
          lastError = null
          return handle
        } catch (cause) {
          domain = null
          ownsDomain = false
          lastError = describeError(cause)
          logger?.warn?.('control-ledger: 裁决先例库打不开：%s', lastError)
          return null
        }
      })()
      return openPromise
    },

    /**
     * 记一张裁决卡（幂等）。
     *
     * @param {object} input - 裁决草稿（见 `verdictOf`）。
     * @returns {Promise<{created: boolean, verdict: object}>} 生效的那张与是否新增。
     */
    async record(input) {
      if (domain === null) throw unavailable()
      // put 不跑 schema：写前自己 parse，坏值不留到下次 open 被静默跳过。
      const verdict = verdictOf(input, { now })
      const table = domain.table(TABLE_VERDICTS)
      const existing = table.get(verdict.verdictId)
      if (existing !== undefined && existing !== null) return { created: false, verdict: retained(existing, verdict) }
      await table.put(verdict.verdictId, verdict)
      return { created: true, verdict }
    },

    /**
     * 同类召回：只回同一 `caseType`，按 `createdAt` 倒序取最近 N 条。
     *
     * @param {'lazy'|'fake'|'late'} caseType - 按错在哪归堆的那一堆。
     * @param {number} [limit=5] - 取几条。
     * @returns {object[]} 最近的同类裁决；空库给空数组。
     */
    recallByType(caseType, limit = 5) {
      assertCaseType(caseType)
      assertLimit(limit)
      if (limit === 0) return []
      return recallByType(readAll(), caseType, limit)
    },

    /**
     * 全部裁决，倒序。
     *
     * @returns {object[]} 倒序副本。
     */
    listAll() {
      return listAll(readAll())
    },

    /**
     * 句柄现状：挂没挂上、是不是自己开的、读侧跳过了几行坏记录。
     *
     * @returns {{attached: boolean, owned: boolean, error: string|null, skipped: number}} 现状。
     */
    stats() {
      return { attached: domain !== null, owned: ownsDomain, error: lastError, skipped }
    },

    /**
     * 关掉自己开的那个域；共享来的连接不动。
     *
     * @returns {Promise<void>} 关闭完成后 resolve。
     */
    async close() {
      const current = domain
      const owned = ownsDomain
      domain = null
      ownsDomain = false
      openPromise = null
      facility = null
      skipped = 0
      if (current !== null && owned === true && typeof current.close === 'function') await current.close()
    },
  }

  /**
   * 键上已经有一行时该给出哪张：先落的为准，除非它读不出来。
   *
   * 读不出来就不是「同一个事件的老账」，而是这串 key 上躺着别人的残行；不覆盖
   * （覆盖等于替别人销账），直接喊出来。
   */
  function retained(existing, incoming) {
    let kept = null
    try {
      kept = VERDICT_SCHEMA.parse(existing)
    } catch {
      kept = null
    }
    if (kept === null || kept.verdictId !== incoming.verdictId) {
      throw new Error(`裁决先例库的 key ${incoming.verdictId} 上有一条无法解析的旧记录`)
    }
    return kept
  }

  return handle
}