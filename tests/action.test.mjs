import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ACTION_LEVELS,
  ACTION_STATUSES,
  DEFAULT_ALLOWED,
  actionIssue,
  actionOf,
  authorize,
  createActionLog,
  createExecutor,
  discoverCandidates,
  renderActionBlock,
  settleAction,
} from '../lib/action.js'

const AT = '2026-03-15T00:00:00.000Z'

test('L0–L2 默认放行，未知级别拒绝', () => {
  for (const level of ['L0', 'L1', 'L2']) {
    const result = authorize({ level })
    assert.equal(result.ok, true, `${level} 应默认放行`)
    assert.equal(result.level, level)
  }
  assert.equal(DEFAULT_ALLOWED.includes('L3'), false, 'L3 不在默认允许里')
  assert.equal(DEFAULT_ALLOWED.includes('L4'), false, 'L4 更不在')

  assert.equal(authorize({ level: 'L9' }).ok, false)
  assert.match(authorize({ level: 'L9' }).reason, /unknown level/u)
})

test('L4 默认拒绝，且不认历史批准——每次都当场给', () => {
  // 没给批准：拒。
  assert.equal(authorize({ level: 'L4', kind: 'delete' }).ok, false)
  assert.match(authorize({ level: 'L4', kind: 'delete' }).reason, /every time/u)

  // 给了不完整的批准：仍拒。
  assert.equal(authorize({ level: 'L4', approval: { by: 'system', at: AT } }).ok, false)
  assert.equal(authorize({ level: 'L4', approval: { by: 'user' } }).ok, false, '没有时刻不算批准')
  assert.equal(authorize({ level: 'L4', approval: { by: 'user', at: '' } }).ok, false)
  assert.equal(authorize({ level: 'L4', approval: null }).ok, false)

  // 完整批准：放行。
  assert.equal(authorize({ level: 'L4', approval: { by: 'user', at: AT } }).ok, true)

  // 配置放开 L4 也没用——level 检查不是配置项。
  assert.equal(authorize({ level: 'L4', allowed: ['L0', 'L1', 'L2', 'L3', 'L4'] }).ok, false, '配置不能替代当场批准')
})

test('L3 要登记范围，且只做可逆操作', () => {
  const granted = { level: 'L3', kind: 'write-file', allowed: [...DEFAULT_ALLOWED, 'L3'], grants: ['write-file'] }
  assert.equal(authorize(granted).ok, true)
  assert.match(authorize(granted).reason, /granted scope/u)

  // 范围外：拒。
  const outside = { ...granted, kind: 'send-email' }
  assert.equal(authorize(outside).ok, false)
  assert.match(authorize(outside).reason, /not granted/u)

  // 部署没开 L3：拒。
  assert.equal(authorize({ ...granted, allowed: DEFAULT_ALLOWED }).ok, false)

  // 不可逆操作不许算 L3——必须升到 L4 走当场批准。
  const irreversible = { ...granted, reversible: false }
  assert.equal(authorize(irreversible).ok, false)
  assert.match(authorize(irreversible).reason, /never L3/u)
})

test('行动记录：形状正确，失败必须说明原因', () => {
  const action = actionOf({
    actionKey: 'k1',
    level: 'L1',
    kind: 'suggest',
    reason: '建议休息',
    evidence: ['f_1', ''],
    at: AT,
  })
  assert.equal(action.actionKey, 'k1')
  assert.equal(action.level, 'L1')
  assert.equal(action.status, 'pending')
  assert.equal(action.result, null)
  assert.equal(action.failure, null)
  assert.deepEqual(action.evidence, ['f_1'], '空证据被丢掉')
  assert.equal(actionIssue(action), null)

  assert.match(String(actionIssue({ ...action, actionKey: '' })), /actionKey/u)
  assert.match(String(actionIssue({ ...action, level: 'L9' })), /level/u)
  assert.match(String(actionIssue({ ...action, status: 'ghost' })), /status/u)
  assert.match(String(actionIssue({ ...action, at: 'x' })), /at/u)
  // 失败没有原因：拒。
  assert.match(String(actionIssue({ ...action, status: 'failed', failure: null })), /must say why/u)
  // 没失败却带原因：拒。
  assert.match(String(actionIssue({ ...action, failure: '因为' })), /only a failed action/u)
  assert.match(String(actionIssue(null)), /object/u)
})

test('收尾：成功写结果、失败写原因，原对象不动', () => {
  const action = actionOf({ actionKey: 'k2', level: 'L2', kind: 'create-task', reason: 'x', at: AT })
  const done = settleAction(action, { ok: true, result: { taskId: 't1' }, at: AT })
  assert.equal(done.status, 'done')
  assert.deepEqual(done.result, { taskId: 't1' })
  assert.equal(done.failure, null)

  const failed = settleAction(action, { ok: false, failure: '网络断了', at: AT })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.failure, '网络断了')
  assert.equal(failed.result, null)
  // 没给原因也要有话说，不能是空。
  assert.ok(settleAction(action, { ok: false, at: AT }).failure.length > 0, '没写原因也要有一句')

  // 时间必须给：兜底时钟会让同一次行动在不同时刻落账得到不同时间。
  assert.throws(() => settleAction(action, { ok: true }), /时刻|at/u)
  assert.throws(() => settleAction(action, { ok: true, at: '不是时间' }), /时刻|at/u)

  assert.equal(action.status, 'pending', '原记录不变')
})

test('幂等：同一个 actionKey 第二次不重复执行', () => {
  const log = createActionLog()
  const action = actionOf({ actionKey: 'once', level: 'L2', kind: 'create-task', reason: 'x', at: AT })

  const first = log.begin(action)
  assert.equal(first.ok, true)
  assert.equal(first.duplicate, false)

  const second = log.begin(action)
  assert.equal(second.ok, true)
  assert.equal(second.duplicate, true, '第二次要认出这是重复的')
  assert.equal(log.list().length, 1, '不落第二份')

  assert.equal(log.has('once'), true)
  assert.equal(log.has('never'), false)
})

test('幂等：不同 key 各自独立', () => {
  const log = createActionLog()
  assert.equal(log.begin(actionOf({ actionKey: 'a', level: 'L1', kind: 'x', reason: '', at: AT })).duplicate, false)
  assert.equal(log.begin(actionOf({ actionKey: 'b', level: 'L1', kind: 'x', reason: '', at: AT })).duplicate, false)
  assert.equal(log.list().length, 2)
})

test('行动账：收尾、失败清单、统计', () => {
  const log = createActionLog()
  log.begin(actionOf({ actionKey: 'ok', level: 'L2', kind: 'create-task', reason: 'x', at: AT }))
  log.begin(actionOf({ actionKey: 'bad', level: 'L2', kind: 'create-task', reason: 'y', at: AT }))

  assert.equal(log.settle('ok', { ok: true, result: { n: 1 }, at: AT }).ok, true)
  assert.equal(log.settle('bad', { ok: false, failure: '炸了', at: AT }).ok, true)
  assert.equal(log.settle('missing', { ok: true }).ok, false, '不存在的 key 收不了尾')

  assert.equal(log.failures().length, 1)
  assert.equal(log.failures()[0].actionKey, 'bad')

  const stats = log.stats()
  assert.equal(stats.total, 2)
  assert.equal(stats.byStatus.done, 1)
  assert.equal(stats.byStatus.failed, 1)
  assert.equal(stats.byStatus.pending, 0)
})

test('行动账：超上限时丢最旧的，不无限长', () => {
  const log = createActionLog({ limit: 3 })
  for (let i = 0; i < 5; i += 1) {
    log.begin(actionOf({ actionKey: `k${i}`, level: 'L0', kind: 'read', reason: '', at: AT }))
  }
  assert.equal(log.list().length, 3)
  assert.equal(log.has('k0'), false, '最旧的被丢掉')
  assert.equal(log.has('k1'), false)
  assert.equal(log.has('k4'), true)
})

test('行动账：坏记录进不去', () => {
  const log = createActionLog()
  assert.equal(log.begin(null).ok, false)
  assert.equal(log.begin(actionOf({ actionKey: '', level: 'L1', kind: 'x', reason: '', at: AT })).ok, false)
  assert.equal(log.list().length, 0)
})

test('主动发现：卡住的差事产出建议，且级别是 L1 不是执行', () => {
  const tasks = [
    { taskId: 't1', taskContent: '写正文', status: 'blocked', blockedBy: ['t0'] },
  ]
  const found = discoverCandidates({ tasks, now: new Date(AT) })
  assert.equal(found.length, 1)
  assert.equal(found[0].level, 'L1', '发现只给建议，不给执行')
  assert.equal(found[0].kind, 'suggest')
  assert.match(found[0].reason, /卡在上游/u)
  assert.deepEqual(found[0].evidence, ['t1', 't0'])
})

test('主动发现：异常认知要本人确认，假设只摆出来', () => {
  const cognitions = [
    { domain: 'anomaly', statement: '有两处对不上', evidence: ['f_1', 'f_2'], kind: 'inferred', validUntil: AT },
    { domain: 'weight', statement: '体重在降', evidence: ['f_3'], kind: 'hypothesis', validUntil: AT },
    { domain: 'discipline', statement: '违规 1 条', evidence: ['f_4'], kind: 'inferred', validUntil: AT },
  ]
  const found = discoverCandidates({ cognitions, now: new Date(AT) })
  // anomaly 一条 + hypothesis 一条；inferred 的普通认知不产生行动。
  assert.equal(found.length, 2)
  assert.ok(found.some(item => item.kind === 'ask' && /对不上/u.test(item.reason)))
  assert.ok(found.some(item => /待验证/u.test(item.reason)))
  for (const item of found) assert.equal(item.level, 'L1')
})

test('主动发现：没有信号就不产出', () => {
  assert.deepEqual(discoverCandidates({ tasks: [], cognitions: [], now: new Date(AT) }), [])
  assert.deepEqual(discoverCandidates({ now: new Date(AT) }), [])
  // 时间源必须给：兜底 `new Date()` 会让 actionKey 里的日期跟着跑，幂等就断了。
  assert.throws(() => discoverCandidates({}), /时间源|now/u)
})

test('主动发现：目标偏差变成「看一眼」的建议', () => {
  const drifts = [
    { goalId: 'g1', title: '减到 65', kind: 'overdue', days: 31, detail: '到期已过 31 天，目标还是「在走」' },
    { goalId: 'g2', title: '交稿', kind: 'closing', days: 3, detail: '还有 3 天到期' },
  ]
  const found = discoverCandidates({ drifts, now: new Date(AT) })
  assert.equal(found.length, 2)
  for (const item of found) {
    assert.equal(item.level, 'L1', '目标偏差只给建议，不动目标')
    assert.equal(item.kind, 'ask', '提的是"看一眼"，不是"该怎么做"')
    assert.match(item.reason, /目标「/u)
  }
  assert.ok(found.some(item => item.payload.driftKind === 'overdue'))
  // key 里带日期：同一天重复发现不会重复提。
  assert.equal(found[0].actionKey, discoverCandidates({ drifts, now: new Date(AT) })[0].actionKey)
  // 换一天就是新的（那条提醒确实又该提一次）。
  const tomorrow = new Date(new Date(AT).getTime() + 86400000)
  assert.notEqual(found[0].actionKey, discoverCandidates({ drifts, now: tomorrow })[0].actionKey)
})

test('渲染：空输入不吐空块，有条目时带级别', () => {
  assert.equal(renderActionBlock([]), '')
  const text = renderActionBlock([
    actionOf({ actionKey: 'a', level: 'L1', kind: 'suggest', reason: '该休息了', at: AT }),
    actionOf({ actionKey: 'b', level: 'L2', kind: 'remind', reason: '提醒交差事', at: AT }),
  ])
  assert.match(text, /待办行动（AI 建议，不是已执行）/u)
  assert.match(text, /\[L1\] 该休息了/u)
  assert.match(text, /\[L2\] 提醒交差事/u)
})

test('常量表覆盖契约', () => {
  assert.deepEqual([...ACTION_LEVELS], ['L0', 'L1', 'L2', 'L3', 'L4'])
  assert.equal(new Set(ACTION_STATUSES).size, ACTION_STATUSES.length)
  assert.ok(ACTION_STATUSES.includes('refused'))
  assert.ok(ACTION_STATUSES.includes('skipped'))
})

test('执行器：过闸、执行、落账一条龙', async () => {
  const log = createActionLog()
  const executor = createExecutor({ log, now: () => new Date(AT) })
  let ran = 0
  const result = await executor.run({
    action: actionOf({ actionKey: 'ok1', level: 'L2', kind: 'create-task', reason: '建个差事', at: AT }),
    perform: () => { ran += 1; return { taskId: 't1' } },
  })
  assert.equal(result.ok, true)
  assert.equal(result.status, 'done')
  assert.equal(ran, 1)
  assert.equal(log.get('ok1').status, 'done')
  assert.deepEqual(log.get('ok1').result, { taskId: 't1' })
})

test('执行器：L4 没批准就不执行，且拒绝本身也留痕', async () => {
  const log = createActionLog()
  const executor = createExecutor({ log, now: () => new Date(AT) })
  let ran = 0
  const result = await executor.run({
    action: actionOf({ actionKey: 'del', level: 'L4', kind: 'delete', reason: '删数据', at: AT }),
    perform: () => { ran += 1 },
  })
  assert.equal(result.ok, false)
  assert.equal(result.status, 'refused')
  assert.equal(ran, 0, '被拒的绝不能执行')
  assert.match(result.reason, /every time/u)
  // 拒了什么也要在账上——审计要看得见"没做的事"。
  assert.equal(log.get('del').status, 'refused')
})

test('执行器：L4 拿到当场批准才执行', async () => {
  const log = createActionLog()
  const executor = createExecutor({
    log,
    now: () => new Date(AT),
    approve: () => ({ by: 'user', at: AT }),
  })
  let ran = 0
  const result = await executor.run({
    action: actionOf({ actionKey: 'del2', level: 'L4', kind: 'delete', reason: '删数据', at: AT }),
    perform: () => { ran += 1; return { deleted: true } },
  })
  assert.equal(result.ok, true)
  assert.equal(ran, 1)
})

test('执行器：approve 抛错按没批准算，不放行', async () => {
  const log = createActionLog()
  const executor = createExecutor({
    log,
    now: () => new Date(AT),
    approve: () => { throw new Error('批准通道挂了') },
  })
  const result = await executor.run({
    action: actionOf({ actionKey: 'del3', level: 'L4', kind: 'delete', reason: 'x', at: AT }),
    perform: () => 'should not run',
  })
  assert.equal(result.status, 'refused')
})

test('执行器：同一个 key 第二次不重复执行', async () => {
  const log = createActionLog()
  const executor = createExecutor({ log, now: () => new Date(AT) })
  let ran = 0
  const action = actionOf({ actionKey: 'once', level: 'L1', kind: 'suggest', reason: 'x', at: AT })
  const first = await executor.run({ action, perform: () => { ran += 1 } })
  assert.equal(first.status, 'done')
  const second = await executor.run({ action, perform: () => { ran += 1 } })
  assert.equal(second.status, 'skipped')
  assert.equal(ran, 1, '只跑一次')
})

test('执行器：执行体抛错不外抛，转成 failed 记录', async () => {
  const log = createActionLog()
  const executor = createExecutor({ log, now: () => new Date(AT) })
  const result = await executor.run({
    action: actionOf({ actionKey: 'boom', level: 'L2', kind: 'remind', reason: 'x', at: AT }),
    perform: () => { throw new Error('下游 500') },
  })
  assert.equal(result.ok, false)
  assert.equal(result.status, 'failed')
  assert.match(result.reason, /下游 500/u)
  assert.equal(log.get('boom').status, 'failed')
  assert.match(log.get('boom').failure, /下游 500/u)
})

test('执行器：没有执行体、没有行动、坏账都拒绝', async () => {
  const log = createActionLog()
  const executor = createExecutor({ log, now: () => new Date(AT) })
  assert.equal((await executor.run({ action: null })).status, 'refused')
  assert.equal((await executor.run({ action: actionOf({ actionKey: 'np', level: 'L1', kind: 'x', reason: '', at: AT }) })).status, 'failed')
  assert.throws(() => createExecutor({}), /action log/u)
})
