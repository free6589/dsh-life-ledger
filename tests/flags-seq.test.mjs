/**
 * Two "writer and reader have to agree" boundaries, in one suite.
 *
 * - **Health flags.** `healthProfile` writes `subtype:severity@day`, `humanFlag` cuts it
 *   back apart on `@` and `:`. A subtype or severity that itself carries one of those
 *   characters used to shift every field after it: `injury:deep` + `high` read back as
 *   `injury(deep) …`. The writer now percent-encodes each part and the reader decodes it,
 *   so the round trip is exact — and a plain flag (`illness:high@2026-11-02`) is still
 *   byte-identical, which is the shape `docs/METHOD.md` documents.
 * - **seq upper bound.** The facts key is `<sessionId>_<seq>` and has to satisfy the
 *   backend's `[A-Za-z0-9_-]+`. `String(1e21)` is `1e+21`, so a seq at or above 1e21 can
 *   never become a legal key, and the high-water arithmetic (`max` / `min`, `min - 1`) is
 *   no longer integer-exact up there. seq therefore means `0 ≤ seq < 1e21`.
 *
 * A float caveat worth knowing when reading the boundary cases: `1e21 - 1` is not
 * representable as a double and evaluates to `1e21` itself, so "the largest seq below
 * 1e21" has to be written as the next representable value down, `1e21 - 131072`.
 *
 * Run with `node --test scripts/flags-seq-test.mjs`.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { resolveConfig } from '../lib/config.js'
import {
  DOMAIN_SPEC, FACT_SCHEMA, SEQ_LIMIT, TABLE_FACTS,
  assertDomainSpec, createMemoryBridge, factKey, factOf,
} from '../lib/memory.js'
import { deriveProfile, profileLines } from '../lib/profile.js'

const config = resolveConfig({})
const FIXED = new Date('2026-11-26T08:00:00.000Z')
const BASE = Date.parse('2026-11-01T00:00:00.000Z')

/** One day offset as an ISO stamp. */
function day(offset) {
  return new Date(BASE + offset * 86_400_000).toISOString()
}

/** One projection record, as `lib/fold.js` produces it (and `deriveProfile` consumes). */
function fact(entry) {
  return {
    seq: entry.seq ?? 0,
    time: entry.time,
    category: entry.category ?? 'body',
    subtype: entry.subtype ?? 'general',
    role: entry.role ?? 'user',
    about: entry.about ?? 'sub',
    fields: entry.fields ?? {},
    summary: entry.summary ?? '原文不该出现在画像里',
    frameworkVersion: '1.0.0',
  }
}

/** The health-flag line of a profile's conclusion block. */
function flagLine(profile) {
  const line = profileLines(profile).find(entry => entry.startsWith('- 健康标记：'))
  assert.ok(line !== undefined, `画像里没有健康标记那一行：${profileLines(profile).join(' / ')}`)
  return line
}

/** A storageDomain stand-in: the parts of the real facility the bridge uses. */
function createStorage() {
  const tables = new Map()
  const calls = { opens: 0, puts: [] }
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
      calls.opens += 1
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

/** A bridge over the stub, already attached and settled. */
async function bridgeWith() {
  const storage = createStorage()
  const warnings = []
  const bridge = createMemoryBridge({
    config,
    logger: { info() {}, warn: (format, ...rest) => warnings.push([format, ...rest]) },
    clock: () => FIXED,
  })
  bridge.attach(storage.storageDomain)
  await bridge.flush()
  return { storage, bridge, warnings }
}

// ---------------------------------------------------------------- health flags

test('a health flag whose parts carry a separator still reads back in place', () => {
  // severity 不是字面上的 `high` 时，标记靠就医动作进场（`fields.action`），
  // 这样转义过的值才有机会出现在 flags 里。
  const profile = deriveProfile([
    fact({ time: day(1), subtype: 'injury:deep', fields: { severity: 'high@home', action: 'visit' }, seq: 1 }),
    fact({ time: day(2), subtype: 'a%b', fields: { severity: 'low', action: 'visit' }, seq: 2 }),
  ], config, day(3))

  // 写侧：分隔符被转义，段与段之间只剩两个真的分隔符。
  assert.deepEqual(profile.health.flags, [
    'a%25b:low@2026-11-03',
    'injury%3Adeep:high%40home@2026-11-02',
  ], '三段各自转义，正常字符原样保留')

  // 读侧：还原成原文，不串位。
  const line = flagLine(profile)
  assert.match(line, /a%b\(low\) 11-03/u, 'subtype 里的 % 还原')
  assert.match(line, /injury:deep\(high@home\) 11-02/u, 'subtype 里的 : 与 severity 里的 @ 都还原')
  assert.doesNotMatch(line, /injury\(deep\)/u, '旧实现按分隔符硬切会读成 injury(deep)')
})

test('a plain health flag keeps the exact shape the docs document', () => {
  const profile = deriveProfile([
    fact({ time: day(1), subtype: 'illness', fields: { severity: 'high' }, seq: 1 }),
    fact({ time: day(2), subtype: 'pain', fields: { severity: 'high' }, seq: 2 }),
  ], config, day(3))

  assert.deepEqual(profile.health.flags, ['illness:high@2026-11-02', 'pain:high@2026-11-03'],
    '转义对正常值逐字节不变')
  assert.match(flagLine(profile), /- 健康标记：illness\(high\) 11-02、pain\(high\) 11-03/u)
})

test('two health flags that only differ past a separator stay two flags', () => {
  // 旧实现里这两条都会写成 `x:y` 家族的同一个串（切分点一致、两段拼起来相同），
  // 转义之后它们仍然是两条不同的标记：去重不会吃掉其中一条。
  const profile = deriveProfile([
    fact({ time: day(1), subtype: 'a', fields: { severity: 'b:c', action: 'visit' }, seq: 1 }),
    fact({ time: day(1), subtype: 'a:b', fields: { severity: 'c', action: 'visit' }, seq: 2 }),
  ], config, day(2))

  assert.deepEqual(profile.health.flags, ['a%3Ab:c@2026-11-02', 'a:b%3Ac@2026-11-02'])
  const line = flagLine(profile)
  assert.match(line, /a:b\(c\) 11-02/u)
  assert.match(line, /a\(b:c\) 11-02/u)
})

// ------------------------------------------------------------------------ seq

test('a seq at the 1e21 bound gets no key and no schema pass', () => {
  // 旧护栏 `Number.isInteger(seq) && seq >= 0` 对这个值是放行的——它确实是整数。
  assert.equal(Number.isInteger(SEQ_LIMIT), true, '1e21 是整数，所以旧护栏放过它')
  assert.match(String(SEQ_LIMIT), /\+/u, 'String(1e21) 带 + 号，装不进 [A-Za-z0-9_-]+')

  assert.throws(() => factKey('session-a', SEQ_LIMIT), /below 1e21/u, '1e21 拿不到 key')
  assert.throws(() => factKey('session-a', SEQ_LIMIT + 1024), /below 1e21/u, '再大同样拒收')

  // factOf 只是照抄 seq（投影是真相源，校验在落盘边界上），拦人的是 schema。
  const carried = factOf('session-a', fact({ seq: SEQ_LIMIT, time: FIXED.toISOString() }), '1.0.0')
  assert.equal(carried.seq, SEQ_LIMIT, 'factOf 不改写 seq')
  assert.throws(() => FACT_SCHEMA.parse(carried), /seq must be a non-negative integer below 1e21/u)
  // 合法值照旧通过，墙不是一刀切的。
  assert.equal(FACT_SCHEMA.parse({ ...carried, seq: 0 }).seq, 0)
})

test('a record with a seq of 1e21 is skipped and counted, and the rest of the batch still lands', async () => {
  const { storage, bridge, warnings } = await bridgeWith()
  const facts = storage.tables.get(TABLE_FACTS)

  const written = await bridge.sync('session-a', [
    fact({ seq: 1, time: FIXED.toISOString() }),
    fact({ seq: SEQ_LIMIT, time: FIXED.toISOString() }),
  ])

  assert.deepEqual(
    written, { written: 1, refused: 1 },
    '超界那条跳过并记数：不给它落行，也不让它把同批的合法 seq 一起扣下',
  )
  assert.deepEqual([...facts.keys()], [factKey('session-a', 1)], '库里只有那条合法 seq')
  assert.equal(warnings.length, 1, '跳过喊一次就够')
  assert.match(String(warnings[0][0]), /skipping memory record/u)
  assert.match(String(warnings[0][3]), /below 1e21/u, '日志里说清是哪条约束')
  assert.equal(bridge.status, 'ready', '一条坏记录不带走整个库')

  // 库照旧能用：下一条合法记录正常落盘。
  const next = await bridge.sync('session-a', [fact({ seq: 1, time: FIXED.toISOString() }), fact({ seq: 2, time: FIXED.toISOString() })])
  assert.deepEqual(next, { written: 1 })
  assert.ok(facts.has(factKey('session-a', 2)))
})

test('a stored row past the bound never becomes the watermark', async () => {
  const storage = createStorage()
  await storage.storageDomain.open(DOMAIN_SPEC)
  const facts = storage.tables.get(TABLE_FACTS)
  // 绕过 put 直接塞一行超界事实：key 与 value 都不是这一版会写出来的东西
  // （旧版的 `1e+21` key 后端也拒），用来证明核查看见它会跳过、而不是当水位。
  facts.set('session-a_1e+21', { ...factOf('session-a', fact({ seq: 0, time: FIXED.toISOString() }), '1.0.0'), seq: SEQ_LIMIT })

  const bridge = createMemoryBridge({ config, logger: { info() {}, warn() {} }, clock: () => FIXED })
  bridge.attach(storage.storageDomain)
  await bridge.flush()

  const written = await bridge.sync('session-a', [fact({ seq: 1, time: FIXED.toISOString() }), fact({ seq: 2, time: FIXED.toISOString() })])
  assert.deepEqual(written, { written: 2 }, '那行超界 seq 不该把这两条挡在外面')
  // 水位若把它算进去，storedMax 就成了 1e21，批里这两条都会被记成"缺行"。
  assert.deepEqual(bridge.watermarkStats(), { probes: 1, skipped: 0, rewritten: 0, holes: 0 })
  assert.ok(facts.has(factKey('session-a', 1)) && facts.has(factKey('session-a', 2)))
})

test('the largest representable seq below the bound still round-trips', async () => {
  // 浮点事实：1e21 - 1 与 1e21 是同一个 double（差 1 远小于该量级的 ULP 2^17），
  // 所以"1e21-1 合法"只能用真正落在 1e21 下方的那一个数来说。
  assert.equal(SEQ_LIMIT - 1, SEQ_LIMIT, '1e21-1 的字面量会进位上取整成 1e21')
  assert.equal(999999999999999999999, SEQ_LIMIT, '所以这个字面量本身就是 1e21，按上界拒收')
  const top = SEQ_LIMIT - 131_072
  assert.ok(top < SEQ_LIMIT, '这一个才是 1e21 下方最大的 double')

  const key = factKey('session-a', top)
  assert.match(key, /^[A-Za-z0-9_-]+$/u, '边界值算出来的 key 仍然合法')
  assert.equal(key, `session-a_${String(top)}`)

  const { storage, bridge } = await bridgeWith()
  const written = await bridge.sync('session-a', [fact({ seq: 0, time: FIXED.toISOString() }), fact({ seq: top, time: FIXED.toISOString() })])
  assert.deepEqual(written, { written: 2 })
  const facts = storage.tables.get(TABLE_FACTS)
  assert.ok(facts.has(key), '边界上那条真的落盘了')
  assert.equal(facts.get(key).seq, top)
  assert.equal(bridge.profileSnapshot().counts.facts, 2, '画像照旧按全部事实重算')
})
