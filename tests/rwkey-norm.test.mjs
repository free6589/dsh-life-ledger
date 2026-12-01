/**
 * 读键与写键同一把尺的回归：改了 `categories` 之后，此前写下的记录仍然命中。
 *
 * 问题：写入记的是归类那一刻的分类 id，读取却拿 `config.categories` 的 id 去
 * `state.latest` 里索。分类表一改（删一档、改 id，或兜底投票投中的那一档本来
 * 就不在表里），写入的键就不在表里，读取按表查必然落空——记录还在台账里，注入
 * 段、线视图和查询口径却一起当它不存在。
 *
 * 修法：键统一由 `categoryKey` 按当前分类表归一，写入与读取共用这一个函数。
 *
 * Run with `node --test scripts/rwkey-norm-test.mjs` (or `npm test`).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { resolveConfig } from '../lib/config.js'
import {
  capState, categoryKey, classifyRecordText, createLedgerProjection,
  latestRecords, selectRecords,
} from '../lib/fold.js'
import { renderSection } from '../lib/section.js'

const config = resolveConfig({})

let seq = 0
/** One committed user prompt. */
function userMessage(text) {
  return {
    type: 'user/message',
    seq: seq++,
    time: Date.parse('2026-11-20T08:00:00.000Z') + seq * 60_000,
    surfaceOp: 'append',
    data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
  }
}
/** One `/control-ledger on` invocation as the command registry logs it. */
function commandRun(commandId) {
  return {
    type: 'command/run',
    seq: seq++,
    time: Date.parse('2026-11-20T08:00:00.000Z') + seq * 60_000,
    data: { commandId, name: 'control-ledger', args: 'on', source: { kind: 'user' } },
  }
}
function commandDone(commandId) {
  return {
    type: 'command/done',
    seq: seq++,
    time: Date.parse('2026-11-20T08:00:00.000Z') + seq * 60_000,
    data: { commandId, kind: 'success', text: 'ok' },
  }
}

/** Fold a session under one resolved config. */
function fold(under, events) {
  const projection = createLedgerProjection(under)
  return events.reduce((state, event) => projection.apply(state, event), projection.init())
}

/** 只留下体重一档：`diet`、`clean` 等全部从分类表里消失（`other` 由兜底追加）。 */
const weightOnly = resolveConfig({
  categories: [{ id: 'weight', label: '体重记录', keywords: ['体重', 'kg'] }],
})

/** 体重保留、饮食改名：`diet` 这个 id 不在新表里了。 */
const mealInsteadOfDiet = resolveConfig({
  categories: [
    { id: 'weight', label: '体重记录', keywords: ['体重', 'kg'] },
    { id: 'meal', label: '进食记录', keywords: ['吃了', '早饭', '午饭'] },
  ],
})

test('categoryKey 把分类 id 归一到当前分类表', () => {
  assert.equal(categoryKey(config, 'weight'), 'weight', '表里有就原样')
  assert.equal(categoryKey(config, 'other'), 'other')
  assert.equal(categoryKey(config, 'gone'), 'other', '表里没有就落兜底分类')
  assert.equal(categoryKey(weightOnly, 'diet'), 'other', '删掉的分类不再是键')
  assert.equal(weightOnly.categories.some(rule => rule.id === 'other'), true, '兜底分类由 resolveConfig 保证在表里')
})

test('写入侧：兜底投票的分类不在当前分类表里时，键落到兜底分类', () => {
  // 「提肛练习三组」一级关键词零命中，靠 taxonomy 的细分表救回 violation。
  assert.equal(classifyRecordText('提肛练习三组', config).category, 'violation', '表里有这一档时照旧')
  const detail = classifyRecordText('提肛练习三组', weightOnly)
  assert.equal(detail.category, 'other', '表里没有 violation，写下的键归一到兜底分类')
  assert.equal(detail.subtype, 'kegel', '细分仍按归类那一刻的分类抽')

  // 归一生效后，这条记录在读取侧存在（不归一的话它叫 violation，表里没有，永远索不到）。
  const state = fold(weightOnly, [commandRun('c1'), commandDone('c1'), userMessage('提肛练习三组')])
  assert.equal(state.records[0].category, 'other')
  const rows = latestRecords(state, weightOnly)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].category, 'other')
})

test('改 categories 后，此前写下的记录仍在注入段与线视图里命中', () => {
  const state = fold(config, [
    commandRun('c1'), commandDone('c1'),
    userMessage('今早称了体重 64.8kg'),
    userMessage('午饭吃了两碗面'),
  ])
  assert.equal(state.records.filter(record => record.category === 'diet').length, 1, '写入时表里有 diet')

  // 快照：旧键的记录落到当前分类表的兜底档，不再凭空消失。
  const rows = latestRecords(state, mealInsteadOfDiet)
  const other = rows.find(record => record.category === 'other')
  assert.ok(other !== undefined, '旧键的记录仍出现在快照里（兜底分类）')
  assert.equal(other.summary, '午饭吃了两碗面')
  assert.equal(rows.find(record => record.category === 'weight').summary, '今早称了体重 64.8kg', '仍在表里的分类不受影响')

  // 注入段：同一把尺，念出来的分类名出自当前分类表。
  const text = renderSection(mealInsteadOfDiet, state)
  assert.ok(text.includes('午饭吃了两碗面'), '注入段仍念得到此前写下的记录')
  assert.ok(text.includes('其他/未分类'), '分类名按当前分类表取，不会念成已经删掉的 id')

  // 线视图：同一口径，不再只列当前表里的键。
  const view = createLedgerProjection(mealInsteadOfDiet).wire.view(state)
  const ids = view.latest.map(entry => entry.id)
  assert.deepEqual(ids, ['weight', 'other'])
  assert.equal(view.latest[1].label, '其他/未分类')
  assert.equal(view.latest[1].summary, '午饭吃了两碗面')
})

test('改 categories 后，查询按当前分类表仍能取回此前写入的记录', () => {
  const state = fold(config, [
    commandRun('c1'), commandDone('c1'),
    userMessage('今早称了体重 64.8kg'),
    userMessage('午饭吃了两碗面'),
  ])
  const view = capState(state, mealInsteadOfDiet.maxRecords)

  const hit = selectRecords(view, { category: 'other', limit: 20 }, mealInsteadOfDiet)
  assert.equal(hit.total, 1, '旧键的记录按当前分类表命中兜底档')
  assert.equal(hit.records[0].summary, '午饭吃了两碗面')
  assert.equal(hit.records[0].category, 'other', '返回的记录用规范键，分类名出自当前分类表')

  const viaRemovedId = selectRecords(view, { category: 'diet', limit: 20 }, mealInsteadOfDiet)
  assert.deepEqual(
    viaRemovedId.records.map(record => record.seq),
    hit.records.map(record => record.seq),
    '已经不在表里的 id 归一到兜底档：两个分类名落到同一个键，不会各命中一半',
  )

  const snapshot = selectRecords(view, { latest: true }, mealInsteadOfDiet)
  assert.deepEqual(snapshot.latest.map(record => record.category), ['weight', 'other'], 'latest 快照同样按规范键去重')

  // 不传 config 的调用保留原语义：按记录里的原值比较，不做归一。
  assert.equal(selectRecords(view, { category: 'diet', limit: 20 }).total, 1)
  assert.equal(selectRecords(view, { category: 'other', limit: 20 }).total, 0)
})

test('多条旧记录落到同一档时，快照只留最新的一条', () => {
  const state = fold(config, [
    commandRun('c1'), commandDone('c1'),
    userMessage('刷牙两分钟'),
    userMessage('午饭吃了两碗面'),
  ])
  const rows = latestRecords(state, weightOnly)
  const others = rows.filter(record => record.category === 'other')
  assert.equal(others.length, 1, '同一档只留最新一条')
  assert.equal(others[0].summary, '午饭吃了两碗面')
})
