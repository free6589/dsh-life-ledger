import assert from 'node:assert/strict'
import test from 'node:test'

import { importFacts, upgradeFact } from '../lib/facts.js'

/** 一条最小 v1 流水，用 upgradeFact 升成合法 v2。 */
function v1Fact(overrides = {}) {
  return {
    sessionId: 'session-collide-0001',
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

test('同键不同 id：换槽不断言覆盖，id 不动并如实上报', () => {
  // 库里 seq=1 已被占，来的那条 id 不同但也要 seq=1——静默 put 会盖掉库里的行。
  const existing = [v2({ seq: 1, summary: '库里原来那条' })]
  const incoming = v2({ seq: 1, summary: '外来的另一条', fields: { valueKg: 71 } })
  // 同 session 同 seq 派生的 id 天然相同（factIdOf 是确定性的）——这种情况走
  // already-exists 是对的。要走换槽，id 必须不同（显式 id：别的库、别的 id 体系）。
  incoming.id = 'imported-from-elsewhere-001'
  assert.notEqual(incoming.id, existing[0].id)

  const result = importFacts(existing, [incoming])
  assert.equal(result.added, 1, '换了槽就要收下，不能丢')
  assert.equal(result.skipped.length, 0)
  assert.equal(result.kept[0].id, incoming.id, 'id 不动——身份稳定，证据引用不断')
  assert.equal(result.kept[0].seq, 2, 'seq 顺延到该会话最大之后')
  assert.deepEqual(result.remapped, [{ id: incoming.id, fromSeq: 1, toSeq: 2 }])
})

test('同键同 id：走 already-exists，不走换槽', () => {
  const old = v2({ seq: 1 })
  const result = importFacts([old], [old])
  assert.equal(result.added, 0)
  assert.equal(result.remapped.length, 0, '已经在库里的不换槽，直接跳过')
  assert.equal(result.skipped[0].reason, 'already-exists')
})

test('批内两条撞同一个空槽：第一条原样，第二条换槽', () => {
  const first = v2({ seq: 5, summary: '第一条' })
  const second = v2({ seq: 5, summary: '第二条', fields: { valueKg: 72 } })
  // id 必须不同：v2 的 id 是 f_<head>_<seq>，同 seq 会同 id——改一把 summary 不改 id，
  // 这里手动给第二个换个 id，模拟"不同内容撞同一个槽"。
  second.id = `${second.id}-other`
  const result = importFacts([], [first, second])
  assert.equal(result.added, 2, '两条都要收下，一条都不能丢')
  assert.equal(result.kept[0].seq, 5, '第一条不动')
  assert.equal(result.kept[1].seq, 6, '第二条顺延')
  assert.equal(result.remapped.length, 1)
  assert.equal(result.remapped[0].fromSeq, 5)
  assert.equal(result.remapped[0].toSeq, 6)
})

test('换槽顺延取的是该会话最大值，不是撞的那一格 +1', () => {
  // 库里该会话最大 seq=10，来的撞 seq=3——新槽应该是 11，不是 4。
  const existing = [v2({ seq: 10 }), v2({ seq: 3, summary: '占槽的那条' })]
  const incoming = v2({ seq: 3, summary: '撞上来的', fields: { valueKg: 68 } })
  incoming.id = `${incoming.id}-x`
  const result = importFacts(existing, [incoming])
  assert.equal(result.added, 1)
  assert.equal(result.kept[0].seq, 11, '从会话最大值之后顺延')
  assert.deepEqual(result.remapped, [{ id: incoming.id, fromSeq: 3, toSeq: 11 }])
})

test('坏键现在就拦：seq 非法 / sessionId 非法', () => {
  const good = v2({ seq: 1 })
  const badSeq = { ...v2({ seq: 2 }), seq: -1 }
  const badSeqType = { ...v2({ seq: 3 }), seq: '1' }
  const badSession = { ...v2({ seq: 4 }), sessionId: '' }
  const result = importFacts([], [good, badSeq, badSeqType, badSession])
  assert.equal(result.added, 1, '只有好的那条能进')
  assert.equal(result.skipped.length, 3)
  for (const skip of result.skipped) {
    assert.equal(skip.reason, 'bad-key')
  }
})

test('换槽不改入参：原对象原样不动', () => {
  const existing = [v2({ seq: 1 })]
  const incoming = v2({ seq: 1, summary: '撞上来的' })
  incoming.id = `${incoming.id}-y`
  const before = JSON.stringify(incoming)
  const result = importFacts(existing, [incoming])
  assert.equal(JSON.stringify(incoming), before, '入参被改动了')
  assert.equal(result.kept[0].seq, 2)
  assert.equal(incoming.seq, 1, '原对象的 seq 必须还是 1')
})

test('换槽后的行落盘键不撞：kept 的键两两不同，也都不在库里', () => {
  const existing = [v2({ seq: 1 }), v2({ seq: 2 })]
  const a = v2({ seq: 1, summary: 'a' })
  a.id = `${a.id}-a`
  const b = v2({ seq: 1, summary: 'b' })
  b.id = `${b.id}-b`
  const c = v2({ seq: 2, summary: 'c' })
  c.id = `${c.id}-c`
  const result = importFacts(existing, [a, b, c])
  assert.equal(result.added, 3)
  const keys = result.kept.map(fact => JSON.stringify([fact.sessionId, fact.seq]))
  assert.equal(new Set(keys).size, 3, 'kept 内部还有撞键')
  const existingKeys = new Set(existing.map(fact => JSON.stringify([fact.sessionId, fact.seq])))
  for (const key of keys) {
    assert.equal(existingKeys.has(key), false, `kept 的键 ${key} 还在库里占着`)
  }
})
