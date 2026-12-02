/**
 * 整 value 指纹（`factStamp()`）的回归：库里那一行被戳改、或字段没落盘，判重不许静默跳过。
 *
 * 背景：`writeRecords` 的跳过只凭一条证据——库里那一行按哪一代口径、以什么内容入库的
 * （`syncedSeqs` 里记着那个指纹）。旧指纹有两处可以被绕过：
 *
 * - 文本是"9 个手挑的键拼成一个数组"再 `JSON.stringify`：清单之外的键（旧版本写的、
 *   别处塞进来的、手工改的）不在指纹里，加它、改它、删它都不动指纹，于是 `isSynced()`
 *   认为"库里就是这一行"，被改过的行永远不修正；
 * - 文本取的是 32 位 FNV-1a 的 8 位十六进制：2^32 的空间里挑一份不同的 value 撞到
 *   同一个指纹是可行的，"戳改"因此绕过判重。
 *
 * 现在指纹覆盖整条 value（`stableJson` 递归排序 + sha256 前 16 位），重写时还把
 * "差在哪儿"记成账（`driftStats()`）：值不一样、这一次有而库里没有（丢字段）、库里
 * 有而这一次没有（多出来的键），各是哪些路径、各几次。
 *
 * 这里钉住五件事：
 *
 * - 整条 value 都在指纹里：schema 不认识的键、被丢掉的字段都能让判重失效，重写回来；
 * - 盘上那一行被戳改（绕过 put 直接改）时，重启后的核查认出它并按结论重写；
 * - 重写不是黑箱：`driftStats()` 与日志点名差在哪几个路径；
 * - `fields` 里嵌套对象的键序不是内容（旧指纹会把它当变化，每 turn 重写一次）；
 * - 幂等重放仍然零写、零漂移。
 *
 * Run with `node --test scripts/valueseal-test.mjs` (or `npm test`).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { resolveConfig } from '../lib/config.js'
import {
  DOMAIN_NAME, DOMAIN_SPEC, TABLE_FACTS,
  assertDomainSpec, createMemoryBridge, factKey, factOf, factStamp,
} from '../lib/memory.js'

const config = resolveConfig({})
const FIXED = new Date('2026-11-26T08:00:00.000Z')

/** One projection record, as `lib/fold.js` produces it. */
function record(seq, overrides = {}) {
  return {
    seq,
    time: new Date(Date.parse('2026-11-26T07:00:00.000Z') + seq * 60_000).toISOString(),
    role: 'user',
    category: 'weight',
    subtype: 'weigh',
    about: 'sub',
    fields: { valueKg: 64.8 },
    summary: '今早称了体重 64.8kg',
    frameworkVersion: '1.0.0',
    ...overrides,
  }
}

/** A storageDomain stand-in with the shape the bridge uses. */
function createStorage() {
  const tables = new Map()
  const openDomains = new Map()
  const calls = { puts: 0 }

  const tableHandle = (domainState, spec, name) => {
    let store = tables.get(name)
    if (store === undefined) {
      store = new Map()
      tables.set(name, store)
    }
    const assertReadable = () => {
      if (domainState.closed) {
        throw Object.assign(new Error(`domain '${spec.name}' is closed`), { code: 'closed' })
      }
    }
    return {
      get: (key) => {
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
        calls.puts += 1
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

  return { tables, calls, storageDomain }
}

/** `%s` / `%d` substitution, so a warn line can be matched the way the operator reads it. */
function fill(message, args) {
  let index = 0
  return String(message).replace(/%[sd]/gu, () => String(args[index++] ?? ''))
}

/** A bridge over the stub, already attached and settled; its warnings are kept. */
async function bridgeWith(storage = createStorage()) {
  const warn = []
  const bridge = createMemoryBridge({
    config,
    logger: { info() {}, warn: (message, ...args) => warn.push(fill(message, args)) },
    clock: () => FIXED,
  })
  bridge.attach(storage.storageDomain)
  await bridge.flush()
  return { storage, bridge, warn }
}

/**
 * A second mount over the same already-open domain: what the process looks like after a
 * restart — no evidence table in memory, the rows still on "disk".
 */
async function restartBridge(storage) {
  const warn = []
  const bridge = createMemoryBridge({
    config,
    logger: { info() {}, warn: (message, ...args) => warn.push(fill(message, args)) },
    clock: () => FIXED,
  })
  bridge.attach({
    async open() {
      throw Object.assign(new Error(`domain '${DOMAIN_NAME}' is already open`), { code: 'already-open' })
    },
    get: name => (name === DOMAIN_NAME ? storage.storageDomain.get(name) : undefined),
  })
  await bridge.flush()
  return { bridge, warn }
}

test('the seal is a sixteen-hex digest of the whole value, at every depth', () => {
  const fact = factOf('session-a', record(1), '1.0.0')

  assert.match(factStamp(fact), /^[0-9a-f]{16}$/u, 'sixteen hex digits, not the old eight')
  assert.equal(factStamp(fact), factStamp({ ...fact }), 'construction order is not content')
  assert.notEqual(factStamp(fact), factStamp({ ...fact, summary: '今早称了体重 64.9kg' }))
  assert.notEqual(
    factStamp(fact), factStamp({ ...fact, strayKey: '手工改过' }),
    'a key the fact schema does not know is still part of the seal',
  )
  assert.notEqual(factStamp(fact), factStamp({ ...fact, fields: {} }), 'a dropped field moves the seal')
  assert.notEqual(factStamp(fact), factStamp({ ...fact, frameworkVersion: '2.0.0' }), 'the generation is part of it')

  const nested = { ...fact, fields: { nested: { a: 1, b: 2 } } }
  assert.equal(
    factStamp(nested), factStamp({ ...fact, fields: { nested: { b: 2, a: 1 } } }),
    'nested key order is not content',
  )
  assert.notEqual(factStamp(nested), factStamp({ ...fact, fields: { nested: { a: 1, b: 3 } } }))
})

test('a stored row carrying a key the fold never writes is rewritten, and the key is named', async () => {
  const storage = createStorage()
  const domain = await storage.storageDomain.open(DOMAIN_SPEC)
  const facts = storage.tables.get(TABLE_FACTS)
  // 存量行多带一个键：`FACT_SCHEMA` 只校验已知键，多出来的键照样合法地躺在盘上
  // （旧版本写的、别处塞进来的，或者有人手工改过）。
  await domain.table(TABLE_FACTS).put(factKey('session-a', 1), {
    ...factOf('session-a', record(1), '1.0.0'),
    legacyNote: '手工改过',
  })

  const { bridge: restarted, warn } = await restartBridge(storage)
  assert.deepEqual(
    await restarted.sync('session-a', [record(1)]), { written: 1 },
    'the stray key is inside the seal, so the row is not mistaken for the folded conclusion',
  )
  // 重写后的行必须与 `factOf()` 的产出**逐键相等**——不是手抄一份键表，而是直接比
  // 折叠结论本身。写侧多写一个 v2 字段（lib/facts.js）也不会让这条断言过时。
  const rewritten = facts.get(factKey('session-a', 1))
  assert.deepEqual(
    rewritten,
    factOf('session-a', record(1), '1.0.0'),
    'the rewritten row is exactly the folded conclusion again',
  )
  assert.equal('legacyNote' in rewritten, false, 'the stray key is gone')
  assert.deepEqual(
    restarted.driftStats(), { rows: 1, fields: { legacyNote: 1 } },
    'the key nobody wrote is accounted for, not just counted as a rewrite',
  )
  assert.match(warn.at(-1), /legacyNote \(only in the stored row\)/u, 'the log names the path')
})

test('a stored row edited out of band is detected by the next probe and rewritten', async () => {
  const { storage, bridge } = await bridgeWith()
  const facts = storage.tables.get(TABLE_FACTS)
  const key = factKey('session-a', 1)
  assert.deepEqual(await bridge.sync('session-a', [record(1)]), { written: 1 })

  // 戳改：绕过 `put` 直接改盘上那一行（真实后端里是改文件，这里改的是同一份 Map）。
  facts.set(key, { ...facts.get(key), summary: '手工改成没称过体重' })

  const { bridge: restarted, warn } = await restartBridge(storage)
  assert.deepEqual(await restarted.sync('session-a', [record(1)]), { written: 1 })
  assert.equal(facts.get(key).summary, '今早称了体重 64.8kg', 'the folded conclusion is stored again')
  assert.deepEqual(
    restarted.watermarkStats(), { probes: 1, skipped: 0, rewritten: 1, holes: 0 },
    'the tampered row is rewritten, not skipped as already-synced',
  )
  assert.deepEqual(restarted.driftStats(), { rows: 1, fields: { summary: 1 } })
  assert.match(warn.at(-1), /summary \(different\)/u)
})

test('a field the stored row lost is filled back in, and the loss is named', async () => {
  const storage = createStorage()
  const domain = await storage.storageDomain.open(DOMAIN_SPEC)
  // 落盘时丢了一个字段：上一次写入的 `fields` 没落下（后端丢 undefined、写入被杀在半路）。
  await domain.table(TABLE_FACTS).put(factKey('session-a', 1), {
    ...factOf('session-a', record(1), '1.0.0'),
    fields: {},
  })

  const { bridge: restarted, warn } = await restartBridge(storage)
  assert.deepEqual(await restarted.sync('session-a', [record(1)]), { written: 1 })
  assert.deepEqual(
    storage.tables.get(TABLE_FACTS).get(factKey('session-a', 1)).fields, { valueKg: 64.8 },
    'the field the store lost comes back',
  )
  assert.deepEqual(restarted.driftStats(), { rows: 1, fields: { 'fields.valueKg': 1 } })
  assert.match(warn.at(-1), /fields\.valueKg \(absent from the stored row\)/u)
})

test('a nested key order inside fields is not a change, but a nested value is', async () => {
  const { storage, bridge } = await bridgeWith()
  const seed = record(1, { fields: { nested: { valueKg: 64.8, note: '早上' } } })
  assert.deepEqual(await bridge.sync('session-a', [seed]), { written: 1 })

  const putsAfterSeed = storage.calls.puts
  assert.deepEqual(
    await bridge.sync('session-a', [record(1, { fields: { nested: { note: '早上', valueKg: 64.8 } } })]),
    { written: 0 },
    'the same fact with the nested keys inserted the other way round is not a new conclusion',
  )
  assert.equal(storage.calls.puts, putsAfterSeed)
  assert.deepEqual(bridge.driftStats(), { rows: 0, fields: {} })

  // 换一个值：新结论。账只在核查读到库里那一行时才算得出来（同一个连接上刚写过的行没有
  // 第二次读盘，那是增量写入的前提），所以这里从一个"重启后"的 bridge 上问这笔账。
  const { bridge: restarted } = await restartBridge(storage)
  assert.deepEqual(
    await restarted.sync('session-a', [record(1, { fields: { nested: { note: '早上', valueKg: 65.1 } } })]),
    { written: 1 },
  )
  assert.deepEqual(restarted.driftStats(), { rows: 1, fields: { 'fields.nested.valueKg': 1 } })
})

test('an identical replay writes nothing and has nothing to account for', async () => {
  const { storage, bridge } = await bridgeWith()
  assert.deepEqual(await bridge.sync('session-a', [record(1), record(2)]), { written: 2 })

  const puts = storage.calls.puts
  assert.deepEqual(await bridge.sync('session-a', [record(1), record(2)]), { written: 0 })
  assert.equal(storage.calls.puts, puts, 'a replay over identical rows touches no row')
  assert.deepEqual(bridge.driftStats(), { rows: 0, fields: {} })
  assert.deepEqual(
    bridge.watermarkStats(), { probes: 1, skipped: 2, rewritten: 0, holes: 0 },
    'both rows verify against their own stored content',
  )
})
