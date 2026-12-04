import assert from 'node:assert/strict'
import test from 'node:test'

import {
  actionOf,
  authorize,
  createActionLog,
  createExecutor,
} from '../lib/action.js'
import { resolveConfig } from '../lib/config.js'

const AT = '2026-03-15T00:00:00.000Z'

let l3Seq = 0
/** 一条可逆的 L3 行动（key 用计数器保证唯一且确定）。 */
function l3Action(overrides = {}) {
  l3Seq += 1
  return actionOf({
    actionKey: 'l3-' + l3Seq,
    level: 'L3',
    kind: 'remind',
    reason: '到点了提醒一句',
    payload: { reversible: true },
    at: AT,
    ...overrides,
  })
}

function executorWith(grants, allowed = ['L0', 'L1', 'L2', 'L3']) {
  return createExecutor({ log: createActionLog(), allowed, grants, now: () => new Date(AT) })
}

// —— 配置层 ——

test('actionGrants 默认空：L3 保持关闭', () => {
  assert.deepEqual(resolveConfig({}).actionGrants, [])
})

test('actionGrants 接受 kind 名：trim + 去空 + 去重 + 保序', () => {
  const cfg = resolveConfig({ actionGrants: ['remind', ' create-task ', 'remind', 'remind'] })
  assert.deepEqual(cfg.actionGrants, ['remind', 'create-task'])
})

test('actionGrants 拒绝坏形状：非数组、非字符串、纯空白', () => {
  assert.throws(() => resolveConfig({ actionGrants: 'remind' }), /array/)
  assert.throws(() => resolveConfig({ actionGrants: [42] }), /non-empty strings/)
  assert.throws(() => resolveConfig({ actionGrants: ['   '] }), /non-empty strings/)
  assert.throws(() => resolveConfig({ actionGrants: [null] }), /non-empty strings/)
})

// —— 纯 authorize 层：grants 为空时 L3 全拒 ——

test('authorize：allowed 含 L3 但 grants 为空，照样拒', () => {
  const gate = authorize({ level: 'L3', kind: 'remind', reversible: true, grants: [], allowed: ['L0', 'L1', 'L2', 'L3'] })
  assert.equal(gate.ok, false)
  assert.match(gate.reason, /not granted/)
})

test('authorize：allowed 不含 L3 时先报未启用（grants 有也不行）', () => {
  const gate = authorize({ level: 'L3', kind: 'remind', reversible: true, grants: ['remind'] })
  assert.equal(gate.ok, false)
  assert.match(gate.reason, /not enabled/)
})

// —— 执行器层：数组 grants ——

test('执行器：登记过的 kind 放行（数组 grants）', async () => {
  const outcome = await executorWith(['remind']).run({ action: l3Action(), perform: () => ({ sent: true }) })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.status, 'done')
  assert.equal(outcome.entry.status, 'done')
})

test('执行器：没登记的 kind 拒绝并留痕（不是失败）', async () => {
  const outcome = await executorWith(['remind']).run({
    action: l3Action({ kind: 'delete' }),
    perform: () => { throw new Error('绝不能跑到这里') },
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.status, 'refused')
  assert.match(outcome.reason, /not granted/)
  assert.equal(outcome.entry.status, 'refused')
  assert.match(outcome.entry.refuseReason, /not granted/)
})

test('执行器：登记了也得可逆——reversible:false 永远不是 L3', async () => {
  const outcome = await executorWith(['delete']).run({
    action: l3Action({ kind: 'delete', payload: { reversible: false } }),
    perform: () => { throw new Error('绝不能跑到这里') },
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.status, 'refused')
  assert.match(outcome.reason, /never L3/)
})

// —— 执行器层：函数 grants（宿主热配置） ——

test('执行器：grants 函数每次现取——热提交不用重启', async () => {
  let current = []
  const executor = executorWith(() => current)
  const refused = await executor.run({ action: l3Action(), perform: () => ({}) })
  assert.equal(refused.status, 'refused', '空范围时先拒')
  current = ['remind']
  const done = await executor.run({ action: l3Action(), perform: () => ({ sent: true }) })
  assert.equal(done.status, 'done', '登记后同一执行器直接放行，不用重建')
})

test('执行器：grants 函数抛错按空范围算——绝不能默认放行', async () => {
  const executor = executorWith(() => { throw new Error('配置服务挂了') })
  const outcome = await executor.run({ action: l3Action(), perform: () => ({}) })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.status, 'refused')
})

test('执行器：grants 非数组非函数按空范围算', async () => {
  const outcome = await executorWith('remind').run({ action: l3Action(), perform: () => ({}) })
  assert.equal(outcome.status, 'refused')
})

// —— L4 不受 grants 影响 ——

test('执行器：grants 登记了 L4 kind，没有当场批准照样拒', async () => {
  const executor = createExecutor({
    log: createActionLog(),
    allowed: ['L0', 'L1', 'L2', 'L3', 'L4'],
    grants: ['delete'],
    now: () => new Date(AT),
  })
  const outcome = await executor.run({
    action: actionOf({ actionKey: 'l4-x', level: 'L4', kind: 'delete', reason: '删', at: AT }),
    perform: () => { throw new Error('绝不能跑到这里') },
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.status, 'refused')
  assert.match(outcome.reason, /every time/)
})
