/**
 * 跨会话记忆的存储层：一个 storageDomain 上的一张库。
 *
 * 三张表：
 *
 * - `facts`：每条台账记录一行，key 是 `sessionId_seq`，value 是结构化事实
 *   （sessionId / seq / time / category / subtype / role / about / fields /
 *   summary / frameworkVersion）。它的内容与投影派生一一对应，投影仍是真相源，
 *   这里只是把派生结果落盘，让别的会话也能读到。
 * - `profile`：单 key `current`，存长期画像的结论（体重、释放状态机、表现分余额、
 *   违规计数、健康标记），由全部 facts 重新提炼，不存原文。
 * - `versions`：每个方法论版本一行，key 是版本号，value 记该版本的框架快照、分类规则的
 *   判定面、分类法版本、口径指纹与创建时间——查台账时能回答"这条按 v 几口径记的"，
 *   也能回答"这一版的口径还是不是当初那一份"（见 `caliberFingerprint()`）。
 *
 * 关于 domain 名：`@deepseek-ai/dsh-storage` 的 `UNIT_NAME_RE` 是
 * `^[a-z][a-z0-9_]*$`，连字符不被接受，所以 domain 名用
 * `life_ledger_memory` 而不是设计稿里的 `life-ledger-memory`。同理，
 * `per-record` 布局要求记录 key 匹配 `[a-zA-Z0-9_-]+`，所以 key 片段走
 * `safeKeyPart()` 的**可逆**转义：`[A-Za-z0-9-]` 原样保留，其余字符（含转义符
 * `_` 自己）写成 `_<码点十六进制>_`，`decodeKeyPart()` 反向还原。早先的编码把
 * 不安全字符一律折成 `-`，`a:b` 与 `a-b` 因此撞同一个 key、而片段里的 `_` 与
 * key 的分隔符混在一起没法反解；现在编码是单射且可往返。`factKey()` 与
 * `versionKey()` 仍是唯一的编码入口，读回来的 value 里带着原始 sessionId /
 * version，逻辑 key 不丢。
 *
 * 兼容存量：只含 `[A-Za-z0-9-]` 的片段（真实会话 id 与 UUID 都是这种）新编码与
 * 旧编码逐字节相同，库里原有的行照旧被命中原 key；真含 `_` 或特殊字符的旧行会与
 * 新 key 并存，但写侧按 value 里的 sessionId + seq 判重（见 `writeRecords`），
 * 不会给同一条事实写出第二行；版本行由 `hasVersion()` 按 value 认版本，避免同一版
 * 口径落成两行。判重的证据是库里那一行的**整 value** 指纹（`factStamp()`）：同一个 seq
 * 的新结论与库里不同就重写，存量行不需要迁移——第一次核查按它自己的内容建证据。指纹
 * 覆盖整条 value（不是手挑的键清单），所以盘上那一行被戳改——多一个键、少一个键、改一
 * 个值——都认得出来；重写时把差在哪几个字段记成账（`driftStats()`），丢掉了哪些字段
 * 不再是黑箱。
 *
 * 真正撞键（同一个 key 下躺着**另一条**事实：旧编码把 `a:b` 与 `a-b` 折成同一个 key
 * `a-b_5` 留下的行）不会被覆盖：写侧报警，并把新行落到 `<key>__dupN` 后缀上，旧行
 * 原样留着，两条事实都还读得到。后缀行按 value 里的身份（sessionId + seq）被认出，
 * 下一次核查不会把它当成新行反复重写（见 `writeRecords`）。
 *
 * `per-record` + `invalidRecords: 'backup-and-skip'` 是刻意的组合：单条坏记录会
 * 被后端挪到 `.bak.*` 并记日志，open 继续，不会整库炸掉。
 *
 * 注意 domain 层只在 **open 时** 校验存量记录，`put` 本身不跑 schema（实测见
 * scripts/live-memory-check.mjs）。所以写入前必须自己校验：坏值留在盘上只会变成
 * 下次 open 时被跳过的一条，等于静默丢数据。本文件的 `sync` / `refreshProfile` /
 * `ensureVersion` 都在 put 之前 parse 一次。
 *
 * 本文件不引入外部包：三张表的 schema 是手写的 Standard-Schema 风格校验器（只暴露
 * domain 层实际调用到的 `parse`），不引入 zod；判重指纹用的是 node 内建的
 * `node:crypto`（见 `factStamp()`），也不带第三方哈希实现。
 *
 * @module life-ledger/memory
 */

import { createHash } from 'node:crypto'

import { applyExtraction, createExtractor, extractionOptionsOf } from './classify-model.js'
import { createExtractionCache } from './extraction-cache.js'
import {
  FACT_MODEL_VERSION, confirmFact, exportFacts, factIdOf, factV2Issue,
  forgetFact, reviseFact, supersedeFact, upgradeFact,
} from './facts.js'
import { categoryKey, rekeyRecord } from './fold.js'
import { caliberOf, dayIndexOf, deriveProfile, deriveRelease } from './profile.js'
import { createRemote, packFact } from './remote.js'
import { createTaskBook } from './tasks.js'
import { EXTRACTOR_VERSION, FRAMEWORK_VERSION, SUBTYPES } from './taxonomy.js'

/** Domain 名（受 UNIT_NAME_RE 约束）。 */
export const DOMAIN_NAME = 'life_ledger_memory'

/** Domain 格式版本。 */
export const MEMORY_DOMAIN_VERSION = 1

/** 表名。 */
export const TABLE_FACTS = 'facts'
export const TABLE_PROFILE = 'profile'
export const TABLE_VERSIONS = 'versions'

/** 画像表的单例 key。 */
export const PROFILE_KEY = 'current'

/** 细分的兜底值（与 taxonomy 的 FALLBACK_SUBTYPE 同值）。 */
const GENERAL_SUBTYPE = 'general'

/** 释放支的五个字段：逐字段比，不靠 `JSON.stringify` 的键顺序。 */
const RELEASE_KEYS = ['state', 'holdDays', 'limitDays', 'lastReleaseAt', 'tension']

/** backend 对 domain / 表名的约束。 */
const UNIT_NAME = /^[a-z][a-z0-9_]*$/u

/** key 片段的转义符：输出里每个 `_` 都是转义序列的边界。 */
const KEY_ESCAPE = '_'

/** 可以原样进 key 的字符；其余（含转义符自己）都要转义。 */
const KEY_ESCAPED = /[^A-Za-z0-9-]/gu

/** 一个转义序列：`_<码点十六进制>_`。 */
const KEY_ESCAPE_SEQ = /_([0-9a-f]{1,6})_/gu

const ABOUT = new Set(['sub', 'dom', 'unknown'])
const RELEASE_STATES = new Set(['none', 'held', 'released'])

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isText(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function isNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0
}

/**
 * seq 的上界：`0 ≤ seq < 1e21`，1e21 本身不收。
 *
 * 两个理由，都与 seq 会被拿去做什么有关：
 *
 * - key：`factKey()` 把 seq 直接拼进 `[A-Za-z0-9_-]+` 的 per-record key。`String(1e21)`
 *   是 `1e+21`，`+` 与 `e` 不在那个字符集里，后端会拒掉这个 key（坏记录留给下一次
 *   open 去 backup-and-skip，等于静默丢行）。1e21 之内没有这个问题，`String()` 全是数字。
 * - 水位：`writeRecords` 用 `max` / `min` 记每个属主的 seq 区间。1e21 已经超出整数安全
 *   范围（ULP 是 2^17），再往上加减就是拿一个近似值当序号，`bucket.min - 1`、
 *   `through + 1` 那几步也不再是"上一个/下一个 seq"。
 *
 * 真实事件序号是会话里的事件条数，离这个上界有十几个数量级。
 */
export const SEQ_LIMIT = 1e21

/** 能当 seq 用、也能原样进 key 的整数。 */
function isSeq(value) {
  return Number.isInteger(value) && value >= 0 && value < SEQ_LIMIT
}

function isTime(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}

function isNumberOrNull(value) {
  return value === null || (typeof value === 'number' && Number.isFinite(value))
}

function isTextOrNull(value) {
  return value === null || typeof value === 'string'
}

/** 一个字段的失败描述，或 null 表示合法。 */
function factIssue(value) {
  if (!isPlainObject(value)) return 'must be an object'
  if (!isText(value.sessionId)) return 'sessionId must be a non-empty string'
  if (!isSeq(value.seq)) return 'seq must be a non-negative integer below 1e21'
  if (!isTime(value.time)) return 'time must be an ISO 8601 timestamp'
  if (!isText(value.category)) return 'category must be a non-empty string'
  if (!isText(value.subtype)) return 'subtype must be a non-empty string'
  if (value.role !== 'user' && value.role !== 'assistant') return 'role must be "user" or "assistant"'
  if (!ABOUT.has(value.about)) return 'about must be "sub", "dom" or "unknown"'
  if (!isPlainObject(value.fields)) return 'fields must be an object'
  if (typeof value.summary !== 'string') return 'summary must be a string'
  if (!isText(value.frameworkVersion)) return 'frameworkVersion must be a non-empty string'
  return null
}

function profileIssue(value) {
  if (!isPlainObject(value)) return 'must be an object'
  const weight = value.weight
  if (!isPlainObject(weight)) return 'weight must be an object'
  for (const key of ['latestKg', 'avg7d', 'trendKg', 'targetDelta']) {
    if (!(key in weight)) return `weight.${key} is required`
    if (!isNumberOrNull(weight[key])) return `weight.${key} must be a finite number or null`
  }
  if (!isTimeOrNull(weight.measuredAt)) return 'weight.measuredAt must be an ISO 8601 timestamp or null'

  const release = value.release
  if (!isPlainObject(release)) return 'release must be an object'
  if (!RELEASE_STATES.has(release.state)) return 'release.state must be "none", "held" or "released"'
  for (const key of ['holdDays', 'limitDays']) {
    if (!(key in release)) return `release.${key} is required`
    if (!isNumberOrNull(release[key])) return `release.${key} must be a finite number or null`
  }
  if (!isTimeOrNull(release.lastReleaseAt)) return 'release.lastReleaseAt must be an ISO 8601 timestamp or null'

  // score 已从画像口径里去掉（wiring §3.1）：新写入不再带它，所以这里不再强制要求。
  // 但存量带 score 的旧行仍可读——`解析不拒多余键`，只是"有这一键就校验、没有也放行"。
  if (value.score !== undefined) {
    if (!isPlainObject(value.score) || !isNumberOrNull(value.score.balance)) return 'score.balance must be a finite number or null'
  }

  const violations = value.violations
  if (!isPlainObject(violations)) return 'violations must be an object'
  for (const key of ['confess', 'caught', 'unknown', 'total']) {
    if (!isNonNegativeInteger(violations[key])) return `violations.${key} must be a non-negative integer`
  }

  if (!isPlainObject(value.health)) return 'health must be an object'
  if (!Array.isArray(value.health.flags)) return 'health.flags must be an array'
  if (!value.health.flags.every(flag => typeof flag === 'string')) return 'health.flags entries must be strings'

  if (!isTime(value.updatedAt)) return 'updatedAt must be an ISO 8601 timestamp'
  if (value.frameworkVersion !== null && typeof value.frameworkVersion !== 'string') {
    return 'frameworkVersion must be a string or null'
  }
  if (value.counts !== undefined) {
    if (!isPlainObject(value.counts)) return 'counts must be an object when present'
    for (const [key, count] of Object.entries(value.counts)) {
      if (!isNonNegativeInteger(count)) return `counts.${key} must be a non-negative integer`
    }
  }
  // 口径印章（`profileEvidence()`）：写侧每次提炼都盖，旧行没有。有就必须是非空字符串
  // ——一个半截印章会让读侧把"口径一致"判成不一致（或反过来），不如写入时就拒。
  // `subtypes` / `extractor` / `extractMode` / `classifyModel` 是后进印章的分项：旧行的印章里
  // 没有，所以只在出现时校验。
  if (value.frameworkHash !== undefined && !isText(value.frameworkHash)) {
    return 'frameworkHash must be a non-empty string when present'
  }
  if (value.caliber !== undefined) {
    if (!isPlainObject(value.caliber)) return 'caliber must be an object when present'
    for (const key of ['taxonomy', 'version', 'rules', 'framework']) {
      if (!isText(value.caliber[key])) return `caliber.${key} must be a non-empty string`
    }
    for (const key of ['subtypes', 'extractor', 'extractMode', 'classifyModel']) {
      if (value.caliber[key] !== undefined && !isText(value.caliber[key])) {
        return `caliber.${key} must be a non-empty string when present`
      }
    }
  }
  return null
}

function isTimeOrNull(value) {
  return value === null || isTime(value)
}

function versionIssue(value) {
  if (!isPlainObject(value)) return 'must be an object'
  if (!isText(value.version)) return 'version must be a non-empty string'
  if (!isText(value.frameworkHash)) return 'frameworkHash must be a non-empty string'
  if (!isPlainObject(value.framework)) return 'framework must be an object'
  if (typeof value.methodPath !== 'string') return 'methodPath must be a string'
  if (!isTime(value.createdAt)) return 'createdAt must be an ISO 8601 timestamp'
  // 口径证据（`versionEvidence()`）：新式行连判定面与两处版本号一起落盘，读回来就能拿
  // 这一行自己重算、与现口径逐项比。旧行没有这四项，所以只在出现时校验。
  if (value.taxonomyVersion !== undefined && !isText(value.taxonomyVersion)) {
    return 'taxonomyVersion must be a non-empty string when present'
  }
  if (value.extractorVersion !== undefined && !isText(value.extractorVersion)) {
    return 'extractorVersion must be a non-empty string when present'
  }
  if (value.extractMode !== undefined && !isText(value.extractMode)) {
    return 'extractMode must be a non-empty string when present'
  }
  if (value.classifyModel !== undefined && !isText(value.classifyModel)) {
    return 'classifyModel must be a non-empty string when present'
  }
  if (value.categories !== undefined) {
    if (!Array.isArray(value.categories)) return 'categories must be an array when present'
    for (const entry of value.categories) {
      if (!isPlainObject(entry)) return 'categories entries must be objects'
      if (!isText(entry.id)) return 'categories entries must carry a non-empty id'
      const keywords = entry.keywords
      if (!Array.isArray(keywords) || !keywords.every(keyword => typeof keyword === 'string')) {
        return 'categories entries must carry a string[] of keywords'
      }
    }
  }
  if (value.subtypes !== undefined) {
    if (!Array.isArray(value.subtypes)) return 'subtypes must be an array when present'
    for (const entry of value.subtypes) {
      if (!isPlainObject(entry)) return 'subtypes entries must be objects'
      if (!isText(entry.id)) return 'subtypes entries must carry a non-empty id'
      if (entry.fallback !== undefined && !isText(entry.fallback)) {
        return 'subtypes entries must carry a non-empty fallback when present'
      }
      if (!Array.isArray(entry.subtypes)) return 'subtypes entries must carry a subtypes array'
      for (const item of entry.subtypes) {
        if (!isPlainObject(item)) return 'subtypes items must be objects'
        if (!isText(item.id)) return 'subtypes items must carry a non-empty id'
        const keywords = item.keywords
        if (!Array.isArray(keywords) || !keywords.every(keyword => typeof keyword === 'string')) {
          return 'subtypes items must carry a string[] of keywords'
        }
      }
    }
  }
  return null
}

/** 把一个失败描述包成 domain 层会包上表名与 key 的 Error。 */
function schemaOf(issue) {
  return {
    /** 只实现 domain 层实际调用到的 `parse`；非法即抛。 */
    parse(value) {
      const message = issue(value)
      if (message !== null) throw new Error(message)
      return value
    },
  }
}

export const FACT_SCHEMA = schemaOf(factIssue)
export const PROFILE_SCHEMA = schemaOf(profileIssue)
export const VERSION_SCHEMA = schemaOf(versionIssue)

/**
 * 本插件声明的 domain。
 *
 * 与 `defineDomain()` 的运行时约束对齐（domain/表名、版本、layout、
 * invalidRecords、schema 具备 parse），但不在模块加载时 import zod 包，
 * 因此包体仍是零依赖。`assertDomainSpec` 在模块加载时就跑一遍，配错即抛。
 */
export const DOMAIN_SPEC = {
  name: DOMAIN_NAME,
  version: MEMORY_DOMAIN_VERSION,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: {
    [TABLE_FACTS]: { valueSchema: FACT_SCHEMA },
    [TABLE_PROFILE]: { valueSchema: PROFILE_SCHEMA },
    [TABLE_VERSIONS]: { valueSchema: VERSION_SCHEMA },
  },
}

/**
 * 校验 domain 声明，与 `defineDomain()` 的检查等价。
 *
 * @param {object} spec - 待检查的声明。
 * @returns {string|null} 失败描述，合法时 null。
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
if (SPEC_PROBLEM !== null) throw new Error(`life-ledger memory: ${SPEC_PROBLEM}`)

/**
 * 把一个字符串编码成对 backend key 安全、且可逆的一段。
 *
 * `[A-Za-z0-9-]` 原样保留，其余字符——包括转义符 `_` 自己——写成
 * `_<码点十六进制>_`。输出里每个 `_` 都是转义序列的边界，所以编码是单射的：
 * `a:b` 与 `a-b` 不再撞同一个 key，片段里的 `_` 也不再与 key 的分隔符混淆。
 *
 * 只含 `[A-Za-z0-9-]` 的输入与旧编码（不安全字符一律折成 `-`）逐字节相同，存量
 * 库里那类行照旧命中；含 `_` 或特殊字符的输入会得到新 key，写侧按 value 判重
 * （见 `writeRecords`），不会写出第二条同一条事实。
 *
 * @param {unknown} value - 原始片段（会话 id、版本号）。
 * @returns {string} 只含 `[A-Za-z0-9_-]` 的片段。
 */
export function safeKeyPart(value) {
  return String(value ?? '').replace(
    KEY_ESCAPED,
    char => `${KEY_ESCAPE}${char.codePointAt(0).toString(16)}${KEY_ESCAPE}`,
  )
}

/**
 * `safeKeyPart()` 的反向：把 key 里的一段还原成原始片段。
 *
 * 旧编码留下的片段（`a-b` 这种，没有任何转义）没有信息可还原，原样返回——它本来
 * 就与原始片段同形，当初那次折叠造成的碰撞已经发生在写侧，这里补不回来。形状像
 * 转义、码点却不合法的片段同样原样保留：不猜、不抛。
 *
 * @param {unknown} part - key 里的一个片段。
 * @returns {string} 原始片段。
 */
export function decodeKeyPart(part) {
  return String(part ?? '').replace(KEY_ESCAPE_SEQ, (sequence, hex) => {
    const code = Number.parseInt(hex, 16)
    return code <= 0x10ffff ? String.fromCodePoint(code) : sequence
  })
}

/**
 * facts 表的一条记录 key：`<ownerSessionId>_<seq>`。
 *
 * 第一个参数是这条事实**所属**的会话，不一定是正在写它的会话：父会话写下的
 * `P_5` 就是那条事实唯一的 key，继承来的记录不会再以子会话的名义另立一个
 * `F_5`（属主由 `factOwnerOf()` 判定，见 lib/fold.js）。同一条事实因此只会
 * 有一行。
 *
 * 两段都先校验再拼：`seq` 不是 0…1e21-1 的整数时不返回一个猜出来的 key（那会与真实
 * seq 撞键、也让水位把坏记录当成已写），`ownerSessionId` 为空同理。上界是 key 自己
 * 带来的：`String(1e21)` 是 `1e+21`，装不进 per-record key 的 `[A-Za-z0-9_-]+`（见
 * `SEQ_LIMIT`）。调用方把这个错的当作那条记录的失败，而不是整个库的失败。
 *
 * @param {string} ownerSessionId - 事实所属的会话 id。
 * @param {number} seq - 该会话里的事件序号。
 * @returns {string} 记录 key。
 * @throws {TypeError} 片段不合法时。
 */
export function factKey(ownerSessionId, seq) {
  if (typeof ownerSessionId !== 'string' || ownerSessionId === '') {
    throw new TypeError(`life-ledger memory: fact key needs a session id, got ${String(ownerSessionId)}`)
  }
  if (!isSeq(seq)) {
    throw new TypeError(`life-ledger memory: fact key seq must be a non-negative integer below 1e21, got ${String(seq)}`)
  }
  return `${safeKeyPart(ownerSessionId)}_${seq}`
}

/**
 * versions 表的一条记录 key。
 *
 * @param {string} version - 方法论版本号。
 * @returns {string} 记录 key。
 * @throws {TypeError} 版本为空时。
 */
export function versionKey(version) {
  if (typeof version !== 'string' || version === '') {
    throw new TypeError(`life-ledger memory: version key needs a non-empty version, got ${String(version)}`)
  }
  return safeKeyPart(version)
}

/**
 * versions 表里是否已经有这个版本行——按 value 里的 `version` 认，不按 key。
 *
 * 旧编码把 `1.0.0` 折成 `1-0-0`，新编码写成 `1_2e_0_2e_0`：只查 key 会给同一个
 * 版本再写一行副本，画像与设置页就会看到同一版口径的两行。versions 表一个版本
 * 一行，扫一遍很便宜，所以这里宁可扫。
 *
 * @param {object} handle - 打开的 domain 句柄。
 * @param {string} version - 方法论版本号。
 * @returns {boolean} 是否已登记。
 */
export function hasVersion(handle, version) {
  return versionRowOf(handle, version) !== undefined
}

/**
 * 那一版口径的版本行；按 value 里的 `version` 认，不按 key。
 *
 * 理由与 {@link hasVersion} 同一份：旧编码把 `1.0.0` 折成 `1-0-0`，只查新 key 会把同一版
 * 口径当成"还没登记过"、再写一行副本。这里多走一步把那一行拿回来——写侧要拿它跟正在跑的
 * 口径比（版本号在，不等于那一版的口径没被就地改过）。
 *
 * @param {object} handle - 打开的 domain 句柄。
 * @param {string} version - 方法论版本号。
 * @returns {object|undefined} 那一行；没登记过就是 undefined。
 */
function versionRowOf(handle, version) {
  const versions = handle.table(TABLE_VERSIONS)
  const direct = versions.get(versionKey(version))
  if (direct !== undefined) return direct
  for (const [, row] of versions.entries()) {
    if (row?.version === version) return row
  }
  return undefined
}

/**
 * 投影记录 → facts 表的一行。
 *
 * @param {string} sessionId - 会话 id。
 * @param {object} record - 投影里的记录。
 * @param {string} frameworkVersion - 该条记录按哪个口径归类。
 * @returns {object} 结构化事实。
 */
export function factOf(sessionId, record, frameworkVersion) {
  const v1 = {
    sessionId: String(sessionId),
    seq: record.seq,
    time: record.time,
    category: record.category,
    subtype: typeof record.subtype === 'string' && record.subtype !== '' ? record.subtype : GENERAL_SUBTYPE,
    // No coercion: a role the schema does not know must be refused at the
    // durable boundary rather than silently relabeled as "user".
    role: record.role,
    about: ABOUT.has(record.about) ? record.about : 'unknown',
    fields: isPlainObject(record.fields) ? record.fields : {},
    summary: typeof record.summary === 'string' ? record.summary : '',
    frameworkVersion: typeof record.frameworkVersion === 'string' && record.frameworkVersion !== ''
      ? record.frameworkVersion
      : frameworkVersion,
  }
  // v2 字段走 `upgradeFact()` 一处补齐（见 lib/facts.js）：旧键在顶层原样保留，
  // 新字段取保守默认。recordedAt 用这条记录自己的时刻——它就是"什么记下的"，
  // 不是写入这一刻的时间；写入时刻另有 `time`。
  return upgradeFact(v1, { now: v1.time })
}

/** 失败原因的可读文本。 */
function describeError(cause) {
  if (cause === null || cause === undefined) return 'unknown error'
  const code = typeof cause.code === 'string' && cause.code !== '' ? `${cause.code}: ` : ''
  const message = typeof cause.message === 'string' && cause.message !== '' ? cause.message : String(cause)
  return `${code}${message}`
}

/**
 * `@deepseek-ai/dsh-storage-domain` 在 domain 关闭后抛 `DomainError("closed", ...)`。
 * 这类错误意味着连接已经没了，不是一次可以重试的读写失败。
 *
 * @param {unknown} cause - 底层抛出的错误。
 * @returns {boolean} 是否为"连接已关闭"。
 */
function isClosedCause(cause) {
  return cause !== null && typeof cause === 'object' && cause.code === 'closed'
}

/** 32 位 FNV-1a 指纹，8 位十六进制。 */
function fnv1a(text) {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * 键序无关的 JSON 文本：对象递归按键排序，数组保序，原子值交给原生序列化。
 *
 * 只认 JSON 值（string / number / boolean / null / 数组 / 普通对象）。`undefined`、
 * 函数与 symbol 按 `JSON.stringify` 的语义处理：对象里丢掉这个键，数组里写成 `null`，
 * 顶层的这类值（连同 `NaN` / `Infinity`）没有可用的 JSON 表示，一律给 `null`。
 * 带 `toJSON()` 的非普通对象（`Date` 之类）不递归——它们的可枚举键集是空的，硬递归
 * 会把两个不同的时刻压成同一个 `{}`——原样交给 `JSON.stringify`。字符串的引号与转义
 * 同样交给它，所以值里带换行、带 `=`、带引号都不会与相邻的键值粘连。
 *
 * @param {unknown} value - 待序列化的值。
 * @returns {string} 稳定文本。
 */
function stableJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined || typeof item === 'function' || typeof item === 'symbol'
      ? 'null'
      : stableJson(item))).join(',')}]`
  }
  if (isPlainObject(value)) {
    const pairs = []
    for (const key of Object.keys(value).sort()) {
      const item = value[key]
      // 对象里的 undefined / 函数 / symbol 在 JSON 里是"这个键不存在"，照做。
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
      pairs.push(`${JSON.stringify(key)}:${stableJson(item)}`)
    }
    return `{${pairs.join(',')}}`
  }
  const text = JSON.stringify(value)
  return text === undefined ? 'null' : text
}

/**
 * 框架文本的稳定指纹，用来判断某个版本的口径是否被就地改过。
 *
 * 文本取定序后的 JSON（`stableJson`），不是逐键拼 `k=v`。口径正文本来就是多行的中文
 * 段落：`String()` 把它拍平后，`{identity: 'A\nnonPunishment: B'}` 与
 * `{identity: 'A', nonPunishment: 'B'}` 拼出同一段文本、算出同一个 8 位 hex——两代
 * 真不一样的框架认成同一份，指纹就失了职。嵌套对象的键序同样会让同一份口径漂出两个
 * 指纹。JSON 里字符串有引号与转义、键与值各带边界，这两类碰撞都不成立。
 *
 * 这个函数只负责"一份 JSON 稳定地压成一个 hex"，不决定盖什么。`versions` 行与画像行上的
 * 那个指纹由 {@link caliberFingerprint} 给：框架正文、一级分类的判定面与两处版本号一起
 * 盖——只盖正文时，"改关键词、不 bump 版本"永远看不出来。
 *
 * 存量行里存的是旧算法的产物（只盖正文）：`hasVersion()` 按 `value.version` 认版本、不比
 * 指纹，所以不迁移；`ensureVersion` 撞上同一版本不覆盖（见那里的注释），只把"这一版的口径
 * 与正在跑的对不上"喊出来。
 *
 * 返回值仍是 8 位小写 hex，`scripts/*-test` 与导入脚本的断言、`versions` 行格式不变。
 *
 * @param {unknown} framework - 要定序的值。历史上只接 `config.framework`，现在也接
 *   `{categories}` 这类分项（见 {@link profileEvidence}）。
 * @returns {string} 8 位小写十六进制指纹。
 */
export function frameworkHash(framework) {
  return fnv1a(stableJson(framework ?? {}))
}

/**
 * 这次生效的口径版本：Config 覆盖优先，缺省取分类法常量。
 *
 * @param {object} source - config（可含 `frameworkVersion`）。
 * @returns {string} 版本号。
 */
function activeVersion(source) {
  return String(source?.frameworkVersion ?? FRAMEWORK_VERSION)
}

/**
 * 判定面的书写归一：大小写不是口径。
 *
 * 关键词里既有中文也有 ASCII（`kg` / `ml` / `edge`），判定本身不吃大小写——`keywordHits()`
 * 用 `iu` 正则，分类 id 只是标签。所以进指纹之前统一折成小写：同一张表写成 `KG` 与 `kg`
 * 判出来的记录一模一样，不该在指纹上分成两代。
 *
 * 归一放在这一层，是为了让**写侧与读侧走同一条路径**：写侧（`versionEvidence()` /
 * `profileEvidence()` 吃活 config）与读侧、比对侧（`versionCaliberDrift()` /
 * `profileCaliberDrift()` 吃库里那一行）都只经这个函数取值，任何一侧都拿不到未归一的文本。
 * 只归一单侧时，写入 `kg`、读回 `KG` 这种纯书写差异会被当成"口径变了"，把人喊去 bump
 * 一个根本没动过的版本号。
 *
 * @param {string} text - 待归一的 id 或关键词。
 * @returns {string} 小写文本。
 */
function foldCase(text) {
  return text.toLowerCase()
}

/**
 * 分类规则的**判定面**：声明顺序、id、关键词（书写归一后）。
 *
 * 类的顺序是判定的一部分（并列命中取先声明的那一类），所以数组本身不排序；关键词在一个
 * 类里是集合（`classify()` 数的是"命中了几个不同的词"），所以每个类的关键词排序后入指纹
 * ——调换同一类里两个词的书写顺序不算改口径。`label` 不进指纹：它只影响显示，不影响判定
 * （`docs/METHOD.md` 第十四节末条：改文案不算改口径）。
 *
 * @param {unknown} categories - resolved config 的 `categories`，或版本行里存的那份。
 * @returns {{id: string, keywords: string[]}[]} 判定面。
 */
function caliberRules(categories) {
  if (!Array.isArray(categories)) return []
  return categories.map((entry) => {
    const keywords = Array.isArray(entry?.keywords) ? entry.keywords : []
    return {
      id: typeof entry?.id === 'string' ? foldCase(entry.id) : '',
      keywords: keywords
        .filter(keyword => typeof keyword === 'string')
        .map(keyword => foldCase(keyword))
        .sort(),
    }
  })
}

/**
 * 二级细分表的**判定面**：声明顺序、类目 id、默认档、细分 id、关键词（书写归一后）。
 *
 * 与 {@link caliberRules} 同一个道理：类目顺序是并列时的优先级，关键词是集合。这里多两项
 * 也影响判定——`fallback` 决定"一条都没命中"落在哪个细分，细分 id 是落到记录上的枚举
 * （`subtypeOf()` 的返回值）——所以两者同样进指纹。`label` 不进：只影响显示。
 *
 * 这张表是代码常量（`lib/taxonomy.js` 的 `SUBTYPES`），config 里没有覆盖入口；读侧要按
 * "库里那一行"比对时吃版本行/印章里存的那份。行里没存这一项时就是**不知道**，不是
 * "等于现常量"——显式缺失态由 {@link caliberParts} 的 `storedRow` 那条路给出（`null`）。
 *
 * @param {unknown} subtypes - `SUBTYPES`，或版本行/印章里存的那份。
 * @returns {{id: string, fallback: string, subtypes: {id: string, keywords: string[]}[]}[]} 判定面。
 */
function subtypeRules(subtypes) {
  if (!Array.isArray(subtypes)) return []
  return subtypes.map((entry) => {
    const items = Array.isArray(entry?.subtypes) ? entry.subtypes : []
    return {
      id: typeof entry?.id === 'string' ? foldCase(entry.id) : '',
      fallback: typeof entry?.fallback === 'string' ? foldCase(entry.fallback) : '',
      subtypes: items.map((item) => {
        const keywords = Array.isArray(item?.keywords) ? item.keywords : []
        // `strongKeywords` 是正则，也进判定面（免语境闸门）：按 source 归一入指纹，
        // 改动它们就是改口径，与关键词同一待遇。
        const strong = Array.isArray(item?.strongKeywords) ? item.strongKeywords : []
        return {
          id: typeof item?.id === 'string' ? foldCase(item.id) : '',
          keywords: keywords
            .filter(keyword => typeof keyword === 'string')
            .map(keyword => foldCase(keyword))
            .sort(),
          // 活常量里是 RegExp，库里那一行存的是 source 字符串；两种都归一成 source。
          strongKeywords: strong
            .map(pattern => (pattern instanceof RegExp ? pattern.source : String(pattern)))
            .filter(source => source !== '')
            .sort(),
        }
      }),
    }
  })
}

/**
 * 一次读拿一份口径：活配置取一次 `snapshot()`，已经是快照的（测试、导入脚本、调用方透传
 * 下来的 `cfg`）原样用。
 *
 * 读侧的几处判断（印章、版本号、回退重算）必须吃同一份：逐处读活配置时，设置页的保存只要
 * 落在两次读之间，前半段就按旧一代比、后半段按新一代算，而这两段从未同时成立过。
 *
 * @param {object} source - 活配置或配置快照。
 * @returns {object} 配置快照。
 */
function snapshotOf(source) {
  return (typeof source?.snapshot === 'function' ? source.snapshot() : source) ?? {}
}

/**
 * `extractMode` 的默认档：`Config.extractMode` 的默认值是 `'keyword'`（`lib/config.js` 的
 * `DEFAULTS`）。这里不 import 配置层——`lib/memory.js` 只依赖分类法与自身，一个默认值不值得
 * 把整条配置链（含挂载期那次 schema 解析）拉进来。手搓的 config 少了这个键就按默认档算，
 * 与 `resolveConfig` 的结论一致。
 */
const DEFAULT_EXTRACT_MODE = 'keyword'

/**
 * 模型抽取这一支的口径印章：8 位小写 hex。
 *
 * 进指纹的是 `classifyModel` 那个 `provider/model` 路由串，但落盘的行里不留它的原文：
 * 路由串会随部署换、也可能带上游账号名，而口径比的是"是不是同一个模型"，不是它叫什么。
 * 归一与 `frameworkHash` 同一条路（`stableJson` + FNV-1a）：前后空白与大小写不算改口径，
 * 换模型就换指纹。空串是合法值（= 关键词档、不调模型），照样给一个稳定的指纹——那是
 * "没配"，不是"行里没记"（后者由 `storedRow` 那条路给 `null`）。
 *
 * @param {unknown} value - `config.classifyModel` 的原文。
 * @returns {string} 8 位小写十六进制指纹。
 */
function modelStamp(value) {
  return frameworkHash({ model: foldCase(typeof value === 'string' ? value.trim() : '') })
}

/**
 * 口径的八个输入，归一成同一份形状。
 *
 * 同一份口径在两处落下两种字段名：config 里是 `frameworkVersion`，版本行里是 `version`；
 * 分类法版本在 config 里没有（它就是代码常量 `FRAMEWORK_VERSION`），版本行里记成
 * `taxonomyVersion`；抽数版本同理（代码常量 `EXTRACTOR_VERSION` ↔ 行里的
 * `extractorVersion`）；二级细分表是代码常量 `SUBTYPES`，行里记成 `subtypes`。指纹要能
 * "拿库里那一行自己重算一遍，再与正在跑的那份比"，所以先把两边拉平——{@link
 * caliberFingerprint} 因此既吃 config，也吃一行存量行/一张印章——吃行时带 `storedRow: true`，
 * 缺项才是缺失，不会被填成现常量。
 *
 * `extractMode` 与 `classifyModel` 是模型抽取那一支的两项：同一句话在关键词档下按关键词判、
 * 在模型档下按模型答的记账类判，落出来的 `category` / `subtype` 可以完全不同，所以"这条记录
 * 是按哪一路归的"必须进指纹——只记版本号时，两种模式写下的记录会压成同一枚指纹，读的人无从
 * 分辨哪些结论是模型判的。`classifyModel` 进指纹前折成 8 位 hex（见 {@link modelStamp}）：
 * 比的是同一个模型，不是它叫什么。
 *
 * 缺项怎么填，分两种来源，不能混：
 *
 * - **活配置**（不传 `storedRow`）：缺 `taxonomyVersion` / `subtypes` /
 *   `extractorVersion` / `version` 是正常的——那几项本来就是代码常量，取常量是这一侧的
 *   真值；缺 `extractMode` 按默认档 `keyword` 算，缺 `classifyModel` 按空串算（= 不调模型）。
 * - **库里那一行**（`storedRow: true`）：缺项就是**不知道**，填 `null`。这是显式缺失态。
 *   退回现常量会把"行里没有"比成"与现常量相同"：缺 `subtypes` 的行拿正在跑的那张表与
 *   自己比，恒等，缺失被读成一致，{@link versionCaliberDrift} 对这一项于是永远说不出话。
 *   `null` 与任何一项都不相等，所以缺失只会被报成缺失（见 {@link caliberMissing}），不会
 *   变成"一致"的证据。
 *
 * @param {object} source - config（可用 `.snapshot()`）或 versions 表的一行。
 * @param {{storedRow?: boolean}} [options] - `storedRow: true`：读的是库里那一行，缺项给
 *   显式缺失态 `null`，不拿现常量顶上。
 * @returns {{taxonomy: string|null, version: string|null, extractor: string|null,
 *   categories: object[]|null, subtypes: object[]|null, extractMode: string|null,
 *   classifyModel: string|null, framework: object|null}} 归一后的口径
 *   （`storedRow` 那条路上，`null` 表示行里没有这一项）。
 */
export function caliberParts(source, options = {}) {
  const held = snapshotOf(source)
  // 活配置缺项取代码常量（那是真值）；库里那一行缺项取 `null`（显式缺失态，见上）。
  const storedRow = options.storedRow === true
  const orConstant = fallback => (storedRow ? null : fallback)
  return {
    taxonomy: isText(held.taxonomyVersion) ? held.taxonomyVersion : orConstant(FRAMEWORK_VERSION),
    version: isText(held.version) ? held.version : orConstant(activeVersion(held)),
    extractor: isText(held.extractorVersion) ? held.extractorVersion : orConstant(EXTRACTOR_VERSION),
    categories: Array.isArray(held.categories) ? caliberRules(held.categories) : orConstant([]),
    subtypes: Array.isArray(held.subtypes) ? subtypeRules(held.subtypes) : orConstant(subtypeRules(SUBTYPES)),
    extractMode: isText(held.extractMode) ? foldCase(held.extractMode) : orConstant(DEFAULT_EXTRACT_MODE),
    classifyModel: storedRow
      ? (isText(held.classifyModel) ? foldCase(held.classifyModel) : null)
      : modelStamp(held.classifyModel),
    framework: isPlainObject(held.framework) ? held.framework : orConstant({}),
  }
}

/** {@link caliberParts} 的八项，顺序与 warning 里点名的一致。 */
const CALIBER_PARTS = [
  'taxonomy', 'version', 'extractor', 'categories', 'subtypes', 'extractMode', 'classifyModel', 'framework',
]

/**
 * 八项里哪几项是**显式缺失**（`null`，也就是库里那一行没落这一项）。
 *
 * 只对 `storedRow` 那条路有意义：活配置的缺项已经被填成代码常量，`null` 无从出现。调用方
 * 拿到这份清单要把缺失**报成缺失**，不能塞进"变了"那一栏——那是没有证据的断言。
 *
 * @param {object} parts - {@link caliberParts} 的返回值。
 * @returns {string[]} 缺失的项名。
 */
export function caliberMissing(parts) {
  return CALIBER_PARTS.filter(item => parts[item] === null)
}

/**
 * 口径指纹：判定会因它改变的东西，压成一个 8 位小写 hex。
 *
 * 盖八项——分类法版本（`FRAMEWORK_VERSION`）、生效口径版本、抽数版本
 * （`EXTRACTOR_VERSION`）、一级分类的判定面（顺序 + id + 关键词）、二级细分的判定面
 * （顺序 + 类目 id + 默认档 + 细分 id + 关键词）、抽取方式（`extractMode`）、抽取模型
 * （`classifyModel`，折成 8 位 hex）、注入的框架正文。每一项都会改变"一条
 * 记录被归成什么"，所以每一项单独动都要换代。
 * 旧实现只盖 `framework` 一项，于是"改了关键词、没 bump 版本"这种最常见的就地改口径永远
 * 不 stale：`ensureVersion` 只问"这一版在不在"，`profileSnapshot` 只比"版本号相不相等"，
 * 两边都一声不响，库里的旧结论与正在跑的规则分居两代还装作一代。细分表与抽数版本是同一类漏口：
 * `SUBTYPES` 是代码常量，改它不必动 config，也不必然有人记得 bump——压进指纹之后，它自己
 * 就能把换代顶出来。
 *
 * 八位 hex 撞上一份不同口径是可行的，这里判的不是安全性：改口径的人就是自己人，指纹只是
 * "同一版本号下口径被就地改过没有"的证据。读到不一致时，写侧记 warning、读侧打 stale，让人
 * 去 bump 版本（见 `ensureVersion` 与 `profileSnapshot`）。
 *
 * @param {object} source - config（可用 `.snapshot()`）或 versions 表的一行。
 * @param {{storedRow?: boolean}} [options] - 原样转给 {@link caliberParts}：`storedRow: true`
 *   时缺项是显式缺失态，指纹因此不会把"行里没有"与"等于现常量"压成同一个值。
 * @returns {string} 8 位小写十六进制指纹。
 */
export function caliberFingerprint(source, options = {}) {
  return frameworkHash(caliberParts(source, options))
}

/**
 * versions 行的口径证据：指纹 + 两处版本号 + 两个判定面 + 框架正文。
 *
 * 行里连 `categories`、`subtypes`、`taxonomyVersion`、`extractorVersion` 一起落盘，是为了
 * 下一次"拿这一行自己重算"就能逐项比，而不只是比一个总分：盘上那一行记的口径长什么样、
 * 是谁算的，都留在行里。`ensureVersion` 与两个导入脚本共用这一份，别处再拼一遍就会漏项。
 *
 * @param {object} config - 现口径。
 * @returns {{frameworkHash: string, taxonomyVersion: string, extractorVersion: string,
 *   categories: object[], subtypes: object[], framework: object}} 版本行的口径字段。
 */
export function versionEvidence(config) {
  const parts = caliberParts(config)
  return {
    frameworkHash: frameworkHash(parts),
    taxonomyVersion: parts.taxonomy,
    extractorVersion: parts.extractor,
    categories: parts.categories,
    subtypes: parts.subtypes,
    extractMode: parts.extractMode,
    classifyModel: parts.classifyModel,
    framework: { ...parts.framework },
  }
}

/**
 * 画像行的口径印章：整口径一个指纹，外加能说清"哪一项变了"的分项印章。
 *
 * 分项印章是诊断用的：只留一个总分，读侧只能报"口径变了"，说不清是分类法、版本号、关键词、
 * 细分表、抽数规则还是框架正文——这几件事对使用者的意义完全不同（前几项该 bump 版本，分类
 * 与细分该重新归类历史记录，正文只影响注入）。两处版本号与抽数版本直接存原文（它们本身
 * 就是可读的世代号），两张判定面与正文各存一个 8 位 hex，一行画像多几十字节。
 *
 * @param {object} config - 现口径。
 * @returns {{frameworkHash: string, caliber: {taxonomy: string, version: string, extractor: string,
 *   rules: string, subtypes: string, framework: string}}} 画像行的印章字段。
 */
export function profileEvidence(config) {
  const parts = caliberParts(config)
  return {
    frameworkHash: frameworkHash(parts),
    caliber: {
      taxonomy: parts.taxonomy,
      version: parts.version,
      extractor: parts.extractor,
      rules: frameworkHash({ categories: parts.categories }),
      subtypes: frameworkHash({ subtypes: parts.subtypes }),
      extractMode: parts.extractMode,
      classifyModel: parts.classifyModel,
      framework: frameworkHash({ framework: parts.framework }),
    },
  }
}

/** 这一行落盘时是不是新式指纹（有判定面与分类法版本，能逐项比）。 */
function isSealedVersionRow(row) {
  return Array.isArray(row?.categories) && isText(row?.taxonomyVersion)
}

/**
 * 版本行与现口径差在哪几项，以及哪几项行里根本没有。
 *
 * 逐项比而不是只比总分：指纹只说"不一样"，诊断要能说出是哪一项。旧行（没有 `categories`
 * / `taxonomyVersion`）不适用——它落盘时只盖了框架正文，调用方先认出这一类行、只比正文。
 *
 * 两个返回值不合并，因为它们是两件事：`drift` 是"这一行记的与正在跑的不同"，有证据；
 * `missing` 是"这一行没记，比不了"。把缺失项塞进 `drift` 会说出"口径变了"这句没有证据的
 * 话；把缺失项当成比过且相同，就是拿现常量自比恒等——旧实现走的正是后一条路：
 * {@link caliberParts} 缺项时填现常量，于是缺 `subtypes` / `extractorVersion` 的行在这
 * 八项里永远恒等，缺失被读成一致。现在带缺项的行（`storedRow` 那条路）给的是 `null`，
 * 这里据此把它点名进 `missing`。
 *
 * @param {object} stored - versions 表里那一行（新式指纹）。
 * @param {object} config - 现口径。
 * @returns {{drift: string[], missing: string[]}} `drift`：比过且不同的项；`missing`：行里
 *   没有、因此不能拿来讲一致的项（`taxonomy` / `version` / `extractor` / `categories` /
 *   `subtypes` / `extractMode` / `classifyModel` / `framework`）。
 */
function versionCaliberDrift(stored, config) {
  const have = caliberParts(stored, { storedRow: true })
  const want = caliberParts(config)
  const missing = caliberMissing(have)
  const drift = [
    ['taxonomy', have.taxonomy === want.taxonomy],
    ['version', have.version === want.version],
    ['categories', stableJson(have.categories) === stableJson(want.categories)],
    ['subtypes', stableJson(have.subtypes) === stableJson(want.subtypes)],
    ['extractor', have.extractor === want.extractor],
    ['extractMode', have.extractMode === want.extractMode],
    ['classifyModel', have.classifyModel === want.classifyModel],
    ['framework', stableJson(have.framework) === stableJson(want.framework)],
  ].filter(([item, same]) => !missing.includes(item) && !same).map(([item]) => item)
  return { drift, missing }
}

/**
 * 印章缺失或只有半截时的理由标签（`staleReasons` 的最后一条退路）。
 *
 * 它**不是分项理由之一**（理由是 `taxonomy` / `version` / `categories` / `subtypes` /
 * `extractor` / `extractMode` / `classifyModel` / `framework`），只是"没有分项可比"的一句话。
 * 原先它在 `profileCaliberDrift()`
 * 里当哨兵，一值两义：没有印章时返回 `['rules']`，全同时也返回 `['rules']`——而 `rules`
 * 又是印章里的一个键名，于是这个值既像"某一项变了"又像"什么都没变"。分项判定一旦拿这份
 * 理由列表当输入，"全同"就被读成"变了一项"，两头都判错。现在它只在调用方确实没有分项
 * 可比时补上，比对链里不再出现哨兵（见 `profileCaliberMatches` 与 `profileCaliberDrift`）。
 *
 * 读侧还有第二种用处：窄印章（四项全同、缺 `subtypes` / `extractor`）没有差项可报，理由
 * 也落这一句——"看不出是哪一项"正是实情（缺的两项没有值，说不清是哪一项变了，甚至说不清
 * 有没有变）。缺的是哪两键由 `reportSealGap()` 的 warning 指名，不进提示词。
 */
const LEGACY_STAMP_REASON = 'rules'

/**
 * 画像行印章的逐项比对（内部）：库里那一项 vs 现口径重算的那一项。
 *
 * 返回 `null` 表示**不可比**：印章整块缺失，或核心四项（`taxonomy` / `version` / `rules` /
 * `framework`）里有一项不是非空字符串。不可比必须是 `null` 而不是 `false`——它既不是
 * "口径一致"，也不是"口径变了"，调用方拿到 `null` 要退回整枚指纹那条路（见
 * `profileCaliberMatches` 的契约）。核心缺一项就整块不比：拿三项比、第四项缺，说出来的
 * "变了/没变"都是猜。
 *
 * `subtypes` / `extractor` 是后进印章的两项：核心四项齐全时，印章带着它们就一起比。没带
 * （上一版代码写的四键行）不算"比过了"，也不是"跳过"——那两个键单列进 `unsealed` 交出去。
 * 这一层必须交出去，因为跳过之后 `compared` 只剩四项，`every()` 四项全同就给出 `true`，
 * 等于替两项**没有证据**的输入担保：四键行落盘之后细分表或抽数版本真的换了，读侧照样
 * 念 fresh（R20 G1）。调用方拿到 `unsealed` 就能把"全同"与"没盖章"分开处理（见
 * `profileCaliberMatches` 与 `profileCaliberDrift`）。
 *
 * 理由标签用写进提示词与工具结果的那几个（规则那一项叫 `categories`，不叫印章键 `rules`）：
 * 印章键说"这一类规则"，理由说"分类/关键词"。
 *
 * @param {object} stored - profile/current 那一行。
 * @param {object} config - 现口径。
 * @returns {{compared: {reason: string, same: boolean}[], unsealed: string[]}|null} 能比的各项
 *   与没盖章的键（`subtypes` / `extractor` / `extractMode` / `classifyModel`）；不可比时 null。
 */
function caliberComparison(stored, config) {
  const parts = caliberParts(config)
  const stamp = isPlainObject(stored?.caliber) ? stored.caliber : null
  if (stamp === null) return null
  const held = ['taxonomy', 'version', 'rules', 'framework']
  if (held.some(key => !isText(stamp[key]))) return null
  const compared = [
    { reason: 'taxonomy', same: stamp.taxonomy === parts.taxonomy },
    { reason: 'version', same: stamp.version === parts.version },
    { reason: 'categories', same: stamp.rules === frameworkHash({ categories: parts.categories }) },
    { reason: 'framework', same: stamp.framework === frameworkHash({ framework: parts.framework }) },
  ]
  const unsealed = []
  if (isText(stamp.subtypes)) {
    compared.push({ reason: 'subtypes', same: stamp.subtypes === frameworkHash({ subtypes: parts.subtypes }) })
  } else {
    unsealed.push('subtypes')
  }
  if (isText(stamp.extractor)) {
    compared.push({ reason: 'extractor', same: stamp.extractor === parts.extractor })
  } else {
    unsealed.push('extractor')
  }
  // `extractMode` / `classifyModel` 是 1.7.0 进印章的两项：同一句话在关键词档与模型档
  // 下可以落进不同的类与细分，行里没记这两项就是没有证据（上一版代码写的六键行），
  // 与 `subtypes` / `extractor` 同一待遇——不跳过，进 `unsealed`。
  if (isText(stamp.extractMode)) {
    compared.push({ reason: 'extractMode', same: stamp.extractMode === parts.extractMode })
  } else {
    unsealed.push('extractMode')
  }
  if (isText(stamp.classifyModel)) {
    compared.push({ reason: 'classifyModel', same: stamp.classifyModel === parts.classifyModel })
  } else {
    unsealed.push('classifyModel')
  }
  return { compared, unsealed }
}

/**
 * 一份逐项比对结果的结论（内部）：`true` / `false` / `null`。
 *
 * 三态的分界线是"能比的那几项"加上"盖了章没有"，不是只看能比的那几项：
 *
 * - 能比的有一项不同 → `false`（stale）。
 * - 能比的全同、**印章却是窄的**（四键行缺 `subtypes` / `extractor`）→ 也是 `false`。
 *   这两项在行里没有值、也没有指纹，"没盖章"不是"没变"，把四项全同读成 `true` 就是拿
 *   没有证据的两项去担保：细分表或抽数版本换代之后，读侧仍会把旧代结论念成现口径的
 *   （R20 G1）。降级的代价是这一代行按现口径重算一次并标 stale（`staleCache` 按口径、
 *   事实与理由缓存，不会每 turn 真算），换来的是不替看不见的两项担保；下一次写入落下的
 *   是八项齐的印章，这条降级随之消失。
 * - 印章缺失或核心四项缺项 → `null`（不可比），三态里的第三态，既不是 fresh 也不是 stale。
 *
 * @param {{compared: {reason: string, same: boolean}[], unsealed: string[]}|null} seen -
 *   `caliberComparison()` 的返回值。
 * @returns {boolean|null} 八项全同 / 有一项不同或印章没盖齐 / 不可比。
 */
function caliberVerdict(seen) {
  if (seen === null) return null
  if (!seen.compared.every(item => item.same)) return false
  if (seen.unsealed.length > 0) return false
  return true
}

/**
 * 画像行印章与现口径的逐项判定（读侧的分项结论）。
 *
 * 三态，三态都不可互换：
 *
 * - `true`：八项都盖了章且全同——这份快照就是按现口径出的，可以照原样念
 *   （`profileSnapshot` 随后仍要过 `clockedRelease`：时钟走的那一支与口径无关）。
 * - `false`：有一项不同，**或者印章是窄的**——同一版本号下口径被就地改过，必须按现口径
 *   重算并标 stale。窄印章（缺 `subtypes` / `extractor`）属于后一条：那两项没有证据，
 *   不能读成一致（详见 `caliberVerdict`）。
 * - `null`：不可比——印章缺失（上一版代码写的行）或核心四项缺项。**不是 fresh，也不是
 *   stale**：它既不是"口径一致"的证据，也不是"口径变了"的证据。调用方拿到 `null` 退回整枚
 *   指纹（`frameworkHash`）那条路，再退版本号——那两条怎么判，这里不插嘴。
 *
 * 与 `caliberFingerprint` 的关系：印章带齐八项时全同蕴含整枚指纹相同（同一份 `caliberParts`），
 * 所以分项判定的结论与指纹那条路不冲突；分项多出来的只是"变的是哪一项"。
 *
 * @param {object} stored - profile/current 那一行。
 * @param {object} config - 现口径。
 * @returns {boolean|null} 八项全同 / 有一项不同或印章没盖齐 / 不可比。
 */
export function profileCaliberMatches(stored, config) {
  return caliberVerdict(caliberComparison(stored, config))
}

/**
 * 画像行的印章与现口径差在哪几项。
 *
 * 同一版本号下改了口径时，版本号那一比是对得上的，只有指纹能看出来；这里再把总分拆回分项，
 * 让提示词与工具结果能说清"变的是哪一个"。
 *
 * 返回值别混用：有差项 → 那几项；**没有差项** → 空数组（**不是**哨兵 `['rules']`）；不可比
 * （印章缺失或半截）→ `null`，由调用方补 {@link LEGACY_STAMP_REASON}。空数组与 `null` 必须
 * 分开，是因为"没有分项可比"与"分项全同"原先共用同一个哨兵值，分项判定会把两者读成同一件事。
 *
 * 窄印章走到这里通常拿到空数组：能比的四项全同，缺的那两项没有差项可报（"缺"不是"变"）。
 * 这一份结论为什么仍算 stale，由 {@link caliberVerdict} 判、由调用方的 warning 指名缺的键，
 * 这里不编一个"某项变了"的理由。
 *
 * @param {{compared: {reason: string, same: boolean}[], unsealed: string[]}|null} seen -
 *   `caliberComparison()` 的返回值。
 * @returns {string[]|null} 变化的项（`taxonomy` / `version` / `categories` / `subtypes` /
 *   `extractor` / `framework`）；没有差项时空数组；不可比时 `null`。
 */
function profileCaliberDrift(seen) {
  if (seen === null) return null
  return seen.compared.filter(item => !item.same).map(item => item.reason)
}

/**
 * 一行事实的指纹：整条 value 的定序 JSON 文本，取 sha256 的前 16 位十六进制。
 *
 * 指纹要覆盖**整条 value**，不能是一份手挑的键清单。旧实现把 9 个已知键拼成一个数组
 * 再 `JSON.stringify`，清单之外的键（旧版本写的、别处塞进来的、手工改的）就完全在
 * 指纹之外：加它、改它、删它，指纹一个字节都不动，`isSynced()` 于是认为"库里就是这一
 * 行"而跳过，被改过的行永远得不到修正。现在文本由 value 自己的键生成
 * （`stableJson` 递归排序）：任何一层多一个键、少一个键、改一个值都会换文本，将来加
 * 字段也不必回来改这里。`fields` 里嵌套对象的键序同样不再漂出两个指纹——旧文本只排序
 * 了 `fields` 的第一层，同一份结论换个构造顺序就被当成新结论，每 turn 重写一次。
 *
 * 取 sha256 而不是 32 位 FNV-1a：8 位十六进制的空间里，挑一份不同的 value 撞到同一个
 * 指纹（"戳改"）是可行的；要让一个改写过的 value 落在同一个 16 位十六进制前缀上，得破
 * sha256。指纹只在本进程的 `syncedSeqs` 里当判重证据用，不落盘、也不参与 versions 行的
 * `frameworkHash`，所以换算法不需要迁移：第一次核查按库里那一行的内容重算一遍，再与这
 * 一次的结论比。
 *
 * `undefined` / 函数 / symbol 不进文本（`stableJson` 的语义）：JSON 后端本来也落不下
 * 它们，库里的行不可能带着这些键回来——把它们算进指纹只会让同一条事实每 turn 重写一次。
 *
 * @param {object} fact - 要落盘（或库里躺着）的那一行事实。
 * @returns {string} 16 位小写十六进制指纹。
 */
export function factStamp(fact) {
  return createHash('sha256').update(stableJson(fact ?? {})).digest('hex').slice(0, 16)
}

/**
 * 一行事实的原子字段表：`{路径 → 定序文本}`。
 *
 * 非空普通对象往里展开成 `a.b` 路径（`fields` 里的嵌套对象就是这样），其余值——空对象、
 * 数组、`null`、标量——各算一个原子字段。路径表让"多一个键 / 少一个键"与"值不一样"能
 * 分开说：丢掉的字段是路径不在，改过的字段是路径在而文本不同。
 *
 * @param {object} value - 待展开的那一行事实。
 * @param {string} [prefix] - 已经走过的键路径。
 * @param {Map<string, string>} [into] - 收集表。
 * @returns {Map<string, string>} 路径 → 定序文本。
 */
function fieldPaths(value, prefix = '', into = new Map()) {
  for (const key of Object.keys(value).sort()) {
    const item = value[key]
    if (isPlainObject(item) && Object.keys(item).length > 0) {
      fieldPaths(item, `${prefix}${key}.`, into)
    } else {
      into.set(`${prefix}${key}`, stableJson(item))
    }
  }
  return into
}

/**
 * 库里那一行与这一次要写的 value 差在哪儿。
 *
 * `changed`：两边都有、值不同；`missing`：这一次有、库里没有（那次写入丢了字段）；
 * `extra`：库里有、这一次没有（别处塞的键，或换了口径之后不再产出的字段）。
 *
 * @param {object} intent - 这一次要写的 value。
 * @param {object} stored - 库里现在那一行。
 * @returns {{changed: string[], missing: string[], extra: string[]}} 字段路径清单。
 */
function fieldDrift(intent, stored) {
  const want = fieldPaths(intent)
  const have = fieldPaths(stored)
  const changed = []
  const missing = []
  const extra = []
  for (const [path, text] of want) {
    if (!have.has(path)) missing.push(path)
    else if (have.get(path) !== text) changed.push(path)
  }
  for (const path of have.keys()) if (!want.has(path)) extra.push(path)
  // 空对象算一个原子字段，所以一边的 `fields` 是空的、另一边有子键时，父路径与子路径会
  // 同时报出来。子路径已经把话说清楚，父路径是同一件事的重复：去掉它。
  const children = [...missing, ...extra]
  const redundant = path => children.some(child => child.startsWith(`${path}.`))
  return {
    changed: changed.filter(path => !redundant(path)),
    missing: missing.filter(path => !redundant(path)),
    extra: extra.filter(path => !redundant(path)),
  }
}

/**
 * 一行的身份：`sessionId\0seq`。
 *
 * key 是寻址，身份是事实，撞键判定比的就是这两端：同一个 key 下身份不同，是两条事实
 * 在抢一行；同一个身份换了 key，是旧编码留下的残行，该覆盖的是它自己那一行。
 *
 * @param {object} value - 一行事实（或还没落盘的那份 value）。
 * @returns {string} 身份文本。
 */
function factIdentity(value) {
  return `${String(value?.sessionId)}\u0000${String(value?.seq)}`
}

/**
 * 两条 facts 行的十个线上字段是否逐字段相等（远端合并的"一致 / 冲突"判定，wiring §5.2）。
 *
 * 只比十个线上字段：本地行可能带 `source` / `rekeyedFrom` 这类第 11 键，远端永远没有，
 * 直接整行比会恒判冲突。`packFact` 正是"只取十个键"的权威口径，直接复用；`stableJson`
 * 递归定序，嵌套 `fields` 的键序不会造成假不等。
 *
 * @param {object} left - 一份 facts 行（本地或远端解包后）。
 * @param {object} right - 另一份。
 * @returns {boolean} 十个字段是否全等。
 */
function sameMergedFact(left, right) {
  try {
    return stableJson(packFact(left)) === stableJson(packFact(right))
  } catch {
    // 有一边结构不合格（远端坏记录已在 search 阶段被拒，这里只兜底）：按冲突处理，
    // 本地优先，绝不把坏数据念出去。
    return false
  }
}

/**
 * 外发端点的路由规范化：设置里填的是**服务根地址**，POST 的落点是 `/episodes`。
 *
 * 用户填 `http://host:8123` 时，`createRemote()` 会把这串原样当端点 POST 到根路径，
 * 换来一个 404 与 `{"detail":"Not Found"}`——根路径没有路由，服务只认 `/episodes`。
 * 所以根地址（pathname 为空或仅 `/`）在交给客户端之前补成 `<url>/episodes`。
 *
 * 已经带路径的一律原样返回（不重排、不补斜杠、不二次追加 `/episodes`）：那可能是
 * 用户自己配的前缀或网关路由，改它就等于替用户改语义。非字符串与非法 URL 同样原样
 * 透传，让 `createRemote()` / `postJson()` 自己按 `unreachable` 报错。
 *
 * @param {unknown} rawUrl - 设置里的 `remote.url`。
 * @returns {unknown} 补好路由的 URL 文本，或原值。
 */
function episodesEndpointOf(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl === '') return rawUrl
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    return rawUrl
  }
  if (parsed.pathname !== '' && parsed.pathname !== '/') return rawUrl
  parsed.pathname = '/episodes'
  return parsed.toString()
}

/**
 * 建一个跨会话记忆桥：可选挂载、失败降级、写串行、读直给。
 *
 * 状态机：`disabled`（Config 关了）→ `idle`（还没挂上 storageDomain）→
 * `opening` → `ready`；打开失败落 `failed`，连接关闭（自己关的，或共享的
 * domain 被打开它的那个挂载关掉）落 `closed`，都留原因。任何一步失败都不阻断
 * 会话：写入只记日志，读取抛一句能读懂的话。
 *
 * @param {object} options - `config`、`logger`、`clock`，以及测试注入用的 `remote`
 *   （现成客户端，优先级最高、不参与重建）与 `createRemoteClient`（建客户端的工厂）；
 *   还有 `complete`——模型抽取注入的模型面（缺省 = 不问模型，见 `lib/classify-model.js`）。
 * @returns {object} 记忆桥。
 */
export function createMemoryBridge({
  config,
  logger,
  clock = () => new Date(),
  remote,
  createRemoteClient = createRemote,
  complete = null,
} = {}) {
  let status = config?.memory === true ? 'idle' : 'disabled'
  let error = null
  /**
   * 远端出口：这一批真正落地的行除了本地 facts，还多发一份到 Graphiti（wiring §7）。
   *
   * 不在挂载时把客户端建死：设置页对 `remote` 的保存是 volatile 热提交，插件不重挂，
   * 挂载时若把 `enabled: false` 冻成一个 no-op 客户端，用户中途开启远端也永远发不出去。
   * 所以出口是惰性 + 失配重建的：每次外发/检索前读一次当前 `config.remote`，用
   * (enabled, url, sealMode, keyPath) 四元组当签名，签名变了才 `createRemote()` 重建，
   * 没变就复用——会话中途改设置无需重启。
   *
   * `config.remote` 缺省或 `enabled: false` 时 `createRemote()` 仍返回一个不碰 fs /
   * crypto / 网络、`enabled === false` 的 no-op；写侧与读侧据此完全不发送（更不报错）。
   * 测试可经 `remote`（现成实例）或 `createRemoteClient`（工厂）注入。
   */
  let remoteClient = null
  /** 上次构建客户端时的四元组签名；`null` 表示还没建过。 */
  let remoteSignature = null
  /** 现配置里的 `remote` 一组；活配置每次取一份快照再读，热提交能立即看见。 */
  const remoteConfigNow = () => snapshotOf(config).remote ?? {}
  /** 客户端身份的四元组签名：只认会改变"往哪发、怎么封、用哪把钥、开没开"的四项。 */
  const remoteSignatureOf = options => JSON.stringify([
    options?.enabled === true,
    typeof options?.url === 'string' ? options.url : '',
    options?.sealMode === 'plain' ? 'plain' : 'sealed',
    typeof options?.keyPath === 'string' && options.keyPath !== '' ? options.keyPath : '',
  ])
  /**
   * 当前该用的远端客户端。注入了 `remote` 就用它、永不重建；否则按当前配置签名
   * 惰性构建，签名不变就复用上一次那个（连同它内部的补发队列与计数）。
   *
   * 构建时把 `url` 规范化成真正的端点（见 `episodesEndpointOf`）：签名仍按设置里的
   * 原始四元组算，换的只是交给客户端的那个 url——用户把根地址改成等价的带路由地址
   * （或反过来）不会白白重建一个客户端、丢掉它的补发队列。
   */
  const remoteClientNow = () => {
    if (remote !== undefined && remote !== null) return remote
    const options = remoteConfigNow()
    const signature = remoteSignatureOf(options)
    if (remoteClient === null || signature !== remoteSignature) {
      remoteClient = createRemoteClient({ ...options, url: episodesEndpointOf(options.url) })
      remoteSignature = signature
    }
    return remoteClient
  }
  let domain = null
  /**
   * 任务本：另一张本子、另一个域
   * （`life_ledger_tasks`），代际与这张记忆库无关。期一只有数据层——不注入、不出工具，
   * 句柄在这里建好，挂载时记下 facility，等期二/期三来用。打开是惰性的（第一次真用到才
   * `open`），所以挂载它不占域名、也不动下面这套代际与水位。
   */
  const taskBook = createTaskBook({ logger, clock })
  /** Whether this bridge opened the domain (and therefore must close it). */
  let ownsDomain = false
  /** The facility this bridge attached to; it knows which domains are still open. */
  let facility = null
  let openPromise = null
  /**
   * 代际：一次"打开到关闭"的连接算一代。`close()` 与重新挂载（`attach`）都推进它，
   * 还持着上一代 handle 的在飞写入因此认得出自己已经过时——它记的水位和回填的状态
   * 都属于一代已经结束的库，落到下一代身上就是替一条没写进去的事实作证（见
   * `writeRecords`）。
   */
  let generation = 0
  /**
   * 已经开完的那一代：open 落地、首次提炼也落了盘，才轮到它。
   *
   * `status === 'ready'` 只是状态机上的一个字符串，它比 `refreshProfile()` 早一步。
   * 那一小段里 `domain` 已经是新连接、`status` 已经是 `ready`，读到的却是上一代留下的
   * 画像行——按旧事实、旧口径得出的结论会被当成这一代的结论念出去，还会进读缓存替下
   * 一次读作证。所以读门认的是代际号：只有 `settledGeneration === generation` 才配读。
   *
   * 初始为 -1（`generation` 从 0 起）：没挂载过的 bridge 一代都没开完。
   */
  let settledGeneration = -1
  /** 连接不可用时的"这批没写进去"只喊一次：同一个故障不必每个 turn 复读一遍。 */
  let unavailableWarned = false
  /**
   * 还在收尾的 `close()` 有几个（0 = 没有）。
   *
   * `close()` 要等队列排空才拆连接，这段时间里来的 `attach` 不许短路到那个正在拆的
   * 连接上，也不归这次关闭收尾（见 `attach`）。
   *
   * 记数而不是记真假，是因为 `close()` 本来就会被叫不止一次（fiber 归还、开关 off→on
   * 各一次，后一次可能在前一次还在排空时到达）。旗子说的是"还有几次收尾没结束"，不是
   * "这一次在收尾"：被后一次越过的前一次只许放下自己那一份，不许替还在排空的那一次把
   * 旗子清掉——清早了，排空窗口里来的挂载又会短路到那条马上要拆的连接上。
   */
  let closing = 0
  /**
   * 关闭权已经交到这一代手上、还在窗口期里服役的旧柄（见 `attach` / `handOver`）。
   *
   * 换代那一瞬间 `domain` 就被搬走了，但队列上可能还有写入没落地：它们手里的正是这个
   * 柄，所以它还开着、还由 `ready()` 发出去，等队列排空才真正关。空着表示没有窗口。
   */
  let retiring = null
  /**
   * 关闭权的移交链：每一次换代把自己的旧柄接在链尾（排空 → 关掉），新一代 `open` 之前
   * 先等这条链。不交不等的话，`open()` 会撞 already-open 把旧柄原样取回，而共享分支把它
   * 记成"别人家的库"——那个柄从此既没人关、也没人认，旧代际的资源就漏在那里。
   */
  let retireChain = Promise.resolve()
  /** 移交链上还没关完的几段（0 = 没有窗口，`open` 不必等）。 */
  let retirePending = 0
  /**
   * 本桥已经关掉（或正在关）的柄：`already-open` 把它们送回来时不认。
   *
   * 一条关掉的连接不是"别人家的库"：认下来就是一个没有属主的连接（读它报 closed，
   * 关它没人负责）。这份名单只用来拒绝，不用来恢复，所以它只增不减不会改变任何行为。
   */
  const retiredHandles = new Set()
  let queue = Promise.resolve()
  /** 排队中和正在跑的 sync 数：最后一个负责刷画像，排在它前面的只攒。 */
  let pendingSyncs = 0
  /** 有写入还没反映进画像。 */
  let profileDirty = false
  /**
   * 旧口径快照的回退结论缓存：`{ generation, key, profile }`。
   *
   * 回退要扫一遍 facts 重算，而 `profileSnapshot()` 是同步读、一次渲染里会被问好几次
   * （注入段、工具结果、stats）。key 取存量快照的身份（口径版本 + 现口径 + updatedAt +
   * 事实条数 + 事实整表指纹）再拼上重算的另外两项输入——口径值（`targetKg` /
   * `windowDays`）与自然日序号：快照不变而设置被热改、跨了自然日、或条数没变而盘上的
   * 事实内容变了，结论本来就该变（见 `staleProfile`）。
   * 任一项变了 key 就变，缓存自然失效；同一份旧快照连问几次只重算一次，且返回同一个
   * 对象引用（读侧调用方按引用比较）。
   *
   * `generation` 是读门放行时那一代的代际号：这份结论属于某个库上那一批事实，活不过
   * 自己那一代（与 `releaseCache` 同一个理由）。
   */
  let staleCache = null
  /**
   * 读侧按时钟重算释放支的缓存：`{ generation, storedKey, day, facts, profile }`。
   *
   * 现口径快照（版本对得上）原先原样返回，于是五支里唯一跟 `now` 走的
   * `release.holdDays` 会冻在写侧算它的那一天：库里没有新记录，读侧就一直念
   * "第 N 天"。这里只在读侧重算这一支、不回写——写侧仍是画像唯一的作者。
   *
   * key 只放"重算这一支的输入"：存量快照的身份（`updatedAt` + 事实条数）、快照
   * 自己记的 `limitDays`、以及自然日序号。口径值刻意不从活配置里取——热改设置
   * 本身不触发重算（R2：改设置不重算，等下一次写入），只有时钟推进才让 key 变。
   * 同一份快照在同一个自然日里连问几次只重算一次，且返回同一个对象引用。
   *
   * 还有一位不在 key 里挑：`generation`，读门放行时那一代的代际号。这份结论是"某个
   * 连接上那一批事实"算出来的，换代之后它连归属都变了——键里不认代际，就只剩
   * "每条换代路径都记得把它置空"这一道（`close()` 一处、`attach()` 一处，再多一条
   * 就漏；R18 漏的正是第二条）。代际进键之后，旧代的条目对新代天然不可见，清场只是
   * 让下一次读少算一遍。
   */
  let releaseCache = null
  /**
   * 每个属主会话已确认在库里的 seq 及那一行的入库证据：`owner -> Map<seq, 证据>`。
   *
   * key 是 factKey 的属主部分——fork 继承来的记录属于父会话，水位也记在父会话上。
   * 表只凭两种证据长：本 bridge 自己 put 成功了一条，或一次全表核查看见那一行
   * 在库里（按库里那一行的内容算证据，见 `factStamp()`）。"最大 seq 命中"仍然不是
   * 证据：库中间缺一行时它照样命中，拿它当水位就把缺的那行静默盖住了。
   *
   * 记"哪些 seq 在库里"而不是"连续到哪一段"，是因为 seq 本来就稀疏：重放与裁剪之后
   * 一个会话的账页可能只剩 9、104、113…909。前缀语义（只认最小未见处的连续段）会把
   * 104 之后每一条都当成新行一遍遍重写——每 turn 全表重刷画像就是这么来的。集合的规模
   * 与该属主在库里的行数同阶，第一次核查本来就要把整表读进内存；属主换成一个新 domain
   * 时这张表跟着新 bridge 走（`close()` 里清掉）。
   *
   * 证据里带内容指纹，而不只是"这个 seq 在库里"：重放与换代重分类之后，同一个 seq
   * 的新结论可能与库里那一行不同，凭 seq 命中就跳过会把新结论挡在库外。证据与这一次
   * 要写的内容不符时，这一行按新结论重写（`put` 幂等，重写就是覆盖），并计入
   * `watermark.rewritten`。
   */
  const syncedSeqs = new Map()
  /** 库里那一行的证据；没有证据（或这个 seq 从没写进去过）时 undefined。 */
  const syncedStamp = (owner, seq) => syncedSeqs.get(owner)?.get(seq)
  /**
   * 这条 seq 有证据说它**以这份内容**已经在库里：不必再写，也不必再问。
   *
   * seq 命中本身不算证据——重放重新归类、换代换了口径之后，seq 还是那个 seq，库里的
   * 那一行却是上一代的结论，这一次得按新结论覆盖它。
   */
  const isSynced = (owner, seq, stamp) => syncedStamp(owner, seq) === stamp
  /**
   * 每条记录已经算过的证据：`WeakMap<record, { owner, version, stamp }>`。
   *
   * 一 turn 的 sync 拿到的是整条时间线（两万条），算证据要先把那一行归一化再序列化；
   * 每条都当场算一遍，光这一项就把 R7-B1 的增量预算吃光（实测每 turn +98ms）。而 fold
   * 的 `apply` 只追加新记录、不复制也不就地修改老记录（记录是不可变的），所以按记录
   * 对象本身缓存是安全的：命中时只剩一次比较，两万条里只有新追加的那一条要算。
   *
   * 属主与口径版本都进 key：fork/压缩之后 `ownerOf` 可能换属主，热改
   * `frameworkVersion` 也会让同一份记录落到另一代口径上——这两种情况都必须重算。
   */
  const stampCache = new WeakMap()
  /**
   * 这条记录**如果落盘**会是什么证据（口径版本 + 内容指纹）。
   *
   * 命中缓存时 `value` 是 null（这一份没算过）；未命中时把归一化出来的那一行一起
   * 交回去，真要写的时候正好用它——冷启动要写整条时间线，重复构造就是平白多一倍。
   *
   * @param {string} owner - 事实所属会话。
   * @param {object} record - 投影记录。
   * @param {string} frameworkVersion - 记录没带版本号时的兜底口径。
   * @returns {{stamp: string, value: object|null}} 证据，以及（未命中时）算它的那一行。
   */
  const stampOfRecord = (owner, record, frameworkVersion) => {
    const version = typeof record.frameworkVersion === 'string' && record.frameworkVersion !== ''
      ? record.frameworkVersion
      : frameworkVersion
    const cached = stampCache.get(record)
    if (cached !== undefined && cached.owner === owner && cached.version === version) {
      return { stamp: cached.stamp, value: null }
    }
    const value = factOf(owner, record, frameworkVersion)
    const stamp = factStamp(value)
    stampCache.set(record, { owner, version, stamp })
    return { stamp, value }
  }
  /** 记下"这条 seq 以这份内容入库了"：写成功一次，或核查时看见一次。 */
  const markSynced = (owner, seq, stamp) => {
    let seen = syncedSeqs.get(owner)
    if (seen === undefined) {
      seen = new Map()
      syncedSeqs.set(owner, seen)
    }
    seen.set(seq, stamp)
  }
  /**
   * 上一次权威读数说盘面上有几行；`null` 表示这个 bridge 还没读过。
   *
   * `syncedSeqs` 只说"上次读数以来我们写过什么"，而盘面随时会被另一个会话、另一代
   * bridge、或 backend 的 backup-and-skip 改动。`facts.size` 是 O(1) 的权威行数，
   * 拿它和这个数对一次就知道内存表还作不作数：不等就整表重读（见 `rescanFacts`）。
   * 宁可多扫一遍，也不能让一张过期的内存表替"这条已经入库了"作证——那正是静默丢行的
   * 入口。
   */
  let storedRows = null
  /**
   * 库里每个 key 现在归谁、每条事实现在落在哪个 key：`key -> 身份`、`身份 -> key`。
   *
   * 两张表都只在探测时随整表扫描一起建立（与水位同源，一次扫、不是每条一次读：两万行
   * 冷启动时逐条 `get` 会把增量写入摊回全表读），此后每次 put 顺手更新。
   *
   * 有了它，撞键判定不必猜：key 已被**另一条**事实占着时绝不覆盖（旧编码把 `a:b` 与
   * `a-b` 折成同一个 key，覆盖等于让其中一条事实从库里消失），新行换带后缀的 key 落盘；
   * 而真正的覆盖只发生在身份相同、内容换代时——那时覆盖的正是这条事实自己那一行，
   * 哪怕它挂在旧编码的 key 上（`身份 -> key` 就是为这件事记的：另起一行会让同一条事实
   * 落成两行，画像与查询都会重复计数）。
   *
   * 换代（attach / close）时清空：这两张表描述的是那个已经断掉的库。
   */
  let occupied = new Map()
  let placed = new Map()
  /**
   * 撞键时的备用 key：`<base>__dup2`、`<base>__dup3`……全被占了才放弃。
   *
   * 后缀只用 `[A-Za-z0-9_]`，落盘仍然满足 `per-record` 的 `[A-Za-z0-9_-]+`；挑的是库里
   * 没人用的那个 key，所以后缀行不会顶掉任何既有行。
   *
   * @param {string} base - 本来要用的 key。
   * @returns {string|null} 空着的 key；一个都找不到时 null。
   */
  const freeKey = (base) => {
    for (let n = 2; n < 1000; n += 1) {
      const candidate = `${base}__dup${n}`
      if (!occupied.has(candidate)) return candidate
    }
    return null
  }
  /**
   * 水位核查的账：核过几次连续性、跳过多少行、重写多少行、在其中查出几个空洞。
   *
   * 空洞是"本该在库里、却被水位盖过去"的行数——静默丢行的计量单位，正常库里
   * 恒为 0，查出来一次就补写一次并记一次日志。稀疏的 seq 不是空洞：空洞只算
   * 这一批自己带来、库里却没有的 seq。
   *
   * `rewritten` 是另一本账：库里**有**这一行，但它的口径或内容与这一次折叠出的结论
   * 不符，于是被新结论覆盖掉的行数。幂等重放恒为 0；重放重新归类、换代之后这个数
   * 就是"旧结论被换掉了几行"，`written` 里也含这些行。
   */
  const watermark = { probes: 0, skipped: 0, rewritten: 0, holes: 0 }
  /**
   * 权威重读的账：查出几次内存表与盘面不一致、那几次各扫了多少行、其中多少行是内存表
   * 不知道的（另一个会话或另一代写进来的，收进水位）、多少行是内存表以为在而盘面上
   * 已经没有的（丢了，这一批要补写或直接忘掉）。
   *
   * `resyncs` 只数"行数对不上"触发的那几次重读：进程里某个属主头一次写的那次核查不算
   * 不一致——那时内存表本来就是空的，整表都是新的（见 `rescanFacts` 的 `counted`）。
   */
  const audit = { resyncs: 0, scanned: 0, adopted: 0, dropped: 0 }
  /**
   * 权威重读：把 facts 整表看一遍，按属主重建判重证据。
   *
   * 重建而不是增补——盘面是权威读数，内存表里那些盘面上已经没有的行必须忘掉，否则它们
   * 会被永久当成"已入库"而跳过。会留下这种"只活在内存里的水位"的路径不止一条：另一个
   * 会话或另一代 bridge 删行/覆盖行、backend 在 open 时把坏记录挪去 `.bak.*`、一次写在
   * 半路被杀。顺手把撞键的两张表也在同一次扫描里建起来（一次扫，不是每条一次读）。
   *
   * @param {object} table - facts 表句柄。
   * @param {number} token - 调用方的代际：换代之后旧记录还是那条记录，但证据归新库。
   * @param {boolean} [counted] - 是否把与内存表的差记进 `audit`（只有"行数对不上"才算差）。
   * @returns {{rows: number, present: Map<string, Set<number>>, storedRowsOf: Map<string, Map<number, object>>,
   *   adopted: number, dropped: number}} 盘面行数、每个属主在库里的 seq、那些 seq 对应的行本身、
   *   以及两个方向的差。
   */
  const rescanFacts = (table, token, counted = false) => {
    // 重建之前先留一份内存表：差要相对"重读之前我们以为什么在库里"算。
    const before = counted
      ? new Map([...syncedSeqs].map(([owner, seen]) => [owner, new Set(seen.keys())]))
      : null
    const present = new Map()
    const holders = new Map()
    const placements = new Map()
    // 盘面每一行本身也留一份引用：「丢字段记账」要拿库里的那一行与这一次的结论逐字段比
    // （见 `accountDrift`），而权威重读本来就把整表读进来了，只留引用、不复制。
    const storedRowsOf = new Map()
    let rows = 0
    syncedSeqs.clear()
    for (const [key, fact] of table.entries()) {
      rows += 1
      const identity = factIdentity(fact)
      holders.set(key, identity)
      placements.set(identity, key)
      if (!isSeq(fact.seq)) continue
      let seen = present.get(fact.sessionId)
      if (seen === undefined) {
        seen = new Set()
        present.set(fact.sessionId, seen)
      }
      seen.add(fact.seq)
      let rowsOf = storedRowsOf.get(fact.sessionId)
      if (rowsOf === undefined) {
        rowsOf = new Map()
        storedRowsOf.set(fact.sessionId, rowsOf)
      }
      rowsOf.set(fact.seq, fact)
      // 证据按盘面那一行的内容算：这一次折叠出的结论与它相符才算"不必再写"。
      if (token === generation) markSynced(fact.sessionId, fact.seq, factStamp(fact))
    }
    occupied = holders
    placed = placements
    let adopted = 0
    let dropped = 0
    if (before !== null) {
      for (const [owner, memory] of before) {
        const disk = present.get(owner)
        if (disk === undefined) {
          // 这个属主在盘面上已经一行都不剩：内存里的每一条都是过期的。
          dropped += memory.size
          continue
        }
        for (const seq of memory) if (!disk.has(seq)) dropped += 1
        for (const seq of disk) if (!memory.has(seq)) adopted += 1
      }
      for (const [owner, disk] of present) {
        if (before.has(owner)) continue
        adopted += disk.size
      }
    }
    return { rows, present, storedRowsOf, adopted, dropped }
  }

  /**
   * 「丢字段记账」：重写的那些行里，库里的行与这一次的结论差在哪儿。
   *
   * `watermark.rewritten` 只回答"覆盖了几行"，回答不了"为什么"。`rows` 是不一致的行数
   * （一条都不差就不会重写），`fields` 是字段路径 → 次数：值不一样、这一次有而库里没有
   * （上一次写入丢了字段）、库里多出来的键。与水位同源：只有核查读到库里那一行时才算得
   * 出来，计数在本 bridge 的生命周期内累计。
   */
  const drift = { rows: 0, fields: new Map() }
  /**
   * 库里的行与这一次的结论不一致时，把差在哪几个字段记到账上，而不是只记一句"重写了一行"。
   *
   * 指纹只回答"不一样"，回答不了"哪儿不一样"；而查台账的人要的正是后者：是这次重放换了
   * 归类（`category` / `fields.…`），还是盘上那一行被戳改过（`summary`），还是上一次写入
   * 的字段根本没落盘（这一次有、库里没有——丢字段）。所以重写前把路径点名、记数，并留一
   * 条 warning：覆盖已经把行修好，但"库里的行曾经与结论不同"这件事不该只留在内存里。
   *
   * @param {string} owner - 事实所属会话。
   * @param {number} seq - 记录序号。
   * @param {object} intent - 这一次要写的 value。
   * @param {object} stored - 库里现在那一行。
   * @returns {boolean} 是否记了一笔（两边完全一致时为 false）。
   */
  const accountDrift = (owner, seq, intent, stored) => {
    const { changed, missing, extra } = fieldDrift(intent, stored)
    if (changed.length === 0 && missing.length === 0 && extra.length === 0) return false
    drift.rows += 1
    for (const path of [...changed, ...missing, ...extra]) {
      drift.fields.set(path, (drift.fields.get(path) ?? 0) + 1)
    }
    logger?.warn(
      'life-ledger: the stored fact of session "%s" seq %d disagrees with the folded record (%s); '
        + 'the row is rewritten from the current conclusion',
      owner, seq,
      [
        ...changed.map(path => `${path} (different)`),
        ...missing.map(path => `${path} (absent from the stored row)`),
        ...extra.map(path => `${path} (only in the stored row)`),
      ].join(', '),
    )
    return true
  }

  const unavailableReason = () => {
    if (status === 'disabled') return 'Config 里 memory 关闭了跨会话累计'
    if (status === 'closed') {
      const detail = error === null ? '本会话的连接已释放' : error
      return `跨会话记忆已关闭（${detail}）；本会话仍照常记账，重新开启台账或重启插件后会重新打开`
    }
    if (status === 'failed') return `跨会话记忆打开失败（${error ?? '未知原因'}）`
    if (status === 'idle' || status === 'opening') return '本 profile 未挂载 storageDomain（dsh-storage-domain），跨会话累计不可用'
    return '跨会话记忆不可用'
  }

  /**
   * 把一次读写失败归位到状态机上。
   *
   * 连接关闭后本地句柄没有任何用处：清掉它，后续读取走"不可用"分支，而不是
   * 继续拿着死引用报 ready。其它失败保留原因，同样不再谎报 ready。
   *
   * @param {unknown} cause - 底层抛出的错误。
   * @returns {boolean} 是否属于"连接已关闭"。
   */
  const degrade = (cause) => {
    const owned = ownsDomain
    const closed = isClosedCause(cause)
    if (closed) {
      domain = null
      ownsDomain = false
      openPromise = null
      // 连接没了，这一代就算开完过也不再可读（`domain` 已经是 null，这里让"开完"
      // 这件事跟着一起作废，别留一个只有读门才看得见的旧值）。
      settledGeneration = -1
      status = 'closed'
      error = owned
        ? '本插件持有的跨会话库已关闭'
        : '共享的跨会话库已被打开它的插件关闭'
    } else {
      status = 'failed'
      error = describeError(cause)
    }
    return closed
  }

  /**
   * 把上一代还握着的连接接到关闭权移交链上，并同步把它从这一代的状态里搬走。
   *
   * `attach` 换代时调用：返回的链是这一代 `open` 之前必须等的东西（队列排空 → 关旧柄），
   * 关它的活从此归这一代。搬走而不是留着，是因为留着的那条路上有两件事同时坏掉：
   * `open()` 撞 already-open 把同一个柄取回，而共享分支把它记成 borrowed，于是没人关它；
   * 而上一代的 `close()` 在排空之后看见换代就返回了，它也不认这个柄。
   *
   * 只接自己开的柄：借来的连接归打开它的挂载关，这里不动它。
   *
   * @returns {Promise<void>|null} 这一代 `open` 之前要等的移交链；没有要等的就 null
   *   （没有窗口时 `open` 仍是同步发出去的，挂载的行为不因为多了移交而变慢一拍）。
   */
  const handOver = () => {
    const out = domain
    const owned = ownsDomain
    domain = null
    ownsDomain = false
    if (out === null || owned !== true) return retirePending > 0 ? retireChain : null
    retiredHandles.add(out)
    if (retiring === null) retiring = out
    retirePending += 1
    // 要等的是**这一刻**排着的这一批：它们手里的正是这个柄（见 `ready` 的 `at`），落地
    // 之后才轮到这个柄关门。等活着的 `queue` 会连换代之后才排上来的写入一起等——那批
    // 等的是这一次 open，而 open 等的正是这条链，两下对死。
    const drained = queue
    retireChain = retireChain.then(async () => {
      try {
        // 窗口期里排上队的写入还拿这个柄写：先等这批落地再关，不然在飞的那批既没进库、
        // 又被新一轮判成过时。
        try {
          await drained
        } catch {
          // 队列不抛（每次接链都吞掉了失败）；真抛了也只是这一批没落地，下面照关。
        }
        if (retiring === out) retiring = null
        try {
          await out.close()
        } catch (cause) {
          logger?.warn('life-ledger: closing the handed-over memory domain failed: %s', describeError(cause))
        }
      } finally {
        retirePending -= 1
      }
    })
    return retireChain
  }

  /** 等 domain 打开（或确认不可用）。 */
  /**
   * 取一条可以用的连接。
   *
   * @param {number} at - 这次调用**排进队列那一刻**的代际号。缺省是"现在这一代"。
   * @returns {Promise<object|null>} 连接；不可用时 null。
   */
  const ready = (at = generation) => {
    // 换代窗口里的旧柄：只有排在换代**之前**的那批还在用它。它们手里的正是那条旧连接，
    // 而移交链要等的就是这条队列——让它们去等 `openPromise` 就是死等（那次 open 正等着
    // 交接链，交接链正等着这条队列）。
    // 换代之后才排上来的写入属于新的一代：它等的是这一次 open，落的是新库。旧柄这会
    // 正在被关，往里写就是把这一代的账记到上一个库上。
    if (retiring !== null && at !== generation) return Promise.resolve(retiring)
    if (openPromise !== null) return openPromise
    return Promise.resolve(null)
  }

  /**
   * 读门：现在这一代能不能读，读到的是哪一代。
   *
   * 两个条件缺一不可：
   *
   * - `status` 必须是 `ready`——`opening` 期间 `domain` 还可能是上一代那个 handle，
   *   `failed` / `closed` 之后拿到的 handle 也不再代表当前连接；
   * - 这一代必须开完（`settledGeneration === generation`）——`status` 比首次提炼早一步
   *   变成 `ready`，那一小段窗口里读到的是上一代留下的画像行。
   *
   * 判据是代际号而不是域对象本身：换代即失效，不靠每条清场路径都记得把缓存置空。
   * 写路径刻意不走这里：`failed` 的库仍要接住下一次写入（那是它恢复的唯一途径），
   * 它只认 handle 的归属（见 `writeRecords`）。
   *
   * @returns {number|null} 这一代的代际号；不可读时 null。
   */
  const readToken = () => (domain !== null && status === 'ready' && settledGeneration === generation
    ? generation
    : null)

  /** 现口径版本：画像快照与版本行都按它取号（定义在 `activeVersion()`，只此一处）。 */
  const currentVersion = () => activeVersion(config)

  /** facts 表里的全部事实（重算画像用）。 */
  const factsOf = (handle) => {
    const values = []
    for (const [, fact] of handle.table(TABLE_FACTS).entries()) values.push(fact)
    return values
  }

  /**
   * 用全部 facts 重新提炼画像并落盘，顺带盖上这次的口径印章。
   *
   * 印章是读侧唯一的比对依据（`profileSnapshot`）：版本号只盖得住"换代"这一种变化，
   * 同一版本号下改关键词/分类/分类法，只有指纹看得出来。
   */
  const refreshProfile = async (handle) => {
    const profile = { ...deriveProfile(factsOf(handle), config, clock()), ...profileEvidence(config) }
    PROFILE_SCHEMA.parse(profile)
    await handle.table(TABLE_PROFILE).put(PROFILE_KEY, profile)
    // 新写的这份才是现在的结论，上一次的旧口径回退结论立刻作废。
    staleCache = null
    return profile
  }

  /**
   * 整批事实的内容指纹：条数之外的"内容变没变"。
   *
   * 回退缓存原先只凭条数判断事实有没有动过。条数不变而内容变了是能发生的：另一个会话
   * 把同一个 seq 的新结论覆盖写回、盘上那一行被戳改、或者补回缺行之后条数恰好又对齐。
   * 这三种时候存量快照的 `updatedAt` 与条数都不动，只比条数就会把上一次的回退结论当成
   * 这一次的念出去。
   *
   * 每行先取 `factStamp()`（整 value 的 sha256），把这一批指纹**排序后**再哈希一次：
   * 指纹与行的物理顺序无关，同一批内容只有一个指纹，重排、分页、重复读都不影响它。
   * 代价是扫一遍 facts——与它守的那次重算同源同量；旧口径快照是过渡状态，写侧下一次
   * `refreshProfile` 落到现口径之后就不再走这条路。
   *
   * @param {readonly object[]} facts - `factsOf()` 读出来的全部事实。
   * @returns {string} 16 位小写十六进制指纹。
   */
  const factsFingerprint = (facts) => createHash('sha256')
    .update(facts.map(fact => factStamp(fact)).sort().join(','))
    .digest('hex')
    .slice(0, 16)

  /**
   * 旧口径快照的回退：不信任存量结论，按当前口径重算并显式标注。
   *
   * 读侧原先直接返回 `profile/current`，于是换代之后（库里的快照记 v1.0.0、代码已是
   * v1.3.0）注入段和工具仍然把旧口径下的结论按现口径的口气念出来，模型无从知道这些
   * 数字不是当前规则算的。这里分两步：
   *
   * - **回退**：拿 facts 重算一份。重算用的是现在的代码，结论因此是"按现有事实、当前
   *   规则"的结论，而不是旧快照里那套可能已经变过的判定。
   * - **标注**：结果带上 `stale`、`staleFrameworkVersion`（快照记的旧口径）、
   *   `expectedFrameworkVersion`（现口径）与 `staleReasons`（哪一项口径变了），由
   *   `profileLines()` 念进提示词与工具结果。
   *
   * 重算不出来（表读不了）时退回默认结论——一份空的画像比一份冒充当前口径的旧画像安全。
   * 回退只读盘、不回写：写侧 `refreshProfile` 才是画像唯一的作者，读侧顺手改写会让
   * 两处口径打架。
   *
   * 时间戳透传存量快照的 `updatedAt`：这一份结论是"按现有事实、当前规则"重算的，但它
   * 据以成立的数据是快照落盘那一刻的，不是这一刻的。写成 `now` 等于宣称数据刚变过，而
   * `updatedAt` 在别处正是"结论据以成立的数据什么时候变的"（见 profile.js 的
   * `stampOf`），按戳算天数、按戳排序的读法都会跟着错。
   *
   * @param {object} handle - 打开的 domain。
   * @param {object} stored - 存量快照（`profile/current`）。
   * @param {string} expected - 现口径版本。
   * @param {object} cfg - 调用方这一次取到的那份配置快照（见 `snapshotOf`）：重算的每一步都
   *   吃它，不再逐处读活配置，否则一次读里会拼进两代口径。
   * @param {string[]} [reasons] - 印章与现口径差在哪几项（`profileCaliberDrift()`）；
   *   按版本号判出来的旧快照给 `['version']`，没有分项可比的给 `[LEGACY_STAMP_REASON]`
   *   ——`profileCaliberDrift()` 在这里只可能返回数组（不可比那条已由调用方补上退路），
   *   哨兵值不参与四项比。
   * @param {number} token - 读门放行的那一代（见 `readToken`）：缓存只在这一代里有效。
   * @returns {object} 重算后的画像，带旧口径标记。
   */
  const staleProfile = (handle, stored, expected, cfg, reasons = [], token) => {
    // 时钟只取一次：键与重算必须吃同一个 `now`，否则跨日那一下会出现"键按今天算、
    // 结论按昨天出"。
    const now = clock()
    // 口径与日序号的取法与 `deriveProfile` 内部完全同一份（`caliberOf` / `dayIndexOf`）。
    const caliber = caliberOf(cfg)
    const day = dayIndexOf(now)
    // 事实先读一遍：键要的指纹与重算要的输入是同一份，扫一次够两处用。读不出来就按空
    // 表算——重算反正也只会退回默认结论（见下面的 catch）。
    let facts
    try {
      facts = factsOf(handle)
    } catch (cause) {
      logger?.warn('life-ledger: recomputing the stale memory profile failed: %s', describeError(cause))
      facts = []
    }
    // 键要带齐重算的每一个输入，缺一个就会把上一次的结论念成这一次的：
    // 存量快照的身份（口径版本 + updatedAt + 条数）、现口径版本（热改时标注必须立刻
    // 跟上）、事实整表的内容指纹（条数不变而内容变了：另一个会话覆盖同一个 seq、盘上
    // 那一行被戳改、补回缺行后条数又对齐）、口径值（`weight.targetDelta` 跟 `targetKg`，
    // `release.limitDays` 跟 `windowDays`）、自然日序号（`release.holdDays` 是 `now`
    // 的函数）。快照本身没变时，后三项是唯一能说明"结论该重算了"的东西。
    const key = [
      String(stored.frameworkVersion),
      // 快照自己带的印章与现口径的指纹都要进键：热改关键词/分类法时版本号一个字符都没动，
      // 只比版本号会把上一次算的结论念成本次口径的。
      String(stored.frameworkHash ?? ''),
      caliberFingerprint(cfg),
      expected,
      String(stored.updatedAt),
      String(stored.counts?.facts ?? ''),
      factsFingerprint(facts),
      String(caliber.targetKg),
      String(caliber.windowDays),
      String(day),
      reasons.join(','),
    ].join('|')
    if (staleCache !== null && staleCache.generation === token && staleCache.key === key) {
      return staleCache.profile
    }
    let base
    try {
      base = deriveProfile(facts, cfg, now, { updatedAt: stored.updatedAt })
    } catch (cause) {
      logger?.warn('life-ledger: recomputing the stale memory profile failed: %s', describeError(cause))
      base = deriveProfile([], cfg, now, { updatedAt: stored.updatedAt })
    }
    // 结论来自存量记录，版本号就说这些记录是按哪一代归类的；没有记录时退回快照记的
    // 那个版本，至少不让标记本身落空。
    const stamped = typeof base.frameworkVersion === 'string' && base.frameworkVersion !== ''
      ? base.frameworkVersion
      : typeof stored.frameworkVersion === 'string' && stored.frameworkVersion !== ''
        ? stored.frameworkVersion
        : expected
    const profile = {
      ...base,
      // 重算这一份确实是按现口径出的，所以它带现口径的印章；`stale` 说的不是"这份结论
      // 不可信"，而是"盘上那份快照不是按现口径出的"（见 `profileLines()` 的尾句）。
      ...profileEvidence(cfg),
      frameworkVersion: stamped,
      stale: true,
      staleFrameworkVersion: typeof stored.frameworkVersion === 'string' ? stored.frameworkVersion : null,
      expectedFrameworkVersion: expected,
      staleReasons: [...reasons],
    }
    staleCache = { generation: token, key, profile }
    return profile
  }

  /**
   * 两份释放支结论是否相同。
   *
   * 相同就说明"时钟往前走了，但这一支的结论没变"，调用方可以把存量快照原样返回
   * （同一个对象引用），不必每渲染一次就复制一份。
   *
   * @param {unknown} left - 一份释放支。
   * @param {unknown} right - 另一份。
   * @returns {boolean} 五个字段都 `Object.is` 相等。
   */
  const sameRelease = (left, right) => {
    if (left === right) return true
    if (typeof left !== 'object' || left === null) return false
    if (typeof right !== 'object' || right === null) return false
    return RELEASE_KEYS.every(field => Object.is(left[field], right[field]))
  }

  /**
   * 现口径快照的读侧刷新：按时钟重算释放支，只重算、不回写。
   *
   * 五支里只有 `release.holdDays` 是 `now` 的函数（其余是记录与口径的函数），所以
   * 数据没变、口径没变时，跨了自然日要动的也只有它。写侧仍然是画像唯一的作者：
   * 这里算出来的结论只在这一次读里生效，下一次写入会把它覆盖成新的提炼结果。
   *
   * 重算不出来（表读不了）时退回存量那一支——一份没跟上的天数，好过让整次读失败。
   *
   * @param {object} handle - 打开的 domain。
   * @param {object} stored - 存量快照（`profile/current`）。
   * @param {number} token - 读门放行的那一代（见 `readToken`）：缓存只在这一代里有效。
   * @returns {object} 快照本身（结论没变）或替换了 `release` 的新画像。
   */
  const clockedRelease = (handle, stored, token) => {
    // 时钟只取一次：键与重算必须吃同一个 `now`。
    const now = clock()
    const day = String(dayIndexOf(now))
    // 键取整份快照的定序 JSON，而不是手挑的几个字段：缓存里存的就是这一整份（`{...stored,
    // release}`），漏掉任何一个会让它变的字段，就会把上一次的结论当成这一次的。手挑字段漏
    // 过一次：同一毫秒里重放改归类，`updatedAt` 与 `counts.facts` 都没动，只有改写后那一支
    // 变了，缓存照旧命中，读出来的还是旧画像。
    //
    // 快照没变、事实整表变了同样会误命中：另一个会话覆盖同一个 seq、盘上那一行被戳改、
    // 补回缺行之后条数恰好又对齐——`stored` 一个字节都没动，而 `deriveRelease` 的输入已经
    // 换了，缓存照旧命中，读出来的还是按旧事实算的天数。所以事实整表的内容指纹也是键的
    // 一部分（与 `staleProfile` 同一个理由、同一个指纹）：条数、最大 seq 这类便宜的摘要
    // 都能被"覆盖同一个 seq"骗过，只有内容指纹不会。
    //
    // 命中判定先比便宜的那两位（快照 + 日序号），对上了才去读 facts 算指纹——这一批读出来
    // 本来就要喂给 `deriveRelease`（见下面 `facts ?? factsOf(handle)`），一次读两处用，
    // 指纹只是多一遍哈希，不多一次扫表。代际在两位之前：条目属于另一代时连快照都不必比。
    const storedKey = stableJson(stored)
    let facts = null
    if (releaseCache !== null && releaseCache.generation === token
      && releaseCache.storedKey === storedKey && releaseCache.day === day) {
      try {
        facts = factsOf(handle)
      } catch (cause) {
        logger?.warn('life-ledger: reading the stored fact rows failed: %s', describeError(cause))
        facts = null
      }
      if (facts !== null && releaseCache.facts === factsFingerprint(facts)) return releaseCache.profile
    }
    let release
    try {
      // 命中判定已经读过这一批事实，就不再读第二遍。
      facts = facts ?? factsOf(handle)
      release = deriveRelease(facts, stored.release?.limitDays ?? null, now)
    } catch (cause) {
      logger?.warn('life-ledger: recomputing the release branch failed: %s', describeError(cause))
      release = stored.release
      // 事实读不出来就没有指纹可比：这一份不能进缓存替下一次读作证。
      facts = null
    }
    const profile = sameRelease(release, stored.release) ? stored : { ...stored, release }
    releaseCache = {
      generation: token,
      storedKey,
      day,
      facts: facts === null ? null : factsFingerprint(facts),
      profile,
    }
    return profile
  }

  /**
   * 一批记录落盘：只写新增 seq，画像由队列里最后一个 sync 刷新。
   *
   * 一条记录过不了 schema（或算不出 key）只跳过它自己：同一批里后面的记录照写，
   * 被拒条数记在 `refused` 上并留一条 warning——一条坏记录不该扣下整批好记录。
   *
   * @param {string} sessionId - 调用方会话 id（没有 `ownerOf` 时记录就属于它）。
   * @param {readonly object[]} records - 投影里的全部记录。
   * @param {object} meta - `frameworkVersion`、`ownerOf`。
   * @returns {Promise<{written: number, refused?: number, aborted?: boolean}|null>}
   *   本次写入条数；有记录被 schema 拒收时多一个 `refused`（被拒条数）；写到一半
   *   失败时多一个 `aborted`（`written` 是已经落地的条数）；库不可用时 null。
   */
  /**
   * 模型抽取：默认关（`extractMode === 'keyword'`），关着时这里连抽取器都不建。
   *
   * 开启且配了 `classifyModel`、并且调用方注入了 `complete` 才真正问模型；三种落空
   * （超时 / 抛错 / 回包过不了 `validateExtraction`）都回落到关键词那一份，不抛错、
   * 不丢记录。抽取结果按 `(属主会话, seq)` 缓存，同一事件重复写入只问一次模型。
   */
  const extractionCache = createExtractionCache({ clock, logger })
  /** 已报过抽取失败的会话：同一会话只报第一条，免得上游一断就把日志逐条刷满。 */
  const extractionFailureLogged = new Set()
  /** 当前的抽取器；`extractorKey` 是造它时的 (模型, 预算)，两项一变就重造（memo 跟着换代）。 */
  let extractor = null
  let extractorKey = ''
  /** 现在该不该问模型：`{model, timeoutMs}` 或 `null`（= 一次都不问）。 */
  const extractionNow = () => {
    if (typeof complete !== 'function') return null
    return extractionOptionsOf(snapshotOf(config))
  }
  /** 按当前模型与预算取（必要时重造）抽取器。 */
  const extractorFor = options => {
    const key = `${options.model}|${options.timeoutMs}`
    if (extractor === null || extractorKey !== key) {
      extractor = createExtractor(complete, { model: options.model, timeoutMs: options.timeoutMs })
      extractorKey = key
    }
    return extractor
  }
  /**
   * 一条记录过模型抽取：关着就是原记录，开着就是"先查缓存、未命中才问模型"那一份。
   *
   * 只在 `writeRecords` 判重之后、真要写的记录上调用，所以一轮里只有新记录会走到
   * 这里；同一事件重放命中缓存，模型不会再被问第二次。
   */
  const withModelExtraction = async (owner, record) => {
    const options = extractionNow()
    if (options === null || !isSeq(record.seq)) return record
    const cached = extractionCache.get(owner, record.seq)
    if (cached !== null) return applyExtraction(record, cached.extraction)
    const outcome = await extractorFor(options).extract(record.summary)
    if (outcome.ok !== true) {
      // 超时/报错/回包不合法：保留关键词那一份，一个字都不改，也不把错误抛出去。
      // 日志用 info：模型档落空是用户能感知的行为变化（分类退回关键词），debug 看不见。
      // 同一会话只报第一条，文案带上具体原因（timeout / error:… / invalid:…）。
      if (!extractionFailureLogged.has(owner)) {
        extractionFailureLogged.add(owner)
        logger?.info?.(
          'life-ledger: model extraction fell back to the keyword result for session "%s" seq %s (%s)',
          owner, String(record.seq), outcome.reason ?? 'unknown',
        )
      }
      return record
    }
    await extractionCache.set(owner, record.seq, outcome.extraction)
    return applyExtraction(record, outcome.extraction)
  }
  const writeRecords = async (sessionId, records, meta, at = generation) => {
    const handle = await ready(at)
    if (handle === null) {
      // 空 handle 不是"写完了"：这批记录库里没有，别的会话就永远读不到，而调用方
      // 分不清这两件事。所以喊一声——同一次断连只喊一次（见 `unavailableWarned`），
      // 原因由 `unavailableReason()` 给出。
      if (unavailableWarned !== true) {
        unavailableWarned = true
        logger?.warn(
          'life-ledger: %d record(s) of session "%s" were not stored: %s',
          records.length, sessionId, unavailableReason(),
        )
      }
      return null
    }
    // 这批写的是哪一代的库：本函数跨多个 await，期间 `close()` 可以跑完（`attach` 也
    // 可能换了一代），之后记的水位与回填的 status 都属于那个已经结束的连接。
    //
    // 注意这里**不**因为代际变了就放弃这一批：handle 是取它那一刻那一代的活连接，行写
    // 进去仍然落在它该落的库里（`close()` 与重挂载的用例都钉着这一条）。换代只收走
    // 记账的资格（`markIfCurrent`）与回填 status 的资格——那两样属于一个已经结束的连接。
    const token = generation
    /**
     * 只有这一代还在，水位才有资格凭这次 put 长一条。
     *
     * 判重证据（口径 + 内容指纹）原样往下传：换代之后旧记录还是那条记录，变的是它
     * 归哪一代口径、内容是什么，这两样都得跟着一起记（见 `markSynced`）。
     */
    const markIfCurrent = (owner, seq, stamp) => {
      if (token === generation) markSynced(owner, seq, stamp)
    }
    // 两个数都在 try 外面：失败路径也要把它们带出去（见 catch 里的返回值）。
    let written = 0
    let refused = 0
    // 这一批真正 `put` 成功的行：远端只发"落地了的"那些，顺序与本批写序一致。
    const landed = []
    // 远端只发一次：成功路径在"落地集合已确定"之后发起，中止路径兜底补发已经落地的行
    // （它们确实在库里）；两条路只发一次，不重复。
    let remoteDispatched = false
    const dispatchRemote = () => {
      if (remoteDispatched === true) return
      remoteDispatched = true
      // 未配置 / enabled=false：一次都不调，也不报错。客户端按当前配置惰性解析，
      // 会话中途开启远端也在这句之后生效（不冻结在挂载那一刻）。
      if (landed.length === 0) return
      const client = remoteClientNow()
      if (client === null || client === undefined || client.enabled !== true) return
      const batch = landed.slice()
      // fire-and-forget：不 await、不进写队列、不改变本函数的返回值；失败只记日志（远端
      // 自己的补发队列与计数在 `client` 内部维护），不进写结果、不回流本地。
      ;(async () => {
        let failed = 0
        let lastStatus = ''
        for (const fact of batch) {
          try {
            const result = await client.send(fact)
            const outcome = result?.status
            if (outcome !== 'ok') {
              failed += 1
              lastStatus = typeof outcome === 'string' && outcome !== '' ? outcome : 'unreachable'
            }
          } catch (cause) {
            failed += 1
            lastStatus = 'unreachable'
            logger?.debug?.('life-ledger: forwarding a fact to the remote store threw: %s', describeError(cause))
          }
        }
        if (failed > 0) {
          logger?.warn(
            'life-ledger: forwarding %d of %d fact(s) to the remote store did not succeed (last status: %s); '
              + 'the local store is unaffected and the remote keeps its own retry queue',
            failed, batch.length, lastStatus,
          )
        }
      })()
    }
    try {
      const facts = handle.table(TABLE_FACTS)
      const frameworkVersion = meta.frameworkVersion ?? config?.frameworkVersion ?? FRAMEWORK_VERSION
      // 没有属主规则时，记录就属于调用方这个会话。
      const ownerOf = typeof meta.ownerOf === 'function' ? meta.ownerOf : () => sessionId
      // 按属主分组：水位是每个属主各一条线，fork 继承来的记录算父会话那条线。
      const byOwner = new Map()
      for (const record of records) {
        // 猜一个属主就是把同一条事实写成两行，宁可这条不写。
        const owner = ownerOf(record)
        if (typeof owner !== 'string' || owner === '') continue
        let bucket = byOwner.get(owner)
        if (bucket === undefined) {
          bucket = { records: [], min: Number.POSITIVE_INFINITY, max: -1 }
          byOwner.set(owner, bucket)
        }
        bucket.records.push(record)
        const seq = record.seq
        if (isSeq(seq)) {
          if (seq > bucket.max) bucket.max = seq
          if (seq < bucket.min) bucket.min = seq
        }
      }
      // 按 seq 升序写：水位是"区段"语义，输入的先后不该改变结论。
      for (const bucket of byOwner.values()) {
        bucket.records.sort((left, right) => left.seq - right.seq)
      }
      // 什么时候才配谈"哪些 seq 在库里"：内存表是空的（进程刚起来、或这个属主第一次
      // 写），或者盘面在两次读数之间被动过。后者以前是看不见的——内存表一直说"这些行
      // 都在"，而盘面早被另一个会话删/改过，于是整批跳过、那几行永久留在库里之外。
      // 现在先读一次 `facts.size`（O(1) 的权威行数）：和上一次读数不等，就整表重读。
      // 只问 `get(最大 seq)` 命中是不够的——库里中间缺一行时它照样命中，整批跳过就是
      // 静默丢行（坏记录被 backup-and-skip 挪走、写入被杀在半路，都会留下这种洞）。
      const rows = typeof facts.size === 'number' ? facts.size : null
      const drifted = rows !== null && storedRows !== null && rows !== storedRows
      let scan = drifted
      if (scan !== true) {
        for (const [owner, bucket] of byOwner) {
          if (bucket.max >= 0 && !syncedSeqs.has(owner)) {
            scan = true
            break
          }
        }
      }
      /** 这次权威重读看见的盘面；没重读时为 null，"洞"就无从谈起。 */
      let present = null
      /** 同一次重读读到的那些行本身，只给「丢字段记账」用；没重读时为 null。 */
      let presentRows = null
      if (scan === true) {
        watermark.probes += 1
        const read = rescanFacts(facts, token, drifted)
        present = read.present
        presentRows = read.storedRowsOf
        storedRows = read.rows
        if (drifted) {
          audit.resyncs += 1
          audit.scanned += read.rows
          audit.adopted += read.adopted
          audit.dropped += read.dropped
          if (read.dropped > 0) {
            logger?.warn(
              'life-ledger: the stored fact rows no longer match this bridge\'s watermark '
                + '(%d row(s) in the store, %d recorded row(s) are gone, %d were never seen from here); '
                + 'the watermark was re-read from the store',
              read.rows, read.dropped, read.adopted,
            )
          } else {
            logger?.info(
              'life-ledger: the stored fact rows changed under this bridge\'s watermark '
                + '(%d row(s) in the store, %d new); the watermark was re-read from the store',
              read.rows, read.adopted,
            )
          }
        }
        // 洞只按这一批自己带来的 seq 认——批里有、盘面上没有、又比库内最大 seq 更老的，
        // 才是当初被水位盖过去、这次要补的那几行。批里根本没提的间隔（稀疏 seq）不算。
        for (const [owner, bucket] of byOwner) {
          const seen = present.get(owner)
          // 洞只能相对盘面已有的行认：冷启动时库是空的，整批都是"还没写"，不是"缺了"。
          if (seen === undefined) continue
          let storedMax = -1
          for (const seq of seen) if (seq > storedMax) storedMax = seq
          const missing = []
          for (const item of bucket.records) {
            const seq = item.seq
            if (!isSeq(seq)) continue
            if (seq < storedMax && !seen.has(seq)) missing.push(seq)
          }
          if (missing.length > 0) {
            // 「连续前缀停在哪儿」只是给人看的定位信息；判重靠上面的集合，不靠它。
            let through = bucket.min - 1
            while (through < storedMax && seen.has(through + 1)) through += 1
            watermark.holes += missing.length
            logger?.warn(
              'life-ledger: memory facts of session "%s" are missing %d row(s) starting at seq %d '
                + '(the stored line reaches seq %d, its contiguous prefix stops at %d); this write fills them',
              owner, missing.length, missing[0], storedMax, through,
            )
          }
        }
      }
      for (const [owner, bucket] of byOwner) {
        for (const record of bucket.records) {
          const seq = record.seq
          const countable = isSeq(seq)
          // 证据说的是"库里这一行按哪一代口径、以什么内容入库的"。seq 命中还不够：
          // 重放重新归类、换代换了口径，seq 不变而内容变了，那就是一条新结论。
          const keywordProof = countable ? stampOfRecord(owner, record, frameworkVersion) : null
          const stored = countable ? syncedStamp(owner, seq) : undefined
          // 证据对得上：库里就是这一行，一次都不必再问。
          if (countable && isSynced(owner, seq, keywordProof.stamp)) {
            watermark.skipped += 1
            continue
          }
          // 模型抽取（默认关）：只在真要写的这条上问一次，缓存按 (属主会话, seq) 幂等。
          const effective = await withModelExtraction(owner, record)
          // 盖过模型结论的记录要重新算证据：指纹说的是"这条事实是什么内容"。
          const proof = effective === record
            ? keywordProof
            : (countable ? stampOfRecord(owner, effective, frameworkVersion) : null)
          // 模型那一份已经在库里（上一轮写过，这一轮是重放）：同样跳过，不重写。
          if (countable && isSynced(owner, seq, proof?.stamp)) {
            watermark.skipped += 1
            continue
          }
          // value 里的 sessionId 与 key 的属主一致：读回来的每一行都说得清它是谁的。
          const value = proof?.value ?? factOf(owner, effective, frameworkVersion)
          const identity = factIdentity(value)
          // The domain validates stored records at open, not on put: writing a
          // bad value would only surface as a skipped record on the next open.
          // The key is checked in the same breath, so a record whose seq cannot
          // produce a key is that record's problem and not the store's.
          let key
          try {
            // 库里已经有这条事实（同一份 sessionId + seq，可能挂在旧编码的 key 上）就
            // 覆盖它自己那一行；没有才按新编码算 key。
            key = placed.get(identity) ?? factKey(owner, seq)
            FACT_SCHEMA.parse(value)
          } catch (cause) {
            // 一条记录过不了 schema、或它的 seq 算不出 key，是这条记录自己的事：跳过它、
            // 记一笔账，同一批里后面的记录照写。整批中断等于让一条坏记录扣下后面全部
            // 好记录——那些行库里就没有，别的会话再也读不到，而调用方只看到一次失败。
            refused += 1
            logger?.warn(
              'life-ledger: skipping memory record of session "%s" seq %s: %s',
              owner, String(seq), describeError(cause),
            )
            continue
          }
          // 这个 key 归**另一条**事实（旧编码残留、跨会话撞键）：`put` 会把它静默覆盖掉，
          // 那条事实就此从库里消失。所以报警，并让新行落到后缀 key 上——旧行一个字不动。
          const holder = occupied.get(key)
          if (holder !== undefined && holder !== identity) {
            const [holderSession, holderSeq] = holder.split('\u0000')
            const free = freeKey(key)
            if (free === null) {
              logger?.warn(
                'life-ledger: fact key "%s" belongs to session "%s" seq %s and no suffixed key is free; '
                  + 'session "%s" seq %d is left unwritten',
                key, holderSession, holderSeq, owner, seq,
              )
              continue
            }
            logger?.warn(
              'life-ledger: fact key "%s" already belongs to session "%s" seq %s, not session "%s" seq %d '
                + '(legacy key encoding or a cross-session collision); the new fact goes to "%s" and the stored row is left alone',
              key, holderSession, holderSeq, owner, seq, free,
            )
            key = free
          }
          await facts.put(key, value)
          written += 1
          // 这一行真的落进库里了：留给本批结束后的远端多发一份（不改写流程本身）。
          landed.push(value)
          occupied.set(key, identity)
          placed.set(identity, key)
          // 库里本来就有这个 seq、只是内容对不上：这次是覆盖旧结论，单独记一行账。
          if (stored !== undefined) {
            watermark.rewritten += 1
            // 库里有这一行、只是与这一次的结论不一致：把差在哪几个字段记成账。
            const storedRow = presentRows?.get(owner)?.get(seq)
            if (storedRow !== undefined) accountDrift(owner, seq, value, storedRow)
          }
          // put 成功就是"这条在库里"的直接证据，集合因此长一条——不必等它和上一行
          // 连续：稀疏的 seq 之间本来就没有行要补，等连续性等于永不立水位。
          if (countable) markIfCurrent(owner, seq, proof.stamp)
        }
      }
      // 这一批落地之后，盘面上有多少行就是新的权威读数：下一次核对拿它当对照。
      // 覆盖同一行不会让行数变，所以这个数说的是"盘面上有几行"，而不是"我们写了几次"。
      if (typeof facts.size === 'number') storedRows = facts.size
      // 本地落地集合已经确定：整批交给远端多发一份（fire-and-forget，不 await、失败不影响本批返回值）。
      dispatchRemote()
      await ensureVersion(handle, meta)
      profileDirty = profileDirty || written > 0
      // 画像由全部 facts 重新提炼，一次全表扫。队列后面还排着 sync 时先攒着，由最后
      // 一个一次性刷新：并发的一批写入只扫一次全表，队列走完画像照样是准的。
      if (profileDirty === true && pendingSyncs <= 1) {
        await refreshProfile(handle)
        profileDirty = false
      }
      // 这一代已经结束（close 或断连）：status 归那一代的收尾说了算，这里再写回 ready
      // 就是拿一个死连接报活。
      if (token === generation) {
        status = 'ready'
        error = null
      }
      // `refused` 只在真拒过记录时出现：没拒过的批仍是 `{ written }` 这一种形状。
      return refused > 0 ? { written, refused } : { written }
    } catch (cause) {
      const closed = degrade(cause)
      logger?.warn(
        closed
          ? 'life-ledger: cross-session memory is closed: %s'
          : 'life-ledger: writing memory failed: %s',
        describeError(cause),
      )
      // 已经 put 进库的行是真在库里的：这次失败报成"一条都没写"就是把存量说小，
      // 调用方会以为库里没有这些行。所以中止路径也带上 written（>0 才算部分成功；
      // 一条未落地时仍是 null，与"整批没进去"同义）。
      // 中止前已落地的行也补发一份到远端（仍 fire-and-forget，不改变返回值）。
      dispatchRemote()
      return written > 0 ? { written, aborted: true } : null
    }
  }

  /**
   * 同一版本号下口径被就地改过的汇报（每个版本每类变化只喊一次）。
   *
   * 每个 turn 的落盘都会走到 `ensureVersion`，而"这一版的口径与正在跑的不一样"在那之后
   * 一直成立：不复读同一条，日志才读得下去。换代（`close()`）之后重来一次——新的一代
   * 值得重新提醒。
   */
  const reportedCaliber = new Set()
  const reportCaliberDrift = (version, drift) => {
    const signature = `${version}|${drift.join(',')}`
    if (reportedCaliber.has(signature)) return
    reportedCaliber.add(signature)
    logger?.warn(
      'life-ledger: methodology version "%s" is registered with a different caliber (%s); '
        + 'the stored rows were judged under the old rules — bump frameworkVersion so the generations stay apart',
      version,
      drift.join(', '),
    )
  }

  /**
   * 旧口径行（没有判定面与分类法版本）那一代的比对结果。
   *
   * 分类与分类法在那一行里没有落盘，比不了——这件事必须说出来：沉默会被读成"口径一致"。
   * 框架正文变了照旧报 warning；没变就留一句 info，说明这一代只剩正文可比、换代之后
   * 才恢复全项比对。
   *
   * @param {string} version - 方法论版本号。
   * @param {boolean} frameworkChanged - 存量行的框架正文与现口径是否不同。
   */
  const reportLegacyRow = (version, frameworkChanged) => {
    if (frameworkChanged) {
      reportCaliberDrift(version, ['framework'])
      return
    }
    const signature = `${version}|legacy`
    if (reportedCaliber.has(signature)) return
    reportedCaliber.add(signature)
    logger?.info(
      'life-ledger: version row "%s" predates the wide caliber fingerprint; only the framework text is comparable '
        + 'until the next version bump',
      version,
    )
  }

  /**
   * 窄印章的读侧观测：这一行落盘时印章里还没有 `subtypes` / `extractor`。
   *
   * 四键行里既没有这两项的值、也没有它们的指纹，"没盖章"不等于"没变"。所以读侧不能把这种
   * 行念成 fresh（见 `caliberVerdict`）：细分表或抽数版本换代之后，旧代的结论会被念成现
   * 口径的。降级之后 stale 的理由只能落回那句"看不出是哪一项"（`LEGACY_STAMP_REASON`），
   * 究竟缺哪两键、为什么重算，由这条 warning 说清——不留这句话，读侧的行为看起来就像
   * 无缘无故地重算。
   *
   * 每个（版本, 缺项组合）只喊一次：`profileSnapshot()` 每 turn 都跑，逐次打会把日志淹掉。
   *
   * @param {{compared: {reason: string, same: boolean}[], unsealed: string[]}|null} seen -
   *   `caliberComparison()` 的返回值。
   * @param {object} stored - profile/current 那一行。
   */
  const reportedSealGap = new Set()
  const reportSealGap = (seen, stored) => {
    if (seen === null || seen.unsealed.length === 0) return
    const signature = `${String(stored?.frameworkVersion ?? '')}|${seen.unsealed.join(',')}`
    if (reportedSealGap.has(signature)) return
    reportedSealGap.add(signature)
    logger?.warn(
      'life-ledger: the stored memory profile seal is narrow (no %s); those inputs have no evidence '
        + 'in the row, so its conclusions cannot be certified against the running caliber — '
        + 'recomputing the profile and marking it stale',
      seen.unsealed.join(', '),
    )
  }

  /**
   * 版本行缺项：行里没记的那几项，比不了，就指名说出来。
   *
   * 宽指纹之后、细分与抽数版本进指纹之前那一代行，落盘时盖了正文、一级判定面、分类法版本
   * 与口径版本；`subtypes` 与 `extractorVersion` 是后来才进的指纹，行里没有。旧实现把它们
   * 退回现常量来比，比出来的"一致"不是证据——沉默会被读成口径一致。现在缺项由
   * `versionCaliberDrift()` 点名报进 `missing`，这里把**缺的是哪一项、缺在哪一代**（版本
   * 号那一行）喊成 warning；下一次换代（`bump` 版本号、写新行）即恢复全项比对。
   *
   * @param {string} version - 方法论版本号，也就是缺项的那一代。
   * @param {string[]} missing - 行里没有、因此不能拿来讲一致的项。
   */
  const reportMissingCaliber = (version, missing) => {
    const signature = `${version}|missing:${missing.join(',')}`
    if (reportedCaliber.has(signature)) return
    reportedCaliber.add(signature)
    logger?.warn(
      'life-ledger: version row "%s" does not record %s; that generation carries no evidence for %s, '
        + 'so it cannot be read as matching the running caliber — bump frameworkVersion so the generations stay apart',
      version,
      missing.join(', '),
      missing.length > 1 ? 'those parts' : 'that part',
    )
  }

  /**
   * 幂等登记当前方法论版本；已存在就不覆盖，保住首次入库时间。
   *
   * 存在与否按 value 里的 `version` 认（`versionRowOf()`），不只看新编码算出的 key：
   * 存量库里 `1.0.0` 挂在旧 key `1-0-0` 下，只查新 key 会给同一版口径再写一行副本。
   *
   * 指纹（`frameworkHash`）不参与这条判重——存量行的指纹是旧算法算出来的，同一版本号下
   * 新旧指纹必然不同；拿它当"要重写"的依据，等于每 open 一次就把每个版本行重写一遍、把
   * `createdAt` 推到当下，而那一行要回答的是"这版口径什么时候进来的"。但"版本号在"不等于
   * "口径没变"：新式行连判定面与分类法版本一起落盘，这里拿它跟正在跑的口径逐项比，对不上
   * 就把"同一版本号下口径被就地改过"喊出来（`reportCaliberDrift()`）；行里没记的那几项
   * 不参与比对，另外点名喊一次（`reportMissingCaliber()`）——缺项不是一致的证据。口径真的
   * 改了该按版本号规则 bump（AGENT.md §6），写的是新的一行，旧行不动。
   */
  const ensureVersion = async (handle, meta) => {
    const versions = handle.table(TABLE_VERSIONS)
    const version = currentVersion()
    const stored = versionRowOf(handle, version)
    if (stored !== undefined) {
      if (isSealedVersionRow(stored)) {
        const { drift, missing } = versionCaliberDrift(stored, config)
        if (drift.length > 0) reportCaliberDrift(version, drift)
        if (missing.length > 0) reportMissingCaliber(version, missing)
      } else {
        reportLegacyRow(version, stableJson(stored?.framework ?? {}) !== stableJson(caliberParts(config).framework))
      }
      return
    }
    const row = {
      version,
      ...versionEvidence(config),
      methodPath: String(meta?.methodPath ?? config?.detailDoc ?? ''),
      createdAt: clock().toISOString(),
    }
    VERSION_SCHEMA.parse(row)
    await versions.put(versionKey(version), row)
  }

  /**
   * 换代清场：上一代的判重证据、读侧缓存与"已经报过"的标记，一次全放。
   *
   * 换代有两条路，都走这里：`close()` 拆掉连接，`attach()` 换上另一个连接（开关重放、
   * 换 facility，不一定经过 close）。原先两条路各维护一份清单，`attach()` 那份漂成了
   * `close()` 的真子集——少了 `staleCache`、`profileDirty` 与两本已报集，于是：
   *
   * - **旧口径回退的结论跨代**（R18-1 遗留、D-D1）：`staleCache` 的键是存量快照的身份
   *   加口径值与自然日，**不含 domain**——它本来就是"某一代、某一批事实"的结论。今天成功
   *   打开的那条路上 `refreshProfile()` 顺手也会把它置空，所以它现在是第二道保险而非唯一
   *   一道；清单留着它，是为了让换代这件事不依赖写侧那一步顺带，也为了让清单本身完整
   *   （哪一项算"上一代的"由这一处说了算，不由两处各猜一遍）。
   * - **`profileDirty` 跨代**：它说的是"这个库上有写入还没反映进画像"。换代之后这句话
   *   不再指任何库，可它留着 `true` 会让下一次 `flush()` 去给新库白炼一份画像。
   * - **已报标记跨代**：`reportedCaliber` / `reportedSealGap` 的规矩是每一代报一次；不清
   *   就成了这一生只报一次，新的那一代再撞上同一份口径漂移或同一份窄印章缺口，一个字
   *   都不说。
   *
   * 清单只此一份：加一项就加在这里，两条路自然都吃到。再在两个调用点各写一份，迟早又会
   * 漂成子集——那正是这一条注释存在的原因（回归用例 `generation-cleanup-test` 的静态
   * 用例守着"只有一份"）。
   */
  const clearGenerationState = () => {
    // 判重证据说的是"那个库上有哪些 seq、内容如何"：上一代的"这些 seq 在库里"指着一条
    // 已经不再说话的连接，带过来就会把这些行在新库里跳过；两张映射描述的是那个断掉的库，
    // 留着就会拿旧库的占位去挑 key。
    syncedSeqs.clear()
    storedRows = null
    occupied = new Map()
    placed = new Map()
    // 有写入还没反映进画像：换代之后这句话指不上任何库，留着 true 只会让下一次 flush()
    // 给新库白炼一份画像。
    profileDirty = false
    // 两份读侧缓存算的都是"某个库上那一批事实"：键里没有 domain，快照行逐字节相同就能
    // 命中原样念出去（`staleCache` 是旧口径回退的结论，`releaseCache` 是释放支的结论）。
    staleCache = null
    releaseCache = null
    // 已报集合按代说话：新一代值得重新提醒，同一份缺口不该因为上一代喊过就沉默。
    reportedCaliber.clear()
    reportedSealGap.clear()
  }

  const bridge = {
    get status() {
      // A shared domain can be closed by the mount that owns it, and this bridge
      // gets no callback for that. Ask the facility's open table before claiming
      // ready, so a dead handle is never reported as a working store.
      if (status === 'ready' && facility !== null && domain !== null && typeof facility.get === 'function') {
        let live
        try {
          live = facility.get(DOMAIN_NAME)
        } catch (cause) {
          degrade(cause)
          return status
        }
        if (live !== domain) degrade({ code: 'closed' })
      }
      return status
    },
    get error() {
      return error
    },
    /**
     * 当前画像结论（同步）；没有就 null。
     *
     * 存量快照不是无条件的真相，读侧按四条线索判它能不能照原样念，从细到粗：
     *
     * - **分项印章**（`caliber` 的 `taxonomy` / `version` / `rules` / `subtypes` /
     *   `extractor` / `extractMode` / `classifyModel` / `framework`，写侧每次提炼都盖）：
     *   八项齐全时逐项比，能说清"变的是哪一项"（`profileCaliberMatches` 的三态：八项
     *   全同=fresh、有差或印章窄=stale、**不可比=null**）。窄印章指上一版代码写的行
     *   （没有 `subtypes` / `extractor`，或更早的没有 `extractMode` / `classifyModel`）：
     *   那些项在行里没有值、也没有指纹，所以这一份不判 fresh，按 stale 重算——细分表、
     *   抽数版本或抽取模式换代之后不把旧代结论念成现口径的（见 `caliberVerdict`），缺的
     *   键由 `reportSealGap()` 的 warning 指名。下一次写入落下八项齐的印章，这条降级自己
     *   就没了。
     * - **整枚指纹**（`frameworkHash`）：印章不可比时的第一条退路——同一版本号下改过关键词、
     *   分类、分类法或框架正文时，只有它看得出来，版本号一个字符都没动。不一致就退回重算并
     *   标注（见 `staleProfile`）。
     * - **版本号**（旧行连指纹都没有时的退路）：快照记的口径与现口径不符同样退回重算。
     * - **时钟**：口径对得上、但已经跨了自然日时，只把释放支按现在重算（见
     *   `clockedRelease`）——否则"第 N 天"会冻在写侧算它的那一天。
     *
     * 四条都不回写：写侧才是画像唯一的作者。快照没记版本（库还是空的、还没提炼过）
     * 不算不符——那没有可比的两端，照旧原样返回。
     *
     * 四条之前还有一道门（`readToken`）：不在"开完的这一代"就一份都不念，交给调用方
     * 退回本会话派生。窗口里念出去的那份结论既可能来自上一代的库，也会进下一代的缓存。
     */
    profileSnapshot() {
      // 读门：这一次读属于哪一代。不可读时连表都不碰。
      const token = readToken()
      if (token === null) return null
      // 一次读一份口径：印章、版本号与回退重算都吃这一份（`staleProfile` 拿到的就是它）。
      // 逐处读活配置时，设置页的保存落在两次读之间就会让印章按新一代比、回退按旧一代算。
      const cfg = snapshotOf(config)
      // Always read the table instead of caching the last derived value: a cached
      // snapshot would keep answering after the shared domain was closed.
      try {
        const stored = domain.table(TABLE_PROFILE).get(PROFILE_KEY) ?? null
        if (stored === null) return null
        const expected = activeVersion(cfg)
        // 分项先说话（`profileCaliberMatches`）：八项都盖了章时它能逐项说清哪一项变了，比整枚
        // 指纹多一层信息。三态各有去处——`true` 照原样念、`false` 重算并标 stale、`null`
        // 退回下面的整枚指纹与版本号；`null` 既不当 fresh 也不当 stale。
        const seen = caliberComparison(stored, cfg)
        const matches = caliberVerdict(seen)
        if (matches === true) {
          // 口径对得上不说明时钟没走：释放支仍要按现在这口钟重算。
          staleCache = null
          return clockedRelease(domain, stored, token)
        }
        if (matches === false) {
          releaseCache = null
          // `seen` 不是 null 才有 `false`。窄印章（四项全同、缺 `subtypes` / `extractor`）
          // 没有差项可报，理由只能落回那句退路；缺的是哪两键、为什么这一份不能照原样念，
          // 由 `reportSealGap()` 的 warning 说清。
          const drift = profileCaliberDrift(seen) ?? []
          reportSealGap(seen, stored)
          return staleProfile(domain, stored, expected, cfg, drift.length > 0 ? drift : [LEGACY_STAMP_REASON], token)
        }
        // 印章缺失或半截（`seen` 为 null）：只剩整枚指纹可比（同一版本号下改了关键词、分类、
        // 分类法或框架正文时，版本号这一比是对得上的，只有指纹能看出来，见 `caliberFingerprint`）。
        if (isText(stored.frameworkHash)) {
          if (stored.frameworkHash === caliberFingerprint(cfg)) {
            // 印章对得上只说明口径没变，不说明时钟没走：释放支仍要按现在这口钟重算。
            staleCache = null
            return clockedRelease(domain, stored, token)
          }
          releaseCache = null
          // 走到这里时印章没有分项可比（有分项早在上面的分项判定里判掉了），理由只能落回
          // 那句退路——哨兵在这里出现，比对链里不出现。
          return staleProfile(domain, stored, expected, cfg, profileCaliberDrift(seen) ?? [LEGACY_STAMP_REASON], token)
        }
        // 旧行没印章：只剩版本号可比（它落盘时指纹只盖了框架正文，本进程重算不出"口径
        // 一致"这件事，只能按换代判）。
        const named = typeof stored.frameworkVersion === 'string' && stored.frameworkVersion !== ''
        if (named !== true) {
          staleCache = null
          releaseCache = null
          return stored
        }
        if (stored.frameworkVersion === expected) {
          staleCache = null
          return clockedRelease(domain, stored, token)
        }
        releaseCache = null
        return staleProfile(domain, stored, expected, cfg, ['version'], token)
      } catch (cause) {
        degrade(cause)
        logger?.warn('life-ledger: reading the memory profile failed: %s', describeError(cause))
        return null
      }
    },
    /** 入库规模，给注入与工具报告用。 */
    stats() {
      const profile = bridge.profileSnapshot()
      return {
        status: bridge.status,
        error,
        facts: profile?.counts?.facts ?? 0,
        sessions: profile?.counts?.sessions ?? 0,
      }
    },
    /**
     * 跨会话 facts 的同步快照，给注入段的按类快照用。
     *
     * `readFacts` 是异步的，而注入段的 `text` 回调是同步的，所以这里走同一道读门
     * （`readToken`，ready + 本代开完才放行），直接枚举 `facts` 表返回。返回的每条
     * 记录已按当前分类表归一（`rekeyRecord`），分类表改过之后历史事实仍按现在那一档念。
     * 读不到（未 ready、域关闭、枚举抛错）时返回空数组——注入段随后按空组渲染，
     * 不把"跨会话记忆不可用"当成"全部分类都没有记录"。
     *
     * @returns {object[]} 已归一的 facts 数组；不可读时空数组。
     */
    factsSnapshot() {
      const token = readToken()
      if (token === null) return []
      const cfg = snapshotOf(config)
      const facts = []
      try {
        for (const [, fact] of domain.table(TABLE_FACTS).entries()) facts.push(fact)
      } catch (cause) {
        degrade(cause)
        logger?.warn('life-ledger: reading memory facts for the injection failed: %s', describeError(cause))
        return []
      }
      return facts.map(fact => rekeyRecord(cfg, fact))
    },
    /** 降级原因（status 不是 ready 时才有意义）。 */
    unavailableReason,
    /**
     * 水位核查的账（诊断用，这个 bridge 生命周期内累计）：核过几次连续性、跳过多少行、
     * 重写多少行、查出几个空洞。
     *
     * `holes` 不是"还没写"的行数，而是"本该在库里、却被水位盖过去"的行数：它大于 0
     * 说明库里曾经缺行，这一次写入已经把它们补上并记了日志。
     *
     * `rewritten` 是"库里有这一行、但口径或内容与这一次折叠出的结论不符，被覆盖掉"
     * 的行数：重放重新归类与换代重分类都记在这里，幂等重放恒为 0。
     *
     * @returns {{probes: number, skipped: number, rewritten: number, holes: number}} 计数。
     */
    watermarkStats() {
      return { ...watermark }
    },
    /**
     * 「丢字段记账」（诊断用，这个 bridge 生命周期内累计）。
     *
     * `rows` 是"库里的行与这一次的折叠结论不一致"的行数——也就是被覆盖的那些行：一条都
     * 不差就不会重写。`fields` 是字段路径 → 次数，三种口径分开读：
     *
     * - 值不一样（`category`、`fields.valueKg`）：重放换了归类，或盘上那一行被改过；
     * - 这一次有、库里没有（丢字段）：上一次写入没落下这个字段（后端丢掉、写入被杀在
     *   半路），这一次补上；
     * - 库里有、这一次没有：别处塞进来的键（旧版本写的、手工加上的），这一次被抹掉。
     *
     * @returns {{rows: number, fields: object}} 不一致的行数，以及字段路径 → 次数。
     */
    driftStats() {
      return { rows: drift.rows, fields: Object.fromEntries(drift.fields) }
    },
    /**
     * 权威重读的账（诊断用，这个 bridge 生命周期内累计）：查出几次内存表与盘面不一致、
     * 那几次一共扫过多少行、其中多少行是内存表不知道的（别人写进来的）、多少行是内存表
     * 以为在而盘面上已经没有的（丢了）。
     *
     * `dropped` 大于 0 说明内存表曾经替"这条已经入库了"作证、而盘面其实没有它：那一次
     * 已经按盘面重建了水位（重读由 `facts.size` 与上次读数不等触发，见 `sync`），缺的行
     * 由这一批补写、并记进 `watermarkStats().holes`。
     *
     * @returns {{resyncs: number, scanned: number, adopted: number, dropped: number}} 计数。
     */
    watermarkAudit() {
      return { ...audit }
    },
    /**
     * 强制一次权威重读（诊断用）：扫一遍 facts，按属主重建判重证据，并报告内存表与盘面的差。
     *
     * `sync` 自己只在行数对不上时重读；行数恰好没变的改动（覆盖同一行、删一行又补一行）
     * 从行数上看不出来，就得显式问一次。重读之后水位按盘面重建，所以下一次 `sync` 不会
     * 拿一张过期的表替盘面上那一行作证——内容与这一批结论不符的行会被重写。
     *
     * 这次重读不记进 `watermarkStats().probes` 与 `watermarkAudit()`：那两本账记的是
     * `sync` 自己的核查与不一致，这里是一次人工核对。
     *
     * @returns {Promise<{rows: number, adopted: number, dropped: number}|null>} 盘面行数与两个
     *   方向的差；不可用时 null。
     */
    verifyWatermark() {
      const at = generation
      const barrier = queue.then(async () => {
        const handle = await ready(at)
        if (handle === null) return null
        try {
          const read = rescanFacts(handle.table(TABLE_FACTS), generation, true)
          storedRows = read.rows
          return { rows: read.rows, adopted: read.adopted, dropped: read.dropped }
        } catch (cause) {
          const closed = degrade(cause)
          logger?.warn(
            closed
              ? 'life-ledger: cross-session memory is closed: %s'
              : 'life-ledger: re-reading the stored fact rows failed: %s',
            describeError(cause),
          )
          return null
        }
      })
      queue = barrier.then(() => undefined, () => undefined)
      return barrier
    },
    /**
     * 挂上 storageDomain 并开始打开 domain。
     *
     * @param {object} storageDomain - `ctx.storageDomain`。
     */
    attach(storageDomain) {
      // 任务本与记忆层是两条追线（§4.6）：记忆开关关掉，差事照样要记账；它只记下
      // facility，第一次登记/核销时才打开自己的域，因此这里不改动下面的记忆状态机。
      taskBook.attach(storageDomain ?? null)
      if (config?.memory !== true) return
      if (storageDomain === undefined || storageDomain === null) {
        status = 'failed'
        error = 'storageDomain 未注入'
        return
      }
      // 同一个 facility 上重复挂载（fiber 重跑、开关 off→on 之后的重放）不该把库再开
      // 一次：重开只会撞 already-open 走共享分支，或者把还活着的 handle 换掉，让在飞
      // 的写入落在一个没人负责关的库上。已经在开/已经开着的那次就是答案。
      // 正在收尾的那一次不算答案：它马上要拆的正是这个连接。
      if (closing === 0 && openPromise !== null && facility === storageDomain) return openPromise
      generation += 1
      const token = generation
      unavailableWarned = false
      // 关闭权随代际 token 移交：上一代还握着的连接从这一刻起归这一代关，`handOver`
      // 已经把它从 `domain` 上搬走（`domain = null` / `ownsDomain = false`）并接上移交链。
      // 这一代的 `open` 之前先等那条链（见下）。摘域同样是读门的第二道：`opening` 窗口里
      // 若还挂着上一代的 handle，一次读就会在"status 还是 ready、代际已经往前走了"的那段
      // 时间里读到上一个库的画像行，并把它写进这一代的缓存。
      const handedOver = handOver()
      settledGeneration = -1
      // 判重证据（`syncedSeqs` / `storedRows` / `occupied` / `placed`）、读侧两份缓存与
      // 已报标记全由这一句放掉——清单与 `close()` 共用一份，见 `clearGenerationState`。
      // 换代换的是库：上一代"这些 seq 在库里"指着那个不再说话的连接，带过来就会把这些行
      // 在新库里跳过；键的两位一对上就会把上一个 domain 的对象原样念出去。
      clearGenerationState()
      status = 'opening'
      facility = storageDomain
      const started = (async () => {
        let opened = null
        let owned = false
        try {
          // 新代 open 之前先收旧柄：上一代交出来的连接在这条链上被关掉。不等这一句就
          // open，撞 already-open 取回的就是自己刚放弃的那个柄。
          if (handedOver !== null) {
            try {
              await handedOver
            } catch {
              // 移交链把每一次关闭的失败收成一条 warning；这里不该抛，也不该因为关不掉就不开。
            }
            // 等链的这段时间里可能又换了一代：这一代还没开过任何东西，直接交还，别去占一个
            // 马上又会被别人收走的域名。
            if (token !== generation) {
              logger?.info('life-ledger: memory open skipped for a generation that already ended')
              return null
            }
          }
          // A second mount of this plugin (a preset child next to the app-wide
          // row) meets an already-open domain: share it instead of degrading.
          try {
            opened = await storageDomain.open(DOMAIN_SPEC)
            owned = true
          } catch (cause) {
            const shared = cause?.code === 'already-open' && typeof storageDomain.get === 'function'
              ? storageDomain.get(DOMAIN_NAME)
              : undefined
            if (shared === undefined) throw cause
            // 本桥刚交出去关的柄又从 already-open 回来了（关闭没成，或者后端还没松手）：
            // 认下它就是一个没有属主的连接。再关一次，这一代按不可用处理。
            if (retiredHandles.has(shared)) {
              try {
                await shared.close()
              } catch (again) {
                logger?.warn('life-ledger: closing the returned memory domain failed: %s', describeError(again))
              }
              throw new Error('跨会话库换代时交出去的旧连接被 open 又取了回来')
            }
            opened = shared
            owned = false
            logger?.info('life-ledger: sharing the already-open memory domain "%s"', DOMAIN_NAME)
          }
          // 打开是异步的，期间 `close()` 可能已经跑过：那次关闭结束了这一代，现在拿到的
          // handle 没有属主。无条件回填会把一个已经关掉的 bridge 复活（status 退回
          // ready、domain 指向一个没人关的连接），所以这里只交还 null，自己开的自己关。
          if (token !== generation) {
            logger?.info('life-ledger: memory open finished after its generation ended; discarding the handle')
            if (owned === true && typeof opened?.close === 'function') {
              retiredHandles.add(opened)
              try {
                await opened.close()
              } catch (cause) {
                logger?.warn('life-ledger: closing the discarded memory domain failed: %s', describeError(cause))
              }
            }
            return null
          }
          domain = opened
          ownsDomain = owned
          status = 'ready'
          error = null
          // 窗口期里撞上旧柄关闭的那一次写入会顺手把 `openPromise` 清掉（它拿的是上一代
          // 交出去的那条连接，报 closed 合情合理）。这一代已经把连接开好了，指针要还回来，
          // 否则 `ready()` 从此返回 null、整层记忆在下次挂载前都不可用。
          if (token === generation && openPromise === null) openPromise = started
          logger?.info('life-ledger: memory domain "%s" open', DOMAIN_NAME)
          await refreshProfile(opened)
          // 开完的那一刻：首次提炼已经落盘，这一代才有可念的结论（读门认的是它，不是
          // 上面那个先一步置上的 `ready`）。
          settledGeneration = token
          return opened
        } catch (cause) {
          // Only the generation that is still current gets to report: a failure that
          // surfaces after a close belongs to a generation that is already over, and
          // writing its status here would overwrite whatever came next.
          if (token === generation) {
            domain = null
            ownsDomain = false
            openPromise = null
            status = 'failed'
            error = isClosedCause(cause)
              ? '跨会话库在打开过程中已被关闭'
              : describeError(cause)
            logger?.warn('life-ledger: cross-session memory unavailable: %s', describeError(cause))
          }
          if (opened !== null && owned === true) {
            // Only the mount that opened the domain may close it: a shared handle
            // belongs to its owner, and closing it here would take the owner down.
            // A half-opened domain would keep the name reserved and the unit open.
            retiredHandles.add(opened)
            try {
              await opened.close()
            } catch {
              // Already failing; the warning above is the report.
            }
          }
          return null
        }
      })()
      openPromise = started
      return started
    },
    /**
     * 任务本句柄（期一只有数据层：不注入、不出工具）。期二/期三从这里登记、核销、扫逾期；
     * `life_ledger_tasks` 与记忆域是两个域，互不代际。
     */
    taskBook,
    /**
     * 把本会话新增记录落盘。串行排队，失败只记日志。
     *
     * 跳过只凭一条证据：每个属主会话记下已在库里的 seq **以及那一行的口径 + 内容指纹**
     * （`syncedSeqs`），证据与这一次要写的内容一致才跳过。证据是空的（进程刚起来、或
     * 这个属主第一次写）时先扫一遍 facts，按库里实际有的行把证据建起来，缺行的位置补
     * 写回来（见 `writeRecords`）。seq 稀疏不是问题——判重按 seq 命中，不要求它和上一条
     * 连续；反过来，seq 命中而口径/内容变了（重放重新归类、换代重分类）就按新结论重写
     * 那一行，旧结论不会因为"这个 seq 写过"而永久占坑。核查、跳过与重写都记在
     * `watermarkStats()` 里，缺行还额外留一条 warning——丢行不可以是静默的。
     *
     * @param {string} sessionId - 会话 id。
     * @param {readonly object[]} records - 投影里的全部记录（只写新增 seq）。
     * @param {object} [meta] - `frameworkVersion`、`methodPath`、`ownerOf`。
     *   `ownerOf(record)` 给出这条事实所属的会话 id；返回 null 表示这条记录不是
     *   本会话产出的（fork 继承来的父会话日志就是这种），既不写也不替它猜 key。
     * @returns {Promise<{written: number, refused?: number, aborted?: boolean}|null>}
     *   本次写入条数；有记录被 schema 拒收时多一个 `refused`（被拒条数，其余记录
     *   照常写入）；写到一半失败时多一个 `aborted`（`written` 是已经落地的条数）；
     *   库不可用（未打开、已关闭、一条都没写就失败）时 null。
     */
    sync(sessionId, records, meta = {}) {
      pendingSyncs += 1
      // 这一批属于哪一代：排进队列那一刻的代际号。换代窗口里旧柄只发给它之前排上来的
      // 那批（见 `ready`）。
      const at = generation
      const task = queue.then(async () => {
        try {
          return await writeRecords(sessionId, records, meta, at)
        } finally {
          pendingSyncs -= 1
        }
      })
      // 一次失败不毒化队列：后面的 sync 照常接上。
      queue = task.then(() => undefined, () => undefined)
      return task
    },
    /** 等排队中的写入落地，顺带补上被合并掉的画像刷新（测试与关闭前用）。 */
    flush() {
      const at = generation
      const barrier = queue.then(async () => {
        if (profileDirty !== true) return
        const handle = await ready(at)
        if (handle === null) return
        try {
          await refreshProfile(handle)
          profileDirty = false
        } catch (cause) {
          const closed = degrade(cause)
          logger?.warn(
            closed
              ? 'life-ledger: cross-session memory is closed: %s'
              : 'life-ledger: refreshing the memory profile failed: %s',
            describeError(cause),
          )
        }
      })
      queue = barrier.then(() => undefined, () => undefined)
      return barrier
    },
    /**
     * 取一条事实（按 owner + seq），读回来已是 v2 形状。
     *
     * 供事实治理用：修正、确认、删除、取代都要先拿到完整的那一条。墓碑行也照常返回
     * ——审计得看得见它。
     *
     * @param {string} owner - 会话 id。
     * @param {number} seq - 记录序号。
     * @returns {Promise<object|null>} v2 事实；不存在或存储不可用返回 null。
     */
    async getFact(owner, seq) {
      const handle = await ready(generation)
      if (handle === null) return null
      try {
        const stored = await handle.table(TABLE_FACTS).get(factKey(owner, seq))
        if (stored === null || stored === undefined) return null
        return upgradeFact(stored, { now: stored.time })
      } catch (cause) {
        degrade(cause)
        return null
      }
    },
    /**
     * 事实治理：修正 / 确认 / 删除 / 取代。
     *
     * 四种操作共用一条落盘路径：取最新那份 → 纯函数算出新值 → 校验 → 写回。写入走
     * 同一个 `queue`，因此与 `sync` 的批量写入不会交错。
     *
     * 审计不回写：`revisions` 里记的是"谁在什么时候改了什么"，被改掉的旧值也在里面，
     * 原始行不留第二份。
     *
     * @param {string} owner - 会话 id。
     * @param {number} seq - 记录序号。
     * @param {{op: 'revise'|'confirm'|'forget'|'supersede', patch?: object,
     *          options?: object, with?: {owner: string, seq: number}}} request - 要做的治理与参数。
     * @returns {Promise<{ok: boolean, fact?: object, problem?: string}>} 结果。
     */
    async governFact(owner, seq, request = {}) {
      const op = request?.op
      if (op !== 'revise' && op !== 'confirm' && op !== 'forget' && op !== 'supersede') {
        return { ok: false, problem: `unknown governance op: ${String(op)}` }
      }
      const current = await bridge.getFact(owner, seq)
      if (current === null) return { ok: false, problem: 'fact not found' }

      let outcome
      if (op === 'revise') outcome = reviseFact(current, request.patch ?? {})
      else if (op === 'confirm') outcome = confirmFact(current, request.options ?? {})
      else if (op === 'forget') outcome = forgetFact(current, request.options ?? {})
      else {
        const other = request.with ?? {}
        const target = await bridge.getFact(other.owner, other.seq)
        if (target === null) return { ok: false, problem: 'the superseding fact was not found' }
        const superseded = supersedeFact(current, target, request.options ?? {})
        if (superseded.ok !== true) return superseded
        // 两条都写：旧的变成 superseded，新的原样（它是新的真相）。
        const [nextOld, nextNew] = superseded.facts
        const wrote = await bridge.writeFactRows([nextOld, nextNew])
        if (wrote.ok !== true) return wrote
        return { ok: true, fact: nextOld, with: nextNew }
      }

      if (outcome.ok !== true) return outcome
      const wrote = await bridge.writeFactRows([outcome.fact])
      if (wrote.ok !== true) return wrote
      return { ok: true, fact: outcome.fact }
    },
    /**
     * 写回若干条已算好的事实行（治理操作与内部维护共用）。
     *
     * 与 `sync` 的区别：这里**不重算分类**——行已经算好了，只做校验与落盘。校验是
     * 必须的：domain 层只在 open 时校验存量，put 本身不跑 schema。
     *
     * @param {object[]} rows - v2 事实数组。
     * @returns {Promise<{ok: boolean, written?: number, problem?: string}>}
     */
    async writeFactRows(rows) {
      const list = Array.isArray(rows) ? rows : []
      if (list.length === 0) return { ok: true, written: 0 }
      for (const row of list) {
        const problem = factV2Issue(row) ?? factIssue(row)
        if (problem !== null) return { ok: false, problem }
      }
      const at = generation
      const task = queue.then(async () => {
        const handle = await ready(at)
        if (handle === null) return { ok: false, problem: 'memory store is not available' }
        const table = handle.table(TABLE_FACTS)
        let written = 0
        for (const row of list) {
          await table.put(factKey(row.sessionId, row.seq), row)
          written += 1
        }
        profileDirty = true
        return { ok: true, written }
      })
      queue = task.then(() => undefined, () => undefined)
      try {
        return await task
      } catch (cause) {
        const closed = degrade(cause)
        logger?.warn(
          closed
            ? 'life-ledger: cross-session memory is closed: %s'
            : 'life-ledger: writing fact rows failed: %s',
          describeError(cause),
        )
        return { ok: false, problem: describeError(cause) }
      }
    },
    /**
     * 导出事实：用户拿走自己数据的入口。
     *
     * 过滤条件与 `lib/facts.js` 的 `exportFacts()` 一致；默认不含墓碑与被取代的行，
     * 要审计就显式带上。落盘仍是 v2，导出是深拷贝。
     *
     * @param {object} [filter] - `sessionId` / `category` / `from` / `to` / `epistemic` /
     *   `includeSuperseded` / `includeTombstoned`。
     * @returns {Promise<{ok: boolean, facts?: object[], problem?: string}>}
     */
    async exportFacts(filter = {}) {
      const handle = await ready(generation)
      if (handle === null) return { ok: false, problem: 'memory store is not available' }
      try {
        // 与 `readFacts` / `sync` 的读路径一致，走 `entries()` 同步遍历：不引入第二种
        // 迭代方式，桩与真实后端两边都支持这一种。
        const table = handle.table(TABLE_FACTS)
        const rows = []
        for (const [, value] of table.entries()) {
          if (!isPlainObject(value)) continue
          rows.push(upgradeFact(value, { now: value.time }))
        }
        return { ok: true, facts: exportFacts(rows, filter) }
      } catch (cause) {
        degrade(cause)
        return { ok: false, problem: describeError(cause) }
      }
    },
    /**
     * 跨会话读取。
     *
     * @param {object} query - `category`、`subtype`、`role`、`version`、`fromMs`、`toMs`、`limit`。
     * @returns {Promise<{total: number, records: object[], profile: object|null}>} 结果。
     * @throws {Error} 记忆不可用时抛一句可读的原因。
     */
    async readFacts(query = {}) {
      // 一次读一份口径：分类键按发起这次读的那份配置归一，跨过下面的 `await` 之后不再读活
      // 配置（与投影读侧、`selectRecords` 同一把尺，见 `categoryKey`）。
      const cfg = snapshotOf(config)
      const keyOf = id => categoryKey(cfg, id)
      const wanted = query.category === undefined ? undefined : keyOf(query.category)
      const handle = await ready()
      if (handle === null) throw new Error(unavailableReason())
      const all = []
      try {
        const facts = handle.table(TABLE_FACTS)
        for (const [, fact] of facts.entries()) all.push(fact)
      } catch (cause) {
        // A closed domain throws a native English error; the session must get a
        // readable reason instead, and the status must stop claiming ready.
        degrade(cause)
        logger?.warn('life-ledger: reading memory failed: %s', describeError(cause))
        throw new Error(unavailableReason())
      }
      const matches = (fact) => {
        if (wanted !== undefined && keyOf(fact.category) !== wanted) return false
        if (query.subtype !== undefined && fact.subtype !== query.subtype) return false
        if (query.role !== undefined && fact.role !== query.role) return false
        if (query.version !== undefined && fact.frameworkVersion !== query.version) return false
        const millis = Date.parse(fact.time)
        if (query.fromMs !== null && query.fromMs !== undefined && millis < query.fromMs) return false
        if (query.toMs !== null && query.toMs !== undefined && millis > query.toMs) return false
        return true
      }
      const filtered = all.filter(matches).sort((left, right) => Date.parse(left.time) - Date.parse(right.time))
      const limit = query.limit ?? 20
      const records = filtered.length > limit ? filtered.slice(filtered.length - limit) : filtered
      return {
        total: filtered.length,
        // 命中记录按当前分类表对外：分类表改过之后库里那行还带着旧 id，念出去也得是它现在
        // 所属的那一档（与 `selectRecords` 的 `keyed()` 同一个口径）。
        records: records.map(fact => rekeyRecord(cfg, fact)),
        profile: bridge.profileSnapshot(),
      }
    },
    /**
     * 跨会话读取的双源版本：本地 `readFacts` 原样当本地一半（`readFacts` 一个字不改），
     * 同时按同一条件问远端（超时由 remote 层 1.2s 控制），按 `(sessionId, seq)` 合并去重。
     *
     * 五情形（wiring §5.2）：
     * - 两边都有、内容一致 → 用本地那份，计 `merged`；
     * - 两边都有、内容不一致 → 本地优先（远端不覆盖、不显示），计 `conflict`，warning
     *   只写 sessionId + seq，不写内容；
     * - 只有本地有 → 用本地，计 `localOnly`（只进日志，不进结果）；
     * - 只有远端有、且能读回十个字段 → 用远端那份，计 `remoteOnly`；
     * - 只有远端有、但读不回来 → 丢弃那一条，计 `rejected`。
     *
     * 远端来的记录只活在这次结果里：不写回 `facts`、不动 `profile`、不改远端（§5.5）。
     * 合并结果按 `time` 升序取最近 `limit` 条；`total` 是去重后的条数，`dropped` 恒为 0
     * （跨会话读不受 `maxRecords` 容量淘汰约束）。记录本身一个字段都不加，只有结果外壳
     * 多一个 `remote` 小结。
     *
     * @param {object} query - 与 {@link bridge.readFacts} 同一组条件。
     * @returns {Promise<{total:number, records:object[], profile:object|null,
     *   returned:number, truncated:number, dropped:number, remote:object}>} 双源合并结果。
     */
    async readMerged(query = {}) {
      const cfg = snapshotOf(config)
      // 本地一半：`readFacts` 一字不改地算；为合并去重不漏行，向它要全部命中（`total`
      // 本就不受 limit 影响，这里把 records 也取全），最后统一按 limit 取最近。
      const local = await bridge.readFacts({ ...query, limit: Number.MAX_SAFE_INTEGER })
      const localRecords = local.records
      const localTotal = local.total

      // 远端一半：关掉 / 未注入时一次都不调，用 disabled 小结占位。
      let remoteRecords = []
      let remoteSummary
      const client = remoteClientNow()
      if (client !== null && client !== undefined && client.enabled === true) {
        try {
          const remoteResult = await client.search(query)
          remoteRecords = Array.isArray(remoteResult?.records) ? remoteResult.records : []
          remoteSummary = remoteResult?.remote ?? {
            status: 'ok', returned: remoteRecords.length, merged: 0, remoteOnly: 0, conflict: 0, rejected: 0,
          }
        } catch (cause) {
          // 远端查询本身出错也不影响本地那一半：降级成一条可读的 status，本地照念。
          logger?.warn('life-ledger: querying the remote store failed: %s', describeError(cause))
          remoteRecords = []
          remoteSummary = { status: 'unreachable', returned: 0, merged: 0, remoteOnly: 0, conflict: 0, rejected: 0 }
        }
      } else {
        remoteSummary = { status: 'disabled', returned: 0, merged: 0, remoteOnly: 0, conflict: 0, rejected: 0 }
      }
      const rejected = Number.isInteger(remoteSummary.rejected) ? remoteSummary.rejected : 0

      const localByKey = new Map()
      for (const record of localRecords) localByKey.set(factIdentity(record), record)

      let merged = 0
      let conflict = 0
      let remoteOnly = 0
      const additions = []
      const seenRemote = new Set()
      for (const raw of remoteRecords) {
        // 分类键按当前分类表归一，才能与同样 rekey 过的本地一半逐字段比。
        const record = rekeyRecord(cfg, raw)
        const id = factIdentity(record)
        if (seenRemote.has(id)) continue
        seenRemote.add(id)
        const localRecord = localByKey.get(id)
        if (localRecord === undefined) {
          // 只有远端有：remote.search 已按十条校验过，能到这里就是可读的。
          remoteOnly += 1
          additions.push(record)
          continue
        }
        if (sameMergedFact(localRecord, record)) {
          merged += 1
        } else {
          // 只有 sessionId + seq，绝不写内容。
          conflict += 1
          logger?.warn(
            'life-ledger: remote fact of session "%s" seq %s conflicts with the local row; keeping the local copy',
            record.sessionId, String(record.seq),
          )
        }
      }
      // 只有本地有：本地命中里没被远端对上号的那些。只进日志，结果计数里不出现。
      const localOnly = localTotal - merged - conflict
      if (localOnly > 0) {
        // 方法必须留在对象上调：Host 的 `ctx.logger` 是可调用对象，四个方法体都是
        // `return this()[type](...args)`。摘进变量单独调（`const sink = logger.debug;
        // sink(...)`）时 `this` 是 undefined，`this()` 当场抛
        // `TypeError: this is not a function`——整条 `scope: "global"` 就这么断在这行
        // 日志上。闭包把调用留在 `logger.` 后面，与本文件其余两处 `logger?.debug?.(...)`
        // 同一个写法。
        const sink = typeof logger?.debug === 'function'
          ? (...args) => logger.debug(...args)
          : typeof logger?.info === 'function' ? (...args) => logger.info(...args) : null
        sink?.('life-ledger: %d local-only fact(s) were not present on the remote side', localOnly)
      }

      // 合并：本地（冲突也念本地）+ 只在远端的，按 time 升序取最近 limit 条。
      const combined = localRecords.concat(additions)
      combined.sort((left, right) => Date.parse(left.time) - Date.parse(right.time))
      const limit = query.limit ?? 20
      const records = combined.length > limit ? combined.slice(combined.length - limit) : combined
      const total = localTotal + remoteOnly
      return {
        total,
        records,
        profile: local.profile,
        returned: records.length,
        truncated: total - records.length,
        dropped: 0,
        remote: {
          status: remoteSummary.status,
          returned: Number.isInteger(remoteSummary.returned) ? remoteSummary.returned : remoteRecords.length,
          merged,
          remoteOnly,
          conflict,
          rejected,
        },
      }
    },
    /** 已入库的版本行（诊断用）。 */
    listVersions() {
      if (domain === null) return []
      const rows = []
      try {
        for (const [, row] of domain.table(TABLE_VERSIONS).entries()) rows.push(row)
      } catch (cause) {
        degrade(cause)
        logger?.warn('life-ledger: reading memory versions failed: %s', describeError(cause))
        return []
      }
      return rows.sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)))
    },
    /** 关掉自己的连接；共享来的 domain 归打开它的挂载关。 */
    async close() {
      // 先换代：在飞的写入此刻还持着活 handle，它们的水位与状态回填都属于上一代，
      // 从这一刻起不再作数。
      generation += 1
      const token = generation
      // 收尾从这里开始，到这次收尾的每一个出口才结束（见下面的 finally）：排空期间来的
      // 挂载要自己开一代，不许短路到这条马上要拆的连接上。记数是为了认得"自己那一份"
      // ——两次收尾叠在一起时，先前那次只许放下自己那份旗子。
      closing += 1
      try {
        // 任务本握着自己的句柄，与记忆代际无关：先交还它，再等记忆队列排空。挪到这句
        // 之后而不是函数开头，是因为上面那几行是同步前缀——`close()` 不 await、紧跟一次
        // `attach()`（开关 off→on）时，靠的正是它们先落地。
        await taskBook.close()
        // 再等队列：排队与在飞里的写入还没落地，此时拆连接会让这批记录既没进库、又被
        // 上一句话判成过时（既没写、也没被记住）。落完再断，一批账要么整批在库里，
        // 要么整批留在投影里等下次。
        await bridge.flush()
        // 等队列的这段时间里可能已经有人重新挂载（开关 off→on）：那一代是活的，握着
        // 自己的 handle，收尾只归自己这一代。
        if (generation !== token) return
        const handle = domain
        const owned = ownsDomain
        domain = null
        ownsDomain = false
        facility = null
        openPromise = null
        // 这一代开完过，现在结束：读门按代际号立刻挡住（`generation` 早在进这个函数时
        // 就往前走了），不必等下面那个 `closed` 状态。
        settledGeneration = -1
        // 证据说的是"某个库里有哪些行、内容如何"，缓存说的是"某个库上那一批事实算出来的
        // 结论"：连接一断就不再作数。清单与 `attach()` 共用一份，见
        // `clearGenerationState`——两条路各写一份就是子集漂移的入口。
        clearGenerationState()
        if (status === 'ready' || status === 'opening') {
          status = 'closed'
          error = null
        }
        if (handle === null || owned !== true) return
        // 关它也是移交链上的一段：这一代之后的挂载先等它关完再 open，否则那一代会在
        // 名字还占着的时候 open，撞 already-open 把这条正在关的连接取回来。
        retiredHandles.add(handle)
        retirePending += 1
        const closingNow = (async () => {
          try {
            await handle.close()
          } catch (cause) {
            logger?.warn('life-ledger: closing memory domain failed: %s', describeError(cause))
          } finally {
            retirePending -= 1
          }
        })()
        retireChain = Promise.all([retireChain, closingNow]).then(() => undefined, () => undefined)
        await closingNow
      } finally {
        // 旗子的复位排在 barrier 之后的每个出口上：拆完、被新挂载接管、flush 抛错都走
        // 这里，且只放下自己那一份。放在 barrier 刚返回那一句（旧写法）会替另一次还在
        // 排空的收尾清旗，那一瞬间来的挂载就会短路到一条马上要拆的连接上。
        closing -= 1
      }
    },
  }
  return bridge
}
