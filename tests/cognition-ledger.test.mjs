import assert from 'node:assert/strict'
import test from 'node:test'

import { cognitionIdOf, deriveCognitions, makeCognition } from '../lib/cognition.js'
import {
  COGNITION_LEDGER_VERSION,
  DISPOSITIONS,
  applyDispositions,
  dispositionIssue,
  dispositionOf,
} from '../lib/cognition-ledger.js'

const NOW = new Date('2026-06-01T00:00:00.000Z')
const AT = NOW.toISOString()

function v1(seq, overrides = {}) {
  return {
    sessionId: 'session-cog-ledger-0001',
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

function fact(seq, overrides = {}) {
  return { id: `f_x_${seq}`, ...v1(seq, overrides) }
}

test('稳定身份：同 domain 同证据是同一条，证据变了就是新的', () => {
  const left = makeCognition({
    domain: 'weight', statement: '体重在降', evidence: ['f_b', 'f_a'],
    kind: 'inferred', confidence: 0.7, now: NOW,
  })
  // 证据顺序不同仍是同一条——排序后才拼。
  const right = makeCognition({
    domain: 'weight', statement: '措辞不同也算同一条', evidence: ['f_a', 'f_b'],
    kind: 'inferred', confidence: 0.7, now: NOW,
  })
  assert.equal(left.id, right.id, '证据集合相同就是同一条判断')
  assert.equal(left.id, cognitionIdOf(left))

  // 多一条证据：是新的判断（该重新评估）。
  const more = makeCognition({
    domain: 'weight', statement: 'x', evidence: ['f_a', 'f_b', 'f_c'],
    kind: 'inferred', confidence: 0.7, now: NOW,
  })
  assert.notEqual(more.id, left.id)

  // 换 domain：也是新的。
  const other = makeCognition({
    domain: 'rhythm', statement: 'x', evidence: ['f_a', 'f_b'],
    kind: 'inferred', confidence: 0.7, now: NOW,
  })
  assert.notEqual(other.id, left.id)
})

test('驳回：留下记录、不再注入，且重算出来仍然是同一条被驳回的', () => {
  const facts = [fact(1), fact(2), fact(3)]
  const first = deriveCognitions(facts, { now: NOW })
  const weight = first.find(item => item.domain === 'weight')
  assert.notEqual(weight, undefined)

  const entry = dispositionOf({ cognitionId: weight.id, disposition: 'reject', at: AT, reason: '不是这样' })
  assert.equal(dispositionIssue(entry), null)

  const after = applyDispositions(first, [entry], { now: NOW })
  assert.equal(after.some(item => item.id === weight.id), false, '驳回的不再出现')

  // 关键：重新派生一次（认知是现算的），驳回仍然生效。
  const second = deriveCognitions(JSON.parse(JSON.stringify(facts)), { now: NOW })
  const still = applyDispositions(second, [entry], { now: NOW })
  assert.equal(still.some(item => item.id === weight.id), false, '重算后驳回依然生效')
})

test('确认：升格成 confirmed，带确认时间', () => {
  const facts = [fact(1), fact(2), fact(3)]
  const items = deriveCognitions(facts, { now: NOW })
  const weight = items.find(item => item.domain === 'weight')
  const entry = dispositionOf({ cognitionId: weight.id, disposition: 'confirm', at: AT })

  const after = applyDispositions(items, [entry], { now: NOW })
  const confirmed = after.find(item => item.id === weight.id)
  assert.equal(confirmed.kind, 'confirmed', '用户认过的就不再是"推断"')
  assert.equal(confirmed.confirmed, true)
  assert.equal(confirmed.confirmedAt, AT)
})

test('pin：过期的续期，不过期的不动', () => {
  const item = makeCognition({
    domain: 'weight', statement: '体重在降', evidence: ['f_a', 'f_b', 'f_c'],
    kind: 'inferred', confidence: 0.7, now: NOW,
  })
  const entry = dispositionOf({ cognitionId: item.id, disposition: 'pin', at: AT })

  // 过期了：续期到从现在起 14 天。
  const later = new Date(NOW.getTime() + 30 * 86400000)
  const revived = applyDispositions([item], [entry], { now: later })
  assert.equal(revived.length, 1, 'pin 的不因过期被丢掉')
  assert.equal(revived[0].pinned, true)
  assert.ok(Date.parse(revived[0].validUntil) > later.getTime(), '续到未来')

  // 还没过期：不动原来那个时间。
  const fresh = applyDispositions([item], [entry], { now: NOW })
  assert.equal(fresh[0].validUntil, item.validUntil)
})

test('同一身份被处置多次：以最后一次为准（用户改了主意）', () => {
  const item = makeCognition({
    domain: 'weight', statement: '体重在降', evidence: ['f_a', 'f_b'],
    kind: 'inferred', confidence: 0.7, now: NOW,
  })
  const rejected = dispositionOf({ cognitionId: item.id, disposition: 'reject', at: '2026-05-01T00:00:00.000Z', reason: 'x' })
  const confirmed = dispositionOf({ cognitionId: item.id, disposition: 'confirm', at: '2026-05-20T00:00:00.000Z' })

  // 后确认的覆盖掉先驳回的。
  const after = applyDispositions([item], [rejected, confirmed], { now: NOW })
  assert.equal(after.length, 1, '最后一次是确认，那就留着')
  assert.equal(after[0].kind, 'confirmed')

  // 反过来：先确认、后驳回（驳回的时间更晚），按驳回算。
  const laterReject = dispositionOf({
    cognitionId: item.id, disposition: 'reject', at: '2026-05-25T00:00:00.000Z', reason: '又想清楚了，还是不对',
  })
  const back = applyDispositions([item], [confirmed, laterReject], { now: NOW })
  assert.equal(back.length, 0, '最后一次是驳回，那就去掉')

  // 时间早的那个不该覆盖时间晚的（顺序无关，只看时刻）。
  const outOfOrder = applyDispositions([item], [laterReject, confirmed], { now: NOW })
  assert.equal(outOfOrder.length, 0, '数组顺序不影响，按时刻判')
})

test('没有处置记录：原样返回', () => {
  const items = deriveCognitions([fact(1), fact(2), fact(3)], { now: NOW })
  const after = applyDispositions(items, [], { now: NOW })
  assert.deepEqual(after.map(item => item.id), items.map(item => item.id))
})

test('处置记录：驳回必须说为什么', () => {
  // dispositionOf 只造记录、不校验原因——校验在 dispositionIssue 那一层做。
  const entry = dispositionOf({ cognitionId: 'weight:f_a', disposition: 'reject', at: AT, reason: '不是这样' })
  assert.equal(dispositionIssue(entry), null)

  // 没有原因：拒。
  assert.match(String(dispositionIssue({ ...entry, reason: '' })), /must say why/u)
  // 确认和 pin 不需要原因。
  assert.equal(dispositionIssue({ ...entry, disposition: 'confirm', reason: '' }), null)
  assert.equal(dispositionIssue({ ...entry, disposition: 'pin', reason: '' }), null)

  assert.match(String(dispositionIssue({ ...entry, cognitionId: '' })), /cognitionId/u)
  assert.match(String(dispositionIssue({ ...entry, disposition: 'ghost' })), /disposition/u)
  assert.match(String(dispositionIssue({ ...entry, at: 'x' })), /at/u)
  assert.match(String(dispositionIssue(null)), /object/u)
})

test('时间源必须注入', () => {
  assert.throws(() => dispositionOf({ cognitionId: 'weight:f_a', disposition: 'reject' }), /时刻|at/u)
  assert.throws(() => applyDispositions([], [], {}), /时间源|now/u)
  assert.throws(() => applyDispositions([], [], { now: '不是时间' }), /不可解析/u)
})

test('坏记录不影响好记录', () => {
  const item = makeCognition({
    domain: 'weight', statement: '体重在降', evidence: ['f_a', 'f_b'],
    kind: 'inferred', confidence: 0.7, now: NOW,
  })
  const good = dispositionOf({ cognitionId: item.id, disposition: 'reject', at: AT, reason: 'x' })
  const after = applyDispositions([item], [null, 42, 'garbage', {}, good], { now: NOW })
  assert.equal(after.length, 0, '好的那条照生效，坏的跳过')
})

test('常量表覆盖契约', () => {
  assert.equal(COGNITION_LEDGER_VERSION, 1)
  assert.deepEqual([...DISPOSITIONS], ['reject', 'confirm', 'pin'])
})