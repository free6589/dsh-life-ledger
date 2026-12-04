import assert from 'node:assert/strict'
import test from 'node:test'

import { summarizeOverview } from '../lib/overview.js'

const AT = '2026-03-15T00:00:00.000Z'

const goal = (title, status) => ({ title, status, depth: 0 })
const drift = (title, kind, detail = '') => ({ title, kind, detail })

test('空输入：全零、无要紧事，不抛', () => {
  const view = summarizeOverview({ now: AT })
  assert.equal(view.generatedAt, new Date(AT).toISOString())
  assert.deepEqual(
    { open: view.openGoals, over: view.overdue, stall: view.stalled, close: view.closing, cand: view.candidates, mem: view.memoryTotal },
    { open: 0, over: 0, stall: 0, close: 0, cand: 0, mem: 0 },
  )
  assert.deepEqual(view.urgent, [])
})

test('now 必填：缺 now 与非法 now 都抛（本模块无时钟）', () => {
  assert.throws(() => summarizeOverview({}), /需要时刻/)
  assert.throws(() => summarizeOverview({ now: '不是时间' }), /需要时刻/)
  assert.throws(() => summarizeOverview({ now: 42 }), /需要时刻/)
})

test('在走目标只数 open 三档：achieved/abandoned/failed 不算', () => {
  const view = summarizeOverview({
    now: AT,
    goals: [goal('a', 'active'), goal('b', 'paused'), goal('c', 'needs-review'), goal('d', 'achieved'), goal('e', 'failed'), goal('f', 'abandoned'), null],
  })
  assert.equal(view.openGoals, 3)
})

test('要紧事按严重程度排：到期 > 没动静 > 临期，与输入顺序无关', () => {
  const view = summarizeOverview({
    now: AT,
    drifts: [drift('临期那条', 'closing'), drift('没动静', 'stalled'), drift('到期那条', 'overdue'), drift('x', 'unknown-kind')],
  })
  assert.deepEqual(view.urgent.map(item => item.kind), ['overdue', 'stalled', 'closing'])
  assert.equal(view.overdue, 1)
  assert.equal(view.stalled, 1)
  assert.equal(view.closing, 1)
})

test('要紧事最多 5 条：同级超了截尾，不丢计数', () => {
  const drifts = []
  for (let i = 0; i < 8; i += 1) drifts.push(drift(`到期${i}`, 'overdue', `detail-${i}`))
  const view = summarizeOverview({ now: AT, drifts })
  assert.equal(view.overdue, 8, '计数不截')
  assert.equal(view.urgent.length, 5, '列表截到 5')
  assert.equal(view.urgent[0].detail, 'detail-0', '同级保原序')
})

test('缺字段兜底：无标题不炸，memoryTotal 非法按 0 算', () => {
  const view = summarizeOverview({ now: AT, drifts: [{ kind: 'overdue' }, {}], memoryTotal: -3, candidates: [null, {}] })
  assert.equal(view.overdue, 1, '有 kind 就计数，没 kind 的不算偏差')
  assert.equal(view.urgent.length, 1)
  assert.equal(view.memoryTotal, 0)
  assert.equal(view.candidates, 1, '非对象不算候选')
})

test('不改入参', () => {
  const input = { now: AT, goals: [goal('a', 'active')], drifts: [drift('b', 'overdue')] }
  const before = JSON.stringify(input)
  summarizeOverview(input)
  assert.equal(JSON.stringify(input), before)
})
