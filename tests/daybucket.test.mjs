/**
 * 自然日桶（F1）与跨日冻结（F2）。
 *
 * 两条缺陷是同一个钟的两面：
 *
 * - **F1 桶错位**：`release.holdDays` 原来按"满 24 小时"算
 *   （`floor((now - anchor) / 86400000)`），而读侧判断"结论还能不能复用"用的是
 *   自然日序号（`dayIndexOf`）。两把尺子不同步——锚点 23:00 时，00:00 换了一天，
 *   可"满一天"要到次日 23:00——于是存在一段"缓存说还在同一天、结论该往前跳一天"
 *   的窗口，注入段把昨天算的第 N 天继续念下去。现在两端都换成自然日序号，差值
 *   就是同一把尺子量出来的天数。
 * - **F2 跨日冻结**：现口径快照（版本对得上）原来被原样返回，五支里唯一跟 `now`
 *   走的 `release.holdDays` 因此冻在写侧算它的那一天。现在读侧只重算这一支、
 *   不回写；口径值取快照自己记的 `limitDays`，所以热改设置本身仍然不触发重算
 *   （R2：改设置不重算，等下一次写入）——只有时钟推进才让结论动。
 *
 * 五个用例覆盖：错位桶、memo 的换天与 holdDays 同时发生、跨日解冻、读侧不回写、
 * 设置变更不动读侧结论，以及 memo 与读侧从同一批输入得到同一支结论。
 *
 * Run with `node --test scripts/daybucket-test.mjs`.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { resolveConfig } from '../lib/config.js'
import {
  PROFILE_KEY, TABLE_FACTS, TABLE_PROFILE, assertDomainSpec, createMemoryBridge,
} from '../lib/memory.js'
import { createProfileMemo, deriveProfile } from '../lib/profile.js'
import { FRAMEWORK_VERSION } from '../lib/taxonomy.js'

/** 一天。 */
const DAY = 86_400_000

/** 释放锚点：23:00Z。它离自然日边界只有一小时，错位桶就是在这里露出来的。 */
const ANCHOR_TIME = '2026-11-26T23:00:00.000Z'

/** 写侧那一刻：锚点之后半小时，同一个自然日。 */
const WRITTEN_AT = new Date('2026-11-26T23:30:00.000Z')

/** 安静日志：这些用例不关心日志。 */
const silent = { info() {}, warn() {} }

/**
 * 一条投影记录，形状与 `lib/fold.js` 产出的一致。
 *
 * @param {object} entry - 覆盖项。
 * @returns {object} 记录。
 */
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
    frameworkVersion: entry.frameworkVersion ?? FRAMEWORK_VERSION,
    ...(entry.source === undefined ? {} : { source: entry.source }),
  }
}

/**
 * 一条"扣住"记录：没有显式天数，`release.holdDays` 由 `now` 与它的时间算。
 *
 * @returns {object} 记录。
 */
function holdRecord() {
  return fact({
    time: ANCHOR_TIME,
    category: 'release',
    subtype: 'hold',
    fields: { eventType: 'hold' },
    seq: 1,
  })
}

/**
 * storageDomain 的替身：只实现 bridge 用到的那几面（open / get / table 的
 * get·entries·put·close），写入仍按 domain 规格校一次值。
 *
 * @returns {{tables: Map<string, Map<string, object>>, storageDomain: object}} 库与外观。
 */
function createStorage() {
  const tables = new Map()
  const handles = new Map()

  const tableHandle = (state, spec, name) => {
    let store = tables.get(name)
    if (store === undefined) {
      store = new Map()
      tables.set(name, store)
    }
    const assertReadable = () => {
      if (state.closed) {
        throw Object.assign(new Error(`domain '${spec.name}' is closed`), { code: 'closed' })
      }
    }
    return {
      get(key) {
        assertReadable()
        return store.get(key)
      },
      keys() {
        assertReadable()
        return store.keys()
      },
      entries() {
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
      if (handles.has(spec.name)) {
        throw Object.assign(new Error(`domain '${spec.name}' is already open`), { code: 'already-open' })
      }
      for (const name of Object.keys(spec.tables)) tables.set(name, new Map())
      const state = { closed: false }
      const handle = {
        name: spec.name,
        table: name => tableHandle(state, spec, name),
        async close() {
          state.closed = true
          handles.delete(spec.name)
        },
      }
      handles.set(spec.name, handle)
      return handle
    },
    get(name) {
      return handles.get(name)
    },
  }

  return { tables, storageDomain }
}

/**
 * 一个已挂载、已落过 facts 的 bridge，外加可推进的时钟。
 *
 * `sync` 会按当时的时钟提炼一份画像——那就是"写侧算出来的第 N 天"。
 *
 * @param {object[]} records - 先落进 facts 的记录。
 * @returns {Promise<{storage: object, bridge: object, config: object, at: () => Date,
 *   advance: (millis: number) => void}>} 库、bridge、配置与时钟。
 */
async function bridgeWithCurrent(records) {
  const storage = createStorage()
  const config = resolveConfig({})
  let now = new Date(WRITTEN_AT.getTime())
  const bridge = createMemoryBridge({ config, logger: silent, clock: () => now })
  bridge.attach(storage.storageDomain)
  await bridge.flush()
  await bridge.sync('session-a', records, { frameworkVersion: config.frameworkVersion })
  await bridge.flush()
  return {
    storage,
    bridge,
    config,
    at: () => now,
    advance: (millis) => {
      now = new Date(now.getTime() + millis)
    },
  }
}

test('holdDays counts natural days, not whole 24-hour periods', () => {
  const config = resolveConfig({})
  const records = [holdRecord()]

  // 锚点 23:00Z，现在次日 01:00Z：只过了两小时，可已经是第二天。
  const lateNight = deriveProfile(records, config, '2026-11-27T01:00:00.000Z')
  assert.equal(lateNight.release.state, 'held')
  assert.equal(lateNight.release.holdDays, 1, '跨了自然日就是第 2 天，哪怕只过了 2 小时')

  // 反过来：锚点 01:00Z，现在同一天 23:00Z——过了 22 小时，仍是同一天。
  const early = deriveProfile([
    fact({ time: '2026-11-26T01:00:00.000Z', category: 'release', subtype: 'hold', fields: { eventType: 'hold' }, seq: 1 }),
  ], config, '2026-11-26T23:00:00.000Z')
  assert.equal(early.release.holdDays, 0, '还没换天，就还是第 1 天')
})

test('the memo flips its day bucket and holdDays at the same instant, and only those', () => {
  const config = resolveConfig({})
  const records = [
    holdRecord(),
    fact({ time: '2026-11-26T23:10:00.000Z', category: 'weight', fields: { valueKg: 64.8 }, seq: 2 }),
  ]
  const memo = createProfileMemo()

  const before = memo(records, config, '2026-11-26T23:30:00.000Z')
  assert.equal(before.release.holdDays, 0)
  assert.equal(
    memo(records, config, '2026-11-26T23:59:59.999Z'),
    before,
    '同一个自然日（哪怕已经是最后一毫秒）命中缓存，不去重算',
  )

  const after = memo(records, config, '2026-11-27T00:00:00.000Z')
  assert.notEqual(after, before, '换了自然日：结论不能复用')
  assert.equal(after.release.holdDays, 1, '换天的那一刻 holdDays 就走一天——与缓存判定同一个桶')
  assert.equal(after.updatedAt, before.updatedAt, '只有时钟往前走：时间戳停在数据变的那一次')
  for (const branch of ['weight', 'violations', 'health']) {
    assert.equal(after[branch], before[branch], `${branch} 支与时钟无关，按引用复用`)
  }
})

test('a snapshot from today is returned as is; the day after, the read side advances it', async () => {
  const { storage, bridge, config, advance } = await bridgeWithCurrent([holdRecord()])
  const stored = storage.tables.get(TABLE_PROFILE).get(PROFILE_KEY)
  assert.equal(stored.frameworkVersion, config.frameworkVersion, '写侧记的就是现口径')
  assert.equal(stored.release.holdDays, 0, '写侧那一刻还没换天')

  const first = bridge.profileSnapshot()
  assert.equal(first, stored, '同一天：原样返回存量快照（同一个对象引用）')
  assert.equal(first.stale, undefined, '口径对得上，不是旧口径回退')

  advance(DAY)
  const next = bridge.profileSnapshot()
  assert.notEqual(next, first, '跨日了：释放支必须跟着时钟走，不能冻在写侧那一天')
  assert.equal(next.release.holdDays, 1, '第 2 天')
  assert.equal(next.stale, undefined, '仍然不是旧口径回退')
  assert.equal(next.updatedAt, stored.updatedAt, '读侧重算不改写时间戳：这一轮变的不是数据')
  for (const branch of ['weight', 'violations', 'health']) {
    assert.equal(next[branch], stored[branch], `${branch} 支与时钟无关，按引用复用`)
  }
  assert.equal(bridge.profileSnapshot(), next, '同一个自然日里连问两次：只重算一次，返回同一个对象')
})

test('the read-side recompute never writes the snapshot back', async () => {
  const { storage, bridge, advance } = await bridgeWithCurrent([holdRecord()])
  const planted = storage.tables.get(TABLE_PROFILE).get(PROFILE_KEY)
  const before = { ...planted, release: { ...planted.release } }

  advance(DAY)
  const next = bridge.profileSnapshot()
  assert.equal(next.release.holdDays, 1, '读侧确实重算了')

  const onDisk = storage.tables.get(TABLE_PROFILE).get(PROFILE_KEY)
  assert.equal(onDisk, planted, '写侧仍是画像唯一的作者：盘上那一行连对象都没被换掉')
  assert.equal(onDisk.release.holdDays, 0, '回写的话这里会变成 1——读侧只回退、不回写')
  assert.deepEqual(onDisk, before, '盘上那一行逐字段没变')
})

test('a settings change alone never moves the read-side release', async () => {
  const { storage, bridge, config, advance } = await bridgeWithCurrent([holdRecord()])
  const stored = storage.tables.get(TABLE_PROFILE).get(PROFILE_KEY)
  assert.equal(bridge.profileSnapshot(), stored, '同一天同一口径：原样返回')

  // 热改口径：快照一行没动，读侧也不该跟着变（R2：改设置不重算，等下一次写入）。
  config.releaseLimit.windowDays = 3
  config.weightTarget.targetKg = 60
  assert.equal(bridge.profileSnapshot(), stored, '改设置不触发重算：拿回的还是同一份快照')
  assert.equal(bridge.profileSnapshot().release.limitDays, 30, '上限仍是快照记的那个口径')

  // 时钟推进时才重算，而重算的口径取快照自己记的那一份，不重读设置。
  advance(DAY)
  const next = bridge.profileSnapshot()
  assert.equal(next.release.holdDays, 1, '时钟推进：释放支重算')
  assert.equal(next.release.limitDays, 30, '重算只吃时钟：上限还是快照记的 30 天，没被热改的 3 天带偏')
})

test('the memo and the read side derive the same release from the same inputs', async () => {
  const { storage, bridge, config, advance, at } = await bridgeWithCurrent([holdRecord()])
  advance(DAY)
  const fromRead = bridge.profileSnapshot()

  // 同一批事实、同一个口径（快照记的 7 天 = 现配置的 7 天）、同一个时刻。
  const facts = [...storage.tables.get(TABLE_FACTS).values()]
  const fromMemo = createProfileMemo()(facts, config, at())
  assert.deepEqual(fromRead.release, fromMemo.release, '两处给出同一支结论：读侧不是第二套口径')
  assert.equal(fromRead.release.holdDays, fromMemo.release.holdDays)
})
