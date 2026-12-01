/**
 * 旧口径回退缓存的键（`memory.js` 的 `staleProfile`）。
 *
 * 回退结论是 `deriveProfile(facts, config, now)` 的结果，所以"能不能复用上一次那份"
 * 取决于三组输入：存量快照的身份、口径值（`weightTarget.targetKg` 与
 * `releaseLimit.windowDays`）、以及 `now` 落在哪个自然日（`release.holdDays` 按日算）。
 * 键里少一组，就会在"快照没变、别的变了"时把上一次的结论念成这一次的——改设置后
 * targetDelta / limitDays 停在上一个目标上，跨日后 holdDays 停在昨天。
 *
 * 四个用例覆盖两件事：口径两项各自令缓存失效、自然日推进令缓存失效；同一天同一份
 * 快照同一口径仍必须命中（否则回退就退化成每次渲染都重扫 facts）。
 *
 * Run with `node --test scripts/stalecache-key-test.mjs`.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { resolveConfig } from '../lib/config.js'
import {
  PROFILE_KEY, TABLE_PROFILE, assertDomainSpec, createMemoryBridge,
} from '../lib/memory.js'
import { deriveProfile } from '../lib/profile.js'

/** 回退缓存的时钟：几个用例都要一个固定、可推进的 `now`。 */
const FIXED = new Date('2026-11-26T08:00:00.000Z')

/** 一天。 */
const DAY = 86_400_000

/** 安静日志：这些用例不关心日志。 */
const silent = { info() {}, warn() {} }

/**
 * 一条投影记录，形状与 `lib/fold.js` 产出的一致。
 *
 * @param {number} seq - 会话内序号。
 * @param {object} [overrides] - 覆盖项。
 * @returns {object} 记录。
 */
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
    frameworkVersion: '1.3.0',
    ...overrides,
  }
}

/**
 * 一条"扣住"记录：`release.holdDays` 由 `now` 与它的时间算，正适合测跨日。
 *
 * @returns {object} 记录。
 */
function holdRecord() {
  return record(1, {
    time: '2026-11-26T07:00:00.000Z',
    category: 'release',
    subtype: 'hold',
    fields: { eventType: 'hold' },
    summary: '没有释放，第 1 天',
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
 * 换代后读侧遇到的那份存量快照：结论是旧口径算的，`frameworkVersion` 记着旧版本。
 *
 * @param {object} config - 现口径配置（取默认结论当底）。
 * @param {object} [overrides] - 覆盖项。
 * @returns {object} 快照行。
 */
function staleRow(config, overrides = {}) {
  return {
    ...deriveProfile([], config, FIXED),
    weight: { latestKg: 199.9, avg7d: 199.9, trendKg: 0, targetDelta: null, measuredAt: null, samples: 1 },
    counts: { facts: 1, sessions: 1, weightSamples: 1 },
    frameworkVersion: '1.0.0',
    updatedAt: FIXED.toISOString(),
    ...overrides,
  }
}

/**
 * 一个已挂载、已落过 facts 的 bridge，外加它上面那份旧口径快照。
 *
 * @param {object} config - resolved config（用例要就地热改它）。
 * @param {() => Date} clock - 可推进的时钟。
 * @param {object[]} records - 先落进 facts 的记录。
 * @returns {Promise<{storage: object, bridge: object}>} 库与 bridge。
 */
async function bridgeWithStale(config, clock, records) {
  const storage = createStorage()
  const bridge = createMemoryBridge({ config, logger: silent, clock })
  bridge.attach(storage.storageDomain)
  await bridge.flush()
  await bridge.sync('session-a', records, { frameworkVersion: config.frameworkVersion })
  await bridge.flush()
  storage.tables.get(TABLE_PROFILE).set(PROFILE_KEY, staleRow(config))
  return { storage, bridge }
}

test('改设置（weightTarget.targetKg）后，旧口径回退不再念缓存里的结论', async () => {
  const config = resolveConfig({ weightTarget: { targetKg: 65, toleranceKg: 0.5 } })
  const { bridge } = await bridgeWithStale(config, () => FIXED, [record(1)])

  const before = bridge.profileSnapshot()
  assert.equal(before.stale, true, '存量快照按旧口径记，读侧应走回退')
  assert.equal(before.weight.targetDelta, -0.2, '目标 65kg 时距目标 -0.2（64.8-65）')
  assert.equal(bridge.profileSnapshot(), before, '快照、口径、日期都没变：命中缓存，返回同一个对象')

  // 设置页热改目标：快照一行没动，可结论该跟着口径变。
  config.weightTarget.targetKg = 60
  const after = bridge.profileSnapshot()
  assert.notEqual(after, before, '口径值变了，缓存必须失效')
  assert.equal(after.weight.targetDelta, 4.8, '按新目标重算：64.8-60')
  assert.equal(after.stale, true, '仍然是旧口径快照的回退结论')
  assert.equal(bridge.profileSnapshot(), after, '新口径下再次连问：重新命中缓存')
})

test('改设置（releaseLimit.windowDays）后，旧口径回退不再念缓存里的结论', async () => {
  const config = resolveConfig({ releaseLimit: { windowDays: 7, maxReleases: 1 } })
  const { bridge } = await bridgeWithStale(config, () => FIXED, [holdRecord()])

  const before = bridge.profileSnapshot()
  assert.equal(before.release.state, 'held', '扣住状态照记录算')
  assert.equal(before.release.limitDays, 7, '上限跟着口径：7 天')
  assert.equal(bridge.profileSnapshot(), before, '同一天同一口径：命中缓存')

  config.releaseLimit.windowDays = 3
  const after = bridge.profileSnapshot()
  assert.notEqual(after, before, '口径值变了，缓存必须失效')
  assert.equal(after.release.limitDays, 3, '上限跟新口径：3 天')
})

test('跨自然日后，旧口径回退不再念昨天算的 holdDays', async () => {
  let now = FIXED
  const config = resolveConfig({})
  const { bridge } = await bridgeWithStale(config, () => now, [holdRecord()])

  const before = bridge.profileSnapshot()
  assert.equal(before.release.holdDays, 0, '锚点 07:00、现在 08:00：还没满一天')
  assert.equal(bridge.profileSnapshot(), before, '同一天：命中缓存')

  // 只有时钟往前走了一天，快照和记录都没动。
  now = new Date(now.getTime() + DAY)
  const after = bridge.profileSnapshot()
  assert.notEqual(after, before, '跨日了，缓存必须失效')
  assert.equal(after.release.holdDays, 1, '第 2 天：holdDays 跟着新的一天重算')
  assert.equal(after.stale, true, '跨日后仍然是旧口径快照的回退结论')
})

/**
 * 只认快照的活配置：`snapshot()` 第一次给 A、之后给 B；直接字段读记一笔并照旧给 A 的值（好让
 * 挂载与写入还能跑）。读侧若逐处读活配置，这两项计数就会说话。
 *
 * @param {object} first - 第一份快照。
 * @param {object} second - 之后每一次 `snapshot()` 给的快照。
 * @returns {{view: object, state: {snapshots: number, fields: number}}} 活配置外观与计数。
 */
function snapshotOnlyConfig(first, second) {
  const state = { snapshots: 0, fields: 0 }
  const view = new Proxy({}, {
    get(_target, key) {
      if (key === 'snapshot') {
        return () => {
          state.snapshots += 1
          return state.snapshots === 1 ? first : second
        }
      }
      if (typeof key === 'symbol') return undefined
      state.fields += 1
      return first[key]
    },
  })
  return { view, state }
}

test('旧口径回退只取一份快照，cfg 一路透传到重算', async () => {
  const first = resolveConfig({ weightTarget: { targetKg: 65, toleranceKg: 0.5 } })
  const second = resolveConfig({ weightTarget: { targetKg: 60, toleranceKg: 0.5 } })
  const { view, state } = snapshotOnlyConfig(first, second)

  const storage = createStorage()
  const bridge = createMemoryBridge({ config: view, logger: silent, clock: () => FIXED })
  bridge.attach(storage.storageDomain)
  await bridge.flush()
  await bridge.sync('session-a', [record(1)], { frameworkVersion: first.frameworkVersion })
  await bridge.flush()
  storage.tables.get(TABLE_PROFILE).set(PROFILE_KEY, staleRow(first))

  // 从这里起只看这一次读自己做了什么：挂载与写入的读不算。
  state.snapshots = 0
  state.fields = 0
  const profile = bridge.profileSnapshot()

  assert.equal(profile.stale, true, '旧口径快照仍走回退')
  assert.equal(state.snapshots, 1, '一次读只取一份快照：印章、版本号与重算吃的是同一份')
  assert.equal(state.fields, 0, '不再逐字段读活配置：每一步都用透传下来的 cfg')
  assert.equal(profile.weight.targetDelta, -0.2, '结论整份来自第一份快照（目标 65kg），不是两代拼的')
})
