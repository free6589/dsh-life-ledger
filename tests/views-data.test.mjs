import assert from 'node:assert/strict'
import test from 'node:test'

import { forgetFact, memorySample, supersedeFact, upgradeFact } from '../lib/facts.js'

function v1Fact(overrides = {}) {
  return {
    sessionId: 'session-views-0001',
    seq: 1,
    time: '2026-01-02T03:04:05.000Z',
    category: 'weight',
    subtype: 'weigh',
    role: 'user',
    about: 'sub',
    fields: { valueKg: 70.3 },
    summary: '早上称了 70.3 公斤',
    frameworkVersion: '1.7.1',
    ...overrides,
  }
}

const v2 = (overrides = {}) =>
  upgradeFact(v1Fact(overrides), { now: '2026-06-01T00:00:00.000Z' })

test('空库：一览全零，不抛', () => {
  assert.deepEqual(memorySample([]), { total: 0, byCategory: {}, recent: [] })
  assert.deepEqual(memorySample(null), { total: 0, byCategory: {}, recent: [] })
  assert.deepEqual(memorySample('garbage'), { total: 0, byCategory: {}, recent: [] })
})

test('计数按类分，recent 按时刻倒序且只带展示字段', () => {
  const rows = [
    v2({ seq: 1, time: '2026-01-01T00:00:00.000Z', category: 'weight' }),
    v2({ seq: 2, time: '2026-01-03T00:00:00.000Z', category: 'sleep' }),
    v2({ seq: 3, time: '2026-01-02T00:00:00.000Z', category: 'weight' }),
  ]
  const view = memorySample(rows)
  assert.equal(view.total, 3)
  assert.deepEqual(view.byCategory, { weight: 2, sleep: 1 })
  assert.deepEqual(view.recent.map(fact => fact.seq), [2, 3, 1], '新的在前')
  for (const item of view.recent) {
    assert.equal('fields' in item, false, '大件 fields 不带')
    assert.equal('revisions' in item, false, '大件 revisions 不带')
    assert.equal('sourceRef' in item, false, '大件 sourceRef 不带')
    assert.ok('summary' in item && 'confidence' in item && 'epistemic' in item)
  }
})

test('墓碑与被取代不进一览（要看它们走审计）', () => {
  const alive = v2({ seq: 1 })
  const dead = forgetFact(v2({ seq: 2 }), { reason: 'x', at: '2026-03-01T00:00:00.000Z' }).fact
  const older = v2({ seq: 3 })
  const newer = v2({ seq: 4 })
  const { facts: [supOld, supNew] } = supersedeFact(older, newer, { at: '2026-03-01T00:00:00.000Z' })
  const view = memorySample([alive, dead, supOld, supNew])
  assert.equal(view.total, 2, '只数有效行：活着的那条 + 顶替它的那条')
  assert.deepEqual(view.recent.map(fact => fact.seq).sort(), [1, 4])
})

test('limit：默认 20，上限 100，下限 1，非整数回默认', () => {
  const rows = []
  for (let i = 0; i < 30; i += 1) {
    rows.push(v2({ seq: i, time: `2026-01-${String((i % 28) + 1).padStart(2, '0')}T00:00:00.000Z` }))
  }
  assert.equal(memorySample(rows).recent.length, 20)
  assert.equal(memorySample(rows, { limit: 5 }).recent.length, 5)
  assert.equal(memorySample(rows, { limit: 0 }).recent.length, 1)
  assert.equal(memorySample(rows, { limit: 2.5 }).recent.length, 20)
  assert.equal(memorySample(rows, { limit: 500 }).recent.length, 30)
})

test('缺类归 other，坏时刻沉底，不断言崩', () => {
  const noCat = v2({ seq: 1 })
  delete noCat.category
  const badTime = v2({ seq: 2, time: '不是时间' })
  const view = memorySample([badTime, noCat])
  assert.equal(view.byCategory.other, 1)
  assert.equal(view.recent[view.recent.length - 1].seq, 2, '坏时刻沉底')
})

test('不改入参', () => {
  const rows = [v2({ seq: 2 }), v2({ seq: 1 })]
  const before = JSON.stringify(rows)
  memorySample(rows)
  assert.equal(JSON.stringify(rows), before, '排序不能动原数组')
})
