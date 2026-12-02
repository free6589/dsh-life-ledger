/**
 * 任务本数据层（期一）的离线检查：domain 声明、TASK_SCHEMA 的收与拒、uuid 派生、
 * 六个纯函数（登记幂等 / 无时限永不逾期 / 逾期边界 / 核销幂等 / 改口留痕 / 无撤销），
 * 以及 `lib/memory.js` 里那一段「追加 tasks 域初始化与 open 句柄」的接线。
 *
 * 存储桩只复刻句柄用到的那几样（open → 表句柄 get/put/entries/size、close、落盘前跑
 * schema）。真正的后端（`~/.dsh/storages/life_ledger_tasks/` 的目录与 0700/0600、
 * JSON 每记录一份）是 storageDomain 的事，由 `npm run check:live` 那条线验，stub 不冒充。
 *
 * Run with `node --test scripts/tasks-test.mjs`.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { resolveConfig } from '../lib/config.js'
import { RECORD_MEMBERS, STATE_VERSION } from '../lib/fold.js'
import { createMemoryBridge } from '../lib/memory.js'
import {
  TABLE_TASKS, TASKS_DOMAIN_NAME, TASKS_DOMAIN_SPEC, TASKS_DOMAIN_VERSION, TASK_SCHEMA,
  TASK_STATUSES, amend, assertTasksDomainSpec, complete, createTaskBook, listBySession,
  listPending, progressByGoal, register, scanOverdue, taskIdOf, taskKey, taskOf,
  blockersOf, listBlocked, recomputeBlocked,
} from '../lib/tasks.js'
import * as tasksModule from '../lib/tasks.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const FIXED = new Date('2026-11-29T12:00:00.000Z')
const TS = FIXED.toISOString()
const config = resolveConfig({})

/** One registration event, as the extraction side will hand it over. */
function event(overrides = {}) {
  return {
    sessionId: 'session-a',
    seq: 11,
    taskContent: '30 分钟跑步',
    quote: '30 分钟跑完，回来报数',
    issuedAt: '2026-11-29T10:00:00.000Z',
    deadline: '2026-11-29T23:00:00.000Z',
    frameworkVersion: '1.3.0',
    ...overrides,
  }
}

/** A storageDomain stand-in with the shape the task book uses. */
function createStorage() {
  const domains = new Map()
  /** name → the handle the facility hands out; the memory bridge asks this table for liveness. */
  const handles = new Map()
  const calls = { opens: 0, closes: 0, puts: [] }
  const openedNames = []

  const tableHandle = (domainState, spec, name) => {
    const store = domainState.tables.get(name)
    const assertReadable = () => {
      if (domainState.closed) {
        throw Object.assign(new Error(`domain '${spec.name}' is closed`), { code: 'closed' })
      }
    }
    return {
      get: (key) => {
        assertReadable()
        return store.get(key)
      },
      entries: () => {
        assertReadable()
        return store.entries()
      },
      get size() {
        assertReadable()
        return store.size
      },
      async put(key, value) {
        assertReadable()
        // The domain validates stored rows at open, not on put: a value that never
        // parsed would land and be skipped by the next open. The stub refuses it.
        spec.tables[name].valueSchema.parse(value)
        calls.puts.push({ domain: spec.name, table: name, key, value })
        store.set(key, value)
      },
    }
  }

  const storageDomain = {
    async open(spec) {
      calls.opens += 1
      const problem = assertTasksDomainSpec(spec)
      if (problem !== null) throw new Error(problem)
      if (domains.has(spec.name)) {
        throw Object.assign(new Error(`domain '${spec.name}' is already open`), { code: 'already-open' })
      }
      const domainState = { closed: false, tables: new Map() }
      for (const name of Object.keys(spec.tables)) domainState.tables.set(name, new Map())
      openedNames.push(spec.name)
      domains.set(spec.name, domainState)
      const handle = {
        name: spec.name,
        table: name => tableHandle(domainState, spec, name),
        async close() {
          domainState.closed = true
          calls.closes += 1
          domains.delete(spec.name)
          handles.delete(spec.name)
        },
      }
      handles.set(spec.name, handle)
      return handle
    },
    get: name => handles.get(name),
  }

  return { calls, domains, openedNames, storageDomain }
}

test('the task book declares one per-record table under life_ledger_tasks', () => {
  assert.equal(TASKS_DOMAIN_NAME, 'life_ledger_tasks')
  assert.equal(TASKS_DOMAIN_VERSION, 1)
  assert.equal(TABLE_TASKS, 'tasks')
  assert.equal(assertTasksDomainSpec(TASKS_DOMAIN_SPEC), null, 'the declaration passes the shape check')
  assert.deepEqual(Object.keys(TASKS_DOMAIN_SPEC.tables), [TABLE_TASKS])
  assert.equal(TASKS_DOMAIN_SPEC.layout, 'per-record')
  assert.equal(TASKS_DOMAIN_SPEC.invalidRecords, 'backup-and-skip')
  assert.equal(TASKS_DOMAIN_SPEC.global, undefined, 'no global slot is declared')
  // 四档：blocked 是「卡在上游」，不是「撤销」——差事一旦登记就没有撤销这条路。
  assert.deepEqual([...TASK_STATUSES], ['pending', 'overdue', 'blocked', 'completed'], 'no revoke status exists')
  for (const forbidden of ['cancelled', 'revoked', 'deleted', 'dropped']) {
    assert.equal(TASK_STATUSES.includes(forbidden), false, `${forbidden} 不该成为一种状态`)
  }
})

test('the domain shape check rejects what the real facility rejects', () => {
  assert.match(assertTasksDomainSpec({ ...TASKS_DOMAIN_SPEC, name: 'life-ledger-tasks' }), /must match/u)
  assert.match(assertTasksDomainSpec({ ...TASKS_DOMAIN_SPEC, version: -1 }), /non-negative integer/u)
  assert.match(assertTasksDomainSpec({ ...TASKS_DOMAIN_SPEC, layout: 'rows' }), /layout/u)
  assert.match(assertTasksDomainSpec({ ...TASKS_DOMAIN_SPEC, invalidRecords: 'skip' }), /invalidRecords/u)
  assert.match(assertTasksDomainSpec({ ...TASKS_DOMAIN_SPEC, global: {} }), /global slot/u)
  assert.match(assertTasksDomainSpec({ ...TASKS_DOMAIN_SPEC, tables: { tasks: {} } }), /valueSchema/u)
})

test('the task id is a deterministic uuid derived from sessionId and seq', () => {
  const first = taskIdOf('session-a', 11)
  assert.equal(first, taskIdOf('session-a', 11), 'the same registration event always gets the same id')
  assert.match(first, UUID)
  assert.notEqual(first, taskIdOf('session-a', 12), 'a different seq is a different task')
  assert.notEqual(first, taskIdOf('session-b', 11), 'a different session is a different task')
  assert.equal(taskKey(first), first, 'a uuid is already a safe per-record key')
  assert.throws(() => taskIdOf('', 1), /session id/u)
  assert.throws(() => taskIdOf('session-a', -1), /seq/u)
  assert.throws(() => taskIdOf('session-a', 1e21), /seq/u)
  assert.throws(() => taskKey('not-a-uuid'), /task id/u)
})

test('the task schema accepts a registered row and names what it rejects', () => {
  const row = taskOf(event())
  assert.equal(TASK_SCHEMA.parse(row), row, 'a valid row parses to itself')
  assert.equal(row.status, 'pending', 'a registered task starts pending')
  assert.equal(row.closeRecord, null)
  assert.deepEqual(row.amendHistory, [])
  assert.equal(row.deadline, '2026-11-29T23:00:00.000Z')
  assert.equal(taskOf(event({ deadline: null })).deadline, null, 'null is the explicit "no deadline"')

  const completed = complete([row], row.taskId, { at: FIXED.toISOString() }).task
  assert.deepEqual(completed.closeRecord, { at: FIXED.toISOString(), note: '', from: 'pending' })

  const cases = [
    [{ ...row, status: 'done' }, /status must be/u],
    [{ ...row, status: 'revoked' }, /status must be/u],
    [{ ...row, status: undefined }, /status must be/u],
    [{ ...row, deadline: 'tonight' }, /deadline must be/u],
    [{ ...row, deadline: undefined }, /deadline must be/u],
    [{ ...row, taskId: 'task-1' }, /taskId must be/u],
    [{ ...row, sessionId: '' }, /sessionId/u],
    [{ ...row, seq: 1.5 }, /seq/u],
    [{ ...row, taskContent: '' }, /taskContent/u],
    [{ ...row, quote: 42 }, /quote/u],
    [{ ...row, issuedAt: 'noon' }, /issuedAt/u],
    [{ ...row, status: 'completed' }, /closeRecord/u],
    [{ ...row, closeRecord: { at: FIXED.toISOString(), note: '' } }, /only a completed/u],
    [{ ...row, status: 'overdue', deadline: null }, /overdue task must carry a deadline/u],
    [{
      ...row,
      amendHistory: [{ at: FIXED.toISOString(), note: '', before: { taskContent: 'a', deadline: null } }],
    }, /"after"/u],
    [null, /must be an object/u],
  ]
  for (const [value, pattern] of cases) assert.throws(() => TASK_SCHEMA.parse(value), pattern)
})

test('registration is idempotent: the same event returns the original row', () => {
  const first = register([], event())
  assert.equal(first.created, true)
  assert.equal(first.tasks.length, 1)

  const replay = register(first.tasks, event({ taskContent: '30 分钟跑步（重放时换了个说法）' }))
  assert.equal(replay.created, false, 'a replayed registration never adds a second row')
  assert.equal(replay.tasks.length, 1)
  assert.equal(replay.tasks, first.tasks, 'the book is handed back untouched')
  assert.equal(replay.task, first.task, 'the original row is the answer, not the fresh parse')
  assert.equal(replay.task.taskContent, '30 分钟跑步')

  const next = register(first.tasks, event({ seq: 12 }))
  assert.equal(next.created, true)
  assert.equal(next.tasks.length, 2, 'another seq is another task')
  assert.equal(first.tasks.length, 1, 'the input array is never mutated')
})

test('a registration must state its deadline instead of guessing one', () => {
  assert.throws(() => register([], event({ deadline: undefined })), /must state deadline/u)
  assert.throws(() => taskOf(event({ deadline: 'some time' })), /deadline must be/u)
  assert.equal(taskOf(event({ deadline: null })).deadline, null)
})

test('a task with no deadline is never overdue, however long it hangs', () => {
  const row = register([], event({ deadline: null })).task
  const scan = scanOverdue([row], '2036-01-01T00:00:00.000Z')
  assert.equal(scan.marked.length, 0)
  assert.equal(scan.tasks[0].status, 'pending', '无时限的差事永远不算逾期，但一直挂着')
  assert.equal(listPending(scan.tasks).length, 1, 'it stays on the book')
})

test('the overdue boundary is strict: exactly on the deadline is not overdue', () => {
  const row = register([], event()).task
  const onTime = scanOverdue([row], '2026-11-29T23:00:00.000Z')
  assert.equal(onTime.marked.length, 0, '时限写的是"到这一刻为止"')
  assert.equal(onTime.tasks[0].status, 'pending')
  assert.equal(onTime.tasks, onTime.tasks, 'nothing flipped means the same array comes back')

  const late = scanOverdue([row], '2026-11-29T23:00:00.001Z')
  assert.equal(late.marked.length, 1)
  assert.equal(late.tasks[0].status, 'overdue')
  assert.equal(late.tasks[0].taskId, row.taskId)
  assert.equal(row.status, 'pending', 'the input row is never mutated')

  const again = scanOverdue(late.tasks, '2026-11-30T00:00:00.000Z')
  assert.equal(again.marked.length, 0, 'an already overdue row is not re-marked')
  assert.equal(again.tasks, late.tasks)
})

test('a completed task is never flipped to overdue by a later scan', () => {
  const row = register([], event()).task
  const closed = complete([row], row.taskId, { at: '2026-11-29T12:00:00.000Z' })
  const scan = scanOverdue(closed.tasks, '2026-12-31T00:00:00.000Z')
  assert.equal(scan.marked.length, 0)
  assert.equal(scan.tasks[0].status, 'completed')
})

test('completing is idempotent and keeps the first close record', () => {
  const row = register([], event()).task
  const first = complete([row], row.taskId, { at: '2026-11-29T22:00:00.000Z', note: '报了 31 分钟' })
  assert.equal(first.changed, true)
  assert.equal(first.task.status, 'completed')
  assert.deepEqual(first.task.closeRecord, {
    at: '2026-11-29T22:00:00.000Z', note: '报了 31 分钟', from: 'pending',
  })

  const second = complete(first.tasks, row.taskId, { at: '2026-11-30T08:00:00.000Z', note: '第二次核销' })
  assert.equal(second.changed, false, 'the second close changes nothing')
  assert.equal(second.tasks, first.tasks)
  assert.deepEqual(second.task.closeRecord, first.task.closeRecord, '第一次的证据就是唯一的证据')

  const late = complete(scanOverdue([row], '2026-11-30T00:00:00.000Z').tasks, row.taskId,
    { at: '2026-11-30T01:00:00.000Z' })
  assert.equal(late.task.closeRecord.from, 'overdue', 'a late close records that it was already overdue')

  assert.throws(() => complete([row], taskIdOf('session-a', 99), {}), /no task/u)
})

test('an amendment keeps the old values and offers no way to take the task back', () => {
  const row = register([], event()).task
  const amended = amend([row], row.taskId, { taskContent: '20 分钟跑步' }, {
    at: '2026-11-29T10:05:00.000Z', note: '记岔了，是 20 分钟',
  })
  assert.equal(amended.changed, true)
  assert.equal(amended.task.taskContent, '20 分钟跑步')
  assert.equal(amended.task.deadline, row.deadline, 'an untouched field keeps its value')
  assert.equal(amended.task.amendHistory.length, 1)
  assert.deepEqual(amended.task.amendHistory[0], {
    at: '2026-11-29T10:05:00.000Z',
    note: '记岔了，是 20 分钟',
    before: { taskContent: '30 分钟跑步', deadline: '2026-11-29T23:00:00.000Z' },
    after: { taskContent: '20 分钟跑步', deadline: '2026-11-29T23:00:00.000Z' },
  }, '原内容、何时改、改成什么，三样都在')
  assert.equal(amended.tasks.length, 1, '改口不是撤销：这一格还在')
  assert.equal(row.taskContent, '30 分钟跑步', 'the input row is never mutated')

  const twice = amend(amended.tasks, row.taskId, { deadline: '2026-11-29T22:30:00.000Z' },
    { at: '2026-11-29T10:10:00.000Z' })
  assert.equal(twice.task.amendHistory.length, 2, 'every amendment leaves its own entry')
  assert.equal(twice.task.amendHistory[1].before.deadline, '2026-11-29T23:00:00.000Z')

  const noop = amend(twice.tasks, row.taskId, { taskContent: '20 分钟跑步' }, { at: FIXED.toISOString() })
  assert.equal(noop.changed, false, 'a patch that changes nothing writes no history')
  assert.equal(noop.tasks, twice.tasks)

  assert.throws(() => amend([row], taskIdOf('session-a', 99), { taskContent: 'x' }, { at: FIXED.toISOString() }),
    /no task/u)
})

test('amending the deadline re-derives the status instead of letting a wrong mark stand', () => {
  const row = register([], event()).task
  const wrongly = scanOverdue([row], '2026-11-29T23:30:00.000Z').tasks[0]
  assert.equal(wrongly.status, 'overdue')

  const fixed = amend([wrongly], row.taskId, { deadline: '2026-11-30T23:00:00.000Z' }, {
    at: '2026-11-29T23:40:00.000Z', note: '时限记错了，是明晚',
  })
  assert.equal(fixed.task.status, 'pending', '时限改到未来，误判的逾期退回待办')

  const pushedBack = amend([row], row.taskId, { deadline: '2026-11-29T09:00:00.000Z' }, {
    at: '2026-11-29T09:30:00.000Z',
  })
  assert.equal(pushedBack.task.status, 'overdue', '时限改到过去，待办落到逾期')
})

test('a completed task refuses amendment, and the book exposes no revoke path', () => {
  const row = register([], event()).task
  const closed = complete([row], row.taskId, { at: FIXED.toISOString() })
  assert.throws(() => amend(closed.tasks, row.taskId, { taskContent: '改内容' }, { at: FIXED.toISOString() }),
    /completed task cannot be amended/u)
  assert.equal(closed.tasks.length, 1, '核销之后差事还在本子上，只是交了')

  const names = Object.keys(tasksModule)
  for (const banned of ['revoke', 'remove', 'delete', 'cancel', 'undo', 'drop', 'erase']) {
    assert.equal(
      names.some(name => name.toLowerCase().includes(banned)),
      false,
      `no "${banned}" operation is exported: 本系统不提供撤销`,
    )
  }
  const book = createTaskBook()
  for (const banned of ['revoke', 'remove', 'delete', 'cancel', 'undo']) {
    assert.equal(typeof book[banned], 'undefined', `the handle has no ${banned}()`)
  }
})

test('listPending keeps what is still owed, overdue first and open-ended last', () => {
  const a = register([], event({ seq: 1, deadline: '2026-11-29T20:00:00.000Z' })).task
  const b = register([], event({ seq: 2, deadline: null })).task
  const c = register([], event({ seq: 3, deadline: '2026-11-29T18:00:00.000Z' })).task
  const d = register([], event({ seq: 4, deadline: '2026-11-29T19:00:00.000Z' })).task
  const closed = complete([a, b, c, d], c.taskId, { at: FIXED.toISOString() }).tasks
  const scanned = scanOverdue(closed, '2026-11-29T21:00:00.000Z').tasks

  const pending = listPending(scanned)
  assert.deepEqual(pending.map(task => task.taskId), [d.taskId, a.taskId, b.taskId],
    '时限早的在前，无时限的垫底；核销过的不在这个列表里')
  assert.equal(scanned.length, 4, 'the book still carries the completed task')
  assert.notEqual(pending, scanned, 'the list is a new array, not the book itself')
})

test('listBySession keeps one session’s tasks in registration order', () => {
  const first = register([], event({ seq: 5 })).task
  const second = register([], event({ seq: 1, sessionId: 'session-b' })).task
  const third = register([], event({ seq: 9 })).task
  const book = [third, second, first]

  assert.deepEqual(listBySession(book, 'session-a').map(task => task.seq), [5, 9])
  assert.deepEqual(listBySession(book, 'session-b').map(task => task.taskId), [second.taskId])
  assert.deepEqual(listBySession(book, 'session-c'), [])
})

test('the task book opens lazily and writes only the rows that changed', async () => {
  const storage = createStorage()
  const book = createTaskBook({ logger: { info() {}, warn() {} }, clock: () => FIXED })
  book.attach(storage.storageDomain)
  assert.equal(storage.calls.opens, 0, 'attaching opens nothing: 期一没有读取方')

  const empty = await book.list()
  assert.deepEqual(empty.tasks, [])
  assert.equal(storage.calls.opens, 1, 'the first real use opens the task domain')
  assert.equal(book.status, 'ready')

  const registered = await book.registerTask(event())
  assert.equal(registered.created, true)
  assert.deepEqual(storage.calls.puts.map(call => call.key), [registered.task.taskId],
    'one row, keyed by the task id')

  const replay = await book.registerTask(event())
  assert.equal(replay.created, false)
  assert.equal(storage.calls.puts.length, 1, 'a replayed registration writes nothing')

  const closed = await book.completeTask(registered.task.taskId, { note: '报了 31 分钟' })
  assert.equal(closed.task.closeRecord.at, FIXED.toISOString(), 'the clock stamps the close')
  assert.equal(storage.calls.puts.length, 2, 'only the closed row is written back')

  const reopened = await book.list()
  assert.equal(reopened.tasks.length, 1)
  assert.equal(reopened.tasks[0].status, 'completed', 'the row survives a fresh read')
  assert.equal(storage.calls.opens, 1, 'the domain is opened once, not once per call')

  await book.close()
  assert.equal(book.status, 'closed')
  assert.equal(storage.calls.closes, 1)
  await assert.rejects(() => book.list(), /已关闭|没有挂载/u, 'a closed book refuses to answer')
})

test('the book re-reads a task whose deadline already passed as overdue', async () => {
  const storage = createStorage()
  const book = createTaskBook({ logger: { info() {}, warn() {} }, clock: () => FIXED })
  book.attach(storage.storageDomain)
  const row = (await book.registerTask(event({ deadline: '2026-11-29T11:00:00.000Z' }))).task

  const scanned = await book.scan()
  assert.equal(scanned.marked.length, 1)
  assert.equal(scanned.tasks[0].status, 'overdue')
  assert.equal(storage.calls.puts.at(-1).key, row.taskId, 'the flipped row is the one written back')
  assert.equal(storage.calls.puts.at(-1).value.status, 'overdue')
  await book.close()
})

test('a task amended through the book keeps its history on disk', async () => {
  const storage = createStorage()
  const book = createTaskBook({ logger: { info() {}, warn() {} }, clock: () => FIXED })
  book.attach(storage.storageDomain)
  const row = (await book.registerTask(event())).task
  const amended = await book.amendTask(row.taskId, { deadline: '2026-11-30T23:00:00.000Z' }, {
    note: '时限记错了',
  })
  assert.equal(amended.changed, true)
  const stored = await book.list()
  assert.equal(stored.tasks[0].amendHistory.length, 1)
  assert.equal(stored.tasks[0].amendHistory[0].note, '时限记错了')
  assert.equal(stored.tasks[0].deadline, '2026-11-30T23:00:00.000Z')

  const attached = await book.amendTask(row.taskId, { goalId: 'goal-9' }, { note: '挂到目标 9 上' })
  assert.equal(attached.task.goalId, 'goal-9')
  const reattached = await book.list()
  assert.equal(reattached.tasks[0].goalId, 'goal-9', '挂靠改口照样落盘读回')
  assert.deepEqual(reattached.tasks[0].amendHistory[1].goal, { before: null, after: 'goal-9' })
  await book.close()
})

test('memory.js hands its storageDomain to the task book without opening it', async () => {
  const storage = createStorage()
  const bridge = createMemoryBridge({
    config, logger: { info() {}, warn() {} }, clock: () => FIXED,
  })
  assert.equal(typeof bridge.taskBook?.list, 'function', 'the memory bridge exposes the task book handle')

  bridge.attach(storage.storageDomain)
  await bridge.flush()
  assert.equal(storage.calls.opens, 1, 'only the memory domain is opened at mount')
  assert.deepEqual(storage.openedNames, ['life_ledger_memory'])
  assert.equal(bridge.taskBook.status, 'idle', 'the task book waits for its first real use')

  const registered = await bridge.taskBook.registerTask(event())
  assert.equal(registered.created, true)
  assert.deepEqual(storage.openedNames, ['life_ledger_memory', TASKS_DOMAIN_NAME],
    'the task book opens its own domain, not the memory one')
  assert.equal(bridge.status, 'ready', 'the memory domain is untouched by the task domain')

  // 记忆半边的三张表照旧：写一条事实、读回来。
  const fact = {
    seq: 1, time: FIXED.toISOString(), role: 'user', category: 'weight', subtype: 'weigh',
    about: 'sub', fields: { valueKg: 64.8 }, summary: '今早称了体重', frameworkVersion: '1.3.0',
  }
  const written = await bridge.sync('session-a', [fact])
  assert.equal(written.written, 1)
  const read = await bridge.readFacts({ limit: 5 })
  assert.equal(read.records.length, 1, 'the facts table is still written and read as before')

  await bridge.close()
  assert.equal(bridge.taskBook.status, 'closed', 'closing the memory bridge closes the task book too')
  assert.equal(storage.calls.closes, 2, 'both domains are given back')
})

test('the task book still attaches when the memory layer is switched off', async () => {
  const storage = createStorage()
  const bridge = createMemoryBridge({
    config: { ...config, memory: false }, logger: { info() {}, warn() {} }, clock: () => FIXED,
  })
  bridge.attach(storage.storageDomain)
  await bridge.flush()
  assert.equal(storage.calls.opens, 0, 'memory off opens nothing')

  const registered = await bridge.taskBook.registerTask(event({ deadline: null }))
  assert.equal(registered.created, true)
  assert.equal(registered.task.deadline, null)
  assert.deepEqual(storage.openedNames, [TASKS_DOMAIN_NAME], '差事不是记忆功能，照样记账')
  assert.equal(storage.calls.opens, 1)
  await bridge.close()
})

test('a goalId rides along on registration and comes back exactly as given', () => {
  const goalId = 'goal-2026-11-29-跑步'
  const row = taskOf(event({ goalId }))
  assert.equal(row.goalId, goalId)
  assert.equal(TASK_SCHEMA.parse(row).goalId, goalId, '读回值原样')
  assert.equal(register([], event({ goalId })).task.goalId, goalId)
  assert.equal('goalId' in taskOf(event()), false, '没有 goalId 的登记不补这一格')
})

test('goalId is checked by shape only, and the refusal names the field', () => {
  const cases = [
    ['', /goalId must not be blank/u],
    ['   ', /goalId must not be blank/u],
    [42, /goalId must be a string/u],
    [{ id: 'goal-a' }, /goalId must be a string/u],
    ['x'.repeat(65), /goalId at most|goalId must be at most/u],
  ]
  for (const [value, pattern] of cases) assert.throws(() => taskOf(event({ goalId: value })), pattern)
  assert.equal(taskOf(event({ goalId: 'x'.repeat(64) })).goalId.length, 64, '64 字符是上界本身，收')
  // 不新增必填字段：goalId 缺着，行照旧成立。
  assert.equal(TASK_SCHEMA.parse(taskOf(event())).status, 'pending')
})

test('amend can attach, move and drop a goalId, and the trace says so', () => {
  const row = register([], event()).task
  const attached = amend([row], row.taskId, { goalId: 'goal-a' }, { at: FIXED.toISOString(), note: '挂到目标上' })
  assert.equal(attached.changed, true)
  assert.equal(attached.task.goalId, 'goal-a')
  assert.deepEqual(attached.task.amendHistory[0].goal, { before: null, after: 'goal-a' })
  assert.deepEqual(Object.keys(attached.task.amendHistory[0].before), ['taskContent', 'deadline'],
    '老条目的形状不变：before/after 仍只记内容与时限')

  const moved = amend(attached.tasks, row.taskId, { goalId: 'goal-b' }, { at: FIXED.toISOString() })
  assert.equal(moved.task.goalId, 'goal-b')
  assert.deepEqual(moved.task.amendHistory[1].goal, { before: 'goal-a', after: 'goal-b' })

  const same = amend(moved.tasks, row.taskId, { goalId: 'goal-b' }, { at: FIXED.toISOString() })
  assert.equal(same.changed, false, '挂靠没变、别的也没变，不算改动')
  assert.equal(same.tasks, moved.tasks)

  const dropped = amend(moved.tasks, row.taskId, { goalId: null }, { at: FIXED.toISOString() })
  assert.equal('goalId' in dropped.task, false, '摘掉就是这一格不存在，不是 null')
  assert.deepEqual(dropped.task.amendHistory[2].goal, { before: 'goal-b', after: null })

  assert.throws(() => amend([row], row.taskId, { goalId: '' }, { at: FIXED.toISOString() }), /goalId must not be blank/u)
  assert.throws(() => amend([row], row.taskId, { goalId: 42 }, { at: FIXED.toISOString() }),
    /goalId must be a string/u)
  assert.throws(() => amend([row], row.taskId, { goalId: 'x'.repeat(65) }, { at: FIXED.toISOString() }),
    /goalId must be at most/u)
})

test('progress by goal is a read-side tally that ignores unattached tasks', () => {
  const a = register([], event({ seq: 1, goalId: 'goal-b' })).task
  const b = register([], event({ seq: 2, goalId: 'goal-b' })).task
  const c = register([], event({ seq: 3, goalId: 'goal-a' })).task
  const d = register([], event({ seq: 4 })).task
  const rows = complete([a, b, c, d], b.taskId, { at: FIXED.toISOString() }).tasks
  assert.deepEqual(progressByGoal(rows), [
    { goalId: 'goal-a', total: 1, completed: 0, open: 1, overdue: 0 },
    { goalId: 'goal-b', total: 2, completed: 1, open: 1, overdue: 0 },
  ], '没挂目标的差事不进任何一组，按 goalId 排')
  assert.deepEqual(progressByGoal([]), [])
  assert.throws(() => progressByGoal('nope'), /task array/u)
})

test('a legacy row without goalId reads back untouched: no default key, no rewrite', async () => {
  const storage = createStorage()
  const book = createTaskBook({ logger: { info() {}, warn() {} }, clock: () => FIXED })
  book.attach(storage.storageDomain)
  await book.list()
  const legacy = { ...taskOf(event()) }
  storage.domains.get(TASKS_DOMAIN_NAME).tables.get(TABLE_TASKS).set(legacy.taskId, legacy)

  const read = await book.list()
  assert.equal(read.tasks.length, 1, '老行照常读出')
  assert.equal('goalId' in read.tasks[0], false, '不补默认键、不迁移')
  assert.equal(storage.calls.puts.length, 0, '读路径不写回')
  await book.close()
})

test('the book stores a goalId and hands the identical row back', async () => {
  const storage = createStorage()
  const book = createTaskBook({ logger: { info() {}, warn() {} }, clock: () => FIXED })
  book.attach(storage.storageDomain)
  const created = await book.registerTask(event({ goalId: 'goal-42' }))
  assert.equal(created.task.goalId, 'goal-42')
  assert.equal(storage.calls.puts.at(-1).value.goalId, 'goal-42', '落盘那一份也带着')
  const read = await book.list()
  assert.deepEqual(read.tasks[0], created.task, '读回值与登记值完全一致')
  await book.close()
})

test('closing a task writes nothing but the task row and never opens a goals domain', async () => {
  const storage = createStorage()
  const book = createTaskBook({ logger: { info() {}, warn() {} }, clock: () => FIXED })
  book.attach(storage.storageDomain)
  const created = await book.registerTask(event({ goalId: 'goal-42' }))
  const closed = await book.completeTask(created.task.taskId, { note: '交了' })

  assert.equal(closed.task.goalId, 'goal-42', '核销不碰挂靠')
  const { status, closeRecord, ...restBefore } = created.task
  const { status: closedStatus, closeRecord: closedRecord, ...restAfter } = closed.task
  assert.equal(closedStatus, 'completed')
  assert.equal(closedRecord.note, '交了')
  assert.deepEqual(restAfter, restBefore, '核销前后只有状态与核销记录变了')
  assert.deepEqual(storage.openedNames, [TASKS_DOMAIN_NAME], '只开任务本一个域')
  assert.equal(storage.calls.puts.every(call => call.domain === TASKS_DOMAIN_NAME), true,
    '每一次写都落在任务域，目标域一行没动')

  const progress = await book.progressByGoal()
  assert.deepEqual(progress.progress, [{ goalId: 'goal-42', total: 1, completed: 1, open: 0, overdue: 0 }])
  await book.close()
})

test('this wave leaves the projection state and record members alone', () => {
  assert.equal(STATE_VERSION, 6, 'STATE_VERSION 仍是 6')
  assert.equal(RECORD_MEMBERS.includes('goalId'), false, 'RECORD_MEMBERS 不新增键')
})

test('依赖与阻塞：上游没交就算卡住，上游交了自动放行', () => {
  const upstreamId = '00000000-0000-4000-8000-000000000001'
  const downstreamId = '00000000-0000-4000-8000-000000000002'
  const upstream = {
    ...taskOf({ sessionId: 's-1', seq: 1, taskContent: '先写提纲', deadline: null, issuedAt: TS }),
    taskId: upstreamId,
  }
  const downstream = {
    ...taskOf({ sessionId: 's-1', seq: 2, taskContent: '再写正文', deadline: null, issuedAt: TS, dependsOn: [upstreamId] }),
    taskId: downstreamId,
  }

  // 上游没交：下游被卡住，且指名卡在谁身上。
  const before = recomputeBlocked([upstream, downstream])
  const blocked = before.tasks.find(row => row.taskId === downstreamId)
  assert.equal(blocked.status, 'blocked')
  assert.deepEqual(blocked.blockedBy, [upstreamId])
  assert.equal(before.changed.length, 1, '只有下游变了')
  assert.equal(listBlocked(before.tasks).length, 1)

  // 上游交了：下游自动放行。
  const doneUpstream = { ...upstream, status: 'completed', closeRecord: { at: TS, note: '交了', from: 'pending' } }
  const after = recomputeBlocked([doneUpstream, blocked])
  const freed = after.tasks.find(row => row.taskId === downstreamId)
  assert.equal(freed.status, 'pending')
  assert.equal(freed.blockedBy, null)
  assert.equal(listBlocked(after.tasks).length, 0)

  // 再跑一次是幂等的：没有变化。
  assert.equal(recomputeBlocked(after.tasks).changed.length, 0)
})

test('依赖找不到时不当作已满足——宁可报卡住', () => {
  const ghostId = '00000000-0000-4000-8000-0000000000ff'
  const row = {
    ...taskOf({ sessionId: 's-2', seq: 1, taskContent: '等一个不存在的上游', deadline: null, issuedAt: TS, dependsOn: [ghostId] }),
  }
  assert.deepEqual(blockersOf(row, [row]), [ghostId])
  const result = recomputeBlocked([row])
  assert.equal(result.tasks[0].status, 'blocked')
})

test('已核销的差事不受依赖影响', () => {
  const ghostId = '00000000-0000-4000-8000-0000000000aa'
  const done = {
    ...taskOf({ sessionId: 's-3', seq: 1, taskContent: '已经交了', deadline: null, issuedAt: TS, dependsOn: [ghostId] }),
    status: 'completed',
    closeRecord: { at: TS, note: '交了', from: 'pending' },
  }
  const result = recomputeBlocked([done])
  assert.equal(result.tasks[0].status, 'completed', '交了就是交了，上游卡不卡都改不了')
  assert.equal(result.changed.length, 0)
})

test('阻塞状态必须指名卡在谁身上，非阻塞不许带阻塞证据', () => {
  const id = '00000000-0000-4000-8000-0000000000bb'
  const base = taskOf({ sessionId: 's-4', seq: 1, taskContent: 'x', deadline: null, issuedAt: TS })
  // 自依赖被拒。
  assert.throws(
    () => TASK_SCHEMA.parse({ ...base, dependsOn: [base.taskId] }),
    /cannot depend on itself/u,
  )
  // blocked 但没说被谁卡：拒。
  assert.throws(
    () => TASK_SCHEMA.parse({ ...base, status: 'blocked', blockedBy: null }),
    /must name what blocks it/u,
  )
  // 没卡却带着 blockedBy：拒。
  assert.throws(
    () => TASK_SCHEMA.parse({ ...base, status: 'pending', blockedBy: [id] }),
    /only a blocked task/u,
  )
  // 合法形状：通过。
  assert.deepEqual(TASK_SCHEMA.parse({ ...base, status: 'blocked', blockedBy: [id] }), { ...base, status: 'blocked', blockedBy: [id] })
})
