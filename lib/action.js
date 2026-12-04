/**
 * 行动引擎：把"该做什么"变成"做了什么"，并且每一步都留得住证据。
 *
 * ## 分级授权（L0–L4）
 *
 * | 级别 | 内容 | 默认 |
 * | --- | --- | --- |
 * | L0 | 只读观察 | 允许 |
 * | L1 | 分析并提出建议 | 允许 |
 * | L2 | 建任务、排计划、发提醒 | 允许 |
 * | L3 | 在预先授权范围内调用工具、执行可逆操作 | 允许（须在 `grants` 里登记范围） |
 * | L4 | 不可逆、财务决定、数据外发、删除、重大个人决定 | **默认拒绝**，须显式批准 |
 *
 * L4 的闸不是配置项——`authorize()` 对 L4 只认 `approval` 参数里当场给的批准，
 * 不认"以前批准过"。这条是有意留麻烦的：不可逆的事，每次都值得再多问一句。
 *
 * ## 幂等
 *
 * 每次行动带一个 `actionKey`。同一个 key 第二次提交不会执行第二次——`begin()`
 * 发现它已经存在就返回 `duplicate: true`，调用方据此跳过。这样后台重试、进程重启、
 * 用户连点两下都不会做出两份。
 *
 * ## 审计
 *
 * 每条行动落一条记录：原因、证据、内容、级别、时间、结果、失败原因、回滚方式。
 * 记录只追加，不改写。`lib/action.js` 只做纯函数与内存态；持久化由调用方负责
 * （`createActionLog()` 提供一个可落盘的最小实现）。
 *
 * @module life-ledger/action
 */

/** 授权级别。 */
export const ACTION_LEVELS = Object.freeze(['L0', 'L1', 'L2', 'L3', 'L4'])

/** 行动的终态。 */
export const ACTION_STATUSES = Object.freeze(['pending', 'done', 'failed', 'refused', 'skipped'])

/** 默认允许的级别：L0–L2。L3 需登记范围，L4 需当场批准。 */
export const DEFAULT_ALLOWED = Object.freeze(['L0', 'L1', 'L2'])

/** 行动模型版本。 */
export const ACTION_MODEL_VERSION = 1

const LEVELS = new Set(ACTION_LEVELS)
const STATUSES = new Set(ACTION_STATUSES)

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isText(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * 一次行动是否被放行。
 *
 * @param {{level: string, kind?: string, reversible?: boolean,
 *          grants?: string[], approval?: object|null, allowed?: string[]}} request
 *   - `level`：L0–L4。
 *   - `kind`：行动种类（`remind` / `create-task` / `write-file` / `delete` / `export` 等）。
 *   - `reversible`：是否可逆；L3 与 L4 都看它。
 *   - `grants`：已登记的 L3 范围（种列表）。
 *   - `approval`：L4 的当场批准，形如 `{by: 'user', at: '...'}`。
 *   - `allowed`：部署允许的级别（默认 L0–L2）。
 * @returns {{ok: boolean, level: string, reason: string}}
 */
export function authorize(request = {}) {
  const level = request.level
  if (!LEVELS.has(level)) return { ok: false, level, reason: `unknown level: ${String(level)}` }
  const allowed = Array.isArray(request.allowed) ? request.allowed : DEFAULT_ALLOWED

  // L4 永远先看当场批准：不认历史、不认配置。
  if (level === 'L4') {
    const approval = request.approval
    if (isPlainObject(approval) && approval.by === 'user' && isText(approval.at)) {
      return { ok: true, level, reason: 'user approved on the spot' }
    }
    return { ok: false, level, reason: 'L4 needs explicit user approval every time' }
  }

  // L3 必须在登记过的范围里，且只做可逆操作。
  if (level === 'L3') {
    if (!allowed.includes('L3')) return { ok: false, level, reason: 'L3 is not enabled for this deployment' }
    if (request.reversible === false) {
      return { ok: false, level, reason: 'a non-reversible action is never L3' }
    }
    const grants = Array.isArray(request.grants) ? request.grants : []
    if (isText(request.kind) && grants.includes(request.kind)) {
      return { ok: true, level, reason: `granted scope: ${request.kind}` }
    }
    return { ok: false, level, reason: `L3 scope not granted: ${String(request.kind)}` }
  }

  if (!allowed.includes(level)) return { ok: false, level, reason: `level ${level} is not enabled` }
  return { ok: true, level, reason: `${level} is allowed by default` }
}

/**
 * 造一条行动记录。
 *
 * @param {{actionKey: string, level: string, kind: string, reason: string,
 *          evidence?: string[], payload?: object, at?: string,
 *          rollback?: string|null, status?: string, taskId?: string|null}} input
 * @returns {object}
 */
export function actionOf(input = {}) {
  // 同上：记录时间必须由调用方给，否则同一次行动在不同时刻落账会得到不同时间。
  if (!isText(input.at) || Number.isNaN(Date.parse(input.at))) {
    throw new TypeError('life-ledger action: actionOf 需要时刻——input.at 必须由调用方注入（本模块无时钟）')
  }
  const at = input.at
  return {
    modelVersion: ACTION_MODEL_VERSION,
    actionKey: String(input.actionKey ?? ''),
    level: LEVELS.has(input.level) ? input.level : 'L0',
    kind: isText(input.kind) ? input.kind : 'unknown',
    reason: typeof input.reason === 'string' ? input.reason : '',
    evidence: Array.isArray(input.evidence) ? input.evidence.filter(isText) : [],
    payload: isPlainObject(input.payload) ? { ...input.payload } : {},
    status: STATUSES.has(input.status) ? input.status : 'pending',
    at,
    result: null,
    failure: null,
    refuseReason: null,
    rollback: typeof input.rollback === 'string' ? input.rollback : null,
    ...(isText(input.taskId) ? { taskId: input.taskId } : {}),
  }
}

/**
 * 校验一条行动记录。
 *
 * @param {object} value
 * @returns {string|null}
 */
export function actionIssue(value) {
  if (!isPlainObject(value)) return 'must be an object'
  if (!isText(value.actionKey)) return 'actionKey must be a non-empty string'
  if (!LEVELS.has(value.level)) return `level must be one of ${ACTION_LEVELS.join(', ')}`
  if (!isText(value.kind)) return 'kind must be a non-empty string'
  if (typeof value.reason !== 'string') return 'reason must be a string'
  if (!Array.isArray(value.evidence)) return 'evidence must be an array'
  if (!STATUSES.has(value.status)) return `status must be one of ${ACTION_STATUSES.join(', ')}`
  if (!isText(value.at) || Number.isNaN(Date.parse(value.at))) return 'at must be an ISO 8601 timestamp'
  if (value.status === 'failed' && !isText(value.failure)) return 'a failed action must say why'
  if (value.status !== 'failed' && isText(value.failure)) return 'only a failed action may carry failure'
  if (value.status === 'refused' && !isText(value.refuseReason)) return 'a refused action must say why it was refused'
  if (value.status !== 'refused' && isText(value.refuseReason)) return 'only a refused action may carry refuseReason'
  return null
}

/**
 * 一次行动的收尾：写结果或失败原因。
 *
 * @param {object} action
 * @param {{ok: boolean, result?: object, failure?: string, at?: string}} outcome
 * @returns {object} 新记录（不改原对象）。
 */
export function settleAction(action, outcome = {}) {
  if (!isPlainObject(action)) throw new Error('settleAction needs an action record')
  if (!isText(outcome.at) || Number.isNaN(Date.parse(outcome.at))) {
    throw new TypeError('life-ledger action: settleAction 需要时刻——outcome.at 必须由调用方注入（本模块无时钟）')
  }
  const at = outcome.at
  if (outcome.ok === true) {
    return {
      ...action,
      status: 'done',
      at,
      result: isPlainObject(outcome.result) ? { ...outcome.result } : null,
      failure: null,
    }
  }
  return {
    ...action,
    status: 'failed',
    at,
    result: null,
    failure: isText(outcome.failure) ? outcome.failure : 'unknown failure',
  }
}

/**
 * 行动账：内存态的幂等与审计。
 *
 * 只做三件事——判重、记账、查询。真正执行动作的代码由调用方写；这里提供的是
 * "同一件事不做两次"和"每件事都留痕"的骨架。
 *
 * @param {{limit?: number, now?: Function}} [options]
 * @returns {object}
 */
export function createActionLog(options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 1000
  const clock = typeof options.now === 'function' ? options.now : () => new Date()
  /** @type {Map<string, object>} */
  const entries = new Map()
  let order = []

  const trim = () => {
    while (order.length > limit) {
      const dropped = order.shift()
      entries.delete(dropped)
    }
  }

  return {
    /**
     * 登记一次即将执行的行动。返回 `duplicate: true` 表示这个 key 已经来过，
     * 调用方应当跳过执行。
     */
    begin(action) {
      if (!isPlainObject(action)) return { ok: false, problem: 'begin needs an action record' }
      const problem = actionIssue(action)
      if (problem !== null) return { ok: false, problem }
      if (entries.has(action.actionKey)) {
        return { ok: true, duplicate: true, entry: entries.get(action.actionKey) }
      }
      const record = { ...action, at: isText(action.at) ? action.at : clock().toISOString() }
      entries.set(record.actionKey, record)
      order.push(record.actionKey)
      trim()
      return { ok: true, duplicate: false, entry: record }
    },
    /** 收尾：把结果写回已有那条。key 不存在时返回 false。 */
    settle(actionKey, outcome) {
      const existing = entries.get(actionKey)
      if (existing === undefined) return { ok: false, problem: 'no such action' }
      const settled = settleAction(existing, outcome)
      entries.set(actionKey, settled)
      return { ok: true, entry: settled }
    },
    /** 读一条。 */
    get(actionKey) {
      return entries.get(actionKey) ?? null
    },
    /** 全部记录，按登记顺序。 */
    list() {
      return order.map(key => entries.get(key)).filter(Boolean)
    },
    /** 只读失败的那些——巡检与告警用。 */
    failures() {
      return this.list().filter(entry => entry.status === 'failed')
    },
    /** 有没有做过这件事。 */
    has(actionKey) {
      return entries.has(actionKey)
    },
    /** 清空（测试与世代切换用）。 */
    clear() {
      entries.clear()
      order = []
    },
    /** 统计。 */
    stats() {
      const byStatus = {}
      for (const status of ACTION_STATUSES) byStatus[status] = 0
      for (const entry of this.list()) byStatus[entry.status] += 1
      return { total: order.length, byStatus }
    },
  }
}

/**
 * 从认知与规划结果里挑出候选行动。**只建议，不执行。**
 *
 * 这是"主动发现"的实现：系统不该等用户问"我该做什么"，而该在看见信号时把
 * 候选摆出来。但候选只是候选——`level` 为 L1（分析建议），真要动手得走
 * `authorize()`。
 *
 * @param {{cognitions?: object[], tasks?: object[], drifts?: object[], now: Date}} input
 *   `drifts` 是 `lib/goals.js` 的 `goalDrift()` 产出；`now` 必给。
 * @returns {object[]} 候选行动（`createActionLog().begin()` 可直接吃）。
 */
export function discoverCandidates(input = {}) {
  // 时间源必须注入——理由同 cognition.js：`new Date()` 兜底会让同一批输入在
  // 不同时刻产出不同的 actionKey（key 里带日期），幂等就断了。
  if (input.now === undefined || input.now === null) {
    throw new TypeError('life-ledger action: discoverCandidates 需要时间源——input.now 必须由调用方注入（本模块无时钟）')
  }
  const now = input.now instanceof Date ? input.now : new Date(input.now)
  if (Number.isNaN(now.getTime())) {
    throw new TypeError(`life-ledger action: input.now 不是可解析的时间：${String(input.now)}`)
  }
  const cognitions = Array.isArray(input.cognitions) ? input.cognitions : []
  const tasks = Array.isArray(input.tasks) ? input.tasks : []
  const drifts = Array.isArray(input.drifts) ? input.drifts : []
  const found = []
  const stamp = now.toISOString()

  // 1. 被上游卡住的差事：提醒去解上游。
  for (const task of tasks) {
    if (!isPlainObject(task) || task.status !== 'blocked') continue
    if (!Array.isArray(task.blockedBy) || task.blockedBy.length === 0) continue
    found.push(actionOf({
      actionKey: `unblock:${task.taskId}:${stamp.slice(0, 10)}`,
      level: 'L1',
      kind: 'suggest',
      reason: `差事「${task.taskContent}」卡在上游 ${task.blockedBy.length} 件上`,
      evidence: [task.taskId, ...task.blockedBy],
      payload: { taskId: task.taskId, blockedBy: task.blockedBy },
      at: stamp,
    }))
  }

  // 2. 异常认知：需要本人确认的冲突。
  for (const item of cognitions) {
    if (!isPlainObject(item) || item.domain !== 'anomaly') continue
    found.push(actionOf({
      actionKey: `conflict:${(item.evidence ?? []).join(',')}:${stamp.slice(0, 10)}`,
      level: 'L1',
      kind: 'ask',
      reason: item.statement,
      evidence: Array.isArray(item.evidence) ? item.evidence : [],
      payload: { domain: 'anomaly' },
      at: stamp,
    }))
  }

  // 3. 目标偏差：到期没结、临期、长期没动静。只提"看一眼"，不提"该怎么做"——
  //    目标是主人的，系统提供的是信号，不是指令。
  for (const drift of drifts) {
    if (!isPlainObject(drift)) continue
    found.push(actionOf({
      actionKey: `goal-drift:${drift.goalId}:${drift.kind}:${stamp.slice(0, 10)}`,
      level: 'L1',
      kind: 'ask',
      reason: `目标「${drift.title}」${drift.detail}`,
      evidence: [drift.goalId],
      payload: { goalId: drift.goalId, driftKind: drift.kind, days: drift.days },
      at: stamp,
    }))
  }

  // 4. 待验证的假设：只摆出来，不当作事实。
  for (const item of cognitions) {
    if (!isPlainObject(item) || item.kind !== 'hypothesis') continue
    found.push(actionOf({
      actionKey: `verify:${(item.evidence ?? []).join(',')}:${stamp.slice(0, 10)}`,
      level: 'L1',
      kind: 'ask',
      reason: `待验证：${item.statement}`,
      evidence: Array.isArray(item.evidence) ? item.evidence : [],
      payload: { domain: item.domain },
      at: stamp,
    }))
  }

  return found
}

/**
 * 渲染行动的只读摘要，供注入段或界面用。
 *
 * @param {object[]} actions
 * @param {{limit?: number}} [options]
 * @returns {string}
 */
export function renderActionBlock(actions, options = {}) {
  const rows = (Array.isArray(actions) ? actions : []).filter(isPlainObject)
  if (rows.length === 0) return ''
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 8
  const lines = ['## 待办行动（AI 建议，不是已执行）']
  for (const action of rows.slice(0, limit)) {
    lines.push(`- [${action.level}] ${action.reason}`)
  }
  return lines.join('\n')
}

/**
 * 执行器：把"建议"变成"做过"，且每一步都过授权闸、都留痕。
 *
 * 这是 P4 缺的那一块。`createActionLog` 只管记账，`authorize` 只管判定，
 * 本函数把两者串起来，并**真正调用**传进来的执行体。
 *
 * ## 为什么执行体是注入的
 *
 * 因为"能做什么"取决于宿主。DSH 里有工具调用、有命令注册表；别处可能什么都没有。
 * 引擎不该假设自己跑在哪，所以执行体由调用方给——本模块只管：过闸、判重、执行、
 * 落账、失败处理。
 *
 * ## 失败怎么办
 *
 * 执行体抛错不往外抛：转成 `failed` 记录，`failure` 里写原因。调用方拿到的是结果，
 * 不是异常——后台任务不该因为一个动作失败就整条链断掉。
 *
 * ## 回滚
 *
 * 每条行动可以带 `rollback`（一句"怎么撤回"）。本模块**不执行**回滚——那需要宿主
 * 能力，而且回滚本身也该是一次受控行动。它只保证：这条记录上写着怎么撤。
 *
 * @param {{log: object, grants?: string[], allowed?: string[],
 *          approve?: Function, now?: Function}} options
 *   - `log`：`createActionLog()` 产出的账。
 *   - `grants`：已登记的 L3 范围。
 *   - `allowed`：部署允许的级别。
 *   - `approve`：L4 的批准来源；返回 `{by, at}` 或 `null`。不给就一律拒绝 L4。
 *   - `now`：时钟。
 * @returns {{run: Function, log: object}}
 */
export function createExecutor(options = {}) {
  const log = options.log
  if (!isPlainObject(log) || typeof log.begin !== 'function') {
    throw new TypeError('createExecutor needs an action log (createActionLog())')
  }
  const clock = typeof options.now === 'function' ? options.now : () => new Date()
  // grants 可以是数组，也可以是每次现取的函数（宿主传 () => config.actionGrants，
  // 设置页热提交后不用重启就生效）。函数抛错按空范围算——批准服务挂了绝不能变成
  // 默认放行（与 fault.test.mjs 里批准通道抛错按没批准算同一条规矩）。
  const readGrants = () => {
    if (typeof options.grants === 'function') {
      try {
        const value = options.grants()
        return Array.isArray(value) ? value : []
      } catch {
        return []
      }
    }
    return options.grants
  }

  /**
   * 跑一次行动。
   *
   * @param {{action: object, perform: Function}} request
   *   - `action`：要做什么（`actionOf()` 的形状）。
   *   - `perform`：真正干活的函数，收 `action` 返回任意结果。
   * @returns {Promise<{ok: boolean, status: string, entry: object|null, reason: string}>}
   */
  const run = async (request = {}) => {
    const action = request.action
    const perform = request.perform
    if (!isPlainObject(action)) return { ok: false, status: 'refused', entry: null, reason: 'no action given' }

    // 1. 先过授权闸。L4 的批准从 `approve()` 现问，不用调用方自己拼。
    let approval = null
    if (action.level === 'L4' && typeof options.approve === 'function') {
      try {
        approval = options.approve(action)
      } catch {
        approval = null
      }
    }
    const gate = authorize({
      level: action.level,
      kind: action.kind,
      reversible: action.payload?.reversible,
      grants: readGrants(),
      allowed: options.allowed,
      approval,
    })
    if (gate.ok !== true) {
      // 被拒也留痕：拒了什么、为什么拒，和做了什么是同一份账。
      //
      // 这里**不**走 `settle()`——它按 `ok: false` 把状态写成 `failed`，而拒绝不是
      // 失败：失败是"试了没成"，拒绝是"根本没试"。两者在审计里必须分开，否则
      // 「越权尝试」会被读成「执行出错」。
      const at = clock().toISOString()
      const refused = {
        ...actionOf({ ...action, at }),
        status: 'refused',
        at,
        // 拒绝的理由放 `refuseReason`，不复用 `failure`：失败是"试了没成"，
        // 拒绝是"根本没试"，两者在审计里必须分得开。
        refuseReason: gate.reason,
      }
      log.begin(refused)
      return { ok: false, status: 'refused', entry: log.get(action.actionKey), reason: gate.reason }
    }

    // 2. 判重。同一个 key 来过就不再做第二次——后台重试、用户连点都靠这条。
    const begun = log.begin(action)
    if (begun.ok !== true) {
      return { ok: false, status: 'refused', entry: null, reason: begun.problem ?? 'could not begin' }
    }
    if (begun.duplicate === true) {
      return { ok: true, status: 'skipped', entry: begun.entry, reason: 'already done' }
    }

    // 3. 执行。抛错不外抛，转成 failed 记录。
    if (typeof perform !== 'function') {
      const at = clock().toISOString()
      log.settle(action.actionKey, { ok: false, failure: 'no performer given', at })
      return { ok: false, status: 'failed', entry: log.get(action.actionKey), reason: 'no performer given' }
    }
    try {
      const result = await perform(action)
      const at = clock().toISOString()
      log.settle(action.actionKey, {
        ok: true,
        result: isPlainObject(result) ? result : { value: result ?? null },
        at,
      })
      return { ok: true, status: 'done', entry: log.get(action.actionKey), reason: '' }
    } catch (cause) {
      const at = clock().toISOString()
      const failure = cause instanceof Error ? cause.message : String(cause)
      log.settle(action.actionKey, { ok: false, failure, at })
      return { ok: false, status: 'failed', entry: log.get(action.actionKey), reason: failure }
    }
  }

  return { run, log }
}
