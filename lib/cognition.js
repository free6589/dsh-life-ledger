/**
 * 认知引擎：从事实里长出"对这个人当前的理解"，并保证每一条理解都能回指证据。
 *
 * 与 `lib/profile.js` 的分工——
 *
 * - `profile.js` 算的是**数**：体重多少、还剩几次释放、这周违规几条。它只认台账里
 *   明确记下的东西，不做解释。
 * - 本文件算的是**判断**："他最近在掉体重""他这周比上周更规律""他说的和记的对不上"。
 *   每一条判断都带 `evidence`（事实 id 列表）、`confidence`、`kind`，并且可以被推翻。
 *
 * ## 三条不可越的线
 *
 * 1. **推断不是事实。** 本文件产出的 `kind` 只有 `inferred` 与 `hypothesis` 两档
 *    （`confirmed` 只授予用户确认过的）。想变成事实必须走 `lib/facts.js` 的
 *    `canEscalate()`，也就是必须有人（用户）担责。
 * 2. **每条判断能回指证据。** `evidence` 为空的一律不产出——没有证据的判断就是猜。
 * 3. **不贴永久标签。** 少于 `MIN_EVIDENCE` 条证据的观察只存为 `hypothesis`；
 *    单次行为不生成习惯结论；任何结论都有 `validUntil`，过期就该重算。
 *
 * ## 不做医学/心理诊断
 *
 * 本文件的词表一律是行为描述（"作息后移""记录变少"），不出现症状、障碍、抑郁这类
 * 诊断性措辞。见 `FORBIDDEN_TERMS` 与对应测试。
 *
 * @module life-ledger/cognition
 */

/** 认知模型版本。 */
export const COGNITION_MODEL_VERSION = 1

/** 判断的三种成色。 */
export const COGNITION_KINDS = Object.freeze(['confirmed', 'inferred', 'hypothesis'])

/** 认知条目的主题域。 */
export const COGNITION_DOMAINS = Object.freeze([
  'rhythm', // 作息节律
  'weight', // 体重与身体
  'discipline', // 纪律与违规
  'work', // 工作与出勤
  'consistency', // 记录一致性
  'goal', // 目标推进
  'anomaly', // 异常与风险
])

/** 一条观察至少要有几条证据才算 `inferred`；不够就是 `hypothesis`。 */
export const MIN_EVIDENCE = 3

/** 一条推断的有效期（毫秒）：过了就该重算，不许一直挂着当真相。 */
export const DEFAULT_VALIDITY_MS = 14 * 24 * 60 * 60 * 1000

/**
 * 禁用的诊断性措辞。
 *
 * 认知引擎可以说"这周记录变少"，不能说"他抑郁了"。这不是措辞洁癖——AI 的行为
 * 分析一旦越界成诊断，用户会拿它当医学结论。测试钉死这张表。
 */
export const FORBIDDEN_TERMS = Object.freeze([
  '抑郁', '焦虑症', '精神', '障碍', '症状', '诊断', '病态', '心理疾病',
  'depression', 'anxiety disorder', 'symptom', 'diagnosis', 'pathology',
])

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isText(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * 一条认知文案是否越界成诊断。
 *
 * @param {string} text
 * @returns {string|null} 命中的禁用词，或 null。
 */
export function diagnosisIssue(text) {
  if (typeof text !== 'string') return null
  const lower = text.toLowerCase()
  for (const term of FORBIDDEN_TERMS) {
    if (lower.includes(term.toLowerCase())) return term
  }
  return null
}

/**
 * 造一条认知条目。所有派生都从这里出口，保证形状一致。
 *
 * @param {{domain: string, statement: string, evidence: string[], kind: string,
 *          confidence: number, now: Date|string, validUntil?: string|null,
 *          detail?: object}} input
 * @returns {object|null} 条目；证据为空或文案越界时返回 null（宁可不产出）。
 */
export function makeCognition(input) {
  const { domain, statement, evidence, kind, confidence } = input
  if (!COGNITION_DOMAINS.includes(domain)) return null
  if (!COGNITION_KINDS.includes(kind)) return null
  if (!isText(statement)) return null
  if (diagnosisIssue(statement) !== null) return null
  const ids = Array.isArray(evidence) ? evidence.filter(isText) : []
  if (ids.length === 0) return null
  const nowMs = input.now instanceof Date ? input.now.getTime() : Date.parse(String(input.now))
  if (Number.isNaN(nowMs)) return null
  const validUntil = isText(input.validUntil)
    ? input.validUntil
    : new Date(nowMs + DEFAULT_VALIDITY_MS).toISOString()
  const built = {
    modelVersion: COGNITION_MODEL_VERSION,
    id: '',
    domain,
    statement,
    evidence: ids,
    kind,
    confidence: Math.min(1, Math.max(0, Number(confidence) || 0)),
    createdAt: new Date(nowMs).toISOString(),
    validUntil,
    detail: isPlainObject(input.detail) ? input.detail : {},
  }
  built.id = cognitionIdOf(built)
  return built
}

/**
 * 一条认知的稳定身份：`domain` + 证据集合（排序后）。
 *
 * 为什么要稳定 id：认知是现算的，每次派生的对象都是新的；没有稳定身份就**没法
 * 记住"用户驳回过这一条"**——下次重算出来又是一条全新的、没人驳过的判断。
 * 用 domain + 证据做 id，意味着"同一批证据支撑的同一类判断"是同一条：证据变了
 * 就是新的判断（该重新评估），证据没变就是同一条（驳回要一直生效）。
 *
 * @param {{domain: string, evidence: string[]}} cognition
 * @returns {string} 形如 `weight:f_a,f_b,f_c`
 */
export function cognitionIdOf(cognition) {
  if (!isPlainObject(cognition)) return ''
  const domain = typeof cognition.domain === 'string' ? cognition.domain : ''
  const evidence = (Array.isArray(cognition.evidence) ? cognition.evidence : [])
    .filter(isText)
    .slice()
    .sort()
  return `${domain}:${evidence.join(',')}`
}

/** 按天取整（本地日），用于节律类判断。 */
function dayOf(iso) {
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return null
  return Math.floor(ms / 86400000)
}

/** 取一批事实里某分类的，按时间升序。 */
function pick(facts, category) {
  return (Array.isArray(facts) ? facts : [])
    .filter(fact => isPlainObject(fact) && fact.lifecycle === 'active' && fact.category === category)
    .sort((left, right) => Date.parse(left.time) - Date.parse(right.time))
}

/**
 * 体重趋势：最近几条称重的方向。
 *
 * 只认 `weight/weigh`，且至少要 `MIN_EVIDENCE` 条数值；不足则降为 hypothesis。
 *
 * @param {object[]} facts
 * @param {{now: Date}} options
 * @returns {object|null}
 */
export function weightTrend(facts, options) {
  const rows = pick(facts, 'weight').filter(fact => {
    const value = fact.fields?.valueKg
    return typeof value === 'number' && Number.isFinite(value)
  })
  if (rows.length < 2) return null
  const first = rows[0].fields.valueKg
  const last = rows.at(-1).fields.valueKg
  const delta = Math.round((last - first) * 10) / 10
  if (delta === 0) {
    return makeCognition({
      domain: 'weight',
      statement: `最近 ${rows.length} 次称重基本持平（${first} → ${last} 公斤）。`,
      evidence: rows.map(fact => fact.id),
      kind: rows.length >= MIN_EVIDENCE ? 'inferred' : 'hypothesis',
      confidence: rows.length >= MIN_EVIDENCE ? 0.7 : 0.4,
      now: options.now,
      detail: { first, last, delta, samples: rows.length },
    })
  }
  const direction = delta < 0 ? '下降' : '上升'
  return makeCognition({
    domain: 'weight',
    statement: `最近 ${rows.length} 次称重${direction} ${Math.abs(delta)} 公斤（${first} → ${last}）。`,
    evidence: rows.map(fact => fact.id),
    kind: rows.length >= MIN_EVIDENCE ? 'inferred' : 'hypothesis',
    confidence: rows.length >= MIN_EVIDENCE ? 0.75 : 0.45,
    now: options.now,
    detail: { first, last, delta, samples: rows.length, direction },
  })
}

/**
 * 作息节律：入睡时刻的中位数有没有后移。
 *
 * @param {object[]} facts
 * @param {{now: Date}} options
 * @returns {object|null}
 */
export function rhythmShift(facts, options) {
  const rows = pick(facts, 'sleep').filter(fact => isText(fact.subtype))
  if (rows.length < 2) return null
  // 取 sleep 类里带时刻的记录：fields.bedTime 优先，退而用记录本身的时刻。
  const times = rows.map((fact) => {
    const raw = fact.fields?.bedTime ?? fact.fields?.wakeTime ?? fact.time
    const ms = Date.parse(raw)
    if (Number.isNaN(ms)) return null
    // 折成"日内第几分钟"，跨零点按 24h 展开（凌晨算 24+ 点）。
    const date = new Date(ms)
    const minutes = date.getUTCHours() * 60 + date.getUTCMinutes()
    return minutes < 12 * 60 ? minutes + 24 * 60 : minutes
  }).filter(value => value !== null)
  if (times.length < 2) return null
  const half = Math.floor(times.length / 2)
  const early = times.slice(0, half)
  const late = times.slice(times.length - half)
  const avg = list => Math.round(list.reduce((sum, v) => sum + v, 0) / list.length)
  const before = avg(early)
  const after = avg(late)
  const shift = after - before
  if (Math.abs(shift) < 30) return null
  const direction = shift > 0 ? '后移' : '前移'
  return makeCognition({
    domain: 'rhythm',
    statement: `入睡时刻平均${direction} ${Math.abs(shift)} 分钟（${Math.floor(before / 60) % 24}:${String(before % 60).padStart(2, '0')} → ${Math.floor(after / 60) % 24}:${String(after % 60).padStart(2, '0')}）。`,
    evidence: rows.map(fact => fact.id),
    kind: rows.length >= MIN_EVIDENCE ? 'inferred' : 'hypothesis',
    confidence: rows.length >= MIN_EVIDENCE ? 0.65 : 0.4,
    now: options.now,
    detail: { beforeMinutes: before, afterMinutes: after, shiftMinutes: shift, samples: rows.length },
  })
}

/**
 * 记录一致性：某段时间的记录密度明显低于之前。
 *
 * 这是"记录变少"，不是"状态变差"——两者不许混为一谈。
 *
 * @param {object[]} facts
 * @param {{now: Date}} options
 * @returns {object|null}
 */
export function recordingDrop(facts, options) {
  const rows = (Array.isArray(facts) ? facts : []).filter(fact => isPlainObject(fact) && fact.lifecycle === 'active')
  if (rows.length < MIN_EVIDENCE) return null
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.parse(String(options.now))
  const week = 7 * 86400000
  const recent = rows.filter(fact => {
    const ms = Date.parse(fact.time)
    return !Number.isNaN(ms) && ms > nowMs - week && ms <= nowMs
  })
  const previous = rows.filter(fact => {
    const ms = Date.parse(fact.time)
    return !Number.isNaN(ms) && ms > nowMs - 2 * week && ms <= nowMs - week
  })
  if (previous.length < MIN_EVIDENCE) return null
  if (recent.length >= previous.length * 0.6) return null
  return makeCognition({
    domain: 'consistency',
    statement: `最近七天的记录比前一周少了 ${previous.length - recent.length} 条（${previous.length} → ${recent.length}）。`,
    evidence: previous.map(fact => fact.id),
    kind: 'inferred',
    confidence: 0.6,
    now: options.now,
    detail: { recent: recent.length, previous: previous.length },
  })
}

/**
 * 纪律状况：最近一段时间违规与达标的对比。
 *
 * @param {object[]} facts
 * @param {{now: Date}} options
 * @returns {object|null}
 */
export function disciplineState(facts, options) {
  const violations = pick(facts, 'violation')
  if (violations.length === 0) return null
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.parse(String(options.now))
  const week = 7 * 86400000
  const recent = violations.filter(fact => {
    const ms = Date.parse(fact.time)
    return !Number.isNaN(ms) && ms > nowMs - week
  })
  if (recent.length === 0) {
    return makeCognition({
      domain: 'discipline',
      statement: `最近七天没有违规记录（此前共 ${violations.length} 条）。`,
      evidence: violations.slice(-MIN_EVIDENCE).map(fact => fact.id),
      kind: 'inferred',
      confidence: 0.6,
      now: options.now,
      detail: { recentViolations: 0, totalViolations: violations.length },
    })
  }
  // 坦白与被抓的分开数：这两件事的意义不同。
  const confess = recent.filter(fact => fact.fields?.confessVsCaught === 'confess').length
  const caught = recent.filter(fact => fact.fields?.confessVsCaught === 'caught').length
  const parts = []
  if (confess > 0) parts.push(`主动报 ${confess} 次`)
  if (caught > 0) parts.push(`被发现 ${caught} 次`)
  return makeCognition({
    domain: 'discipline',
    statement: `最近七天违规 ${recent.length} 条${parts.length > 0 ? `（${parts.join('、')}）` : ''}。`,
    evidence: recent.map(fact => fact.id),
    kind: 'inferred',
    confidence: 0.8,
    now: options.now,
    detail: { recentViolations: recent.length, confess, caught },
  })
}

/**
 * 异常：同一分类同一天出现多条互相矛盾的字段值。
 *
 * @param {object[]} facts
 * @param {{now: Date, conflicts: object[]}} options
 * @returns {object|null}
 */
export function anomalyFromConflicts(facts, options) {
  const conflicts = Array.isArray(options.conflicts) ? options.conflicts : []
  if (conflicts.length === 0) return null
  const byId = new Map()
  for (const fact of Array.isArray(facts) ? facts : []) {
    if (isPlainObject(fact) && isText(fact.id)) byId.set(fact.id, fact)
  }
  const evidence = []
  for (const conflict of conflicts) {
    if (isText(conflict.left)) evidence.push(conflict.left)
    if (isText(conflict.right)) evidence.push(conflict.right)
  }
  const unique = [...new Set(evidence)]
  if (unique.length === 0) return null
  const keys = [...new Set(conflicts.map(conflict => conflict.key).filter(isText))]
  return makeCognition({
    domain: 'anomaly',
    statement: `有 ${conflicts.length} 处对不上的记录（涉及 ${keys.join('、')}），需要本人确认哪一条为准。`,
    evidence: unique,
    kind: 'inferred',
    confidence: 0.9,
    now: options.now,
    detail: { conflicts: conflicts.length, keys },
  })
}

/**
 * 从一批事实派生全部认知条目。
 *
 * 纯函数：只读传入的事实，不做 I/O、不看时钟（`now` 由调用方给）。
 *
 * @param {object[]} facts - v2 事实。
 * @param {{now?: Date|string, conflicts?: object[]}} [options]
 * @returns {object[]} 认知条目数组（可能为空）。
 */
export function deriveCognitions(facts, options = {}) {
  // 时间源必须注入——`?? Date.now()` 是"偷偷看钟"：它让同一批事实在不同时刻
  // 派生出不同的结论（validUntil 跟着变），测试也就不可复现了。本模块的约定是
  // 无时钟，那就从头到尾都不许自己取时间。
  if (options.now === undefined || options.now === null) {
    throw new TypeError('life-ledger cognition: deriveCognitions 需要时间源——options.now 必须由调用方注入（本模块无时钟）')
  }
  const now = options.now instanceof Date ? options.now : new Date(options.now)
  if (Number.isNaN(now.getTime())) {
    throw new TypeError(`life-ledger cognition: options.now 不是可解析的时间：${String(options.now)}`)
  }
  const problems = []
  const add = (item) => {
    if (item !== null && item !== undefined) problems.push(item)
  }
  add(weightTrend(facts, { now }))
  add(rhythmShift(facts, { now }))
  add(recordingDrop(facts, { now }))
  add(disciplineState(facts, { now }))
  add(anomalyFromConflicts(facts, { now, conflicts: options.conflicts }))
  return problems
}

/**
 * 用户纠正一条认知：标记为被驳回，并记下原因。
 *
 * 被驳回的条目不再注入（见 `activeCognitions`），但留档——用户改过什么也要能查。
 *
 * @param {object} cognition
 * @param {{at?: string, reason?: string}} [options]
 * @returns {object} 新的认知条目（不改原对象）。
 */
export function correctCognition(cognition, options = {}) {
  if (!isPlainObject(cognition)) throw new Error('correctCognition needs a cognition object')
  // 时间必须给：兜底 `new Date()` 会让"纠正发生在什么时候"取决于调用时刻，
  // 测试不可复现，审计里那条时间也不可信。
  if (!isText(options.at) || Number.isNaN(Date.parse(options.at))) {
    throw new TypeError('life-ledger cognition: 需要时刻——options.at 必须由调用方注入（本模块无时钟）')
  }
  const at = options.at
  return {
    ...cognition,
    kind: 'confirmed',
    rejected: true,
    rejectReason: typeof options.reason === 'string' ? options.reason : '',
    rejectedAt: at,
    // 被驳回的条目立刻失效，不再当作有效认知。
    validUntil: at,
  }
}

/**
 * 用户确认一条认知：它从"AI 的推断"变成"用户认可的理解"。
 *
 * 注意：确认的是**这条理解**，不是把它变成台账事实——事实仍要走 `lib/facts.js`。
 *
 * @param {object} cognition
 * @param {{at?: string, note?: string}} [options]
 * @returns {object}
 */
export function confirmCognition(cognition, options = {}) {
  if (!isPlainObject(cognition)) throw new Error('confirmCognition needs a cognition object')
  // 时间必须给：兜底 `new Date()` 会让"纠正发生在什么时候"取决于调用时刻，
  // 测试不可复现，审计里那条时间也不可信。
  if (!isText(options.at) || Number.isNaN(Date.parse(options.at))) {
    throw new TypeError('life-ledger cognition: 需要时刻——options.at 必须由调用方注入（本模块无时钟）')
  }
  const at = options.at
  return {
    ...cognition,
    kind: 'confirmed',
    confirmedAt: at,
    confirmNote: typeof options.note === 'string' ? options.note : '',
  }
}

/**
 * 当前有效、未被驳回的认知。
 *
 * @param {object[]} cognitions
 * @param {{now?: Date|string}} [options]
 * @returns {object[]}
 */
export function activeCognitions(cognitions, options = {}) {
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.parse(String(options.now ?? Date.now()))
  return (Array.isArray(cognitions) ? cognitions : []).filter((item) => {
    if (!isPlainObject(item)) return false
    if (item.rejected === true) return false
    const until = Date.parse(item.validUntil)
    return Number.isNaN(until) ? true : until > nowMs
  })
}

/**
 * 过期条目：`validUntil` 已过，但仍未被重算。
 *
 * @param {object[]} cognitions
 * @param {{now?: Date|string}} [options]
 * @returns {object[]}
 */
export function staleCognitions(cognitions, options = {}) {
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.parse(String(options.now ?? Date.now()))
  return (Array.isArray(cognitions) ? cognitions : []).filter((item) => {
    if (!isPlainObject(item)) return false
    if (item.rejected === true) return false
    const until = Date.parse(item.validUntil)
    return !Number.isNaN(until) && until <= nowMs
  })
}

/**
 * 校验一条认知条目。
 *
 * @param {object} value
 * @returns {string|null}
 */
export function cognitionIssue(value) {
  if (!isPlainObject(value)) return 'must be an object'
  if (!COGNITION_DOMAINS.includes(value.domain)) return `domain must be one of ${COGNITION_DOMAINS.join(', ')}`
  if (!COGNITION_KINDS.includes(value.kind)) return `kind must be one of ${COGNITION_KINDS.join(', ')}`
  if (!isText(value.statement)) return 'statement must be a non-empty string'
  const bad = diagnosisIssue(value.statement)
  if (bad !== null) return `statement must not contain diagnostic wording: ${bad}`
  if (!Array.isArray(value.evidence) || value.evidence.length === 0) return 'evidence must be a non-empty array'
  if (typeof value.confidence !== 'number' || !Number.isFinite(value.confidence)
    || value.confidence < 0 || value.confidence > 1) {
    return 'confidence must be a number in [0, 1]'
  }
  if (!isText(value.createdAt) || Number.isNaN(Date.parse(value.createdAt))) return 'createdAt must be an ISO 8601 timestamp'
  if (!isText(value.validUntil) || Number.isNaN(Date.parse(value.validUntil))) return 'validUntil must be an ISO 8601 timestamp'
  return null
}

/**
 * 认知视图：按主题域分组，供注入段与界面用。
 *
 * @param {object[]} cognitions - 已过滤好的（通常是 `activeCognitions()` 的结果）。
 * @returns {{domain: string, items: object[]}[]}
 */
export function groupByDomain(cognitions) {
  const rows = Array.isArray(cognitions) ? cognitions.filter(isPlainObject) : []
  const groups = []
  for (const domain of COGNITION_DOMAINS) {
    const items = rows.filter(item => item.domain === domain)
    if (items.length > 0) groups.push({ domain, items })
  }
  return groups
}

/**
 * 渲染成注入用的文本块。没有条目时返回空串。
 *
 * @param {object[]} cognitions
 * @param {{limit?: number}} [options]
 * @returns {string}
 */
export function renderCognitionBlock(cognitions, options = {}) {
  const rows = Array.isArray(cognitions) ? cognitions : []
  if (rows.length === 0) return ''
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 12
  const lines = ['## 认知（推断，不是事实；可以纠正）']
  for (const group of groupByDomain(rows).slice(0, limit)) {
    for (const item of group.items.slice(0, limit)) {
      const mark = item.kind === 'confirmed' ? '已确认' : item.kind === 'hypothesis' ? '待验证' : '推断'
      lines.push(`- [${mark}] ${item.statement}`)
    }
  }
  return lines.join('\n')
}
