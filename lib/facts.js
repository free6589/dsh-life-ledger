/**
 * 事实模型 v2：可追溯、可分层、可修正、可软删除、可导出。
 *
 * 本文件是纯函数模块——不读盘、不联网、不调模型、不引第三方包。落盘仍由
 * `lib/memory.js` 负责，这里只定义"一条事实长什么样"以及围绕它的操作。
 *
 * ## 为什么不直接把 v1 的十键改掉
 *
 * v1 的十键（sessionId / seq / time / category / subtype / role / about / fields /
 * summary / frameworkVersion）是**台账流水**：一条消息归成一行，够用，但答不了数字
 * 大脑要问的问题——这条是哪来的？是用户说的还是我猜的？改过吗？还能不能用？
 *
 * v2 在十键之上**只增不改**：旧键仍在顶层、旧值原样保留，新字段增量添加。这样
 * 存量行读回来不需要迁移，`factIssue()` 对旧行仍判通过（新字段缺就补默认值）。
 *
 * ## 五类认识论（epistemic）
 *
 * 这是本模型最要紧的一条线——**事实与推断必须分层，推断不得冒充事实**：
 *
 * - `stated`：用户明确表达的（"我要减肥到 60 公斤"）。
 * - `reported`：用户报告的实际经历（"早上称了 70.3 公斤"）。
 * - `extracted`：系统从原文提取的（正则抽出的体重数值）。
 * - `inferred`：AI 根据事实推导的判断（"他最近体重在降"）。
 * - `hypothesis`：尚未验证的假设（"他最近压力大"）。
 *
 * 前三类是**证据**，后两类是**解释**。`hypothesis` 永远不得自动升格为证据类：
 * 升级只能由用户确认（`confirmFact`）或新的证据事实替代它（`reviseFact`）。
 *
 * ## 生命周期
 *
 * - `active`：正常可用。
 * - `superseded`：被更新的事实取代（旧事实留着做历史）。
 * - `tombstoned`：用户要求删除（软删，检索不可见，审计可见）。
 *
 * @module life-ledger/facts
 */

/** 模型版本号：写进每条事实的 `modelVersion`，读侧据此判断要不要补默认值。 */
export const FACT_MODEL_VERSION = 2

/** 五类认识论，按"证据强度"从强到弱排列。 */
export const EPISTEMIC_KINDS = Object.freeze([
  'stated',
  'reported',
  'extracted',
  'inferred',
  'hypothesis',
])

/** 证据类：可以由原文直接支撑的三类。 */
export const EVIDENCE_KINDS = Object.freeze(['stated', 'reported', 'extracted'])

/** 解释类：由 AI 推导的两类，不得冒充证据。 */
export const INTERPRETATION_KINDS = Object.freeze(['inferred', 'hypothesis'])

/** 生命周期状态。 */
export const LIFECYCLE_STATES = Object.freeze(['active', 'superseded', 'tombstoned'])

/** 事实来源的种类。 */
export const SOURCE_KINDS = Object.freeze([
  'user-message', // DSH 会话里的用户发言
  'assistant-message', // 模型回复
  'tool-result', // 插件工具执行结果
  'manual-entry', // 用户手动录入
  'external', // 用户授权的外部数据源
  'derived', // 由其他事实派生
])

const EPISTEMIC = new Set(EPISTEMIC_KINDS)
const LIFECYCLE = new Set(LIFECYCLE_STATES)
const SOURCES = new Set(SOURCE_KINDS)

/** 可信度区间。 */
export const MIN_CONFIDENCE = 0
export const MAX_CONFIDENCE = 1

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isText(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * 该认识论类别是否属于证据类。
 *
 * @param {string} kind - 一个 `EPISTEMIC_KINDS` 里的值。
 * @returns {boolean}
 */
export function isEvidence(kind) {
  return EVIDENCE_KINDS.includes(kind)
}

/**
 * 该认识论类别是否属于解释类。
 *
 * @param {string} kind
 * @returns {boolean}
 */
export function isInterpretation(kind) {
  return INTERPRETATION_KINDS.includes(kind)
}

/**
 * 一次认识论升格的合法性判定——本模型的核心硬规则。
 *
 * 允许的方向只有三种：
 *
 * 1. 同级不变（`stated → stated`）。
 * 2. 解释类之间互转（`inferred ↔ hypothesis`，都是解释，谁也不能当证据）。
 * 3. **由用户确认**导致的升格（`hypothesis / inferred → stated / reported`），
 *    必须带 `by: 'user'`。
 *
 * 一切"系统自己把假设变成事实"的路径都返回 `false`。
 *
 * @param {string} from - 当前类别。
 * @param {string} to - 目标类别。
 * @param {{by?: string}} [options] - 谁发起的这次变更。
 * @returns {{ok: boolean, reason: string}}
 */
export function canEscalate(from, to, options = {}) {
  if (!EPISTEMIC.has(from)) return { ok: false, reason: `unknown epistemic kind: ${String(from)}` }
  if (!EPISTEMIC.has(to)) return { ok: false, reason: `unknown epistemic kind: ${String(to)}` }
  if (from === to) return { ok: true, reason: 'no change' }
  // 解释类之间互转：允许。两者都不是证据，换一种说法不改变"这是解释"。
  if (isInterpretation(from) && isInterpretation(to)) return { ok: true, reason: 'interpretation to interpretation' }
  // 证据类之间的互转（stated ↔ reported ↔ extracted）：允许，都是原文支撑的，
  // 只是细分来源不同。
  if (isEvidence(from) && isEvidence(to)) return { ok: true, reason: 'evidence to evidence' }
  // 解释 → 证据：这一步必须有人担责，只认用户。
  if (isInterpretation(from) && isEvidence(to)) {
    if (options.by === 'user') return { ok: true, reason: 'user-confirmed' }
    return { ok: false, reason: 'interpretation cannot become evidence without user confirmation' }
  }
  // 证据 → 解释：降级本身不丢信息，但会削弱可追溯性，允许并记录原因。
  if (isEvidence(from) && isInterpretation(to)) return { ok: true, reason: 'evidence demoted to interpretation' }
  return { ok: false, reason: `unsupported transition: ${from} -> ${to}` }
}

/**
 * 把一条 v1 流水（十键）补成 v2 事实。
 *
 * 旧行缺的新字段一律取保守默认值：`epistemic: 'extracted'`（关键词/模型抽出来的）、
 * `confidence: 0.5`（中等）、`confirmed: false`、`lifecycle: 'active'`、
 * `revisions: []`。**不猜**——没有证据表明它是用户明说的，就不标 `stated`。
 *
 * @param {object} fact - v1 或 v2 的事实对象。
 * @param {{now?: string|Date}} [options] - 当前时刻（补 `recordedAt` 用）。
 * @returns {object} v2 事实。
 */
export function upgradeFact(fact, options = {}) {
  const at = options.now instanceof Date
    ? options.now.toISOString()
    : typeof options.now === 'string' && options.now !== '' ? options.now : null
  if (!isPlainObject(fact)) throw new Error('upgradeFact needs a fact object')
  const epistemic = EPISTEMIC.has(fact.epistemic) ? fact.epistemic : 'extracted'
  const confidence = isFiniteNumber(fact.confidence)
    ? Math.min(MAX_CONFIDENCE, Math.max(MIN_CONFIDENCE, fact.confidence))
    : 0.5
  return {
    // —— v1 十键，原样保留 ——
    sessionId: fact.sessionId,
    seq: fact.seq,
    time: fact.time,
    category: fact.category,
    subtype: fact.subtype,
    role: fact.role,
    about: fact.about,
    fields: isPlainObject(fact.fields) ? fact.fields : {},
    summary: typeof fact.summary === 'string' ? fact.summary : '',
    frameworkVersion: fact.frameworkVersion,
    // —— v2 增量 ——
    modelVersion: FACT_MODEL_VERSION,
    id: isText(fact.id) ? fact.id : factIdOf(fact.sessionId, fact.seq),
    source: SOURCES.has(fact.source) ? fact.source : defaultSourceOf(fact.role),
    sourceRef: isPlainObject(fact.sourceRef) ? fact.sourceRef : { kind: 'session' },
    recordedAt: isText(fact.recordedAt) ? fact.recordedAt : (at ?? fact.time),
    validFrom: isText(fact.validFrom) ? fact.validFrom : fact.time,
    validTo: isText(fact.validTo) ? fact.validTo : null,
    confidence,
    epistemic,
    confirmed: fact.confirmed === true,
    revisions: Array.isArray(fact.revisions) ? fact.revisions.map(entry => ({ ...entry })) : [],
    lifecycle: LIFECYCLE.has(fact.lifecycle) ? fact.lifecycle : 'active',
    supersededBy: isText(fact.supersededBy) ? fact.supersededBy : null,
    entities: Array.isArray(fact.entities) ? [...fact.entities] : [],
  }
}

/**
 * 事实 id：由会话 id 与序号派生，稳定且幂等。
 *
 * 不引 uuid 包——`sessionId` + `seq` 已经唯一，拼起来足够。取前 8 位会话 id 再加
 * 完整序号，短到能读、长到不撞（同一会话内 seq 唯一）。
 *
 * @param {string} sessionId
 * @param {number} seq
 * @returns {string}
 */
export function factIdOf(sessionId, seq) {
  const head = String(sessionId ?? '').replace(/^session-/u, '').slice(0, 8)
  return `f_${head}_${String(seq)}`
}

/**
 * 角色到默认来源的映射。旧行只有 `role`，没有 `source`。
 *
 * @param {string} role - `user` 或 `assistant`。
 * @returns {string} 一个 `SOURCE_KINDS` 里的值。
 */
function defaultSourceOf(role) {
  if (role === 'user') return 'user-message'
  if (role === 'assistant') return 'assistant-message'
  return 'derived'
}

/**
 * 校验一条 v2 事实。返回 `null` 表示通过，否则返回问题描述。
 *
 * 与 `lib/memory.js` 的 `factIssue()` 的关系：那个管**落盘边界**（v1 十键是底线），
 * 这个管**模型完整度**（v2 字段是否自洽）。两者都在 put 之前跑，各管一摊。
 *
 * @param {object} value
 * @returns {string|null}
 */
export function factV2Issue(value) {
  if (!isPlainObject(value)) return 'must be an object'
  if (!isText(value.id)) return 'id must be a non-empty string'
  if (!SOURCES.has(value.source)) return `source must be one of ${SOURCE_KINDS.join(', ')}`
  if (!isText(value.recordedAt) || Number.isNaN(Date.parse(value.recordedAt))) {
    return 'recordedAt must be an ISO 8601 timestamp'
  }
  if (!isText(value.validFrom) || Number.isNaN(Date.parse(value.validFrom))) {
    return 'validFrom must be an ISO 8601 timestamp'
  }
  if (value.validTo !== null && (!isText(value.validTo) || Number.isNaN(Date.parse(value.validTo)))) {
    return 'validTo must be null or an ISO 8601 timestamp'
  }
  if (!isFiniteNumber(value.confidence) || value.confidence < MIN_CONFIDENCE || value.confidence > MAX_CONFIDENCE) {
    return `confidence must be a number in [${MIN_CONFIDENCE}, ${MAX_CONFIDENCE}]`
  }
  if (!EPISTEMIC.has(value.epistemic)) return `epistemic must be one of ${EPISTEMIC_KINDS.join(', ')}`
  if (typeof value.confirmed !== 'boolean') return 'confirmed must be a boolean'
  if (!Array.isArray(value.revisions)) return 'revisions must be an array'
  if (!LIFECYCLE.has(value.lifecycle)) return `lifecycle must be one of ${LIFECYCLE_STATES.join(', ')}`
  if (value.supersededBy !== null && !isText(value.supersededBy)) return 'supersededBy must be null or a non-empty string'
  if (!Array.isArray(value.entities)) return 'entities must be an array'
  // 生命周期与结项字段是一件事的两面。
  if (value.lifecycle === 'superseded' && !isText(value.supersededBy)) {
    return 'superseded facts must name supersededBy'
  }
  if (value.lifecycle !== 'superseded' && isText(value.supersededBy)) {
    return 'only superseded facts may carry supersededBy'
  }
  return null
}

/**
 * 修正一条事实：改值，并把旧值写进 `revisions`。
 *
 * 修正**不让事实原地变**：旧的进历史，新的在顶层。`revisions` 只追加不删。
 *
 * 认识论的变更走 `canEscalate()` 把关——系统自己不能把假设改成事实。
 *
 * @param {object} fact - 当前事实（v2）。
 * @param {{fields?: object, summary?: string, category?: string, subtype?: string,
 *          confidence?: number, epistemic?: string, entities?: string[],
 *          reason?: string, by?: string, at?: string}} patch - 要改的部分。
 * @returns {{ok: boolean, fact?: object, problem?: string}}
 */
export function reviseFact(fact, patch = {}) {
  if (!isPlainObject(fact)) return { ok: false, problem: 'reviseFact needs a fact object' }
  if (fact.lifecycle === 'tombstoned') return { ok: false, problem: 'cannot revise a tombstoned fact' }
  if (!isPlainObject(patch)) return { ok: false, problem: 'patch must be an object' }
  const at = isText(patch.at)
    ? patch.at
    : (fact.recordedAt ?? fact.time)

  const next = { ...fact, revisions: Array.isArray(fact.revisions) ? [...fact.revisions] : [] }

  // 认识论变更先过闸。
  if (patch.epistemic !== undefined && patch.epistemic !== fact.epistemic) {
    const gate = canEscalate(fact.epistemic, patch.epistemic, { by: patch.by })
    if (!gate.ok) return { ok: false, problem: gate.reason }
    next.epistemic = patch.epistemic
  }

  const changes = {}
  if (isPlainObject(patch.fields)) {
    changes.fields = { from: fact.fields, to: patch.fields }
    next.fields = patch.fields
  }
  if (typeof patch.summary === 'string' && patch.summary !== fact.summary) {
    changes.summary = { from: fact.summary, to: patch.summary }
    next.summary = patch.summary
  }
  if (isText(patch.category) && patch.category !== fact.category) {
    changes.category = { from: fact.category, to: patch.category }
    next.category = patch.category
  }
  if (isText(patch.subtype) && patch.subtype !== fact.subtype) {
    changes.subtype = { from: fact.subtype, to: patch.subtype }
    next.subtype = patch.subtype
  }
  if (isFiniteNumber(patch.confidence)
    && patch.confidence >= MIN_CONFIDENCE && patch.confidence <= MAX_CONFIDENCE
    && patch.confidence !== fact.confidence) {
    changes.confidence = { from: fact.confidence, to: patch.confidence }
    next.confidence = patch.confidence
  }
  if (Array.isArray(patch.entities)) {
    next.entities = [...patch.entities]
  }
  if (patch.epistemic !== undefined && patch.epistemic !== fact.epistemic) {
    changes.epistemic = { from: fact.epistemic, to: patch.epistemic }
  }

  if (Object.keys(changes).length === 0) return { ok: true, fact: next }

  next.revisions.push({
    at,
    by: isText(patch.by) ? patch.by : 'system',
    reason: typeof patch.reason === 'string' ? patch.reason : '',
    changes,
  })
  next.modelVersion = FACT_MODEL_VERSION
  return { ok: true, fact: next }
}

/**
 * 用户确认：把 `confirmed` 置真，并按需升格认识论。
 *
 * 确认是**唯一**能让解释变成证据的入口（见 `canEscalate`）。已确认的再确认是幂等的。
 *
 * @param {object} fact
 * @param {{at?: string, note?: string, epistemic?: string}} [options]
 * @returns {{ok: boolean, fact?: object, problem?: string}}
 */
export function confirmFact(fact, options = {}) {
  if (!isPlainObject(fact)) return { ok: false, problem: 'confirmFact needs a fact object' }
  if (fact.lifecycle === 'tombstoned') return { ok: false, problem: 'cannot confirm a tombstoned fact' }
  const at = isText(options.at) ? options.at : (fact.recordedAt ?? fact.time)
  const target = isText(options.epistemic) ? options.epistemic : fact.epistemic
  if (target !== fact.epistemic) {
    const gate = canEscalate(fact.epistemic, target, { by: 'user' })
    if (!gate.ok) return { ok: false, problem: gate.reason }
  }
  if (fact.confirmed === true && target === fact.epistemic) return { ok: true, fact: { ...fact } }
  const next = { ...fact, revisions: Array.isArray(fact.revisions) ? [...fact.revisions] : [] }
  next.confirmed = true
  if (target !== fact.epistemic) next.epistemic = target
  next.revisions.push({
    at,
    by: 'user',
    reason: typeof options.note === 'string' ? options.note : 'user confirmed',
    changes: {
      confirmed: { from: fact.confirmed === true, to: true },
      ...(target !== fact.epistemic ? { epistemic: { from: fact.epistemic, to: target } } : {}),
    },
  })
  return { ok: true, fact: next }
}

/**
 * 用户要求删除：墓碑式软删除。
 *
 * 不物理抹掉——审计还得看得见"这条被删了、谁删的、为什么"。检索侧
 * （`visibleFacts()`）会把墓碑行过滤掉，所以对日常读是不可见的。
 *
 * @param {object} fact
 * @param {{at?: string, reason?: string}} [options]
 * @returns {{ok: boolean, fact?: object, problem?: string}}
 */
export function forgetFact(fact, options = {}) {
  if (!isPlainObject(fact)) return { ok: false, problem: 'forgetFact needs a fact object' }
  if (fact.lifecycle === 'tombstoned') return { ok: true, fact: { ...fact } }
  const at = isText(options.at) ? options.at : (fact.recordedAt ?? fact.time)
  const next = { ...fact, revisions: Array.isArray(fact.revisions) ? [...fact.revisions] : [] }
  next.lifecycle = 'tombstoned'
  next.supersededBy = null
  next.revisions.push({
    at,
    by: 'user',
    reason: typeof options.reason === 'string' ? options.reason : 'user requested deletion',
    changes: { lifecycle: { from: fact.lifecycle, to: 'tombstoned' } },
  })
  return { ok: true, fact: next }
}

/**
 * 用一条新事实取代旧事实：旧的标 `superseded` 并指回新的。
 *
 * 与 `reviseFact` 的区别：修正改的是**同一条**，取代是新旧**两条**都留着。
 *
 * @param {object} oldFact
 * @param {object} newFact - 新的事实（应已存在）。
 * @param {{at?: string, reason?: string}} [options]
 * @returns {{ok: boolean, facts?: object[], problem?: string}}
 */
export function supersedeFact(oldFact, newFact, options = {}) {
  if (!isPlainObject(oldFact) || !isPlainObject(newFact)) {
    return { ok: false, problem: 'supersedeFact needs two fact objects' }
  }
  if (oldFact.id === newFact.id) return { ok: false, problem: 'a fact cannot supersede itself' }
  if (oldFact.lifecycle === 'tombstoned') return { ok: false, problem: 'cannot supersede a tombstoned fact' }
  const at = isText(options.at) ? options.at : (newFact.recordedAt ?? newFact.time)
  const nextOld = { ...oldFact, revisions: Array.isArray(oldFact.revisions) ? [...oldFact.revisions] : [] }
  nextOld.lifecycle = 'superseded'
  nextOld.supersededBy = newFact.id
  nextOld.validTo = isText(nextOld.validTo) ? nextOld.validTo : at
  nextOld.revisions.push({
    at,
    by: 'system',
    reason: typeof options.reason === 'string' ? options.reason : `superseded by ${newFact.id}`,
    changes: { lifecycle: { from: oldFact.lifecycle, to: 'superseded' }, supersededBy: { from: null, to: newFact.id } },
  })
  return { ok: true, facts: [nextOld, newFact] }
}

/**
 * 检索侧过滤：墓碑与已被取代的事实不出现在日常读里。
 *
 * @param {object[]} facts
 * @param {{includeSuperseded?: boolean}} [options]
 * @returns {object[]}
 */
export function visibleFacts(facts, options = {}) {
  const rows = Array.isArray(facts) ? facts : []
  return rows.filter((fact) => {
    if (!isPlainObject(fact)) return false
    if (fact.lifecycle === 'tombstoned') return false
    if (fact.lifecycle === 'superseded' && options.includeSuperseded !== true) return false
    return true
  })
}

/**
 * 导出事实：按会话 / 分类 / 时间范围过滤，产出可直接 `JSON.stringify` 的数组。
 *
 * 导出是**用户权利**的实现——数据是他的，要能拿走。默认导出全部可见事实。
 *
 * @param {object[]} facts
 * @param {{sessionId?: string, category?: string, from?: string, to?: string,
 *          includeSuperseded?: boolean, includeTombstoned?: boolean,
 *          epistemic?: string}} [filter]
 * @returns {object[]}
 */
export function exportFacts(facts, filter = {}) {
  let rows = Array.isArray(facts) ? facts.filter(isPlainObject) : []
  if (filter.includeTombstoned !== true) rows = rows.filter(fact => fact.lifecycle !== 'tombstoned')
  if (filter.includeSuperseded !== true) rows = rows.filter(fact => fact.lifecycle !== 'superseded')
  if (isText(filter.sessionId)) rows = rows.filter(fact => fact.sessionId === filter.sessionId)
  if (isText(filter.category)) rows = rows.filter(fact => fact.category === filter.category)
  if (isText(filter.epistemic)) rows = rows.filter(fact => fact.epistemic === filter.epistemic)
  if (isText(filter.from)) {
    const fromMs = Date.parse(filter.from)
    if (!Number.isNaN(fromMs)) rows = rows.filter(fact => Date.parse(fact.time) >= fromMs)
  }
  if (isText(filter.to)) {
    const toMs = Date.parse(filter.to)
    if (!Number.isNaN(toMs)) rows = rows.filter(fact => Date.parse(fact.time) <= toMs)
  }
  // 深一层：`fields` / `sourceRef` / `entities` / `revisions` 都是引用型成员，
  // 浅拷贝会让"导出后随便改不影响源"变成一句空话（改导出副本的 fields 就改了
  // 原始事实）。导出是交给用户的独立副本，必须切断引用。
  return rows.map(fact => ({
    ...fact,
    fields: isPlainObject(fact.fields) ? structuredClone(fact.fields) : {},
    sourceRef: isPlainObject(fact.sourceRef) ? structuredClone(fact.sourceRef) : fact.sourceRef,
    entities: Array.isArray(fact.entities) ? [...fact.entities] : [],
    revisions: Array.isArray(fact.revisions) ? structuredClone(fact.revisions) : [],
  }))
}

/**
 * 冲突识别：同分类同细分**且同一时间窗**下，两条事实的 `fields` 在同一个键上给出
 * 不同的明确值，才是一处冲突。
 *
 * 三道收窄，都是为了不把"变化"读成"矛盾"：
 *
 * 1. **同一时间窗**：两条记录落在同一个 `windowMs`（默认 12 小时）里才算互相矛盾。
 *    70.5 → 70.0 → 69.4 是三次称重、三个日子，那是趋势，不是冲突——把它们报成
 *    "3 处对不上"是误报，会让用户去查根本不存在的错。
 * 2. **只比标量**：对象/数组的差异太大，容易误报，留给认知层解释。
 * 3. **只比 active**：墓碑与已被取代的行不参与。
 *
 * @param {object[]} facts
 * @param {{windowMs?: number}} [options] - 时间窗，默认 24 小时。
 * @returns {{left: string, right: string, key: string, leftValue: unknown, rightValue: unknown}[]}
 */
export function findConflicts(facts, options = {}) {
  // 默认窗口取 12 小时：同一天里两次称重、两次报备算互相矛盾；隔天的是变化。
  // 用 24 小时会把「昨天 08:00 与今天 08:00」也算进去——恰好落在边界上，而那是
  // 标准的每日称重节奏，不是对不上。
  const windowMs = Number.isFinite(options.windowMs) && options.windowMs > 0
    ? options.windowMs
    : 12 * 60 * 60 * 1000
  const rows = (Array.isArray(facts) ? facts : []).filter(fact => isPlainObject(fact)
    && fact.lifecycle === 'active')
  const groups = new Map()
  for (const fact of rows) {
    const key = `${fact.category}\u0000${fact.subtype}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(fact)
  }
  const conflicts = []
  for (const group of groups.values()) {
    for (let i = 0; i < group.length; i += 1) {
      for (let j = i + 1; j < group.length; j += 1) {
        const left = group[i]
        const right = group[j]
        // 时间窗：两条要落在同一个窗口里才算互相矛盾。差得远的是变化，不是矛盾。
        const leftMs = Date.parse(left.time)
        const rightMs = Date.parse(right.time)
        if (!Number.isNaN(leftMs) && !Number.isNaN(rightMs) && Math.abs(leftMs - rightMs) > windowMs) {
          continue
        }
        for (const fieldKey of Object.keys(left.fields ?? {})) {
          if (!Object.prototype.hasOwnProperty.call(right.fields ?? {}, fieldKey)) continue
          const a = left.fields[fieldKey]
          const b = right.fields[fieldKey]
          const scalar = v => v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
          if (!scalar(a) || !scalar(b)) continue
          if (a === b) continue
          conflicts.push({
            left: left.id,
            right: right.id,
            key: fieldKey,
            leftValue: a,
            rightValue: b,
          })
        }
      }
    }
  }
  return conflicts
}

/**
 * 统计：按认识论 / 生命周期分组计数，供界面与报告用。
 *
 * @param {object[]} facts
 * @returns {{epistemic: object, lifecycle: object, total: number, confirmed: number}}
 */
export function factStats(facts) {
  const rows = (Array.isArray(facts) ? facts : []).filter(isPlainObject)
  const epistemic = {}
  for (const kind of EPISTEMIC_KINDS) epistemic[kind] = 0
  const lifecycle = {}
  for (const state of LIFECYCLE_STATES) lifecycle[state] = 0
  let confirmed = 0
  for (const fact of rows) {
    if (EPISTEMIC.has(fact.epistemic)) epistemic[fact.epistemic] += 1
    if (LIFECYCLE.has(fact.lifecycle)) lifecycle[fact.lifecycle] += 1
    if (fact.confirmed === true) confirmed += 1
  }
  return { epistemic, lifecycle, total: rows.length, confirmed }
}

/**
 * 导入事实：把一批外部事实并进已有集合，返回"能要的"与"不能要的"两份清单。
 *
 * 这是 `/life-ledger export` 的反方向——导出是"拿走"，导入是"拿回来"。
 * 但拿回来不等于原样覆盖：
 *
 * - 坏行（非对象、schema 不过、键字段非法）不进库，且**必须点名**——静默丢弃
 *   等于让人以为"都恢复了"，那是最坏的一种"看起来成功"（与导出截断必须上报
 *   是同一条规矩）。
 * - 已在库里的 id 不重复写（`put` 本来就是幂等的，但这里要报出来）。
 * - 同一批里重复的 id 只留第一个。
 * - 生命周期原样保留：墓碑还是墓碑——恢复必须是忠实的，不借"恢复"之名把删过
 *   的东西复活。复活走 `reviseFact` / 重新记录，那是另一条有审计的路。
 * - 存储键冲突要换槽：落盘的键是 `(sessionId, seq)`（见 `lib/memory.js` 的
 *   `factKey`），只看 id 去重是不够的——两个不同 id 撞上同一个键，后写的会把
 *   先写的静默盖掉。撞上的行换一个空 seq 槽（该会话最大 seq 之后顺延），id 不动
 *   （id 是用户看得见的身份，seq 只是槽位号），并记进 `remapped` 如实上报。
 *
 * 纯函数，无时钟，不改入参：要不要落盘由调用方（宿主 `writeFactRows`）决定，
 * 这里只回答"哪些行能要、哪些不能、为什么"。
 *
 * @param {object[]} existingFacts - 库里已有的事实（只读 id 与键集合）。
 * @param {object[]} incomingFacts - 要并进来的事实。
 * @returns {{kept: object[], added: number, skipped: {id: string, reason: string}[],
 *            remapped: {id: string, fromSeq: number, toSeq: number}[]}}
 */
export function importFacts(existingFacts, incomingFacts) {
  const existingIds = new Set()
  // 存储键集合：只用来判"槽位被占了"。键是 [sessionId, seq] 的 JSON 串，
  // 拼字符串分隔符总有撞上的可能，JSON 数组没有这个问题。
  const existingKeys = new Set()
  // 换槽计数器：每会话已知的最大 seq，新槽从它之后顺延。
  const maxSeq = new Map()
  for (const fact of (Array.isArray(existingFacts) ? existingFacts : [])) {
    if (!isPlainObject(fact) || !isText(fact.id)) continue
    existingIds.add(fact.id)
    if (isText(fact.sessionId) && Number.isInteger(fact.seq) && fact.seq >= 0) {
      existingKeys.add(JSON.stringify([fact.sessionId, fact.seq]))
      const known = maxSeq.get(fact.sessionId)
      if (known === undefined || fact.seq > known) maxSeq.set(fact.sessionId, fact.seq)
    }
  }
  // 批内 id 另记一套：库里有的叫 already-exists，同批重复的叫 duplicate-in-batch。
  // 两个原因不一样——前者是"本来就在"，后者是"你这次给了两份"，报混了等于撒谎。
  const seenIds = new Set()
  const seenKeys = new Set()
  const rows = Array.isArray(incomingFacts) ? incomingFacts : []
  const kept = []
  const skipped = []
  const remapped = []
  rows.forEach((row, index) => {
    const label = isPlainObject(row) && isText(row.id) ? row.id : `#${index}`
    if (!isPlainObject(row)) {
      skipped.push({ id: label, reason: 'not-an-object' })
      return
    }
    const problem = factV2Issue(row)
    if (problem !== null) {
      skipped.push({ id: label, reason: problem })
      return
    }
    // 键字段现在就验：sessionId/seq 非法过了这一关，落盘时 `factKey` 照样抛，
    // 那"能要"就是一句空话。
    if (!isText(row.sessionId) || !Number.isInteger(row.seq) || row.seq < 0 || row.seq >= SEQ_LIMIT) {
      skipped.push({ id: label, reason: 'bad-key' })
      return
    }
    if (existingIds.has(row.id)) {
      skipped.push({ id: row.id, reason: 'already-exists' })
      return
    }
    if (seenIds.has(row.id)) {
      skipped.push({ id: row.id, reason: 'duplicate-in-batch' })
      return
    }
    const key = JSON.stringify([row.sessionId, row.seq])
    if (existingKeys.has(key) || seenKeys.has(key)) {
      // 槽位被占了但 id 不同：静默 put 会盖掉别人的行。换槽——seq 往后顺延，
      // id 不动（身份稳定，证据引用不断），并如实上报换了哪条、从哪换到哪。
      const fromSeq = row.seq
      const known = maxSeq.get(row.sessionId)
      const toSeq = (known === undefined ? fromSeq : known) + 1
      if (toSeq >= SEQ_LIMIT) {
        skipped.push({ id: row.id, reason: 'seq-space-exhausted' })
        return
      }
      maxSeq.set(row.sessionId, toSeq)
      const moved = { ...row, seq: toSeq }
      seenIds.add(moved.id)
      seenKeys.add(JSON.stringify([moved.sessionId, moved.seq]))
      kept.push(moved)
      remapped.push({ id: row.id, fromSeq, toSeq })
      return
    }
    seenIds.add(row.id)
    seenKeys.add(key)
    const known = maxSeq.get(row.sessionId)
    if (known === undefined || row.seq > known) maxSeq.set(row.sessionId, row.seq)
    kept.push(row)
  })
  return { kept, added: kept.length, skipped, remapped }
}

/**
 * seq 上限，与 `lib/memory.js` 的落盘边界一致（`factKey` 拒收超限）。
 * 两处各写一遍而不是 import——`lib/memory.js` 反过来依赖本模块，import 即成环。
 */
const SEQ_LIMIT = 1e21

/**
 * 记忆一览：给"记忆中心"视图用的数据切片（总数 + 按类计数 + 最近 N 条摘要）。
 *
 * 不是全量导出——那是 `exportFacts` 的活。这里只回答"库里有什么、大概什么样"：
 * 最近 N 条只带展示字段（`fields` / `sourceRef` / `revisions` 这些大件不带，
 * 看全文用 export 按 sessionId 分开导）。
 *
 * 默认只看有效行（墓碑与被取代的不在"记忆"里碍眼，要审计看它们走 audit）。
 * 纯函数，无时钟，不改入参。
 *
 * @param {object[]} facts - 事实行。
 * @param {{limit?: number}} options - 最近条数（默认 20，上限 100）。
 * @returns {{total: number, byCategory: object, recent: object[]}}
 */
export function memorySample(facts, options = {}) {
  const rows = (Array.isArray(facts) ? facts : []).filter(isPlainObject)
  const visible = rows.filter(fact => fact.lifecycle !== 'tombstoned' && fact.lifecycle !== 'superseded')
  const limit = Number.isInteger(options?.limit) ? Math.min(Math.max(options.limit, 1), 100) : 20
  const byCategory = {}
  for (const fact of visible) {
    const key = typeof fact.category === 'string' && fact.category !== '' ? fact.category : 'other'
    byCategory[key] = (byCategory[key] ?? 0) + 1
  }
  // 按事件时刻（time）排——这是用户生活里什么时候的事，不是入库时刻。
  // 入库时刻（recordedAt）是同一批导入的行就全相同，按它排等于没排。
  const momentOf = fact => {
    const raw = fact.time ?? fact.recordedAt
    const ms = typeof raw === 'string' ? Date.parse(raw) : NaN
    return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms
  }
  const recent = [...visible]
    .sort((a, b) => momentOf(b) - momentOf(a))
    .slice(0, limit)
    .map(fact => ({
      id: fact.id,
      sessionId: fact.sessionId,
      seq: fact.seq,
      time: fact.time,
      category: fact.category,
      subtype: fact.subtype,
      summary: fact.summary,
      confidence: fact.confidence,
      epistemic: fact.epistemic,
      lifecycle: fact.lifecycle,
    }))
  return { total: visible.length, byCategory, recent }
}

/**
 * 关键词检索：在事实里找话——补结构化过滤（分类/时间/会话）之外的那块"检索遗漏"。
 *
 * 只做子串匹配，不做分词、不做向量：中文没有空格可切，子串是最诚实的一档；
 * 向量检索以后真需要再加，现在加就是为了架构好看而加。
 *
 * 规则：
 *
 * - 查询按空白切词，多词是 AND（都得出现）——OR 会把"70 公斤 睡眠"这种
 *   查询淹没在只中一个词的行里。
 * - 查 `summary` + `fields` 的叶子值（数字转成字符串比，如 `70.3`）；
 *   分类/会话/id 不参战——那些走结构化过滤，两条路不抢活。
 * - `summary` 中一次算 2 分，`fields` 中一次算 1 分；分高在前，同分按事件
 *   时刻倒序（与 `memorySample` 同一顺序）。
 * - 默认只看有效行（墓碑与被取代的不在"记得"里碍眼——`forget` 是软删，
 *   检索不可见是它的语义，不是 bug）。
 *
 * 纯函数，无时钟，不改入参。
 *
 * @param {object[]} facts - 事实行。
 * @param {{q?: string, limit?: number}} options - 关键词与条数（默认 20，上限 100）。
 * @returns {{total: number, hits: {fact: object, score: number}[]}}
 */
export function searchFacts(facts, options = {}) {
  const rows = (Array.isArray(facts) ? facts : []).filter(isPlainObject)
  const visible = rows.filter(fact => fact.lifecycle !== 'tombstoned' && fact.lifecycle !== 'superseded')
  const limit = Number.isInteger(options?.limit) ? Math.min(Math.max(options.limit, 1), 100) : 20
  const terms = typeof options?.q === 'string'
    ? options.q.split(/\s+/u).map(term => term.trim().toLowerCase()).filter(term => term !== '')
    : []
  if (terms.length === 0) return { total: 0, hits: [] }
  const leafTextOf = value => {
    if (typeof value === 'string') return value.toLowerCase()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
    if (Array.isArray(value)) return value.map(leafTextOf).join(' ')
    return ''
  }
  const scored = []
  for (const fact of visible) {
    const summary = typeof fact.summary === 'string' ? fact.summary.toLowerCase() : ''
    const fieldsText = isPlainObject(fact.fields)
      ? Object.values(fact.fields).map(leafTextOf).join(' ')
      : ''
    let score = 0
    let matched = true
    for (const term of terms) {
      const inSummary = summary.includes(term)
      const inFields = !inSummary && fieldsText.includes(term)
      if (!inSummary && !inFields) {
        matched = false
        break
      }
      score += inSummary ? 2 : 1
    }
    if (matched) scored.push({ fact, score })
  }
  const momentOf = fact => {
    const ms = Date.parse(fact.time ?? fact.recordedAt)
    return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms
  }
  scored.sort((a, b) => b.score - a.score || momentOf(b.fact) - momentOf(a.fact))
  return { total: scored.length, hits: scored.slice(0, limit) }
}

/**
 * 跨库对账：两个库里同 id 的行，摆在一起看哪里不一样——机器只摆事实，不替人选。
 *
 * 背景：`importFacts` 碰到 `already-exists`（id 已在库）只跳过，不合并。
 * 两个库各自演进后，同 id 的行内容可能分叉（这边改了 summary，那边改了 fields）。
 * 自动合并等于替用户决定"哪边是真的"，这事不能自动——对账把分歧列出来，
 * 人看完再决定留哪边（手动改完重导）。
 *
 * 纯函数，无时钟，不改入参。
 *
 * @param {object[]} mine - 我这边的行。
 * @param {object[]} theirs - 对方那边的行。
 * @returns {{identical: string[], conflicts: {id: string, diffs: {path: string, mine: unknown, theirs: unknown}[]}[],
 *            onlyMine: string[], onlyTheirs: string[], skipped: number}}
 *   - `identical`：两边一模一样的行 id（键序不同不算分歧）。
 *   - `conflicts`：同 id 但内容有分歧，每条带字段级 diff（`path` 点分路径）。
 *   - `onlyMine` / `onlyTheirs`：只在一边出现的 id（导回能直接要，不算分歧）。
 *   - `skipped`：非对象行数（两边都跳过，不掺和）。
 */
export function reconcileRows(mine, theirs) {
  const mineRows = (Array.isArray(mine) ? mine : []).filter(isPlainObject)
  const theirsRows = (Array.isArray(theirs) ? theirs : []).filter(isPlainObject)
  const skipped =
    (Array.isArray(mine) ? mine.length : 0) - mineRows.length +
    (Array.isArray(theirs) ? theirs.length : 0) - theirsRows.length
  const byId = rows => {
    const map = new Map()
    for (const row of rows) {
      if (typeof row.id === 'string' && row.id !== '' && !map.has(row.id)) map.set(row.id, row)
    }
    return map
  }
  const mineMap = byId(mineRows)
  const theirsMap = byId(theirsRows)
  // 规范比较：键序不同不算分歧（JSON.stringify 的键序是插入序，直接比会误报）。
  const canon = value => {
    if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`
    if (isPlainObject(value)) {
      return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canon(value[key])}`).join(',')}}`
    }
    return JSON.stringify(value) ?? 'undefined'
  }
  const diffsOf = (left, right, prefix = '') => {
    const out = []
    const keys = new Set([...Object.keys(left ?? {}), ...Object.keys(right ?? {})])
    for (const key of keys) {
      const path = prefix === '' ? key : `${prefix}.${key}`
      const leftValue = left?.[key]
      const rightValue = right?.[key]
      if (canon(leftValue) === canon(rightValue)) continue
      if (isPlainObject(leftValue) && isPlainObject(rightValue)) {
        out.push(...diffsOf(leftValue, rightValue, path))
      } else {
        out.push({ path, mine: leftValue, theirs: rightValue })
      }
    }
    return out
  }
  const identical = []
  const conflicts = []
  const onlyMine = []
  const onlyTheirs = []
  for (const [id, row] of mineMap) {
    const other = theirsMap.get(id)
    if (other === undefined) {
      onlyMine.push(id)
      continue
    }
    const diffs = diffsOf(row, other)
    if (diffs.length === 0) identical.push(id)
    else conflicts.push({ id, diffs })
  }
  for (const id of theirsMap.keys()) {
    if (!mineMap.has(id)) onlyTheirs.push(id)
  }
  return { identical, conflicts, onlyMine, onlyTheirs, skipped }
}
