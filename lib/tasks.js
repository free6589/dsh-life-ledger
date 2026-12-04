/**
 * 任务本：差事登记、核销、逾期检测的数据层。
 *
 * 一张本子、一张表：`tasks`。每条差事一行，key 是 `taskId`，value 是这条差事从
 * 登记到核销的全部痕迹：
 *
 * - `taskId`：确定性 uuid，从登记事件的 `sessionId + seq` 派生（同 `factKey` 的口径：
 *   同一条登记事件永远只落一行，重放、重启、换进程重算都得到同一个 id）；
 * - `taskContent` / `quote`：登记下来的差事，与布置时的原话（当场复述、事后追溯用）；
 * - `issuedAt` / `deadline`：布置时间、时限；`deadline === null` 是用户明确说的"不设
 *   时限"，**永远不算逾期**，但一直挂在待办里（§4.2）；
 * - `status`：`pending` → `overdue` → `completed`，没有"撤销"这一档（§4.1）；
 * - `closeRecord`：核销记录（何时、备注、核销前是待办还是已经逾期）；
 * - `amendHistory`：改口痕迹，一条一格：何时、改前是什么、改后是什么；
 * - `goalId`：可选挂靠的目标 id，登记与改口都能带；不带就不写这一格，旧行没有这一格
 *   照样读，既不补默认也不迁移。
 *
 * `goalId` 只做形状校验（非空字符串、≤64 字符）：所指目标存不存在不在这里判——目标
 * 是另一本账（`life_ledger_goals`）的事，本文件不 import 它、更不往那边写；差事先
 * 落地、目标后登记（或目标已经结项）都该留得住这一行，跨域核对归调用方与目标台账。
 * 某目标下"办了几件 / 一共挂了几件"也只在读侧从任务行现场汇总（见 {@link progressByGoal}）：
 * 核销只改自己的 `status` 与 `closeRecord`，不碰目标域一行。
 *
 * 逾期是**派生**的：`scanOverdue(tasks, now)` 只把"时限已到且还没核销"的行翻成
 * `overdue`，`deadline === now` 不算（严格小于）。状态也是派生的：改口改了时限，状态按
 * 改口那一刻重新派生——登记时把时限记错了，不能靠"逾期不回头"把账赖下去（§4.2 不许
 * 冤枉）。核销之后没有回头路：`complete` 是终点，`amend` 拒绝对已核销的差事改口。
 *
 * 纯函数与落盘分开：`register` / `complete` / `amend` / `scanOverdue` / `listPending` /
 * `listBySession` / `progressByGoal` 只吃一个任务数组、返回新的数组或汇总（不改入参、
 * 不读钟、不做 I/O）；
 * `createTaskBook()` 才是落盘的那一半——它把同样的纯函数串在一条队列上，只把变了的行
 * 逐条 put 回 `life_ledger_tasks` 域。
 *
 * 落盘形态与 `lib/memory.js` 的 `life_ledger_memory` 逐条对齐：同样 `per-record` +
 * `invalidRecords: 'backup-and-skip'`，同样手写的 Standard-Schema 风格校验（只实现
 * domain 层会调的 `parse`，不引 zod：这个包没有依赖），同样在 put 之前自己 parse 一次
 * （domain 层只在 open 时校验存量，坏值留在盘上只会变成下一次 open 被跳过的一行）。
 * 目录 `~/.dsh/storages/life_ledger_tasks/`、每记录一份 JSON、目录 0700 / 文件 0600，
 * 由 storageDomain 后端按域目录给出，本文件不碰 fs。
 *
 * @module life-ledger/tasks
 */

import { createHash } from 'node:crypto'

/** Domain 名（受 `UNIT_NAME_RE` 约束，与 `life_ledger_memory` 同一个形状）。 */
export const TASKS_DOMAIN_NAME = 'life_ledger_tasks'

/** Domain 格式版本。 */
export const TASKS_DOMAIN_VERSION = 1

/** 表名。 */
export const TABLE_TASKS = 'tasks'

/**
 * 四个状态；没有"撤销"（§4.1：差事要么交了，要么还欠着）。
 *
 * `blocked` 是后加的一档：这件差事本身没做完，但卡在上游——上游没交，它就动不了。
 * 它与 `overdue` 不是一回事：`overdue` 说"时限到了还没交"，`blocked` 说"轮不到它"。
 * 一件差事可以两样都是（卡着且已逾期），状态取 `blocked`——因为**先要解决的是上游**。
 */
export const TASK_STATUSES = Object.freeze(['pending', 'overdue', 'blocked', 'completed'])

const STATUS = new Set(TASK_STATUSES)

/** 任务 id 的形状：小写 uuid，正好也是 per-record key 允许的字符集。 */
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

/** backend 对 domain / 表名的约束。 */
const UNIT_NAME = /^[a-z][a-z0-9_]*$/u

/**
 * seq 的上界：与 `lib/memory.js` 的 `SEQ_LIMIT` 同一条理由——`String(1e21)` 是 `1e+21`，
 * 而 seq 要进 sha256 派生的 id（不进 key），这里保留整数语义，超出就不是事件序号了。
 */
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

/** 时间入参：`Date` 或 ISO 字符串，统一成字符串；其余抛 TypeError。 */
function isoOf(value, label) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString()
  if (isTime(value)) return value
  throw new TypeError(`life-ledger tasks: ${label} must be an ISO 8601 timestamp or a Date, got ${String(value)}`)
}

/** 一条 amendHistory 记账的校验描述，或 null。 */
function amendEntryIssue(entry) {
  if (!isPlainObject(entry)) return 'amendHistory items must be objects'
  if (!isTime(entry.at)) return 'amendHistory items must carry an ISO "at"'
  if (typeof entry.note !== 'string') return 'amendHistory items must carry a string "note"'
  for (const side of ['before', 'after']) {
    const snapshot = entry[side]
    if (!isPlainObject(snapshot)) return `amendHistory items must carry an object "${side}"`
    if (!isText(snapshot.taskContent)) return `amendHistory "${side}" must carry a non-empty taskContent`
    if (!(snapshot.deadline === null || isTime(snapshot.deadline))) {
      return `amendHistory "${side}" deadline must be an ISO 8601 timestamp or null`
    }
  }
  // 挂靠改口的痕迹是可选的：老条目没有这一格（那时也还没有 goalId），不加也不补。
  if (entry.goal !== undefined) {
    if (!isPlainObject(entry.goal)) return 'amendHistory items must carry an object "goal" when present'
    for (const side of ['before', 'after']) {
      const problem = goalIdIssue(entry.goal[side])
      if (problem !== null) return `amendHistory goal "${side}": ${problem}`
    }
  }
  return null
}

/** 目标 id 的最大长度：比普通 uuid 稍宽，留足 UUID / ULID / 字符串 id 的余地。 */
const GOAL_ID_MAXLEN = 64

/** goalId 的形状校验：undefined / null / 合规字符串放行，空串/非字符串/超长拒掉。 */
function goalIdIssue(value) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') return 'goalId must be a string when present'
  if (value.trim() === '') return 'goalId must not be blank'
  if (value.length > GOAL_ID_MAXLEN) return `goalId must be at most ${GOAL_ID_MAXLEN} characters`
  return null
}

/** 一行任务的问题描述，或 null。 */
function taskIssue(value) {
  if (!isPlainObject(value)) return 'must be an object'
  if (typeof value.taskId !== 'string' || !TASK_ID.test(value.taskId)) {
    return 'taskId must be a lowercase uuid'
  }
  if (!isText(value.sessionId)) return 'sessionId must be a non-empty string'
  if (!isSeq(value.seq)) return 'seq must be a non-negative integer below 1e21'
  if (!isText(value.taskContent)) return 'taskContent must be a non-empty string'
  if (typeof value.quote !== 'string') return 'quote must be a string'
  if (!isTime(value.issuedAt)) return 'issuedAt must be an ISO 8601 timestamp'
  if (!(value.deadline === null || isTime(value.deadline))) {
    return 'deadline must be an ISO 8601 timestamp or null'
  }
  if (!STATUS.has(value.status)) return 'status must be "pending", "overdue", "blocked" or "completed"'
  if (!Array.isArray(value.dependsOn)) return 'dependsOn must be an array'
  for (const id of value.dependsOn) {
    if (typeof id !== 'string' || !TASK_ID.test(id)) return 'dependsOn entries must be lowercase uuids'
  }
  if (value.dependsOn.includes(value.taskId)) return 'a task cannot depend on itself'
  if (value.blockedBy !== null && value.blockedBy !== undefined) {
    if (!Array.isArray(value.blockedBy)) return 'blockedBy must be null or an array'
    for (const id of value.blockedBy) {
      if (typeof id !== 'string' || !TASK_ID.test(id)) return 'blockedBy entries must be lowercase uuids'
    }
  }
  // 状态与阻塞证据是一件事的两面。
  if (value.status === 'blocked' && (!Array.isArray(value.blockedBy) || value.blockedBy.length === 0)) {
    return 'a blocked task must name what blocks it'
  }
  if (value.status !== 'blocked' && Array.isArray(value.blockedBy) && value.blockedBy.length > 0) {
    return 'only a blocked task may carry blockedBy'
  }
  if (!(value.frameworkVersion === undefined || isText(value.frameworkVersion))) {
    return 'frameworkVersion must be a non-empty string when present'
  }
  const goalIdProblem = goalIdIssue(value.goalId)
  if (goalIdProblem !== null) return goalIdProblem
  if (value.closeRecord !== null && value.closeRecord !== undefined) {
    const record = value.closeRecord
    if (!isPlainObject(record)) return 'closeRecord must be null or an object'
    if (!isTime(record.at)) return 'closeRecord must carry an ISO "at"'
    if (typeof record.note !== 'string') return 'closeRecord must carry a string "note"'
    if (record.from !== undefined && record.from !== 'pending' && record.from !== 'overdue') {
      return 'closeRecord "from" must be "pending" or "overdue"'
    }
  }
  // 状态与核销记录是一件事的两面：核销过的必有记录，没核销的不能有。
  if (value.status === 'completed' && (value.closeRecord === null || value.closeRecord === undefined)) {
    return 'a completed task must carry its closeRecord'
  }
  if (value.status !== 'completed' && value.closeRecord !== null && value.closeRecord !== undefined) {
    return 'only a completed task may carry a closeRecord'
  }
  // 逾期是"时限已到"推出来的：没有时限就没有逾期的证据（§4.2）。
  if (value.status === 'overdue' && value.deadline === null) return 'an overdue task must carry a deadline'
  if (!Array.isArray(value.amendHistory)) return 'amendHistory must be an array'
  for (const entry of value.amendHistory) {
    const problem = amendEntryIssue(entry)
    if (problem !== null) return problem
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

/** 一行任务的 schema。 */
export const TASK_SCHEMA = schemaOf(taskIssue)

/**
 * 任务本的 domain 声明：一张表、per-record、坏记录挪走不炸库。
 *
 * 不在模块加载时 import 任何 schema 包；`assertTasksDomainSpec` 在模块加载时跑一遍，
 * 配错即抛（与 `lib/memory.js` 的 `DOMAIN_SPEC` 同一道闸）。
 */
export const TASKS_DOMAIN_SPEC = {
  name: TASKS_DOMAIN_NAME,
  version: TASKS_DOMAIN_VERSION,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: {
    [TABLE_TASKS]: { valueSchema: TASK_SCHEMA },
  },
}

/**
 * 校验 domain 声明，与 `defineDomain()` 的检查等价。
 *
 * @param {object} spec - 待检查的声明。
 * @returns {string|null} 失败描述，合法时 null。
 */
export function assertTasksDomainSpec(spec) {
  if (!isPlainObject(spec)) return 'domain spec must be an object'
  if (typeof spec.name !== 'string' || !UNIT_NAME.test(spec.name)) {
    return `domain name "${String(spec.name)}" must match ${String(UNIT_NAME)}`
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

const SPEC_PROBLEM = assertTasksDomainSpec(TASKS_DOMAIN_SPEC)
if (SPEC_PROBLEM !== null) throw new Error(`life-ledger tasks: ${SPEC_PROBLEM}`)

/**
 * 任务 id：`sessionId + seq` 的确定性 uuid。
 *
 * 走 sha256，取前 16 字节排成 uuid 的形状，版本位标 8（自定义派生，不是 RFC 4122 的
 * 名字空间 v5），变体位按 RFC 补齐。形状是刻意的：小写十六进制加连字符，正好落在
 * per-record key 的 `[a-zA-Z0-9_-]+` 里，`taskKey()` 因此不做任何转义，id 就是 key。
 *
 * @param {string} sessionId - 登记那条差事的会话 id。
 * @param {number} seq - 那条登记事件在该会话里的序号。
 * @returns {string} 任务 id。
 * @throws {TypeError} 片段不合法时。
 */
export function taskIdOf(sessionId, seq) {
  if (!isText(sessionId)) {
    throw new TypeError(`life-ledger tasks: task id needs a session id, got ${String(sessionId)}`)
  }
  if (!isSeq(seq)) {
    throw new TypeError(`life-ledger tasks: task id seq must be a non-negative integer below 1e21, got ${String(seq)}`)
  }
  const digest = createHash('sha256').update(`life-ledger/tasks/${sessionId}/${seq}`).digest()
  const hex = digest.subarray(0, 16).toString('hex')
  const bytes = hex.split('')
  bytes[12] = '8'
  bytes[16] = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16)
  const shaped = bytes.join('')
  return [
    shaped.slice(0, 8), shaped.slice(8, 12), shaped.slice(12, 16), shaped.slice(16, 20), shaped.slice(20, 32),
  ].join('-')
}

/**
 * tasks 表的一条记录 key：uuid 本身就是合法 key，这里只校验、不转义。
 *
 * @param {string} taskId - 任务 id。
 * @returns {string} 记录 key。
 * @throws {TypeError} 不是任务 id 时（猜出来的 key 会与真实行撞键）。
 */
export function taskKey(taskId) {
  if (typeof taskId !== 'string' || !TASK_ID.test(taskId)) {
    throw new TypeError(`life-ledger tasks: task key needs a task id, got ${String(taskId)}`)
  }
  return taskId
}

/**
 * 登记事件 → tasks 表的一行。
 *
 * `deadline` 必须显式给：`null` 是用户说的"不设时限"，与"还没问"不是一件事（
 * 时限默认要问，由调用方决定先问再登记），所以缺这一格就抛，而不是替它填 null。
 *
 * @param {object} event - `sessionId`、`seq`、`taskContent`、`quote`、`issuedAt`、
 *   `deadline`、`frameworkVersion`、`goalId`（可选挂靠的目标 id）。
 * @returns {object} 新行。
 * @throws {TypeError|Error} 事件不合法时。
 */
export function taskOf(event) {
  if (!isPlainObject(event)) throw new TypeError('life-ledger tasks: register needs an event object')
  if (!('deadline' in event) || event.deadline === undefined) {
    throw new TypeError('life-ledger tasks: register must state deadline (null = user explicitly set no deadline)')
  }
  const row = {
    taskId: taskIdOf(event.sessionId, event.seq),
    sessionId: event.sessionId,
    seq: event.seq,
    taskContent: event.taskContent,
    quote: typeof event.quote === 'string' ? event.quote : '',
    issuedAt: isoOf(event.issuedAt, 'issuedAt'),
    deadline: event.deadline === null ? null : isoOf(event.deadline, 'deadline'),
    status: 'pending',
    closeRecord: null,
    amendHistory: [],
    // 依赖与阻塞：空数组是常态。`dependsOn` 是"要先交的"，`blockedBy` 是"当下确实
    // 卡住的"——前者是意图，后者是事实，所以分开存。
    dependsOn: Array.isArray(event.dependsOn) ? event.dependsOn : [],
    blockedBy: null,
    ...(event.frameworkVersion === undefined ? {} : { frameworkVersion: event.frameworkVersion }),
    ...(event.goalId === undefined ? {} : { goalId: event.goalId }),
  }
  TASK_SCHEMA.parse(row)
  return row
}

/** 按 id 找一行；没有就抛（调用方给的 id 必须是本子上有的）。 */
function requireTask(tasks, taskId) {
  if (!Array.isArray(tasks)) throw new TypeError('life-ledger tasks: expected a task array')
  const found = tasks.find(task => task.taskId === taskId)
  if (found === undefined) throw new Error(`life-ledger tasks: no task "${String(taskId)}" in the book`)
  return found
}

/** 一行换成一行的拷贝（只换这一格，其余行保持同一引用）。 */
function replaceLine(tasks, next) {
  return tasks.map(task => (task.taskId === next.taskId ? next : task))
}

/**
 * 登记一条差事。
 *
 * 幂等：同一个 `sessionId + seq` 派生的 id 已经在本子上，就原样交回那一行——重放、
 * 重复抽取、重启后的补写都不会给同一条差事立第二格。
 *
 * @param {readonly object[]} tasks - 当前任务数组（不改）。
 * @param {object} event - 同 {@link taskOf}。
 * @returns {{tasks: object[], task: object, created: boolean}} 新数组、这一行、是否新建。
 */
export function register(tasks, event) {
  if (!Array.isArray(tasks)) throw new TypeError('life-ledger tasks: expected a task array')
  const task = taskOf(event)
  const existing = tasks.find(candidate => candidate.taskId === task.taskId)
  if (existing !== undefined) return { tasks, task: existing, created: false }
  return { tasks: [...tasks, task], task, created: true }
}

/**
 * 核销一条差事：`pending` / `overdue` → `completed` + 核销记录。
 *
 * 幂等：已经核销过就原样交回，第二次核销不改 `closeRecord`（第一次的证据就是唯一的
 * 证据）。没有反向操作——`overdue` 只能走到核销，不能走回 `pending`（改口那条路除外，
 * 见 {@link amend}）。
 *
 * @param {readonly object[]} tasks - 当前任务数组（不改）。
 * @param {string} taskId - 任务 id。
 * @param {{at?: string|Date, note?: string}} [meta] - 核销时刻（必给）与备注。
 * @returns {{tasks: object[], task: object, changed: boolean}} 新数组、这一行、是否改动。
 * @throws {Error} id 不在本子上时。
 */
export function complete(tasks, taskId, meta = {}) {
  const task = requireTask(tasks, taskId)
  if (task.status === 'completed') return { tasks, task, changed: false }
  const at = isoOf(meta.at, 'complete at')
  const note = typeof meta.note === 'string' ? meta.note : ''
  const next = {
    ...task,
    status: 'completed',
    closeRecord: { at, note, from: task.status },
  }
  TASK_SCHEMA.parse(next)
  return { tasks: replaceLine(tasks, next), task: next, changed: true }
}

/** 改口那一刻，按新时限重新派生的状态（核销过的行不参与）。 */
function derivedStatus(deadline, at) {
  if (deadline === null) return 'pending'
  return Date.parse(deadline) < Date.parse(at) ? 'overdue' : 'pending'
}

/**
 * 改口：把登记错了的差事改对（改内容、改时限），原值进 `amendHistory`。
 *
 * 改口不是撤销：这一格还在，只是内容变了，且留一条"改前 / 改后 / 何时"的痕。没有删除、
 * 没有"作废"、没有把状态改回未登记——本系统不提供撤销（§4.1）。
 *
 * 状态按改口那一刻重新派生：时限改到未来，被误判的 `overdue` 会回到 `pending`；时限改到
 * 过去（或没改、本来就过了），`pending` 会落到 `overdue`。已核销的差事拒绝改口——核销
 * 是终点，改口不能拿来做第二次裁决。
 *
 * 挂靠（`goalId`）也走这条路：`patch.goalId` 给字符串就是挂上或换一个，给 `null` 就是
 * 摘掉这一格，不给就原样留着。只挂靠变了也算一次改动，痕迹里多一条可选的 `goal`
 * （改前 / 改后），{@link amendEntryIssue} 里按同一套形状校验；老痕迹的形状不变。
 *
 * @param {readonly object[]} tasks - 当前任务数组（不改）。
 * @param {string} taskId - 任务 id。
 * @param {{taskContent?: string, deadline?: string|Date|null, goalId?: string|null}} patch - 至少给一项。
 * @param {{at?: string|Date, note?: string}} [meta] - 改口时刻（必给）与备注。
 * @returns {{tasks: object[], task: object, changed: boolean}} 新数组、这一行、是否改动。
 * @throws {Error} id 不在本子上、或已核销时。
 */
export function amend(tasks, taskId, patch = {}, meta = {}) {
  const task = requireTask(tasks, taskId)
  if (task.status === 'completed') {
    throw new Error('life-ledger tasks: a completed task cannot be amended (改口不是撤销，核销是终点)')
  }
  if (!isPlainObject(patch)) throw new TypeError('life-ledger tasks: amend needs a patch object')
  const at = isoOf(meta.at, 'amend at')
  const taskContent = patch.taskContent === undefined ? task.taskContent : patch.taskContent
  if (!isText(taskContent)) throw new TypeError('life-ledger tasks: taskContent must be a non-empty string')
  const deadline = patch.deadline === undefined
    ? task.deadline
    : (patch.deadline === null ? null : isoOf(patch.deadline, 'deadline'))
  // `null` 是"摘掉挂靠"，与"没提这一格"不是一件事；摘掉之后再读回来就不该有这一格。
  const goalId = patch.goalId === undefined ? task.goalId : (patch.goalId === null ? undefined : patch.goalId)
  const goalIdProblem = goalIdIssue(goalId)
  if (goalIdProblem !== null) throw new TypeError(`life-ledger tasks: ${goalIdProblem}`)
  const goalChanged = goalId !== task.goalId
  if (!goalChanged && taskContent === task.taskContent && deadline === task.deadline) {
    return { tasks, task, changed: false }
  }
  const entry = {
    at,
    note: typeof meta.note === 'string' ? meta.note : '',
    before: { taskContent: task.taskContent, deadline: task.deadline },
    after: { taskContent, deadline },
    ...(goalChanged ? { goal: { before: task.goalId ?? null, after: goalId ?? null } } : {}),
  }
  const next = {
    ...task,
    taskContent,
    deadline,
    status: derivedStatus(deadline, at),
    amendHistory: [...task.amendHistory, entry],
    ...(goalChanged && goalId !== undefined ? { goalId } : {}),
  }
  if (goalChanged && goalId === undefined) delete next.goalId
  TASK_SCHEMA.parse(next)
  return { tasks: replaceLine(tasks, next), task: next, changed: true }
}

/**
 * 扫一遍逾期：`deadline !== null && status === 'pending' && deadline < now` 才判逾期。
 *
 * 恰好等于 `deadline` 的那一刻不算（严格小于）：时限写的是"到这一刻为止"，不是"过一
 * 毫秒才算"。没有时限的行永远不翻（§4.2），已核销的行不翻，已经逾期的行不重扫。
 *
 * @param {readonly object[]} tasks - 当前任务数组（不改）。
 * @param {string|Date} now - 这一眼的时间。
 * @returns {{tasks: object[], marked: object[]}} 新数组、这一刻被翻成逾期的那些行。
 */
/**
 * 一件差事是否被上游卡住。
 *
 * 判据不是"依赖里有没交的"就算卡——只要依赖里有**任何**一件没交，它就动不了。
 * 已核销的依赖不算卡。
 *
 * @param {object} task
 * @param {object[]} tasks - 全本（用来查依赖的状态）。
 * @returns {string[]} 卡住它的那些任务 id（空数组表示没卡）。
 */
export function blockersOf(task, tasks) {
  if (!isPlainObject(task)) return []
  const depends = Array.isArray(task.dependsOn) ? task.dependsOn : []
  if (depends.length === 0) return []
  const byId = new Map()
  for (const row of Array.isArray(tasks) ? tasks : []) {
    if (isPlainObject(row) && typeof row.taskId === 'string') byId.set(row.taskId, row)
  }
  const blockers = []
  for (const id of depends) {
    const upstream = byId.get(id)
    // 找不到的那条依赖一无所知：**不当作已满足**，按卡住算——宁可报卡住，
    // 也不许拿"查不到"当"做完了"。
    if (upstream === undefined || upstream.status !== 'completed') blockers.push(id)
  }
  return blockers
}

/**
 * 重算全本的阻塞状态。
 *
 * 只动 `pending` / `overdue` / `blocked` 三种未核销的：已核销的不受依赖影响（它已经
 * 完成了，上游卡不卡都改变不了这个事实）。返回只含有变化的行。
 *
 * @param {object[]} tasks
 * @returns {{changed: object[], tasks: object[]}} 变化行与整本。
 */
export function recomputeBlocked(tasks) {
  const rows = Array.isArray(tasks) ? tasks : []
  const out = []
  const changed = []
  for (const task of rows) {
    if (!isPlainObject(task) || task.status === 'completed') {
      out.push(task)
      continue
    }
    const blockers = blockersOf(task, rows)
    if (blockers.length > 0) {
      if (task.status === 'blocked' && JSON.stringify(task.blockedBy) === JSON.stringify(blockers)) {
        out.push(task)
        continue
      }
      const next = { ...task, status: 'blocked', blockedBy: blockers }
      out.push(next)
      changed.push(next)
      continue
    }
    // 没有阻塞了：回到它本该有的状态——时限已过就是 overdue，否则 pending。
    const target = task.deadline !== null && Date.parse(task.deadline) < Date.now() ? 'overdue' : 'pending'
    if (task.status !== 'blocked' && !Array.isArray(task.blockedBy)) {
      out.push(task)
      continue
    }
    const next = { ...task, status: target, blockedBy: null }
    out.push(next)
    changed.push(next)
  }
  return { changed, tasks: out }
}

/** 被上游卡住的全部差事。 */
export function listBlocked(tasks) {
  return (Array.isArray(tasks) ? tasks : []).filter(task => isPlainObject(task) && task.status === 'blocked')
}

export function scanOverdue(tasks, now) {
  if (!Array.isArray(tasks)) throw new TypeError('life-ledger tasks: expected a task array')
  const at = isoOf(now, 'scan now')
  const nowMs = Date.parse(at)
  const marked = []
  const next = tasks.map(task => {
    if (task.status !== 'pending' || task.deadline === null) return task
    if (!(Date.parse(task.deadline) < nowMs)) return task
    const flipped = { ...task, status: 'overdue' }
    TASK_SCHEMA.parse(flipped)
    marked.push(flipped)
    return flipped
  })
  return { tasks: marked.length === 0 ? tasks : next, marked }
}

/** 时限升序，无时限的排最后（"永远不算逾期"不等于"排在最前面"）。 */
function deadlineOrder(left, right) {
  if (left.deadline === right.deadline) return 0
  if (left.deadline === null) return 1
  if (right.deadline === null) return -1
  return Date.parse(left.deadline) - Date.parse(right.deadline)
}

/** 两个字符串的稳定序（不依赖 locale）。 */
function textOrder(left, right) {
  if (left === right) return 0
  return left < right ? -1 : 1
}

/**
 * 还没交差的差事：`pending` 与 `overdue`。
 *
 * 逾期也是欠着——它留在待办里，只是更靠前（时限早的在前，无时限的垫底），这是它每轮
 * 都能摆到用户眼皮底下的前提。核销过的才从这个列表里消失。
 *
 * @param {readonly object[]} tasks - 当前任务数组。
 * @returns {object[]} 新的数组，按 时限 / 布置时间 / id 排序。
 */
export function listPending(tasks) {
  if (!Array.isArray(tasks)) throw new TypeError('life-ledger tasks: expected a task array')
  return tasks
    .filter(task => task.status !== 'completed')
    .sort((left, right) => deadlineOrder(left, right)
      || textOrder(left.issuedAt, right.issuedAt)
      || textOrder(left.taskId, right.taskId))
}

/**
 * 某个会话里的全部差事（三种状态都在），按登记顺序。
 *
 * @param {readonly object[]} tasks - 当前任务数组。
 * @param {string} sessionId - 会话 id。
 * @returns {object[]} 新的数组，按 seq / 布置时间 / id 排序。
 */
export function listBySession(tasks, sessionId) {
  if (!Array.isArray(tasks)) throw new TypeError('life-ledger tasks: expected a task array')
  return tasks
    .filter(task => task.sessionId === sessionId)
    .sort((left, right) => (left.seq - right.seq)
      || textOrder(left.issuedAt, right.issuedAt)
      || textOrder(left.taskId, right.taskId))
}

/**
 * 某个目标下的进度：只在读侧从任务行现场数，不写、不建索引。
 *
 * `total` 是挂在这个 `goalId` 下的差事总数（含已核销），`completed` 是其中核销过的，
 * `open` = total - completed，`overdue` 是还欠着又被翻了逾期的那些。没挂目标的差事不进
 * 任何一组；本子上一个目标都没挂就返回空数组。
 *
 * 这里**不判**目标存不存在：目标在另一本账上，本文件不 import 它、也不往那边写；"这个
 * 目标结项没有"由调用方拿这份汇总去和目标台账对。
 *
 * @param {readonly object[]} tasks - 当前任务数组（不改）。
 * @returns {{goalId: string, total: number, completed: number, open: number, overdue: number}[]}
 *   按 `goalId` 排好的汇总。
 */
export function progressByGoal(tasks) {
  if (!Array.isArray(tasks)) throw new TypeError('life-ledger tasks: expected a task array')
  const groups = new Map()
  for (const task of tasks) {
    if (typeof task.goalId !== 'string') continue
    const bucket = groups.get(task.goalId)
      ?? { goalId: task.goalId, total: 0, completed: 0, open: 0, overdue: 0 }
    bucket.total += 1
    if (task.status === 'completed') {
      bucket.completed += 1
    } else {
      bucket.open += 1
      if (task.status === 'overdue') bucket.overdue += 1
    }
    groups.set(task.goalId, bucket)
  }
  return [...groups.values()].sort((left, right) => textOrder(left.goalId, right.goalId))
}

/** 底层抛出的错误 → 一句能写进日志的话。 */
function describeError(cause) {
  if (cause instanceof Error) return cause.message
  return String(cause)
}

/**
 * 任务本句柄：把纯函数接到 `life_ledger_tasks` 域上。
 *
 * 与 `lib/memory.js` 的桥同一个活法：`attach()` 只记下 facility，真正打开是惰性的（期一
 * 没有任何读取方，挂载时白开一个域只是白占一个名字）；`open` 撞 `already-open` 就共享
 * 那一个句柄，自己开的自己关；读改写的整段串在一条队列上，逐条 put 只落变了的行。
 *
 * @param {object} [options] - `logger`（info/warn）与 `clock`（默认 `new Date()`）。
 * @returns {object} 句柄。
 */
export function createTaskBook({ logger, clock = () => new Date() } = {}) {
  let facility = null
  let handle = null
  let ownsHandle = false
  let status = 'idle'
  let error = null
  /** 在途的那次 open；代际一变就作废，不许把上一代的柄回填到这一代。 */
  let opening = null
  /** 交还过连接之后，这个句柄要等下一次 `attach()` 才能再用（同记忆桥的 `closed`）。 */
  let closed = false
  /**
   * 代际：一次挂载算一代。换 facility 或关连接都推进它——在途的 open 回来时认得出
   * 自己已经过时，不会把上一个库的句柄当成这一代的连接。
   */
  let generation = 0
  /** 读改写串行：两个核销同时进来，不会各写一份对方看不见的旧本子。 */
  let queue = Promise.resolve()

  const nowIso = () => {
    const value = clock()
    return value instanceof Date ? value.toISOString() : isoOf(value, 'clock')
  }

  const unavailableReason = () => {
    if (status === 'idle') return '任务本没有挂载 storageDomain'
    if (status === 'failed') return `任务本打开失败（${error ?? '未知原因'}）`
    if (status === 'closed') return '任务本的连接已关闭'
    return '任务本不可用'
  }

  /** 惰性打开；不可用时 null（调用方决定是抛还是跳过）。 */
  const open = () => {
    if (handle !== null) return Promise.resolve(handle)
    if (opening !== null) return opening
    if (facility === null || closed === true) return Promise.resolve(null)
    const token = generation
    const pending = (async () => {
      let opened = null
      let owned = false
      try {
        opened = await facility.open(TASKS_DOMAIN_SPEC)
        owned = true
      } catch (cause) {
        // 同一个进程里第二份插件撞上已经打开的域：共享它，别降级。
        const shared = cause?.code === 'already-open' && typeof facility.get === 'function'
          ? facility.get(TASKS_DOMAIN_NAME)
          : undefined
        if (shared === undefined || shared === null) {
          if (token === generation) {
            status = 'failed'
            error = describeError(cause)
            logger?.warn('life-ledger: task book unavailable: %s', describeError(cause))
          }
          return null
        }
        opened = shared
        owned = false
      }
      // 打开是异步的：这一代可能在等待期间已经换了库或关了门，那次 open 就没有属主。
      if (token !== generation) {
        if (owned === true && typeof opened?.close === 'function') {
          try {
            await opened.close()
          } catch (cause) {
            logger?.warn('life-ledger: closing the discarded task book domain failed: %s', describeError(cause))
          }
        }
        return null
      }
      handle = opened
      ownsHandle = owned
      status = 'ready'
      error = null
      return opened
    })()
    opening = pending.finally(() => {
      if (token === generation) opening = null
    })
    return opening
  }

  const requireHandle = async () => {
    const at = await open()
    if (at === null) throw new Error(`life-ledger tasks: ${unavailableReason()}`)
    return at
  }

  /** 读出整本（一表一域，行数就是差事数）。 */
  const readRows = (at) => {
    const rows = []
    for (const [, row] of at.table(TABLE_TASKS).entries()) rows.push(row)
    return rows
  }

  /** 整段读改写串行：一次失败不毒化队列，后面的照样接上。 */
  const serial = (work) => {
    const run = queue.then(work, work)
    queue = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * 读全本 → 跑纯函数 → 只把变了的行 put 回去。
   *
   * 写之前自己 parse：domain 层只在 open 时校验，坏值落盘等于下一次 open 静默丢一行。
   */
  const withBook = fn => serial(async () => {
    const at = await requireHandle()
    const current = readRows(at)
    const outcome = await fn(current)
    const before = new Map(current.map(row => [row.taskId, row]))
    for (const row of outcome.tasks) {
      const previous = before.get(row.taskId)
      if (previous !== undefined && JSON.stringify(previous) === JSON.stringify(row)) continue
      TASK_SCHEMA.parse(row)
      await at.table(TABLE_TASKS).put(taskKey(row.taskId), row)
    }
    return outcome
  })

  return {
    /** 当前状态：`idle` / `ready` / `failed` / `closed`。 */
    get status() {
      return status
    },
    /** 打开失败时的原因。 */
    get error() {
      return error
    },
    /** 这个句柄挂着的域。 */
    get domain() {
      return handle
    },
    unavailableReason,
    /**
     * 记下 `ctx.storageDomain`。同一个 facility 重复挂载是空操作（fiber 重跑、开关
     * off→on 的重放不该把本子再开一次）；换 facility 就是换一个库，旧句柄交还。
     *
     * @param {object|null} storageDomain - `ctx.storageDomain`。
     */
    attach(storageDomain) {
      const next = storageDomain ?? null
      if (next === facility && closed === false) return
      generation += 1
      opening = null
      closed = false
      const previous = handle
      const owned = ownsHandle
      handle = null
      ownsHandle = false
      status = 'idle'
      error = null
      facility = next
      if (previous === null || owned !== true) return
      // 交还旧连接：关不掉的也只是留一条 warning，下一代照样能开。
      Promise.resolve(previous.close()).catch(cause => {
        logger?.warn('life-ledger: closing the handed-over task book failed: %s', describeError(cause))
      })
    },
    /** 打开（惰性：首次真正用到时才开）。 */
    open,
    /** 整本差事（三种状态都在）。 */
    list: () => withBook(async current => ({ tasks: current, task: null, changed: false })),
    /**
     * 登记一条差事并落盘（幂等）。
     *
     * @param {object} event - 同 {@link taskOf}。
     * @returns {Promise<{tasks: object[], task: object, created: boolean}>} 结果。
     */
    registerTask: event => withBook(current => register(current, event)),
    /**
     * 核销并落盘（幂等）。
     *
     * @param {string} taskId - 任务 id。
     * @param {object} [meta] - `at`（缺省取 clock）与 `note`。
     * @returns {Promise<{tasks: object[], task: object, changed: boolean}>} 结果。
     */
    completeTask: (taskId, meta = {}) => withBook(current => complete(current, taskId, {
      at: meta.at ?? nowIso(),
      note: meta.note,
    })),
    /**
     * 改口并落盘（原值进 amendHistory）。
     *
     * @param {string} taskId - 任务 id。
     * @param {object} patch - `taskContent` / `deadline` / `goalId`。
     * @param {object} [meta] - `at`（缺省取 clock）与 `note`。
     * @returns {Promise<{tasks: object[], task: object, changed: boolean}>} 结果。
     */
    amendTask: (taskId, patch = {}, meta = {}) => withBook(current => amend(current, taskId, patch, {
      at: meta.at ?? nowIso(),
      note: meta.note,
    })),
    /**
     * 扫逾期并落盘：被翻成 overdue 的行逐条写回。
     *
     * @param {string|Date} [now] - 这一眼的时间，缺省取 clock。
     * @returns {Promise<{tasks: object[], marked: object[]}>} 结果。
     */
    scan: now => withBook(current => scanOverdue(current, now ?? nowIso())),
    /** 还没交差的差事（pending + overdue）。 */
    pending: () => withBook(async current => ({ tasks: listPending(current), task: null, changed: false })),
    /** 某个会话的全部差事。 */
    bySession: sessionId => withBook(async current => ({
      tasks: listBySession(current, sessionId), task: null, changed: false,
    })),
    /** 按目标汇总挂靠的差事（读侧现算，不写盘、不碰目标域）。 */
    progressByGoal: () => withBook(async current => ({
      tasks: current, progress: progressByGoal(current), task: null, changed: false,
    })),
    /** 交还自己的连接；共享来的句柄归打开它的那个挂载关。 */
    async close() {
      // 先让排队的读改写落地，再断连接：一批账要么整批在库里，要么整批没写。
      await queue.catch(() => undefined)
      closed = true
      generation += 1
      opening = null
      const at = handle
      const owned = ownsHandle
      handle = null
      ownsHandle = false
      if (status === 'ready' || status === 'opening' || status === 'idle') status = 'closed'
      if (at === null || owned !== true) return
      try {
        await at.close()
      } catch (cause) {
        logger?.warn('life-ledger: closing the task book domain failed: %s', describeError(cause))
      }
    },
  }
}

/**
 * 建议转派活：`act <key> [deadline]` 的纯映射一半。
 *
 * 为什么要这个函数：`discoverCandidates` 只产 L1（"看一眼"），L2"建差事"没有
 * 生产者——`act` 今天只"记下"不建。用户在输入框里亲手 `act <key> 2026-12-20`，
 * 就是"帮我盯这件事、时限这天"的明确指令（不是系统擅自）：机器只做两件不发明的
 * 事——正文原样抄建议的 `reason`（用户已经看过这句话），时限按用户给的解析。
 *
 * 不发明清单：
 *
 * - 时限没给 → 不到这个函数（调用方走原来的"记下"路）；
 *   `taskOf` 缺 deadline 格就抛，"还没问"不能滑成"不设时限"。
 * - `无`/`null`/`不限` → `null`（用户明确说不设时限，与"还没问"是两件事）。
 * - `YYYY-MM-DD` → 当天 00:00 UTC；`2026-02-30` 这种不存在的日子抛
 *   （Date 会滚到 3 月 2 日——回读校验，不让滚）。
 * - 完整 ISO → 归一成 ISO；其他字符串一律抛，不猜。
 *
 * 纯函数，无时钟，不改入参。返回的是 `taskOf` 能直接吃的 event，
 * 合法性由调用方按老规矩再走一遍 `taskOf`（校验只有那一份，不另养）。
 *
 * @param {{reason?: string, goalId?: string, sessionId?: string, seq?: number,
 *          deadline?: string, issuedAt?: Date|string, frameworkVersion?: string,
 *          quote?: string}} input
 * @returns {object} `taskOf` 的 event。
 */
export function taskEventFromSuggestion(input = {}) {
  if (typeof input.reason !== 'string' || input.reason.trim() === '') {
    throw new TypeError('life-ledger tasks: 派活要抄建议的原话——reason 必须是正文字符串')
  }
  const raw = typeof input.deadline === 'string' ? input.deadline.trim() : ''
  let deadline
  if (raw === '无' || raw.toLowerCase() === 'null' || raw === '不限') {
    deadline = null
  } else if (/^\d{4}-\d{2}-\d{2}$/u.test(raw)) {
    const iso = `${raw}T00:00:00.000Z`
    const back = new Date(iso)
    if (Number.isNaN(back.getTime()) || back.toISOString().slice(0, 10) !== raw) {
      throw new TypeError(`life-ledger tasks: 不存在的日子：${raw}（要 YYYY-MM-DD，如 2026-12-20）`)
    }
    deadline = iso
  } else if (raw !== '' && !Number.isNaN(Date.parse(raw))) {
    deadline = new Date(raw).toISOString()
  } else {
    throw new TypeError(`life-ledger tasks: 时限看不懂：${raw === '' ? '(空)' : raw}（要 YYYY-MM-DD、完整 ISO，或"无"）`)
  }
  // sessionId/seq 的合法性由 taskIdOf 判——判词只有那一份，这里不另写。
  taskIdOf(input.sessionId, input.seq)
  if (input.issuedAt === undefined || input.issuedAt === null) {
    throw new TypeError('life-ledger tasks: 派活要时刻——input.issuedAt 必须由调用方注入（本模块无时钟）')
  }
  return {
    sessionId: input.sessionId,
    seq: input.seq,
    taskContent: input.reason,
    quote: typeof input.quote === 'string' ? input.quote : '',
    issuedAt: input.issuedAt,
    deadline,
    frameworkVersion: input.frameworkVersion,
    ...(typeof input.goalId === 'string' && input.goalId.trim() !== '' ? { goalId: input.goalId } : {}),
  }
}
