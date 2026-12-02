/**
 * Offline checks for the cross-session memory store: the declared domain, the
 * three hand-written record schemas, the key encoding the `per-record` layout
 * forces, and the bridge that writes/reads through `ctx.storageDomain`.
 *
 * The storage stub mirrors the parts of the real facility the bridge depends on
 * (open → table handle with get/put/entries/size, close, schema validation at
 * the durable boundary). What it cannot prove is the real backend: that the unit
 * lands under `~/.dsh/storages`, that a malformed document is moved aside by
 * `backupRecord`, and cross-process visibility — those need the installed plugin
 * in a running Host.
 *
 * Run with `node --test scripts/memory-test.mjs`.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { format } from 'node:util'

import { resolveConfig } from '../lib/config.js'
import { createLedgerProjection } from '../lib/fold.js'
import {
  DOMAIN_NAME, DOMAIN_SPEC, FACT_SCHEMA, MEMORY_DOMAIN_VERSION, PROFILE_KEY, PROFILE_SCHEMA,
  TABLE_FACTS, TABLE_PROFILE, TABLE_VERSIONS, VERSION_SCHEMA,
  assertDomainSpec, caliberFingerprint, caliberParts, createMemoryBridge, decodeKeyPart, factKey,
  factOf, frameworkHash, hasVersion, profileCaliberMatches, profileEvidence, safeKeyPart,
  versionEvidence, versionKey,
} from '../lib/memory.js'
import { deriveProfile } from '../lib/profile.js'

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
function createStorage({ failOpen = false } = {}) {
  const tables = new Map()
  const calls = { opens: 0, closes: 0, puts: [], deletes: [], gets: [], scans: [] }
  const opened = []
  const openDomains = new Map()
  // `openGate` / `putGate` let a test hold the store still at exactly the window it
  // cares about (an open in flight, a put in flight) and then decide when it lands.
  // `failPutsAfter` fails the store from the n-th put on, so a batch can be broken
  // halfway instead of at its first row.
  const state = { failPuts: false, failPutsAfter: null, openGate: null, putGate: null }

  const tableHandle = (domainState, spec, name) => {
    let store = tables.get(name)
    if (store === undefined) {
      store = new Map()
      tables.set(name, store)
    }
    // Mirrors @deepseek-ai/dsh-storage-domain: after close, every table access
    // throws DomainError('closed', ...).
    const assertReadable = () => {
      if (domainState.closed) {
        throw Object.assign(new Error(`domain '${spec.name}' is closed`), { code: 'closed' })
      }
    }
    return {
      get: key => {
        assertReadable()
        calls.gets.push({ table: name, key })
        return store.get(key)
      },
      keys: () => {
        assertReadable()
        return store.keys()
      },
      entries: () => {
        assertReadable()
        calls.scans.push({ table: name })
        return store.entries()
      },
      get size() {
        assertReadable()
        return store.size
      },
      async put(key, value) {
        assertReadable()
        if (state.putGate !== null) await state.putGate()
        // The unit can be closed while a put is in flight; the real backend then
        // refuses the write, so the stub refuses it too.
        assertReadable()
        // `failPutsAfter` counts facts only: opening the domain already writes the
        // profile row, and a batch that must break halfway is about the fact rows.
        const factsLanded = calls.puts.filter(call => call.table === TABLE_FACTS).length
        const breakNow = state.failPuts
          || (state.failPutsAfter !== null && name === TABLE_FACTS && factsLanded >= state.failPutsAfter)
        if (breakNow) throw Object.assign(new Error('writing the unit failed'), { code: 'io' })
        spec.tables[name].valueSchema.parse(value)
        calls.puts.push({ table: name, key, value })
        store.set(key, value)
      },
      async delete(key) {
        assertReadable()
        calls.deletes.push({ table: name, key })
        return store.delete(key)
      },
    }
  }

  const storageDomain = {
    async open(spec) {
      calls.opens += 1
      if (failOpen) throw Object.assign(new Error('vm-1: backend "json" is not registered'), { code: 'backend-not-found' })
      const problem = assertDomainSpec(spec)
      if (problem !== null) throw new Error(problem)
      if (openDomains.has(spec.name)) {
        throw Object.assign(new Error(`domain '${spec.name}' is already open`), { code: 'already-open' })
      }
      if (state.openGate !== null) await state.openGate()
      opened.push(spec)
      for (const name of Object.keys(spec.tables)) tables.set(name, new Map())
      const domainState = { closed: false }
      const handle = {
        name: spec.name,
        table: name => tableHandle(domainState, spec, name),
        async close() {
          domainState.closed = true
          calls.closes += 1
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

  return { calls, tables, opened, state, storageDomain }
}

/** A bridge over the stub, already attached and settled. */
async function bridgeWith(overrides = {}) {
  const storage = createStorage(overrides.storage)
  const bridge = createMemoryBridge({
    config: { ...config, ...overrides.config },
    logger: { info() {}, warn() {} },
    clock: () => FIXED,
  })
  if (overrides.attach !== false) bridge.attach(storage.storageDomain)
  await bridge.flush()
  return { storage, bridge }
}

/**
 * A second mount over the same already-open domain: what the process looks like
 * after a restart — the new bridge has no high-water mark, the store has rows.
 */
async function restartBridge(storage, logger = { info() {}, warn() {} }) {
  const bridge = createMemoryBridge({ config, logger, clock: () => FIXED })
  bridge.attach({
    async open() {
      throw Object.assign(new Error(`domain '${DOMAIN_NAME}' is already open`), { code: 'already-open' })
    },
    get: name => (name === DOMAIN_NAME ? storage.storageDomain.get(name) : undefined),
  })
  await bridge.flush()
  return bridge
}

/** The store calls made after `mark`, for one table. */
function callsSince(calls, mark, table) {
  return calls.slice(mark).filter(call => call.table === table)
}

/** A promise plus the resolver that lets the store go on. */
function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

/** Let every pending microtask (and one full turn) run: the queue reaches the gate. */
function settle() {
  return new Promise(resolve => setImmediate(resolve))
}

/** A table as key → JSON, for "nothing was rewritten" checks. */
function rowsOf(table) {
  return [...table.entries()].map(([key, value]) => [key, JSON.stringify(value)]).sort()
}

test('the domain declares three tables, a per-record layout and backup-and-skip', () => {
  assert.equal(DOMAIN_NAME, 'life_ledger_memory')
  assert.equal(MEMORY_DOMAIN_VERSION, 1)
  assert.equal(assertDomainSpec(DOMAIN_SPEC), null, 'the declaration passes the shape check')
  assert.deepEqual(Object.keys(DOMAIN_SPEC.tables), [TABLE_FACTS, TABLE_PROFILE, TABLE_VERSIONS])
  assert.equal(DOMAIN_SPEC.layout, 'per-record')
  assert.equal(DOMAIN_SPEC.invalidRecords, 'backup-and-skip')
  assert.equal(DOMAIN_SPEC.global, undefined, 'no global slot is declared')
  assert.equal(Object.isFrozen(DOMAIN_SPEC), false, 'the spec is a plain object the facility can read')
})

test('the domain shape check rejects the mistakes the real facility rejects', () => {
  assert.match(assertDomainSpec({ ...DOMAIN_SPEC, name: 'life-ledger-memory' }), /must match/u)
  assert.match(assertDomainSpec({ ...DOMAIN_SPEC, version: -1 }), /non-negative integer/u)
  assert.match(assertDomainSpec({ ...DOMAIN_SPEC, version: 1.5 }), /non-negative integer/u)
  assert.match(assertDomainSpec({ ...DOMAIN_SPEC, layout: 'rows' }), /layout/u)
  assert.match(assertDomainSpec({ ...DOMAIN_SPEC, invalidRecords: 'skip' }), /invalidRecords/u)
  assert.match(assertDomainSpec({ ...DOMAIN_SPEC, global: { schema: FACT_SCHEMA, initial: {} } }), /global slot/u)
  assert.match(assertDomainSpec({ ...DOMAIN_SPEC, tables: { bad: { valueSchema: {} } } }), /valueSchema/u)
  assert.match(assertDomainSpec({ ...DOMAIN_SPEC, tables: { 'Bad-Name': { valueSchema: FACT_SCHEMA } } }), /must match/u)
})

test('the fact schema accepts a folded record and names what it rejects', () => {
  const fact = factOf('session-a', record(3), '1.0.0')
  // v2 契约：v1 十键仍在顶层原样保留，另加十四项可追溯字段（lib/facts.js）。
  // 这里逐键钉死，任何一侧被悄悄改动都会红。
  assert.deepEqual(fact, {
    // —— v1 十键 ——
    sessionId: 'session-a',
    seq: 3,
    time: record(3).time,
    category: 'weight',
    subtype: 'weigh',
    role: 'user',
    about: 'sub',
    fields: { valueKg: 64.8 },
    summary: '今早称了体重 64.8kg',
    frameworkVersion: '1.0.0',
    // —— v2 增量 ——
    modelVersion: 2,
    id: 'f_a_3',
    source: 'user-message',
    sourceRef: { kind: 'session' },
    recordedAt: record(3).time,
    validFrom: record(3).time,
    validTo: null,
    confidence: 0.5,
    epistemic: 'extracted',
    confirmed: false,
    revisions: [],
    lifecycle: 'active',
    supersededBy: null,
    entities: [],
  })
  assert.equal(FACT_SCHEMA.parse(fact), fact, 'a valid fact parses to itself')

  const cases = [
    [{ ...fact, sessionId: '' }, /sessionId/u],
    [{ ...fact, seq: -1 }, /seq/u],
    [{ ...fact, time: 'noon' }, /time/u],
    [{ ...fact, category: '' }, /category/u],
    [{ ...fact, subtype: undefined }, /subtype/u],
    [{ ...fact, role: 'system' }, /role/u],
    [{ ...fact, about: 'chief' }, /about/u],
    [{ ...fact, fields: [] }, /fields/u],
    [{ ...fact, summary: 42 }, /summary/u],
    [{ ...fact, frameworkVersion: '' }, /frameworkVersion/u],
    [null, /must be an object/u],
  ]
  for (const [value, pattern] of cases) {
    assert.throws(() => FACT_SCHEMA.parse(value), pattern)
  }
})

test('the fact builder fills what the fold may omit', () => {
  const bare = { seq: 0, time: FIXED.toISOString(), role: 'assistant', category: 'other', summary: '' }
  const fact = factOf('session-b', bare, '2.0.0')
  assert.equal(fact.subtype, 'general')
  assert.equal(fact.about, 'unknown')
  assert.deepEqual(fact.fields, {})
  assert.equal(fact.frameworkVersion, '2.0.0', 'the configured version is the fallback stamp')
  // v2：assistant 行的默认来源是 assistant-message，认识论默认取最保守的
  // extracted——没有证据表明它是用户明说的，就不标 stated。
  assert.equal(fact.source, 'assistant-message')
  assert.equal(fact.epistemic, 'extracted')
  assert.equal(fact.lifecycle, 'active')
  // recordedAt 取这条记录自己的时刻，不是写入这一刻。
  assert.equal(fact.recordedAt, FIXED.toISOString())
})

test('the profile schema accepts a derived profile and rejects a broken one', () => {
  const profile = { ...deriveProfile([factOf('session-a', record(1), '1.0.0')], config, FIXED), counts: { facts: 1, sessions: 1, weightSamples: 1 } }
  assert.equal(PROFILE_SCHEMA.parse(profile), profile)

  assert.throws(() => PROFILE_SCHEMA.parse({ ...profile, weight: undefined }), /weight/u)
  assert.throws(() => PROFILE_SCHEMA.parse({ ...profile, weight: { latestKg: 'heavy' } }), /latestKg/u)
  assert.throws(() => PROFILE_SCHEMA.parse({ ...profile, release: { ...profile.release, state: 'paused' } }), /release.state/u)
  assert.throws(() => PROFILE_SCHEMA.parse({ ...profile, score: { balance: 'x' } }), /score.balance/u)
  assert.throws(() => PROFILE_SCHEMA.parse({ ...profile, violations: { confess: -1, caught: 0, unknown: 0, total: 0 } }), /violations.confess/u)
  assert.throws(() => PROFILE_SCHEMA.parse({ ...profile, health: { flags: [1] } }), /health.flags/u)
  assert.throws(() => PROFILE_SCHEMA.parse({ ...profile, updatedAt: '' }), /updatedAt/u)
})

test('the version schema pins the framework snapshot per generation', () => {
  const row = {
    version: '1.0.0',
    frameworkHash: frameworkHash(config.framework),
    framework: { ...config.framework },
    methodPath: '/x/docs/METHOD.md',
    createdAt: FIXED.toISOString(),
  }
  assert.equal(VERSION_SCHEMA.parse(row), row)
  assert.match(frameworkHash(config.framework), /^[0-9a-f]{8}$/u)
  assert.notEqual(frameworkHash(config.framework), frameworkHash({ ...config.framework, identity: 'changed' }), 'the hash notices an edited framework')
  assert.throws(() => VERSION_SCHEMA.parse({ ...row, version: '' }), /version/u)
  assert.throws(() => VERSION_SCHEMA.parse({ ...row, framework: 'text' }), /framework/u)
  assert.throws(() => VERSION_SCHEMA.parse({ ...row, createdAt: 'now' }), /createdAt/u)
})

test('keys are encoded once, for the layout the backend enforces', () => {
  // per-record keys must match [a-zA-Z0-9_-]+
  assert.match(factKey('session-abcdef12-3456', 7), /^session-abcdef12-3456_7$/u, 'a plain id is left alone')
  assert.equal(factKey('session:a/b', 1), 'session_3a_a_2f_b_1', 'unsafe characters are escaped, not folded into "-"')
  assert.equal(versionKey('1.0.0'), '1_2e_0_2e_0')
  assert.equal(versionKey('2.0.0-beta.1'), '2_2e_0_2e_0-beta_2e_1')
  assert.equal(safeKeyPart('a b:c'), 'a_20_b_3a_c')
  for (const key of [factKey('session-a', 0), versionKey('1.0.0'), PROFILE_KEY]) {
    assert.match(key, /^[A-Za-z0-9_-]+$/u, `${key} must be a legal per-record key`)
  }
})

test('a key part round-trips, and two different sessions never share a key', () => {
  // 往返：编码 → 解码回到原文，含分隔符、特殊字符与非 ASCII。
  for (const raw of ['session-a', 'a_b', 'a:b', 'a b', 'a-b', '中文 id', 'a_3a_b', 'x'.repeat(200)]) {
    assert.equal(decodeKeyPart(safeKeyPart(raw)), raw, `${raw} must survive the round trip`)
  }

  // 单射：旧编码把 `a:b` 与 `a-b`、`a b` 都折成 `a-b`，两条事实因此静默串成一行。
  assert.notEqual(factKey('a:b', 5), factKey('a-b', 5))
  assert.notEqual(factKey('a b', 5), factKey('a-b', 5))
  assert.notEqual(factKey('a_b', 5), factKey('a', 5))

  // key 的最后一个 `_` 永远是 seq 分隔符：片段里的 `_` 都已转义，从右边切得开。
  const key = factKey('a_b', 5)
  const at = key.lastIndexOf('_')
  assert.equal(key.slice(at + 1), '5')
  assert.equal(decodeKeyPart(key.slice(0, at)), 'a_b')

  // 存量 key：旧编码留下的片段没有任何转义可分，原样返回，不猜也不炸。
  assert.equal(decodeKeyPart('session-a'), 'session-a')
  assert.equal(decodeKeyPart('1-0-0'), '1-0-0')

  // 片段不合法时不返回一个猜出来的 key：那会与真实 seq 撞键、也让水位把坏记录当成已写。
  assert.throws(() => factKey('', 1), /session id/u)
  for (const seq of [-1, 1.5, undefined, null, '3']) {
    assert.throws(() => factKey('session-a', seq), /non-negative integer/u, `seq ${String(seq)} must be refused`)
  }
  assert.throws(() => versionKey(''), /non-empty version/u)
})

test('the bridge opens the domain, writes facts idempotently and refreshes the profile', async () => {
  const { storage, bridge } = await bridgeWith()
  assert.equal(bridge.status, 'ready')
  assert.equal(storage.calls.opens, 1)

  const records = [record(1), record(2, { category: 'diet', subtype: 'lunch', fields: { mealType: 'lunch' }, summary: '午饭吃了两碗面' })]
  const first = await bridge.sync('session-a', records)
  assert.deepEqual(first, { written: 2 })
  assert.equal(storage.tables.get(TABLE_FACTS).size, 2)

  const replay = await bridge.sync('session-a', records)
  assert.deepEqual(replay, { written: 0 }, 'the same seq never double-puts')

  const profile = storage.tables.get(TABLE_PROFILE).get(PROFILE_KEY)
  assert.equal(profile.counts.facts, 2)
  assert.equal(profile.counts.sessions, 1)
  assert.equal(profile.weight.latestKg, 64.8)
  assert.deepEqual(bridge.stats(), { status: 'ready', error: null, facts: 2, sessions: 1 })

  const versions = storage.tables.get(TABLE_VERSIONS)
  assert.equal(versions.size, 1)
  const version = versions.get(versionKey(config.frameworkVersion))
  assert.equal(version.version, config.frameworkVersion)
  assert.equal(version.methodPath, config.detailDoc, 'the row records which document the rules live in')
  // A second sync must not rewrite the version row (createdAt stays the first write).
  await bridge.sync('session-a', [record(3)])
  assert.equal(versions.get(versionKey(config.frameworkVersion)).createdAt, version.createdAt)
})

test('a version row left under the old key encoding is recognized, not duplicated', async () => {
  const storage = createStorage()
  const domain = await storage.storageDomain.open(DOMAIN_SPEC)
  // 旧编码把 `1.0.0` 折成 `1-0-0`：存量库里那一行的 key 与新编码算出来的不是同一个。
  const legacyKey = config.frameworkVersion.replace(/[^A-Za-z0-9_-]/gu, '-')
  assert.notEqual(legacyKey, versionKey(config.frameworkVersion), 'the two encodings really do differ')
  const legacyRow = {
    version: config.frameworkVersion,
    frameworkHash: frameworkHash(config.framework),
    framework: { ...config.framework },
    methodPath: 'legacy/METHOD.md',
    createdAt: '2026-01-01T00:00:00.000Z',
  }
  await domain.table(TABLE_VERSIONS).put(legacyKey, legacyRow)

  const bridge = await restartBridge(storage)
  assert.equal(bridge.status, 'ready')
  assert.equal(hasVersion(domain, config.frameworkVersion), true, 'the row is found by its version, not by its key')
  assert.deepEqual(await bridge.sync('session-a', [record(1)]), { written: 1 })

  const versions = storage.tables.get(TABLE_VERSIONS)
  assert.equal(versions.size, 1, 'the same version never lands as a second row')
  assert.equal(versions.get(legacyKey).createdAt, legacyRow.createdAt, 'the first write time is kept')
  assert.equal(versions.get(legacyKey).methodPath, 'legacy/METHOD.md', 'the stored row is not overwritten')
})

test('a second sync asks the store nothing about the seqs it already wrote', async () => {
  const { storage, bridge } = await bridgeWith()
  const facts = storage.tables.get(TABLE_FACTS)
  const records = [record(1), record(2), record(3)]

  assert.deepEqual(await bridge.sync('session-a', records), { written: 3 })
  assert.equal(facts.size, 3)

  // 水位落在 3 之后，老 seq 连一次 get 都不该再问。
  const getsMark = storage.calls.gets.length
  const putsMark = storage.calls.puts.length
  assert.deepEqual(await bridge.sync('session-a', [...records, record(4)]), { written: 1 })
  assert.equal(callsSince(storage.calls.gets, getsMark, TABLE_FACTS).length, 0, 'no get per already-stored seq')
  assert.equal(callsSince(storage.calls.puts, putsMark, TABLE_FACTS).length, 1, 'only the new seq is written')
  assert.equal(facts.size, 4)

  // 幂等：整批重放既不改行，也不碰库。
  const before = rowsOf(facts)
  const replayGets = storage.calls.gets.length
  const replayPuts = storage.calls.puts.length
  assert.deepEqual(await bridge.sync('session-a', [...records, record(4)]), { written: 0 })
  assert.deepEqual(rowsOf(facts), before, 'a replay leaves every row byte-identical')
  assert.equal(callsSince(storage.calls.gets, replayGets, TABLE_FACTS).length, 0)
  assert.equal(callsSince(storage.calls.puts, replayPuts, TABLE_FACTS).length, 0)

  // 倒着给的 seq 也要都落盘：水位是前缀语义，不该被输入顺序带偏。
  assert.deepEqual(await bridge.sync('session-b', [record(2), record(1)]), { written: 2 })
  assert.deepEqual(
    [...facts.keys()].filter(key => key.startsWith('session-b_')).sort(),
    ['session-b_1', 'session-b_2'],
  )
})

test('a fresh bridge verifies the stored line once instead of re-checking every row', async () => {
  const { storage, bridge } = await bridgeWith()
  const records = [record(1), record(2), record(3)]
  assert.deepEqual(await bridge.sync('session-a', records), { written: 3 })
  const facts = storage.tables.get(TABLE_FACTS)
  const before = rowsOf(facts)

  const restarted = await restartBridge(storage)
  assert.equal(restarted.status, 'ready')
  const getsMark = storage.calls.gets.length
  const scansMark = storage.calls.scans.length
  const putsMark = storage.calls.puts.length
  assert.deepEqual(await restarted.sync('session-a', records), { written: 0 }, 'the batch is already in the store')
  assert.equal(callsSince(storage.calls.gets, getsMark, TABLE_FACTS).length, 0, 'no get per stored seq')
  assert.equal(
    callsSince(storage.calls.scans, scansMark, TABLE_FACTS).length, 1,
    'one continuity pass over the table, not one probe per record',
  )
  assert.equal(callsSince(storage.calls.puts, putsMark, TABLE_FACTS).length, 0)
  assert.deepEqual(rowsOf(facts), before, 'nothing is rewritten')
  assert.deepEqual(restarted.watermarkStats(), { probes: 1, skipped: 3, rewritten: 0, holes: 0 })

  // 新 seq 只写自己，而且水位已经立住，不必再核一遍。
  const secondGets = storage.calls.gets.length
  assert.deepEqual(await restarted.sync('session-a', [...records, record(4)]), { written: 1 })
  assert.equal(callsSince(storage.calls.gets, secondGets, TABLE_FACTS).length, 0)
  assert.deepEqual(restarted.watermarkStats(), { probes: 1, skipped: 6, rewritten: 0, holes: 0 }, 'no second probe')
  assert.equal(facts.size, 4)
})

test('a row missing under the stored prefix is filled, counted and logged', async () => {
  const warnings = []
  const logger = { info() {}, warn: (format, ...rest) => warnings.push([format, ...rest]) }
  const storage = createStorage()
  const bridge = createMemoryBridge({ config, logger, clock: () => FIXED })
  bridge.attach(storage.storageDomain)
  await bridge.flush()

  const records = [record(1), record(2), record(3), record(4)]
  assert.deepEqual(await bridge.sync('session-a', records), { written: 4 })
  const facts = storage.tables.get(TABLE_FACTS)

  // 真库在 open 时会把坏记录挪到 `.bak.*`：那一行就此缺了，最大 seq 却还在。
  // 老做法（`get` 最大 seq 命中就整批跳过）会把缺的这行永久盖住，还一句日志都不留。
  facts.delete(factKey('session-a', 2))
  const warningsBefore = warnings.length
  const restarted = await restartBridge(storage, logger)

  assert.deepEqual(await restarted.sync('session-a', records), { written: 1 }, 'only the missing row is written')
  assert.ok(facts.has(factKey('session-a', 2)), 'the hole is filled')
  assert.equal(facts.size, 4, 'the row count is back to four')
  assert.equal(facts.get(factKey('session-a', 2)).summary, record(2).summary, 'the refilled row carries the fact')
  assert.deepEqual(restarted.watermarkStats(), { probes: 1, skipped: 3, rewritten: 0, holes: 1 })

  const alarm = warnings.slice(warningsBefore).filter(([format]) => String(format).includes('missing'))
  assert.equal(alarm.length, 1, 'the hole is reported instead of being skipped in silence')
  assert.deepEqual(alarm[0].slice(1), ['session-a', 1, 2, 4, 1], 'one row, seqs 2..4, prefix stops at 1')

  // 补完之后水位接上了：同样的批重放一行都不写。
  assert.deepEqual(await restarted.sync('session-a', records), { written: 0 })
  assert.equal(facts.size, 4)
})

test('a record that arrives below the verified span is written, not skipped', async () => {
  const { storage, bridge } = await bridgeWith()
  const facts = storage.tables.get(TABLE_FACTS)

  // 投影从 seq 2 起（更老的已被 maxRecords 裁掉），水位只立在核过的这一段上。
  assert.deepEqual(await bridge.sync('session-a', [record(2), record(3)]), { written: 2 })
  assert.equal(facts.size, 2)

  // 折又给出 seq 1（投影重算后窗口变宽）：它比核过的段更老，没有证据，只能照写。
  assert.deepEqual(await bridge.sync('session-a', [record(1), record(2), record(3)]), { written: 1 })
  assert.ok(facts.has(factKey('session-a', 1)), 'the older seq is not skipped by a newer watermark')
  assert.equal(facts.size, 3)
  assert.deepEqual(bridge.watermarkStats(), { probes: 1, skipped: 2, rewritten: 0, holes: 0 })
})

/**
 * 内存里的水位不是权威读数。`syncedSeqs` 只说"上次读数以来我们写过什么"，而盘面随时
 * 会被另一个会话、另一代 bridge、或 backend 的 backup-and-skip 改动。行数（`facts.size`）
 * 与上次读数不等就是"盘面被动过"的证据：这时候必须重读盘面再判重——只信内存表，它会替
 * 一条盘面上已经没有的事实作证，那几行就永久留在库外。
 */
test('a row deleted behind the bridge is refilled instead of being trusted from the memory map', async () => {
  const warnings = []
  const logger = { info() {}, warn: (format, ...rest) => warnings.push([format, ...rest]) }
  const storage = createStorage()
  const bridge = createMemoryBridge({ config, logger, clock: () => FIXED })
  bridge.attach(storage.storageDomain)
  await bridge.flush()
  const facts = storage.tables.get(TABLE_FACTS)
  const records = [record(1), record(2), record(3), record(4)]

  assert.deepEqual(await bridge.sync('session-a', records), { written: 4 })
  assert.deepEqual(
    bridge.watermarkAudit(), { resyncs: 0, scanned: 0, adopted: 0, dropped: 0 },
    'the first verification of a fresh owner is not a disagreement',
  )

  // 这一行在 bridge 背后消失了（另一代会话删行、backend 把坏记录挪去 .bak）：内存表还说它在。
  facts.delete(factKey('session-a', 3))
  assert.equal(facts.size, 3)
  const warningsBefore = warnings.length

  assert.deepEqual(
    await bridge.sync('session-a', records), { written: 1 },
    'the vanished row is written again, not skipped on a stale memory map',
  )
  assert.equal(facts.get(factKey('session-a', 3))?.summary, record(3).summary, 'the row is back in the store')
  assert.equal(facts.size, 4)
  assert.deepEqual(
    bridge.watermarkAudit(), { resyncs: 1, scanned: 3, adopted: 0, dropped: 1 },
    'one authoritative re-read: three rows on the plate, one of them gone from where the memory map had it',
  )
  assert.deepEqual(
    bridge.watermarkStats(), { probes: 2, skipped: 3, rewritten: 0, holes: 1 },
    'the re-read counts as a verification pass, and the missing row as a hole this write filled',
  )
  const reported = warnings.slice(warningsBefore)
  assert.deepEqual(
    reported.filter(([format]) => String(format).includes('no longer match')).map(([, ...rest]) => rest),
    [[3, 1, 0]],
    'the disagreement is reported with its counts, not swallowed',
  )
  assert.equal(
    reported.filter(([format]) => String(format).includes('missing')).length, 1,
    'the hole keeps its own warning',
  )

  // 补完之后两边一致：同样的批一行都不再写，也不再重读。
  assert.deepEqual(await bridge.sync('session-a', records), { written: 0 })
  assert.deepEqual(bridge.watermarkAudit(), { resyncs: 1, scanned: 3, adopted: 0, dropped: 1 })
  assert.deepEqual(bridge.watermarkStats(), { probes: 2, skipped: 7, rewritten: 0, holes: 1 })
})

test('a row another writer added under the same owner is adopted instead of being written twice', async () => {
  const { storage, bridge } = await bridgeWith()
  const facts = storage.tables.get(TABLE_FACTS)
  assert.deepEqual(await bridge.sync('session-a', [record(1), record(2)]), { written: 2 })

  // 另一个 bridge（同一个 domain、同一个属主）写了 seq 3：本 bridge 的内存表里没有这一条。
  facts.set(factKey('session-a', 3), factOf('session-a', record(3), config.frameworkVersion))
  assert.equal(facts.size, 3)

  const putsMark = storage.calls.puts.length
  assert.deepEqual(
    await bridge.sync('session-a', [record(1), record(2), record(3)]), { written: 0 },
    'the row is already on the plate; it is adopted as evidence, not written over',
  )
  assert.equal(callsSince(storage.calls.puts, putsMark, TABLE_FACTS).length, 0)
  assert.equal(facts.size, 3, 'the fact never lands as a second row')
  assert.deepEqual(bridge.watermarkAudit(), { resyncs: 1, scanned: 3, adopted: 1, dropped: 0 })
  assert.deepEqual(bridge.watermarkStats(), { probes: 2, skipped: 3, rewritten: 0, holes: 0 })
})

test('a seq that vanished while the batch did not mention it is forgotten, then written when it returns', async () => {
  const { storage, bridge } = await bridgeWith()
  const facts = storage.tables.get(TABLE_FACTS)
  assert.deepEqual(await bridge.sync('session-a', [record(1), record(2), record(3)]), { written: 3 })

  facts.delete(factKey('session-a', 2))
  // 这一批没有 seq 2（账页把它裁掉了）：没有可补的行，但内存表必须忘掉它。
  assert.deepEqual(await bridge.sync('session-a', [record(1), record(3)]), { written: 0 })
  assert.deepEqual(bridge.watermarkAudit(), { resyncs: 1, scanned: 2, adopted: 0, dropped: 1 })

  // 它又回来了（投影窗口变宽）：盘面上没有它，凭"这个 seq 写过"跳过就是把它留在库外。
  assert.deepEqual(await bridge.sync('session-a', [record(1), record(2), record(3)]), { written: 1 })
  assert.equal(facts.get(factKey('session-a', 2))?.summary, record(2).summary, 'the forgotten seq is written again')
  assert.equal(facts.size, 3)
})

test('an explicit re-read catches a row replaced while the row count stayed the same', async () => {
  const { storage, bridge } = await bridgeWith()
  const facts = storage.tables.get(TABLE_FACTS)
  assert.deepEqual(await bridge.sync('session-a', [record(1), record(2), record(3)]), { written: 3 })

  // 同一行被另一代按别的结论覆盖了：行数没变，"行数对不上"这条线索也就没有。
  facts.set(factKey('session-a', 2), factOf('session-a', record(2, {
    category: 'diet',
    subtype: 'lunch',
    fields: { mealType: 'lunch' },
    summary: '午饭吃了两碗面',
  }), config.frameworkVersion))

  // 只看行数，替"这条已经入库了"作证的还是内存表：这一次照旧跳过，库里留着别人的结论。
  assert.deepEqual(await bridge.sync('session-a', [record(1), record(2), record(3)]), { written: 0 })

  // 显式问一次盘面：seq 集合没有差，但水位按盘面重建了。
  assert.deepEqual(
    await bridge.verifyWatermark(), { rows: 3, adopted: 0, dropped: 0 },
    'same row count, no set difference — the re-read reports the plate as it is',
  )
  assert.deepEqual(
    await bridge.sync('session-a', [record(1), record(2), record(3)]), { written: 1 },
    'after the re-read the row that disagrees with this batch is no longer skipped',
  )
  assert.equal(facts.get(factKey('session-a', 2)).category, 'weight', 'the stored row carries this generation\'s conclusion')
  // 人工核对不记进 sync 的账：`probes` 仍是那一次首次核查，两个重放的 3 + 3 与这一次的
  // 2 条跳过、1 条重写分开记。
  assert.deepEqual(bridge.watermarkStats(), { probes: 1, skipped: 5, rewritten: 1, holes: 0 })
})

/**
 * 重放（replay）：同一份日志重新折叠一遍，seq 还是那些 seq。只要结论没变，这就是
 * 幂等重放；结论变了（关键词/规则换代之后同一条消息被归到别的分类），seq 命中就不再
 * 是"不必再写"的证据——旧结论必须被新结论覆盖，否则库里永远停在上一代。
 */
test('a replayed record that comes back reclassified rewrites the stored row', async () => {
  const { storage, bridge } = await bridgeWith()
  const facts = storage.tables.get(TABLE_FACTS)
  const weight = record(2)
  assert.deepEqual(await bridge.sync('session-a', [record(1), weight]), { written: 2 })
  assert.equal(
    bridge.profileSnapshot().counts.weightSamples, 2,
    '两条都算体重样本，画像按旧归类得出',
  )

  // 重放：seq 没变，第 2 条被重新归类成饮食。
  const reclassified = record(2, {
    category: 'diet',
    subtype: 'lunch',
    fields: { mealType: 'lunch' },
    summary: '午饭吃了两碗面',
  })
  const putsMark = storage.calls.puts.length
  assert.deepEqual(await bridge.sync('session-a', [record(1), reclassified]), { written: 1 })
  assert.equal(
    callsSince(storage.calls.puts, putsMark, TABLE_FACTS).length, 1,
    'only the reclassified seq is written',
  )
  assert.equal(facts.size, 2, 'the same fact never becomes a second row')
  const row = facts.get(factKey('session-a', 2))
  assert.equal(row.category, 'diet', 'the stored row carries the new classification')
  assert.equal(row.subtype, 'lunch')
  assert.equal(row.summary, '午饭吃了两碗面')
  assert.equal(
    bridge.profileSnapshot().counts.weightSamples, 1,
    'the profile is re-derived from the rewritten rows',
  )
  assert.deepEqual(
    bridge.watermarkStats(), { probes: 1, skipped: 1, rewritten: 1, holes: 0 },
    'one row skipped as identical, one overwritten as reclassified',
  )

  // 同一份新结论再重放一次：这次一行都不写，重写只发生一次。
  const replayPuts = storage.calls.puts.length
  assert.deepEqual(await bridge.sync('session-a', [record(1), reclassified]), { written: 0 })
  assert.equal(callsSince(storage.calls.puts, replayPuts, TABLE_FACTS).length, 0)
  assert.deepEqual(bridge.watermarkStats(), { probes: 1, skipped: 3, rewritten: 1, holes: 0 })
})

/**
 * 换代（generation）：`frameworkVersion` 变了，同一条消息按新一代口径重新归类并盖上
 * 新版本号。seq 相同、内容与版本都不同，整批都得落成新结论；换代之后再重放才是幂等。
 */
test('a generation change rewrites every row it reclassifies, exactly once', async () => {
  const { storage, bridge } = await bridgeWith()
  const facts = storage.tables.get(TABLE_FACTS)
  const generation1 = [record(1, { frameworkVersion: '1.3.0' }), record(2, { frameworkVersion: '1.3.0' })]
  assert.deepEqual(await bridge.sync('session-a', generation1), { written: 2 })
  assert.equal(bridge.listVersions().length, 1, 'one generation row so far')

  // 换代：同样的 seq，按新口径归类（第 2 条从体重变成饮食）并盖上 2.0.0。
  const generation2 = [
    record(1, { frameworkVersion: '2.0.0' }),
    record(2, { frameworkVersion: '2.0.0', category: 'diet', subtype: 'lunch', fields: { mealType: 'lunch' } }),
  ]
  const putsMark = storage.calls.puts.length
  assert.deepEqual(await bridge.sync('session-a', generation2), { written: 2 })
  assert.equal(callsSince(storage.calls.puts, putsMark, TABLE_FACTS).length, 2, 'both rows are rewritten')
  assert.equal(facts.size, 2, 'no row is duplicated by the generation change')
  assert.equal(facts.get(factKey('session-a', 1)).frameworkVersion, '2.0.0')
  assert.equal(facts.get(factKey('session-a', 2)).category, 'diet')
  assert.deepEqual(
    bridge.watermarkStats(), { probes: 1, skipped: 0, rewritten: 2, holes: 0 },
    'the whole batch is an overwrite, not a hole',
  )
  assert.equal((await bridge.readFacts({ version: '2.0.0' })).total, 2, 'the version filter sees the new generation')
  assert.equal((await bridge.readFacts({ version: '1.3.0' })).total, 0, 'no row is left behind under the old generation')

  // 同一代重放：幂等。
  const replayPuts = storage.calls.puts.length
  assert.deepEqual(await bridge.sync('session-a', generation2), { written: 0 })
  assert.equal(callsSince(storage.calls.puts, replayPuts, TABLE_FACTS).length, 0)
  assert.deepEqual(bridge.watermarkStats(), { probes: 1, skipped: 2, rewritten: 2, holes: 0 })
})

test('a row stored before the stamp existed is rewritten only when its conclusion differs', async () => {
  // 存量行：插件升级前写进去的，没有任何证据表可依——第一次核查按它自己的内容建证据。
  const storage = createStorage()
  const domain = await storage.storageDomain.open(DOMAIN_SPEC)
  const facts = storage.tables.get(TABLE_FACTS)
  await domain.table(TABLE_FACTS).put(factKey('session-a', 1), factOf('session-a', record(1), '1.0.0'))

  const bridge = await restartBridge(storage)
  const putsMark = storage.calls.puts.length
  assert.deepEqual(await bridge.sync('session-a', [record(1)]), { written: 0 }, 'same conclusion, no rewrite')
  assert.equal(callsSince(storage.calls.puts, putsMark, TABLE_FACTS).length, 0)
  assert.deepEqual(
    bridge.watermarkStats(), { probes: 1, skipped: 1, rewritten: 0, holes: 0 },
    'a legacy row verifies against its own content',
  )

  // 换了归类：覆盖那一行，也不多出第二行。
  const reclassified = record(1, { category: 'diet', subtype: 'lunch', fields: { mealType: 'lunch' } })
  assert.deepEqual(await bridge.sync('session-a', [reclassified]), { written: 1 })
  assert.equal(facts.size, 1, 'one fact, one row')
  assert.equal(facts.get(factKey('session-a', 1)).category, 'diet')
  assert.deepEqual(bridge.watermarkStats(), { probes: 1, skipped: 1, rewritten: 1, holes: 0 })
})

test('a replay that only reorders field keys is not a rewrite', async () => {
  const { storage, bridge } = await bridgeWith()
  const facts = storage.tables.get(TABLE_FACTS)
  assert.deepEqual(
    await bridge.sync('session-a', [record(1, { fields: { valueKg: 64.8, note: '早上' } })]),
    { written: 1 },
  )

  // 同一份事实，`fields` 的键序换了一下：指纹按排序后的文本算，不算内容变化。
  const putsMark = storage.calls.puts.length
  assert.deepEqual(
    await bridge.sync('session-a', [record(1, { fields: { note: '早上', valueKg: 64.8 } })]),
    { written: 0 },
    'key order is not a content change',
  )
  assert.equal(callsSince(storage.calls.puts, putsMark, TABLE_FACTS).length, 0)
  assert.equal(facts.size, 1)
  assert.deepEqual(bridge.watermarkStats(), { probes: 1, skipped: 1, rewritten: 0, holes: 0 })
})

/**
 * 现网的稀疏 seq：整段被重放、裁剪过来之后，一个会话的账页可能只剩几个孤立的点。
 * 连续段语义（只认最小未见处那一段）会把 104 之后每条都当新行，于是每 turn 重写
 * 整条时间线、顺带全表重刷画像——这组用例钉住的就是那件事。
 */
const SPARSE = [9, 104, 113, 260, 415, 640, 909]

test('a sparse timeline keeps its watermark and rewrites nothing on the next turn', async () => {
  const { storage, bridge } = await bridgeWith()
  const facts = storage.tables.get(TABLE_FACTS)
  const records = SPARSE.map(seq => record(seq))

  assert.deepEqual(await bridge.sync('session-a', records), { written: SPARSE.length })
  assert.equal(facts.size, SPARSE.length)
  assert.deepEqual(
    bridge.watermarkStats(), { probes: 1, skipped: 0, rewritten: 0, holes: 0 },
    'the gaps between sparse seqs are not holes',
  )

  // 下一 turn 把同一批再给一遍：一条都不重写，不再扫表，也不再重刷画像。
  const putsMark = storage.calls.puts.length
  const getsMark = storage.calls.gets.length
  const scansMark = storage.calls.scans.length
  assert.deepEqual(await bridge.sync('session-a', records), { written: 0 })
  assert.equal(callsSince(storage.calls.puts, putsMark, TABLE_FACTS).length, 0, 'no fact is rewritten')
  assert.equal(
    callsSince(storage.calls.puts, putsMark, TABLE_PROFILE).length, 0,
    'nothing new means the profile is not re-derived',
  )
  assert.equal(callsSince(storage.calls.gets, getsMark, TABLE_FACTS).length, 0)
  assert.equal(callsSince(storage.calls.scans, scansMark, TABLE_FACTS).length, 0, 'no second continuity pass')
  assert.deepEqual(bridge.watermarkStats(), { probes: 1, skipped: SPARSE.length, rewritten: 0, holes: 0 })
})

test('one new record on a sparse timeline costs one row, not the whole timeline', async () => {
  const { storage, bridge } = await bridgeWith()
  const records = SPARSE.map(seq => record(seq))
  assert.deepEqual(await bridge.sync('session-a', records), { written: SPARSE.length })

  const putsMark = storage.calls.puts.length
  const scansMark = storage.calls.scans.length
  // 下一条同样和上一条不连续：稀疏段本来就没有"连着"的下一行。
  assert.deepEqual(await bridge.sync('session-a', [...records, record(915)]), { written: 1 })
  assert.equal(callsSince(storage.calls.puts, putsMark, TABLE_FACTS).length, 1, 'only the new seq is written')
  // 这一次整表扫是画像刷新（有新增就重提炼一次，写在 turn 上本来就要），不是水位核查：
  // 核查次数停在 1，说明没有退回"每 turn 重新认识整条时间线"。
  assert.equal(callsSince(storage.calls.scans, scansMark, TABLE_FACTS).length, 1, 'the scan is the profile refresh')
  assert.equal(storage.tables.get(TABLE_FACTS).size, SPARSE.length + 1)
  assert.deepEqual(
    bridge.watermarkStats(), { probes: 1, skipped: SPARSE.length, rewritten: 0, holes: 0 },
    'the sparse gaps are neither holes nor re-writes',
  )
})

test('a restart over a sparse store verifies it once and then writes nothing', async () => {
  const { storage, bridge } = await bridgeWith()
  const facts = storage.tables.get(TABLE_FACTS)
  const records = SPARSE.map(seq => record(seq))
  assert.deepEqual(await bridge.sync('session-a', records), { written: SPARSE.length })
  const before = rowsOf(facts)

  const restarted = await restartBridge(storage)
  const putsMark = storage.calls.puts.length
  const scansMark = storage.calls.scans.length
  assert.deepEqual(await restarted.sync('session-a', records), { written: 0 })
  assert.equal(
    callsSince(storage.calls.scans, scansMark, TABLE_FACTS).length, 1,
    'one pass over the table, not one probe per record',
  )
  assert.equal(callsSince(storage.calls.puts, putsMark, TABLE_FACTS).length, 0)
  assert.deepEqual(rowsOf(facts), before, 'nothing is rewritten')
  assert.deepEqual(
    restarted.watermarkStats(), { probes: 1, skipped: SPARSE.length, rewritten: 0, holes: 0 },
    'a sparse line has no hole to report',
  )
})

test('a missing row inside a sparse range is still found and refilled', async () => {
  const { storage, bridge } = await bridgeWith()
  const facts = storage.tables.get(TABLE_FACTS)
  const records = SPARSE.map(seq => record(seq))
  assert.deepEqual(await bridge.sync('session-a', records), { written: SPARSE.length })

  // 真洞：这一批带着 seq 415，库里却没有它（被 backup-and-skip 挪走了）。
  // 稀疏的间隔不该被当成洞，真洞也不该被稀疏掩盖——两件事必须分得开。
  facts.delete(factKey('session-a', 415))
  const restarted = await restartBridge(storage)
  assert.deepEqual(await restarted.sync('session-a', records), { written: 1 })
  assert.ok(facts.has(factKey('session-a', 415)), 'the hole inside the sparse range is filled')
  assert.equal(facts.size, SPARSE.length, 'the row count is back')
  assert.deepEqual(
    restarted.watermarkStats(), { probes: 1, skipped: SPARSE.length - 1, rewritten: 0, holes: 1 },
    'exactly one hole, counted once; the sparse gaps are still not holes',
  )
})

test('a fork files only its own seqs and keeps one mark per owner session', async () => {
  const { storage, bridge } = await bridgeWith()
  const facts = storage.tables.get(TABLE_FACTS)
  // seq 0/1 是继承来的（父会话的日志），2/3 才是 fork 自己说的。
  const forkOwnerOf = r => (r.seq < 2 ? null : 'session-fork')
  const records = [record(0), record(1), record(2), record(3)]

  assert.deepEqual(await bridge.sync('session-fork', records, { ownerOf: forkOwnerOf }), { written: 2 })
  assert.deepEqual([...facts.keys()].sort(), ['session-fork_2', 'session-fork_3'])

  // 重放继承来的日志：一行都不多。
  assert.deepEqual(await bridge.sync('session-fork', records, { ownerOf: forkOwnerOf }), { written: 0 })
  assert.equal(facts.size, 2)

  assert.deepEqual(await bridge.sync('session-fork', [...records, record(4)], { ownerOf: forkOwnerOf }), { written: 1 })
  assert.deepEqual([...facts.keys()].sort(), ['session-fork_2', 'session-fork_3', 'session-fork_4'])

  // 父会话有自己的那条线：fork 的水位不替它跳过任何 seq。
  assert.deepEqual(await bridge.sync('session-a', [record(0), record(1)]), { written: 2 })
  assert.deepEqual([...facts.keys()].sort(), [
    'session-a_0', 'session-a_1', 'session-fork_2', 'session-fork_3', 'session-fork_4',
  ])
})

test('syncs queued together share one profile refresh and still leave it exact', async () => {
  const { storage, bridge } = await bridgeWith()
  const profilePuts = () => callsSince(storage.calls.puts, 0, TABLE_PROFILE).length
  assert.equal(profilePuts(), 1, 'the open refreshed once')

  // 同一个 tick 里排两个 sync：中间那个不扫全表，最后一个扫一次就够。
  const first = bridge.sync('session-a', [record(1), record(2)])
  const second = bridge.sync('session-b', [record(1, { time: '2026-11-27T07:00:00.000Z' })])
  assert.deepEqual(await first, { written: 2 })
  assert.deepEqual(await second, { written: 1 })
  assert.equal(profilePuts(), 2, 'one refresh for the pair, not one per sync')

  const profile = storage.tables.get(TABLE_PROFILE).get(PROFILE_KEY)
  assert.equal(profile.counts.facts, 3, 'the coalesced profile still counts every fact')
  assert.equal(profile.counts.sessions, 2)

  // 逐条等待的 sync 各刷一次：任何时刻那份画像都跟得上最后一次写入。
  const mark = profilePuts()
  await bridge.sync('session-a', [record(3)])
  assert.equal(profilePuts(), mark + 1)
  assert.equal(storage.tables.get(TABLE_PROFILE).get(PROFILE_KEY).counts.facts, 4)
})

test('a refresh the queue skipped is settled by flush, even when the next sync fails', async () => {
  const { storage, bridge } = await bridgeWith()
  const facts = storage.tables.get(TABLE_FACTS)

  const first = bridge.sync('session-a', [record(1), record(2)])
  // 第二条 sync 撞上库的写失败：它不刷画像，队列空了那份画像就还停在两条之前。
  // （一条记录被 schema 拒则不再走这条路——它跳过自己接着写，画像照样刷新。）
  // 前两条事实先落地，第三条起库开始拒绝：失败落在第二条 sync 上，不落在第一条。
  storage.state.failPutsAfter = 2
  const second = bridge.sync('session-a', [record(3)])
  assert.deepEqual(await first, { written: 2 })
  assert.equal(await second, null)
  assert.equal(facts.size, 2)
  assert.equal(storage.tables.get(TABLE_PROFILE).get(PROFILE_KEY).counts.facts, 0, 'the refresh was deferred')

  storage.state.failPutsAfter = null
  await bridge.flush()
  assert.equal(storage.tables.get(TABLE_PROFILE).get(PROFILE_KEY).counts.facts, 2, 'flush settles the deferred refresh')
})

test('a fact keeps the key of the session that owns it, not of the one relaying it', async () => {
  const { storage, bridge } = await bridgeWith()
  const records = [
    record(1),
    record(2, { category: 'diet', subtype: 'lunch', fields: { mealType: 'lunch' }, summary: '午饭吃了两碗面' }),
  ]
  assert.deepEqual(await bridge.sync('session-a', records), { written: 2 })
  const facts = storage.tables.get(TABLE_FACTS)
  assert.equal(facts.size, 2)

  // The fork offers the same two records under its own id. The host rule says they
  // belong to the parent, so the store writes nothing and mints no second key.
  const replayed = await bridge.sync('session-fork', records, { ownerOf: () => null })
  assert.deepEqual(replayed, { written: 0 }, 'an inherited record is skipped, not re-keyed')
  assert.equal(facts.size, 2, 'one fact, one row')
  assert.ok(facts.has(factKey('session-a', 1)), 'the parent key is the only key that fact ever had')

  // A record of its own is filed under the fork, and the value agrees with the key.
  const own = await bridge.sync('session-fork', [record(2, { summary: '体重 64.6kg' })], { ownerOf: () => 'session-fork' })
  assert.deepEqual(own, { written: 1 })
  assert.equal(facts.size, 3)
  assert.equal(facts.get(factKey('session-fork', 2)).sessionId, 'session-fork')

  // An owner the store cannot name is skipped rather than guessed.
  assert.deepEqual(await bridge.sync('session-x', [record(4)], { ownerOf: () => null }), { written: 0 })
  assert.deepEqual(await bridge.sync('session-x', [record(4)], { ownerOf: () => '' }), { written: 0 })
  assert.equal(facts.size, 3)
})

test('readFacts filters cross-session facts and returns the profile', async () => {
  const { bridge } = await bridgeWith()
  await bridge.sync('session-a', [
    record(1),
    record(2, { category: 'violation', subtype: 'confess', role: 'assistant', fields: { confessVsCaught: 'confess' }, frameworkVersion: '2.0.0' }),
  ])
  await bridge.sync('session-b', [record(3, { time: '2026-11-27T07:00:00.000Z' })])

  const all = await bridge.readFacts({ limit: 20 })
  assert.equal(all.total, 3)
  assert.deepEqual(all.records.map(fact => fact.sessionId), ['session-a', 'session-a', 'session-b'])
  assert.equal(all.profile, bridge.profileSnapshot())

  const weights = await bridge.readFacts({ category: 'weight', limit: 20 })
  assert.equal(weights.total, 2)

  const confess = await bridge.readFacts({ category: 'violation', subtype: 'confess' })
  assert.equal(confess.total, 1)
  assert.equal(confess.records[0].frameworkVersion, '2.0.0')

  const legacy = await bridge.readFacts({ version: '2.0.0' })
  assert.equal(legacy.total, 1, 'the version filter separates rule generations')

  const assistants = await bridge.readFacts({ role: 'assistant' })
  assert.equal(assistants.total, 1)

  const windowed = await bridge.readFacts({
    fromMs: Date.parse('2026-11-27T00:00:00.000Z'),
    toMs: Date.parse('2026-11-28T00:00:00.000Z'),
  })
  assert.equal(windowed.total, 1, 'a time window keeps exactly its span')

  const limited = await bridge.readFacts({ limit: 1 })
  assert.equal(limited.total, 3)
  assert.equal(limited.records.length, 1)
  assert.equal(limited.records[0].sessionId, 'session-b', 'limit keeps the newest')
})

test('an invalid record is refused by the schema, skipped and counted, not thrown at the session', async () => {
  const warnings = []
  const storage = createStorage()
  const bridge = createMemoryBridge({ config, logger: { info() {}, warn: (...args) => warnings.push(args) }, clock: () => FIXED })
  bridge.attach(storage.storageDomain)
  await bridge.flush()

  const written = await bridge.sync('session-a', [record(1, { role: 'system' })])
  assert.deepEqual(written, { written: 0, refused: 1 }, 'the batch reports the skip instead of failing whole')
  assert.equal(bridge.status, 'ready', 'a bad record does not take the domain down')
  assert.equal(bridge.error, null, "one record's problem is not the store's: the status machine stays clean")
  assert.equal(storage.tables.get(TABLE_FACTS).size, 0)
  assert.equal(warnings.length, 1, 'the skip is logged once')
  assert.match(String(warnings[0][0]), /skipping memory record/u, 'the wording says skip, not "the batch failed"')
  assert.match(warnings[0].slice(1).join(' '), /role/u, 'the record and the reason travel with the warning')
})

test('a bad record in the middle of a batch does not take the rest of the batch with it', async () => {
  const warnings = []
  const storage = createStorage()
  const bridge = createMemoryBridge({ config, logger: { info() {}, warn: (...args) => warnings.push(args) }, clock: () => FIXED })
  bridge.attach(storage.storageDomain)
  await bridge.flush()

  const batch = [record(1), record(2, { role: 'system' }), record(3), record(4)]
  assert.deepEqual(
    await bridge.sync('session-a', batch), { written: 3, refused: 1 },
    'the three good records still land; only the refused one is left out',
  )
  const stored = [...storage.tables.get(TABLE_FACTS).values()]
  assert.deepEqual(stored.map(fact => fact.seq).sort((left, right) => left - right), [1, 3, 4], 'the bad seq is the only hole')
  assert.equal(stored.some(fact => fact.role === 'system'), false, 'the refused value never reaches the medium')
  assert.equal(warnings.filter(args => /skipping memory record/u.test(String(args[0]))).length, 1)
  assert.equal(bridge.status, 'ready')
  assert.equal(bridge.error, null)

  // A skip is neither "never retried" nor a high-water mark that swallows later rows:
  // on a replay the good rows are not rewritten and the bad one is refused once more.
  assert.deepEqual(await bridge.sync('session-a', batch), { written: 0, refused: 1 }, 'the replay is idempotent for the good rows')
  assert.equal(storage.tables.get(TABLE_FACTS).size, 3)
})

test('a store failure halfway through a batch reports the rows that did land', async () => {
  const { storage, bridge } = await bridgeWith()
  storage.state.failPutsAfter = 1

  assert.deepEqual(
    await bridge.sync('session-a', [record(1), record(2), record(3)]),
    { written: 1, aborted: true },
    'the aborted batch still says how many rows are in the store',
  )
  assert.equal(bridge.status, 'failed', 'a store failure still degrades the status')
  assert.match(bridge.error, /io/u)
  assert.deepEqual(
    [...storage.tables.get(TABLE_FACTS).values()].map(fact => fact.seq), [1],
    'the row the abort reports is really there',
  )

  storage.state.failPutsAfter = null
  assert.deepEqual(await bridge.sync('session-a', [record(1), record(2), record(3)]), { written: 2 })
})

test('an open failure degrades with the backend reason and never writes', async () => {
  const { storage, bridge } = await bridgeWith({ storage: { failOpen: true } })
  assert.equal(storage.calls.opens, 1)
  assert.equal(bridge.status, 'failed')
  assert.match(bridge.error, /backend-not-found/u)
  assert.equal(await bridge.sync('session-a', [record(1)]), null)
  assert.equal(storage.calls.puts.length, 0)
  await assert.rejects(bridge.readFacts({}), /跨会话记忆打开失败/u)
  assert.match(bridge.unavailableReason(), /backend-not-found/u)
})

test('memory: false keeps the bridge inert and says so', async () => {
  const storage = createStorage()
  const bridge = createMemoryBridge({ config: { ...config, memory: false }, logger: { info() {}, warn() {} }, clock: () => FIXED })
  bridge.attach(storage.storageDomain)
  await bridge.flush()
  assert.equal(bridge.status, 'disabled')
  assert.equal(storage.calls.opens, 0, 'a disabled memory never opens the domain')
  await assert.rejects(bridge.readFacts({}), /memory 关闭了跨会话累计/u)
  assert.equal(bridge.profileSnapshot(), null)
})

test('a bridge that was never attached reports the missing service', async () => {
  const bridge = createMemoryBridge({ config, logger: { info() {}, warn() {} }, clock: () => FIXED })
  assert.equal(bridge.status, 'idle')
  await assert.rejects(bridge.readFacts({}), /未挂载 storageDomain/u)
  assert.deepEqual(bridge.stats(), { status: 'idle', error: null, facts: 0, sessions: 0 })
})

test('close releases the domain and stops further writes', async () => {
  const { storage, bridge } = await bridgeWith()
  await bridge.sync('session-a', [record(1)])
  await bridge.close()
  assert.equal(storage.calls.closes, 1)
  assert.equal(await bridge.sync('session-a', [record(2)]), null, 'a closed bridge writes nothing')
  assert.equal(storage.tables.get(TABLE_FACTS).size, 1)
})

test('listVersions reports what each generation was recorded under', async () => {
  const { bridge } = await bridgeWith()
  await bridge.sync('session-a', [record(1)])
  const rows = bridge.listVersions()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].version, config.frameworkVersion)
  assert.deepEqual(Object.keys(rows[0].framework).sort(), ['authority', 'identity', 'nonPunishment', 'prohibitions', 'release', 'supply'])
})

test('a second mount shares an already-open domain instead of degrading', async () => {
  // The preset case: the app-wide row owns the domain, a preset child mounts the
  // same plugin again and must borrow the open unit rather than fail.
  const storage = createStorage()
  const shared = await storage.storageDomain.open(DOMAIN_SPEC)
  const borrower = {
    async open() {
      throw Object.assign(new Error('domain \'life_ledger_memory\' is already open'), { code: 'already-open' })
    },
    get: name => (name === DOMAIN_NAME ? shared : undefined),
  }
  const bridge = createMemoryBridge({ config, logger: { info() {}, warn() {} }, clock: () => FIXED })
  bridge.attach(borrower)
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(bridge.status, 'ready')
  await bridge.sync('session-a', [record(1)])
  assert.equal([...shared.table(TABLE_FACTS).entries()].length, 1, 'the shared unit holds the write')
  await bridge.close()
  assert.equal(storage.calls.closes, 0, 'the borrower does not close a domain it does not own')
})

test('a borrower reports honestly once the owner closes the shared domain', async () => {
  const storage = createStorage()
  const shared = await storage.storageDomain.open(DOMAIN_SPEC)
  const borrowerFacility = {
    async open() {
      throw Object.assign(new Error('domain \'life_ledger_memory\' is already open'), { code: 'already-open' })
    },
    // The real facility forgets a domain as soon as it closes, so `get` stops
    // returning the dead handle; the borrower must notice.
    get: name => (name === DOMAIN_NAME ? storage.storageDomain.get(name) : undefined),
  }
  const bridge = createMemoryBridge({ config, logger: { info() {}, warn() {} }, clock: () => FIXED })
  bridge.attach(borrowerFacility)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bridge.status, 'ready')
  assert.deepEqual(await bridge.sync('session-a', [record(1)]), { written: 1 })

  await shared.close()

  assert.equal(bridge.status, 'closed', 'a dead shared handle is never reported ready')
  assert.deepEqual(bridge.stats(), {
    status: 'closed',
    error: '共享的跨会话库已被打开它的插件关闭',
    facts: 0,
    sessions: 0,
  }, 'stale conclusions do not survive the close')
  assert.match(bridge.unavailableReason(), /跨会话记忆已关闭（共享的跨会话库已被打开它的插件关闭）/u)
  await assert.rejects(bridge.readFacts({}), (error) => {
    assert.match(error.message, /跨会话记忆已关闭/u, 'the session gets a readable reason')
    assert.doesNotMatch(error.message, /domain '.*' is closed|DomainError|already-open/u, 'no native closed error leaks')
    return true
  })
  assert.equal(storage.calls.closes, 1, 'only the owner closed the unit')
  assert.equal(await bridge.sync('session-a', [record(2)]), null, 'a closed bridge writes nothing')
  assert.equal(bridge.status, 'closed')
})

test('close releases only the connection this bridge opened, once', async () => {
  const { storage, bridge } = await bridgeWith()
  assert.deepEqual(await bridge.sync('session-a', [record(1)]), { written: 1 })
  await bridge.close()
  assert.equal(storage.calls.closes, 1)
  assert.equal(bridge.status, 'closed', 'a closed bridge is not ready')
  assert.match(bridge.unavailableReason(), /跨会话记忆已关闭（本会话的连接已释放）/u)
  await bridge.close()
  assert.equal(storage.calls.closes, 1, 'a repeated close stays a no-op')
})

test('a borrow that fails after sharing never closes the owner\'s handle', async () => {
  const storage = createStorage()
  await storage.storageDomain.open(DOMAIN_SPEC)
  let borrowedCloses = 0
  const deadHandle = {
    name: DOMAIN_NAME,
    table() {
      throw Object.assign(new Error(`domain '${DOMAIN_NAME}' is closed`), { code: 'closed' })
    },
    async close() {
      borrowedCloses += 1
    },
  }
  const borrower = {
    async open() {
      throw Object.assign(new Error(`domain '${DOMAIN_NAME}' is already open`), { code: 'already-open' })
    },
    get: name => (name === DOMAIN_NAME ? deadHandle : undefined),
  }
  const bridge = createMemoryBridge({ config, logger: { info() {}, warn() {} }, clock: () => FIXED })
  bridge.attach(borrower)
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(bridge.status, 'failed')
  assert.match(bridge.unavailableReason(), /跨会话库在打开过程中已被关闭/u)
  assert.doesNotMatch(bridge.unavailableReason(), /is closed|DomainError/u)
  assert.equal(borrowedCloses, 0, 'a handle this bridge did not open is never closed here')
  assert.equal(storage.calls.closes, 0, 'the owner\'s real handle stays open')
})

test('a repeated mount reuses the open it already started', async () => {
  const storage = createStorage()
  const gate = deferred()
  storage.state.openGate = () => gate.promise
  const bridge = createMemoryBridge({ config, logger: { info() {}, warn() {} }, clock: () => FIXED })

  const first = bridge.attach(storage.storageDomain)
  const second = bridge.attach(storage.storageDomain)
  assert.equal(second, first, 'the repeat mount joins the open in flight')
  assert.equal(storage.calls.opens, 1, 'the domain is opened once, not once per mount')

  gate.resolve()
  await first
  assert.equal(bridge.status, 'ready')
  bridge.attach(storage.storageDomain)
  assert.equal(storage.calls.opens, 1, 'a settled domain is never opened a second time')

  assert.deepEqual(await bridge.sync('session-a', [record(1)]), { written: 1 })
  assert.deepEqual(await bridge.sync('session-a', [record(1)]), { written: 0 }, 'the watermark survives the repeat mount')
  assert.equal(storage.tables.get(TABLE_FACTS).size, 1)
})

test('a close during the open discards the handle instead of reviving the bridge', async () => {
  const storage = createStorage()
  const gate = deferred()
  storage.state.openGate = () => gate.promise
  const bridge = createMemoryBridge({ config, logger: { info() {}, warn() {} }, clock: () => FIXED })

  const opening = bridge.attach(storage.storageDomain)
  await bridge.close()
  gate.resolve()

  assert.equal(await opening, null, 'the handle belongs to a generation that is already over')
  assert.equal(bridge.status, 'closed', 'a discarded open never reports ready')
  assert.equal(storage.calls.closes, 1, 'the bridge closes the handle nobody is going to use')
  assert.equal(await bridge.sync('session-a', [record(1)]), null)
  assert.equal(storage.tables.get(TABLE_FACTS).size, 0, 'nothing was written through the discarded handle')
})

test('close lets the write in flight land, and the next generation writes from scratch', async () => {
  const storage = createStorage()
  const bridge = createMemoryBridge({ config, logger: { info() {}, warn() {} }, clock: () => FIXED })
  bridge.attach(storage.storageDomain)

  const gate = deferred()
  storage.state.putGate = () => gate.promise
  const writing = bridge.sync('session-a', [record(1)])
  await settle()
  const closing = bridge.close()
  await settle()
  gate.resolve()

  assert.deepEqual(await writing, { written: 1 }, 'the batch lands instead of dying on a closed handle')
  await closing
  assert.equal(storage.tables.get(TABLE_FACTS).size, 1, 'the close waited for the row it was already holding')
  assert.equal(storage.calls.closes, 1)
  assert.equal(bridge.status, 'closed')

  // 下一代：同一个 facility 重新打开，库是新的。上一代的水位不许替它作证——否则这
  // 两条 seq 会被当成"已经在库里"跳过，而新库里一行都没有。
  storage.state.putGate = null
  bridge.attach(storage.storageDomain)
  assert.deepEqual(await bridge.sync('session-a', [record(1)]), { written: 1 })
  assert.equal(storage.tables.get(TABLE_FACTS).size, 1)
})

test('a re-mount starts a new store, and no old mark speaks for it', async () => {
  const firstStore = createStorage()
  const secondStore = createStorage()
  const bridge = createMemoryBridge({ config, logger: { info() {}, warn() {} }, clock: () => FIXED })
  bridge.attach(firstStore.storageDomain)
  await settle()
  assert.deepEqual(await bridge.sync('session-a', [record(1)]), { written: 1 }, 'the first generation writes its row')

  const gate = deferred()
  firstStore.state.putGate = () => gate.promise
  const writing = bridge.sync('session-a', [record(2)])
  await settle()

  // 另一个 storageDomain 顶上来（换了一个库）：新一代面对的是空库，而上一代的写入
  // 还在那个已经不属于这里的 handle 上跑。
  bridge.attach(secondStore.storageDomain)
  await settle()
  gate.resolve()
  assert.deepEqual(await writing, { written: 1 }, 'the batch in flight still lands in the store it started on')

  assert.deepEqual(
    await bridge.sync('session-a', [record(1), record(2)]),
    { written: 2 },
    'neither the old marks nor the old generation\'s write may vouch for the new library',
  )
  assert.equal(secondStore.tables.get(TABLE_FACTS).size, 2)
})

test('a mount that arrives while close drains takes the connection over and closes it', async () => {
  const storage = createStorage()
  const bridge = createMemoryBridge({ config, logger: { info() {}, warn() {} }, clock: () => FIXED })
  bridge.attach(storage.storageDomain)
  await settle()

  const gate = deferred()
  storage.state.putGate = () => gate.promise
  const writing = bridge.sync('session-a', [record(1)])
  await settle()

  const closing = bridge.close()
  await settle()
  // 开关 off→on：关闭还在等队列排空，新的挂载就来了。它要的是"开着"，不能被这次
  // 收尾按在旧连接上再一起关掉；可旧连接也不能就这么留着——关闭权随代际移交给它，
  // 它先让这一批落地，再关掉旧柄，然后开自己那一把。
  bridge.attach(storage.storageDomain)
  await settle()
  gate.resolve()

  assert.deepEqual(await writing, { written: 1 }, 'the batch in flight lands before the handed-over handle is closed')
  await closing

  storage.state.putGate = null
  assert.deepEqual(
    await bridge.sync('session-a', [record(2)]),
    { written: 1 },
    'the mount that arrived mid-close has a connection it may write through',
  )
  assert.equal(bridge.status, 'ready')
  assert.equal(storage.calls.opens, 2, 'the mount that took over opened a connection of its own')
  assert.equal(storage.calls.closes, 1, 'and closed the one handed over to it: no handle is left without an owner')
  assert.equal(
    storage.tables.get(TABLE_FACTS).size,
    1,
    'the row written through the closed handle went with that unit; the new one starts empty',
  )
})

test('a close followed at once by a re-mount reclaims the old handle instead of leaking it', async () => {
  // D-D6：`close()` 不 await，紧跟着一次 `attach`（开关 off→on 就长这样）。关闭还在
  // 排空队列，所以它没有拆连接；新一代若直接 open，就撞 already-open 把那个柄原样取回，
  // 共享分支把它记成"别人家的库"——旧柄从此既没人关、也没人认。
  const storage = createStorage()
  const bridge = createMemoryBridge({ config, logger: { info() {}, warn() {} }, clock: () => FIXED })
  bridge.attach(storage.storageDomain)
  await settle()
  const firstHandle = storage.storageDomain.get(DOMAIN_NAME)
  assert.ok(firstHandle !== undefined, 'the first generation holds a connection')
  assert.deepEqual(await bridge.sync('session-a', [record(1)]), { written: 1 })

  const closing = bridge.close()
  const reopened = bridge.attach(storage.storageDomain)
  const handle = await reopened
  await closing

  assert.notEqual(handle, null, 'the generation that arrived mid-close opens a connection of its own')
  assert.notEqual(handle, firstHandle, 'it does not adopt the handle it just took over')
  assert.equal(storage.calls.opens, 2, 'the old handle is closed before the new open, so open never meets already-open')
  assert.equal(storage.calls.closes, 1, 'the handed-over handle is closed by the generation that took it over')
  assert.throws(
    () => [...firstHandle.table(TABLE_FACTS).entries()],
    /is closed/u,
    'the old connection is really closed, not just forgotten',
  )
  assert.equal(storage.storageDomain.get(DOMAIN_NAME), handle, 'the facility holds exactly the live connection')
  assert.equal(bridge.status, 'ready')
  // 清场不许因为"那次 close 被换代越过"而漏掉：上一代的证据说的是那个已经关掉的库。
  assert.deepEqual(
    await bridge.sync('session-a', [record(1)]),
    { written: 1 },
    'the old watermark cannot vouch for rows in the unit the new generation opened',
  )
  assert.equal(storage.tables.get(TABLE_FACTS).size, 1)
})

test('a handle handed back by already-open is closed, never adopted', async () => {
  // 真实后端关连接是异步释放名字的：新一代 open 还可能撞 already-open，get 把刚刚交出
  // 去关的那个柄原样送回来。认下它 = 让一个没有属主的连接活着（旧代际的资源再没人关），
  // 所以这一代只把它再关一次，然后如实报不可用。
  const storage = createStorage()
  const bridge = createMemoryBridge({ config, logger: { info() {}, warn() {} }, clock: () => FIXED })
  bridge.attach(storage.storageDomain)
  await settle()
  const firstHandle = storage.storageDomain.get(DOMAIN_NAME)

  const stillReserved = {
    async open(spec) {
      throw Object.assign(new Error(`domain '${spec.name}' is already open`), { code: 'already-open' })
    },
    get: name => (name === DOMAIN_NAME ? firstHandle : undefined),
  }
  bridge.attach(stillReserved)
  await settle()

  assert.equal(storage.calls.closes, 2, 'the returned handle is closed again instead of being kept')
  assert.equal(storage.storageDomain.get(DOMAIN_NAME), undefined, 'no connection is left without an owner')
  assert.equal(bridge.status, 'failed')
  assert.match(String(bridge.error), /又取了回来/u, 'the reason names what happened')
  assert.equal(
    await bridge.sync('session-a', [record(1)]),
    null,
    'nothing is written through a connection this bridge already gave up',
  )
})

test('a write with no live connection is reported once per outage', async () => {
  const warnings = []
  const logger = { info() {}, warn: (format, ...rest) => warnings.push([format, ...rest]) }
  const storage = createStorage({ failOpen: true })
  const bridge = createMemoryBridge({ config, logger, clock: () => FIXED })
  bridge.attach(storage.storageDomain)
  await bridge.flush()

  const dropped = () => warnings.filter(([format]) => String(format).includes('were not stored'))

  assert.equal(await bridge.sync('session-a', [record(1)]), null)
  assert.equal(dropped().length, 1, 'a batch that never reached the store is not dropped in silence')
  assert.equal(dropped()[0][1], 1, 'the warning counts the records left out')
  assert.equal(dropped()[0][2], 'session-a', 'and names the session they belong to')
  assert.match(String(dropped()[0][3]), /backend-not-found/u, 'the reason travels with the warning')

  assert.equal(await bridge.sync('session-a', [record(2)]), null)
  assert.equal(dropped().length, 1, 'the same outage is not repeated every turn')
})

test('a store write failure degrades status, and a later write recovers it', async () => {
  const { storage, bridge } = await bridgeWith()
  assert.deepEqual(await bridge.sync('session-a', [record(1)]), { written: 1 })
  assert.equal(bridge.status, 'ready')

  storage.state.failPuts = true
  assert.equal(await bridge.sync('session-a', [record(2)]), null)
  assert.equal(bridge.status, 'failed', 'a failed write never keeps claiming ready')
  assert.match(bridge.error, /io/u)

  storage.state.failPuts = false
  assert.deepEqual(await bridge.sync('session-a', [record(2)]), { written: 1 })
  assert.equal(bridge.status, 'ready')
})

/** 换代后读侧遇到的那份存量快照：结论是旧口径算的，`frameworkVersion` 记着旧版本。 */
function staleRow(overrides = {}) {
  return {
    ...deriveProfile([], config, FIXED),
    weight: { latestKg: 199.9, avg7d: 199.9, trendKg: 0, targetDelta: null, measuredAt: null, samples: 1 },
    counts: { facts: 2, sessions: 1, weightSamples: 1 },
    frameworkVersion: '1.0.0',
    updatedAt: FIXED.toISOString(),
    ...overrides,
  }
}

test('a snapshot written under an old framework version is recomputed, not trusted', async () => {
  const { storage, bridge } = await bridgeWith()
  const current = config.frameworkVersion
  await bridge.sync('session-a', [
    record(1, { frameworkVersion: current, fields: { valueKg: 64.8 } }),
    record(2, { frameworkVersion: current, fields: { valueKg: 64.4 } }),
  ])
  await bridge.flush()
  const fresh = bridge.profileSnapshot()
  assert.equal(fresh.weight.latestKg, 64.4, '刚提炼的画像就是现口径的')
  assert.equal(fresh.frameworkVersion, current)
  assert.equal(fresh.stale, undefined, '现口径的快照不加标记')

  // 模拟 live 里那件事：库里躺着的快照记 v1.0.0，代码已经是 v1.3.0。
  const planted = staleRow()
  assert.equal(PROFILE_SCHEMA.parse(planted), planted, '旧快照本身形状合法，坏的是口径')
  storage.tables.get(TABLE_PROFILE).set(PROFILE_KEY, planted)

  const snap = bridge.profileSnapshot()
  assert.equal(snap.weight.latestKg, 64.4, '旧快照里的结论不被信任：读侧按现有事实重算')
  assert.equal(snap.stale, true, '旧口径必须标注')
  assert.equal(snap.staleFrameworkVersion, '1.0.0', '标出快照记的旧口径')
  assert.equal(snap.expectedFrameworkVersion, current, '标出现口径')
  assert.equal(snap.counts.facts, 2, '重算出来的结论覆盖到全部事实')
  assert.equal(bridge.profileSnapshot(), snap, '同一份旧快照连问两次只重算一次，且返回同一个对象')

  assert.equal(storage.tables.get(TABLE_PROFILE).get(PROFILE_KEY), planted, '读侧只回退、不回写：画像的作者仍是写侧')
})

test('an old-version snapshot over an empty store falls back to the default profile, still labelled', async () => {
  const { storage, bridge } = await bridgeWith()
  const current = config.frameworkVersion
  // 库还空着，存量快照却带着数字：重算不出任何结论，退回默认画像而不是念旧数字。
  storage.tables.get(TABLE_PROFILE).set(PROFILE_KEY, staleRow({ counts: { facts: 1, sessions: 1, weightSamples: 1 } }))

  const snap = bridge.profileSnapshot()
  assert.equal(snap.weight.latestKg, null, '没有事实可用时给默认画像')
  assert.equal(snap.counts.facts, 0)
  assert.equal(snap.stale, true)
  assert.equal(snap.staleFrameworkVersion, '1.0.0')
  assert.equal(snap.expectedFrameworkVersion, current)
})

test('a snapshot that names no framework version is returned as is', async () => {
  const { storage, bridge } = await bridgeWith()
  // 空库刚提炼出来的那行就是这个形状（frameworkVersion: null）：没有可比的两端，
  // 不按旧口径处理，否则每次全新挂载都会平白多一句标注。
  const unversioned = { ...deriveProfile([], config, FIXED), frameworkVersion: null }
  assert.equal(PROFILE_SCHEMA.parse(unversioned), unversioned)
  storage.tables.get(TABLE_PROFILE).set(PROFILE_KEY, unversioned)

  const snap = bridge.profileSnapshot()
  assert.equal(snap, unversioned, '原样返回')
  assert.equal(snap.stale, undefined)
})

test('a hot-changed current version re-labels the fallback at once', async () => {
  // 设置页热改 frameworkVersion 时标注必须跟着走：回退结论有缓存，缓存 key 里没有现
  // 口径的话，会把上一版的口径号一直念下去。
  const cfg = { ...config }
  const storage = createStorage()
  const bridge = createMemoryBridge({ config: cfg, logger: { info() {}, warn() {} }, clock: () => FIXED })
  bridge.attach(storage.storageDomain)
  await bridge.flush()
  storage.tables.get(TABLE_PROFILE).set(PROFILE_KEY, staleRow())

  assert.equal(bridge.profileSnapshot().expectedFrameworkVersion, cfg.frameworkVersion)
  cfg.frameworkVersion = '1.5.0'
  const relabelled = bridge.profileSnapshot()
  assert.equal(relabelled.expectedFrameworkVersion, '1.5.0', '热改后的现口径立刻到达标注')
  assert.equal(relabelled.stale, true)
})

test('the stale fallback keeps the stored timestamp instead of the clock', async () => {
  const storage = createStorage()
  // 时钟比存量快照晚一天多：回退结论据以成立的数据是快照落盘那天变过的，不是此刻。
  const later = new Date('2026-11-28T09:30:00.000Z')
  const bridge = createMemoryBridge({ config, logger: { info() {}, warn() {} }, clock: () => later })
  bridge.attach(storage.storageDomain)
  await bridge.flush()
  const current = config.frameworkVersion
  await bridge.sync('session-a', [
    record(1, { frameworkVersion: current, fields: { valueKg: 64.8 } }),
    record(2, { frameworkVersion: current, fields: { valueKg: 64.4 } }),
  ])
  await bridge.flush()

  const planted = staleRow()
  storage.tables.get(TABLE_PROFILE).set(PROFILE_KEY, planted)
  const snap = bridge.profileSnapshot()

  assert.equal(snap.stale, true, '旧口径快照仍然要标注')
  assert.equal(snap.weight.latestKg, 64.4, '结论照样按现有事实重算')
  assert.equal(snap.updatedAt, planted.updatedAt, '时间戳说的是数据什么时候变过，就还是快照那一个')
  assert.notEqual(snap.updatedAt, later.toISOString(), '不拿当前时钟顶替存量快照的时间')
})

test('a fact rewritten in place invalidates the fallback cache at the same count', async () => {
  const { storage, bridge } = await bridgeWith()
  const current = config.frameworkVersion
  await bridge.sync('session-a', [
    record(1, { frameworkVersion: current, fields: { valueKg: 64.8 } }),
    record(2, { frameworkVersion: current, fields: { valueKg: 64.4 } }),
  ])
  await bridge.flush()
  storage.tables.get(TABLE_PROFILE).set(PROFILE_KEY, staleRow())

  const first = bridge.profileSnapshot()
  assert.equal(first.weight.latestKg, 64.4, '存量结论不被信任，按现有事实重算')
  assert.equal(bridge.profileSnapshot(), first, '同一份旧快照连问两次只重算一次')

  // 另一个会话把同一个 seq 的结论覆盖写回：条数没变，快照里的 updatedAt 也没变，
  // 变的只有盘上那一行的内容——键里只放条数就会把上一份回退结论当成这一份。
  const facts = storage.tables.get(TABLE_FACTS)
  for (const [key, fact] of [...facts.entries()]) {
    if (fact.seq === 2) facts.set(key, { ...fact, fields: { ...fact.fields, valueKg: 71.2 } })
  }
  const second = bridge.profileSnapshot()

  assert.notEqual(second, first, '条数不变而内容变了，回退缓存的键必须跟着变')
  assert.equal(second.weight.latestKg, 71.2, '重算读的是盘上现在那一行')
})

test('two overlapping closes leave the mid-close mount to close the connection it took over', async () => {
  const storage = createStorage()
  const bridge = createMemoryBridge({ config, logger: { info() {}, warn() {} }, clock: () => FIXED })
  bridge.attach(storage.storageDomain)
  await settle()

  const gate = deferred()
  storage.state.putGate = () => gate.promise
  const writing = bridge.sync('session-a', [record(1)])
  await settle()

  // 两次收尾叠在一起（fiber 归还与开关 off 各一次）：后一次在前一次还在排空时到达。
  // 旗子记的是"还有几次收尾没结束"，先前那次排空结束后只许放下自己那一份。
  const firstClose = bridge.close()
  const secondClose = bridge.close()
  await settle()

  // 排空窗口里来的挂载：两次收尾都还没结束，它自己开一代，并接过那条旧连接的关闭权
  // ——不能短路到一条正在拆的连接上，也不能把它留在那里没人关。
  bridge.attach(storage.storageDomain)
  await settle()
  gate.resolve()
  assert.deepEqual(await writing, { written: 1 }, 'the batch in flight lands before the old connection is closed')
  await firstClose
  await secondClose

  storage.state.putGate = null
  assert.deepEqual(
    await bridge.sync('session-a', [record(2)]),
    { written: 1 },
    'the mount that arrived while both closes drained has a connection it may write through',
  )
  assert.equal(bridge.status, 'ready')
  assert.equal(storage.calls.opens, 2, 'that mount opened a connection of its own')
  assert.equal(storage.calls.closes, 1, 'and closed the connection handed over to it, exactly once')
})

test('readFacts 的分类维度也按当前分类表归一（与投影读侧同一把尺）', async () => {
  const { storage, bridge } = await bridgeWith()
  await bridge.sync('session-a', [record(1)])
  await bridge.sync('session-b', [record(2, { category: 'diet', subtype: 'meal', fields: { meal: '午饭' }, summary: '午饭吃了盖饭' })])
  assert.equal(storage.tables.get(TABLE_FACTS).size, 2)

  // 换一份分类表读同一个库：weight 这一档没了，库里那几行还带着写下那一刻的 id。
  const narrowed = resolveConfig({ categories: [{ id: 'diet', label: '饮食记录', keywords: ['饭'] }] })
  const reader = createMemoryBridge({ config: narrowed, logger: { info() {}, warn() {} }, clock: () => FIXED })
  reader.attach({
    async open() {
      throw Object.assign(new Error(`domain '${DOMAIN_NAME}' is already open`), { code: 'already-open' })
    },
    get: name => (name === DOMAIN_NAME ? storage.storageDomain.get(name) : undefined),
  })
  await reader.flush()

  const other = await reader.readFacts({ category: 'other', limit: 20 })
  assert.equal(other.total, 1, 'weight 已不在表里，它现在属于兜底档')
  assert.equal(other.records[0].category, 'other', '念出去的是它现在所属的档，不是写下那一刻的 id')

  const gone = await reader.readFacts({ category: 'weight', limit: 20 })
  assert.equal(gone.total, 1, '按已删的档查，同样归一到兜底档')
  assert.equal(gone.records[0].category, 'other')

  const diet = await reader.readFacts({ category: 'diet', limit: 20 })
  assert.equal(diet.total, 1, '表里还在的档不受影响')
  assert.equal(diet.records[0].category, 'diet')
  assert.equal(diet.records[0].sessionId, 'session-b')
})


// ---------------------------------------------------------------------------
// Remote出口：每次外发前实时读配置，不冻结在挂载那一刻（回归 #remote-freeze）
// ---------------------------------------------------------------------------

/** Poll a predicate across microtask turns (the remote dispatch is fire-and-forget). */
async function waitUntil(predicate, label, tries = 200) {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    if (predicate()) return
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.fail(`timed out waiting for ${label}`)
}

/**
 * A bridge whose remote出口 is a fake built through the `createRemoteClient` seam,
 * so the test can watch how many clients were built and what each one was told
 * to send — no network, no key file. `live.remote` is mutated in place to mimic a
 * volatile hot commit from the settings page.
 */
async function remoteBridge(overrides = {}) {
  const storage = overrides.storage ?? createStorage()
  const base = resolveConfig({})
  const live = { ...base, remote: { ...base.remote, ...(overrides.remote ?? {}) } }
  const created = []
  const sent = []
  const bridge = createMemoryBridge({
    config: live,
    logger: { info() {}, warn() {}, debug() {} },
    clock: () => FIXED,
    createRemoteClient(options) {
      created.push(options)
      return {
        enabled: options.enabled === true,
        sealMode: options.sealMode,
        send: async fact => { sent.push({ fact, url: options.url }); return { status: 'ok' } },
        search: async () => ({ records: [], remote: { status: 'ok', returned: 0, merged: 0, remoteOnly: 0, conflict: 0, rejected: 0 } }),
        flush: async () => 0,
        stats: () => ({}),
      }
    },
  })
  bridge.attach(storage.storageDomain)
  await bridge.flush()
  return { bridge, live, created, sent, storage }
}

test('the remote store is not called on sync while config.remote.enabled is false at mount', async () => {
  const { bridge, created, sent } = await remoteBridge({ remote: { enabled: false, url: 'http://first.invalid/episodes' } })
  assert.deepEqual(await bridge.sync('session-r', [record(1)]), { written: 1 })
  await settle()
  assert.equal(sent.length, 0, 'disabled at mount: the fake never receives a package')
  assert.equal(created.length, 1, 'a disabled client is built once, and it is a no-op')
  assert.equal(created[0].enabled, false)
})

test('flipping config.remote.enabled to true on the live config forwards the next batch without a remount', async () => {
  const { bridge, live, sent } = await remoteBridge({ remote: { enabled: false, url: 'http://first.invalid/episodes' } })
  assert.deepEqual(await bridge.sync('session-r', [record(1)]), { written: 1 })
  await settle()
  assert.equal(sent.length, 0, 'the first sync does not forward: remote is still off')

  // Volatile hot commit: the settings page writes into the same object the bridge reads.
  live.remote.enabled = true

  assert.deepEqual(await bridge.sync('session-r', [record(1), record(2)]), { written: 1 })
  await waitUntil(() => sent.length === 1, 'the newly enabled client to forward the second batch')
  assert.deepEqual(sent.map(item => item.fact.seq), [2], 'only the row that landed this time is forwarded')
  assert.equal(sent[0].url, 'http://first.invalid/episodes')
})

test('changing config.remote.url rebuilds the remote client before the next sync', async () => {
  const { bridge, live, created, sent } = await remoteBridge({ remote: { enabled: true, url: 'http://first.invalid/episodes' } })
  assert.deepEqual(await bridge.sync('session-r', [record(1)]), { written: 1 })
  await waitUntil(() => sent.length === 1, 'the first forward')
  assert.equal(created.length, 1)
  assert.equal(sent[0].url, 'http://first.invalid/episodes')

  live.remote.url = 'http://second.invalid/episodes'
  assert.deepEqual(await bridge.sync('session-r', [record(1), record(2)]), { written: 1 })
  await waitUntil(() => sent.length === 2, 'the rebuilt client to forward the second batch')
  assert.equal(created.length, 2, 'a changed url rebuilds the client by its signature')
  assert.equal(created[1].url, 'http://second.invalid/episodes')
  assert.equal(sent[1].url, 'http://second.invalid/episodes')

  assert.deepEqual(await bridge.sync('session-r', [record(1), record(2), record(3)]), { written: 1 })
  await waitUntil(() => sent.length === 3, 'the third forward')
  assert.equal(created.length, 2, 'an unchanged signature reuses the client it already built')
})

test('a pathless remote.url is routed to /episodes before the client is built', async () => {
  const { bridge, live, created, sent } = await remoteBridge({ remote: { enabled: true, url: 'http://tail.invalid:8123' } })
  assert.deepEqual(await bridge.sync('session-r', [record(1)]), { written: 1 })
  await waitUntil(() => sent.length === 1, 'the forward to land')

  assert.equal(created.length, 1)
  assert.equal(created[0].url, 'http://tail.invalid:8123/episodes', 'a bare service root is given the /episodes route')
  assert.equal(sent[0].url, 'http://tail.invalid:8123/episodes', 'the package goes to the route, not the root path')
  assert.equal(live.remote.url, 'http://tail.invalid:8123', 'the setting itself keeps what the user typed')
})

test('a remote.url that already carries a path is used verbatim, never double-appended', async () => {
  const { bridge, live, created, sent } = await remoteBridge({ remote: { enabled: true, url: 'http://tail.invalid:8123' } })
  assert.deepEqual(await bridge.sync('session-r', [record(1)]), { written: 1 })
  await waitUntil(() => sent.length === 1, 'the first forward')
  assert.equal(created[0].url, 'http://tail.invalid:8123/episodes')

  live.remote.url = 'http://tail.invalid:8123/episodes'
  assert.deepEqual(await bridge.sync('session-r', [record(1), record(2)]), { written: 1 })
  await waitUntil(() => sent.length === 2, 'the second forward')
  assert.equal(created[1].url, 'http://tail.invalid:8123/episodes', 'an explicit /episodes is left alone')
  assert.equal(sent[1].url, 'http://tail.invalid:8123/episodes')

  live.remote.url = 'http://gateway.invalid/ledger/v1'
  assert.deepEqual(await bridge.sync('session-r', [record(1), record(2), record(3)]), { written: 1 })
  await waitUntil(() => sent.length === 3, 'the third forward')
  assert.equal(created[2].url, 'http://gateway.invalid/ledger/v1', 'a gateway prefix is the user\'s route, not ours to rewrite')
  assert.equal(sent[2].url, 'http://gateway.invalid/ledger/v1')
})

/**
 * 一条会话事件，按会话日志写下的形状。
 *
 * `user/message` 的正文在 `data.content`；`assistant/message` 的 `data` 顶层只有
 * `turn` / `step` / `message` / `usage` / `stream`，回复本身在 `data.message.content`。
 * 这两把键不一样，就是 assistant 回复此前没落库的原因。
 */
function userPrompt(seq, text) {
  return {
    type: 'user/message',
    seq,
    time: new Date(Date.parse('2026-11-26T07:00:00.000Z') + seq * 60_000).toISOString(),
    surfaceOp: 'append',
    data: { id: `msg-${seq}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
  }
}

function assistantReply(seq, content) {
  return {
    type: 'assistant/message',
    seq,
    time: new Date(Date.parse('2026-11-26T07:00:00.000Z') + seq * 60_000).toISOString(),
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 0,
      message: { id: `msg-${seq}`, role: 'assistant', source: { kind: 'model' }, content },
      usage: {},
      stream: [],
    },
  }
}

test('assistant 的裁决回复在默认 roles 下也折成记录并落进 facts', async () => {
  // 默认配置：`config.roles` 就是 lib/config.js 的 DEFAULTS.roles。
  assert.deepEqual(config.roles, ['user', 'assistant'])

  const projection = createLedgerProjection(config)
  const events = [
    userPrompt(1, '体重 64.8kg，比昨天掉 0.2'),
    assistantReply(2, [{ type: 'text', text: '违规定性：自行释放，坦白从轻。扣分 2 分，罚一项小任务。' }]),
    // 只有思考块、没有正文的回复不构成一条可归类的记录。
    assistantReply(3, [{ type: 'reasoning', text: '先算一下这周的量。' }]),
  ]
  const state = events.reduce((accumulator, event) => projection.apply(accumulator, event), projection.init({ id: 'session-fix' }, 0))

  assert.deepEqual(state.records.map(entry => entry.role), ['user', 'assistant'], '回复的正文在 data.message.content，折叠要读到它')
  assert.equal(state.records[1].seq, 2)
  assert.equal(state.records[1].category, 'violation', '违规定性的回复归进违规档')

  const { storage, bridge } = await bridgeWith()
  assert.deepEqual(await bridge.sync('session-fix', state.records), { written: 2 })

  const facts = storage.tables.get(TABLE_FACTS)
  assert.equal(facts.size, 2, '一条 user 记录、一条 assistant 记录，两行 facts')
  assert.deepEqual(
    [...facts.values()].map(row => ({ seq: row.seq, role: row.role, category: row.category })),
    [{ seq: 1, role: 'user', category: 'weight' }, { seq: 2, role: 'assistant', category: 'violation' }],
  )
  assert.equal(facts.get(factKey('session-fix', 2)).role, 'assistant', 'assistant 那一行按自己的 seq 落库')

  // 查账不受影响：user 一侧的读取口径没变，多一条 assistant 记录不动它。
  const userOnly = await bridge.readFacts({ role: 'user' })
  assert.equal(userOnly.total, 1, '按 role 查 user 仍然只有那一条报备')
  assert.deepEqual(userOnly.records.map(row => row.seq), [1])
})

test('口径指纹含抽取方式与抽取模型：keyword 与 model 两档分得开', () => {
  const keyword = resolveConfig({})
  const model = resolveConfig({ extractMode: 'model', classifyModel: 'bifrost/qwen-small' })
  const keywordParts = caliberParts(keyword)
  const modelParts = caliberParts(model)

  assert.equal(keywordParts.extractMode, 'keyword', '默认档是关键词')
  assert.equal(modelParts.extractMode, 'model')
  assert.match(modelParts.classifyModel, /^[0-9a-f]{8}$/u, '模型 id 折成 8 位指纹，不落原文')
  assert.notEqual(keywordParts.classifyModel, modelParts.classifyModel, '配了模型与没配模型不是同一代')
  assert.notEqual(
    caliberFingerprint(keyword),
    caliberFingerprint(model),
    '同一句话两档归出来的东西不同，指纹必须分得开',
  )

  // 画像印章与版本行都带这两项：读侧才比得出"这条是按哪一路归的"。
  const seal = profileEvidence(model).caliber
  assert.equal(seal.extractMode, 'model')
  assert.equal(seal.classifyModel, modelParts.classifyModel)
  const row = versionEvidence(model)
  assert.equal(row.extractMode, 'model')
  assert.equal(row.classifyModel, modelParts.classifyModel)

  // 换模型也算换代；前后空白与大小写不算改口径（归一在 `modelStamp` 里）。
  assert.notEqual(
    caliberFingerprint(resolveConfig({ extractMode: 'model', classifyModel: 'bifrost/qwen-large' })),
    caliberFingerprint(model),
    '换模型换指纹',
  )
  assert.equal(
    caliberFingerprint(resolveConfig({ extractMode: 'model', classifyModel: '  BIFROST/QWEN-SMALL  ' })),
    caliberFingerprint(model),
    '书写差异不算改口径',
  )
})

test('画像印章缺 extractMode/classifyModel：按缺失报 stale，不念成一致', async () => {
  const { storage, bridge } = await bridgeWith()
  await bridge.sync('session-a', [record(1, { fields: { valueKg: 64.8 } })])
  await bridge.flush()
  const fresh = bridge.profileSnapshot()
  assert.equal(fresh.stale, undefined, '刚提炼的画像按现口径，不标 stale')

  const stored = storage.tables.get(TABLE_PROFILE).get(PROFILE_KEY)
  assert.equal(profileCaliberMatches(stored, config), true, '八项齐且全同才判 fresh')

  // 1.7.0 之前写下的印章：核心四项 + subtypes + extractor 都在，没有抽取那两项。
  const sixKey = { ...stored, caliber: { ...stored.caliber } }
  delete sixKey.caliber.extractMode
  delete sixKey.caliber.classifyModel
  assert.equal(PROFILE_SCHEMA.parse(sixKey), sixKey, '六键印章形状合法，缺的是证据')
  assert.equal(profileCaliberMatches(sixKey, config), false, '缺两项不判 fresh')

  storage.tables.get(TABLE_PROFILE).set(PROFILE_KEY, sixKey)
  const snap = bridge.profileSnapshot()
  assert.equal(snap.stale, true, '缺两项要按 stale 重算，不能照原样念')
  assert.deepEqual(snap.staleReasons, ['rules'], '没有差项可报：理由落回"看不出是哪一项"')
  assert.equal(snap.counts.facts, 1, '重算照现有事实走')
  assert.equal(storage.tables.get(TABLE_PROFILE).get(PROFILE_KEY), sixKey, '读侧只回退、不回写')
})

test('模型抽取失败：info 级、同一会话只报第一条、文案带原因', async () => {
  const logs = []
  const sink = level => (pattern, ...rest) => logs.push({ level, pattern, rest })
  const modelConfig = resolveConfig(
    { extractMode: 'model', classifyModel: 'fake-model', extractTimeoutMs: 10 },
  )
  const bridge = createMemoryBridge(
    {
      config: modelConfig,
      logger: { info: sink('info'), warn: sink('warn'), debug: sink('debug') },
      clock: () => FIXED,
      // 永不返回：每一次抽取都以 timeout 落空。
      complete: () => new Promise(() => {}),
    },
  )
  const storage = createStorage()
  bridge.attach(storage.storageDomain)
  await bridge.flush()

  assert.deepEqual(await bridge.sync('session-a', [record(1)]), { written: 1 })
  assert.deepEqual(await bridge.sync('session-a', [record(2, { summary: '刷牙漱口第 2 次' })]), { written: 1 })
  assert.deepEqual(await bridge.sync('session-b', [record(3)]), { written: 1 })

  const failures = logs.filter(entry => entry.pattern.includes('model extraction fell back'))
  assert.equal(failures.length, 2, '同一会话只报第一条；另一个会话各报一条')
  assert.deepEqual(failures.map(entry => entry.level), ['info', 'info'], '失败日志是 info，不是 debug')
  assert.equal(logs.some(entry => entry.level === 'debug'), false, '不再走 debug')
  const rendered = failures.map(entry => format(entry.pattern, ...entry.rest))
  assert.match(rendered[0], /session-a/u)
  assert.match(rendered[0], /\(timeout\)$/u, '文案带具体原因')
  assert.match(rendered[1], /session-b/u)
  assert.equal(storage.tables.get(TABLE_FACTS).size, 3, '记录照写，一条不丢')
})

test('版本行缺 extractMode/classifyModel：报进 missing，不当作一致', () => {
  const evidence = versionEvidence(config)
  const filled = { version: config.frameworkVersion, ...evidence }
  const legacy = { ...filled }
  delete legacy.extractMode
  delete legacy.classifyModel
  const parts = caliberParts(legacy, { storedRow: true })
  assert.equal(parts.extractMode, null, '行里没记抽取方式就是显式缺失')
  assert.equal(parts.classifyModel, null, '行里没记抽取模型也是显式缺失')
  // 显式缺失不许被压成"等于现常量"：补齐之后才是同一枚指纹。
  assert.notEqual(caliberFingerprint(legacy, { storedRow: true }), caliberFingerprint(config))
  assert.equal(caliberFingerprint(filled, { storedRow: true }), caliberFingerprint(config))
})

test('事实治理：修正落到盘上，历史里留着旧值', async () => {
  const { storage, bridge } = await bridgeWith()
  await bridge.sync('session-a', [record(1)])

  const before = await bridge.getFact('session-a', 1)
  assert.equal(before.lifecycle, 'active')
  assert.equal(before.confirmed, false)
  assert.deepEqual(before.fields, { valueKg: 64.8 })

  const result = await bridge.governFact('session-a', 1, {
    op: 'revise',
    patch: { fields: { valueKg: 64.1 }, summary: '改口：64.1', reason: '看错刻度' },
  })
  assert.equal(result.ok, true)
  assert.equal(result.fact.summary, '改口：64.1')
  assert.equal(result.fact.revisions.length, 1)
  assert.equal(result.fact.revisions[0].reason, '看错刻度')

  // 盘上那一行也变了，且旧值在历史里。
  const onDisk = storage.tables.get(TABLE_FACTS).get(factKey('session-a', 1))
  assert.equal(onDisk.summary, '改口：64.1')
  assert.deepEqual(onDisk.revisions[0].changes.fields.from, { valueKg: 64.8 })
  assert.deepEqual(onDisk.revisions[0].changes.fields.to, { valueKg: 64.1 })
})

test('事实治理：确认能把推断升格，墓碑后检索不可见、导出默认也不给', async () => {
  const { bridge } = await bridgeWith()
  await bridge.sync('session-a', [record(1)])

  const confirmed = await bridge.governFact('session-a', 1, {
    op: 'confirm',
    options: { epistemic: 'reported', note: '我确实报过' },
  })
  assert.equal(confirmed.ok, true)
  assert.equal(confirmed.fact.confirmed, true)
  assert.equal(confirmed.fact.epistemic, 'reported')

  const forgotten = await bridge.governFact('session-a', 1, {
    op: 'forget',
    options: { reason: '不想留' },
  })
  assert.equal(forgotten.ok, true)
  assert.equal(forgotten.fact.lifecycle, 'tombstoned')

  // 墓碑仍在盘上（审计可见），但导出默认不含它。
  assert.equal(await bridge.getFact('session-a', 1) !== null, true, '墓碑行读得到，审计要看')
  const plain = await bridge.exportFacts({})
  assert.equal(plain.facts.length, 0, '默认导出不含墓碑')
  const audited = await bridge.exportFacts({ includeTombstoned: true })
  assert.equal(audited.facts.length, 1)
  assert.equal(audited.facts[0].lifecycle, 'tombstoned')
})

test('事实治理：取代把旧的标 superseded 并指回新的，两条都在盘上', async () => {
  const { storage, bridge } = await bridgeWith()
  await bridge.sync('session-a', [record(1), record(2, { fields: { valueKg: 64.2 }, summary: '第二天 64.2' })])

  const result = await bridge.governFact('session-a', 1, {
    op: 'supersede',
    with: { owner: 'session-a', seq: 2 },
  })
  assert.equal(result.ok, true)
  assert.equal(result.fact.lifecycle, 'superseded')
  assert.equal(result.fact.supersededBy, result.with.id)

  const facts = storage.tables.get(TABLE_FACTS)
  assert.equal(facts.get(factKey('session-a', 1)).lifecycle, 'superseded')
  assert.equal(facts.get(factKey('session-a', 2)).lifecycle, 'active')

  // 默认导出只剩新的那条。
  const exported = await bridge.exportFacts({})
  assert.equal(exported.facts.length, 1)
  assert.equal(exported.facts[0].seq, 2)
})

test('事实治理：未知操作、不存在的行、非法写入都被点名拒绝', async () => {
  const { bridge } = await bridgeWith()
  await bridge.sync('session-a', [record(1)])

  assert.match(String((await bridge.governFact('session-a', 1, { op: 'nonsense' })).problem), /unknown governance op/u)
  assert.match(String((await bridge.governFact('session-a', 99, { op: 'forget' })).problem), /not found/u)
  assert.match(
    String((await bridge.governFact('session-a', 1, { op: 'supersede', with: { owner: 'session-a', seq: 99 } })).problem),
    /superseding fact was not found/u,
  )
  // 写回时坏行被校验挡下，不进盘。
  const bad = await bridge.writeFactRows([{ ...factOf('session-a', record(1), '1.0.0'), confidence: 5 }])
  assert.equal(bad.ok, false)
  assert.match(String(bad.problem), /confidence/u)
})

test('导出：按会话与分类过滤，且改导出副本不影响库里的行', async () => {
  const { storage, bridge } = await bridgeWith()
  await bridge.sync('session-a', [record(1)])
  await bridge.sync('session-b', [record(1, { category: 'diet', subtype: 'lunch', fields: { items: ['饭'] } })])

  const all = await bridge.exportFacts({})
  assert.equal(all.facts.length, 2)
  const onlyA = await bridge.exportFacts({ sessionId: 'session-a' })
  assert.equal(onlyA.facts.length, 1)
  const onlyDiet = await bridge.exportFacts({ category: 'diet' })
  assert.equal(onlyDiet.facts.length, 1)

  // 深拷贝：改导出结果不该动到库。
  all.facts[0].fields.valueKg = 1
  const disk = storage.tables.get(TABLE_FACTS).get(factKey('session-a', 1))
  assert.deepEqual(disk.fields, { valueKg: 64.8 })
})
