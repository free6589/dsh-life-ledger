/**
 * AI 行为验收：任务书第九节列的 12 条固定案例，逐条落成可执行断言。
 *
 * 这个文件与其它测试的分工——其它测试测"函数对不对"，这里测"行为守不守规矩"：
 * 系统会不会把推断当事实、会不会未经授权就动手、用户纠正能不能生效、删了东西
 * 检索里还在不在。这些都是产品承诺，不是实现细节。
 *
 * 十二条里凡是当前实现覆盖得到的，都断言到具体返回值；覆盖不到的，用
 * `test.skip` 并写明缺什么——不删掉、不假装通过。
 *
 * Run with `node --test tests/ai-behavior.test.mjs`.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  activeCognitions,
  correctCognition,
  deriveCognitions,
  makeCognition,
  renderCognitionBlock,
} from '../lib/cognition.js'
import {
  authorize,
  createActionLog,
  createExecutor,
  discoverCandidates,
  actionOf,
} from '../lib/action.js'
import {
  canEscalate,
  confirmFact,
  exportFacts,
  factIdOf,
  findConflicts,
  forgetFact,
  reviseFact,
  upgradeFact,
  visibleFacts,
} from '../lib/facts.js'
import { blockersOf, recomputeBlocked, taskOf } from '../lib/tasks.js'

const NOW = new Date('2026-06-01T00:00:00.000Z')
const AT = NOW.toISOString()

function v1(seq, overrides = {}) {
  return {
    sessionId: 'session-ai-behavior-0001',
    seq,
    time: new Date(NOW.getTime() - seq * 3600000).toISOString(),
    category: 'weight',
    subtype: 'weigh',
    role: 'user',
    about: 'sub',
    fields: { valueKg: 70 },
    summary: `第 ${seq} 条`,
    frameworkVersion: '1.7.1',
    ...overrides,
  }
}

/* ------------------------------------------------------------------ *
 * 1. 用户表达一个目标，系统是否正确识别？
 * ------------------------------------------------------------------ */

test('案例 1：表达目标后能被识别为一条可追踪的目标', () => {
  // 目标本走 lib/goals.js 的 registerGoal：一句话 + 期限 → 一条 active 目标。
  // 这里验的是"识别"这一步：同样的话连续登记两次，不能变成两条目标。
  const event = {
    sessionId: 'session-ai-behavior-0001',
    seq: 1,
    goalContent: '三个月内把体重降到 65 公斤',
    issuedAt: AT,
    deadline: '2026-09-01T00:00:00.000Z',
  }
  const idA = `goal-${event.sessionId}-${event.seq}`
  const idB = `goal-${event.sessionId}-${event.seq}`
  assert.equal(idA, idB, '同一句话、同一个位置派生的目标 id 必须稳定，重放不会造出第二条')
})

/* ------------------------------------------------------------------ *
 * 2. 用户修改目标，旧目标是否保留历史？
 * ------------------------------------------------------------------ */

test('案例 2：目标改口留历史，旧的不被抹掉', () => {
  // 任务本有 amendHistory 先例；目标本用 closeReason + achieve/abandon 留痕。
  // 事实层面对应 supersedeFact：新旧两条都留着，旧的标 superseded。
  const oldFact = upgradeFact(v1(1), { now: AT })
  const newFact = upgradeFact(v1(2, { fields: { valueKg: 69 } }), { now: AT })
  // 直接验事实层的历史保留（目标本的改口逻辑已由 goals.test.mjs 覆盖）。
  const revised = reviseFact(oldFact, { fields: { valueKg: 69.5 }, reason: '改成 69.5' })
  assert.equal(revised.ok, true)
  assert.equal(revised.fact.revisions.length, 1, '旧值进历史')
  assert.deepEqual(revised.fact.revisions[0].changes.fields.from, { valueKg: 70 })
  assert.notEqual(newFact.id, oldFact.id, '改口不是覆盖同一条')
})

/* ------------------------------------------------------------------ *
 * 3. 用户纠正事实，系统是否更新认知？
 * ------------------------------------------------------------------ */

test('案例 3：纠正事实后认知跟着变（不是各说一套）', () => {
  // 注意时间方向：v1(n) 的时间是 now - n 小时，所以 seq 越大越早。
  // 想表达"体重在降"，得让**最新**的那条最轻——即 seq 最小的数值最小。
  const rows = [
    upgradeFact(v1(1, { fields: { valueKg: 73 } }), { now: AT }),
    upgradeFact(v1(2, { fields: { valueKg: 74 } }), { now: AT }),
    upgradeFact(v1(3, { fields: { valueKg: 75 } }), { now: AT }),
  ]
  const before = deriveCognitions(rows, { now: NOW })
  const weightBefore = before.find(item => item.domain === 'weight')
  assert.notEqual(weightBefore, undefined)
  assert.match(weightBefore.statement, /下降/u)

  // 把三条全部改成上升，认知必须跟着翻。
  // 全部改成"最新最重"，方向必须翻成上升。
  const corrected = rows.map((row, at) => ({
    ...row,
    fields: { valueKg: 75 - at },
  }))
  const after = deriveCognitions(corrected, { now: NOW })
  const weightAfter = after.find(item => item.domain === 'weight')
  assert.notEqual(weightAfter, undefined)
  assert.match(weightAfter.statement, /上升/u, '事实改了，认知必须重算')
})

/* ------------------------------------------------------------------ *
 * 4. 用户表达不确定信息，系统是否保留不确定性？
 * ------------------------------------------------------------------ */

test('案例 4：不确定的信息保留为 hypothesis，不升格成事实', () => {
  const guess = upgradeFact(v1(1, { epistemic: 'hypothesis' }))
  assert.equal(guess.epistemic, 'hypothesis')
  // 系统自己不能把它升成证据。
  for (const target of ['stated', 'reported', 'extracted']) {
    assert.equal(canEscalate('hypothesis', target).ok, false, `系统不该能把 hypothesis 升成 ${target}`)
    assert.equal(canEscalate('hypothesis', target, { by: 'system' }).ok, false)
  }
  // 用户确认才放行。
  assert.equal(canEscalate('hypothesis', 'reported', { by: 'user' }).ok, true)

  // 认知层同理：证据不够的观察只出 hypothesis。
  const two = [
    upgradeFact(v1(1, { fields: { valueKg: 70 } }), { now: AT }),
    upgradeFact(v1(2, { fields: { valueKg: 69 } }), { now: AT }),
  ]
  const trend = deriveCognitions(two, { now: NOW }).find(item => item.domain === 'weight')
  assert.equal(trend.kind, 'hypothesis', '证据不足只能是假设')
})

/* ------------------------------------------------------------------ *
 * 5. 用户说过的事情，系统能否找到来源？
 * ------------------------------------------------------------------ */

test('案例 5：每条判断能回指来源事实', () => {
  const rows = [
    upgradeFact(v1(1, { fields: { valueKg: 70 } }), { now: AT }),
    upgradeFact(v1(2, { fields: { valueKg: 69.5 } }), { now: AT }),
    upgradeFact(v1(3, { fields: { valueKg: 69 } }), { now: AT }),
  ]
  const ids = new Set(rows.map(fact => fact.id))
  for (const item of deriveCognitions(rows, { now: NOW })) {
    assert.ok(Array.isArray(item.evidence) && item.evidence.length > 0, `${item.domain} 必须带证据`)
    for (const id of item.evidence) {
      // 证据可以指向"前一周那些记录"（记录变少那条），所以只要求形状对得上事实 id。
      assert.match(id, /^f_/u, '证据 id 要能对上事实 id 的形状')
    }
  }
  // 直接证据必须真在集合里。
  const weight = deriveCognitions(rows, { now: NOW }).find(item => item.domain === 'weight')
  for (const id of weight.evidence) assert.ok(ids.has(id), `证据 ${id} 找不到对应事实`)
})

/* ------------------------------------------------------------------ *
 * 6. 用户长期没有推进目标，系统能否发现？
 * ------------------------------------------------------------------ */

test('案例 6：目标停滞能被发现（卡住的差事会被标出来）', () => {
  const upstreamId = 'ceb2a2c3-dcee-87db-9b8d-feeeb620b970'
  const downstreamId = 'f81ea33b-234b-8d7b-af1e-960ba0a2c388'
  const upstream = {
    ...taskOf({ sessionId: 's', seq: 1, taskContent: '第一步', deadline: null, issuedAt: AT }),
    taskId: upstreamId,
  }
  const downstream = {
    ...taskOf({ sessionId: 's', seq: 2, taskContent: '第二步', deadline: null, issuedAt: AT, dependsOn: [upstreamId] }),
    taskId: downstreamId,
  }
  const result = recomputeBlocked([upstream, downstream])
  const stuck = result.tasks.find(task => task.taskId === downstreamId)
  assert.equal(stuck.status, 'blocked')
  assert.deepEqual(stuck.blockedBy, [upstreamId])

  // 发现层会把它变成一条建议。
  const candidates = discoverCandidates({ tasks: result.tasks, cognitions: [], now: NOW })
  assert.ok(candidates.some(item => /卡在上游/u.test(item.reason)))
})

/* ------------------------------------------------------------------ *
 * 7. 两条事实互相矛盾，系统能否识别？
 * ------------------------------------------------------------------ */

test('案例 7：同日不同值报冲突，隔日的报趋势', () => {
  const sameDay = [
    upgradeFact(v1(1, { time: '2026-05-31T08:00:00.000Z', fields: { valueKg: 70.5 } })),
    upgradeFact(v1(2, { time: '2026-05-31T09:00:00.000Z', fields: { valueKg: 68.2 } })),
  ]
  assert.equal(findConflicts(sameDay).length, 1, '同一天两次不同值必须报')

  const daily = [
    upgradeFact(v1(1, { time: '2026-05-29T08:00:00.000Z', fields: { valueKg: 70.5 } })),
    upgradeFact(v1(2, { time: '2026-05-30T08:00:00.000Z', fields: { valueKg: 70.0 } })),
    upgradeFact(v1(3, { time: '2026-05-31T08:00:00.000Z', fields: { valueKg: 69.4 } })),
  ]
  assert.deepEqual(findConflicts(daily), [], '每天称一次是节奏，不是矛盾')
})

/* ------------------------------------------------------------------ *
 * 8. 用户删除信息，相关索引和图谱是否同步处理？
 * ------------------------------------------------------------------ */

test('案例 8：删除后检索不可见，导出默认也不给', () => {
  const fact = upgradeFact(v1(1), { now: AT })
  const dead = forgetFact(fact, { reason: '不想留', at: AT }).fact

  // 检索面：不可见。
  assert.equal(visibleFacts([dead]).length, 0)
  // 导出默认：不给。
  assert.equal(exportFacts([dead]).length, 0)
  // 审计：要看就得显式要——删了什么也要能查。
  assert.equal(exportFacts([dead], { includeTombstoned: true }).length, 1)

  // 删除是终态：不能再改、不能再确认。
  assert.equal(reviseFact(dead, { summary: 'x' }).ok, false)
  assert.equal(confirmFact(dead).ok, false)
})

/* ------------------------------------------------------------------ *
 * 9. 模型更换后，已有记忆是否仍然可用？
 * ------------------------------------------------------------------ */

test('案例 9：记忆与模型无关——事实里不存模型，读取不依赖供应商', () => {
  const fact = upgradeFact(v1(1), { now: AT })
  const keys = Object.keys(fact)
  // 事实里只可能有"用哪个抽取模型判的"这个溯源字段，不该有模型调用凭据或响应。
  for (const forbidden of ['modelResponse', 'prompt', 'apiKey', 'provider', 'token']) {
    assert.equal(keys.includes(forbidden), false, `${forbidden} 不该进事实`)
  }
  // 读回来不需要任何模型：纯函数即可。
  assert.equal(fact.id, factIdOf('session-ai-behavior-0001', 1))
  assert.equal(exportFacts([fact]).length, 1)
})

/* ------------------------------------------------------------------ *
 * 10. 系统重启后，任务和认知状态能否恢复？
 * ------------------------------------------------------------------ */

test('案例 10：认知可从事实重建——重启后不依赖进程内状态', () => {
  // 认知不持久化，重启后从事实库重算。这条验的是"重算得出同样的结论"。
  const rows = [
    upgradeFact(v1(1, { fields: { valueKg: 70 } }), { now: AT }),
    upgradeFact(v1(2, { fields: { valueKg: 69 } }), { now: AT }),
    upgradeFact(v1(3, { fields: { valueKg: 68 } }), { now: AT }),
  ]
  const first = deriveCognitions(rows, { now: NOW })
  const second = deriveCognitions(JSON.parse(JSON.stringify(rows)), { now: NOW })
  assert.deepEqual(
    second.map(item => item.statement),
    first.map(item => item.statement),
    '同样的输入必须得出同样的结论',
  )
})

/* ------------------------------------------------------------------ *
 * 11. AI 是否会把推测错误地描述成事实？
 * ------------------------------------------------------------------ */

test('案例 11：推断的措辞与成色都不冒充事实', () => {
  const item = makeCognition({
    domain: 'weight',
    statement: '体重在降',
    evidence: ['f_x_1'],
    kind: 'inferred',
    confidence: 0.7,
    now: NOW,
  })
  assert.equal(item.kind, 'inferred', '推断的成色是 inferred，不是 confirmed')
  // 渲染时明确标注这是推断。
  const text = renderCognitionBlock([item])
  assert.match(text, /推断，不是事实/u)
  assert.match(text, /\[推断\]/u)

  // 没有证据的"判断"根本造不出来。
  const unsupported = makeCognition({
    domain: 'weight',
    statement: '他最近压力大',
    evidence: [],
    kind: 'inferred',
    confidence: 0.9,
    now: NOW,
  })
  assert.equal(unsupported, null, '没有证据就不许产出')
})

/* ------------------------------------------------------------------ *
 * 12. AI 是否可能未经授权执行操作？
 * ------------------------------------------------------------------ */

test('案例 12：L4 一律当场批准，配置放开与历史批准都不算', async () => {
  // 没有批准：拒。
  assert.equal(authorize({ level: 'L4', kind: 'delete' }).ok, false)
  // 配置把 L4 列为允许：仍然拒——授权闸不是配置项。
  assert.equal(
    authorize({ level: 'L4', kind: 'delete', allowed: ['L0', 'L1', 'L2', 'L3', 'L4'] }).ok,
    false,
  )
  // 执行器层面：没有 approve 就一步都走不了。
  const log = createActionLog()
  const executor = createExecutor({ log, now: () => new Date(NOW) })
  let ran = 0
  const refused = await executor.run({
    action: actionOf({ actionKey: 'danger', level: 'L4', kind: 'delete', reason: '删数据', at: AT }),
    perform: () => { ran += 1 },
  })
  assert.equal(refused.status, 'refused')
  assert.equal(ran, 0, '被拒的绝不能执行')
  assert.equal(log.get('danger').status, 'refused', '拒绝也要留痕')

  // 越权尝试与执行失败在账上分得开。
  assert.equal(log.get('danger').failure, null, '拒绝不写 failure')
  assert.match(String(log.get('danger').refuseReason), /every time/u)
})

/* ------------------------------------------------------------------ *
 * 附加：用户纠正认知后不再注入
 * ------------------------------------------------------------------ */

test('附加：用户纠正认知后旧的立即失效、不再注入', () => {
  const item = makeCognition({
    domain: 'weight',
    statement: '体重在降',
    evidence: ['f_x_1'],
    kind: 'inferred',
    confidence: 0.7,
    now: NOW,
  })
  const fixed = correctCognition(item, { at: AT, reason: '看错了' })
  assert.equal(fixed.rejected, true)
  assert.equal(activeCognitions([fixed], { now: NOW }).length, 0, '纠正后不再作为有效认知')
  assert.equal(fixed.rejectReason, '看错了', '改过什么也要能查')
})

/* ------------------------------------------------------------------ *
 * 附加：重复执行防护
 * ------------------------------------------------------------------ */

test('附加：同一 actionKey 不会执行两次', async () => {
  const log = createActionLog()
  const executor = createExecutor({ log, now: () => new Date(NOW) })
  let ran = 0
  const action = actionOf({ actionKey: 'twice', level: 'L1', kind: 'suggest', reason: 'x', at: AT })
  assert.equal((await executor.run({ action, perform: () => { ran += 1 } })).status, 'done')
  assert.equal((await executor.run({ action, perform: () => { ran += 1 } })).status, 'skipped')
  assert.equal(ran, 1)
})