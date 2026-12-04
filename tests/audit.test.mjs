import assert from 'node:assert/strict'
import test from 'node:test'

import { actionOf, settleAction } from '../lib/action.js'
import { reviseFact, upgradeFact } from '../lib/facts.js'
import { renderAuditBlock, summarizeAudit } from '../lib/audit.js'

const AT = '2026-03-15T00:00:00.000Z'

function v1Fact(overrides = {}) {
  return {
    sessionId: 'session-audit-0001',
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

test('空输入：零行动、零修订，不抛', () => {
  const view = summarizeAudit({ now: AT })
  assert.equal(view.generatedAt, new Date(AT).toISOString())
  assert.equal(view.actions.total, 0)
  assert.deepEqual(view.actions.recent, [])
  assert.deepEqual(view.revisions, [])
})

test('now 必填：缺 now 与非法 now 都抛（本模块无时钟）', () => {
  assert.throws(() => summarizeAudit({}), /需要时刻/)
  assert.throws(() => summarizeAudit({ now: '不是时间' }), /需要时刻/)
  assert.throws(() => summarizeAudit({ now: 42 }), /需要时刻/)
})

test('limit：默认 20，上限 100，下限 1，非整数回默认', () => {
  const actions = []
  for (let i = 0; i < 30; i += 1) {
    actions.push(actionOf({ actionKey: `k-${i}`, level: 'L1', kind: 'x', reason: '', at: AT }))
  }
  assert.equal(summarizeAudit({ now: AT, actions }).actions.recent.length, 20)
  assert.equal(summarizeAudit({ now: AT, actions, limit: 5 }).actions.recent.length, 5)
  assert.equal(summarizeAudit({ now: AT, actions, limit: '5' }).actions.recent.length, 5)
  assert.equal(summarizeAudit({ now: AT, actions, limit: 0 }).actions.recent.length, 1)
  assert.equal(summarizeAudit({ now: AT, actions, limit: 2.5 }).actions.recent.length, 20)
  assert.equal(summarizeAudit({ now: AT, actions, limit: 500 }).actions.recent.length, 30)
})

test('行动计数 + recent 倒序 + note 三条路不混', () => {
  const done = settleAction(
    actionOf({ actionKey: 'a-done', level: 'L1', kind: 'suggest', reason: '建议多喝水', at: AT }),
    { ok: true, result: {}, at: AT },
  )
  const failed = settleAction(
    actionOf({ actionKey: 'a-failed', level: 'L2', kind: 'create-task', reason: '', at: AT }),
    { ok: false, failure: '写库挂了', at: AT },
  )
  const refused = {
    ...actionOf({ actionKey: 'a-refused', level: 'L3', kind: 'delete', reason: '', at: AT }),
    status: 'refused',
    refuseReason: 'L3 scope not granted: delete',
  }
  const view = summarizeAudit({ now: AT, actions: [done, failed, refused] })
  assert.equal(view.actions.total, 3)
  assert.equal(view.actions.byStatus.done, 1)
  assert.equal(view.actions.byStatus.failed, 1)
  assert.equal(view.actions.byStatus.refused, 1)
  assert.equal(view.actions.byStatus.pending, 0)
  // recent 是新的在前。
  assert.deepEqual(view.actions.recent.map(entry => entry.actionKey), ['a-refused', 'a-failed', 'a-done'])
  const notes = Object.fromEntries(view.actions.recent.map(entry => [entry.actionKey, entry.note]))
  assert.equal(notes['a-done'], '建议多喝水', '成功读 reason')
  assert.equal(notes['a-failed'], '写库挂了', '失败读 failure')
  assert.equal(notes['a-refused'], 'L3 scope not granted: delete', '拒绝读 refuseReason')
})

test('修订：只收 revisions 非空的，按最后修订时刻倒序', () => {
  const plain = v2({ seq: 1 })
  const once = reviseFact(v2({ seq: 2 }), { fields: { valueKg: 71 }, reason: '秤错了', by: 'user', at: '2026-03-02T00:00:00.000Z' }).fact
  const twice = reviseFact(
    reviseFact(v2({ seq: 3 }), { fields: { valueKg: 72 }, reason: '第一次改', by: 'user', at: '2026-03-01T00:00:00.000Z' }).fact,
    { fields: { valueKg: 73 }, reason: '第二次改', by: 'user', at: '2026-03-03T00:00:00.000Z' },
  ).fact
  const view = summarizeAudit({ now: AT, facts: [plain, once, twice, null, 42] })
  assert.equal(view.revisions.length, 2, '没改过的与非对象不进审计')
  assert.equal(view.revisions[0].factId, twice.id, '最后改的排前面')
  assert.equal(view.revisions[0].revisionCount, 2)
  assert.equal(view.revisions[0].lastAt, '2026-03-03T00:00:00.000Z')
  assert.equal(view.revisions[0].lastBy, 'user')
  assert.equal(view.revisions[0].lastReason, '第二次改')
  assert.equal(view.revisions[1].revisionCount, 1)
})

test('不改入参：actions 与 facts 原样不动', () => {
  const actions = [actionOf({ actionKey: 'k', level: 'L1', kind: 'x', reason: '', at: AT })]
  const facts = [v2({ seq: 1 })]
  const before = JSON.stringify({ actions, facts })
  summarizeAudit({ now: AT, actions, facts })
  assert.equal(JSON.stringify({ actions, facts }), before)
})

test('renderAuditBlock：空视图与有内容视图', () => {
  const empty = renderAuditBlock(summarizeAudit({ now: AT }))
  assert.match(empty, /共 0 条/)
  assert.match(empty, /还没行动/)
  assert.match(empty, /0 条事实被改过/)

  const done = settleAction(
    actionOf({ actionKey: 'a1', level: 'L1', kind: 'suggest', reason: '喝水', at: AT }),
    { ok: true, result: {}, at: AT },
  )
  const revised = reviseFact(v2({ seq: 9 }), { fields: { valueKg: 1 }, reason: '手滑', by: 'user', at: '2026-03-04T00:00:00.000Z' }).fact
  const text = renderAuditBlock(summarizeAudit({ now: AT, actions: [done], facts: [revised] }))
  assert.match(text, /\[done\] a1/)
  assert.match(text, /1 条事实被改过/)
  assert.match(text, new RegExp(revised.id))
  assert.throws(() => renderAuditBlock(null), /needs a .* view/)
  assert.throws(() => renderAuditBlock('x'), /needs a .* view/)
})

test('水位行：给了就归一 + 中英两句，缺席/坏数就 null（审计照跑）', () => {
  const view = summarizeAudit({
    now: AT,
    watermark: { resyncs: 3, scanned: 120, adopted: 2, dropped: 1 },
  })
  assert.deepEqual(
    { resyncs: view.watermark.resyncs, adopted: view.watermark.adopted, dropped: view.watermark.dropped },
    { resyncs: 3, adopted: 2, dropped: 1 },
  )
  assert.match(view.watermark.textZh, /重读 3 次，收养 2 行，丢弃 1 行/)
  assert.match(view.watermark.textEn, /re-read 3 times, 2 rows adopted, 1 dropped/)
  // 缺席、null、坏数一律 null——审计缺一行比编一行诚实。
  assert.equal(summarizeAudit({ now: AT }).watermark, null)
  assert.equal(summarizeAudit({ now: AT, watermark: null }).watermark, null)
  assert.equal(summarizeAudit({ now: AT, watermark: { resyncs: -1, adopted: 0, dropped: 0 } }).watermark, null)
  assert.equal(summarizeAudit({ now: AT, watermark: { resyncs: 1.5, adopted: 0, dropped: 0 } }).watermark, null)
  assert.equal(summarizeAudit({ now: AT, watermark: 'ok' }).watermark, null)
})

test('renderAuditBlock：水位行有就显、没有就不显半句', () => {
  const withWater = renderAuditBlock(summarizeAudit({
    now: AT,
    watermark: { resyncs: 1, scanned: 10, adopted: 0, dropped: 0 },
  }))
  assert.match(withWater, /跨写者收敛：水位重读 1 次，收养 0 行，丢弃 0 行/)
  const withoutWater = renderAuditBlock(summarizeAudit({ now: AT }))
  assert.doesNotMatch(withoutWater, /跨写者收敛/)
})
