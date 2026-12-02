/**
 * 长期目标台账的数据层：独立一个域 `life_ledger_goals`，里面一张 `goals` 表。
 *
 * 长期目标与差事（lib/tasks.js）形状不同：差事记"这一件什么时候交"，目标记"人往哪
 * 走"——有层次、有期限、要汇总进度。需求文档把登记方式列为未定
 * 项并推荐"新开目标表（goal，少而重，带期限与进度）"，本文件实现的就是这一条（A 方案）：
 * 不塞进 tasks，也不塞进 memory，单开一个域。
 *
 * 行形状固定为十个键，多一个少一个都是契约变了，校验直接拒收：
 *
 * - `goalId`：UUIDv5，从登记事件的 `sessionId + seq` 派生（同 lib/verdicts.js 的口径，
 *   各用各的命名空间）。同一事件无论被记几次都得到同一个 id、落同一行——幂等的根在
 *   派生这里，不在调用方记不记得查重；
 * - `parentId`：null 是顶层目标，否则是父目标的 id（目标挂成树，阶段就是子目标）；
 * - `title` / `growthLine`：目标说什么、属于哪条成长线（body 身体 / skill 本事 /
 *   social 社会，§4.6）；
 * - `status`：`active` → `achieved` / `abandoned`。结项是终点，没有"换一种结局再结一次"；
 * - `createdAt` / `dueAt`：登记时间（必填）、期限（可空，null 是"没设期限"）；
 * - `closedAt` / `closeReason`：结项时间与结项语——abandoned 的 closeReason 必填
 *   （为什么弃），achieved 的可空（做成就是做成，结果语随用户给不给）；
 * - `seq`：登记事件在会话里的序号，留个痕，排序兜底用。
 *
 * 登记当场执行三条硬规则，超了点名是哪条、实测多少：
 *
 * 1. 深度 ≤3 层（顶层算第 1 层）；
 * 2. 顶层 active 目标 ≤5 个——顶层少而重，多了等于没有目标；
 * 3. 单个目标下 active 阶段 ≤3 个——一个目标同时摊开太多阶段就是没在走。
 *
 * 结项两条路：`abandon` 必须带 reason，`achieve` 可带结果语。
 *
 * 纯函数与落盘分开：`registerGoal` / `achieveGoal` / `abandonGoal` / `listTree` /
 * `summarizeProgress` 只吃一个目标数组、返回新的数组（不改入参、不做 I/O）；被拒的
 * 登记在构造新数组之前就抛了，入参原样。`createGoalStore()` 才是落盘的那一半，把同一
 * 套语义落到 storageDomain 上，读回时再校验一遍。
 *
 * 模块内无时钟无随机：所有时间由调用方注入（`now` / `meta.at`），拿不到时间源就抛，
 * 绝不偷看钟。落盘形态照抄 lib/verdicts.js：per-record + backup-and-skip + 加载时
 * `assertDomainSpec`；手写 `{ parse }` 校验（不引 zod，理由见 verdicts.js 顶部那段）。
 *
 * @module life-ledger/goals
 */

import { createHash } from 'node:crypto'

/** Domain 名（`UNIT_NAME_RE` 是 `^[a-z][a-z0-9_]*$`，连字符不被接受）。 */
export const GOALS_DOMAIN_NAME = 'life_ledger_goals'

/** Domain 格式版本。字段集变了就 bump：存量行不会因为读侧放宽而迁就。 */
export const GOALS_DOMAIN_VERSION = 1

/** 表名。 */
export const TABLE_GOALS = 'goals'

/** 成长线三选一（§4.6：身体 / 本事 / 社会）。顺序即枚举顺序，写进报错文案。 */
export const GROWTH_LINES = Object.freeze(['body', 'skill', 'social'])

/**
 * 目标状态。
 *
 * 三种「未结项」：
 * - `active`：在走。
 * - `paused`：主动暂停（不是失败，也不是放弃）——先搁着，后面可能接着走。
 * - `needs-review`：到期没动静或条件变了，等主人重新看一眼再决定怎么办。
 *
 * 三种「已结项」（结了就回头不了）：
 * - `achieved`：达成。
 * - `abandoned`：主动放弃（必须说明为什么弃）。
 * - `failed`：试了没成（与 abandoned 不同：那是自己叫停，这是没做到）。
 *
 * `paused` 与 `needs-review` 都还是"活着的"目标，只是暂时不动——所以它们占
 * 顶层 active 名额（硬规则②），否则「暂停」会变成绕过上限的后门。
 */
export const GOAL_STATUSES = Object.freeze([
  'active', 'paused', 'needs-review', 'achieved', 'abandoned', 'failed',
])

/** 未结项的三种：还活着，只是可能暂时不动。 */
export const OPEN_GOAL_STATUSES = Object.freeze(['active', 'paused', 'needs-review'])

/** 已结项的三种：终点，不能再改。 */
export const CLOSED_GOAL_STATUSES = Object.freeze(['achieved', 'abandoned', 'failed'])

/** 硬规则①的刻度：目标深度 ≤3 层（顶层算第 1 层）。 */
export const MAX_GOAL_DEPTH = 3

/** 硬规则②的刻度：顶层 active 目标 ≤5 个。 */
export const MAX_TOP_ACTIVE = 5

/** 硬规则③的刻度：单个目标下 active 阶段 ≤3 个。 */
export const MAX_ACTIVE_PHASES = 3

/** 目标卡的字段全集，十个键；多一个键就是契约变了。 */
const GOAL_KEYS = Object.freeze([
  'goalId',
  'parentId',
  'title',
  'growthLine',
  'status',
  'createdAt',
  'dueAt',
  'closedAt',
  'closeReason',
  // achievedBy：达成是谁认定的。"user" 用户声称完事了；"system" 系统验证过
  // （任务核销、事实支撑）。两者不能混——声称只是声称。
  'achievedBy',
  'seq',
])

/** 固定命名空间：换掉它等于换一套 goalId，存量行会全部对不上号。 */
const GOAL_NAMESPACE = '7c1e4a68-2b9f-4d53-8e07-6a5c3f19b2d4'

/** UUIDv5 的形状：版本位固定 5，变体位 8/9/a/b。 */
const UUID_V5 = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u

/** `per-record` 的 key 字符集；也是 uuid 的形状，这里只用来兜底检查。 */
const RECORD_KEY = /^[A-Za-z0-9_-]+$/u

/** backend 对 domain / 表名的约束。 */
const UNIT_NAME = /^[a-z][a-z0-9_]*$/u

/** seq 的上界：与 lib/tasks.js 同一条理由——超出这个量级就不是事件序号了。 */
const SEQ_LIMIT = 1e21

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isText(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function isSeq(value) {
  return Number.isInteger(value) && value >= 0 && value < SEQ_LIMIT
}

function isTime(value) {
  return typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Date.parse(value))
}

/** 时间入参：`Date` 或可解析的时间字符串，统一成字符串；其余抛 TypeError。 */
function isoOf(value, label) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString()
  if (isTime(value)) return value
  throw new TypeError(`life-ledger goals: ${label} 必须是可解析的时间（ISO 串或 Date），收到 ${JSON.stringify(value) ?? String(value)}`)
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

/** 两个字符串的稳定序（不依赖 locale）。 */
function textOrder(left, right) {
  if (left === right) return 0
  return left < right ? -1 : 1
}

/**
 * 一个目标的身份：从「哪个会话的第几个事件」派生。
 *
 * UUIDv5 = SHA-1(命名空间字节 + 名字字节)，再把版本位 / 变体位改成 v5 的样子。选 v5
 * 不选 v4 是因为要**确定性**：同一事件重放、重记、换进程再算一次，都得到同一串，幂等
 * 才有根。名字取 `sessionId#seq`，与 verdicts 同形不同空间——同一事件的目标与裁决是
 * 两行互不相干的账。
 *
 * @param {string} sessionId - 登记事件所在会话。
 * @param {number} seq - 会话内的非负整数事件序号。
 * @returns {string} 小写 uuid，同时满足 `per-record` 的 key 字符集。
 */
export function goalIdOf(sessionId, seq) {
  if (!isText(sessionId)) throw new TypeError(`life-ledger goals: goalIdOf 需要非空字符串的 sessionId，收到 ${JSON.stringify(sessionId) ?? String(sessionId)}`)
  if (!isSeq(seq)) throw new TypeError(`life-ledger goals: goalIdOf 需要非负整数（<1e21）的 seq，收到 ${JSON.stringify(seq) ?? String(seq)}`)
  const hash = createHash('sha1')
  hash.update(uuidBytes(GOAL_NAMESPACE))
  hash.update(`${sessionId}#${seq}`, 'utf8')
  const bytes = Buffer.from(hash.digest().subarray(0, 16))
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  return formatUuid(bytes)
}

/**
 * goals 表的一条记录 key：uuid 本身就是合法 key，这里只校验、不转义。
 *
 * @param {string} goalId - 目标 id。
 * @returns {string} 记录 key。
 * @throws {TypeError} 不是目标 id 时（猜出来的 key 会与真实行撞键）。
 */
export function goalKey(goalId) {
  if (typeof goalId !== 'string' || !UUID_V5.test(goalId)) {
    throw new TypeError(`life-ledger goals: goalKey 需要一个目标 id（uuid v5），收到 ${JSON.stringify(goalId) ?? String(goalId)}`)
  }
  return goalId
}

/** 枚举报错文案：把允许值列全，调用方不用去翻源码。 */
function growthLineProblem(value) {
  return `growthLine 只允许 ${GROWTH_LINES.join('|')}（身体/本事/社会），收到 ${JSON.stringify(value)}`
}

function statusProblem(value) {
  return `status 只允许 ${GOAL_STATUSES.join('|')}，收到 ${JSON.stringify(value)}`
}

/**
 * 校验一张目标卡，返回失败描述；合法时返回 `null`。
 *
 * 逐字段查；未知键也拒收——字段集是契约，改它就得 bump `GOALS_DOMAIN_VERSION`。
 * 状态与结项字段是一件事的两面：active 的不能带结项痕，结过的必须带；abandoned 的
 * closeReason 必填（结项规则），achieved 的可空。
 *
 * @param {unknown} value - 待校验的值。
 * @returns {string|null} 失败描述，合法时 `null`。
 */
export function goalIssue(value) {
  if (!isPlainObject(value)) return '目标卡必须是对象'
  for (const key of Object.keys(value)) {
    if (!GOAL_KEYS.includes(key)) return `目标卡不接受字段 "${key}"`
  }
  for (const key of GOAL_KEYS) {
    if (!Object.hasOwn(value, key)) return `目标卡缺字段 "${key}"`
  }
  if (typeof value.goalId !== 'string' || !UUID_V5.test(value.goalId)) {
    return 'goalId 必须是从登记事件 sessionId+seq 派生的 uuid v5'
  }
  if (!(value.parentId === null || (typeof value.parentId === 'string' && UUID_V5.test(value.parentId)))) {
    return 'parentId 必须是 null（顶层目标）或父目标的 uuid v5'
  }
  if (!isText(value.title)) return 'title 必须是非空字符串'
  if (!GROWTH_LINES.includes(value.growthLine)) return growthLineProblem(value.growthLine)
  if (!GOAL_STATUSES.includes(value.status)) return statusProblem(value.status)
  if (!isTime(value.createdAt)) return 'createdAt 必须是可解析的时间字符串'
  if (!(value.dueAt === null || isTime(value.dueAt))) {
    return 'dueAt 必须是可解析的时间字符串或 null（没设期限）'
  }
  // 状态与结项字段是一件事的两面：未结项的不能带结项痕，结过的必须带。
  if (OPEN_GOAL_STATUSES.includes(value.status)) {
    if (value.closedAt !== null) return `${value.status} 目标不能带 closedAt（还没结项）`
    if (value.closeReason !== null) return `${value.status} 目标不能带 closeReason（还没结项）`
    if (value.achievedBy !== null) return `${value.status} 目标不能带 achievedBy（还没结项）`
  } else {
    if (!isTime(value.closedAt)) return `${value.status} 目标必须带 closedAt（何时结的项）`
    if (value.status === 'abandoned' && !isText(value.closeReason)) {
      return '结项规则（abandon 必须带 reason）：closeReason 必须是非空字符串（为什么弃）'
    }
    if (value.status === 'failed' && !isText(value.closeReason)) {
      return '结项规则（failed 必须带 reason）：closeReason 必须是非空字符串（为什么没成）'
    }
    if (value.status === 'achieved' && !(value.closeReason === null || isText(value.closeReason))) {
      return '结项规则（achieve 的结果语可空）：closeReason 必须是非空字符串或 null'
    }
    // 达成是谁认定的——这条区分"用户说做完了"与"系统验证过了"。
    // 用户声称只是声称；系统验证要有证据（任务核销、事实支撑），两者不能混。
    if (value.status === 'achieved') {
      if (value.achievedBy !== 'user' && value.achievedBy !== 'system') {
        return 'achieved 目标必须说明 achievedBy（"user" 用户声称 / "system" 系统验证）'
      }
    } else if (value.achievedBy !== null) {
      return `只有 achieved 目标才带 achievedBy（${value.status} 不该有）`
    }
  }
  if (!isSeq(value.seq)) return `seq 必须是非负整数（<1e21），收到 ${JSON.stringify(value.seq)}`
  if (!RECORD_KEY.test(value.goalId)) return 'goalId 不能当 per-record 的 key'
  return null
}

/**
 * 一行目标的 schema，形状与 lib/memory.js 的 `FACT_SCHEMA` 一致（只暴露 domain 层实际
 * 调用到的 `parse`，非法即抛）。
 */
export const GOAL_SCHEMA = {
  parse(value) {
    const problem = goalIssue(value)
    if (problem !== null) throw new Error(`life-ledger goals: ${problem}`)
    return value
  },
}

/**
 * 把登记事件补成一个能落账的目标行，并校验。
 *
 * `parentId` / `dueAt` 省略即 null；`status` 固定从 `active` 起步——目标不是登记时就
 * 结项的。`now` 必须给（本模块无时钟），不给就抛。
 *
 * @param {object} event - `sessionId`、`seq`、`title`、`growthLine`，可选 `parentId`、`dueAt`。
 * @param {object} [options] - `now`：时间源（ISO 串或 Date，必给）。
 * @returns {object} 校验过的目标行，键序固定。
 */
export function goalOf(event, { now } = {}) {
  if (!isPlainObject(event)) throw new TypeError('life-ledger goals: 登记需要一个事件对象')
  if (now === undefined || now === null) {
    throw new TypeError('life-ledger goals: 登记需要时间源——goalOf(event, { now }) 的 now 必须由调用方注入（本模块无时钟）')
  }
  const draft = {
    goalId: goalIdOf(event.sessionId, event.seq),
    parentId: event.parentId === undefined ? null : event.parentId,
    title: event.title,
    growthLine: event.growthLine,
    status: 'active',
    createdAt: isoOf(now, '登记时间 now'),
    dueAt: event.dueAt === undefined || event.dueAt === null ? null : isoOf(event.dueAt, 'dueAt'),
    closedAt: null,
    closeReason: null,
    achievedBy: null,
    seq: event.seq,
  }
  return GOAL_SCHEMA.parse(draft)
}

/**
 * 沿 parentId 往上数父链的层数；顶层之上是 0（目标自己算第 1 层）。
 *
 * @returns {number|string} 层数，或一条问题描述（父目标不在、父链成环）。
 */
function ancestryDepth(records, goalId) {
  let depth = 0
  let cursor = goalId
  const seen = new Set()
  while (cursor !== null) {
    if (seen.has(cursor)) {
      return `父目标链在「${cursor}」处成环，深度算不出来（盘上的行被动过，先修数据）`
    }
    seen.add(cursor)
    const row = records.find(entry => entry?.goalId === cursor)
    if (row === undefined) return `父目标「${cursor}」不在台账里（先登记父目标，再挂阶段）`
    depth += 1
    cursor = row.parentId
  }
  return depth
}

/**
 * 三条硬规则的拒收检查，只对将要新建的行跑（幂等重放不走这里）。
 *
 * 返回 `null` 或一条点名规则与实测值的问题串；登记（`registerGoal`）当场执行，拒了就
 * 不落账。规则②管顶层、规则③管阶段，两者按 `parentId` 分流；规则①只在挂子目标时
 * 有意义。
 *
 * @param {readonly object[]} records - 现有目标数组。
 * @param {object} goal - 将要新建的行（见 `goalOf`）。
 * @returns {string|null} 失败描述，合法时 `null`。
 */
export function hardRuleIssue(records, goal) {
  if (!Array.isArray(records)) throw new TypeError('life-ledger goals: hardRuleIssue 需要一个目标数组')
  if (goal.parentId === null) {
    const topActive = records.filter(entry => entry?.parentId === null && OPEN_GOAL_STATUSES.includes(entry?.status)).length
    if (topActive + 1 > MAX_TOP_ACTIVE) {
      return `硬规则②（顶层 active 目标 ≤${MAX_TOP_ACTIVE} 个）：现有 ${topActive} 个顶层 active 目标，再登一个就是 ${topActive + 1} 个，超过上限 ${MAX_TOP_ACTIVE} 个`
    }
    return null
  }
  const above = ancestryDepth(records, goal.parentId)
  if (typeof above !== 'number') return above
  const depth = above + 1
  if (depth > MAX_GOAL_DEPTH) {
    return `硬规则①（目标深度 ≤${MAX_GOAL_DEPTH} 层）：挂在「${goal.parentId}」下是第 ${depth} 层，超过上限 ${MAX_GOAL_DEPTH} 层`
  }
  const phases = records.filter(entry => entry?.parentId === goal.parentId && OPEN_GOAL_STATUSES.includes(entry?.status)).length
  if (phases + 1 > MAX_ACTIVE_PHASES) {
    return `硬规则③（单个目标下 active 阶段 ≤${MAX_ACTIVE_PHASES} 个）：目标「${goal.parentId}」下现有 ${phases} 个 active 阶段，再登一个就是 ${phases + 1} 个，超过上限 ${MAX_ACTIVE_PHASES} 个`
  }
  return null
}

/** 按 id 找一行；没有就抛（调用方给的 id 必须是台账里有的）。 */
function requireGoal(records, goalId) {
  if (!Array.isArray(records)) throw new TypeError('life-ledger goals: 需要一个目标数组')
  if (typeof goalId !== 'string') {
    throw new TypeError(`life-ledger goals: 目标 id 必须是字符串，收到 ${JSON.stringify(goalId) ?? String(goalId)}`)
  }
  const found = records.find(goal => goal?.goalId === goalId)
  if (found === undefined) throw new Error(`life-ledger goals: 台账里没有目标「${goalId}」`)
  return found
}

/** 一行换成一行的拷贝（只换这一格，其余行保持同一引用）。 */
function replaceLine(records, next) {
  return records.map(goal => (goal.goalId === next.goalId ? next : goal))
}

/**
 * 结项：`active` → `achieved` / `abandoned`。
 *
 * 结项是终点：已结的目标原样交回（幂等），换一种结局再结就拒——把"做成"改成"放弃"
 * 等于改账。`at` 必须由调用方注入；abandon 的 reason 必填，achieve 的结果语可空。
 */
function closeGoal(records, goalId, outcome, meta) {
  const goal = requireGoal(records, goalId)
  if (!isPlainObject(meta)) throw new TypeError('life-ledger goals: 结项需要一个 meta 对象（at / reason / result）')
  // 只有已结项的才拒绝再结。paused / needs-review 都还活着，可以结。
  if (CLOSED_GOAL_STATUSES.includes(goal.status)) {
    if (goal.status === outcome) return { records, goal, changed: false }
    throw new Error(`life-ledger goals: 目标「${goalId}」已结项（${goal.status}），不能再按 ${outcome} 结一次——结项是终点`)
  }
  if (meta.at === undefined || meta.at === null) {
    throw new TypeError('life-ledger goals: 结项需要时刻——meta.at 必须由调用方注入（本模块无时钟）')
  }
  const at = isoOf(meta.at, '结项时刻 at')
  let closed
  if (outcome === 'abandoned' || outcome === 'failed') {
    if (!isText(meta.reason)) {
      // 措辞分开：弃项问"为什么弃"，失败问"为什么没成"——两件事不一样。
      const why = outcome === 'abandoned' ? '为什么弃' : '为什么没成'
      throw new Error(`life-ledger goals: 结项规则（${outcome === 'abandoned' ? 'abandon' : 'failed'} 必须带 reason）——${why}要说清楚，收到 ${JSON.stringify(meta.reason ?? null)}`)
    }
    closed = { ...goal, status: outcome, closedAt: at, closeReason: meta.reason, achievedBy: null }
  } else {
    let result = null
    if (meta.result !== undefined && meta.result !== null) {
      if (!isText(meta.result)) {
        throw new Error(`life-ledger goals: 结项规则（achieve 的结果语可空）——给了就必须是非空字符串，收到 ${JSON.stringify(meta.result)}`)
      }
      result = meta.result
    }
    // 谁认定做成的：不写就按"用户声称"算——系统不会替用户宣称验证过。
    const achievedBy = meta.achievedBy === 'system' ? 'system' : 'user'
    closed = { ...goal, status: 'achieved', closedAt: at, closeReason: result, achievedBy }
  }
  GOAL_SCHEMA.parse(closed)
  return { records: replaceLine(records, closed), goal: closed, changed: true }
}

/**
 * 做成一个目标：`active` → `achieved`，结果语可空。
 *
 * @param {readonly object[]} records - 现有目标数组（不改）。
 * @param {string} goalId - 目标 id。
 * @param {{at: string|Date, result?: string}} meta - 结项时刻（必给）与结果语（可省）。
 * @returns {{records: object[], goal: object, changed: boolean}} 新数组、这一行、是否改动。
 */
/**
 * 暂停一个目标：`active` → `paused`。不是失败，也不是放弃——先搁着。
 *
 * 暂停**不释放**名额：paused 仍算在顶层 active 上限里。否则「暂停」就成了绕过
 * 硬规则②的后门（想开第六个目标就先把一个暂停）。
 *
 * @param {readonly object[]} records
 * @param {string} goalId
 * @param {{at: string|Date, reason?: string}} meta - 暂停时刻（必给）。
 * @returns {{records: object[], goal: object, changed: boolean}}
 */
export function pauseGoal(records, goalId, meta = {}) {
  const goal = requireGoal(records, goalId)
  if (!isPlainObject(meta)) throw new TypeError('life-ledger goals: 暂停需要一个 meta 对象（at / reason）')
  if (goal.status === 'paused') return { records, goal, changed: false }
  if (goal.status !== 'active') {
    throw new Error(`life-ledger goals: 只有 active 目标能暂停，目标「${goalId}」现在是 ${goal.status}`)
  }
  if (meta.at === undefined || meta.at === null) {
    throw new TypeError('life-ledger goals: 暂停需要时刻——meta.at 必须由调用方注入（本模块无时钟）')
  }
  const paused = { ...goal, status: 'paused' }
  GOAL_SCHEMA.parse(paused)
  return { records: replaceLine(records, paused), goal: paused, changed: true }
}

/**
 * 恢复一个暂停的目标：`paused` / `needs-review` → `active`。
 *
 * @param {readonly object[]} records
 * @param {string} goalId
 * @param {{at: string|Date}} meta
 * @returns {{records: object[], goal: object, changed: boolean}}
 */
export function resumeGoal(records, goalId, meta = {}) {
  const goal = requireGoal(records, goalId)
  if (goal.status === 'active') return { records, goal, changed: false }
  if (goal.status !== 'paused' && goal.status !== 'needs-review') {
    throw new Error(`life-ledger goals: 只有 paused / needs-review 能恢复，目标「${goalId}」现在是 ${goal.status}`)
  }
  if (meta.at === undefined || meta.at === null) {
    throw new TypeError('life-ledger goals: 恢复需要时刻——meta.at 必须由调用方注入（本模块无时钟）')
  }
  const resumed = { ...goal, status: 'active' }
  GOAL_SCHEMA.parse(resumed)
  return { records: replaceLine(records, resumed), goal: resumed, changed: true }
}

/**
 * 标记一个目标需要重新评估：`active` / `paused` → `needs-review`。
 *
 * 什么时候用：到期没动静、外部条件变了、或者主人自己拿不准。它不是失败，
 * 只是"这条现在不该按原样往下走"。
 *
 * @param {readonly object[]} records
 * @param {string} goalId
 * @param {{at: string|Date, reason?: string}} meta
 * @returns {{records: object[], goal: object, changed: boolean}}
 */
export function reviewGoal(records, goalId, meta = {}) {
  const goal = requireGoal(records, goalId)
  if (goal.status === 'needs-review') return { records, goal, changed: false }
  if (goal.status !== 'active' && goal.status !== 'paused') {
    throw new Error(`life-ledger goals: 只有 active / paused 能标为待评估，目标「${goalId}」现在是 ${goal.status}`)
  }
  if (meta.at === undefined || meta.at === null) {
    throw new TypeError('life-ledger goals: 标记待评估需要时刻——meta.at 必须由调用方注入（本模块无时钟）')
  }
  const flagged = { ...goal, status: 'needs-review' }
  GOAL_SCHEMA.parse(flagged)
  return { records: replaceLine(records, flagged), goal: flagged, changed: true }
}

/**
 * 一个目标试过但没做成：`active` / `paused` / `needs-review` → `failed`，reason 必填。
 *
 * 与 abandoned 的区别：那是自己叫停（"不做了"），这是没做到（"做了，没成"）。
 *
 * @param {readonly object[]} records
 * @param {string} goalId
 * @param {{at: string|Date, reason: string}} meta
 * @returns {{records: object[], goal: object, changed: boolean}}
 */
export function failGoal(records, goalId, meta = {}) {
  return closeGoal(records, goalId, 'failed', meta)
}

export function achieveGoal(records, goalId, meta = {}) {
  return closeGoal(records, goalId, 'achieved', meta)
}

/**
 * 弃掉一个目标：`active` → `abandoned`，reason 必填。
 *
 * @param {readonly object[]} records - 现有目标数组（不改）。
 * @param {string} goalId - 目标 id。
 * @param {{at: string|Date, reason: string}} meta - 结项时刻（必给）与弃项原因（必给）。
 * @returns {{records: object[], goal: object, changed: boolean}} 新数组、这一行、是否改动。
 */
export function abandonGoal(records, goalId, meta = {}) {
  return closeGoal(records, goalId, 'abandoned', meta)
}

/**
 * 登记一个目标（纯函数，幂等）。
 *
 * 幂等的判据是 `goalId`，也就是事件身份：同一事件第二次登记，先落的那行原样回来，
 * 数组不增长——且不再过硬规则（规则是对"新增"说的，重放不新增）。新行先过三条硬
 * 规则再进数组：被拒的登记在构造新数组之前就抛了，入参原样。
 *
 * @param {readonly object[]} records - 现有目标数组（不改）。
 * @param {object} event - 同 {@link goalOf}。
 * @param {object} [options] - `now`：时间源（重放已存在的行时不需要）。
 * @returns {{records: object[], goal: object, created: boolean}} 新数组（未新增时是原数组）、
 *   生效的那行、以及这次是否真的落了账。
 */
export function registerGoal(records, event, { now } = {}) {
  if (!Array.isArray(records)) throw new TypeError('life-ledger goals: registerGoal 需要一个目标数组')
  const goalId = goalIdOf(event?.sessionId, event?.seq)
  const existing = records.find(entry => entry?.goalId === goalId)
  if (existing !== undefined) {
    // 同一个事件已经有账：以先落的为准，不覆盖、不追加。存量行仍要过一遍 schema——
    // 库里那行如果已经坏了，这里是能喊出来的最近一处。
    return { records, goal: GOAL_SCHEMA.parse(existing), created: false }
  }
  const goal = goalOf(event, { now })
  const ruleProblem = hardRuleIssue(records, goal)
  if (ruleProblem !== null) throw new Error(`life-ledger goals: ${ruleProblem}`)
  return { records: [...records, goal], goal, created: true }
}

/** 登记顺序：createdAt 早的在前，同刻按 seq，再按 id——比较器必须是全序，结果才稳定。 */
function goalOrder(left, right) {
  const byTime = Date.parse(left?.createdAt) - Date.parse(right?.createdAt)
  if (byTime !== 0 && !Number.isNaN(byTime)) return byTime
  const leftSeq = left?.seq ?? -1
  const rightSeq = right?.seq ?? -1
  if (leftSeq !== rightSeq) return leftSeq - rightSeq
  return textOrder(String(left?.goalId ?? ''), String(right?.goalId ?? ''))
}

/**
 * 整棵目标树：顶层在前、各层按登记序，父子靠 `parentId` 归位。
 *
 * `parentId` 指着的行不在（盘上的行被动过）时挂到顶层，不静默丢行；树的形状以现有
 * 数据为准，本函数不修账。
 *
 * @param {readonly object[]} records - 目标数组。
 * @returns {Array<{goal: object, children: Array}>} 树；每个节点带 `children`。
 */
export function listTree(records) {
  if (!Array.isArray(records)) throw new TypeError('life-ledger goals: listTree 需要一个目标数组')
  const nodes = new Map()
  for (const goal of [...records].sort(goalOrder)) {
    nodes.set(goal.goalId, { goal, children: [] })
  }
  const roots = []
  for (const node of nodes.values()) {
    const parent = node.goal.parentId === null ? null : nodes.get(node.goal.parentId)
    if (parent === null || parent === undefined) {
      roots.push(node)
      continue
    }
    parent.children.push(node)
  }
  return roots
}

/**
 * 进度汇总：整体与各条成长线的状态分布，外加顶层 active 数（对照硬规则②的刻度）。
 *
 * 状态不在枚举里的行不计入——坏行不该把汇总撑爆。
 *
 * @param {readonly object[]} records - 目标数组。
 * @returns {object} `{ total, active, achieved, abandoned, topActive, byGrowthLine }`。
 */
/**
 * 目标偏差：哪些目标在漂、漂得多远。
 *
 * 这是任务书 P3 的"目标偏差"能力。三个信号，各自独立、各自能解释：
 *
 * 1. **到期没动**（`overdue`）：`dueAt` 已经过了还是 active。最硬的信号。
 * 2. **临期未动**（`closing`）：离 `dueAt` 不足 `windowDays` 天还是 active。
 * 3. **长期没动静**（`stalled`）：`createdAt` 起超过 `stallDays` 天、没到期、
 *    也没有任何子目标在走——一条顶层目标孤零零挂了很久。
 *
 * 刻意不做的事：
 * - **不按"应该完成多少"算百分比**。目标没有量化的进度字段，硬编一个百分比
 *   等于替用户定义什么叫完成。这里只说"到期了没"、"多久没动"这些查得到的事实。
 * - **不把 paused 算作漂移**。暂停是主人的决定，不是目标跑偏了。
 * - **不对 needs-review 重复报警**。它已经在等人看了。
 *
 * @param {readonly object[]} records - 目标数组。
 * @param {{now: string|Date, windowDays?: number, stallDays?: number}} options
 *   `now` 必给（本模块无时钟）；`windowDays` 默认 7，`stallDays` 默认 30。
 * @returns {{goalId: string, title: string, kind: string, days: number, detail: string}[]}
 *   按严重度排序（overdue 在前），空数组表示没有偏差。
 */
export function goalDrift(records, options = {}) {
  if (!Array.isArray(records)) throw new TypeError('life-ledger goals: goalDrift 需要一个目标数组')
  if (options.now === undefined || options.now === null) {
    throw new TypeError('life-ledger goals: goalDrift 需要时间源——options.now 必须由调用方注入（本模块无时钟）')
  }
  const nowMs = Date.parse(isoOf(options.now, 'now'))
  const windowMs = (Number.isFinite(options.windowDays) && options.windowDays > 0 ? options.windowDays : 7) * 86400000
  const stallMs = (Number.isFinite(options.stallDays) && options.stallDays > 0 ? options.stallDays : 30) * 86400000

  const open = records.filter(row => isPlainObject(row) && row.status === 'active')
  const childrenOf = parentId => records.filter(row => isPlainObject(row) && row.parentId === parentId)

  const found = []
  for (const goal of open) {
    const dueMs = goal.dueAt === null ? null : Date.parse(goal.dueAt)
    if (dueMs !== null && Number.isFinite(dueMs)) {
      if (dueMs < nowMs) {
        found.push({
          goalId: goal.goalId,
          title: goal.title,
          kind: 'overdue',
          days: Math.floor((nowMs - dueMs) / 86400000),
          detail: `到期已过 ${Math.floor((nowMs - dueMs) / 86400000)} 天，目标还是「在走」`,
        })
        continue
      }
      if (dueMs - nowMs <= windowMs) {
        found.push({
          goalId: goal.goalId,
          title: goal.title,
          kind: 'closing',
          days: Math.ceil((dueMs - nowMs) / 86400000),
          detail: `还有 ${Math.ceil((dueMs - nowMs) / 86400000)} 天到期`,
        })
        continue
      }
    }
    // 只对顶层目标报"长期没动静"：子目标本来就该短，顶层才是长期挂着的那个。
    if (goal.parentId === null) {
      const createdMs = Date.parse(goal.createdAt)
      if (Number.isFinite(createdMs) && nowMs - createdMs > stallMs) {
        // "在走"只认 active：暂停的子目标不算在推进。否则一条顶层目标挂个暂停的
        // 子目标就能永远躲过"长期没动静"。
        const liveChildren = childrenOf(goal.goalId).filter(row => row.status === 'active')
        if (liveChildren.length === 0) {
          found.push({
            goalId: goal.goalId,
            title: goal.title,
            kind: 'stalled',
            days: Math.floor((nowMs - createdMs) / 86400000),
            detail: `挂了 ${Math.floor((nowMs - createdMs) / 86400000)} 天，没设期限，也没有在走的子目标`,
          })
        }
      }
    }
  }
  // 严重度：overdue > closing > stalled；同类按天数倒序（越久越前）。
  const rank = { overdue: 0, closing: 1, stalled: 2 }
  found.sort((left, right) => (rank[left.kind] - rank[right.kind]) || (right.days - left.days))
  return found
}

/**
 * 把目标偏差渲染成一段给人看的话。
 *
 * @param {{goalId: string, title: string, kind: string, days: number, detail: string}[]} drifts
 * @returns {string} 没有偏差时返回空串。
 */
export function renderGoalDrift(drifts) {
  const rows = (Array.isArray(drifts) ? drifts : []).filter(isPlainObject)
  if (rows.length === 0) return ''
  const label = { overdue: '到期未结', closing: '临期', stalled: '长期没动静' }
  const lines = ['## 目标偏差（查得到的事实，不是评价）']
  for (const row of rows) {
    lines.push(`- [${label[row.kind] ?? row.kind}] ${row.title}：${row.detail}`)
  }
  return lines.join('\n')
}

export function summarizeProgress(records) {
  if (!Array.isArray(records)) throw new TypeError('life-ledger goals: summarizeProgress 需要一个目标数组')
  const blank = () => ({ total: 0, active: 0, achieved: 0, abandoned: 0 })
  const summary = {
    total: 0,
    active: 0,
    achieved: 0,
    abandoned: 0,
    topActive: 0,
    byGrowthLine: { body: blank(), skill: blank(), social: blank() },
  }
  for (const goal of records) {
    if (!GOAL_STATUSES.includes(goal?.status)) continue
    summary.total += 1
    summary[goal.status] += 1
    const line = summary.byGrowthLine[goal?.growthLine]
    if (line !== undefined) {
      line.total += 1
      line[goal.status] += 1
    }
    if (goal?.parentId === null && OPEN_GOAL_STATUSES.includes(goal.status)) summary.topActive += 1
  }
  return summary
}

/**
 * 本域声明，与 lib/verdicts.js 的 `DOMAIN_SPEC` 同形：一张 `goals` 表、per-record、
 * 坏记录挪成 `.bak` 继续开库。
 *
 * 校验规则自带一份（不改 `lib/memory.js`、也不 import 它）：数据层不该为了一个十几行
 * 的形状检查把整条记忆模块连同 remote / profile / taxonomy 载入，也免得将来 memory 反
 * 过来 import goals 时绕成环。规则与 `defineDomain()` 的运行时约束对齐，写错在模块
 * 加载时就抛。
 */
export const DOMAIN_SPEC = {
  name: GOALS_DOMAIN_NAME,
  version: GOALS_DOMAIN_VERSION,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: {
    [TABLE_GOALS]: { valueSchema: GOAL_SCHEMA },
  },
}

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
if (SPEC_PROBLEM !== null) throw new Error(`life-ledger goals: ${SPEC_PROBLEM}`)

function describeError(cause) {
  return cause instanceof Error ? cause.message : String(cause)
}

/**
 * 目标台账的域句柄：把上面的纯函数语义落到 storageDomain 上。
 *
 * 读侧同步（后端的 `get` / `entries` 是同步的），写侧异步（`put` 是）；读改写的整段
 * 串在一条队列上——三条硬规则要数全表的 active，两个登记同时进来不能各数各的。
 * 挂载走的也是 verdicts 那条路：同一个 facility 重复挂载不重开；第二个实例撞上
 * `already-open` 就共享那个已开的连接，且**不拥有**它。
 *
 * 读回来的行再校验一遍：domain 只在 open 时校验，盘上被改过的行不该被当成目标念出去。
 * 校验不过的跳过并计数（`stats().skipped`），一份坏文件不该让整棵树念不出来。
 *
 * @param {object} [options] - `now`：时间源（ISO 串、Date 或返回它们的函数，可省——
 *   省了就得每次调用自己带）；`logger`：可选，用来记打不开的原因。
 * @returns {object} 域句柄。
 */
export function createGoalStore({ now = undefined, logger = undefined } = {}) {
  let facility = null
  let domain = null
  let ownsDomain = false
  let openPromise = null
  let lastError = null
  let skipped = 0
  /** 读改写串行：一次失败不毒化队列，后面的照样接上。 */
  let queue = Promise.resolve()

  const unavailable = () => new Error(
    `目标台账未挂载 storageDomain${lastError === null ? '' : `（${lastError}）`}`,
  )

  const serial = work => {
    const run = queue.then(work, work)
    queue = run.then(() => undefined, () => undefined)
    return run
  }

  /** 时间源统一成 ISO 串；函数、Date、可解析的字符串都收，拿不到就抛（模块内无时钟）。 */
  const isoNow = perCall => {
    const source = perCall === undefined ? now : perCall
    const value = typeof source === 'function' ? source() : source
    if (value === undefined || value === null) {
      throw new TypeError('life-ledger goals: 时间源未注入——createGoalStore({ now }) 或调用时传 now / meta.at（本模块无时钟）')
    }
    return isoOf(value, '时间源 now')
  }

  /** 读全库并逐行校验；坏行跳过、计数，不抛。 */
  function readAll() {
    if (domain === null) throw unavailable()
    const goals = []
    let bad = 0
    for (const [key, value] of domain.table(TABLE_GOALS).entries()) {
      let goal = null
      try {
        goal = GOAL_SCHEMA.parse(value)
      } catch {
        bad += 1
        continue
      }
      // 键是身份：对不上说明这行不是按 goalId 落的，不能当成那个目标。
      if (goal.goalId !== key) {
        bad += 1
        continue
      }
      goals.push(goal)
    }
    skipped = bad
    return goals
  }

  /** 键上已有一行时该给出哪张：先落的为准；读不出来就喊，覆盖等于替别人销账。 */
  function retained(existing, goalId) {
    let kept = null
    try {
      kept = GOAL_SCHEMA.parse(existing)
    } catch {
      kept = null
    }
    if (kept === null || kept.goalId !== goalId) {
      throw new Error(`life-ledger goals: key ${goalId} 上有一条无法解析的旧记录`)
    }
    return kept
  }

  /** 结项落盘：achieve / abandon 共用这一段。 */
  const closeOnDisk = (goalId, outcome, meta) => serial(async () => {
    if (domain === null) throw unavailable()
    if (!isPlainObject(meta)) throw new TypeError('life-ledger goals: 结项需要一个 meta 对象（at / reason / result）')
    const patched = { ...meta, at: meta.at === undefined ? isoNow() : meta.at }
    const result = outcome === 'abandoned'
      ? abandonGoal(readAll(), goalId, patched)
      : achieveGoal(readAll(), goalId, patched)
    if (result.changed) {
      // put 不跑 schema：写前自己 parse，坏值留到下次 open 只会变成被静默跳过的一行。
      await domain.table(TABLE_GOALS).put(goalKey(result.goal.goalId), result.goal)
    }
    return { changed: result.changed, goal: result.goal }
  })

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
          try {
            opened = await storageDomain.open(DOMAIN_SPEC)
            owned = true
          } catch (cause) {
            // 另一个挂载点（预设里的子实例）先开了这个域：共享，而不是降级成不可用。
            const shared = cause?.code === 'already-open' && typeof storageDomain.get === 'function'
              ? storageDomain.get(GOALS_DOMAIN_NAME)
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
          logger?.warn?.('life-ledger: 目标台账打不开：%s', lastError)
          return null
        }
      })()
      return openPromise
    },

    /**
     * 登记一个目标（幂等，三条硬规则当场执行；被拒的登记不碰域）。
     *
     * @param {object} event - `sessionId`、`seq`、`title`、`growthLine`，可选 `parentId`、`dueAt`。
     * @param {object} [options] - `now`：时间源（缺省取挂载时注入的）。
     * @returns {Promise<{created: boolean, goal: object}>} 生效的那行与是否新增。
     */
    register(event, options = {}) {
      return serial(async () => {
        if (domain === null) throw unavailable()
        const goalId = goalIdOf(event?.sessionId, event?.seq)
        const table = domain.table(TABLE_GOALS)
        const existingRaw = table.get(goalId)
        if (existingRaw !== undefined && existingRaw !== null) {
          // 同一个事件已经有账：以先落的为准，不覆盖、不追加，也不过硬规则。
          return { created: false, goal: retained(existingRaw, goalId) }
        }
        // 时间源与结项同一套口径：每次调用带的优先，否则取挂载时注入的那个；
        // 都没有就抛，绝不偷看钟。
        const outcome = registerGoal(readAll(), event, { now: isoNow(options.now) })
        if (outcome.created) await table.put(goalKey(outcome.goal.goalId), outcome.goal)
        return { created: outcome.created, goal: outcome.goal }
      })
    },

    /**
     * 做成一个目标并落盘（幂等，结果语可空）。
     *
     * @param {string} goalId - 目标 id。
     * @param {object} [meta] - `at`（缺省取挂载时注入的时间源）与 `result`。
     * @returns {Promise<{changed: boolean, goal: object}>} 结果。
     */
    achieve(goalId, meta = {}) {
      return closeOnDisk(goalId, 'achieved', meta)
    },

    /**
     * 弃掉一个目标并落盘（reason 必填）。
     *
     * @param {string} goalId - 目标 id。
     * @param {{at?: string|Date, reason: string}} meta - 结项时刻与弃项原因（必给）。
     * @returns {Promise<{changed: boolean, goal: object}>} 结果。
     */
    abandon(goalId, meta = {}) {
      return closeOnDisk(goalId, 'abandoned', meta)
    },

    /** 整本目标（三种状态都在），按登记序。 */
    list() {
      return serial(async () => {
        if (domain === null) throw unavailable()
        return readAll().sort(goalOrder)
      })
    },

    /** 整棵目标树（见 `listTree`）。 */
    tree() {
      return serial(async () => {
        if (domain === null) throw unavailable()
        return listTree(readAll())
      })
    },

    /** 进度汇总（见 `summarizeProgress`）。 */
    summary() {
      return serial(async () => {
        if (domain === null) throw unavailable()
        return summarizeProgress(readAll())
      })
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
     * 关掉自己开的那个域；共享来的连接不动。先让排队的读写落地再断连接。
     *
     * @returns {Promise<void>} 关闭完成后 resolve。
     */
    async close() {
      await queue.catch(() => undefined)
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

  return handle
}
