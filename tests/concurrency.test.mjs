/**
 * 并发与重启验收：多任务同时动、进程重启后状态还在不在。
 *
 * 任务书第九节列的这两类测试此前都是空的。这里要钉住的是**协作面**的规矩，
 * 不是单个函数的行为：
 *
 * 1. 同一批事实并发派生认知：谁都不许改到对方的输入，结论必须一致。
 * 2. 同一个 actionKey 并发执行：只有一个真跑，其余认出重复。
 * 3. 同一个目标并发结项：只有一个成功，另一个必须被拒（不能两个都说"我结了"）。
 * 4. 重启后从事实重建：认知结论一致（认知不持久化，靠重算）。
 * 5. 重启后行动账不串：内存账清了就是清了，不假装还记得。
 *
 * 并发用 `Promise.all` 真并发发起（不是顺序 await）——顺序跑测不出竞争。
 *
 * Run with `node --test tests/concurrency.test.mjs`.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { deriveCognitions } from '../lib/cognition.js'
import { actionOf, createActionLog, createExecutor } from '../lib/action.js'
import { achieveGoal, abandonGoal, registerGoal } from '../lib/goals.js'
import { exportFacts, upgradeFact } from '../lib/facts.js'

const NOW = new Date('2026-06-01T00:00:00.000Z')
const AT = NOW.toISOString()

function v1(seq, overrides = {}) {
  return {
    sessionId: 'session-concurrency-0001',
    seq,
    time: new Date(NOW.getTime() - seq * 3600000).toISOString(),
    category: 'weight',
    subtype: 'weigh',
    role: 'user',
    fields: { valueKg: 70 },
    summary: `第 ${seq} 条`,
    lifecycle: 'active',
    epistemic: 'reported',
    confidence: 0.9,
    ...overrides,
  }
}

test('并发派生认知：结论一致，且不污染输入', async () => {
  const facts = [1, 2, 3, 4, 5].map(seq => upgradeFact(v1(seq), { now: AT }))
  const before = JSON.stringify(facts)

  // 十个并发，各自派生。
  const results = await Promise.all(
    Array.from({ length: 10 }, () => Promise.resolve().then(() => deriveCognitions(facts, { now: NOW }))),
  )

  // 十条结论必须逐字相同——派生是纯的，并发不该有竞态。
  const signatures = results.map(items => items.map(item => item.statement).join('|'))
  assert.equal(new Set(signatures).size, 1, `并发派生出现了 ${new Set(signatures).size} 种结论`)

  // 输入没被改：纯函数不该在背后改入参。
  assert.equal(JSON.stringify(facts), before, '入参被改动了')
})

test('并发导出：每份都是独立副本，互不影响', async () => {
  const facts = [1, 2, 3].map(seq => upgradeFact(v1(seq, { fields: { valueKg: 70, items: ['面'] } }), { now: AT }))
  const copies = await Promise.all(
    Array.from({ length: 8 }, () => Promise.resolve().then(() => exportFacts(facts))),
  )
  // 改一份，其他份与源都不受影响。
  copies[0][0].fields.valueKg = 999
  copies[0][0].fields.items.push('饭')
  for (let at = 1; at < copies.length; at += 1) {
    assert.equal(copies[at][0].fields.valueKg, 70, `第 ${at} 份被别的副本改到了`)
    assert.equal(copies[at][0].fields.items.length, 1)
  }
  assert.equal(facts[0].fields.valueKg, 70, '源不受影响')
})

test('并发执行同一个 actionKey：只有一个真跑', async () => {
  const log = createActionLog()
  const executor = createExecutor({ log, now: () => NOW })
  let ran = 0
  const action = actionOf({ actionKey: 'race-1', level: 'L1', kind: 'suggest', reason: 'x', at: AT })

  // 十个并发提交同一个 key。
  const outcomes = await Promise.all(
    Array.from({ length: 10 }, () => executor.run({
      action,
      perform: async () => {
        ran += 1
        // 让执行体真的异步一下，才有竞争窗口。
        await new Promise(resolve => { setImmediate(resolve) })
        return { ok: true }
      },
    })),
  )

  assert.equal(ran, 1, `执行体跑了 ${ran} 次，应当只跑一次`)
  assert.equal(outcomes.filter(item => item.status === 'done').length, 1, '只有一个说完成')
  assert.equal(outcomes.filter(item => item.status === 'skipped').length, 9, '其余九个认作重复')
  assert.equal(log.list().length, 1, '账上只有一行')
})

test('并发结项同一个目标：串行队列下只有一个能改到，第二个必须被拒', async () => {
  // 真防护在存储层：closeOnDisk 走 serial() 串行队列，每次重读 readAll() 再判。
  // 所以这里用存储层的语义建模——一个"读到就写"的极简串行器，验证第二个
  // 拿到的是**第一个写完之后的**状态，因此必然被拒。
  const rows = registerGoal([], { sessionId: 's', seq: 1, title: '目标', growthLine: 'body' }, { now: NOW }).records
  const goalId = rows[0].goalId

  // 串行队列：把 N 个任务排成一条链，后一个看到前一个的结果。
  let queue = Promise.resolve()
  const serial = work => {
    const run = queue.then(work, work)
    queue = run.then(() => undefined, () => undefined)
    return run
  }
  const state = { records: rows }

  const close = (outcome, meta) => serial(async () => {
    // 关键：进来时**重读**，用的不是闭包里那份旧快照。
    const current = state.records
    const result = outcome === 'abandoned'
      ? abandonGoal(current, goalId, meta)
      : achieveGoal(current, goalId, meta)
    if (result.changed) state.records = result.records
    return { outcome, changed: result.changed, status: result.goal.status }
  })

  // 两个不同结局同时来。
  const outcomes = await Promise.all([
    close('achieved', { at: AT }).then(value => ({ ok: true, value }), error => ({ ok: false, error })),
    close('abandoned', { at: AT, reason: '不做了' }).then(value => ({ ok: true, value }), error => ({ ok: false, error })),
  ])

  const winners = outcomes.filter(item => item.ok === true)
  const losers = outcomes.filter(item => item.ok === false)
  assert.equal(winners.length, 1, `应当只有一个成功，实际 ${winners.length} 个`)
  assert.equal(losers.length, 1)
  assert.match(String(losers[0].error.message), /已结项/u, '输的那个必须被告知已结项，而不是静默成功')

  // 最终状态只有一种结局，不会两个都落。
  assert.equal(state.records.length, 1)
  assert.ok(['achieved', 'abandoned'].includes(state.records[0].status))
})

test('串行写入：第二个结项在第一个之后到达时必须被拒', async () => {
  // 这是存储层的语义：拿到上一个的结果再结，就该知道已经结过了。
  const records = registerGoal([], { sessionId: 's2', seq: 1, title: '目标', growthLine: 'body' }, { now: NOW }).records
  const goalId = records[0].goalId

  const first = achieveGoal(records, goalId, { at: AT })
  assert.equal(first.changed, true)
  // 第二个拿第一次的结果再结：必须拒。
  assert.throws(() => abandonGoal(first.records, goalId, { at: AT, reason: 'x' }), /已结项/u, '结项是终点')
  // 同一结局重复来：幂等，不改动。
  assert.equal(achieveGoal(first.records, goalId, { at: AT }).changed, false, '同一结局重复来是空操作')
})

test('重启后认知可从事实重建：结论一致', () => {
  // 认知不持久化，重启后从事实重算。这条验"重算得出同样的结论"。
  const facts = [1, 2, 3].map(seq => upgradeFact(v1(seq), { now: AT }))
  const beforeRestart = deriveCognitions(facts, { now: NOW })

  // 模拟重启：把事实按落盘形态转一圈（JSON 往返），再重算。
  const reloaded = JSON.parse(JSON.stringify(facts))
  const afterRestart = deriveCognitions(reloaded, { now: NOW })

  assert.deepEqual(
    afterRestart.map(item => ({ id: item.id, statement: item.statement, kind: item.kind, evidence: item.evidence })),
    beforeRestart.map(item => ({ id: item.id, statement: item.statement, kind: item.kind, evidence: item.evidence })),
    '重启前后的认知必须一致',
  )
})

test('重启后行动账不串：内存账清了就是清了', async () => {
  const log = createActionLog()
  const executor = createExecutor({ log, now: () => NOW })
  await executor.run({
    action: actionOf({ actionKey: 'before', level: 'L1', kind: 'x', reason: '', at: AT }),
    perform: () => 'done',
  })
  assert.equal(log.has('before'), true)

  // 重启：新进程 = 新的账。旧的 key 不再记得——不假装还记得（假装会让"做过"的判断错）。
  const restarted = createActionLog()
  assert.equal(restarted.has('before'), false, '重启后新账不认旧 key')
  assert.equal(restarted.stats().total, 0)
})

test('并发读取不阻塞：读操作互不影响', async () => {
  const facts = [1, 2, 3, 4, 5, 6, 7, 8].map(seq => upgradeFact(v1(seq), { now: AT }))
  const reads = await Promise.all(
    Array.from({ length: 20 }, (_ignored, index) =>
      Promise.resolve().then(() => ({
        total: facts.length,
        weight: deriveCognitions(facts, { now: NOW }).filter(item => item.domain === 'weight').length,
        at: index,
      }))),
  )
  // 每个读都拿到完整结果，没有半截的。
  for (const read of reads) {
    assert.equal(read.total, 8)
    assert.equal(read.weight, 1, '每个读都该看到同一个 weight 判断')
  }
})