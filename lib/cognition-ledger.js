/**
 * 认知纠正簿：记住"用户驳回过哪一条"，让驳回长期生效。
 *
 * ## 为什么需要单独一份
 *
 * 认知是现算的（`deriveCognitions` 每轮从事实重派生），每次产出的都是新对象。
 * 用户驳回了一条判断，如果只改对象，下一轮重算又出来一条一模一样的、没人驳过
 * 的判断——用户的纠正被系统静默抹掉了。
 *
 * 所以驳回要**按身份记住**：身份是 `cognitionIdOf()`（domain + 证据集合）。
 * 证据没变的同一类判断算同一条，驳回一直生效；证据变了就是新的判断，该重新评估。
 *
 * ## 三种处置
 *
 * - `reject`：这条判断是错的。不再注入。
 * - `confirm`：这条判断对的。它的 `kind` 可以升到 `confirmed`。
 * - `pin`：先留着这条，别因为证据时效过期就不念了。
 *
 * ## 只存处置，不存判断本身
 *
 * 判断的正文（statement / detail）不落盘——它由事实派生，存盘只会带来"簿上写着
 * A、事实说的是 B"。这里只存"哪条判断被怎么处置了、什么时候、为什么"。
 *
 * @module life-ledger/cognition-ledger
 */

// cognition.js 没有任何 import，所以这条依赖不会成环。
import { cognitionIdOf } from './cognition.js'

/** 认知纠正簿的版本。 */
export const COGNITION_LEDGER_VERSION = 1

/** 三种处置。 */
export const DISPOSITIONS = Object.freeze(['reject', 'confirm', 'pin'])

const UUID_OR_STAMP = /^[a-z]+:[0-9A-Za-z_:,.\-]+$/u

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isText(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * 造一条处置记录。
 *
 * @param {{cognitionId: string, disposition: string, at: string, reason?: string}} input
 * @returns {object}
 */
export function dispositionOf(input = {}) {
  if (!isText(input.at) || Number.isNaN(Date.parse(input.at))) {
    throw new TypeError('life-ledger cognition-ledger: 需要时刻——input.at 必须由调用方注入（本模块无时钟）')
  }
  return {
    ledgerVersion: COGNITION_LEDGER_VERSION,
    cognitionId: String(input.cognitionId ?? ''),
    disposition: DISPOSITIONS.includes(input.disposition) ? input.disposition : 'reject',
    at: input.at,
    reason: typeof input.reason === 'string' ? input.reason : '',
  }
}

/**
 * 校验一条处置记录。
 *
 * @param {object} value
 * @returns {string|null}
 */
export function dispositionIssue(value) {
  if (!isPlainObject(value)) return 'must be an object'
  if (!isText(value.cognitionId)) return 'cognitionId must be a non-empty string'
  if (!UUID_OR_STAMP.test(value.cognitionId)) return `cognitionId looks wrong: ${value.cognitionId}`
  if (!DISPOSITIONS.includes(value.disposition)) return `disposition must be one of ${DISPOSITIONS.join(', ')}`
  if (!isText(value.at) || Number.isNaN(Date.parse(value.at))) return 'at must be an ISO 8601 timestamp'
  if (typeof value.reason !== 'string') return 'reason must be a string'
  // 驳回必须说为什么——"我不认这条"和"我不想看见这条"是两件事。
  if (value.disposition === 'reject' && !isText(value.reason)) {
    return 'a rejected cognition must say why'
  }
  return null
}

/**
 * 把一批认知按处置簿过滤/改写。
 *
 * @param {object[]} cognitions - `deriveCognitions()` 的产出。
 * @param {object[]} dispositions - 处置簿里的记录。
 * @param {{now: string|Date}} options - 时间源（`pin` 要看是否仍有效）。
 * @returns {object[]} 过滤后的认知：驳回的去掉，确认的升格，pin 的续期。
 */
export function applyDispositions(cognitions, dispositions, options = {}) {
  if (options.now === undefined || options.now === null) {
    throw new TypeError('life-ledger cognition-ledger: applyDispositions 需要时间源——options.now 必须由调用方注入')
  }
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.parse(String(options.now))
  if (Number.isNaN(nowMs)) throw new TypeError(`life-ledger cognition-ledger: options.now 不可解析：${String(options.now)}`)

  const rows = (Array.isArray(cognitions) ? cognitions : []).filter(isPlainObject)
  const book = new Map()
  for (const entry of (Array.isArray(dispositions) ? dispositions : [])) {
    if (!isPlainObject(entry)) continue
    // 同一身份被处置多次：以最后一次为准（用户改了主意的情形）。
    const existing = book.get(entry.cognitionId)
    const atMs = Date.parse(entry.at)
    if (existing === undefined || (Number.isFinite(atMs) && atMs >= Date.parse(existing.at))) {
      book.set(entry.cognitionId, entry)
    }
  }

  const out = []
  for (const item of rows) {
    const entry = book.get(item.id ?? cognitionIdOf(item))
    if (entry === undefined) {
      out.push(item)
      continue
    }
    if (entry.disposition === 'reject') continue
    if (entry.disposition === 'confirm') {
      // 确认把判断升格：它不再是"推断"，而是"用户认过的"。
      out.push({ ...item, kind: 'confirmed', confirmed: true, confirmedAt: entry.at })
      continue
    }
    // pin：不因为时效过期就不念。续到"从现在起再一个默认有效期"。
    const pinned = { ...item, pinned: true }
    if (Date.parse(item.validUntil) <= nowMs) {
      pinned.validUntil = new Date(nowMs + 14 * 86400000).toISOString()
    }
    out.push(pinned)
  }
  return out
}
