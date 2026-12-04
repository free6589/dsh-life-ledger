import assert from 'node:assert/strict'
import test from 'node:test'

import { actionOf, createActionLog } from '../lib/action.js'
import { summarizeAudit } from '../lib/audit.js'
import { memorySample, upgradeFact } from '../lib/facts.js'
import { summarizeOverview } from '../lib/overview.js'

/**
 * 通道载荷预算：`desk-json` 整包返回，不切片——但"不切"要有数据撑腰。
 *
 * 实测：500 条行动记录（含 digest 全文结果）≈ 220KB；`export` 同一通道
 * 本来就走 500 条事实（已上线、无投诉）。结论：整包即 API，不加 `view`
 * 参数（原则 10：没证据的优化不做）。这组测试是预算红线——哪天超了，
 * 说明有人在往包里塞没封顶的东西，那时再谈切片，现在不谈。
 *
 * 红线取 2–4 倍余量：单项 512KB，总装 1MB。触发只可能是真膨胀
 * （比如 unbounded 列表），不是正常增长。
 */

const AT = '2026-03-15T08:00:00.000Z'
const DIGEST_TEXT = '周期小结：在走 3 个目标，库里 120 条。最紧的是减重（到期 3 天）。系统推测：体重在降。最近记了早上称了 70.3 公斤。'

function fullLog(count = 500) {
  const log = createActionLog({ limit: 500, now: () => new Date(AT) })
  for (let i = 0; i < count; i++) {
    const action = actionOf({
      actionKey: `digest-2025-01-${String((i % 28) + 1).padStart(2, '0')}-${i}`,
      level: 'L3',
      kind: 'digest',
      reason: `周期小结测试第 ${i} 条`,
      evidence: ['减重目标'],
      payload: { reversible: true },
      at: AT,
    })
    log.begin(action)
    log.settle(action.actionKey, { ok: true, result: { text: DIGEST_TEXT }, at: AT })
  }
  return log
}

function v1Fact(seq, summary) {
  return {
    sessionId: 'session-budget-0001',
    seq,
    time: '2026-01-02T03:04:05.000Z',
    category: 'weight',
    subtype: 'weigh',
    role: 'user',
    about: 'sub',
    fields: { valueKg: 70 + seq * 0.1, note: `第 ${seq} 次称重记录` },
    summary,
    frameworkVersion: '1.7.1',
  }
}

test('500 条行动记录（含全文结果）< 512KB', () => {
  const bytes = Buffer.byteLength(JSON.stringify(fullLog(500).list()))
  assert.ok(bytes < 512 * 1024, `实测 ${bytes} 字节，红线 512KB`)
})

test('行动账封顶 500：多写的多余 oldest 淘汰，不无限长', () => {
  const log = fullLog(600)
  assert.equal(log.list().length, 500)
})

test('审计 100 条修订 < 128KB（MAX_LIMIT 封顶）', () => {
  const facts = []
  for (let i = 1; i <= 30; i++) {
    facts.push(upgradeFact(v1Fact(i, `第 ${i} 条事实的摘要内容在这里`), { now: AT }))
  }
  const view = summarizeAudit({ actions: fullLog(500).list(), facts, now: AT, limit: 100 })
  const bytes = Buffer.byteLength(JSON.stringify(view))
  assert.ok(bytes < 128 * 1024, `实测 ${bytes} 字节，红线 128KB`)
})

test('整包组装（行动 500 + 审计 + 记忆 20 + 总览）< 1MB', () => {
  const facts = []
  for (let i = 1; i <= 20; i++) {
    facts.push(upgradeFact(v1Fact(i, `记忆第 ${i} 条：早上称重记录与备注信息`), { now: AT }))
  }
  const actions = fullLog(500).list()
  const payload = {
    actions,
    actionStats: fullLog(0).stats(),
    audit: summarizeAudit({ actions, facts, now: AT, limit: 20 }),
    memory: memorySample(facts, { limit: 20 }),
    overview: summarizeOverview({
      now: AT,
      goals: [{ title: '减重到 65 公斤的目标描述', status: 'active', depth: 0 }],
      drifts: [{ title: '减重', kind: 'overdue', detail: '到期 3 天没动静' }],
      candidates: [{}, {}],
      memoryTotal: facts.length,
    }),
  }
  const bytes = Buffer.byteLength(JSON.stringify(payload))
  assert.ok(bytes < 1024 * 1024, `实测 ${bytes} 字节，红线 1MB`)
})
