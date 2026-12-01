/**
 * 撞键（key collision）回归：库里已有的行不许被新写入静默覆盖。
 *
 * 背景：`safeKeyPart()` 现在是可逆转义（`a:b` → `a_3a_b_`，`a-b` 原样），新写的 key
 * 因此是单射的。但存量库里有用**旧编码**（不安全字符一律折成 `-`）写下的行：会话
 * `a:b` 的旧行与 `a-b` 的 seq 5 都落在 `a-b_5` 上。`writeRecords` 原先只按 key 读写，
 * 撞上这种 key 就直接 `put` —— 旧行连同它那条事实一起消失，一句日志都没有。
 *
 * 这里钉住四件事：
 *
 * - 两个会话在同一个 seq 上互不覆盖（新编码下 key 本来就不同）；
 * - 真撞键（同一个 key 下是**另一条**事实）时报警、旧行原样留着、新行落后缀 key；
 * - 后缀行按 value 里的身份（sessionId + seq）被认出，重启后不会被反复重写；
 * - 同一个身份换了结论时覆盖的是它自己那一行（哪怕那行挂旧编码的 key），不多出第二行。
 *
 * Run with `node --test scripts/keycollide-test.mjs` (or `npm test`).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { resolveConfig } from '../lib/config.js'
import {
  DOMAIN_NAME, DOMAIN_SPEC, TABLE_FACTS,
  assertDomainSpec, createMemoryBridge, factKey, factOf,
} from '../lib/memory.js'

const config = resolveConfig({})
const FIXED = new Date('2026-11-26T08:00:00.000Z')

/** 旧编码给 `a:b` 与 `a-b` 算出的同一个 key（`per-record` 的 key 形状）。 */
const LEGACY_KEY = 'a-b_5'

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
  const calls = { puts: [] }
  const openDomains = new Map()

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
        calls.puts.push({ table: name, key, value })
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

  return { calls, tables, storageDomain }
}

/** A logger that keeps every warning: `[format, ...args]`. */
function loggerOf(warnings) {
  return { info() {}, warn: (format, ...rest) => warnings.push([format, ...rest]) }
}

/** Warnings that report a key that belongs to another fact. */
function collisionWarns(warnings) {
  return warnings.filter(([format]) => String(format).includes('already belongs to'))
}

/** A bridge over the stub, already attached and settled. */
async function bridgeWith(warnings = []) {
  const storage = createStorage()
  const bridge = createMemoryBridge({ config, logger: loggerOf(warnings), clock: () => FIXED })
  bridge.attach(storage.storageDomain)
  await bridge.flush()
  return { storage, bridge }
}

/**
 * A second mount over the same already-open domain: what the process looks like
 * after a restart — the new bridge has no high-water mark, the store has rows.
 */
async function restartBridge(storage, warnings = []) {
  const bridge = createMemoryBridge({ config, logger: loggerOf(warnings), clock: () => FIXED })
  bridge.attach({
    async open() {
      throw Object.assign(new Error(`domain '${DOMAIN_NAME}' is already open`), { code: 'already-open' })
    },
    get: name => (name === DOMAIN_NAME ? storage.storageDomain.get(name) : undefined),
  })
  await bridge.flush()
  return bridge
}

/** A table as key → JSON, for "nothing was rewritten" checks. */
function rowsOf(table) {
  return [...table.entries()].map(([key, value]) => [key, JSON.stringify(value)]).sort()
}

test('two sessions at the same seq get their own keys and neither row is overwritten', async () => {
  const warnings = []
  const { storage, bridge } = await bridgeWith(warnings)
  const facts = storage.tables.get(TABLE_FACTS)

  assert.equal(factKey('a:b', 5), 'a_3a_b_5', 'a colon is escaped, not folded into "-"')
  assert.equal(factKey('a-b', 5), 'a-b_5', 'a dashed id is left alone')

  assert.deepEqual(await bridge.sync('a:b', [record(5)]), { written: 1 })
  assert.deepEqual(await bridge.sync('a-b', [record(5)]), { written: 1 })

  assert.equal(facts.size, 2, 'two facts, two rows')
  assert.equal(facts.get('a_3a_b_5').sessionId, 'a:b')
  assert.equal(facts.get('a-b_5').sessionId, 'a-b', 'the dashed session keeps its own row')

  const read = await bridge.readFacts({})
  assert.deepEqual(
    read.records.map(fact => fact.sessionId).sort(),
    ['a-b', 'a:b'],
    'both facts are readable under their own session',
  )
  assert.equal(collisionWarns(warnings).length, 0, 'distinct keys are not a collision')
})

test('a legacy folded row is reported, left untouched, and the new fact lands on a suffixed key', async () => {
  const warnings = []
  const storage = createStorage()
  const domain = await storage.storageDomain.open(DOMAIN_SPEC)
  const facts = storage.tables.get(TABLE_FACTS)
  // 旧编码残留：key 是 `a-b_5`，里面躺的却是会话 `a:b` 的第 5 条。
  const legacy = factOf('a:b', record(5), '1.0.0')
  await domain.table(TABLE_FACTS).put(LEGACY_KEY, legacy)

  const bridge = await restartBridge(storage, warnings)
  assert.deepEqual(await bridge.sync('a-b', [record(5)]), { written: 1 }, 'the new fact is written')

  const alarm = collisionWarns(warnings)
  assert.equal(alarm.length, 1, 'the collision is reported instead of happening in silence')
  assert.deepEqual(
    alarm[0].slice(1),
    [LEGACY_KEY, 'a:b', '5', 'a-b', 5, 'a-b_5__dup2'],
    'the line names the key and both sides',
  )

  assert.deepEqual(facts.get(LEGACY_KEY), legacy, 'the stored row is byte-for-byte untouched')
  assert.equal(facts.size, 2, 'the new fact is a second row, not an overwrite')

  const moved = facts.get('a-b_5__dup2')
  assert.equal(moved.sessionId, 'a-b')
  assert.equal(moved.seq, 5)
  assert.equal(moved.summary, record(5).summary)
  assert.match('a-b_5__dup2', /^[A-Za-z0-9_-]+$/u, 'the suffixed key still matches what per-record allows')

  assert.deepEqual(
    bridge.watermarkStats(), { probes: 1, skipped: 0, rewritten: 0, holes: 0 },
    'a collision is neither a skip nor an overwrite, and it does not invent a hole',
  )
})

test('the suffixed row is recognized by its value after a restart, not rewritten', async () => {
  const storage = createStorage()
  const domain = await storage.storageDomain.open(DOMAIN_SPEC)
  const facts = storage.tables.get(TABLE_FACTS)
  await domain.table(TABLE_FACTS).put(LEGACY_KEY, factOf('a:b', record(5), '1.0.0'))

  const first = await restartBridge(storage)
  assert.deepEqual(await first.sync('a-b', [record(5)]), { written: 1 })
  const before = rowsOf(facts)

  // 重启：水位是空的，后缀行只能靠 value 里 (sessionId, seq) 被认出来。
  const warnings = []
  const restarted = await restartBridge(storage, warnings)
  const putsMark = storage.calls.puts.length
  assert.deepEqual(await restarted.sync('a-b', [record(5)]), { written: 0 }, 'nothing is written again')
  assert.equal(storage.calls.puts.length, putsMark, 'no put is issued')
  assert.deepEqual(rowsOf(facts), before, 'neither row moves')
  assert.equal(collisionWarns(warnings).length, 0, 'the alarm does not fire again')
  assert.deepEqual(restarted.watermarkStats(), { probes: 1, skipped: 1, rewritten: 0, holes: 0 })

  const read = await restarted.readFacts({})
  assert.equal(read.total, 2, 'both facts are still readable')
})

test('a changed conclusion for a legacy row rewrites that row instead of adding a second one', async () => {
  const storage = createStorage()
  const domain = await storage.storageDomain.open(DOMAIN_SPEC)
  const facts = storage.tables.get(TABLE_FACTS)
  await domain.table(TABLE_FACTS).put(LEGACY_KEY, factOf('a:b', record(5), '1.0.0'))

  const bridge = await restartBridge(storage)
  // 重放：同一个 seq 被重新归类（体重 → 饮食）。
  const reclassified = record(5, {
    category: 'diet',
    subtype: 'lunch',
    fields: { mealType: 'lunch' },
    summary: '午饭吃了两碗面',
  })
  assert.deepEqual(await bridge.sync('a:b', [reclassified]), { written: 1 })

  assert.equal(facts.size, 1, 'one fact stays one row')
  assert.equal(facts.has(factKey('a:b', 5)), false, 'no duplicate appears under the new encoding')
  assert.equal(facts.get(LEGACY_KEY).category, 'diet', 'the row that holds this fact is the one rewritten')
  assert.deepEqual(
    bridge.watermarkStats(), { probes: 1, skipped: 0, rewritten: 1, holes: 0 },
    'the rewrite is counted as one, not as a new row',
  )

  // 同一份结论再重放一次：幂等。
  const before = rowsOf(facts)
  assert.deepEqual(await bridge.sync('a:b', [reclassified]), { written: 0 })
  assert.deepEqual(rowsOf(facts), before)
})

test('re-syncing a batch that is already stored writes nothing', async () => {
  const { storage, bridge } = await bridgeWith()
  const facts = storage.tables.get(TABLE_FACTS)
  const batch = [record(1), record(2, { category: 'diet', subtype: 'lunch' })]
  assert.deepEqual(await bridge.sync('a:b', batch), { written: 2 })
  const before = rowsOf(facts)
  const putsMark = storage.calls.puts.length

  assert.deepEqual(await bridge.sync('a:b', batch), { written: 0 })
  assert.equal(storage.calls.puts.length, putsMark, 'no put is issued for stored rows')
  assert.deepEqual(rowsOf(facts), before, 'nothing is rewritten')
  assert.deepEqual(
    bridge.watermarkStats(), { probes: 1, skipped: 2, rewritten: 0, holes: 0 },
    'the same content is skipped, not rewritten',
  )
})