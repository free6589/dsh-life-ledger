import assert from 'node:assert/strict'
import test from 'node:test'

import { resolveConfig } from '../lib/config.js'
import { TABLE_FACTS, createMemoryBridge, factKey } from '../lib/memory.js'

/**
 * 落盘并发验收：`sync` 注释里写了"串行排队"，这里证明它真排了。
 *
 * 与 `tests/concurrency.test.mjs` 的分工：那边钉纯函数与内存账（目标结项、
 * 行动去重、认知重算），这里钉**落盘写路径**——同一时刻 N 个 sync 在飞，
 * 行不能丢、不能重、seq 钥匙不能撞。
 *
 * 桩是最小版：只实现桥用到的面（open/get/table/put/entries/size/close +
 * putGate 闸门）。完整桩在 `tests/memory.test.mjs`；这里自带是为了不 import
 * 别的测试文件（import 会把它那份用例也跑一遍）。
 *
 * 并发用 `Promise.all` 真并发发起（不是顺序 await）——顺序跑测不出竞争。
 */

const FIXED = new Date('2026-11-26T08:00:00.000Z')
const config = resolveConfig({})

function record(seq, overrides = {}) {
  return {
    seq,
    time: new Date(Date.parse('2026-11-26T07:00:00.000Z') + seq * 60_000).toISOString(),
    role: 'user',
    category: 'weight',
    subtype: 'weigh',
    about: 'sub',
    fields: { valueKg: 64.8 },
    summary: `并发第 ${seq} 条`,
    frameworkVersion: '1.0.0',
    ...overrides,
  }
}

function createStorage() {
  const tables = new Map()
  const calls = { opens: 0, puts: [] }
  const openDomains = new Map()
  const state = { putGate: null }
  const tableHandle = name => {
    let store = tables.get(name)
    if (store === undefined) {
      store = new Map()
      tables.set(name, store)
    }
    return {
      get: key => store.get(key),
      entries: () => store.entries(),
      get size() { return store.size },
      async put(key, value) {
        if (state.putGate !== null) await state.putGate()
        calls.puts.push({ table: name, key })
        store.set(key, value)
      },
    }
  }
  const storageDomain = {
    async open(spec) {
      calls.opens += 1
      if (openDomains.has(spec.name)) throw new Error(`domain '${spec.name}' is already open`)
      const handle = { name: spec.name, table: tableHandle, async close() { openDomains.delete(spec.name) } }
      openDomains.set(spec.name, handle)
      for (const name of Object.keys(spec.tables)) {
        if (!tables.has(name)) tables.set(name, new Map())
      }
      return handle
    },
    get: name => openDomains.get(name),
  }
  return { calls, tables, state, storageDomain }
}

async function bridgeWith(storage) {
  const bridge = createMemoryBridge({ config, logger: { info() {}, warn() {} }, clock: () => FIXED })
  bridge.attach(storage.storageDomain)
  await bridge.flush()
  return bridge
}

function settle() {
  return new Promise(resolve => setImmediate(resolve))
}

test('十个 sync 真并发：30 行全落地，钥匙无一重复', async () => {
  const storage = createStorage()
  const bridge = await bridgeWith(storage)
  // 一半同属主（seq 分段不重叠），一半各属主——两种判重都走到。
  const batches = []
  for (let i = 0; i < 5; i += 1) {
    batches.push(['session-race', [i * 3 + 1, i * 3 + 2, i * 3 + 3].map(seq => record(seq))])
  }
  for (let i = 0; i < 5; i += 1) {
    const session = `session-race-${i}`
    batches.push([session, [record(1), record(2), record(3)]])
  }
  const outcomes = await Promise.all(batches.map(([session, rows]) => bridge.sync(session, rows)))
  for (const outcome of outcomes) assert.equal(outcome?.written, 3, '每批 3 行，全写进去')
  await bridge.flush()
  const exported = await bridge.exportFacts({})
  assert.equal(exported.ok, true)
  assert.equal(exported.facts.length, 30, '一行不少')
  const ids = exported.facts.map(fact => fact.id)
  assert.equal(new Set(ids).size, 30, '钥匙无一重复')
})

test('闸门拦住盘面时：两批 sync 照样串行，不交错、不丢', async () => {
  const storage = createStorage()
  const bridge = await bridgeWith(storage)
  let release
  const gate = new Promise(done => { release = done })
  storage.state.putGate = () => gate
  const first = bridge.sync('session-gate', [record(1), record(2), record(3)])
  await settle()
  await settle()
  const second = bridge.sync('session-gate', [record(4), record(5), record(6)])
  await settle()
  await settle()
  release()
  storage.state.putGate = null
  const [a, b] = await Promise.all([first, second])
  assert.equal(a?.written, 3)
  assert.equal(b?.written, 3)
  // 串行的证据：第一批的三个 put 全在第二批之前，没有交错。
  const keys = storage.calls.puts.filter(call => call.table === TABLE_FACTS).map(call => call.key)
  const expectedA = [1, 2, 3].map(seq => factKey('session-gate', seq))
  const expectedB = [4, 5, 6].map(seq => factKey('session-gate', seq))
  assert.deepEqual(keys, [...expectedA, ...expectedB], '整批 A 落完才轮到整批 B')
})

test('写飞着的时候读：不抛，落定之后数得对', async () => {
  const storage = createStorage()
  const bridge = await bridgeWith(storage)
  const writes = []
  for (let i = 0; i < 5; i += 1) {
    writes.push(bridge.sync(`session-rw-${i}`, [record(1), record(2)]))
  }
  // 读与写同一时刻在飞：读只承诺"不炸"，不承诺看到一半还是全部。
  const reads = await Promise.all([
    bridge.readFacts({}),
    bridge.exportFacts({}),
    bridge.readFacts({ category: 'weight' }),
  ])
  for (const read of reads) assert.ok(read !== null && typeof read === 'object', '读不能抛')
  await Promise.all(writes)
  await bridge.flush()
  const final = await bridge.exportFacts({})
  assert.equal(final.ok, true)
  assert.equal(final.facts.length, 10, '落定之后一行不少')
})
