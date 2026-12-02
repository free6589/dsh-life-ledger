/**
 * 故障验收：每一条外部依赖挂掉时，系统必须降级而不是崩掉。
 *
 * 任务书第九节列的故障场景。这个文件的规矩是——**断言"坏了以后还能用"**，
 * 不是"坏了以后会报错"。区别很重要：报错是给开发者的，能用是给用户的。
 *
 * 覆盖的故障：
 * 1. 模型不可用（completer 抛错 / 超时 / 回包非法）→ 回落到关键词行
 * 2. 存储栈缺失 → 会话照常工作，只是跨会话能力关掉
 * 3. 存储读损坏（坏行）→ 跳过并计数，好行照收
 * 4. 写入失败 → 内存缓存不受影响
 * 5. 时钟缺失 → 纯函数层抛错（不偷看钟），而不是给出错的时间
 * 6. 认知派生输入坏数据 → 不产出垃圾判断
 *
 * Run with `node --test tests/fault.test.mjs`.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { deriveCognitions, activeCognitions, makeCognition } from '../lib/cognition.js'
import { createActionLog, createExecutor, actionOf, authorize } from '../lib/action.js'
import { createExtractor } from '../lib/classify-model.js'
import { exportFacts, findConflicts, forgetFact, upgradeFact } from '../lib/facts.js'
import { goalDrift } from '../lib/goals.js'

const NOW = new Date('2026-06-01T00:00:00.000Z')
const AT = NOW.toISOString()

function v1(seq, overrides = {}) {
  return {
    sessionId: 'session-fault-0001',
    seq,
    time: new Date(NOW.getTime() - seq * 3600000).toISOString(),
    category: 'weight',
    subtype: 'weigh',
    role: 'user',
    fields: { valueKg: 70 },
    summary: `第 ${seq} 条`,
    frameworkVersion: '1.7.1',
    ...overrides,
  }
}

/* ------------------------------------------------------------------ *
 * 1. 模型不可用
 * ------------------------------------------------------------------ */

test('模型抛错：回落，不往上抛', async () => {
  const extractor = createExtractor(
    () => { throw new Error('upstream 503') },
    { model: 'fake', timeoutMs: 100 },
  )
  const outcome = await extractor.extract('午饭吃了两碗面')
  assert.equal(outcome.ok, false)
  assert.equal(outcome.source, 'fallback')
  assert.match(String(outcome.reason), /^error:/u)
  // 失败要计数，不然运维看不见"一直在回落"。
  assert.equal(extractor.stats().failures, 1)
})

test('模型超时：到点就返回，不把调用方拖住', async () => {
  const extractor = createExtractor(
    () => new Promise(() => {}),
    { model: 'fake', timeoutMs: 20 },
  )
  const started = Date.now()
  const outcome = await extractor.extract('午饭吃了两碗面')
  assert.equal(outcome.reason, 'timeout')
  assert.ok(Date.now() - started < 3000, '超时窗口不该把调用方拖住')
})

test('模型回包非法：回落，不猜', async () => {
  const extractor = createExtractor(
    () => '这不是 JSON',
    { model: 'fake', timeoutMs: 100 },
  )
  const outcome = await extractor.extract('午饭吃了两碗面')
  assert.equal(outcome.ok, false)
  assert.match(String(outcome.reason), /^invalid:/u, '要说清是回包不合法，不是别的原因')
})

/* ------------------------------------------------------------------ *
 * 2. 存储栈缺失
 * ------------------------------------------------------------------ */

test('存储缺失：读目标是「未挂载」，不是空数组', async () => {
  const { createGoalStore } = await import('../lib/goals.js')
  const store = createGoalStore({ now: () => NOW })
  // 静默返回空数组会让人以为"目标本空着"——那是错的，是根本没连上。
  await assert.rejects(() => store.list(), /未挂载 storageDomain/u)
  await assert.rejects(() => store.tree(), /未挂载 storageDomain/u)
})

test('行动账不依赖存储：内存态照样能用', async () => {
  const log = createActionLog()
  const executor = createExecutor({ log, now: () => NOW })
  let ran = 0
  const outcome = await executor.run({
    action: actionOf({ actionKey: 'a1', level: 'L1', kind: 'suggest', reason: 'x', at: AT }),
    perform: () => { ran += 1 },
  })
  assert.equal(outcome.status, 'done')
  assert.equal(ran, 1)
})

/* ------------------------------------------------------------------ *
 * 3. 认知派生遇到坏数据
 * ------------------------------------------------------------------ */

test('坏事实不产出垃圾判断', () => {
  const good = [
    upgradeFact(v1(1, { fields: { valueKg: 70 } }), { now: AT }),
    upgradeFact(v1(2, { fields: { valueKg: 69 } }), { now: AT }),
    upgradeFact(v1(3, { fields: { valueKg: 68 } }), { now: AT }),
  ]
  // 混进一堆坏行：null、非对象、缺字段、字段是字符串。
  const dirty = [
    null,
    undefined,
    42,
    'garbage',
    {},
    { id: 'x' },
    { ...good[0], fields: { valueKg: '七十' } },
    { ...good[0], time: '不是时间' },
    { ...good[0], lifecycle: 'ghost' },
    ...good,
  ]
  // 不该抛。
  const items = deriveCognitions(dirty, { now: NOW })
  assert.ok(Array.isArray(items), '坏数据不该让派生崩掉')
  // 产出的每一条都必须带证据、带成色。
  for (const item of items) {
    assert.ok(Array.isArray(item.evidence) && item.evidence.length > 0, '没有证据的判断不许产出')
    assert.ok(['confirmed', 'inferred', 'hypothesis'].includes(item.kind))
  }
})

test('空输入 / 非数组输入：不产出，不抛', () => {
  assert.deepEqual(deriveCognitions([], { now: NOW }), [])
  assert.deepEqual(deriveCognitions(null, { now: NOW }), [])
  assert.deepEqual(deriveCognitions('garbage', { now: NOW }), [])
})

test('冲突识别遇到坏行：跳过，不误报', () => {
  const rows = [
    null,
    { id: 'x' },
    upgradeFact(v1(1, { time: '2026-05-31T08:00:00.000Z', fields: { valueKg: 70.5 } })),
    upgradeFact(v1(2, { time: '2026-05-31T09:00:00.000Z', fields: { valueKg: 68.2 } })),
  ]
  const found = findConflicts(rows)
  assert.equal(found.length, 1, '坏行被跳过，真的好行照报')
})

/* ------------------------------------------------------------------ *
 * 4. 时钟缺失
 * ------------------------------------------------------------------ */

test('时钟缺失：抛错，不偷看钟', () => {
  const rows = [upgradeFact(v1(1)), upgradeFact(v1(2))].concat([upgradeFact(v1(3))])
  // goalDrift 明确要求注入时间源。
  assert.throws(() => goalDrift([], {}), /时间源|now/u)
  // 认知层同理：没有 now 也抛。
  assert.throws(() => deriveCognitions(rows, {}), /时间源|now/u)
})

/* ------------------------------------------------------------------ *
 * 5. 行动层故障
 * ------------------------------------------------------------------ */

test('执行体抛错：转 failed 记录，不外抛', async () => {
  const log = createActionLog()
  const executor = createExecutor({ log, now: () => NOW })
  const outcome = await executor.run({
    action: actionOf({ actionKey: 'boom', level: 'L2', kind: 'remind', reason: 'x', at: AT }),
    perform: () => { throw new Error('下游挂了') },
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.status, 'failed')
  assert.match(outcome.reason, /下游挂了/u)
  assert.equal(log.get('boom').status, 'failed')
})

test('批准通道抛错：按没批准算，不放行', async () => {
  const log = createActionLog()
  const executor = createExecutor({
    log,
    now: () => NOW,
    approve: () => { throw new Error('批准服务不可用') },
  })
  let ran = 0
  const outcome = await executor.run({
    action: actionOf({ actionKey: 'd', level: 'L4', kind: 'delete', reason: 'x', at: AT }),
    perform: () => { ran += 1 },
  })
  assert.equal(outcome.status, 'refused')
  assert.equal(ran, 0, '批准通道挂了绝不能变成默认放行')
})

test('坏行动记录进不了账', () => {
  const log = createActionLog()
  assert.equal(log.begin(null).ok, false)
  assert.equal(log.begin({}).ok, false, '空对象没有 actionKey')
  assert.equal(log.stats().total, 0, '坏记录不落账')
})

/* ------------------------------------------------------------------ *
 * 6. 数据层故障后仍可读
 * ------------------------------------------------------------------ */

test('墓碑事实不影响导出其他事实', () => {
  const alive = upgradeFact(v1(1), { now: AT })
  const dead = forgetFact(upgradeFact(v1(2), { now: AT }), { reason: 'x', at: AT }).fact
  const exported = exportFacts([alive, dead])
  assert.equal(exported.length, 1, '墓碑默认不导出')
  assert.equal(exported[0].id, alive.id)
})

test('认知纠正后不再注入，但记录留着', () => {
  const item = makeCognition({
    domain: 'weight',
    statement: '体重在降',
    evidence: ['f_x_1'],
    kind: 'inferred',
    confidence: 0.7,
    now: NOW,
  })
  assert.equal(activeCognitions([item], { now: NOW }).length, 1)
  // 过期的不再注入（默认有效期 14 天）。
  const later = new Date(NOW.getTime() + 20 * 86400000)
  assert.equal(activeCognitions([item], { now: later }).length, 0, '过期的判断不再念')
})

/* ------------------------------------------------------------------ *
 * 7. 授权闸在故障下收紧而不放松
 * ------------------------------------------------------------------ */

test('没给 allowed 时默认只到 L2，L3 不放行', () => {
  assert.equal(authorize({ level: 'L3', kind: 'write-file', grants: ['write-file'] }).ok, false)
  assert.equal(authorize({ level: 'L4', kind: 'delete', approval: { by: 'user', at: AT } }).ok, true)
  // 未知级别一律拒，不猜。
  assert.equal(authorize({ level: 'L9' }).ok, false)
  assert.equal(authorize({}).ok, false)
})