/**
 * 释放支读侧缓存（`memory.js` 的 `clockedRelease`）的键，以及它在换代时的清场。
 *
 * 两条缺陷同一个根：这份缓存只认"快照行 + 自然日"，可真正喂给 `deriveRelease()` 的是
 * facts 表本身；而它又是一份活过了自己那条连接的结论。
 *
 * - **A2 事实变了、快照没变**：另一个会话覆盖同一个 seq、盘上那一行被戳改、补回缺行之
 *   后条数恰好又对齐——`updatedAt` 与 `counts.facts` 一个字节都没动，键照旧命中，读侧于
 *   是把按旧事实算出来的天数继续念下去。现在事实整表的内容指纹也是键的一部分（与
 *   `staleProfile` 同一个指纹），并且只在便宜的那两位（快照 + 日序号）都对上时才去算它。
 * - **D1/D2 换代不清缓存**：`close()` 清了 `staleCache` 却没清 `releaseCache`，换一个
 *   domain 顶上来时，只要快照行逐字节相同，命中的是上一个 domain 上算出来的那个对象。
 *   现在 `close()` 里也把它清掉。
 * - **重新挂载不清缓存（R18 遗留）**：换代有两条路——`close()` 与 `attach()`。上一轮只
 *   修了前者；不经 close 直接重新挂载（开关重放、换 facility）时 `attach` 清了 `placed`
 *   却没清 `releaseCache`，同一个"上一个 domain 的对象"照样被念出去。现在 `attach` 的
 *   换代清场里也清它。
 * - **D-D5 / D-D3 清场只置 null**（R20 第二批任务3）：上面三条都靠"记得把缓存置空"，
 *   而换代与清场之间本来就有窗口——`close()` 已经把代际推走了，`domain` 与 `status`
 *   还是上一代的；`attach()` 里 `status` 又比首次提炼早一步变成 `ready`。窗口里来一次
 *   读，读到的是上一代库里的那一行，结论还会被记在这一代名下（close 被新挂载接管时那
 *   份缓存没人再清）。现在读与写都以**代际 token** 为准：换代先摘 `domain`（窗口里没
 *   有可读的连接）、读门（`readToken`）同时校验 `ready` 与"这一代开完了"
 *   （`settledGeneration`）、缓存键的第一位就是代际号——旧代的条目对新代天然不可见，
 *   不靠每条清场路径记得置空。
 *
 * 前三条各有一个用例，R20 的两条各有一个窗口用例（读被门挡住、写被挡在开完之前），
 * 并在同一条路径上确认"该命中的仍然命中"——否则把缓存改坏成每次重算也能让它们变绿。
 *
 * Run with `node --test scripts/release-cache-key-test.mjs`.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { resolveConfig } from '../lib/config.js'
import {
  PROFILE_KEY, TABLE_FACTS, TABLE_PROFILE, assertDomainSpec, createMemoryBridge,
} from '../lib/memory.js'

/** 读侧那一刻：2026-11-26 08:00Z，与下面锚点同一个自然日。 */
const FIXED = new Date('2026-11-26T08:00:00.000Z')

/** 安静日志：这些用例不关心日志。 */
const silent = { info() {}, warn() {} }

/** 一个可以从外面放行的门。 */
function deferred() {
  let resolve
  const promise = new Promise((settle) => { resolve = settle })
  return { promise, resolve }
}

/** 让排到队列里的 Promise 链跑完（`close()` / `attach()` 都在这条链上）。 */
const settle = () => new Promise(resolve => setImmediate(resolve))

/**
 * 一条"扣住"记录：没有显式天数，`release.holdDays` 由锚点那一天与 `now` 算出来。
 *
 * @param {object} [overrides] - 覆盖字段（换 `seq` 用来造第二行）。
 * @returns {object} 记录。
 */
function holdRecord(overrides = {}) {
  return {
    sessionId: 'session-a',
    seq: 1,
    time: '2026-11-26T07:00:00.000Z',
    category: 'release',
    subtype: 'hold',
    role: 'user',
    about: 'sub',
    fields: { eventType: 'hold' },
    summary: '没有释放，第 1 天',
    frameworkVersion: '1.3.0',
    ...overrides,
  }
}

/**
 * storageDomain 的替身：只实现 bridge 用到的那几面（open / get / table 的
 * get·keys·entries·size·put·delete），写入仍按 domain 规格校一次值。
 *
 * `state` 是给用例停住窗口用的：`openGate` 让 `open()` 停在返回之前（bridge 的
 * `domain` 还是 null、`status` 还是 `opening`），`putGate` 让每次 `put` 等一道门
 * （把"status 已经是 ready、首次提炼还没落盘"那一段露出来），`seed` 在 `open()` 建好
 * 空表之后填进上一轮留下的行（重启后打开一个已经有数据的库就是这个样子）。
 *
 * @returns {{tables: Map<string, Map<string, object>>, state: object, storageDomain: object}}
 *   库、门与外观。
 */
function createStorage() {
  const tables = new Map()
  const handles = new Map()
  const state = { closed: false, openGate: null, putGate: null, seed: null }

  const tableHandle = (spec, name) => {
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
        if (state.putGate !== null) await state.putGate()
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
      if (state.seed !== null) {
        for (const [name, rows] of Object.entries(state.seed)) {
          for (const [key, value] of rows) tables.get(name).set(key, value)
        }
      }
      const handle = {
        name: spec.name,
        table: name => tableHandle(spec, name),
        async close() {
          state.closed = true
          handles.delete(spec.name)
        },
      }
      handles.set(spec.name, handle)
      if (state.openGate !== null) await state.openGate()
      return handle
    },
    get(name) {
      return handles.get(name)
    },
  }

  return { tables, state, storageDomain }
}

/**
 * 一个已挂载、已落过一条扣住记录的 bridge。
 *
 * @param {object} storage - `createStorage()` 的结果。
 * @param {object} config - resolved config。
 * @returns {Promise<object>} bridge。
 */
async function bridgeWithHold(storage, config) {
  const bridge = createMemoryBridge({ config, logger: silent, clock: () => FIXED })
  await bridge.attach(storage.storageDomain)
  await bridge.sync('session-a', [holdRecord()], { frameworkVersion: config.frameworkVersion })
  await bridge.flush()
  return bridge
}

test('同一天里改了一行事实：条数与 updatedAt 都没动，二次读仍要按新事实算', async () => {
  const config = resolveConfig({})
  const storage = createStorage()
  const bridge = await bridgeWithHold(storage, config)

  const stored = storage.tables.get(TABLE_PROFILE).get(PROFILE_KEY)
  const before = bridge.profileSnapshot()
  assert.equal(before.release.holdDays, 0, '写侧那一刻还没换天')
  assert.equal(bridge.profileSnapshot(), before, '什么都没改：命中缓存，返回同一个对象')

  // 同一天、条数不变、快照行连对象都没换：只把那一行的时间改早三天。这正是别的会话覆盖
  // 同一个 seq、或盘上那一行被戳改时读侧看到的样子。
  const factsTable = storage.tables.get(TABLE_FACTS)
  const [[key, row]] = [...factsTable.entries()]
  factsTable.set(key, { ...row, time: '2026-11-23T08:00:00.000Z' })

  const after = bridge.profileSnapshot()
  assert.equal(factsTable.size, stored.counts.facts, '条数没变——条数证明不了事实没变')
  assert.equal(storage.tables.get(TABLE_PROFILE).get(PROFILE_KEY), stored, '快照行没被换掉：读侧仍不回写')
  assert.notEqual(after, before, '事实变了：缓存必须失效')
  assert.equal(after.release.holdDays, 3, '按新锚点重算：改早三天就是第 4 天')
  assert.equal(after.updatedAt, stored.updatedAt, '读侧重算不动时间戳：这一轮变的不是写侧那一次')

  assert.equal(bridge.profileSnapshot(), after, '改后的这一份同样进缓存：再问一次命中')
  assert.equal(stored.release.holdDays, 0, '盘上那一行还是写侧算的第 1 天')
})

test('close 之后换一个 domain：快照行逐字节相同也不许命中上一个 domain 的缓存', async () => {
  const config = resolveConfig({})
  const storageA = createStorage()
  const bridge = await bridgeWithHold(storageA, config)

  const carried = bridge.profileSnapshot()
  assert.equal(carried, storageA.tables.get(TABLE_PROFILE).get(PROFILE_KEY), '同一天：原样返回存量快照')
  // 换 domain 前先把 A 侧的那一行与那一批事实抄下来：下面要在 B 侧种一份逐字节相同的。
  const storedRow = carried
  const facts = [...storageA.tables.get(TABLE_FACTS).entries()]
    .map(([field, value]) => [field, JSON.parse(JSON.stringify(value))])

  await bridge.close()
  const storageB = createStorage()
  await bridge.attach(storageB.storageDomain)

  // B 侧：快照行与事实都写成 A 侧的值（克隆，不是同一个对象），连接却已经换了。
  const planted = JSON.parse(JSON.stringify(storedRow))
  storageB.tables.get(TABLE_PROFILE).set(PROFILE_KEY, planted)
  for (const [field, value] of facts) storageB.tables.get(TABLE_FACTS).set(field, value)

  const after = bridge.profileSnapshot()
  assert.notEqual(after, carried, '缓存在 close 时已经作废：不能把上一个 domain 的对象念出去')
  assert.equal(after, planted, '读的是 B 侧自己那一行')
  assert.equal(after.release.holdDays, carried.release.holdDays, '两份内容本来就一样，差的只是归属')
})

test('不经过 close 直接重新挂载换 domain：换代清场也要带走 releaseCache', async () => {
  const config = resolveConfig({})
  const storageA = createStorage()
  const bridge = await bridgeWithHold(storageA, config)

  const carried = bridge.profileSnapshot()
  assert.equal(carried, storageA.tables.get(TABLE_PROFILE).get(PROFILE_KEY), '同一天：原样返回存量快照')
  const storedRow = carried
  const facts = [...storageA.tables.get(TABLE_FACTS).entries()]
    .map(([field, value]) => [field, JSON.parse(JSON.stringify(value))])

  // 换代的另一条路：不 close，直接把另一代的库挂上来（开关重放、换 facility 都走这里）。
  // 清场归 `attach` 自己管，`close()` 里那一行在这一条路上根本不会跑。
  const storageB = createStorage()
  await bridge.attach(storageB.storageDomain)

  // B 侧种一份与 A 侧逐字节相同的快照与事实：键的两位都对得上，只有归属换了。
  const planted = JSON.parse(JSON.stringify(storedRow))
  storageB.tables.get(TABLE_PROFILE).set(PROFILE_KEY, planted)
  for (const [field, value] of facts) storageB.tables.get(TABLE_FACTS).set(field, value)

  const after = bridge.profileSnapshot()
  assert.notEqual(after, carried, '换代即清场：上一个 domain 上算出来的对象不许被念出去')
  assert.equal(after, planted, '读的是新 domain 自己那一行')
  assert.equal(after.release.holdDays, carried.release.holdDays, '两份内容本来就一样，差的只是归属')
})

test('status 已经是 ready、首次提炼还没落盘：这段窗口里的读被门挡住', async () => {
  const config = resolveConfig({})
  const storageA = createStorage()
  const bridge = await bridgeWithHold(storageA, config)
  const carried = bridge.profileSnapshot()
  assert.equal(carried, storageA.tables.get(TABLE_PROFILE).get(PROFILE_KEY), '同一天：原样返回存量快照')

  // 新的一代面对的库本来就有画像行（重启后打开一个已经有数据的库就是这样），而首次提炼
  // 被扣在 put 上：`status` 已经翻成 ready，这一代的结论还没落盘。
  const storageB = createStorage()
  const seeded = JSON.parse(JSON.stringify(carried))
  storageB.state.seed = { [TABLE_PROFILE]: [[PROFILE_KEY, seeded]] }
  const gate = deferred()
  storageB.state.putGate = () => gate.promise
  const opening = bridge.attach(storageB.storageDomain)
  await settle()

  assert.equal(bridge.status, 'ready', 'status 已经是 ready——缺陷就在这一段窗口里')
  assert.equal(bridge.profileSnapshot(), null, '这一代还没开完：窗口里的读被门挡住')
  assert.equal(
    storageB.tables.get(TABLE_PROFILE).get(PROFILE_KEY), seeded,
    '首次提炼确实还没落盘：库里还是上一轮那一行',
  )

  gate.resolve()
  await opening
  const after = bridge.profileSnapshot()
  assert.notEqual(after, carried, '旧代际的缓存对象不可见')
  assert.notEqual(after, seeded, '这一代开完之后，库里那一行已经按现口径重提炼过')
  assert.equal(after, storageB.tables.get(TABLE_PROFILE).get(PROFILE_KEY), '读的是这一代自己那一行')
})

test('换代窗口里来的写被挡在开完之前：开完才落盘，落在新库', async () => {
  const config = resolveConfig({})
  const storageA = createStorage()
  const bridge = await bridgeWithHold(storageA, config)

  const storageB = createStorage()
  const gate = deferred()
  storageB.state.openGate = () => gate.promise
  const opening = bridge.attach(storageB.storageDomain)

  // 窗口里来一批写：它等的是"开完"那一代的 handle，不是旧连接。
  const writing = bridge.sync('session-a', [holdRecord({ seq: 2 })], {
    frameworkVersion: config.frameworkVersion,
  })
  await settle()
  assert.equal(storageB.tables.get(TABLE_FACTS).size, 0, '开完之前一行都没落')
  assert.equal(storageA.tables.get(TABLE_FACTS).size, 1, '旧库也没被再写一次')

  gate.resolve()
  await opening
  assert.deepEqual(await writing, { written: 1 }, '开完之后这一批才落盘')
  assert.equal(storageB.tables.get(TABLE_FACTS).size, 1, '落的是新库')
})

test('收尾窗口（status 还是 ready、代际已经走了）里的读被门挡住', async () => {
  const config = resolveConfig({})
  const storage = createStorage()
  const bridge = await bridgeWithHold(storage, config)
  const carried = bridge.profileSnapshot()
  assert.equal(carried, storage.tables.get(TABLE_PROFILE).get(PROFILE_KEY), '同一天：原样返回存量快照')

  // 一个在飞的写入扣住队列：`close()` 停在 flush 上。此刻 generation 已经往前走了，
  // 而 status 与 domain 还是上一代的——旧写法在这里读到的正是那个库里的画像行。
  const gate = deferred()
  storage.state.putGate = () => gate.promise
  const writing = bridge.sync('session-a', [holdRecord({ seq: 2 })], {
    frameworkVersion: config.frameworkVersion,
  })
  await settle()
  const closing = bridge.close()
  await settle()

  assert.equal(bridge.status, 'ready', 'status 还是 ready——这一代其实已经结束了')
  assert.equal(bridge.profileSnapshot(), null, '收尾窗口里没有可读的连接')

  gate.resolve()
  assert.deepEqual(await writing, { written: 1 }, '在飞的那一批照旧落盘：门挡的是读，不是已经在路上的写')
  await closing
  assert.equal(bridge.status, 'closed')
  assert.equal(bridge.profileSnapshot(), null, '关掉之后同样没有可读的连接')
})
