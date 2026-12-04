import assert from 'node:assert/strict'
import test from 'node:test'

import { forgetFact, searchFacts, upgradeFact } from '../lib/facts.js'

function v1Fact(overrides = {}) {
  return {
    sessionId: 'session-search-0001',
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

test('空查询与空库：零命中，不抛', () => {
  assert.deepEqual(searchFacts([], { q: '体重' }), { total: 0, hits: [] })
  assert.deepEqual(searchFacts([v2()], {}), { total: 0, hits: [] })
  assert.deepEqual(searchFacts([v2()], { q: '   ' }), { total: 0, hits: [] })
  assert.deepEqual(searchFacts(null, { q: 'x' }), { total: 0, hits: [] })
})

test('大小写不敏感：summary 子串即中', () => {
  const rows = [v2({ summary: 'Morning Run 5km' })]
  assert.equal(searchFacts(rows, { q: 'morning' }).total, 1)
  assert.equal(searchFacts(rows, { q: 'RUN' }).total, 1)
  assert.equal(searchFacts(rows, { q: '游泳' }).total, 0)
})

test('fields 叶子值参战：数字转字符串比', () => {
  const rows = [v2({ summary: '称了一下', fields: { valueKg: 70.3 } })]
  assert.equal(searchFacts(rows, { q: '70.3' }).total, 1)
  assert.equal(searchFacts(rows, { q: '70' }).total, 1, '子串即可，不必整个值相等')
})

test('多词是 AND：缺一个词就不中', () => {
  const rows = [v2({ summary: '早上称体重', fields: { note: '睡眠很好' } })]
  assert.equal(searchFacts(rows, { q: '体重 睡眠' }).total, 1)
  assert.equal(searchFacts(rows, { q: '体重 游泳' }).total, 0)
})

test('排序：summary 中 2 分，fields 中 1 分；同分按事件时刻倒序', () => {
  const summaryHit = v2({ seq: 1, time: '2026-01-01T00:00:00.000Z', summary: '体重掉了', fields: {} })
  const fieldsHit = v2({ seq: 2, time: '2026-01-05T00:00:00.000Z', summary: '别的事', fields: { note: '体重' } })
  const view = searchFacts([fieldsHit, summaryHit], { q: '体重' })
  assert.equal(view.total, 2)
  assert.equal(view.hits[0].fact.seq, 1, 'summary 命中排前面')
  assert.equal(view.hits[0].score, 2)
  assert.equal(view.hits[1].score, 1)
})

test('墓碑不进检索（软删的语义），分类/id 不参战', () => {
  const alive = v2({ seq: 1, summary: '体重 70' })
  const dead = forgetFact(v2({ seq: 2, summary: '体重 71' }), { reason: 'x', at: '2026-03-01T00:00:00.000Z' }).fact
  assert.equal(searchFacts([alive, dead], { q: '体重' }).total, 1)
  // 分类名出现在查询里也不算中——分类走结构化过滤。
  assert.equal(searchFacts([alive], { q: 'weight' }).total, 0, '分类名不参战')
})

test('limit：默认 20，上限 100，下限 1', () => {
  const rows = []
  for (let i = 0; i < 30; i += 1) rows.push(v2({ seq: i, summary: `体重记录${i}` }))
  assert.equal(searchFacts(rows, { q: '体重' }).hits.length, 20)
  assert.equal(searchFacts(rows, { q: '体重', limit: 5 }).hits.length, 5)
  assert.equal(searchFacts(rows, { q: '体重', limit: 500 }).hits.length, 30)
  assert.equal(searchFacts(rows, { q: '体重', limit: 0 }).hits.length, 1)
})

test('不改入参', () => {
  const rows = [v2({ seq: 2 }), v2({ seq: 1 })]
  const before = JSON.stringify(rows)
  searchFacts(rows, { q: '体重' })
  assert.equal(JSON.stringify(rows), before)
})
