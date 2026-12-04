import assert from 'node:assert/strict'
import test from 'node:test'

import { describeState, summarizeOverview } from '../lib/overview.js'

const AT = '2026-03-15T00:00:00.000Z'

function overviewOf(overrides = {}) {
  return summarizeOverview({
    now: AT,
    goals: [{ title: '减重', status: 'active', depth: 0 }],
    drifts: [{ title: '减重', kind: 'overdue', detail: '到期 3 天' }],
    candidates: [{}, {}],
    memoryTotal: 12,
    ...overrides,
  })
}

test('空账直说空，不编"一切正常"', () => {
  const out = describeState({ overview: overviewOf({ goals: [], drifts: [], memoryTotal: 0 }), cognitions: [], memory: {} })
  assert.match(out.zh, /空账/)
  assert.match(out.en, /Empty ledger/)
})

test('坏输入抛', () => {
  assert.throws(() => describeState({}), /需要总览/)
  assert.throws(() => describeState({ overview: null }), /需要总览/)
  assert.throws(() => describeState({ overview: '小结' }), /需要总览/)
})

test('计数句 + 最紧的要紧事点名', () => {
  const out = describeState({ overview: overviewOf(), cognitions: [], memory: {} })
  assert.match(out.zh, /在走 1 个目标，库里 12 条/)
  assert.match(out.zh, /最紧的是「减重」/)
  assert.match(out.en, /1 goals running, 12 facts stored/)
  assert.match(out.en, /Most urgent: 减重/)
})

test('干净时说干净（有账无事≠没账）', () => {
  const out = describeState({ overview: overviewOf({ drifts: [] }), cognitions: [], memory: {} })
  assert.match(out.zh, /目标和偏差都干净/)
  assert.match(out.en, /all clear/)
  assert.doesNotMatch(out.zh, /空账/)
})

test('认知带成色：confirmed/inferred/hypothesis 三档标记不同', () => {
  const cognitions = [
    { statement: '推测句', kind: 'inferred', confidence: 0.9 },
    { statement: '确认句', kind: 'confirmed', confidence: 0.5 },
    { statement: '猜测句', kind: 'hypothesis', confidence: 0.99 },
  ]
  const out = describeState({ overview: overviewOf(), cognitions, memory: {} })
  assert.match(out.zh, /已确认：确认句/, 'confirmed 优先，哪怕 confidence 低')
  assert.match(out.en, /Confirmed: 确认句/)
})

test('没 confirmed 时取 confidence 最高的推断，标记推测', () => {
  const cognitions = [
    { statement: '低分推测', kind: 'inferred', confidence: 0.3 },
    { statement: '高分推测', kind: 'inferred', confidence: 0.8 },
  ]
  const out = describeState({ overview: overviewOf(), cognitions, memory: {} })
  assert.match(out.zh, /系统推测：高分推测/)
  assert.match(out.en, /System guess: 高分推测/)
})

test('hypothesis 标"待验证的猜测"，不冒充判断', () => {
  const out = describeState({
    overview: overviewOf(),
    cognitions: [{ statement: '也许如此', kind: 'hypothesis', confidence: 0.4 }],
    memory: {},
  })
  assert.match(out.zh, /待验证的猜测：也许如此/)
  assert.match(out.en, /Unverified guess/)
})

test('记忆引最近一条，超长截断', () => {
  const long = '很长的一条记忆'.repeat(20)
  const out = describeState({
    overview: overviewOf(),
    cognitions: [],
    memory: { total: 1, byCategory: {}, recent: [{ summary: long }] },
  })
  assert.match(out.zh, /最近记了「/)
  assert.ok(out.zh.includes('……'), '超长截断有省略号')
  assert.ok(out.zh.length < long.length, '真的截了')
})

test('无认知无记忆：那两句不出，不硬凑', () => {
  const out = describeState({ overview: overviewOf(), cognitions: [], memory: {} })
  assert.doesNotMatch(out.zh, /推测|确认|猜测|最近记了/)
})

test('不改入参', () => {
  const input = { overview: overviewOf(), cognitions: [{ statement: '甲', kind: 'inferred', confidence: 1 }], memory: { recent: [{ summary: '乙' }] } }
  const before = JSON.stringify(input)
  describeState(input)
  assert.equal(JSON.stringify(input), before)
})
