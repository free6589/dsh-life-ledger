/**
 * 归一封口批的回归：换键要带出处、截断要留说明、线视图要多槽、成员校验与对外输出
 * 同源、`latest` 的键守不变量。
 *
 * 这一批都在"读侧与写侧同一把尺"的收尾面上。前一批把键统一交给 `categoryKey`，读侧
 * 于是能在分类表改过之后继续命中旧记录——但换完键不说明出处，就等于把一次归类念成
 * 两次：`{category: 'other', subtype: 'kegel'}` 看着像"其他"这一档自己抽出了提肛次数，
 * 而细分与字段其实是按 `violation` 抽的。同理，截断与淘汰是两条轴，两条都欠一句说明；
 * 一个投影单元跨所有会话跑，线视图只留一格会把隔壁会话那份挤掉。
 *
 * Run with `node --test scripts/normalize-tail-test.mjs` (or `npm test`).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { resolveConfig } from '../lib/config.js'
import {
  RECORD_MEMBERS, capState, createLedgerProjection, latestRecords, rekeyRecord, selectRecords,
} from '../lib/fold.js'
import { renderSection } from '../lib/section.js'

const config = resolveConfig({})

let seq = 0
/** One committed user prompt. */
function userMessage(text) {
  return {
    type: 'user/message',
    seq: seq++,
    time: Date.parse('2026-11-22T08:00:00.000Z') + seq * 60_000,
    surfaceOp: 'append',
    data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
  }
}
/** One `/life-ledger on` invocation as the command registry logs it. */
function commandRun(commandId) {
  return {
    type: 'command/run',
    seq: seq++,
    time: Date.parse('2026-11-22T08:00:00.000Z') + seq * 60_000,
    data: { commandId, name: 'life-ledger', args: 'on', source: { kind: 'user' } },
  }
}
function commandDone(commandId) {
  return {
    type: 'command/done',
    seq: seq++,
    time: Date.parse('2026-11-22T08:00:00.000Z') + seq * 60_000,
    data: { commandId, kind: 'success', text: 'ok' },
  }
}

/** Fold a session under one projection (the registry's own path: `init` + `apply`). */
function foldWith(projection, events) {
  return events.reduce((state, event) => projection.apply(state, event), projection.init())
}

/** Fold a fresh session under one resolved config. */
function fold(under, events) {
  return foldWith(createLedgerProjection(under), events)
}

/** 只剩体重一档：`violation` 从分类表里消失（`other` 由兜底追加）。 */
const weightOnly = resolveConfig({
  categories: [{ id: 'weight', label: '体重记录', keywords: ['体重', 'kg'] }],
})

// C-C3 — 换键带出处，不许无源重建。
test('换键的记录带出处，subtype/fields 不无声重建', () => {
  const state = fold(config, [commandRun('c1'), commandDone('c1'), userMessage('提肛练习三组')])
  const written = state.records[0]
  assert.equal(written.category, 'violation', '写下时表里有 violation')
  assert.equal(written.subtype, 'kegel')
  assert.deepEqual(written.fields, { violationType: 'kegel' })

  const view = capState(state, weightOnly.maxRecords)
  const hit = selectRecords(view, { category: 'other', limit: 20 }, weightOnly)
  assert.equal(hit.total, 1, '旧键的记录按当前分类表命中兜底档')
  const rekeyed = hit.records[0]
  assert.equal(rekeyed.category, 'other', '对外用的是规范键')
  assert.equal(rekeyed.rekeyedFrom, 'violation', '换键留下出处：细分与字段是按 violation 抽的')
  assert.equal(rekeyed.subtype, 'kegel', 'subtype 不重抽（读侧没有原文）')
  assert.deepEqual(rekeyed.fields, { violationType: 'kegel' }, 'fields 不重抽：other 那一档抽不出提肛次数')

  const rows = latestRecords(state, weightOnly)
  assert.equal(rows[0].rekeyedFrom, 'violation', '快照一路同样带出处')

  // 键没变的那一支不多挂一个键：绝大多数读走这里，不该无端多一个字段。
  assert.equal(written.rekeyedFrom, undefined)
  assert.equal(selectRecords(view, { limit: 20 }, config).records[0].rekeyedFrom, undefined, '键没变就不带出处')
  // 换过键的记录再读一次也不改写出处：一次真实的归类只该有一个来源。
  assert.equal(rekeyRecord(weightOnly, { ...rekeyed, category: 'other' }).rekeyedFrom, 'violation')
})

// C-C5 — 截断必须补说明。
//
// 口径 1.6.6 起，注入段的截断轴换了：不再是"只列最新 10 档"，而是每类各 20 条，
// 档数本身不再是截断对象。所以这条断言改成守新的边界——档数再多也不许静悄悄少几档：
// 每一档只要还有记录就自己成组，一组都不许丢；顺序仍跟着分类表的声明顺序走。
test('档数再多也不静悄悄少几档：每档各成一组，组序跟着声明顺序', () => {
  // 12 档各用互不为前缀的单字关键词：'记号1' 是 '记号10' 的子串，那样两条会挤到同一档。
  const marks = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸', '子', '丑']
  const many = resolveConfig({
    categories: marks.map((mark, index) => ({ id: `c${index}`, label: `分类${index}`, keywords: [mark] })),
  })
  const events = [commandRun('c9'), commandDone('c9')]
  for (const mark of marks) events.push(userMessage(`这一笔记 ${mark} 一档`))
  const state = fold(many, events)

  const rows = latestRecords(state, many)
  assert.equal(rows.length, 12, '12 档都有记录')

  const text = renderSection(many, { ...state, active: true })
  assert.doesNotMatch(text, /只列最新/u, '档数不再是截断轴，那句说明随之退场')
  let previous = -1
  for (let index = 0; index < marks.length; index += 1) {
    const at = text.indexOf(`### 分类${index}`)
    assert.ok(at !== -1, `分类${index} 必须自己成组`)
    assert.ok(at > previous, `分类${index} 的组序跟着声明顺序，不跟着时间走`)
    previous = at
  }

  // 没到 20 条上限时不截断：一条不少，组标题也照旧。
  const few = fold(many, [commandRun('c8'), commandDone('c8'), userMessage('这一笔记 甲 一档')])
  assert.equal((renderSection(many, { ...few, active: true }).match(/^### /gmu) ?? []).length, 1, '只有一档有记录就只出一个组')
})

// C-C7 — 线视图多槽：一个投影单元里，两个会话各自拿到自己那份视图。
test('线视图多槽：两份状态交替读，各自拿到同一个视图对象', () => {
  const projection = createLedgerProjection(config)
  const first = foldWith(projection, [commandRun('c1'), commandDone('c1'), userMessage('今早称了体重 64.8kg')])
  const second = foldWith(projection, [commandRun('c2'), commandDone('c2'), userMessage('午饭吃了两碗面')])

  const viewFirst = projection.wire.view(first)
  const viewSecond = projection.wire.view(second)
  assert.notEqual(viewFirst, viewSecond, '两份状态两份视图')
  assert.deepEqual(viewFirst.latest.map(row => row.id), ['weight'])
  assert.deepEqual(viewSecond.latest.map(row => row.id), ['diet'])

  assert.equal(projection.wire.view(first), viewFirst, '另一份状态进来过之后，这份仍拿到原来那个对象')
  assert.equal(projection.wire.view(second), viewSecond, '两份都在自己的格子里：变更源不会每问一次就报一次变化')
})

// C-C9 — 成员校验与对外输出同一份成员表。
test('记录缺任一必带成员都拒：校验用的是对外输出的那张表', () => {
  const projection = createLedgerProjection(config)
  const state = foldWith(projection, [
    commandRun('c1'), commandDone('c1'),
    userMessage('今早称了体重 64.8kg'),
    userMessage('午饭吃了两碗面'),
  ])
  assert.equal(projection.stateSchema.parse(state), state, '成员齐全的状态原样通过')
  assert.equal(RECORD_MEMBERS.length, 9, '成员表就是折叠写下的那九个')

  for (const member of RECORD_MEMBERS) {
    const broken = { ...state.records[0] }
    delete broken[member]
    assert.throws(
      () => projection.stateSchema.parse({ ...state, records: [broken] }),
      /malformed/u,
      `记录缺 ${member} 不是"空着"，是这份折叠从不产出的状态`,
    )
    assert.throws(
      () => projection.stateSchema.parse({ ...state, latest: { weight: broken } }),
      /malformed/u,
      `快照槽里缺 ${member} 同样要拒（它的记录也进过时间线）`,
    )
  }

  // `fields: null` 会变成工具结果里的 `fields: undefined`，整次调用判 INVALID_TOOL_OUTPUT。
  assert.throws(
    () => projection.stateSchema.parse({ ...state, records: [{ ...state.records[0], fields: null }] }),
    /malformed/u,
  )
})

// C-C10 — latest 的键守不变量。
test('latest 的键守不变量：恢复回来的旧键在写入时归一到当前表', () => {
  const state = fold(config, [
    commandRun('c1'), commandDone('c1'),
    userMessage('提肛练习三组'),
    userMessage('今早称了体重 64.8kg'),
  ])
  assert.deepEqual(Object.keys(state.latest).sort(), ['violation', 'weight'], '写下的键都在当时的表里')

  // 检查点过一遍 JSON（注册表恢复的就是这样一份值），此后分类表换成没有 violation 的。
  const restored = JSON.parse(JSON.stringify(state))
  const projector = createLedgerProjection(weightOnly)
  const next = projector.apply(restored, userMessage('今早又称了体重 64.2kg'))

  const keys = Object.keys(next.latest)
  for (const key of keys) {
    assert.ok(weightOnly.categories.some(rule => rule.id === key), `键 ${key} 在当前分类表里`)
    assert.equal(next.latest[key].category, key, '键与记录里的 category 一致：一条记录只占一格')
  }
  assert.deepEqual(keys.sort(), ['other', 'weight'], '旧键 violation 归一到兜底档，不与 other 分坐两格')
  assert.equal(next.latest.other.rekeyedFrom, 'violation', '归一不吞出处：细分与字段仍是 violation 抽的')
  assert.equal(next.latest.weight.seq, next.records.at(-1).seq, '新记录照旧占住自己那一档')
})

test('换代过的快照槽按 seq 认领，裁剪后不留悬空指针', () => {
  const state = fold(config, [
    commandRun('c1'), commandDone('c1'),
    userMessage('提肛练习三组'),
    userMessage('今早称了体重 64.8kg'),
  ])
  // 槽的键是规范键、记录里还是写下时的旧 id：检查点写下的旧形状被读侧归一后又会落回
  // 状态，两代之间就是这一份。按 `gone.category` 键名删会漏掉它。
  const drifted = { ...state, latest: { other: state.records[0], weight: state.records[1] } }

  const view = capState(drifted, 1)
  assert.equal(view.records.length, 1, 'cap 1 只留下最新那条体温记录之外的那一条')
  assert.deepEqual(Object.keys(view.latest), ['weight'], '被淘汰那条的槽按 seq 认领，键名对不上也删得掉')
  assert.equal(drifted.latest.other.seq, state.records[0].seq, '折叠状态本身不被动过：读侧只给视图')
})

// 注入段总预算：五块可变内容各自有界，加起来没有界，长会话会一路长下去。
test('注入段超预算时收块，核心内容不许动', () => {
  const cfg = resolveConfig({})
  const state = fold(cfg, [commandRun('cb'), commandDone('cb'), userMessage('这一笔记 甲 一档'), userMessage('这一笔记 乙 一档')])

  // 一份远超预算的展开文件：单这一份就够把整段撑爆。
  const huge = 'X'.repeat(60000)
  const extras = { injectFiles: [{ name: 'AGENTS.md', content: huge }] }

  const text = renderSection(cfg, { ...state, active: true }, undefined, extras)
  const plain = renderSection(cfg, { ...state, active: true }, undefined, {})

  // 超了就必须收。
  assert.ok(text.length < huge.length, '超预算的展开文件必须被收')
  assert.ok(text.length <= 42000, `收完还超预算：${text.length}`)
  // 收掉的是展开文件本身。
  assert.equal(text.includes(huge), false, '展开文件应该被整块收掉')

  // 核心内容一个字不许少：框架主体、纪律行、口径版本、工具提示、方法论路径。
  for (const must of ['身份：', '查证再答', '口径版本', 'life_ledger', '完整方法论']) {
    assert.ok(text.includes(must), `核心内容「${must}」被收掉了`)
  }

  // 收了东西就得说收过——不许静默变短。
  assert.match(text, /已收掉 \d+ 份展开文件/u, '收了却不说，就是让模型以为看到的是全部')
  // 不许把内部标记漏出去。
  assert.equal(text.includes('INJECT-END'), false, '边界标记不许出现在正文里')
})

// 没超预算时一个字都不许动：预算不是"总是裁一点"。
test('注入段没超预算时原样输出', () => {
  const cfg = resolveConfig({})
  const state = fold(cfg, [commandRun('cc'), commandDone('cc'), userMessage('这一笔记 甲 一档')])
  const extras = {
    injectFiles: [{ name: 'AGENTS.md', content: '短内容。' }],
    cognitionBlock: '## 认知\n\n- 一条判断。',
  }
  const text = renderSection(cfg, { ...state, active: true }, undefined, extras)
  assert.ok(text.includes('短内容。'), '没超预算时 AGENTS 文件必须在')
  assert.ok(text.includes('一条判断。'), '没超预算时认知块必须在')
  assert.doesNotMatch(text, /已收掉 \d+ 份展开文件/u, '没超预算不该报"收过"')
})

// 收的次序要对：先收 AGENTS 展开面，不是先砍纪元行。
test('超预算时先收展开面与快照线索，最后才动画像', () => {
  const cfg = resolveConfig({})
  const state = fold(cfg, [commandRun('cd'), commandDone('cd'), userMessage('这一笔记 甲 一档')])
  const huge = 'Y'.repeat(50000)
  const extras = {
    injectFiles: [{ name: 'AGENTS.md', content: huge }],
    profile: { weight: { latestKg: 70 } },
    cognitionBlock: `## 认知\n\n- 判断：${'Z'.repeat(100)}`,
  }
  const text = renderSection(cfg, { ...state, active: true }, undefined, extras)
  // AGENTS 展开面最先被收（它可以回原文件读），纪律行永远在。
  assert.equal(text.includes(huge), false, '展开面该先收')
  assert.ok(text.includes('查证再答'), '收口那一行永远在')
})
