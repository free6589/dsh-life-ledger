import assert from 'node:assert/strict'
import test from 'node:test'

import {
  exportFacts,
  forgetFact,
  importFacts,
  supersedeFact,
  upgradeFact,
} from '../lib/facts.js'

/** 一条最小 v1 流水，用 upgradeFact 升成合法 v2。 */
function v1Fact(overrides = {}) {
  return {
    sessionId: 'session-import-0001',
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

const v2 = (overrides = {}, patch = {}) =>
  upgradeFact(v1Fact(overrides), { now: '2026-06-01T00:00:00.000Z', ...patch })

test('全好的批量：全部收下，顺序保留', () => {
  const rows = [v2({ seq: 1 }), v2({ seq: 2 }), v2({ seq: 3 })]
  const result = importFacts([], rows)
  assert.equal(result.added, 3)
  assert.equal(result.skipped.length, 0)
  assert.deepEqual(result.kept.map(fact => fact.id), rows.map(fact => fact.id))
})

test('坏行点名：非对象、缺 id、越界、非法生命周期', () => {
  const good = v2({ seq: 1 })
  const noId = { ...v2({ seq: 2 }) }
  delete noId.id
  const badConf = { ...v2({ seq: 3 }), confidence: 99 }
  const badLife = { ...v2({ seq: 4 }), lifecycle: 'ghost' }
  const result = importFacts([], [good, null, 42, 'garbage', noId, badConf, badLife, {}])
  assert.equal(result.added, 1, '只有好的那条能进')
  assert.equal(result.kept[0].id, good.id)
  assert.equal(result.skipped.length, 7)
  // 每一跳都得有名有姓有原因——静默丢弃等于让人以为"都恢复了"。
  for (const skip of result.skipped) {
    assert.equal(typeof skip.id, 'string', '跳过的行必须有标识')
    assert.equal(typeof skip.reason, 'string', '跳过必须说明原因')
    assert.notEqual(skip.reason, '', '原因不许是空的')
  }
  const reasons = result.skipped.map(skip => skip.reason)
  assert.ok(reasons.includes('not-an-object'), '非对象要有名')
  assert.ok(reasons.some(reason => reason.includes('id')), '缺 id 要点出来')
})

test('库里有的跳过：already-exists', () => {
  const old = v2({ seq: 1 })
  const fresh = v2({ seq: 2 })
  const result = importFacts([old], [old, fresh])
  assert.equal(result.added, 1)
  assert.equal(result.kept[0].id, fresh.id)
  assert.equal(result.skipped.length, 1)
  assert.equal(result.skipped[0].id, old.id)
  assert.equal(result.skipped[0].reason, 'already-exists')
})

test('批内重复：第一个留，后面的叫 duplicate-in-batch', () => {
  const one = v2({ seq: 1 })
  const two = v2({ seq: 2 })
  const result = importFacts([], [one, two, one])
  assert.equal(result.added, 2)
  assert.equal(result.skipped.length, 1)
  assert.equal(result.skipped[0].id, one.id)
  assert.equal(result.skipped[0].reason, 'duplicate-in-batch')
})

test('already-exists 与 duplicate-in-batch 不混：原因不一样就是不一样的事', () => {
  const old = v2({ seq: 1 })
  const result = importFacts([old], [old, old])
  // 两个都因为"库里有"被跳过，而不是一个算库里有一个算批内重复。
  assert.equal(result.added, 0)
  assert.equal(result.skipped.length, 2)
  for (const skip of result.skipped) {
    assert.equal(skip.reason, 'already-exists')
  }
})

test('墓碑与被取代原样保留：恢复是忠实的，不借恢复复活', () => {
  const alive = v2({ seq: 1 })
  const dead = forgetFact(v2({ seq: 2 }), { reason: '记错了', at: '2026-03-01T00:00:00.000Z' }).fact
  const older = v2({ seq: 3 })
  const newer = v2({ seq: 4 })
  const old = supersedeFact(older, newer, { at: '2026-03-01T00:00:00.000Z' }).facts[0]
  const result = importFacts([], [alive, dead, old])
  assert.equal(result.added, 3, '墓碑与被取代也是合法行，不能拒')
  assert.equal(result.kept.find(fact => fact.id === dead.id).lifecycle, 'tombstoned')
  assert.equal(result.kept.find(fact => fact.id === old.id).lifecycle, 'superseded')
})

test('非数组输入：按空算，不抛', () => {
  assert.deepEqual(importFacts(null, null), { kept: [], added: 0, skipped: [], remapped: [] })
  assert.deepEqual(importFacts('garbage', 42), { kept: [], added: 0, skipped: [], remapped: [] })
  const good = v2({ seq: 1 })
  // existing 非数组按空库算——来的那条照收。
  const result = importFacts(undefined, [good])
  assert.equal(result.added, 1)
})

test('不改入参：纯函数不许在背后改输入', () => {
  const existing = [v2({ seq: 1 })]
  const incoming = [v2({ seq: 2 }), null, v2({ seq: 1 })]
  const beforeExisting = JSON.stringify(existing)
  const beforeIncoming = JSON.stringify(incoming)
  importFacts(existing, incoming)
  assert.equal(JSON.stringify(existing), beforeExisting, 'existing 被改动了')
  assert.equal(JSON.stringify(incoming), beforeIncoming, 'incoming 被改动了')
})

test('往返：export 出来的东西能原样 import 回去', () => {
  const rows = [v2({ seq: 1 }), v2({ seq: 2 }), v2({ seq: 3 })]
  const exported = exportFacts(rows)
  const result = importFacts([], exported)
  assert.equal(result.added, 3)
  assert.equal(result.skipped.length, 0)
  assert.deepEqual(
    result.kept.map(fact => fact.id).sort(),
    rows.map(fact => fact.id).sort(),
  )
  // 导出的默认不含墓碑：往返后墓碑不在——这是 export 的规矩，不是 import 丢的。
  const dead = forgetFact(v2({ seq: 9 }), { reason: 'x', at: '2026-03-01T00:00:00.000Z' }).fact
  const exported2 = exportFacts([dead])
  assert.equal(exported2.length, 0, 'export 默认不给墓碑')
  assert.equal(importFacts([], [dead]).added, 1, '但 import 认墓碑——给什么收什么')
})
