import assert from 'node:assert/strict'
import test from 'node:test'

import { authorize, createActionLog, createExecutor } from '../lib/action.js'
import { DIGEST_KIND, buildDigestAction, renderDigestText } from '../lib/action-kinds.js'
import { summarizeOverview } from '../lib/overview.js'
import { actionIssue } from '../lib/action.js'

const AT = '2026-03-15T08:00:00.000Z'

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

test('digest 文本：一行计数 + 要紧事逐条', () => {
  const text = renderDigestText(overviewOf())
  assert.match(text, /在走 1/)
  assert.match(text, /到期未结 1/)
  assert.match(text, /减重/)
})

test('digest 文本：没要紧事就直说，不硬凑', () => {
  const text = renderDigestText(overviewOf({ drifts: [] }))
  assert.match(text, /没要紧事/)
})

test('digest 文本：坏输入抛，不产出半句话', () => {
  assert.throws(() => renderDigestText(null), /需要总览/)
  assert.throws(() => renderDigestText('小结'), /需要总览/)
})

test('digest 文本：题眼句放开头，空一行再摆计数', () => {
  const text = renderDigestText(overviewOf(), '在走 1 个目标，库里 12 条。')
  const lines = text.split('\n')
  assert.equal(lines[0], '在走 1 个目标，库里 12 条。')
  assert.equal(lines[1], '')
  assert.match(lines[2], /周期小结/)
})

test('digest 文本：题眼缺席就原样输出，老调用不用改', () => {
  const plain = renderDigestText(overviewOf())
  assert.equal(renderDigestText(overviewOf(), null), plain)
  assert.equal(renderDigestText(overviewOf(), ''), plain)
  assert.equal(renderDigestText(overviewOf(), '   '), plain)
  assert.equal(renderDigestText(overviewOf(), 42), plain)
})

test('digest 行动：形状合法，L3 + 可逆 + 按天去重键', () => {
  const action = buildDigestAction({ overview: overviewOf(), at: AT })
  assert.equal(actionIssue(action), null, '行动记录必须自带合法')
  assert.equal(action.level, 'L3')
  assert.equal(action.kind, DIGEST_KIND)
  assert.equal(action.payload.reversible, true)
  assert.equal(action.actionKey, 'digest-2026-03-15', '同一天同一个 key')
  assert.equal(buildDigestAction({ overview: overviewOf(), at: '2026-03-15T20:00:00.000Z' }).actionKey, action.actionKey)
})

test('digest 行动：缺总览与缺时刻都抛', () => {
  assert.throws(() => buildDigestAction({ at: AT }), /需要总览/)
  assert.throws(() => buildDigestAction({ overview: overviewOf() }), /需要时刻/)
  assert.throws(() => buildDigestAction({ overview: overviewOf(), at: '不是时间' }), /需要时刻/)
})

test('网关：登记了 digest 才放行，没登记就拒（拒了有痕，另见执行器测试）', () => {
  const action = buildDigestAction({ overview: overviewOf(), at: AT })
  const allowed = ['L0', 'L1', 'L2', 'L3']
  const pass = authorize({ level: 'L3', kind: DIGEST_KIND, reversible: true, grants: ['digest'], allowed })
  assert.equal(pass.ok, true)
  assert.match(pass.reason, /granted scope: digest/)
  const denied = authorize({ level: 'L3', kind: DIGEST_KIND, reversible: true, grants: [], allowed })
  assert.equal(denied.ok, false)
  assert.match(denied.reason, /L3 scope not granted/)
})

test('执行器端到端：登记了→ done + 文本落账；没登记→ refused 留痕', async () => {
  const fixedNow = () => new Date(AT)
  for (const [grants, status] of [[['digest'], 'done'], [[], 'refused']]) {
    const log = createActionLog()
    const executor = createExecutor({ log, allowed: ['L0', 'L1', 'L2', 'L3'], grants, now: fixedNow })
    const overview = overviewOf()
    const action = buildDigestAction({ overview, at: AT })
    const outcome = await executor.run({ action, perform: () => ({ text: renderDigestText(overview) }) })
    assert.equal(outcome.status, status)
    const entry = log.get(action.actionKey)
    if (status === 'done') {
      assert.match(String(entry.result?.text ?? ''), /周期小结/)
    } else {
      assert.match(String(entry.refuseReason ?? ''), /L3 scope not granted/)
    }
  }
})

test('同一天跑第二次：判重跳过，不算第二次', async () => {
  const log = createActionLog()
  const executor = createExecutor({ log, allowed: ['L0', 'L1', 'L2', 'L3'], grants: ['digest'], now: () => new Date(AT) })
  const overview = overviewOf()
  const first = await executor.run({
    action: buildDigestAction({ overview, at: AT }),
    perform: () => ({ text: renderDigestText(overview) }),
  })
  const second = await executor.run({
    action: buildDigestAction({ overview, at: '2026-03-15T20:00:00.000Z' }),
    perform: () => { throw new Error('不该跑第二次') },
  })
  assert.equal(first.status, 'done')
  assert.equal(second.status, 'skipped')
})
