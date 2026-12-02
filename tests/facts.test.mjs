import assert from 'node:assert/strict'
import test from 'node:test'

import {
  EVIDENCE_KINDS,
  EPISTEMIC_KINDS,
  FACT_MODEL_VERSION,
  INTERPRETATION_KINDS,
  LIFECYCLE_STATES,
  SOURCE_KINDS,
  canEscalate,
  confirmFact,
  exportFacts,
  factIdOf,
  factStats,
  factV2Issue,
  findConflicts,
  forgetFact,
  isEvidence,
  isInterpretation,
  reviseFact,
  supersedeFact,
  upgradeFact,
  visibleFacts,
} from '../lib/facts.js'

/** 一条最小 v1 流水，用来测升级。 */
function v1Fact(overrides = {}) {
  return {
    sessionId: 'session-abcdef12-3456',
    seq: 7,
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

test('五类认识论与两分组互相覆盖，不重不漏', () => {
  assert.deepEqual([...EPISTEMIC_KINDS], ['stated', 'reported', 'extracted', 'inferred', 'hypothesis'])
  assert.deepEqual([...EVIDENCE_KINDS, ...INTERPRETATION_KINDS], [...EPISTEMIC_KINDS])
  for (const kind of EVIDENCE_KINDS) {
    assert.equal(isEvidence(kind), true, `${kind} 应当算证据`)
    assert.equal(isInterpretation(kind), false)
  }
  for (const kind of INTERPRETATION_KINDS) {
    assert.equal(isInterpretation(kind), true, `${kind} 应当算解释`)
    assert.equal(isEvidence(kind), false)
  }
})

test('hypothesis 不得自动升格为证据（核心硬规则）', () => {
  for (const target of EVIDENCE_KINDS) {
    const blocked = canEscalate('hypothesis', target)
    assert.equal(blocked.ok, false, `hypothesis -> ${target} 无授权时必须拒绝`)
    assert.match(blocked.reason, /without user confirmation/u)

    const allowed = canEscalate('hypothesis', target, { by: 'user' })
    assert.equal(allowed.ok, true, `hypothesis -> ${target} 经用户确认应放行`)
    assert.equal(allowed.reason, 'user-confirmed')
  }
  // 系统自己（by 不是 user）一律不放行。
  for (const by of ['system', 'model', 'agent', undefined]) {
    assert.equal(canEscalate('inferred', 'stated', { by }).ok, false, `by=${String(by)} 不该放行`)
  }
})

test('解释类之间互转允许，证据类之间互转允许，证据降级为解释允许', () => {
  assert.equal(canEscalate('inferred', 'hypothesis').ok, true)
  assert.equal(canEscalate('hypothesis', 'inferred').ok, true)
  assert.equal(canEscalate('stated', 'reported').ok, true)
  assert.equal(canEscalate('extracted', 'reported').ok, true)
  assert.equal(canEscalate('stated', 'inferred').ok, true)
  assert.equal(canEscalate('stated', 'stated').ok, true)
  // 未知类别一律拒绝。
  assert.equal(canEscalate('unknown', 'stated').ok, false)
  assert.equal(canEscalate('stated', 'nonsense').ok, false)
})

test('v1 十键升级到 v2：旧键原样保留，新字段取保守默认', () => {
  const v1 = v1Fact()
  const v2 = upgradeFact(v1, { now: '2026-01-02T04:00:00.000Z' })
  // 旧十键逐字保留。
  for (const key of ['sessionId', 'seq', 'time', 'category', 'subtype', 'role', 'about', 'fields', 'summary', 'frameworkVersion']) {
    assert.deepEqual(v2[key], v1[key], `${key} 不该被改动`)
  }
  assert.equal(v2.modelVersion, FACT_MODEL_VERSION)
  assert.equal(v2.id, factIdOf(v1.sessionId, v1.seq))
  assert.equal(v2.source, 'user-message')
  assert.equal(v2.recordedAt, '2026-01-02T04:00:00.000Z')
  assert.equal(v2.validFrom, v1.time)
  assert.equal(v2.validTo, null)
  assert.equal(v2.confidence, 0.5)
  // 关键：没有证据表明是用户明说的，就**不**标 stated。
  assert.equal(v2.epistemic, 'extracted')
  assert.equal(v2.confirmed, false)
  assert.deepEqual(v2.revisions, [])
  assert.equal(v2.lifecycle, 'active')
  assert.equal(v2.supersededBy, null)
  assert.deepEqual(v2.entities, [])
})

test('assistant 角色的 v1 行升级后来源是 assistant-message', () => {
  const v2 = upgradeFact(v1Fact({ role: 'assistant' }))
  assert.equal(v2.source, 'assistant-message')
})

test('已是 v2 的事实再升级是幂等的（除 revisions 拷贝外逐字段相等）', () => {
  const once = upgradeFact(v1Fact(), { now: '2026-01-02T04:00:00.000Z' })
  const twice = upgradeFact(once, { now: '2026-01-02T05:00:00.000Z' })
  // recordedAt 已存在，不该被第二次覆盖。
  assert.equal(twice.recordedAt, once.recordedAt)
  for (const key of ['id', 'source', 'epistemic', 'confidence', 'lifecycle', 'confirmed']) {
    assert.deepEqual(twice[key], once[key], `${key} 应保持`)
  }
})

test('factV2Issue 对合法事实返回 null，对各类坏值逐个点名', () => {
  const good = upgradeFact(v1Fact(), { now: '2026-01-02T04:00:00.000Z' })
  assert.equal(factV2Issue(good), null)

  assert.match(String(factV2Issue({ ...good, id: '' })), /id/u)
  assert.match(String(factV2Issue({ ...good, source: 'nope' })), /source/u)
  assert.match(String(factV2Issue({ ...good, recordedAt: 'not-a-time' })), /recordedAt/u)
  assert.match(String(factV2Issue({ ...good, confidence: 1.5 })), /confidence/u)
  assert.match(String(factV2Issue({ ...good, confidence: -0.1 })), /confidence/u)
  assert.match(String(factV2Issue({ ...good, epistemic: 'vibes' })), /epistemic/u)
  assert.match(String(factV2Issue({ ...good, confirmed: 'yes' })), /confirmed/u)
  assert.match(String(factV2Issue({ ...good, lifecycle: 'ghost' })), /lifecycle/u)
  assert.match(String(factV2Issue({ ...good, entities: {} })), /entities/u)
  // 被取代却不说被谁取代 → 拒。
  assert.match(String(factV2Issue({ ...good, lifecycle: 'superseded', supersededBy: null })), /supersededBy/u)
  // 没被取代却带着取代关系 → 也拒。
  assert.match(String(factV2Issue({ ...good, supersededBy: 'f_x_1' })), /only superseded/u)
})

test('修正：改值并把旧值写进 revisions，历史只追加', () => {
  const base = upgradeFact(v1Fact(), { now: '2026-01-02T04:00:00.000Z' })
  const first = reviseFact(base, {
    fields: { valueKg: 70.1 },
    summary: '改口：其实是 70.1',
    reason: '读数看错',
    at: '2026-01-03T00:00:00.000Z',
  })
  assert.equal(first.ok, true)
  assert.deepEqual(first.fact.fields, { valueKg: 70.1 })
  assert.equal(first.fact.revisions.length, 1)
  const entry = first.fact.revisions[0]
  assert.equal(entry.at, '2026-01-03T00:00:00.000Z')
  assert.equal(entry.reason, '读数看错')
  assert.deepEqual(entry.changes.fields.from, { valueKg: 70.3 })
  assert.deepEqual(entry.changes.fields.to, { valueKg: 70.1 })

  // 原始对象不得被就地改动。
  assert.deepEqual(base.fields, { valueKg: 70.3 })
  assert.equal(base.revisions.length, 0)

  // 第二次修正：历史两条，旧的仍在。
  const second = reviseFact(first.fact, { summary: '再改：70.0', at: '2026-01-04T00:00:00.000Z' })
  assert.equal(second.fact.revisions.length, 2)
  assert.equal(second.fact.revisions[0].reason, '读数看错')
  assert.equal(second.fact.summary, '再改：70.0')
})

test('修正不能让系统把假设升高成证据', () => {
  const base = upgradeFact(v1Fact({ epistemic: 'hypothesis' }))
  const blocked = reviseFact(base, { epistemic: 'stated', by: 'system' })
  assert.equal(blocked.ok, false)
  assert.match(String(blocked.problem), /user confirmation/u)

  const allowed = reviseFact(base, { epistemic: 'stated', by: 'user' })
  assert.equal(allowed.ok, true)
  assert.equal(allowed.fact.epistemic, 'stated')
})

test('修正墓碑事实被拒绝', () => {
  const base = upgradeFact(v1Fact())
  const dead = forgetFact(base, { at: '2026-01-05T00:00:00.000Z' }).fact
  const attempt = reviseFact(dead, { summary: 'x' })
  assert.equal(attempt.ok, false)
  assert.match(String(attempt.problem), /tombstoned/u)
})

test('用户确认：置 confirmed，可顺带升格，且幂等', () => {
  const base = upgradeFact(v1Fact({ epistemic: 'inferred' }))
  const confirmed = confirmFact(base, { epistemic: 'reported', note: '我确实这么说的', at: '2026-01-06T00:00:00.000Z' })
  assert.equal(confirmed.ok, true)
  assert.equal(confirmed.fact.confirmed, true)
  assert.equal(confirmed.fact.epistemic, 'reported')
  assert.equal(confirmed.fact.revisions.at(-1).by, 'user')

  const again = confirmFact(confirmed.fact, { at: '2026-01-07T00:00:00.000Z' })
  assert.equal(again.ok, true)
  // 已确认且类别未变：不追加历史。
  assert.equal(again.fact.revisions.length, confirmed.fact.revisions.length)
})

test('墓碑软删除：检索不可见，审计可见', () => {
  const base = upgradeFact(v1Fact())
  const result = forgetFact(base, { reason: '不想留这条', at: '2026-01-08T00:00:00.000Z' })
  assert.equal(result.ok, true)
  assert.equal(result.fact.lifecycle, 'tombstoned')
  assert.equal(result.fact.revisions.at(-1).reason, '不想留这条')

  // 日常读看不见。
  assert.equal(visibleFacts([result.fact]).length, 0)
  // 导出默认也看不见。
  assert.equal(exportFacts([result.fact]).length, 0)
  // 显式要求时才看得见（审计）。
  assert.equal(exportFacts([result.fact], { includeTombstoned: true }).length, 1)

  // 重复墓碑幂等。
  const twice = forgetFact(result.fact)
  assert.equal(twice.fact.revisions.length, result.fact.revisions.length)
})

test('取代：旧的标 superseded 并指回新的，两条都留着', () => {
  const oldFact = upgradeFact(v1Fact({ seq: 7 }), { now: '2026-01-02T04:00:00.000Z' })
  const newFact = upgradeFact(v1Fact({ seq: 9, fields: { valueKg: 69.8 }, summary: '第二天 69.8' }), { now: '2026-01-03T04:00:00.000Z' })
  const result = supersedeFact(oldFact, newFact, { at: '2026-01-03T04:00:00.000Z' })
  assert.equal(result.ok, true)
  const [nextOld, keptNew] = result.facts
  assert.equal(nextOld.lifecycle, 'superseded')
  assert.equal(nextOld.supersededBy, newFact.id)
  assert.equal(nextOld.validTo, '2026-01-03T04:00:00.000Z')
  assert.equal(keptNew.lifecycle, 'active')

  // 默认检索看不到被取代的，但显式要就给。
  assert.deepEqual(visibleFacts(result.facts).map(f => f.id), [newFact.id])
  assert.equal(visibleFacts(result.facts, { includeSuperseded: true }).length, 2)

  // 自我取代被拒。
  assert.equal(supersedeFact(oldFact, oldFact).ok, false)
  // 墓碑不能取代。
  const dead = forgetFact(oldFact).fact
  assert.equal(supersedeFact(dead, newFact).ok, false)
})

test('导出按会话 / 分类 / 时间范围 / 认识论过滤', () => {
  const a = upgradeFact(v1Fact({ seq: 1, time: '2026-01-01T00:00:00.000Z', category: 'weight' }))
  const b = upgradeFact(v1Fact({ seq: 2, time: '2026-02-01T00:00:00.000Z', category: 'diet', sessionId: 'session-other999' }))
  const c = upgradeFact(v1Fact({ seq: 3, time: '2026-03-01T00:00:00.000Z', epistemic: 'inferred' }))
  const pool = [a, b, c]

  assert.equal(exportFacts(pool).length, 3)
  assert.equal(exportFacts(pool, { sessionId: 'session-other999' }).length, 1)
  assert.equal(exportFacts(pool, { category: 'weight' }).length, 2)
  assert.equal(exportFacts(pool, { epistemic: 'inferred' }).length, 1)
  assert.equal(exportFacts(pool, { from: '2026-01-15T00:00:00.000Z' }).length, 2)
  assert.equal(exportFacts(pool, { to: '2026-01-15T00:00:00.000Z' }).length, 1)
  assert.equal(exportFacts(pool, { from: '2026-01-15T00:00:00.000Z', to: '2026-02-15T00:00:00.000Z' }).length, 1)
  // 导出是拷贝，改它不影响源。
  const copy = exportFacts(pool)
  copy[0].fields.valueKg = 1
  assert.equal(pool[0].fields.valueKg, 70.3)
})

test('冲突识别：同分类同细分下同键不同标量值', () => {
  const a = upgradeFact(v1Fact({ seq: 1, fields: { valueKg: 70.3 } }))
  const b = upgradeFact(v1Fact({ seq: 2, fields: { valueKg: 69.1 } }))
  const conflicts = findConflicts([a, b])
  assert.equal(conflicts.length, 1)
  assert.equal(conflicts[0].key, 'valueKg')
  assert.equal(conflicts[0].leftValue, 70.3)
  assert.equal(conflicts[0].rightValue, 69.1)

  // 值相同不算冲突。
  assert.equal(findConflicts([a, upgradeFact(v1Fact({ seq: 3, fields: { valueKg: 70.3 } }))]).length, 0)
  // 不同分类不算冲突。
  assert.equal(findConflicts([a, upgradeFact(v1Fact({ seq: 4, category: 'diet', fields: { valueKg: 1 } }))]).length, 0)
  // 墓碑行不参与。
  const dead = forgetFact(b).fact
  assert.equal(findConflicts([a, dead]).length, 0)
  // 非标量不参与（避免误报）。
  assert.equal(findConflicts([
    upgradeFact(v1Fact({ seq: 5, fields: { items: ['a'] } })),
    upgradeFact(v1Fact({ seq: 6, fields: { items: ['b'] } })),
  ]).length, 0)
})

test('统计按认识论与生命周期分组', () => {
  const facts = [
    upgradeFact(v1Fact({ seq: 1, epistemic: 'stated' })),
    upgradeFact(v1Fact({ seq: 2, epistemic: 'hypothesis' })),
    forgetFact(upgradeFact(v1Fact({ seq: 3 }))).fact,
  ]
  const stats = factStats(facts)
  assert.equal(stats.total, 3)
  assert.equal(stats.epistemic.stated, 1)
  assert.equal(stats.epistemic.hypothesis, 1)
  assert.equal(stats.epistemic.extracted, 1)
  assert.equal(stats.lifecycle.active, 2)
  assert.equal(stats.lifecycle.tombstoned, 1)
  assert.equal(stats.confirmed, 0)
})

test('常量表覆盖契约：来源与生命周期枚举非空且不重复', () => {
  assert.equal(new Set(SOURCE_KINDS).size, SOURCE_KINDS.length)
  assert.ok(SOURCE_KINDS.includes('user-message'))
  assert.ok(SOURCE_KINDS.includes('manual-entry'))
  assert.deepEqual([...LIFECYCLE_STATES], ['active', 'superseded', 'tombstoned'])
  assert.equal(new Set(EPISTEMIC_KINDS).size, 5)
})

test('冲突识别：不同日期的不同值是趋势，不是冲突（误报回归）', () => {
  // 真事故：70.5 → 70.0 → 69.4 是三次称重、三个日子，曾被报成"3 处对不上"，
  // 让用户去查根本不存在的错。
  const daily = [
    upgradeFact(v1Fact({ seq: 1, time: '2026-03-01T08:00:00.000Z', fields: { valueKg: 70.5 } })),
    upgradeFact(v1Fact({ seq: 2, time: '2026-03-02T08:00:00.000Z', fields: { valueKg: 70.0 } })),
    upgradeFact(v1Fact({ seq: 3, time: '2026-03-03T08:00:00.000Z', fields: { valueKg: 69.4 } })),
  ]
  assert.deepEqual(findConflicts(daily), [], '每天称一次是节奏，不是矛盾')

  // 同一天里两次给出不同值：这是真的对不上。
  const sameDay = [
    upgradeFact(v1Fact({ seq: 1, time: '2026-03-05T08:00:00.000Z', fields: { valueKg: 70.5 } })),
    upgradeFact(v1Fact({ seq: 2, time: '2026-03-05T09:00:00.000Z', fields: { valueKg: 68.2 } })),
  ]
  const found = findConflicts(sameDay)
  assert.equal(found.length, 1, '同一天两次不同值必须报出来')
  assert.equal(found[0].key, 'valueKg')

  // 窗口可调：放宽到 24 小时就会把隔天的也算进来——这是调用方的选择，不是默认。
  assert.equal(findConflicts(daily, { windowMs: 24 * 60 * 60 * 1000 }).length > 0, true)
  // 窗口收窄到 30 分钟，同一天那两条也不再算冲突。
  assert.deepEqual(findConflicts(sameDay, { windowMs: 30 * 60 * 1000 }), [])
})

test('导出：默认不给墓碑与被取代的，要了才给', () => {
  const alive = upgradeFact(v1Fact({ seq: 1 }))
  const dead = forgetFact(upgradeFact(v1Fact({ seq: 2 })), { reason: 'x', at: '2026-03-01T00:00:00.000Z' }).fact
  // supersedeFact 收两个事实、返回 { ok, facts }：[被取代的, 新的]。
  const older = upgradeFact(v1Fact({ seq: 3 }))
  const newer = upgradeFact(v1Fact({ seq: 4 }))
  const old = supersedeFact(older, newer, { at: '2026-03-01T00:00:00.000Z' }).facts[0]

  // 默认：只给活着的。
  const plain = exportFacts([alive, dead, old])
  assert.equal(plain.length, 1)
  assert.equal(plain[0].id, alive.id)

  // 要了就给——但身份要写清楚：删过的还是 deleted，取代过的还是 superseded。
  const full = exportFacts([alive, dead, old], { includeTombstoned: true, includeSuperseded: true })
  assert.equal(full.length, 3)
  assert.equal(full.find(item => item.id === dead.id).lifecycle, 'tombstoned')
  assert.equal(full.find(item => item.id === old.id).lifecycle, 'superseded')
})

test('导出：过滤按会话 / 分类 / 时间 / 成色', () => {
  const rows = [
    upgradeFact(v1Fact({ seq: 1, sessionId: 'session-a', category: 'weight' })),
    upgradeFact(v1Fact({ seq: 2, sessionId: 'session-a', category: 'diet' })),
    upgradeFact(v1Fact({ seq: 3, sessionId: 'session-b', category: 'weight' })),
  ]
  assert.equal(exportFacts(rows, { sessionId: 'session-a' }).length, 2)
  assert.equal(exportFacts(rows, { category: 'weight' }).length, 2)
  assert.equal(exportFacts(rows, { sessionId: 'session-a', category: 'weight' }).length, 1)

  // 时间范围：闭区间。
  const early = exportFacts(rows, { from: '2000-01-01T00:00:00.000Z', to: '2000-12-31T00:00:00.000Z' })
  assert.deepEqual(early, [], '范围外的不给')
})

test('导出是独立副本：改导出的不影响源', () => {
  const source = upgradeFact(v1Fact({ seq: 1, fields: { valueKg: 70, items: ['面'] } }))
  const exported = exportFacts([source])
  assert.equal(exported.length, 1)
  // 深拷贝：改嵌套对象不该穿透到源。
  exported[0].fields.valueKg = 99
  exported[0].fields.items.push('饭')
  assert.equal(source.fields.valueKg, 70, '源不受影响')
  assert.equal(source.fields.items.length, 1, '嵌套数组也不受影响')
})
