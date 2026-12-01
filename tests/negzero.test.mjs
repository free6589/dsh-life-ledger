/**
 * 负零回归：`-0` 是 JSON 里不存在的值，而 Host 的工具返回值校验
 * （`snapshotJsonValue`）见到它就把整次调用判成 INVALID_TOOL_OUTPUT —— 模型收到的
 * 不是数据，是一句"结果不合法"。
 *
 * 造出负零只要两位小数：64.98kg 对 65kg 的目标差 -0.02，四舍五入到一位小数就是
 * `-0`；"表现分余额 -0"这句话抽出来的余额本身就是 `-0`。
 *
 * 三条路径各归一一次（`lib/taxonomy.js` 的 `set()`、`lib/profile.js` 的 `round1()`、
 * `lib/json.js` 的出口归一）。这里断言的不是"我知道负零不合法"，而是 Host 自己那份
 * 校验器放行了结果 —— 本地重写一遍规则证明不了返回值能过它那关。
 *
 * Run with `node --test scripts/negzero-test.mjs`.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { resolveConfig } from '../lib/config.js'
import { normalizeNegativeZero } from '../lib/json.js'
import { deriveProfile } from '../lib/profile.js'
import { describe } from '../lib/taxonomy.js'
import { isJsonValue, snapshotJsonValue } from './json-value.mjs'

const config = resolveConfig({})

const BASE = Date.parse('2026-11-01T00:00:00.000Z')

/** One day offset as an ISO stamp. */
function day(offset) {
  return new Date(BASE + offset * 86_400_000).toISOString()
}

/** One fact-shaped record, as the memory bridge stores it. */
function fact(entry) {
  return {
    sessionId: entry.sessionId ?? 'session-a',
    seq: entry.seq ?? 0,
    time: entry.time ?? day(1),
    category: entry.category,
    subtype: entry.subtype ?? 'general',
    role: entry.role ?? 'user',
    about: entry.about ?? 'sub',
    fields: entry.fields ?? {},
    summary: entry.summary ?? '原文不该出现在画像里',
    frameworkVersion: entry.frameworkVersion ?? '1.3.0',
  }
}

test('the validator itself refuses a negative zero, which is what made this a bug', () => {
  // 这条不是测 Host：它是后面每一条断言的"这个案底真的会炸"的前提。本地把规则抄一遍
  // 没有意义，所以直接问 Host 那份校验器。
  assert.equal(snapshotJsonValue({ targetDelta: -0 }), undefined, '-0 过不了无损 JSON 校验')
  assert.equal(isJsonValue(-0), false)
  assert.deepEqual(snapshotJsonValue({ targetDelta: 0 }), { targetDelta: 0 }, '+0 才是合法值')
})

test('a 64.98kg weigh-in against a 65kg target concludes "level", not negative zero', () => {
  // 原始算式就是 -0（`Math.round(-0.02 * 10) / 10`），所以这一条不是空跑。目标体重在这里
  // 显式钉死：造出负零靠的是"比目标低一点点"，具体是哪个数跟默认值无关。
  assert.equal(Object.is(Math.round((64.98 - 65) * 10) / 10, -0), true, '原始算式确实落在负零上')

  const profile = deriveProfile(
    [fact({ seq: 1, category: 'weight', subtype: 'weigh', fields: { valueKg: 64.98 } })],
    resolveConfig({ weightTarget: { targetKg: 65, toleranceKg: 0.5 } }),
    day(1),
  )
  assert.equal(profile.weight.latestKg, 65, '64.98kg 保留一位小数')
  assert.equal(profile.weight.targetDelta, 0)
  assert.equal(Object.is(profile.weight.targetDelta, -0), false, '结论里是 +0，不是 -0')
  // 只看数值等号不够：`-0 == 0` 也成立，`Object.is` 才是这里的分水岭。
  assert.notEqual(snapshotJsonValue(profile), undefined, '整份画像能过 snapshotJsonValue')
})

test('an accounting balance never becomes a profile number after score was removed', () => {
  // 分这一支已经从画像里删掉：无论记录里写的是累加 delta 还是显式 balance（哪怕是 -0），
  // 画像都不再产出 score，也就不可能把一个 `-0` 余额念进提示词。
  const profile = deriveProfile(
    [fact({ seq: 1, category: 'accounting', role: 'assistant', fields: { delta: -0.04, balance: -0 } })],
    config,
    day(1),
  )
  assert.equal('score' in profile, false, '画像不再有 score 支，扣分/余额不进结论')
  assert.notEqual(snapshotJsonValue(profile), undefined, '整份画像仍能过 snapshotJsonValue')
})

test('extraction never writes a negative zero into fields', () => {
  // 输入侧：文本里的 "-0" 是真会出现的写法（"余额 -0"、"扣完余额 -0 分"），而
  // `looseNumber('-0')` / `Number('-0')` 都是负零。字段回贴进工具返回，所以它在
  // 写进 fields 的那一刻就得是 +0。
  const accounting = describe({ category: 'accounting' }, '表现分余额 -0')
  assert.deepEqual(accounting.fields, { balance: 0 })
  assert.equal(Object.is(accounting.fields.balance, -0), false)
  assert.notEqual(snapshotJsonValue(accounting.fields), undefined, '余额字段能过 snapshotJsonValue')

  const violation = describe({ category: 'violation' }, '罚完余额 -0 分')
  assert.equal(violation.fields.balance, 0)
  assert.equal(Object.is(violation.fields.balance, -0), false)
  assert.notEqual(snapshotJsonValue(violation.fields), undefined, '违规记录里的余额能过 snapshotJsonValue')

  const weight = describe({ category: 'weight' }, '体重 64.98kg，比昨天 -0kg')
  assert.equal(weight.fields.valueKg, 64.98)
  assert.equal(weight.fields.deltaKg, 0, '变化量的 -0 也是 +0')
  assert.equal(Object.is(weight.fields.deltaKg, -0), false)
  assert.notEqual(snapshotJsonValue(weight.fields), undefined, '体重字段能过 snapshotJsonValue')
})

test('the exit normalizer rewrites -0 anywhere and leaves the rest untouched', () => {
  const input = { active: true, total: -0, records: [{ fields: { balance: -0, delta: -2 } }], latest: [] }
  const clean = normalizeNegativeZero(input)
  assert.equal(Object.is(clean.total, 0), true)
  assert.equal(Object.is(clean.records[0].fields.balance, 0), true)
  assert.equal(clean.records[0].fields.delta, -2, '非零负数原样保留')
  assert.notEqual(snapshotJsonValue(clean), undefined, '归一后的整份结果能过 snapshotJsonValue')
  assert.equal(snapshotJsonValue(input), undefined, '未归一的原值仍然过不了（说明这一步不是空跑）')

  // 没有负零时按引用原样返回：画像缓存与折叠状态里的对象不该被每调用一次就复制。
  const untouched = { profile: { weight: { targetDelta: 0 } } }
  assert.equal(normalizeNegativeZero(untouched), untouched, '没改动时不复制')
  // 有的是引用共享：归一必须返回新对象，而不是就地改写台账状态里的那棵树。
  const shared = { fields: { balance: -0 } }
  assert.notEqual(normalizeNegativeZero(shared), shared)
  assert.equal(Object.is(shared.fields.balance, -0), true, '入参没有被就地改写')
})
