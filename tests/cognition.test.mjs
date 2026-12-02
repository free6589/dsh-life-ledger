import assert from 'node:assert/strict'
import test from 'node:test'

import {
  COGNITION_DOMAINS,
  COGNITION_KINDS,
  FORBIDDEN_TERMS,
  MIN_EVIDENCE,
  activeCognitions,
  anomalyFromConflicts,
  cognitionIssue,
  confirmCognition,
  correctCognition,
  deriveCognitions,
  diagnosisIssue,
  disciplineState,
  groupByDomain,
  makeCognition,
  recordingDrop,
  renderCognitionBlock,
  rhythmShift,
  staleCognitions,
  weightTrend,
} from '../lib/cognition.js'

const NOW = new Date('2026-03-15T00:00:00.000Z')

/** 造一条 v2 事实的最小工具。 */
function fact(id, overrides = {}) {
  return {
    id,
    sessionId: 'session-a',
    seq: Number(id.split('_').at(-1)) || 1,
    time: '2026-03-01T00:00:00.000Z',
    category: 'weight',
    subtype: 'weigh',
    role: 'user',
    fields: {},
    summary: '',
    lifecycle: 'active',
    epistemic: 'reported',
    confidence: 0.8,
    ...overrides,
  }
}

test('禁用的诊断性措辞表非空，且 diagnosisIssue 逐词命中', () => {
  assert.ok(FORBIDDEN_TERMS.length >= 8, '禁用词表要覆盖中英两侧')
  for (const term of FORBIDDEN_TERMS) {
    assert.equal(diagnosisIssue(`他最近${term}了`), term, `${term} 应当被认出`)
  }
  assert.equal(diagnosisIssue('他最近记录变少'), null, '行为描述不算诊断')
  assert.equal(diagnosisIssue('体重在下降'), null)
  assert.equal(diagnosisIssue(''), null)
  assert.equal(diagnosisIssue(null), null, '非字符串不炸')
})

test('越界文案的条目造不出来（宁可不产出）', () => {
  const bad = makeCognition({
    domain: 'anomaly',
    statement: '他可能有抑郁倾向',
    evidence: ['f_1'],
    kind: 'inferred',
    confidence: 0.5,
    now: NOW,
  })
  assert.equal(bad, null)

  const good = makeCognition({
    domain: 'anomaly',
    statement: '这周记录比上周少',
    evidence: ['f_1'],
    kind: 'inferred',
    confidence: 0.5,
    now: NOW,
  })
  assert.notEqual(good, null)
  assert.equal(good.kind, 'inferred')
  assert.deepEqual(good.evidence, ['f_1'])
})

test('没有证据的条目造不出来', () => {
  assert.equal(makeCognition({ domain: 'weight', statement: 'x', evidence: [], kind: 'inferred', confidence: 0.5, now: NOW }), null)
  assert.equal(makeCognition({ domain: 'weight', statement: 'x', evidence: ['', ' '], kind: 'inferred', confidence: 0.5, now: NOW }), null)
  assert.equal(makeCognition({ domain: 'weight', statement: '', evidence: ['f_1'], kind: 'inferred', confidence: 0.5, now: NOW }), null)
  assert.equal(makeCognition({ domain: 'nonsense', statement: 'x', evidence: ['f_1'], kind: 'inferred', confidence: 0.5, now: NOW }), null)
  assert.equal(makeCognition({ domain: 'weight', statement: 'x', evidence: ['f_1'], kind: 'nonsense', confidence: 0.5, now: NOW }), null)
})

test('可信度被夹到 [0,1]，有效期自动算出', () => {
  const item = makeCognition({ domain: 'weight', statement: 'x', evidence: ['f_1'], kind: 'inferred', confidence: 7, now: NOW })
  assert.equal(item.confidence, 1)
  assert.equal(item.createdAt, NOW.toISOString())
  assert.equal(Date.parse(item.validUntil) > NOW.getTime(), true, '默认有效期在未来')
})

test('体重趋势：方向与证据都落到位', () => {
  const rows = [
    fact('f_1', { time: '2026-03-01T00:00:00.000Z', fields: { valueKg: 70 } }),
    fact('f_2', { time: '2026-03-02T00:00:00.000Z', fields: { valueKg: 69.5 } }),
    fact('f_3', { time: '2026-03-03T00:00:00.000Z', fields: { valueKg: 69 } }),
  ]
  const trend = weightTrend(rows, { now: NOW })
  assert.notEqual(trend, null)
  assert.equal(trend.domain, 'weight')
  assert.match(trend.statement, /下降 1 公斤/u)
  assert.deepEqual(trend.evidence, ['f_1', 'f_2', 'f_3'])
  assert.equal(trend.kind, 'inferred', '三条证据够 inferred')
  assert.equal(trend.detail.delta, -1)
})

test('证据不足时降为 hypothesis，不冒充推断', () => {
  const rows = [
    fact('f_1', { time: '2026-03-01T00:00:00.000Z', fields: { valueKg: 70 } }),
    fact('f_2', { time: '2026-03-02T00:00:00.000Z', fields: { valueKg: 69 } }),
  ]
  assert.ok(rows.length < MIN_EVIDENCE)
  const trend = weightTrend(rows, { now: NOW })
  assert.equal(trend.kind, 'hypothesis')
  assert.equal(trend.confidence < 0.5, true, '证据不足时可信度更低')
})

test('体重持平也产出，且只有 1 条记录时不产出', () => {
  const same = [
    fact('f_1', { time: '2026-03-01T00:00:00.000Z', fields: { valueKg: 70 } }),
    fact('f_2', { time: '2026-03-02T00:00:00.000Z', fields: { valueKg: 70 } }),
  ]
  assert.match(weightTrend(same, { now: NOW }).statement, /持平/u)
  assert.equal(weightTrend([same[0]], { now: NOW }), null)
  assert.equal(weightTrend([], { now: NOW }), null)
})

test('没有数值的体重记录不参与', () => {
  const rows = [
    fact('f_1', { fields: {} }),
    fact('f_2', { fields: { valueKg: 'heavy' } }),
    fact('f_3', { fields: { valueKg: 70 } }),
  ]
  assert.equal(weightTrend(rows, { now: NOW }), null, '只有一条能用的数值，不够比较')
})

test('作息后移：能算出分钟差', () => {
  const rows = [
    fact('f_1', { category: 'sleep', time: '2026-03-01T22:00:00.000Z', fields: { bedTime: '2026-03-01T22:00:00.000Z' } }),
    fact('f_2', { category: 'sleep', time: '2026-03-02T22:00:00.000Z', fields: { bedTime: '2026-03-02T22:00:00.000Z' } }),
    fact('f_3', { category: 'sleep', time: '2026-03-03T23:30:00.000Z', fields: { bedTime: '2026-03-03T23:30:00.000Z' } }),
    fact('f_4', { category: 'sleep', time: '2026-03-04T23:30:00.000Z', fields: { bedTime: '2026-03-04T23:30:00.000Z' } }),
  ]
  const shift = rhythmShift(rows, { now: NOW })
  assert.notEqual(shift, null)
  assert.equal(shift.domain, 'rhythm')
  assert.match(shift.statement, /后移/u)
  assert.equal(shift.detail.shiftMinutes, 90)
})

test('作息变动小于 30 分钟不算变化', () => {
  const rows = [
    fact('f_1', { category: 'sleep', fields: { bedTime: '2026-03-01T22:00:00.000Z' } }),
    fact('f_2', { category: 'sleep', fields: { bedTime: '2026-03-02T22:00:00.000Z' } }),
    fact('f_3', { category: 'sleep', fields: { bedTime: '2026-03-03T22:10:00.000Z' } }),
  ]
  assert.equal(rhythmShift(rows, { now: NOW }), null)
})

test('记录变少：只描述记录密度，不评价状态', () => {
  const rows = []
  // 前一周 6 条，最近一周 1 条。
  for (let i = 0; i < 6; i += 1) {
    rows.push(fact(`f_${i}`, { time: new Date(NOW.getTime() - 10 * 86400000 + i * 3600000).toISOString() }))
  }
  rows.push(fact('f_100', { time: new Date(NOW.getTime() - 86400000).toISOString() }))
  const drop = recordingDrop(rows, { now: NOW })
  assert.notEqual(drop, null)
  assert.equal(drop.domain, 'consistency')
  assert.match(drop.statement, /记录比前一周少/u)
  // 不许出现任何状态评价。
  assert.equal(/状态|情绪|心情|不在状态/u.test(drop.statement), false)
})

test('记录没有明显变化时不产出', () => {
  const rows = []
  for (let i = 0; i < 12; i += 1) {
    rows.push(fact(`f_${i}`, { time: new Date(NOW.getTime() - i * 86400000).toISOString() }))
  }
  assert.equal(recordingDrop(rows, { now: NOW }), null)
})

test('纪律：坦白与被发现分开数', () => {
  const rows = [
    fact('f_1', { category: 'violation', time: new Date(NOW.getTime() - 2 * 86400000).toISOString(), fields: { confessVsCaught: 'confess' } }),
    fact('f_2', { category: 'violation', time: new Date(NOW.getTime() - 3 * 86400000).toISOString(), fields: { confessVsCaught: 'caught' } }),
  ]
  const state = disciplineState(rows, { now: NOW })
  assert.notEqual(state, null)
  assert.equal(state.domain, 'discipline')
  assert.match(state.statement, /主动报 1 次/u)
  assert.match(state.statement, /被发现 1 次/u)
  assert.equal(state.detail.confess, 1)
  assert.equal(state.detail.caught, 1)
})

test('纪律：最近七天没有违规时明确说没有', () => {
  const rows = [fact('f_1', { category: 'violation', time: '2025-01-01T00:00:00.000Z' })]
  const state = disciplineState(rows, { now: NOW })
  assert.notEqual(state, null)
  assert.match(state.statement, /没有违规记录/u)
})

test('异常：冲突产出条目并回指两侧事实', () => {
  const rows = [fact('f_1'), fact('f_2')]
  const item = anomalyFromConflicts(rows, {
    now: NOW,
    conflicts: [{ left: 'f_1', right: 'f_2', key: 'valueKg', leftValue: 70, rightValue: 69 }],
  })
  assert.notEqual(item, null)
  assert.equal(item.domain, 'anomaly')
  assert.deepEqual(item.evidence, ['f_1', 'f_2'])
  assert.match(item.statement, /对不上/u)
  // 没有冲突就不产出。
  assert.equal(anomalyFromConflicts(rows, { now: NOW, conflicts: [] }), null)
})

test('派生总入口：每条都能过校验，且证据非空', () => {
  const rows = [
    fact('f_1', { time: '2026-03-01T00:00:00.000Z', fields: { valueKg: 70 } }),
    fact('f_2', { time: '2026-03-02T00:00:00.000Z', fields: { valueKg: 69.5 } }),
    fact('f_3', { time: '2026-03-03T00:00:00.000Z', fields: { valueKg: 69 } }),
    fact('f_4', { category: 'violation', time: new Date(NOW.getTime() - 86400000).toISOString() }),
  ]
  const list = deriveCognitions(rows, { now: NOW })
  assert.ok(list.length >= 2, '至少体重与纪律两条')
  for (const item of list) {
    assert.equal(cognitionIssue(item), null, `${item.domain} 应当合法: ${item.statement}`)
    assert.ok(item.evidence.length > 0)
    assert.ok(['inferred', 'hypothesis', 'confirmed'].includes(item.kind))
  }
})

test('派生总入口：空输入产出空数组，不炸', () => {
  assert.deepEqual(deriveCognitions([], { now: NOW }), [])
  assert.deepEqual(deriveCognitions(null, { now: NOW }), [])
})

test('用户纠正：条目标为驳回、立即失效、不再算作有效认知', () => {
  const item = makeCognition({ domain: 'weight', statement: '体重在降', evidence: ['f_1'], kind: 'inferred', confidence: 0.7, now: NOW })
  const corrected = correctCognition(item, { at: '2026-03-16T00:00:00.000Z', reason: '看错了' })
  assert.equal(corrected.rejected, true)
  assert.equal(corrected.kind, 'confirmed')
  assert.equal(corrected.rejectReason, '看错了')
  assert.equal(corrected.validUntil, '2026-03-16T00:00:00.000Z')

  assert.equal(activeCognitions([corrected], { now: NOW }).length, 0, '被驳回的不再有效')
  // 原对象没被就地改动。
  assert.equal(item.rejected, undefined)
})

test('用户确认：成色变成 confirmed，但仍不是台账事实', () => {
  const item = makeCognition({ domain: 'weight', statement: '体重在降', evidence: ['f_1'], kind: 'inferred', confidence: 0.7, now: NOW })
  const confirmed = confirmCognition(item, { at: '2026-03-16T00:00:00.000Z', note: '确实在降' })
  assert.equal(confirmed.kind, 'confirmed')
  assert.equal(confirmed.confirmNote, '确实在降')
  // 确认的是理解，不是把 evidence 抹掉或改写成事实。
  assert.deepEqual(confirmed.evidence, item.evidence)
  assert.equal(confirmed.confirmedAt, '2026-03-16T00:00:00.000Z')
})

test('过期识别：validUntil 已过的进 stale，且不进 active', () => {
  const item = makeCognition({ domain: 'weight', statement: 'x', evidence: ['f_1'], kind: 'inferred', confidence: 0.5, now: NOW })
  const later = new Date(NOW.getTime() + 30 * 86400000)
  assert.equal(activeCognitions([item], { now: later }).length, 0)
  assert.equal(staleCognitions([item], { now: later }).length, 1)
  // 未过期时反过来。
  assert.equal(activeCognitions([item], { now: NOW }).length, 1)
  assert.equal(staleCognitions([item], { now: NOW }).length, 0)
})

test('校验：缺字段、越界措辞、证据为空都被点名', () => {
  const good = makeCognition({ domain: 'weight', statement: 'x', evidence: ['f_1'], kind: 'inferred', confidence: 0.5, now: NOW })
  assert.equal(cognitionIssue(good), null)

  assert.match(String(cognitionIssue({ ...good, domain: 'nope' })), /domain/u)
  assert.match(String(cognitionIssue({ ...good, kind: 'nope' })), /kind/u)
  assert.match(String(cognitionIssue({ ...good, statement: '' })), /statement/u)
  assert.match(String(cognitionIssue({ ...good, statement: '他抑郁了' })), /diagnostic/u)
  assert.match(String(cognitionIssue({ ...good, evidence: [] })), /evidence/u)
  assert.match(String(cognitionIssue({ ...good, confidence: 2 })), /confidence/u)
  assert.match(String(cognitionIssue({ ...good, createdAt: 'x' })), /createdAt/u)
  assert.match(String(cognitionIssue(null)), /object/u)
})

test('分组与渲染：空输入不吐空块，有条目时标明成色', () => {
  assert.equal(renderCognitionBlock([]), '')
  const items = [
    makeCognition({ domain: 'weight', statement: '体重在降', evidence: ['f_1'], kind: 'inferred', confidence: 0.7, now: NOW }),
    makeCognition({ domain: 'discipline', statement: '违规 2 条', evidence: ['f_2'], kind: 'hypothesis', confidence: 0.4, now: NOW }),
  ]
  const groups = groupByDomain(items)
  assert.equal(groups.length, 2)
  const text = renderCognitionBlock(items)
  assert.match(text, /认知（推断，不是事实；可以纠正）/u)
  assert.match(text, /\[推断\] 体重在降/u)
  assert.match(text, /\[待验证\] 违规 2 条/u)
})

test('主题域表覆盖契约：无重复、分组成员都在表内', () => {
  assert.equal(new Set(COGNITION_DOMAINS).size, COGNITION_DOMAINS.length)
  assert.equal(new Set(COGNITION_KINDS).size, COGNITION_KINDS.length)
  assert.deepEqual([...COGNITION_KINDS], ['confirmed', 'inferred', 'hypothesis'])
})

test('性能：1000 条事实的派生在 50ms 内跑完（够每轮现算，不需要持久化缓存）', () => {
  // 认知是事实的函数，所以每轮现算而不是存盘——存盘只会带来「认知说 A、事实说 B」
  // 两个人各说一套的局面。这条守着那个决定的成本上限：现算必须便宜。
  const facts = []
  for (let i = 0; i < 1000; i += 1) {
    facts.push(fact(`f_${i}`, {
      time: new Date(Date.parse('2026-01-01T00:00:00.000Z') + i * 3600000).toISOString(),
      category: ['weight', 'diet', 'sleep', 'violation', 'work'][i % 5],
      fields: { valueKg: 60 + (i % 20) },
    }))
  }
  const started = process.hrtime.bigint()
  const items = deriveCognitions(facts, { now: NOW })
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6
  assert.ok(Array.isArray(items))
  assert.ok(elapsedMs < 50, `1000 条事实派生用了 ${elapsedMs.toFixed(1)}ms，超过 50ms 就该重新考虑缓存策略`)
})
