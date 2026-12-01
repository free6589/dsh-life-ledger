/**
 * 目标台账（期四 A 方案）的离线检查：domain 声明、goalId 的确定性与幂等、三条硬规则
 * （深度 ≤3 / 顶层 active ≤5 / 单目标下 active 阶段 ≤3）、结项规则（abandon 必须带
 * reason）、树形 list、进度读侧汇总（某目标下已核销/总挂靠数）、tasks 带 goalId 挂靠与
 * 旧行无 goalId 兼容，以及 fold 层的晚睡标记（23:30 user 有、12:00 无、改 sleepBaseline
 * 判定随动）。
 *
 * 目标域与差事域是两本账：这里只验纯函数与读侧汇总，落盘那一半（createGoalStore 在
 * storageDomain 上写读一条龙）由 lib/verdicts.js 同形的域句柄测试模式覆盖，本文件不冒充
 * 真后端。晚睡标记只验 lateNightOf 的判定（recordOf 未导出，标记落进 fields 是它的调用方
 * 的事）。
 *
 * 跑法：`node --test scripts/goals-test.mjs`。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { resolveConfig } from '../lib/config.js'
import { lateNightOf } from '../lib/fold.js'
import {
  GOALS_DOMAIN_NAME, GOALS_DOMAIN_VERSION, GROWTH_LINES, GOAL_STATUSES, GOAL_SCHEMA,
  TABLE_GOALS, DOMAIN_SPEC, MAX_GOAL_DEPTH, MAX_TOP_ACTIVE, MAX_ACTIVE_PHASES,
  abandonGoal, achieveGoal, assertDomainSpec, goalIdOf, goalKey, goalOf, hardRuleIssue,
  listTree, registerGoal, summarizeProgress,
} from '../lib/goals.js'
import {
  TABLE_TASKS, TASKS_DOMAIN_NAME, TASK_SCHEMA, complete, progressByGoal, register, taskOf,
} from '../lib/tasks.js'

const SESSION = 'session-goals'
const FIXED = new Date('2026-11-29T12:00:00.000Z')

/** 一个登记事件：seq 与 title 一一对应，重放换 title 也不该换身份。 */
function ev(seq, overrides = {}) {
  return {
    sessionId: SESSION,
    seq,
    title: `目标 ${seq}`,
    growthLine: 'body',
    ...overrides,
  }
}

/** 一个任务登记事件（goalId 可选）。 */
function taskEv(overrides = {}) {
  return {
    sessionId: SESSION,
    seq: 90,
    taskContent: '30 分钟跑步',
    quote: '跑完报数',
    issuedAt: '2026-11-29T10:00:00.000Z',
    deadline: '2026-11-29T23:00:00.000Z',
    frameworkVersion: '1.6.0',
    ...overrides,
  }
}

/** 某一本地时刻的 ISO 串：与运行环境时区无关，`new Date(…).getHours()` 恰是 hour。 */
function atLocal(hour, minute) {
  const d = new Date('2026-11-29T00:00:00.000Z')
  d.setHours(hour, minute, 0, 0)
  return d.toISOString()
}

test('goal domain declares one per-record table under life_ledger_goals', () => {
  assert.equal(GOALS_DOMAIN_NAME, 'life_ledger_goals')
  assert.match(GOALS_DOMAIN_NAME, /^[a-z][a-z0-9_]*$/u, 'domain 名必须过 UNIT_NAME_RE')
  assert.equal(GOALS_DOMAIN_VERSION, 1)
  assert.equal(TABLE_GOALS, 'goals')
  assert.equal(assertDomainSpec(DOMAIN_SPEC), null, '声明过了形状检查')
  assert.deepEqual(Object.keys(DOMAIN_SPEC.tables), [TABLE_GOALS])
  assert.equal(DOMAIN_SPEC.layout, 'per-record', '一个目标一个文件')
  assert.equal(DOMAIN_SPEC.invalidRecords, 'backup-and-skip')
  assert.equal(DOMAIN_SPEC.global, undefined, '不声明 global 槽')
  assert.equal(DOMAIN_SPEC.tables[TABLE_GOALS].valueSchema, GOAL_SCHEMA)
})

test('assertDomainSpec rejects what the real facility rejects', () => {
  assert.match(assertDomainSpec(null), /must be an object/u)
  assert.match(assertDomainSpec({ ...DOMAIN_SPEC, name: 'life-ledger-goals' }), /must match/u)
  assert.match(assertDomainSpec({ ...DOMAIN_SPEC, version: 1.5 }), /non-negative integer/u)
  assert.match(assertDomainSpec({ ...DOMAIN_SPEC, version: -1 }), /non-negative integer/u)
  assert.match(assertDomainSpec({ ...DOMAIN_SPEC, layout: 'rows' }), /layout/u)
  assert.match(assertDomainSpec({ ...DOMAIN_SPEC, invalidRecords: 'skip' }), /invalidRecords/u)
  assert.match(assertDomainSpec({ ...DOMAIN_SPEC, global: {} }), /global slot/u)
  assert.match(
    assertDomainSpec({ ...DOMAIN_SPEC, tables: { goals: {} } }),
    /must declare a valueSchema with parse\(\)/u,
  )
  assert.match(
    assertDomainSpec({ ...DOMAIN_SPEC, tables: { 'bad-name': { valueSchema: GOAL_SCHEMA } } }),
    /must match/u,
  )
})

test('goalIdOf is a deterministic uuid v5: same event same id, new seq or session is a new goal', () => {
  const first = goalIdOf(SESSION, 7)
  assert.equal(goalIdOf(SESSION, 7), first, '同一事件永远同一串')
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
  assert.match(first, /^[A-Za-z0-9_-]+$/u, 'id 必须能当 per-record 的 key')
  assert.notEqual(goalIdOf(SESSION, 8), first, '换 seq 是另一个目标')
  assert.notEqual(goalIdOf('session-other', 7), first, '换会话是另一个目标')
  assert.equal(goalKey(first), first, 'uuid 本身就是合法 key')
  assert.throws(() => goalIdOf('', 1), /sessionId/u)
  assert.throws(() => goalIdOf(SESSION, -1), /seq/u)
  assert.throws(() => goalIdOf(SESSION, 1.5), /seq/u)
  assert.throws(() => goalIdOf(SESSION, 1e21), /seq/u)
  assert.throws(() => goalKey('not-a-goal'), /目标 id|goalKey/u)
})

test('goalOf fills identity and starts active, keeping the ten-key contract', () => {
  const row = goalOf(ev(3), { now: FIXED })
  assert.deepEqual(Object.keys(row), [
    'goalId', 'parentId', 'title', 'growthLine', 'status', 'createdAt', 'dueAt', 'closedAt', 'closeReason', 'seq',
  ])
  assert.equal(row.goalId, goalIdOf(SESSION, 3))
  assert.equal(row.parentId, null, '顶层目标 parentId 是 null')
  assert.equal(row.status, 'active', '登记只从 active 起步')
  assert.equal(row.createdAt, FIXED.toISOString())
  assert.equal(row.dueAt, null, '没给期限就是没设期限')
  assert.equal(row.closedAt, null)
  assert.equal(row.closeReason, null)
  assert.equal(row.seq, 3)
  assert.equal(GOAL_SCHEMA.parse(row), row, '登记出的行就是 schema 认的整张卡')

  assert.equal(goalOf(ev(4, { dueAt: '2026-12-31T23:59:59.000Z' }), { now: FIXED }).dueAt, '2026-12-31T23:59:59.000Z')
  assert.equal(goalOf(ev(5, { parentId: goalIdOf(SESSION, 3) }), { now: FIXED }).parentId, goalIdOf(SESSION, 3))
  assert.throws(() => goalOf(ev(6)), /时间源|now/u, '没给 now 就抛，不偷看钟')
  assert.throws(() => goalOf(null, { now: FIXED }), /事件对象/u)
})

test('GOAL_SCHEMA: enums and the ten fields, unknown keys refused', () => {
  const active = goalOf(ev(2), { now: FIXED })
  for (const growthLine of GROWTH_LINES) {
    assert.equal(GOAL_SCHEMA.parse({ ...active, growthLine }).growthLine, growthLine)
  }
  for (const status of GOAL_STATUSES) {
    const sample = status === 'active'
      ? active
      : {
        ...active,
        status,
        closedAt: FIXED.toISOString(),
        closeReason: status === 'abandoned' ? '没时间' : null,
      }
    assert.equal(GOAL_SCHEMA.parse(sample).status, status)
  }
  assert.deepEqual([...GROWTH_LINES], ['body', 'skill', 'social'], '成长线三选一，不多不少')
  assert.deepEqual([...GOAL_STATUSES], ['active', 'achieved', 'abandoned'], '状态三档，没有第四种结局')
  assert.throws(() => GOAL_SCHEMA.parse({ ...active, growthLine: 'mind' }), /growthLine 只允许/u)
  assert.throws(() => GOAL_SCHEMA.parse({ ...active, status: 'done' }), /status 只允许/u)
  assert.throws(() => GOAL_SCHEMA.parse({ ...active, score: 1 }), /不接受字段 "score"/u)
  assert.throws(() => GOAL_SCHEMA.parse({ ...active, title: '   ' }), /title 必须是非空字符串/u)
  assert.throws(() => GOAL_SCHEMA.parse({ ...active, createdAt: '昨天' }), /createdAt/u)
  assert.throws(() => GOAL_SCHEMA.parse({ ...active, parentId: 'not-a-uuid' }), /parentId/u)
  for (const key of Object.keys(active)) {
    const missing = { ...active }
    delete missing[key]
    assert.throws(() => GOAL_SCHEMA.parse(missing), new RegExp(`缺字段 "${key}"`, 'u'))
  }
})

test('closeRule: abandoned must carry a reason, achieved may leave it null, active cannot carry closed fields', () => {
  const row = goalOf(ev(1), { now: FIXED })
  assert.throws(
    () => GOAL_SCHEMA.parse({ ...row, status: 'abandoned', closedAt: FIXED.toISOString(), closeReason: null }),
    /abandon 必须带 reason/u,
  )
  assert.throws(
    () => GOAL_SCHEMA.parse({ ...row, status: 'abandoned', closedAt: FIXED.toISOString(), closeReason: '   ' }),
    /abandon 必须带 reason/u,
  )
  assert.throws(() => abandonGoal([row], row.goalId, { at: FIXED }), /abandon 必须带 reason/u, '弃项必须说清为什么')
  assert.throws(() => GOAL_SCHEMA.parse({ ...row, closedAt: FIXED.toISOString() }), /active 目标不能带 closedAt/u)

  const abandoned = abandonGoal([row], row.goalId, { at: FIXED, reason: '膝盖疼，先放' })
  assert.equal(abandoned.changed, true)
  assert.equal(abandoned.goal.status, 'abandoned')
  assert.equal(abandoned.goal.closeReason, '膝盖疼，先放')
  assert.equal(abandoned.goal.closedAt, FIXED.toISOString())

  const achieved = achieveGoal([row], row.goalId, { at: FIXED })
  assert.equal(achieved.goal.status, 'achieved')
  assert.equal(achieved.goal.closeReason, null, '做成就是做成，结果语可空')
  const withResult = achieveGoal([row], row.goalId, { at: FIXED, result: '64.8kg' })
  assert.equal(withResult.goal.closeReason, '64.8kg')
  assert.throws(() => achieveGoal([row], row.goalId, { at: FIXED, result: '   ' }), /结果语可空.*非空字符串|非空字符串/u)

  // 结项是终点：换一种结局再结就拒。
  const done = achieveGoal([row], row.goalId, { at: FIXED })
  assert.throws(
    () => abandonGoal(done.records, row.goalId, { at: FIXED, reason: 'x' }),
    /已结项/u,
  )
  assert.equal(achieveGoal(done.records, row.goalId, { at: FIXED }).changed, false, '已结项再按同一结局结是空操作')
})

test('registerGoal is idempotent by event identity: the same event keeps one row', () => {
  const first = registerGoal([], ev(5), { now: FIXED })
  assert.equal(first.created, true)
  assert.equal(first.records.length, 1)

  const replay = registerGoal(first.records, ev(5, { title: '换了个说法的同一个目标' }), { now: FIXED })
  assert.equal(replay.created, false, '同一 sessionId+seq 不该再落一行')
  assert.equal(replay.records, first.records, '幂等时原数组原样返回')
  assert.equal(replay.goal.title, '目标 5', '以先落的为准，不覆盖')
  assert.equal(replay.records.length, 1, '重放不过硬规则：不新增')

  const next = registerGoal(first.records, ev(6), { now: FIXED })
  assert.equal(next.created, true, '另一个事件是另一个目标')
  assert.equal(next.records.length, 2)
  assert.notEqual(next.records[1].goalId, next.records[0].goalId)
})

test('hard rule ①: depth ≤ 3 (top=1, phase=2, sub=3, a 4th level is refused)', () => {
  let records = registerGoal([], ev(1, { title: '身体', growthLine: 'body' }), { now: FIXED }).records
  const top = records[0]
  records = registerGoal(records, ev(2, { title: '跑步', parentId: top.goalId }), { now: FIXED }).records
  const phase = records[1]
  records = registerGoal(records, ev(3, { title: '5k 配速', parentId: phase.goalId }), { now: FIXED }).records
  assert.equal(records.length, 3, '三层都收')

  const sub = records[2]
  assert.throws(
    () => registerGoal(records, ev(4, { title: '第 4 层', parentId: sub.goalId }), { now: FIXED }),
    /硬规则①/u,
  )
  assert.match(
    hardRuleIssue(records, goalOf(ev(4, { parentId: sub.goalId }), { now: FIXED })),
    /硬规则①/u,
  )
  // 父目标不在台账里：不是静默当顶层，而是报出来。
  assert.throws(
    () => registerGoal(records, ev(5, { parentId: goalIdOf('ghost', 1) }), { now: FIXED }),
    /不在台账里/u,
  )
})

test('hard rule ②: at most 5 top-level active goals, closed ones free the slot', () => {
  let records = []
  for (let seq = 1; seq <= MAX_TOP_ACTIVE; seq += 1) {
    records = registerGoal(records, ev(seq, { growthLine: 'skill' }), { now: FIXED }).records
  }
  assert.equal(records.length, MAX_TOP_ACTIVE)
  assert.throws(
    () => registerGoal(records, ev(6, { growthLine: 'skill' }), { now: FIXED }),
    /硬规则②/u,
  )

  const closed = achieveGoal(records, records[0].goalId, { at: FIXED })
  const sixth = registerGoal(closed.records, ev(6, { growthLine: 'skill' }), { now: FIXED })
  assert.equal(sixth.created, true, '结项的不再占 active 名额')
})

test('hard rule ③: a single goal holds at most 3 active phases, closed ones free the slot', () => {
  let records = registerGoal([], ev(1, { title: '身体' }), { now: FIXED }).records
  const top = records[0]
  for (let seq = 2; seq <= MAX_ACTIVE_PHASES + 1; seq += 1) {
    records = registerGoal(records, ev(seq, { title: `阶段 ${seq}`, parentId: top.goalId }), { now: FIXED }).records
  }
  assert.equal(records.length, MAX_ACTIVE_PHASES + 1, '1 顶层 + 3 阶段')

  const phase2 = records[1]
  assert.throws(
    () => registerGoal(records, ev(5, { title: '第 4 个阶段', parentId: top.goalId }), { now: FIXED }),
    /硬规则③/u,
  )
  // 不同父目标互不占名额：另一个顶层目标还能带自己的 3 个阶段。
  const secondTop = registerGoal(records, ev(9, { title: '本事', growthLine: 'skill' }), { now: FIXED })
  assert.equal(secondTop.created, true)

  const closed = achieveGoal(records, phase2.goalId, { at: FIXED })
  const fourth = registerGoal(closed.records, ev(5, { title: '第 4 个阶段', parentId: top.goalId }), { now: FIXED })
  assert.equal(fourth.created, true, '结掉的阶段不占 active 名额')
})

test('listTree returns the goal tree with children in registration order', () => {
  let records = registerGoal([], ev(1, { title: '身体' }), { now: FIXED }).records
  const top = records[0]
  records = registerGoal(records, ev(2, { title: '跑步', parentId: top.goalId }), { now: FIXED }).records
  const phase = records[1]
  records = registerGoal(records, ev(3, { title: '5k 配速', parentId: phase.goalId }), { now: FIXED }).records
  records = registerGoal(records, ev(4, { title: '读书', growthLine: 'skill' }), { now: FIXED }).records

  const tree = listTree(records)
  assert.equal(tree.length, 2, '两个顶层目标')
  assert.equal(tree[0].goal.title, '身体')
  assert.equal(tree[0].children.length, 1)
  assert.equal(tree[0].children[0].goal.title, '跑步')
  assert.equal(tree[0].children[0].children.length, 1)
  assert.equal(tree[0].children[0].children[0].goal.title, '5k 配速')
  assert.equal(tree[1].goal.title, '读书')
  assert.equal(tree[1].children.length, 0)

  // 父目标不在（盘上的行被动过）：挂到顶层，不静默丢行。
  const orphan = [...records, { ...records[1], goalId: goalIdOf('orphan', 99), parentId: goalIdOf('ghost', 7) }]
  const orphanTree = listTree(orphan)
  assert.ok(
    orphanTree.some(node => node.goal.goalId === goalIdOf('orphan', 99)),
    '指向不存在父行的目标挂到顶层，不丢',
  )
})

test('summarizeProgress counts by status and growth line, and tracks topActive', () => {
  let records = registerGoal([], ev(1, { growthLine: 'body' }), { now: FIXED }).records
  records = registerGoal(records, ev(2, { growthLine: 'skill' }), { now: FIXED }).records
  records = registerGoal(records, ev(3, { growthLine: 'body' }), { now: FIXED }).records
  records = achieveGoal(records, records[0].goalId, { at: FIXED }).records
  records = abandonGoal(records, records[1].goalId, { at: FIXED, reason: '没时间' }).records

  const summary = summarizeProgress(records)
  assert.equal(summary.total, 3)
  assert.equal(summary.active, 1)
  assert.equal(summary.achieved, 1)
  assert.equal(summary.abandoned, 1)
  assert.equal(summary.topActive, 1, '只有 active 的顶层目标计入')
  assert.deepEqual(summary.byGrowthLine.body, { total: 2, active: 1, achieved: 1, abandoned: 0 })
  assert.deepEqual(summary.byGrowthLine.skill, { total: 1, active: 0, achieved: 0, abandoned: 1 })
  assert.deepEqual(summary.byGrowthLine.social, { total: 0, active: 0, achieved: 0, abandoned: 0 })
})

test('goal progress is a read-side tally: completed/total per goal, unattached tasks ignored', () => {
  const goalId = goalIdOf(SESSION, 1)
  const a = register([], taskEv({ seq: 1, goalId })).task
  const b = register([], taskEv({ seq: 2, goalId })).task
  const c = register([], taskEv({ seq: 3 })).task
  const rows = complete([a, b, c], a.taskId, { at: FIXED }).tasks

  assert.deepEqual(progressByGoal(rows), [
    { goalId, total: 2, completed: 1, open: 1, overdue: 0 },
  ], '没挂目标的差事不进任何一组；已核销/总挂靠就是 completed/total')
  assert.deepEqual(progressByGoal([]), [], '没有挂靠就是空汇总')
})

test('a task goalId rides on registration and a legacy row without goalId still parses', () => {
  const goalId = goalIdOf(SESSION, 1)
  const row = taskOf(taskEv({ goalId }))
  assert.equal(row.goalId, goalId, '登记带上的 goalId 原样落行')
  assert.equal(TASK_SCHEMA.parse(row).goalId, goalId, '读回值原样')

  const bare = taskOf(taskEv())
  assert.equal('goalId' in bare, false, '没有 goalId 的登记不补这一格')
  assert.equal(TASK_SCHEMA.parse(bare).status, 'pending', '旧行（无 goalId）照常读')
  assert.equal('goalId' in TASK_SCHEMA.parse(bare), false, '读不迁移、不补默认')
})

test('lateNight: 23:40 flagged, 23:00 and 12:00 not, and the line follows sleepBaseline', () => {
  const config = resolveConfig({})
  assert.equal(config.routine.sleepBaseline, '23:30', '默认睡线是 23:30')

  const late = { time: atLocal(23, 40), type: 'user/message', seq: 1 }
  const noon = { time: atLocal(12, 0), type: 'user/message', seq: 2 }
  assert.equal(lateNightOf(late, config), true, '23:40 过了 23:30 睡线，标候选')
  assert.equal(lateNightOf(noon, config), false, '12:00 不过线，不标')
  assert.equal(lateNightOf({ time: atLocal(23, 30) }, config), true, '恰好等于睡线算过线（[baseline, 24:00)）')
  assert.equal(lateNightOf({ time: atLocal(23, 0) }, config), false, '23:00 在 23:30 睡线之前，不标')

  // 改 sleepBaseline 判定随动：同一条 22:30 的消息，随线走。
  const earlier = resolveConfig({ routine: { sleepBaseline: '22:00' } })
  const halfTen = { time: atLocal(22, 30) }
  assert.equal(lateNightOf(halfTen, config), false, '没改之前 22:30 还不过 23:30 的线')
  assert.equal(lateNightOf(halfTen, earlier), true, '睡线改到 22:00，22:30 就过线')
  assert.equal(lateNightOf({}, config), false, '没有 time 就不判')
})
