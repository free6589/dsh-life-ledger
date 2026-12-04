import assert from 'node:assert/strict'
import test from 'node:test'

import { reconcileRows, upgradeFact } from '../lib/facts.js'

function v1Fact(overrides = {}) {
  return {
    sessionId: 'session-reconcile-0001',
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

test('空与坏输入：零对账，不抛', () => {
  assert.deepEqual(reconcileRows([], []), { identical: [], conflicts: [], onlyMine: [], onlyTheirs: [], skipped: 0 })
  assert.deepEqual(reconcileRows(null, undefined), { identical: [], conflicts: [], onlyMine: [], onlyTheirs: [], skipped: 0 })
  const out = reconcileRows([null, 42, 'x'], [null])
  assert.equal(out.skipped, 4, '非对象两边都跳过')
})

test('一模一样：identical，不因键序误报', () => {
  const a = v2()
  const reordered = {}
  for (const key of Object.keys(a).reverse()) reordered[key] = a[key]
  const out = reconcileRows([a], [reordered])
  assert.deepEqual(out.identical, [a.id])
  assert.deepEqual(out.conflicts, [])
})

test('分歧：字段级 diff，点分路径', () => {
  const mine = v2({ summary: '我这边改了' })
  const theirs = v2({ summary: '对方那边改了', fields: { valueKg: 71 } })
  const out = reconcileRows([mine], [theirs])
  assert.equal(out.conflicts.length, 1)
  assert.equal(out.conflicts[0].id, mine.id)
  const paths = out.conflicts[0].diffs.map(d => d.path).sort()
  assert.deepEqual(paths, ['fields.valueKg', 'summary'])
  const summaryDiff = out.conflicts[0].diffs.find(d => d.path === 'summary')
  assert.equal(summaryDiff.mine, '我这边改了')
  assert.equal(summaryDiff.theirs, '对方那边改了')
})

test('只在一边的：不算分歧，导回能直接要', () => {
  const mine = v2({ seq: 1 })
  const theirs = v2({ seq: 2 })
  const out = reconcileRows([mine], [theirs])
  assert.deepEqual(out.conflicts, [])
  assert.deepEqual(out.onlyMine, [mine.id])
  assert.deepEqual(out.onlyTheirs, [theirs.id])
})

test('缺键 vs 有键：算分歧（删字段也是改）', () => {
  const mine = { ...v2() }
  delete mine.summary
  const out = reconcileRows([mine], [v2()])
  assert.equal(out.conflicts.length, 1)
  assert.deepEqual(out.conflicts[0].diffs.map(d => d.path), ['summary'])
})

test('同 id 重复行：取第一条，不炸', () => {
  const a = v2({ summary: '第一条' })
  const b = v2({ summary: '第二条' })
  const out = reconcileRows([a, b], [v2({ summary: '第一条' })])
  assert.deepEqual(out.identical, [a.id])
})

test('不改入参', () => {
  const mine = [v2({ summary: '甲' })]
  const theirs = [v2({ summary: '乙' })]
  const before = JSON.stringify([mine, theirs])
  reconcileRows(mine, theirs)
  assert.equal(JSON.stringify([mine, theirs]), before)
})
