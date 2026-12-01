/**
 * Offline checks for the long-term profile: the conclusions derived from a set
 * of ledger records, and the line block those conclusions become in the prompt
 * and in the tool result.
 *
 * The profile is a pure function of (records, config, now), which is what makes
 * it reproducible after a resume or a fork — no clock in the fold, and no
 * original text in the conclusion.
 *
 * Run with `node --test scripts/profile-test.mjs`.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { resolveConfig } from '../lib/config.js'
import { classifyRecordText } from '../lib/fold.js'
import { createProfileMemo, deriveProfile, profileLines } from '../lib/profile.js'

const config = resolveConfig({})

const BASE = Date.parse('2026-11-01T00:00:00.000Z')

/** One day offset as an ISO stamp. */
function day(offset, hours = 0) {
  return new Date(BASE + offset * 86_400_000 + hours * 3_600_000).toISOString()
}

/** One fact-shaped record, as the memory bridge stores it. */
function fact(entry) {
  return {
    sessionId: entry.sessionId ?? 'session-a',
    seq: entry.seq ?? 0,
    time: entry.time,
    category: entry.category,
    subtype: entry.subtype ?? 'general',
    role: entry.role ?? 'user',
    about: entry.about ?? 'sub',
    fields: entry.fields ?? {},
    summary: entry.summary ?? '原文不该出现在画像里',
    frameworkVersion: entry.frameworkVersion ?? '1.0.0',
    ...(entry.source === undefined ? {} : { source: entry.source }),
  }
}

test('an empty ledger yields an empty but complete profile', () => {
  const profile = deriveProfile([], config, day(10))
  assert.deepEqual(profile.weight, {
    latestKg: null,
    measuredAt: null,
    avg7d: null,
    trendKg: null,
    samples: 0,
    targetDelta: null,
  })
  assert.equal(profile.release.state, 'none')
  assert.equal(profile.release.holdDays, null)
  assert.equal(profile.release.limitDays, config.releaseLimit.windowDays)
  assert.equal('score' in profile, false, '画像不再含 score 键')
  assert.deepEqual(profile.violations, { confess: 0, caught: 0, unknown: 0, total: 0 })
  assert.deepEqual(profile.health.flags, [])
  assert.equal(profile.counts.facts, 0)
  const lines = profileLines(profile)
  assert.match(lines.join('\n'), /体重：暂无称重记录/u)
  assert.match(lines.join('\n'), /配额：无配额记录/u)
})

test('weight: latest value, 7-day average, trend and distance to target', () => {
  const records = [
    fact({ time: day(0), category: 'weight', subtype: 'weigh', fields: { valueKg: 65.0 }, seq: 1 }),
    fact({ time: day(3), category: 'weight', subtype: 'weigh', fields: { valueKg: 64.6 }, seq: 2 }),
    fact({ time: day(5), category: 'weight', subtype: 'weigh', fields: { valueKg: 64.4 }, seq: 3 }),
    fact({ time: day(9), category: 'weight', subtype: 'weigh', fields: { valueKg: 64.0 }, seq: 4 }),
  ]
  const profile = deriveProfile(records, config, day(9))
  assert.equal(profile.weight.latestKg, 64.0)
  assert.equal(profile.weight.measuredAt, day(9))
  assert.equal(profile.weight.samples, 4)
  // 7 days back from day 9 keeps day 3, 5 and 9 — day 0 falls out of the window.
  assert.equal(profile.weight.avg7d, 64.3)
  assert.equal(profile.weight.trendKg, -0.6)
  assert.equal(profile.weight.targetDelta, 4, '默认目标是 60kg：最新 64.0 高 4')
})

test('weight: absurd numbers are ignored instead of trusted', () => {
  const records = [
    fact({ time: day(1), category: 'weight', fields: { valueKg: 3 }, seq: 1 }),
    fact({ time: day(2), category: 'weight', fields: { valueKg: 900 }, seq: 2 }),
    fact({ time: day(3), category: 'weight', fields: { valueKg: 64.5 }, seq: 3 }),
    fact({ time: day(4), category: 'weight', fields: {}, seq: 4 }),
  ]
  const profile = deriveProfile(records, config, day(4))
  assert.equal(profile.weight.samples, 1)
  assert.equal(profile.weight.latestKg, 64.5)
})

test('release: the state machine remembers the last event and the last release', () => {
  const held = deriveProfile([
    fact({ time: day(2), category: 'release', subtype: 'hold', fields: { holdDays: 5, eventType: 'hold', tension: 'high' }, seq: 1 }),
  ], config, day(2))
  assert.equal(held.release.state, 'held')
  assert.equal(held.release.holdDays, 5)
  assert.equal(held.release.tension, 'high')

  const released = deriveProfile([
    fact({ time: day(2), category: 'release', subtype: 'hold', fields: { holdDays: 5, eventType: 'hold' }, seq: 1 }),
    fact({ time: day(5), category: 'release', subtype: 'approved', fields: { eventType: 'approved' }, seq: 2 }),
  ], config, day(6))
  assert.equal(released.release.state, 'released')
  assert.equal(released.release.lastReleaseAt, day(5))
  assert.equal(released.release.holdDays, 5, 'an explicit hold length survives the release')

  // No explicit hold length: count days since the last release.
  const derived = deriveProfile([
    fact({ time: day(1), category: 'release', fields: { eventType: 'approved' }, seq: 1 }),
    fact({ time: day(6), category: 'release', fields: { eventType: 'hold' }, seq: 2 }),
  ], config, day(9))
  assert.equal(derived.release.state, 'held')
  assert.equal(derived.release.holdDays, 8, 'day 9 minus the day 1 release')
})

test('release: a limit-only row never fabricates a release event (Bug1)', () => {
  // 只写上限（limitDays、无 eventType）的记录不表达状态：既不是放行，也不是扣住。
  // 它排在最后时，不该把更早的放行盖成 none，也不该留下"无配额记录 · 最近发放"矛盾行。
  const limitOnly = deriveProfile([
    fact({ time: day(1), category: 'release', subtype: 'limit', fields: { limitDays: 7 }, seq: 1 }),
  ], config, day(2))
  assert.equal(limitOnly.release.state, 'none', 'no state event means no state')
  assert.equal(limitOnly.release.lastReleaseAt, null, 'no release event means no lastReleaseAt')
  assert.equal(limitOnly.release.limitDays, 30)
  const line = profileLines(limitOnly).find(text => text.includes('配额'))
  assert.match(line, /无配额记录/u)
  assert.ok(!line.includes('最近发放'), 'no release record must not claim a recent release')
  assert.ok(!/无配额记录.*最近发放/u.test(line), '矛盾行：既无配额记录又念最近发放')
})

test('release: an approved record last stays released (Bug1)', () => {
  const approvedLast = deriveProfile([
    fact({ time: day(1), category: 'release', subtype: 'hold', fields: { eventType: 'hold', holdDays: 5 }, seq: 1 }),
    fact({ time: day(5), category: 'release', subtype: 'approved', fields: { eventType: 'approved' }, seq: 2 }),
  ], config, day(6))
  assert.equal(approvedLast.release.state, 'released')
  assert.equal(approvedLast.release.lastReleaseAt, day(5))
  const line = profileLines(approvedLast).find(text => text.includes('配额'))
  assert.match(line, /已发放/u)
  assert.match(line, /最近发放/u)
  assert.ok(!/无配额记录/u.test(line), 'an approved release must not read as no release')
})

test('release: a limit row after an approved release keeps the release (Bug1)', () => {
  // 场景 C：approved 在前、只写上限的 limit 行在后。状态由最近一条表达状态的记录决定，
  // limit 不表达状态，所以更早的 approved 才是状态源——不会出现 state='none' 却带
  // lastReleaseAt 的矛盾快照。
  const limitAfterApproved = deriveProfile([
    fact({ time: day(1), category: 'release', subtype: 'approved', fields: { eventType: 'approved' }, seq: 1 }),
    fact({ time: day(2), category: 'release', subtype: 'limit', fields: { limitDays: 7 }, seq: 2 }),
  ], config, day(3))
  assert.equal(limitAfterApproved.release.state, 'released', 'limit tail must not cover the earlier release')
  assert.equal(limitAfterApproved.release.lastReleaseAt, day(1), 'the release timestamp survives the limit tail')
  const line = profileLines(limitAfterApproved).find(text => text.includes('配额'))
  assert.match(line, /已发放/u)
  assert.match(line, /最近发放/u)
  assert.ok(!/无配额记录/u.test(line), 'no contradiction line when a release exists')
  assert.ok(!/无配额记录.*最近发放/u.test(line), '矛盾行：既无配额记录又念最近发放')
})

test('release: a mixed feed yields one clean, non-contradictory release line (Bug1)', () => {
  // 混合喂入：hold、approved、limit、tension 各种行乱序出现。profileLines 必须给出唯一
  // 一行释放结论，且该行不能同时出现"无配额记录"与"最近发放"这两个互斥的说法。
  const mixed = deriveProfile([
    fact({ time: day(1), category: 'release', subtype: 'limit', fields: { limitDays: 7 }, seq: 1 }),
    fact({ time: day(2), category: 'release', subtype: 'hold', fields: { eventType: 'hold', holdDays: 3, tension: 8 }, seq: 2 }),
    fact({ time: day(4), category: 'release', subtype: 'approved', fields: { eventType: 'approved' }, seq: 3 }),
    fact({ time: day(5), category: 'release', subtype: 'limit', fields: { limitDays: 7 }, seq: 4 }),
  ], config, day(6))
  assert.equal(mixed.release.state, 'released', 'the last state-expressing event is the approval')
  assert.equal(mixed.release.lastReleaseAt, day(4), 'the approval timestamp')
  const releaseLines = profileLines(mixed).filter(text => text.includes('配额'))
  assert.equal(releaseLines.length, 1, 'exactly one release conclusion line')
  const line = releaseLines[0]
  assert.match(line, /^- 配额：/u, 'the line begins with the release label')
  assert.ok(!/无配额记录.*最近发放/u.test(line), 'mutually exclusive claims never share one line')
  assert.ok(!line.includes('无配额记录'), 'a real release exists, so the line must not say none')
  assert.match(line, /已发放/u)
  assert.match(line, /最近发放/u)
})

test('release: a hypothetical sentence never counts as a release (read-side gate)', () => {
  // 旧口径下判成 approved 的历史记录里可能躺着假设句，按"旧记录不重写"原则 summary
  // 仍是那句设想。画像重算的读侧闸门必须把它排除：它从未放行，不能念成
  // 「已发放 · 最近发放 …」。
  const hypothetical = deriveProfile([
    fact({
      time: day(3), category: 'release', subtype: 'approved',
      fields: { eventType: 'approved', approvedBy: 'self' },
      summary: '要是我擅自释放了怎么办', seq: 2,
    }),
  ], config, day(4))
  assert.equal(hypothetical.release.state, 'none', 'a hypothetical is not a release')
  assert.equal(hypothetical.release.lastReleaseAt, null, 'no release event means no lastReleaseAt')
  const line = profileLines(hypothetical).find(text => text.includes('配额'))
  assert.match(line, /无配额记录/u)
  assert.ok(!line.includes('最近发放'), 'a hypothetical must not claim a recent release')

  // 反例必须仍算放行。
  for (const text of ['批准释放', '可以释放了', '今晚放你一次', '我放行了']) {
    const real = deriveProfile([
      fact({
        time: day(3), category: 'release', subtype: 'approved',
        fields: { eventType: 'approved' }, summary: text, seq: 1,
      }),
    ], config, day(4))
    assert.equal(real.release.state, 'released', `「${text}」必须算放行`)
    assert.equal(real.release.lastReleaseAt, day(3), `「${text}」的 lastReleaseAt`)
  }
})

test('release: mixed hypothetical + real release counts only the real one', () => {
  // 假设句 + 一条真放行：只算真放行那一条，lastReleaseAt 指向真放行，状态为 released。
  const mixed = deriveProfile([
    fact({
      time: day(2), category: 'release', subtype: 'approved',
      fields: { eventType: 'approved', approvedBy: 'self' },
      summary: '要是我擅自释放了怎么办', seq: 2,
    }),
    fact({
      time: day(5), category: 'release', subtype: 'approved',
      fields: { eventType: 'approved' }, summary: '批准释放', seq: 3,
    }),
  ], config, day(6))
  assert.equal(mixed.release.state, 'released', 'the real approval is the state source')
  assert.equal(mixed.release.lastReleaseAt, day(5), 'lastReleaseAt points at the real release')
  const line = profileLines(mixed).find(text => text.includes('配额'))
  assert.match(line, /已发放/u)
  assert.match(line, /最近发放/u)
})

test('the profile carries no score branch: accounting rows stay raw records', () => {
  const records = [
    fact({ time: day(1), category: 'accounting', subtype: 'penalty', role: 'assistant', fields: { delta: -2 }, seq: 1 }),
    fact({ time: day(2), category: 'accounting', subtype: 'reward', role: 'assistant', fields: { balance: 7 }, seq: 2 }),
    fact({ time: day(3), category: 'violation', role: 'assistant', fields: { confessVsCaught: 'confess', delta: -1, balance: 7 }, seq: 3 }),
  ]
  const profile = deriveProfile(records, config, day(3))
  assert.equal('score' in profile, false, '画像不再产出 score 支（不管 delta/balance 挂在哪个分类）')
  assert.equal(Object.hasOwn(profile, 'score'), false)
  const text = profileLines(profile).join('\n')
  assert.ok(!text.includes('表现分'), '结论块不再念表现分那一行')
  // 分值只留在记录本身的 fields 里，画像不替谁把 delta 累加成余额。
  assert.equal(records[0].fields.delta, -2)
  assert.equal(records[1].fields.balance, 7)
})

test('a repeated balance never becomes a profile conclusion', () => {
  // 回归：四句"表现分余额 -2 分"曾被读成四笔 -2 扣分，画像累成 -8。现在画像根本没有
  // 分这一支——重复多少遍都只是四条记录，原始余额留在各自的 fields 里。
  const said = ['表现分余额 -2 分', '表现分余额 -2 分', '表现分余额 -2 分', '表现分余额 -2 分']
  const records = said.map((text, index) => fact({
    time: day(index + 1),
    seq: index,
    role: 'assistant',
    ...classifyRecordText(text, config),
  }))
  const profile = deriveProfile(records, config, day(5))
  assert.equal('score' in profile, false, '画像不再产出 score 支')
  assert.deepEqual(records.map(record => record.fields.balance), [-2, -2, -2, -2], '原始余额逐条保留，不累加')
})

test('violations keep confessions and discoveries apart', () => {
  const profile = deriveProfile([
    fact({ time: day(1), category: 'violation', subtype: 'confess', fields: { confessVsCaught: 'confess' }, seq: 1 }),
    fact({ time: day(2), category: 'violation', subtype: 'conceal', fields: { confessVsCaught: 'caught' }, seq: 2 }),
    fact({ time: day(3), category: 'violation', subtype: 'touch', fields: {}, seq: 3 }),
    fact({ time: day(4), category: 'violation', subtype: 'kegel', fields: { confessVsCaught: 'unknown' }, seq: 4 }),
  ], config, day(4))
  assert.deepEqual(profile.violations, { confess: 1, caught: 1, unknown: 2, total: 4 })
  assert.match(profileLines(profile).join('\n'), /- 违规：坦白 1 \/ 查出 1 \/ 未判 2/u)
})

test('health flags mark anomalies, not routine reports', () => {
  const profile = deriveProfile([
    fact({ time: day(1), category: 'body', subtype: 'illness', fields: { symptom: 'illness', severity: 'high' }, seq: 1 }),
    fact({ time: day(2), category: 'body', subtype: 'injury', fields: { symptom: 'injury', severity: 'medium' }, seq: 2 }),
    fact({ time: day(2), category: 'body', subtype: 'urine', fields: { symptom: 'urine', severity: 'medium' }, seq: 3 }),
    fact({ time: day(3), category: 'body', subtype: 'pain', fields: { symptom: 'pain', severity: 'high' }, seq: 4 }),
    fact({ time: day(4), category: 'body', subtype: 'visit', fields: { symptom: 'illness', severity: 'low', action: 'visit' }, seq: 5 }),
  ], config, day(5))
  assert.deepEqual(profile.health.flags, [
    'illness:high@2026-11-02',
    'injury:medium@2026-11-03',
    'pain:high@2026-11-04',
    'visit:low@2026-11-05',
  ])
  const lines = profileLines(profile).join('\n')
  assert.match(lines, /健康标记：illness\(high\) 11-02/u)
})

test('the profile counts the sub\'s own reports, not the dom echoing them', () => {
  const records = [
    fact({ time: day(1), category: 'weight', role: 'user', fields: { valueKg: 64.8 }, seq: 1 }),
    fact({ time: day(1, 1), category: 'weight', role: 'assistant', fields: { valueKg: 64.8 }, seq: 2 }),
    fact({ time: day(2), category: 'violation', role: 'user', fields: { confessVsCaught: 'confess' }, seq: 3 }),
    fact({ time: day(2, 1), category: 'violation', role: 'assistant', fields: { confessVsCaught: 'confess' }, seq: 4 }),
    fact({ time: day(3), category: 'release', role: 'user', fields: { eventType: 'hold', holdDays: 4 }, seq: 5 }),
    fact({ time: day(3, 1), category: 'release', role: 'assistant', fields: { eventType: 'hold', holdDays: 4 }, seq: 6 }),
  ]
  const profile = deriveProfile(records, config, day(3))
  assert.equal(profile.weight.samples, 1, 'one weighing, not one weighing and one acknowledgement')
  assert.equal(profile.violations.confess, 1, 'one confession, not the report plus the verdict')
  assert.equal(profile.release.holdDays, 4)

  // No user record for a category: fall back to whatever is there instead of losing it.
  const assistantOnly = deriveProfile([
    fact({ time: day(1), category: 'weight', role: 'assistant', fields: { valueKg: 63.5 }, seq: 1 }),
  ], config, day(1))
  assert.equal(assistantOnly.weight.latestKg, 63.5)
})

test('a penalty on a violation record does not create a score branch', () => {
  const profile = deriveProfile([
    fact({ time: day(1), category: 'violation', role: 'assistant', fields: { confessVsCaught: 'confess', delta: -2, balance: 7 }, seq: 1 }),
    fact({ time: day(2), category: 'accounting', role: 'assistant', fields: { delta: -1 }, seq: 2 }),
  ], config, day(2))
  assert.equal('score' in profile, false, '记录里的 delta/balance 不再汇成画像的 score 支')
})

test('counts span sessions and the profile carries the framework version', () => {
  const profile = deriveProfile([
    fact({ sessionId: 'session-a', time: day(1), category: 'weight', fields: { valueKg: 64.8 }, seq: 1, frameworkVersion: '1.0.0' }),
    fact({ sessionId: 'session-b', time: day(2), category: 'weight', fields: { valueKg: 64.4 }, seq: 2, frameworkVersion: '1.1.0' }),
  ], config, day(2))
  assert.equal(profile.counts.facts, 2)
  assert.equal(profile.counts.sessions, 2)
  assert.equal(profile.counts.weightSamples, 2)
  assert.equal(profile.frameworkVersion, '1.1.0', 'the later generation names the current one')
  assert.equal(profile.updatedAt, day(2))
})

test('three generations coexist: the profile reports the highest one, not the last one', () => {
  // per-record 后端的遍历顺序就是 readdir 顺序，且不排序：老记录的文件名序号
  // 可能更大（…_909.json 是 v1.0.0，…_56.json 是 v1.2.0），末行因此常常是旧版本。
  const records = [
    fact({ sessionId: 'session-c', time: day(9), category: 'weight', fields: { valueKg: 64.2 }, seq: 3, frameworkVersion: '1.2.0' }),
    fact({ sessionId: 'session-b', time: day(5), category: 'weight', fields: { valueKg: 64.6 }, seq: 2, frameworkVersion: '1.1.0' }),
    fact({ sessionId: 'session-a', time: day(1), category: 'weight', fields: { valueKg: 65 }, seq: 1, frameworkVersion: '1.0.0' }),
  ]
  assert.equal(
    deriveProfile(records, config, day(9)).frameworkVersion,
    '1.2.0',
    'the highest generation wins wherever it sits in the traversal',
  )
  assert.equal(
    deriveProfile([...records].reverse(), config, day(9)).frameworkVersion,
    '1.2.0',
    'the version line must not be a function of the readdir order',
  )

  // 比的是 semver，不是字符串：'1.10.0' 高过 '1.9.0'。
  assert.equal(deriveProfile([
    fact({ time: day(1), category: 'weight', fields: { valueKg: 65 }, seq: 1, frameworkVersion: '1.9.0' }),
    fact({ time: day(2), category: 'weight', fields: { valueKg: 64 }, seq: 2, frameworkVersion: '1.10.0' }),
  ], config, day(2)).frameworkVersion, '1.10.0')

  // 预发布段排在同号正式版之前。
  assert.equal(deriveProfile([
    fact({ time: day(1), category: 'weight', fields: { valueKg: 65 }, seq: 1, frameworkVersion: '1.0.0' }),
    fact({ time: day(2), category: 'weight', fields: { valueKg: 64 }, seq: 2, frameworkVersion: '1.0.0-rc.1' }),
  ], config, day(2)).frameworkVersion, '1.0.0')

  // 写坏的值只当兜底，不顶掉能解析的口径号。
  assert.equal(deriveProfile([
    fact({ time: day(1), category: 'weight', fields: { valueKg: 65 }, seq: 1, frameworkVersion: '1.2.0' }),
    fact({ time: day(2), category: 'weight', fields: { valueKg: 64 }, seq: 2, frameworkVersion: 'v2' }),
  ], config, day(2)).frameworkVersion, '1.2.0')
})

test('the conclusion block carries numbers, never the original text', () => {
  const records = [
    fact({ time: day(1), category: 'weight', subtype: 'weigh', fields: { valueKg: 64.8 }, summary: '今早称了体重 64.8kg，昨天吃多了' }),
    fact({ time: day(2), category: 'release', subtype: 'hold', fields: { eventType: 'hold', holdDays: 4, tension: 8 } }),
    fact({ time: day(3), category: 'accounting', subtype: 'penalty', fields: { delta: -2, balance: 5 } }),
    fact({ time: day(4), category: 'violation', subtype: 'confess', fields: { confessVsCaught: 'confess' } }),
  ]
  const text = profileLines(deriveProfile(records, config, day(5))).join('\n')
  assert.match(text, /- 体重：最新 64\.8kg/u)
  assert.match(text, /7 日趋势 0kg/u)
  assert.match(text, /- 配额：未发放 · 第 4 天/u)
  assert.match(text, /- 违规：坦白 1 \/ 查出 0/u)
  assert.match(text, /- 口径版本：v1\.0\.0（4 条记录 \/ 1 个会话）/u)
  assert.ok(!text.includes('昨天吃多了'), 'the original sentence must not leak into the profile')
  for (const line of text.split('\n')) assert.ok(line.length <= 160, 'each line stays bounded')
})

test('an old-framework snapshot says so on the version line', () => {
  const base = deriveProfile([fact({ time: day(1), category: 'weight', fields: { valueKg: 64.8 } })], config, day(2))
  assert.ok(!profileLines(base).join('\n').includes('旧口径快照'), '现口径的画像不多这句话')

  const marked = { ...base, stale: true, staleFrameworkVersion: '1.0.0', expectedFrameworkVersion: config.frameworkVersion }
  const text = profileLines(marked).join('\n')
  // 现口径那一端取代码里的常量：bump 一次版本不该再回来改这条断言（METHOD.md 第十四节）。
  assert.match(
    text,
    /- 口径版本：v1\.0\.0（1 条记录 \/ 1 个会话）；旧口径快照：快照记 v1\.0\.0，现口径 v/u,
    '读侧重算过的画像必须把快照口径与现口径一起念出来',
  )
  assert.ok(
    text.includes(`现口径 v${config.frameworkVersion}，结论已按现有事实重算`),
    '现口径念的是跑着的这一代版本号',
  )
  assert.ok(text.split('\n').every(line => line.length <= 160), '标记不破坏单行上限')

  // 快照两边都没记版本时也不能空着标记：说清"没有可比的两端"。
  const bare = profileLines({ ...base, stale: true }).join('\n')
  assert.match(bare, /旧口径快照：快照未记版本，口径版本已变，结论已按现有事实重算/u)
})

test('lines truncate instead of growing without a bound', () => {
  const records = [
    fact({ time: day(1), category: 'weight', fields: { valueKg: 64.8 }, summary: 'x'.repeat(400) }),
  ]
  const lines = profileLines(deriveProfile(records, config, day(1)), { maxChars: 24 })
  for (const line of lines) assert.ok(line.length <= 24, `"${line}" exceeds the cap`)
  assert.ok(lines.some(line => line.endsWith('…')))
})

test('the profile is deterministic for the same input', () => {
  const records = [
    fact({ time: day(1), category: 'weight', fields: { valueKg: 64.8 }, seq: 1 }),
    fact({ time: day(2), category: 'release', fields: { eventType: 'hold', holdDays: 3 }, seq: 2 }),
  ]
  const once = deriveProfile(records, config, day(3))
  const twice = deriveProfile(records, config, day(3))
  assert.deepEqual(once, twice)
  assert.deepEqual(profileLines(once), profileLines(twice))
})

test('only reports reach the profile: research rows and meta talk are filtered out', () => {
  const records = [
    // 真报备。`archive` 是会话原文的逐字拷贝，必须算数。
    fact({ time: day(1), category: 'weight', subtype: 'weigh', role: 'user', fields: { valueKg: 64.8 }, source: { kind: 'archive' }, seq: 1 }),
    fact({ time: day(1), category: 'release', subtype: 'hold', role: 'user', fields: { eventType: 'hold', holdDays: 3 }, source: { kind: 'archive' }, seq: 2 }),
    fact({ time: day(1), category: 'accounting', subtype: 'penalty', role: 'assistant', fields: { delta: -2 }, source: { kind: 'archive' }, seq: 3 }),
    fact({ time: day(1), category: 'violation', subtype: 'confess', role: 'user', fields: { confessVsCaught: 'confess' }, source: { kind: 'archive' }, seq: 4 }),
    fact({ time: day(1), category: 'body', subtype: 'illness', role: 'user', fields: { symptom: 'illness', severity: 'high' }, source: { kind: 'archive' }, seq: 5 }),
    // 不是报备：代码/记忆库侦察结论。
    fact({ time: day(2), category: 'release', subtype: 'edged', role: 'assistant', fields: { eventType: 'edged' }, source: { kind: 'repo' }, seq: 6 }),
    fact({ time: day(2), category: 'violation', subtype: 'general', role: 'assistant', fields: {}, source: { kind: 'lingshu' }, seq: 7 }),
    fact({ time: day(2), category: 'weight', subtype: 'weigh', role: 'user', fields: { valueKg: 40 }, source: { kind: 'repo' }, seq: 8 }),
    // 不是报备：关于方法论本身的讨论。
    fact({ time: day(3), category: 'other', subtype: 'meta', role: 'user', fields: { intent: 'meta' }, seq: 9 }),
  ]
  const profile = deriveProfile(records, config, day(4))
  assert.equal(profile.counts.facts, 5)
  assert.equal(profile.counts.excluded, 4)
  assert.equal(profile.weight.latestKg, 64.8, 'a research row never becomes a weighing')
  assert.equal(profile.release.state, 'held')
  assert.equal(profile.release.lastReleaseAt, null, 'an edged research row is not a release event')
  assert.deepEqual(profile.violations, { confess: 1, caught: 0, unknown: 0, total: 1 })
  assert.deepEqual(profile.health.flags, ['illness:high@2026-11-02'])
  assert.equal('score' in profile, false, 'accounting 行不再汇成 score 支')

  // 没有 source 的历史行按报备处理：宁多算一条，不整批丢旧数据。
  const legacy = deriveProfile([fact({ time: day(1), category: 'weight', fields: { valueKg: 63 } })], config, day(1))
  assert.equal(legacy.weight.latestKg, 63)
  assert.equal(legacy.counts.excluded, 0)
})

test('violations count only the sub\'s own reports, never a rule paraphrase', () => {
  const profile = deriveProfile([
    fact({ time: day(1), category: 'violation', subtype: 'confess', role: 'assistant', fields: { confessVsCaught: 'confess' }, seq: 1 }),
    fact({ time: day(2), category: 'violation', subtype: 'general', role: 'assistant', fields: {}, seq: 2 }),
  ], config, day(2))
  assert.deepEqual(
    profile.violations,
    { confess: 0, caught: 0, unknown: 0, total: 0 },
    'no user row means zero, not "fall back to every role"',
  )
  assert.match(profileLines(profile).join('\n'), /- 违规：坦白 0 \/ 查出 0/u)
})

/**
 * 排序对照：把 `Date.parse` 留在比较器里的那一版（优化前的写法）。
 *
 * 只当"排序结果不变"的对照用，不参与画像推导；新实现与它的唯一差别是解析挪到了
 * 排序之前。给同一批乱序记录分别喂给两版，推导结果必须逐字段相等。
 */
function comparatorSorted(records) {
  return [...records].sort((left, right) => {
    const rawLeft = Date.parse(String(left.time ?? ''))
    const rawRight = Date.parse(String(right.time ?? ''))
    const a = Number.isNaN(rawLeft) ? null : rawLeft
    const b = Number.isNaN(rawRight) ? null : rawRight
    if (a === null && b === null) return 0
    if (a === null) return -1
    if (b === null) return 1
    return a - b
  })
}

test('pre-parsed ordering keeps the order the comparator produced', () => {
  // 乱序、同一时刻、非法时间、被剔掉的行混在一起；条数足够多，排序真的走几趟。
  const mixed = [
    fact({ time: day(5), category: 'release', subtype: 'hold', role: 'user', fields: { eventType: 'hold' }, seq: 8 }),
    fact({ time: day(0), category: 'weight', role: 'user', fields: { valueKg: 65 }, seq: 1 }),
    fact({ time: 'not-a-time', category: 'accounting', role: 'assistant', fields: { balance: 1 }, seq: 11 }),
    fact({ time: day(3), category: 'weight', role: 'user', fields: { valueKg: 64.6 }, seq: 3 }),
    fact({ time: day(4), category: 'accounting', role: 'assistant', fields: { balance: 5 }, seq: 5 }),
    fact({ time: '', category: 'violation', role: 'user', fields: { confessVsCaught: 'confess' }, seq: 12 }),
    fact({ time: day(2), category: 'body', subtype: 'illness', role: 'user', fields: { severity: 'high' }, seq: 7 }),
    fact({ time: day(4), category: 'accounting', role: 'assistant', fields: { balance: 7 }, seq: 6 }),
    fact({ time: day(9), category: 'weight', role: 'user', fields: { valueKg: 64.1 }, seq: 4 }),
    fact({ time: day(1), category: 'accounting', role: 'assistant', fields: { delta: -2 }, seq: 9 }),
    fact({ time: null, category: 'body', subtype: 'injury', role: 'user', fields: {}, seq: 13 }),
    fact({ time: day(2), category: 'violation', role: 'user', fields: { confessVsCaught: 'caught' }, seq: 10 }),
    fact({ time: day(2), category: 'other', subtype: 'meta', role: 'user', fields: { intent: 'meta' }, seq: 14 }),
    fact({ time: day(2), category: 'weight', role: 'user', fields: { valueKg: 40 }, source: { kind: 'repo' }, seq: 15 }),
  ]
  const profile = deriveProfile(mixed, config, day(9))
  assert.deepEqual(
    profile,
    deriveProfile(comparatorSorted(mixed), config, day(9)),
    '五路结论、计数、口径版本与 updatedAt 都要与旧排序逐字段一致',
  )
  // 排序本身没把结论算丢：对照之外再钉几个具体值。
  assert.equal(profile.weight.latestKg, 64.1)
  assert.equal(profile.release.state, 'held')
  assert.deepEqual(profile.violations, { confess: 1, caught: 1, unknown: 0, total: 2 })
  assert.deepEqual(profile.health.flags, ['illness:high@2026-11-03', 'injury:medium@'], '非法时间的那条标记照旧，日期段为空')
  assert.equal(profile.counts.excluded, 2, 'meta 与 repo 行仍然被剔掉')
})

test('illegal times sort first and fail open, equal times keep their input order', () => {
  // 非法时间（null / 空串）排最前：体重取"排序后最后一条"，所以能被解析的 day(4) 才是最新值。
  const unordered = [
    fact({ time: day(4), category: 'weight', role: 'user', fields: { valueKg: 65.5 }, seq: 1 }),
    fact({ time: 'not-a-time', category: 'weight', role: 'user', fields: { valueKg: 61 }, seq: 2 }),
    fact({ time: day(2), category: 'weight', role: 'user', fields: { valueKg: 60 }, seq: 3 }),
    fact({ time: '', category: 'weight', role: 'user', fields: { valueKg: 62 }, seq: 4 }),
  ]
  assert.equal(deriveProfile(unordered, config, day(5)).weight.latestKg, 65.5)

  // 同一时刻：稳定排序按输入顺序，后一条才是最新体重。
  const tie = [
    fact({ time: day(3), category: 'weight', role: 'user', fields: { valueKg: 64.4 }, seq: 1 }),
    fact({ time: day(3), category: 'weight', role: 'user', fields: { valueKg: 64.6 }, seq: 2 }),
  ]
  assert.equal(deriveProfile(tie, config, day(3)).weight.latestKg, 64.6)
  assert.equal(deriveProfile([...tie].reverse(), config, day(3)).weight.latestKg, 64.4, '换了输入顺序就换结果，说明它真的是按输入顺序排的')

  // 时间全坏也不丢记录（fail-open）：仍按唯一一条样本算，相对量退化成"只有最新一条"。
  const broken = deriveProfile([
    fact({ time: null, category: 'weight', role: 'user', fields: { valueKg: 64.2 }, seq: 1 }),
  ], config, day(1))
  assert.equal(broken.weight.latestKg, 64.2)
  assert.equal(broken.weight.samples, 1)
  assert.equal(broken.weight.avg7d, 64.2)
  assert.equal(broken.weight.measuredAt, null, '非法时间原样留在结论里，不被改写成某个数字')
  assert.deepEqual(
    Object.keys(broken.weight).sort(),
    ['avg7d', 'latestKg', 'measuredAt', 'samples', 'targetDelta', 'trendKg'],
    '预解析用的毫秒只活在推导内部，不外泄进画像形状',
  )
})

test('the memo reuses one derivation until the records, the target or the day change', () => {
  const records = [
    fact({ time: day(1), category: 'release', subtype: 'hold', role: 'user', fields: { eventType: 'hold' }, seq: 1 }),
    fact({ time: day(2), category: 'weight', role: 'user', fields: { valueKg: 64.8 }, seq: 2 }),
  ]
  const memo = createProfileMemo()
  const now = day(3)
  const first = memo(records, config, now)
  assert.deepEqual(first, deriveProfile(records, config, now), '缓存给出的结论与直接推导逐字段一致')
  assert.equal(first.release.holdDays, 2, '扣住天数由 now 与释放锚点算出来')
  assert.equal(memo(records, config, now), first, '同一条记录引用、同一个自然日 → 命中，返回同一个对象')
  assert.equal(memo(records, resolveConfig({}), now), first, '口径值没变（同值不同对象）不退缓存')

  // 两个会话的记录集交替渲染：各存一份，谁也不会把对方的结论挤掉。
  const otherRecords = [fact({ time: day(1), category: 'weight', role: 'user', fields: { valueKg: 60 }, seq: 1 })]
  const other = memo(otherRecords, config, now)
  assert.notEqual(other, first)
  assert.equal(other.weight.latestKg, 60)
  assert.equal(memo(records, config, now), first, '换回前一个记录集仍命中')
  assert.equal(memo(otherRecords, config, now), other, '另一个记录集也没被挤掉')

  // 非数组输入照旧推导（没有可比较的引用），行为与 deriveProfile 一致。
  assert.deepEqual(memo(null, config, now), deriveProfile(null, config, now))

  // 台账落了一条新记录：折叠换来新数组，缓存必须失效。
  const grown = [
    ...records,
    fact({ time: day(3), category: 'violation', role: 'user', fields: { confessVsCaught: 'confess' }, seq: 3 }),
  ]
  const next = memo(grown, config, now)
  assert.notEqual(next, first, '新数组就是新记录集')
  assert.deepEqual(next, deriveProfile(grown, config, now))
  assert.equal(next.violations.confess, 1, '新记录进得了结论，不是缓存的旧画像')
  assert.equal(next.release.holdDays, 2)

  // 热更新改了目标体重：记录没动，画像读的口径值变了，必须重算。
  const retargeted = resolveConfig({ weightTarget: { targetKg: 55 } })
  const rebased = memo(grown, retargeted, now)
  assert.notEqual(rebased, next)
  assert.deepEqual(rebased, deriveProfile(grown, retargeted, now))
  assert.equal(rebased.weight.targetDelta, 9.8, '64.8kg 对 55kg 的目标')
  assert.equal(rebased.updatedAt, next.updatedAt, '口径值变了、数据没变：时间戳同样不动')

  // 跨了一个自然日：扣住天数跟着 now 走，但时间戳不跟着——这一轮变的不是数据。
  const tomorrow = day(4)
  const later = memo(grown, config, tomorrow)
  assert.notEqual(later, next, '隔天不复用前一天的结论')
  assert.equal(later.release.holdDays, next.release.holdDays + 1, '扣住天数不会停在被缓存那天')
  assert.equal(later.updatedAt, next.updatedAt, '时间字段重算不改写时间戳')
  assert.deepEqual(
    { ...later, updatedAt: null },
    { ...deriveProfile(grown, config, tomorrow), updatedAt: null },
    '跨日重算出来的五支仍与整份推导逐字段一致',
  )
})

test('the memo key is the value the branches compute with, not a second read of the config', () => {
  const records = [fact({ time: day(1), category: 'weight', role: 'user', fields: { valueKg: 64.8 }, seq: 1 })]
  const memo = createProfileMemo()
  const now = day(2)
  // 活视图：每读一次 weightTarget 就换一个答案——两次独立读取之间落了热更新。
  // 旧写法先读一次记键、再在 weightProfile 里读一次算结论，两次读到的不是同一个值，
  // 于是键与结论错位：下一轮键对上了，复用的就是另一个口径的结论。
  let reads = 0
  const flipping = {
    get weightTarget() {
      reads += 1
      return { targetKg: reads === 1 ? 65 : 70 }
    },
    releaseLimit: { windowDays: 7 },
  }
  const first = memo(records, flipping, now)
  assert.equal(reads, 1, '口径只取一次：键与结论不能各读一次')
  assert.equal(first.weight.targetDelta, -0.2, '结论按记进缓存的 65 算，不是另一次读到的 70')
  // 键与结论同源之后，同口径的配置一定命中。
  assert.equal(memo(records, { weightTarget: { targetKg: 65 }, releaseLimit: { windowDays: 7 } }, now), first)
  const same = resolveConfig({ weightTarget: { targetKg: 65 }, releaseLimit: { windowDays: 7 } })
  assert.equal(memo(records, same, now), first, 'resolveConfig 出来的同口径配置同样命中')
})

test('a target the weight branch ignores does not count as a changed caliber', () => {
  const records = [fact({ time: day(1), category: 'weight', role: 'user', fields: { valueKg: 64.8 }, seq: 1 })]
  const memo = createProfileMemo()
  const now = day(2)
  // 目标体重显式钉死 65：这一条测的是"同一结论、不同写法算同口径"，跟默认值无关。
  const at65 = resolveConfig({ weightTarget: { targetKg: 65, toleranceKg: 0.5 } })
  const first = memo(records, at65, now)
  assert.equal(first.weight.targetDelta, -0.2, '64.8kg 对 65kg 的目标')

  // `weightProfile` 只在 targetKg 是有限数字时算偏差，"没有目标"与"目标非法"是同一
  // 个口径、同一个结论。缓存键也得是同一个，否则每一轮都白重算一遍。
  const noTarget = { ...at65, weightTarget: undefined }
  const junkTarget = { ...at65, weightTarget: { targetKg: Number.NaN, toleranceKg: 0.5 } }
  const without = memo(records, noTarget, now)
  assert.notEqual(without, first, '口径真的变了：65 → 没有目标')
  assert.equal(without.weight.targetDelta, null, '没有目标就没有偏差')
  assert.equal(memo(records, junkTarget, now), without, '非有限的 targetKg 与"没有目标"同口径，命中')
  assert.equal(memo(records, { ...at65, weightTarget: undefined }, now), without, '同值不同对象也命中')
})

test('a live config is read through a single snapshot per derivation', () => {
  const records = [
    fact({ time: day(1), category: 'weight', role: 'user', fields: { valueKg: 64.8 }, seq: 1 }),
    fact({ time: day(1), category: 'release', subtype: 'hold', role: 'user', fields: { eventType: 'hold' }, seq: 2 }),
  ]
  const memo = createProfileMemo()
  let snapshots = 0
  const live = {
    snapshot() {
      snapshots += 1
      return { weightTarget: { targetKg: 65 }, releaseLimit: { windowDays: 14 } }
    },
    get weightTarget() {
      throw new Error('口径字段必须走 snapshot，不能逐字段读')
    },
    get releaseLimit() {
      throw new Error('口径字段必须走 snapshot，不能逐字段读')
    },
  }
  const profile = memo(records, live, day(2))
  assert.equal(snapshots, 1, '一次推导只取一份快照')
  assert.equal(profile.weight.targetDelta, -0.2, '快照里的目标体重进了结论')
  assert.equal(profile.release.limitDays, 14, '快照里的释放上限也进了结论')
})

test('updatedAt reports when the data changed, not when the profile was asked for', () => {
  const records = [
    fact({ time: day(1), category: 'release', subtype: 'hold', role: 'user', fields: { eventType: 'hold' }, seq: 1 }),
  ]
  const memo = createProfileMemo()
  const first = memo(records, config, day(2))
  assert.equal(first.updatedAt, day(2))

  // 同一天再问一次（时钟往后挪了几小时）：还是同一个自然日，连对象都是同一个。
  assert.equal(memo(records, config, day(2, 6)), first)

  // 隔天：扣住天数必须跟着 now 走，时间戳停在数据变的那一次。
  const later = memo(records, config, day(3))
  assert.notEqual(later, first, '隔天的结论不能复用')
  assert.equal(later.release.holdDays, 2, '第 3 天减第 1 天')
  assert.equal(later.updatedAt, day(2), '只有时钟往前走时，时间戳不刷新')

  // 口径值被热更新改掉也一样：变的是口径，不是数据。
  const retargeted = resolveConfig({ weightTarget: { targetKg: 60 } })
  assert.equal(memo(records, retargeted, day(3)).updatedAt, day(2), '改目标体重不改时间戳')

  // 数据变了才刷新时间戳。
  const grown = [
    ...records,
    fact({ time: day(3), category: 'weight', role: 'user', fields: { valueKg: 64 }, seq: 2 }),
  ]
  assert.equal(memo(grown, config, day(4)).updatedAt, day(4), '新记录进来，时间戳跟着走')

  // 显式指定的时间戳优先——跨日重算时间字段用的就是这条口子。
  assert.equal(deriveProfile(records, config, day(9), { updatedAt: day(2) }).updatedAt, day(2))
  assert.deepEqual(
    { ...deriveProfile(records, config, day(9), { updatedAt: day(2) }), updatedAt: null },
    { ...deriveProfile(records, config, day(9)), updatedAt: null },
    '时间戳只改标签，不该动任何一条结论',
  )
})

test('an appended record only re-derives the branches it lands in', () => {
  const base = [
    fact({ time: day(1), category: 'weight', role: 'user', fields: { valueKg: 64.9 }, seq: 1 }),
    fact({ time: day(1, 1), category: 'release', role: 'user', fields: { eventType: 'hold', holdDays: 2 }, seq: 2 }),
    fact({ time: day(1, 2), category: 'body', role: 'user', fields: { symptom: 'illness', severity: 'high' }, seq: 3 }),
    fact({ time: day(1, 3), category: 'accounting', role: 'assistant', fields: { delta: -1 }, seq: 4 }),
  ]
  const branches = ['weight', 'release', 'violations', 'health']
  const memo = createProfileMemo()
  const first = memo(base, config, day(2))

  // 一条 work 记录落不进五支里的任何一支：五支全部按引用复用。
  const quiet = [...base, fact({ time: day(2), category: 'work', role: 'user', fields: { dials: 3 }, seq: 5 })]
  const grownQuiet = memo(quiet, config, day(2))
  assert.notEqual(grownQuiet, first, '记录换了批次，画像本身是新的一份')
  for (const key of branches) {
    assert.equal(grownQuiet[key], first[key], `一条 work 记录不该让 ${key} 这一支重算`)
  }
  assert.equal(grownQuiet.counts.facts, 5, '记录数照旧进结论')
  assert.deepEqual(grownQuiet, deriveProfile(quiet, config, day(2)), '增量结果与整份推导逐字段一致')

  // 一条体重记录：只重算 weight，其余四支的输入没变。
  const weighed = [
    ...quiet,
    fact({ time: day(2, 1), category: 'weight', role: 'user', fields: { valueKg: 64.4 }, seq: 6 }),
  ]
  const grownWeighed = memo(weighed, config, day(2))
  assert.notEqual(grownWeighed.weight, grownQuiet.weight, '体重记录必须让 weight 重算')
  for (const key of ['release', 'violations', 'health']) {
    assert.equal(grownWeighed[key], grownQuiet[key], `${key} 的输入没变，不该重算`)
  }
  assert.equal(grownWeighed.weight.latestKg, 64.4)
  assert.deepEqual(grownWeighed, deriveProfile(weighed, config, day(2)))

  // 一条违规记录只重算 violations，健康那一支没被碰。
  const fined = [
    ...weighed,
    fact({ time: day(2, 2), category: 'violation', role: 'assistant', fields: { confessVsCaught: 'confess', delta: -2 }, seq: 7 }),
  ]
  const grownFined = memo(fined, config, day(2))
  assert.notEqual(grownFined.violations, grownWeighed.violations, '违规记录必须让 violations 重算')
  assert.equal(grownFined.health, grownWeighed.health, '没碰身体记录，健康标记不该重算')
  assert.deepEqual(grownFined, deriveProfile(fined, config, day(2)))
})

test('the incremental derive agrees with a full derive at every step, evictions included', () => {
  // 记录集像折叠那样长起来：只从尾部追加；到 6 条以后从头部淘汰一条（`maxRecords` 的
  // 动作）。每一步都必须与"整份重推"逐字段一致——增量只该省算力，不该改结论。
  const pool = [
    fact({ sessionId: 'session-a', time: day(1), category: 'weight', role: 'user', fields: { valueKg: 65 }, seq: 1 }),
    fact({ sessionId: 'session-a', time: day(1, 1), category: 'other', subtype: 'meta', role: 'user', fields: { intent: 'meta' }, seq: 2 }),
    fact({ sessionId: 'session-a', time: day(2), category: 'release', role: 'user', fields: { eventType: 'hold' }, seq: 3 }),
    fact({ sessionId: 'session-b', time: day(2, 1), category: 'accounting', role: 'assistant', fields: { balance: 5 }, frameworkVersion: '1.2.0', seq: 4 }),
    fact({ sessionId: 'session-b', time: day(3), category: 'weight', role: 'assistant', fields: { valueKg: 64.4 }, seq: 5 }),
    fact({ sessionId: 'session-b', time: 'not-a-time', category: 'body', role: 'user', fields: { symptom: 'injury' }, seq: 6 }),
    fact({ sessionId: 'session-a', time: day(4), category: 'violation', role: 'user', fields: { confessVsCaught: 'caught' }, seq: 7 }),
    fact({ sessionId: 'session-a', time: day(4), category: 'weight', role: 'user', fields: { valueKg: 64 }, seq: 8 }),
    fact({ sessionId: 'session-c', time: day(5), category: 'release', role: 'user', fields: { eventType: 'approved' }, seq: 9 }),
    fact({ sessionId: 'session-c', time: day(5, 2), category: 'body', role: 'user', fields: { symptom: 'pain', severity: 'high' }, seq: 10 }),
    fact({ sessionId: 'session-c', time: day(6), category: 'weight', role: 'user', fields: { valueKg: 40 }, source: { kind: 'repo' }, seq: 11 }),
    fact({ sessionId: 'session-c', time: day(6, 1), category: 'accounting', role: 'assistant', fields: { delta: -2 }, seq: 12 }),
  ]
  const memo = createProfileMemo()
  let batch = []
  for (const record of pool) {
    batch = batch.length >= 6 ? [...batch.slice(1), record] : [...batch, record]
    const now = day(7)
    assert.deepEqual(
      memo(batch, config, now),
      deriveProfile(batch, config, now),
      `第 ${batch.length} 条之后，增量结论与整份推导必须一致`,
    )
  }
  // 最后一批只留 6 条：淘汰确实发生过，上面的对照才有意义。
  assert.equal(batch.length, 6)
  assert.equal(batch[0], pool[6], '池子前 6 条已经被容量淘汰掉了')
})

test('a record pushed into the same array is still a change', () => {
  // 折叠每次都给新数组，但缓存不能依赖这一点：同一个数组被就地追加，引用看不出变化，
  // 只有长度能。数据变了就必须重算，否则画像会一直停在旧的那条。
  const ledger = [
    fact({ time: day(1), category: 'violation', role: 'user', fields: { confessVsCaught: 'confess' }, seq: 1 }),
  ]
  const memo = createProfileMemo()
  const first = memo(ledger, config, day(2))
  assert.equal(first.violations.total, 1)

  ledger.push(fact({ time: day(2), category: 'violation', role: 'user', fields: { confessVsCaught: 'caught' }, seq: 2 }))
  const grown = memo(ledger, config, day(2))
  assert.notEqual(grown, first, '就地追加也是数据变了')
  assert.deepEqual(grown.violations, { confess: 1, caught: 1, unknown: 0, total: 2 })
  assert.deepEqual(grown, deriveProfile(ledger, config, day(2)))

  // 同一个数组、同一个长度、元素被换掉：没有可信的复用依据，整份重推。
  ledger[0] = fact({ time: day(1), category: 'weight', role: 'user', fields: { valueKg: 63.5 }, seq: 1 })
  const swapped = memo(ledger, config, day(2))
  assert.equal(swapped.weight.latestKg, 63.5, '换掉的记录必须进结论')
  assert.deepEqual(swapped, deriveProfile(ledger, config, day(2)))
})
