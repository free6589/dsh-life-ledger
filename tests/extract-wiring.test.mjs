/**
 * 模型抽取的**写入链路**回归：`turn/end` 送到 `lib/memory.js` 的那一批记录。
 *
 * 这一层钉的是接线，不是抽取器本身（抽取器在 `scripts/classify-model-test.mjs`）：
 *
 * 1. `extractMode === 'keyword'`（默认）：注入的假 completer 一次都没被调用，落盘的
 *    facts 与"不注入 completer"那一份逐字节相同。
 * 2. `extractMode === 'model'` 且配了 `classifyModel`：新记录的 `category` / `fields`
 *    来自模型那一份，而不是关键词判的。
 * 3. 同一事件重复写入（重放）：`written === 0`，模型不再被问第二次。
 * 4. 超时 / 抛错 / 回包非法：记录照写，落的是关键词那一份，不抛错、不丢记录。
 *
 * 模型面是一支假函数：不联网、不读时钟之外的东西、不花额度。
 *
 * Run with `node --test scripts/extract-wiring-test.mjs`.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { resolveConfig } from '../lib/config.js'
import { createMemoryBridge, assertDomainSpec, DOMAIN_SPEC, TABLE_FACTS } from '../lib/memory.js'

const FIXED = new Date('2026-12-01T00:00:00.000Z')

/** 关键词一眼判定的那句：clean / brush。 */
const CLEAN_TEXT = '刷牙漱口第 1 次'

/** 模型面对这句话的判定：当成一顿饭——与关键词判的 clean 可区分。 */
const MEAL = Object.freeze({
  ledgerClass: 'meal',
  standardName: 'meal',
  fields: { mealType: '午饭', items: ['两碗面'] },
  confidence: 0.9,
  fallback: false,
})

/** 分类表里没有的类名。 */
const NONSENSE = Object.freeze({ ledgerClass: 'food', standardName: 'food', fields: {}, confidence: 0.9, fallback: false })

/** 一条投影记录（形状同 `lib/fold.js` 的 `recordOf` 产出）。 */
function record(seq, overrides = {}) {
  return {
    seq,
    time: '2026-12-01T09:00:00.000Z',
    role: 'user',
    category: 'clean',
    subtype: 'brush',
    about: 'sub',
    fields: { result: 'pass' },
    summary: CLEAN_TEXT,
    frameworkVersion: '1.6.5',
    ...overrides,
  }
}

/** 记数的假 completer：回包可以是值、函数或永不返回的 promise。 */
function fakeCompleter(answer) {
  const state = { calls: 0 }
  const fn = request => {
    state.calls += 1
    return typeof answer === 'function' ? answer(request) : answer
  }
  return { fn, state }
}

/**
 * `storageDomain` 的替身：只实现记忆桥真正用到的形状。
 *
 * 与 `scripts/memory-test.mjs` 那一份同源（`open` 校验域声明、表句柄按 schema 校验值、
 * 关闭后拒绝访问），这里只留必要的那几样。
 */
function createStorage() {
  const tables = new Map()
  const opened = []
  const openDomains = new Map()
  const tableHandle = (domainState, spec, name) => {
    let store = tables.get(name)
    if (store === undefined) {
      store = new Map()
      tables.set(name, store)
    }
    const assertReadable = () => {
      if (domainState.closed) throw Object.assign(new Error(`domain '${spec.name}' is closed`), { code: 'closed' })
    }
    return {
      get: key => {
        assertReadable()
        return store.get(key)
      },
      keys: () => {
        assertReadable()
        return store.keys()
      },
      entries: () => {
        assertReadable()
        return store.entries()
      },
      get size() {
        assertReadable()
        return store.size
      },
      async put(key, value) {
        assertReadable()
        spec.tables[name].valueSchema.parse(value)
        store.set(key, value)
      },
      async delete(key) {
        assertReadable()
        return store.delete(key)
      },
    }
  }
  const storageDomain = {
    async open(spec) {
      const problem = assertDomainSpec(spec)
      if (problem !== null) throw new Error(problem)
      if (openDomains.has(spec.name)) {
        throw Object.assign(new Error(`domain '${spec.name}' is already open`), { code: 'already-open' })
      }
      opened.push(spec)
      for (const name of Object.keys(spec.tables)) tables.set(name, new Map())
      const domainState = { closed: false }
      const handle = {
        name: spec.name,
        table: name => tableHandle(domainState, spec, name),
        async close() {
          domainState.closed = true
          openDomains.delete(spec.name)
        },
      }
      openDomains.set(spec.name, handle)
      return handle
    },
    get(name) {
      return openDomains.get(name)
    },
  }
  return { tables, opened, storageDomain }
}

/** 一个挂好域的桥；`complete` 缺省表示不注入模型面。 */
async function bridgeWith(config, complete) {
  const storage = createStorage()
  const bridge = createMemoryBridge({
    config,
    logger: { info() {}, warn() {}, debug() {} },
    clock: () => FIXED,
    ...(complete === undefined ? {} : { complete }),
  })
  bridge.attach(storage.storageDomain)
  await bridge.flush()
  return { storage, bridge }
}

/** 库里 facts 的全部行，按 key 排序后逐行 JSON：用来比"逐字节相同"。 */
function factsJson(storage) {
  const facts = storage.tables.get(TABLE_FACTS)
  return [...facts.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join('\n')
}

const KEYWORD_CONFIG = resolveConfig({})
const MODEL_CONFIG = resolveConfig({ extractMode: 'model', classifyModel: 'fake-model', extractTimeoutMs: 40 })

test('默认关：一次模型都不调，facts 与不注入 completer 时逐字节相同', async () => {
  const records = [record(1), record(2, { summary: '刷牙漱口第 2 次' })]
  const fake = fakeCompleter(MEAL)
  const withModel = await bridgeWith(KEYWORD_CONFIG, fake.fn)
  const withoutModel = await bridgeWith(KEYWORD_CONFIG)
  const a = await withModel.bridge.sync('session-a', records)
  const b = await withoutModel.bridge.sync('session-a', records)
  assert.deepEqual(a, { written: 2 })
  assert.deepEqual(b, { written: 2 })
  assert.equal(fake.state.calls, 0, 'extractMode=keyword：模型面一次都不该被调用')
  assert.equal(factsJson(withModel.storage), factsJson(withoutModel.storage),
    '关闭时落盘结果必须与不注入模型面逐字节相同')
  // 顺手确认落的就是关键词那一份。
  const rows = [...withModel.storage.tables.get(TABLE_FACTS).values()]
  for (const row of rows) {
    assert.equal(row.category, 'clean')
    assert.equal(row.subtype, 'brush')
    assert.deepEqual(row.fields, { result: 'pass' })
  }
})

test('开档：新记录的 category / fields 来自模型', async () => {
  const fake = fakeCompleter(MEAL)
  const { storage, bridge } = await bridgeWith(MODEL_CONFIG, fake.fn)
  const outcome = await bridge.sync('session-a', [record(1)])
  assert.deepEqual(outcome, { written: 1 })
  assert.equal(fake.state.calls, 1, '一条新记录问一次模型')
  const row = storage.tables.get(TABLE_FACTS).get('session-a_1')
  assert.equal(row.category, 'diet', 'meal 落回 diet，而不是关键词判的 clean')
  assert.deepEqual(row.fields, { mealType: '午饭', items: ['两碗面'], ledgerClass: 'meal' }, 'fields 是模型那一份')
  assert.equal(row.subtype, 'lunch', '细分由抽取结果推导：mealType 午饭 → lunch（口径 1.7.0）')
  assert.equal(row.summary, CLEAN_TEXT, '摘要与原文一个字不动')
})

test('开启后重放：written 为 0，模型不再被问第二次', async () => {
  const fake = fakeCompleter(MEAL)
  const { storage, bridge } = await bridgeWith(MODEL_CONFIG, fake.fn)
  // 两句话不一样：memo 按文本命中，这里要的是"每条新记录各问一次"。
  const records = [record(1), record(2, { summary: '刷牙漱口第 2 次' })]
  assert.deepEqual(await bridge.sync('session-a', records), { written: 2 })
  assert.equal(fake.state.calls, 2, '两条新记录 = 两次模型调用')
  const before = factsJson(storage)

  assert.deepEqual(await bridge.sync('session-a', records), { written: 0 }, '重放不重写')
  assert.equal(fake.state.calls, 2, '缓存命中：模型调用次数不涨')
  assert.equal(factsJson(storage), before, '重放后库里逐字节不变')

  // 只多一条新记录：只多问一次模型。
  assert.deepEqual(await bridge.sync('session-a', [...records, record(3, { summary: '刷牙漱口第 3 次' })]), { written: 1 })
  assert.equal(fake.state.calls, 3)
  assert.equal(storage.tables.get(TABLE_FACTS).get('session-a_3').category, 'diet')
})

test('不同会话的同号事件：各落一条，缓存不串；同样的文本由 memo 挡住第二次', async () => {
  const fake = fakeCompleter(MEAL)
  const { storage, bridge } = await bridgeWith(MODEL_CONFIG, fake.fn)
  assert.deepEqual(await bridge.sync('session-a', [record(7)]), { written: 1 })
  assert.deepEqual(await bridge.sync('session-b', [record(7)]), { written: 1 })
  const facts = storage.tables.get(TABLE_FACTS)
  assert.equal(facts.size, 2, '两条事件各一行')
  assert.equal(facts.get('session-a_7').category, 'diet')
  assert.equal(facts.get('session-b_7').category, 'diet')
  // 两句话一样 → 抽取器内部的 memo 命中，所以只问了一次；缓存键仍是各按会话分开的
  // （见 scripts/classify-model-test.mjs 的缓存用例）。
  assert.equal(fake.state.calls, 1, '同一段文本的第二次由 memo 回答')

  // 换一段文本：新事件另行问模型，缓存键里的 seq 不混用。
  const second = await bridgeWith(MODEL_CONFIG, fake.fn)
  assert.deepEqual(await second.bridge.sync('session-a', [record(7, { summary: '刷牙漱口第 7 次' })]), { written: 1 })
  assert.deepEqual(await second.bridge.sync('session-b', [record(7, { summary: '刷牙漱口第 8 次' })]), { written: 1 })
  assert.equal(fake.state.calls, 3, '两段不同的文本各问一次')
})

test('超时回落：记录照写，落的是关键词那一份，不抛错', async () => {
  const fake = fakeCompleter(() => new Promise(() => {}))
  const config = resolveConfig({ extractMode: 'model', classifyModel: 'fake-model', extractTimeoutMs: 10 })
  const { bridge } = await bridgeWith(config, fake.fn)
  const outcome = await bridge.sync('session-a', [record(1)])
  assert.deepEqual(outcome, { written: 1 }, '超时不能让这条记录丢掉')
  const row = (await bridge.readFacts({})).records[0]
  assert.equal(row.category, 'clean')
  assert.deepEqual(row.fields, { result: 'pass' })
})

test('completer 抛错回落：记录照写，不抛错', async () => {
  const fake = fakeCompleter(() => {
    throw new Error('upstream 502')
  })
  const { bridge } = await bridgeWith(MODEL_CONFIG, fake.fn)
  assert.deepEqual(await bridge.sync('session-a', [record(1)]), { written: 1 })
  const row = (await bridge.readFacts({})).records[0]
  assert.equal(row.category, 'clean')
  assert.deepEqual(row.fields, { result: 'pass' })
})

test('回包非法回落：validateExtraction 不通过时用关键词结果', async () => {
  const fake = fakeCompleter(NONSENSE)
  const { bridge } = await bridgeWith(MODEL_CONFIG, fake.fn)
  assert.deepEqual(await bridge.sync('session-a', [record(1)]), { written: 1 })
  const row = (await bridge.readFacts({})).records[0]
  assert.equal(row.category, 'clean', '非法回包不得改写分类')
  assert.deepEqual(row.fields, { result: 'pass' })
})

test('开档但没注入 completer：退回关键词，不报错', async () => {
  const { storage, bridge } = await bridgeWith(MODEL_CONFIG)
  assert.deepEqual(await bridge.sync('session-a', [record(1)]), { written: 1 })
  const row = storage.tables.get(TABLE_FACTS).get('session-a_1')
  assert.equal(row.category, 'clean')
  assert.deepEqual(row.fields, { result: 'pass' })
})

test('记忆域声明未变：这一波不碰 DOMAIN_SPEC', () => {
  assert.equal(assertDomainSpec(DOMAIN_SPEC), null)
  assert.deepEqual(Object.keys(DOMAIN_SPEC.tables).sort(), ['facts', 'profile', 'versions'])
})
