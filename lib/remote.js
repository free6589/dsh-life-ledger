/**
 * 远端出口：facts 一行的打包、逐值密封、发送、补发队列、熔断、远端检索与解包。
 *
 * 设计要点：十字段打包、逐值密封、合并与降级。
 * 本文件只做“多发一份”这一件事：不改本地三张表、不改本地写入、不加任何台账字段。
 *
 * 三条硬边界：
 *
 * - **不发第 11 键 `source`**：`packFact()` 只挑 `factOf()` 产出的十个键，其余（import
 *   行的 `source.kind` / `archiveFile` / `archiveLine`）留在本地，不出机器。
 * - **逐值密封、fail-closed**：`fields` 里 number/boolean 明文、白名单枚举键的字符串值与
 *   时刻字符串明文，其余字符串——包括将来新加、忘了登记的键——一律按“原话”密封。
 *   多加密一个不是错，漏一个原文才是错。`summary` 整条密封。
 * - **`enabled: false` 是 no-op**：`createRemote()` 在关闭时直接返回一个不碰 fs、不碰
 *   crypto、不碰网络的对象，任何调用返回 `disabled`。
 *
 * 依赖：只用 `node:crypto`、`node:http`/`node:https` 与几个内置模块，零第三方包。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'

/** 默认密钥路径（`~` 展开为用户主目录）。目录 0700、文件 0600。 */
export const DEFAULT_KEY_PATH = '~/.dsh/control-ledger/remote.key'

/** 默认密钥代号：只进信封，密钥本身不出本机。 */
export const DEFAULT_KID = 'k1'

/** 信封版本与算法标识，固定值；解封时逐字校验。 */
const ENVELOPE_VERSION = 1
const ENVELOPE_ALG = 'A256GCM'
const NONCE_BYTES = 12
const KEY_BYTES = 32
const SEQ_LIMIT = 1e21

/** 白名单：这些键的字符串值是枚举，可明文过线（§4.3）。 */
export const ENUM_KEYS = new Set([
  'symptom', 'severity', 'phase', 'mealType', 'shift', 'action', 'result',
  'violationType', 'confessVsCaught', 'handling', 'eventType', 'approvedBy',
  'device', 'quality', 'intent',
])

/** 时刻字符串，可明文过线（§4.3）。 */
export const TIME_KEYS = new Set(['measureTime', 'time', 'bedTime', 'wakeTime'])

/** 十个字段的固定键序（与 `lib/memory.js` 的 `factOf()` 逐一对上）。 */
const FACT_KEYS = Object.freeze([
  'sessionId', 'seq', 'time', 'category', 'subtype',
  'role', 'about', 'fields', 'summary', 'frameworkVersion',
])

const ABOUT_VALUES = new Set(['sub', 'dom', 'unknown'])

/** UUID v5 的命名空间（DNS），固定常量，保证同一 factKey 永远同一 uuid。 */
const UUID_NAMESPACE = Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex')

// ---------------------------------------------------------------------------
// 基础类型判断
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value !== ''
}

function isSeq(value) {
  return Number.isInteger(value) && value >= 0 && value < SEQ_LIMIT
}

function isTime(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}

/** 明文标量：number / boolean / null。null 不含原话，按结构化明文处理。 */
function isPlainScalar(value) {
  if (value === null) return true
  if (typeof value === 'boolean') return true
  return typeof value === 'number' && Number.isFinite(value)
}

function isSealedWrapper(value) {
  return isPlainObject(value) && Object.keys(value).length === 1 && Object.hasOwn(value, 'sealed')
}

function sleep(ms) {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

// ---------------------------------------------------------------------------
// 密钥
// ---------------------------------------------------------------------------

/** 把 `~` / `~/...` 展开为用户主目录。 */
export function expandHome(target) {
  if (typeof target !== 'string' || target === '') return target
  if (target === '~') return os.homedir()
  if (target.startsWith('~/')) return path.join(os.homedir(), target.slice(2))
  return target
}

function decodeKeyMaterial(raw) {
  if (raw.length === KEY_BYTES) return raw
  // 兼容有人用 base64 文本存这把钥。
  const text = raw.toString('utf8').trim()
  if (/^[A-Za-z0-9+/=]+$/.test(text)) {
    const decoded = Buffer.from(text, 'base64')
    if (decoded.length === KEY_BYTES) return decoded
  }
  throw new Error(`control-ledger remote: key file must hold ${KEY_BYTES} bytes`)
}

/**
 * 读出密钥；不存在则在 `keyPath` 生成一把 32 字节随机钥（目录 0700、文件 0600）。
 * 只用 `wx` 打开，两个进程同时初始化不会互相覆盖。
 *
 * @param {string} [keyPath] - 密钥路径，默认 {@link DEFAULT_KEY_PATH}。
 * @returns {Buffer} 32 字节密钥。
 */
export function loadOrCreateKey(keyPath = DEFAULT_KEY_PATH) {
  const file = expandHome(keyPath)
  try {
    const existing = fs.readFileSync(file)
    const key = decodeKeyMaterial(existing)
    try { fs.chmodSync(file, 0o600) } catch { /* 尽力收紧权限；读得到就用 */ }
    return key
  } catch (error) {
    if (error && error.code !== 'ENOENT') throw error
  }
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const key = crypto.randomBytes(KEY_BYTES)
  try {
    fs.writeFileSync(file, key, { mode: 0o600, flag: 'wx' })
  } catch (error) {
    if (error && error.code === 'EEXIST') return loadOrCreateKey(file)
    throw error
  }
  try { fs.chmodSync(file, 0o600) } catch { /* 上面 mode 已给 0600 */ }
  return key
}

/**
 * 只读密钥（不生成）；不存在或长度不对则抛错。
 *
 * @param {string} [keyPath] - 密钥路径。
 * @returns {Buffer} 32 字节密钥。
 */
export function loadKey(keyPath = DEFAULT_KEY_PATH) {
  const file = expandHome(keyPath)
  return decodeKeyMaterial(fs.readFileSync(file))
}

// ---------------------------------------------------------------------------
// factKey / uuid
// ---------------------------------------------------------------------------

/** 与 `lib/memory.js` 的 `safeKeyPart()` 同形的编码；两段只用于内部 AAD 与 uuid。 */
function safeKeyPart(value) {
  return String(value ?? '').replace(
    /[^A-Za-z0-9-]/gu,
    char => `_${char.codePointAt(0).toString(16)}_`,
  )
}

/**
 * `(sessionId, seq)` → 记录 key，与 `factKey()` 逐字相同。AAD 与 uuid 都由它派生。
 *
 * @param {string} sessionId - 事实所属会话。
 * @param {number} seq - 事件序号。
 * @returns {string} `<sessionId>_<seq>`。
 */
export function factKeyOf(sessionId, seq) {
  if (!isNonEmptyString(sessionId)) {
    throw new TypeError(`control-ledger remote: fact key needs a session id, got ${String(sessionId)}`)
  }
  if (!isSeq(seq)) {
    throw new TypeError(`control-ledger remote: fact key seq must be a non-negative integer below 1e21, got ${String(seq)}`)
  }
  return `${safeKeyPart(sessionId)}_${seq}`
}

/**
 * 由 factKey 派生确定性 uuid（v5 形态：sha1 + 固定命名空间）。同一行重发永远同一 uuid，
 * 远端按 uuid 覆盖，天然幂等。
 *
 * @param {string} factKey - 记录 key（或原始 factKey 文本）。
 * @returns {string} 8-4-4-4-12 的 uuid 串。
 */
export function deriveUuid(factKey) {
  const hash = crypto.createHash('sha1')
    .update(UUID_NAMESPACE)
    .update(String(factKey), 'utf8')
    .digest()
  const bytes = Buffer.from(hash.subarray(0, 16))
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

// ---------------------------------------------------------------------------
// 逐值密封（AES-256-GCM）
// ---------------------------------------------------------------------------

function assertKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new TypeError(`control-ledger remote: AES-256-GCM needs a ${KEY_BYTES}-byte key buffer`)
  }
}

function assertEnvelope(envelope) {
  if (!isPlainObject(envelope)) throw new TypeError('control-ledger remote: sealed value is not an envelope')
  if (envelope.v !== ENVELOPE_VERSION) throw new Error('control-ledger remote: unknown envelope version')
  if (envelope.alg !== ENVELOPE_ALG) throw new Error('control-ledger remote: unknown envelope algorithm')
  for (const field of ['nonce', 'ct', 'tag']) {
    if (typeof envelope[field] !== 'string' || envelope[field] === '') {
      throw new Error(`control-ledger remote: envelope missing ${field}`)
    }
  }
}

/**
 * 加密一个 JSON 可序列化的值，返回信封 `{v,kid,alg,nonce,ct,tag}`。
 *
 * @param {unknown} value - 待加密的值（字符串 / 数字 / 布尔 / 对象 / 数组）。
 * @param {Buffer} key - 32 字节密钥。
 * @param {string} [kid] - 密钥代号，写进信封。
 * @param {string} [aad] - 附加认证数据，线上用 factKey。
 * @returns {{v:number,kid:string,alg:string,nonce:string,ct:string,tag:string}} 信封。
 */
export function seal(value, key, kid = DEFAULT_KID, aad = '') {
  assertKey(key)
  const nonce = crypto.randomBytes(NONCE_BYTES)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(String(aad ?? ''), 'utf8'))
  const plaintext = Buffer.from(JSON.stringify(value), 'utf8')
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    v: ENVELOPE_VERSION,
    kid: String(kid ?? DEFAULT_KID),
    alg: ENVELOPE_ALG,
    nonce: nonce.toString('base64'),
    ct: ct.toString('base64'),
    tag: tag.toString('base64'),
  }
}

/**
 * 解一个信封，返回原始 JSON 值。AAD 不符、密文被改、tag 对不上都会抛错。
 *
 * @param {object} envelope - {@link seal} 产出的信封。
 * @param {Buffer} key - 32 字节密钥。
 * @param {string} [aad] - 必须与加密时同一份 factKey。
 * @returns {unknown} 原始值。
 */
export function unseal(envelope, key, aad = '') {
  assertKey(key)
  assertEnvelope(envelope)
  const nonce = Buffer.from(envelope.nonce, 'base64')
  const tag = Buffer.from(envelope.tag, 'base64')
  const ct = Buffer.from(envelope.ct, 'base64')
  if (nonce.length !== NONCE_BYTES) throw new Error('control-ledger remote: bad nonce length')
  if (tag.length !== 16) throw new Error('control-ledger remote: bad tag length')
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce)
  decipher.setAAD(Buffer.from(String(aad ?? ''), 'utf8'))
  decipher.setAuthTag(tag)
  const plaintext = Buffer.concat([decipher.update(ct), decipher.final()])
  return JSON.parse(plaintext.toString('utf8'))
}

/** 把值封成 `{ sealed: envelope }`（线上“密封值”的形态）。 */
function sealInto(value, key, kid, aad) {
  return { sealed: seal(value, key, kid, aad) }
}

/** 从 `{ sealed: envelope }` 解出值；不是密封包装直接抛错。 */
function unsealFrom(wrapper, key, aad) {
  if (!isSealedWrapper(wrapper)) throw new Error('control-ledger remote: value is not a sealed wrapper')
  return unseal(wrapper.sealed, key, aad)
}

// ---------------------------------------------------------------------------
// 打包与整行密封/解封
// ---------------------------------------------------------------------------

/** 只取十个键，不增不改；`source` 等第 11 键一律不带走。 */
function pickFact(fact) {
  if (!isPlainObject(fact)) {
    throw new TypeError('control-ledger remote: fact must be a plain object')
  }
  const picked = {}
  for (const key of FACT_KEYS) {
    if (key === 'fields') {
      picked.fields = isPlainObject(fact.fields) ? fact.fields : {}
    } else {
      // summary 原样取：打包时是字符串，解包时可能是 `{sealed}`。不在这一层强转。
      picked[key] = fact[key]
    }
  }
  return picked
}

/** 校验这一行的结构（不含 summary 的明文/密文形态，由调用方按 sealMode 处理）。 */
function validateFactShape(fact) {
  if (!isNonEmptyString(fact.sessionId)) throw new Error('control-ledger remote: bad sessionId')
  if (!isSeq(fact.seq)) throw new Error('control-ledger remote: bad seq')
  if (!isTime(fact.time)) throw new Error('control-ledger remote: bad time')
  if (!isNonEmptyString(fact.category)) throw new Error('control-ledger remote: bad category')
  if (!isNonEmptyString(fact.subtype)) throw new Error('control-ledger remote: bad subtype')
  if (fact.role !== 'user' && fact.role !== 'assistant') throw new Error('control-ledger remote: bad role')
  if (!ABOUT_VALUES.has(fact.about)) throw new Error('control-ledger remote: bad about')
  if (!isPlainObject(fact.fields)) throw new Error('control-ledger remote: bad fields')
  if (!isNonEmptyString(fact.frameworkVersion)) throw new Error('control-ledger remote: bad frameworkVersion')
}

/**
 * 打包一个 facts 行（十字段，未加密）。不是有效的 facts 行则抛错（调用方按单条拒绝计数）。
 *
 * @param {object} fact - `factOf()` 产出的那一行（可带 `source` 等额外键）。
 * @returns {object} 只含十个键的对象。
 */
export function packFact(fact) {
  const picked = pickFact(fact)
  validateFactShape(picked)
  if (typeof picked.summary !== 'string') throw new Error('control-ledger remote: bad summary')
  return picked
}

/**
 * 按 sealMode 密封 `fields` 的每个值（§4.3 白名单 + fail-closed）。
 *
 * @param {object} fields - 抽取出来的字段对象。
 * @param {Buffer} key - 32 字节密钥。
 * @param {string} kid - 密钥代号。
 * @param {string} aad - factKey。
 * @returns {object} 键名与层级不变、部分值换成 `{sealed}` 的对象。
 */
export function sealFields(fields, key, kid, aad) {
  const out = {}
  for (const [name, value] of Object.entries(fields)) {
    if (isPlainScalar(value)) {
      out[name] = value
    } else if (typeof value === 'string' && (ENUM_KEYS.has(name) || TIME_KEYS.has(name))) {
      out[name] = value
    } else {
      out[name] = sealInto(value, key, kid, aad)
    }
  }
  return out
}

/**
 * 打包并密封一整行：十字段、`fields` 逐值、`summary` 整条。`sealMode: 'plain'` 时原样返回
 * （仅内网自建用）。
 *
 * @param {object} fact - facts 行。
 * @param {{key?:Buffer,kid?:string,sealMode?:string}} [options] - 密钥与档位。
 * @returns {object} 线上可发的包。
 */
export function sealFact(fact, options = {}) {
  const base = packFact(fact)
  const sealMode = options.sealMode === 'plain' ? 'plain' : 'sealed'
  if (sealMode === 'plain') return base
  const key = options.key
  assertKey(key)
  const kid = options.kid || DEFAULT_KID
  const factKey = factKeyOf(base.sessionId, base.seq)
  return {
    ...base,
    fields: sealFields(base.fields, key, kid, factKey),
    summary: sealInto(base.summary, key, kid, factKey),
  }
}

/**
 * 解一条远端的包，返回十个字段的 facts 行（`source` 不会出现）。任何不合格都抛错，
 * 调用方把它计为 `rejected` 并只丢那一条。
 *
 * @param {object} pkg - 远端返回的包。
 * @param {{key?:Buffer,sealMode?:string}} [options] - 密钥与档位。
 * @returns {object} 十字段 facts 行。
 */
export function unsealFact(pkg, options = {}) {
  const sealMode = options.sealMode === 'plain' ? 'plain' : 'sealed'
  const raw = pickFact(pkg)
  validateFactShape(raw)
  const factKey = factKeyOf(raw.sessionId, raw.seq)
  if (sealMode === 'plain') {
    if (typeof raw.summary !== 'string') throw new Error('control-ledger remote: plain summary is not a string')
    const fields = {}
    for (const [name, value] of Object.entries(raw.fields)) {
      if (isPlainScalar(value) || typeof value === 'string') fields[name] = value
      else throw new Error(`control-ledger remote: plain field ${name} is not structured`)
    }
    return { ...raw, fields }
  }
  const key = options.key
  assertKey(key)
  const summary = unsealFrom(raw.summary, key, factKey)
  if (typeof summary !== 'string') throw new Error('control-ledger remote: sealed summary did not decode to a string')
  const fields = {}
  for (const [name, value] of Object.entries(raw.fields)) {
    if (isSealedWrapper(value)) fields[name] = unsealFrom(value, key, factKey)
    else if (isPlainScalar(value)) fields[name] = value
    else if (typeof value === 'string' && (ENUM_KEYS.has(name) || TIME_KEYS.has(name))) fields[name] = value
    else throw new Error(`control-ledger remote: field ${name} must be sealed`)
  }
  return { ...raw, fields, summary }
}

// ---------------------------------------------------------------------------
// 规范化比较（冲突判定）
// ---------------------------------------------------------------------------

/** 递归按键排序的 JSON 文本，用于逐字段相等比较。 */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** 两条 facts 行的十个字段是否逐字段相等。 */
function sameFact(left, right) {
  return canonical(packFact(left)) === canonical(packFact(right))
}

// ---------------------------------------------------------------------------
// HTTP 发送
// ---------------------------------------------------------------------------

function remoteError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * POST 一个 JSON 体，单次超时上限 `timeoutMs`。失败时抛 `{code:'timeout'|'unreachable'}`。
 *
 * @param {string} rawUrl - 目标 URL。
 * @param {unknown} payload - JSON 可序列化体。
 * @param {number} timeoutMs - 超时毫秒。
 * @returns {Promise<{statusCode:number,body:string}>} HTTP 状态与响应文本。
 */
function postJson(rawUrl, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    let target
    try {
      target = new URL(rawUrl)
    } catch {
      reject(remoteError('unreachable', 'invalid remote url'))
      return
    }
    const transport = target.protocol === 'https:' ? https : http
    const data = Buffer.from(JSON.stringify(payload), 'utf8')
    const request = transport.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': data.length,
      },
      timeout: timeoutMs,
    }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => resolve({
        statusCode: response.statusCode || 0,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
      response.on('error', error => reject(remoteError('unreachable', error.message)))
    })
    request.on('timeout', () => {
      request.destroy()
      reject(remoteError('timeout', 'remote request timed out'))
    })
    request.on('error', error => {
      const code = error && error.code === 'timeout' ? 'timeout' : 'unreachable'
      reject(remoteError(code, error && error.message ? error.message : String(error)))
    })
    request.end(data)
  })
}

function parseBodyJson(text) {
  if (typeof text !== 'string' || text.trim() === '') return { ok: false }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

/** 写请求的结果：2xx 且响应是空/合法 JSON 且不带 error 才算成功；2xx 但坏 JSON 判坏数据。 */
function classifyWriteResponse(response) {
  if (response.statusCode < 200 || response.statusCode >= 300) return 'unreachable'
  const parsed = parseBodyJson(response.body)
  if (!parsed.ok) {
    // 空响应视为成功（有的网关只回 204/空体）；非空且解析不了才是坏数据。
    return typeof response.body === 'string' && response.body.trim() === '' ? 'ok' : 'bad-response'
  }
  if (isPlainObject(parsed.value) && parsed.value.error) return 'bad-response'
  return 'ok'
}

/** 从检索响应里取出包数组。整批不是 JSON / 不是数组 / 无已知外壳 → 抛错（bad-response）。 */
function unwrapSearchBody(body) {
  const parsed = parseBodyJson(body)
  if (!parsed.ok) throw new Error('control-ledger remote: search response is not JSON')
  const value = parsed.value
  if (Array.isArray(value)) return value
  if (isPlainObject(value)) {
    for (const key of ['records', 'episodes', 'results', 'items', 'data']) {
      if (Array.isArray(value[key])) return value[key]
    }
  }
  throw new Error('control-ledger remote: search response is not a list')
}

/** 从单个检索条目里剥出包（兼容裸包 / `{fact}` / `{package}` / `{body}` 字符串）。 */
function unwrapSearchItem(item) {
  if (typeof item === 'string') {
    const parsed = parseBodyJson(item)
    if (!parsed.ok || !isPlainObject(parsed.value)) throw new Error('control-ledger remote: episode body is not a package')
    return parsed.value
  }
  if (!isPlainObject(item)) throw new Error('control-ledger remote: search item is not an object')
  for (const key of ['fact', 'package', 'record']) {
    if (isPlainObject(item[key])) return item[key]
  }
  if (typeof item.body === 'string') {
    const parsed = parseBodyJson(item.body)
    if (!parsed.ok || !isPlainObject(parsed.value)) throw new Error('control-ledger remote: episode body is not a package')
    return parsed.value
  }
  if (isPlainObject(item.body)) return item.body
  return item
}

// ---------------------------------------------------------------------------
// 无远端时的 no-op
// ---------------------------------------------------------------------------

function disabledSummary() {
  return { status: 'disabled', returned: 0, merged: 0, remoteOnly: 0, conflict: 0, rejected: 0 }
}

/** `enabled: false` 时返回的对象：不碰 fs / crypto / 网络，任何调用直接 `disabled`。 */
function makeDisabledRemote() {
  return {
    enabled: false,
    sealMode: 'sealed',
    send: async () => ({ status: 'disabled', queued: false }),
    flush: async () => ({ status: 'disabled', flushed: 0 }),
    search: async () => ({ records: [], remote: disabledSummary() }),
    stats: () => ({
      enabled: false,
      status: 'disabled',
      queued: 0,
      sent: 0,
      failed: 0,
      droppedOldest: 0,
      droppedCircuit: 0,
      droppedBad: 0,
      rejected: 0,
      consecutiveFailures: 0,
      circuitOpen: false,
      cooldownRemainingMs: 0,
      queueLimit: 0,
    }),
  }
}

// ---------------------------------------------------------------------------
// 远端客户端
// ---------------------------------------------------------------------------

function positiveInt(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback
}

/**
 * 建一个远端出口。
 *
 * @param {object} [options] - 即 `lib/config.js` 的 `remote` 一组：
 *   `enabled`（默认 false）、`url`、`searchUrl`（缺省取 `url`）、`timeoutMs`（默认 1200）、
 *   `queueLimit`（默认 200）、`sealMode`（默认 `'sealed'`）、`keyPath`（默认
 *   {@link DEFAULT_KEY_PATH}）、`kid`（默认 {@link DEFAULT_KID}）。
 *   另接受 `now` / `cooldownMs` / `retryDelaysMs` 供测试注入，默认分别为 `Date.now` / 60000 / [2000,8000]。
 * @returns {object} 客户端（`send` / `search` / `flush` / `stats`）。
 */
export function createRemote(options = {}) {
  if (options.enabled !== true) return makeDisabledRemote()

  const url = typeof options.url === 'string' ? options.url : ''
  const searchUrl = typeof options.searchUrl === 'string' && options.searchUrl !== '' ? options.searchUrl : url
  const timeoutMs = positiveInt(options.timeoutMs, 1200)
  const queueLimit = positiveInt(options.queueLimit, 200)
  const sealMode = options.sealMode === 'plain' ? 'plain' : 'sealed'
  const keyPath = typeof options.keyPath === 'string' && options.keyPath !== '' ? options.keyPath : DEFAULT_KEY_PATH
  const kid = typeof options.kid === 'string' && options.kid !== '' ? options.kid : DEFAULT_KID
  const now = typeof options.now === 'function' ? options.now : Date.now
  const cooldownMs = positiveInt(options.cooldownMs, 60000)
  const failureThreshold = positiveInt(options.failureThreshold, 3)
  const retryDelaysMs = Array.isArray(options.retryDelaysMs)
    ? options.retryDelaysMs.filter(delay => Number.isFinite(delay) && delay >= 0)
    : [2000, 8000]

  const state = {
    queue: [],
    sent: 0,
    failed: 0,
    droppedOldest: 0,
    droppedCircuit: 0,
    droppedBad: 0,
    rejected: 0,
    consecutiveFailures: 0,
    openUntil: 0,
    key: null,
  }

  function ensureKey() {
    if (state.key === null) state.key = loadOrCreateKey(keyPath)
    return state.key
  }

  function sealOptions() {
    return { key: sealMode === 'plain' ? undefined : ensureKey(), kid, sealMode }
  }

  function circuitOpen() {
    return state.openUntil > now()
  }

  function recordSuccess() {
    state.sent += 1
    state.consecutiveFailures = 0
    state.openUntil = 0
  }

  function recordFailure() {
    state.failed += 1
    state.consecutiveFailures += 1
    if (state.consecutiveFailures >= failureThreshold) {
      state.openUntil = now() + cooldownMs
    }
  }

  function enqueue(pkg) {
    if (state.queue.length >= queueLimit) {
      state.queue.shift()
      state.droppedOldest += 1
    }
    state.queue.push(pkg)
  }

  async function attemptSend(pkg) {
    const uuid = deriveUuid(factKeyOf(pkg.sessionId, pkg.seq))
    const payload = {
      uuid,
      name: `${pkg.category}/${pkg.subtype}`,
      source: 'text',
      source_description: 'control-ledger',
      reference_time: pkg.time,
      body: pkg,
    }
    let status = 'unreachable'
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      let response
      try {
        response = await postJson(url, payload, timeoutMs)
      } catch (error) {
        status = error && error.code === 'timeout' ? 'timeout' : 'unreachable'
        return { status }
      }
      status = classifyWriteResponse(response)
      if (status !== 'bad-response') return { status }
      const delay = retryDelaysMs[attempt]
      if (attempt < retryDelaysMs.length && delay > 0) await sleep(delay)
    }
    return { status }
  }

  async function flushQueue() {
    let flushed = 0
    while (state.queue.length > 0) {
      if (circuitOpen()) break
      const pkg = state.queue[0]
      const result = await attemptSend(pkg)
      if (result.status === 'ok') {
        state.queue.shift()
        recordSuccess()
        flushed += 1
      } else if (result.status === 'bad-response') {
        state.queue.shift()
        state.droppedBad += 1
        recordFailure()
      } else {
        recordFailure()
        break
      }
    }
    return flushed
  }

  async function send(fact) {
    if (circuitOpen()) {
      state.droppedCircuit += 1
      return { status: 'open-circuit', queued: false, dropped: true }
    }
    let pkg
    try {
      pkg = sealFact(fact, sealOptions())
    } catch (error) {
      state.rejected += 1
      return { status: 'bad-response', queued: false, rejected: true, error: error && error.message }
    }
    const result = await attemptSend(pkg)
    if (result.status === 'ok') {
      recordSuccess()
      await flushQueue()
      return { status: 'ok', queued: false }
    }
    if (result.status === 'bad-response') {
      state.droppedBad += 1
      recordFailure()
      return { status: 'bad-response', queued: false, dropped: true }
    }
    recordFailure()
    enqueue(pkg)
    return { status: result.status, queued: true }
  }

  async function search(query, localRecords = []) {
    const emptySummary = status => ({ status, returned: 0, merged: 0, remoteOnly: 0, conflict: 0, rejected: 0 })
    if (circuitOpen()) {
      return { records: [], remote: emptySummary('open-circuit') }
    }
    let response
    try {
      response = await postJson(searchUrl, { query }, timeoutMs)
    } catch (error) {
      recordFailure()
      return { records: [], remote: emptySummary(error && error.code === 'timeout' ? 'timeout' : 'unreachable') }
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      recordFailure()
      return { records: [], remote: emptySummary('unreachable') }
    }
    let list
    try {
      list = unwrapSearchBody(response.body)
    } catch {
      recordFailure()
      return { records: [], remote: emptySummary('bad-response') }
    }
    recordSuccess()

    const options = sealOptions()
    const records = []
    let rejected = 0
    for (const item of list) {
      try {
        const pkg = unwrapSearchItem(item)
        records.push(unsealFact(pkg, options))
      } catch {
        rejected += 1
      }
    }

    const localByKey = new Map()
    for (const record of localRecords) {
      try {
        localByKey.set(factKeyOf(record.sessionId, record.seq), record)
      } catch { /* 本地坏记录不参与冲突判定 */ }
    }
    let merged = 0
    let conflict = 0
    let remoteOnly = 0
    const remoteOnlyRecords = []
    for (const record of records) {
      const key = factKeyOf(record.sessionId, record.seq)
      const local = localByKey.get(key)
      if (local === undefined) {
        remoteOnly += 1
        remoteOnlyRecords.push(record)
      } else if (sameFact(local, record)) {
        merged += 1
      } else {
        conflict += 1
      }
    }

    return {
      records,
      remoteOnlyRecords,
      remote: {
        status: 'ok',
        returned: records.length,
        merged,
        remoteOnly,
        conflict,
        rejected,
      },
    }
  }

  function stats() {
    return {
      enabled: true,
      status: 'enabled',
      sealMode,
      queueLimit,
      queued: state.queue.length,
      sent: state.sent,
      failed: state.failed,
      droppedOldest: state.droppedOldest,
      droppedCircuit: state.droppedCircuit,
      droppedBad: state.droppedBad,
      rejected: state.rejected,
      consecutiveFailures: state.consecutiveFailures,
      circuitOpen: circuitOpen(),
      cooldownRemainingMs: Math.max(0, state.openUntil - now()),
    }
  }

  return { enabled: true, sealMode, send, search, flush: flushQueue, stats }
}
