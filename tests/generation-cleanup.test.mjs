/**
 * 换代清场：`close()` 与 `attach()` 共用一份清单，`attach` 不再漏清。
 *
 * 换代有两条路：`close()` 拆掉连接，`attach()` 把另一个连接换上来（开关重放、换
 * facility，不一定经过 close）。两条路原先各写一份清场代码，`attach()` 那份漂成了
 * `close()` 的真子集——少了 `staleCache`、`profileDirty` 与两本已报集（D-D1，R18-1
 * 遗留），于是：
 *
 * - **旧口径回退的结论跨代**：缓存键是"存量快照的身份 + 口径值 + 自然日"，不含
 *   domain。同一个库挂上来、快照行与事实逐字节相同，读侧就把上一个 domain 上算出来的
 *   那个对象原样念出去。
 * - **同一份缺口不吭声**：`reportedCaliber` / `reportedSealGap` 的规矩是每一代报一次，
 *   不清就成了这一生只报一次；新一代再撞上同一份口径漂移或窄印章缺口，一个字都不说。
 *
 * 四个用例：`staleCache`（行为）、`reportedSealGap`（行为）、`reportedCaliber`（行为），
 * 以及"清单只有一份"（静态源码断言）。后两本已报集的行为用例在旧代码上是红的（不共用
 * 清单就没人清它们）；`staleCache` 那条守的是可观测结论——成功打开的路径上
 * `refreshProfile()` 也会把它置空，所以它挡不住子集漂移，挡漂移的是静态那条：
 * "清单里必须有 `staleCache` / `profileDirty`，且两个调用点都不许自己再写一遍"。
 * `profileDirty` 没有对外可观测面，只能由这一条钉住。
 *
 * Run with `node --test scripts/generation-cleanup-test.mjs`.
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

import { resolveConfig } from '../lib/config.js'
import {
  PROFILE_KEY, TABLE_FACTS, TABLE_PROFILE, TABLE_VERSIONS, assertDomainSpec, createMemoryBridge,
} from '../lib/memory.js'

/** 读侧那一刻：2026-11-26 08:00Z。 */
const FIXED = new Date('2026-11-26T08:00:00.000Z')

/** 安静日志：这些用例不关心日志。 */
const silent = { info() {}, warn() {} }

/**
 * 一条"扣住"记录：没有显式天数，`release.holdDays` 由锚点那一天与 `now` 算出来。
 *
 * @returns {object} 记录。
 */
function holdRecord() {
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
  }
}

/**
 * 记账日志：把 warning 的模板与参数留下来，好数"这一代报了几次"。
 *
 * @returns {{warns: object[], log: {info: Function, warn: Function}}} 记账本与 logger 外观。
 */
function countingLogger() {
  const warns = []
  return {
    warns,
    log: {
      info() {},
      warn(message, ...rest) {
        warns.push({ message, rest })
      },
    },
  }
}

/**
 * storageDomain 的替身：只实现 bridge 用到的那几面（open / get / table 的
 * get·keys·entries·size·put·delete），写入仍按 domain 规格校一次值。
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
 * 一份画像行收窄成上一版代码写的四键印章：核心四项还在，`subtypes` / `extractor` 没盖。
 *
 * 读侧遇到这种行只能判 stale（`caliberVerdict`），理由落回"看不出是哪一项"，缺的是哪两键
 * 由 `reportSealGap()` 的 warning 指名——正好是已报集合的观测面。
 *
 * @param {object} row - 现口径写下的画像行（六键印章）。
 * @returns {object} 收窄后的同一行（新对象）。
 */
function narrowSeal(row) {
  const { taxonomy, version, rules, framework } = row.caliber
  return { ...row, caliber: { taxonomy, version, rules, framework } }
}

/** 一个库的 facts 整表克隆（换代之后要原样种到另一个库里）。 */
function cloneFacts(storage) {
  return [...storage.tables.get(TABLE_FACTS).entries()]
    .map(([key, value]) => [key, JSON.parse(JSON.stringify(value))])
}

/** 把一份画像行种进这个库（克隆，不是同一个对象）。 */
function plantProfile(storage, row) {
  storage.tables.get(TABLE_PROFILE).set(PROFILE_KEY, JSON.parse(JSON.stringify(row)))
}

/** 把一批事实种进这个库。 */
function plantFacts(storage, facts) {
  const table = storage.tables.get(TABLE_FACTS)
  for (const [key, value] of facts) table.set(key, JSON.parse(JSON.stringify(value)))
}

test('不经过 close 直接换库：上一代的旧口径回退结论不许被念出去', async () => {
  // 这一条守的是"回退结论不跨库"这个可观测结论。诚实地说：成功打开的路径上
  // `refreshProfile()` 自己也会把 `staleCache` 置空，所以它单独跑不会红；清单写成子集
  // 的那个漂移（`staleCache` 不在 `attach` 的清单里）由最后那条静态用例钉住——它读的是
  // 清单本身，不靠某条可复现的时序。
  const config = resolveConfig({})
  const storage = createStorage()
  const bridge = createMemoryBridge({ config, logger: silent, clock: () => FIXED })
  await bridge.attach(storage.storageDomain)
  await bridge.sync('session-a', [holdRecord()], { frameworkVersion: config.frameworkVersion })
  await bridge.flush()

  // 落盘那一行是六键印章；收窄成四键行，读侧才会走回退那条路（R20 G1）。
  const narrow = narrowSeal(storage.tables.get(TABLE_PROFILE).get(PROFILE_KEY))
  plantProfile(storage, narrow)

  const carried = bridge.profileSnapshot()
  assert.equal(carried.stale, true, '四键印章的行读侧只能判 stale')
  assert.equal(bridge.profileSnapshot(), carried, '什么都没改：回退结论进缓存，再问一次拿到同一个对象')
  const facts = cloneFacts(storage)

  // 换代的另一条路：不 close，直接把另一个库挂上来（开关重放、换 facility 都走这里）。
  const next = createStorage()
  await bridge.attach(next.storageDomain)
  // 新库里种一份与上一代逐字节相同的快照与事实：缓存键的每一项都对得上，只有归属换了。
  plantProfile(next, narrow)
  plantFacts(next, facts)

  const after = bridge.profileSnapshot()
  assert.notEqual(after, carried, '换代即清场：上一个 domain 上算出来的那份对象不许被念出去')
  assert.deepEqual(after, carried, '两份输入本来就一样，重算出来的结论也一样')
})

test('换库之后同一份窄印章缺口要重新点名：已报集合按代说话', async () => {
  const config = resolveConfig({})
  const logger = countingLogger()
  const storage = createStorage()
  const bridge = createMemoryBridge({ config, logger: logger.log, clock: () => FIXED })
  await bridge.attach(storage.storageDomain)
  await bridge.sync('session-a', [holdRecord()], { frameworkVersion: config.frameworkVersion })
  await bridge.flush()

  const narrow = narrowSeal(storage.tables.get(TABLE_PROFILE).get(PROFILE_KEY))
  plantProfile(storage, narrow)
  const facts = cloneFacts(storage)

  const gaps = () => logger.warns.filter(item => item.message.includes('seal is narrow')).length
  bridge.profileSnapshot()
  assert.equal(gaps(), 1, '第一次读到窄印章：点名一次，说清缺的是哪两项')
  bridge.profileSnapshot()
  assert.equal(gaps(), 1, '同一代里再读：不复读')

  const next = createStorage()
  await bridge.attach(next.storageDomain)
  plantProfile(next, narrow)
  plantFacts(next, facts)

  bridge.profileSnapshot()
  assert.equal(gaps(), 2, '新一代撞上同一份缺口：重新点名一次，不许因为上一代喊过就沉默')
})

test('换库之后同一份口径漂移要重新点名：写侧已报集合也按代说话', async () => {
  const config = resolveConfig({})
  const logger = countingLogger()
  const storage = createStorage()
  const bridge = createMemoryBridge({ config, logger: logger.log, clock: () => FIXED })
  await bridge.attach(storage.storageDomain)
  await bridge.sync('session-a', [holdRecord()], { frameworkVersion: config.frameworkVersion })
  await bridge.flush()

  // 版本行里记的框架正文与正在跑的不一样：同一版本号下口径被就地改过。
  const versions = storage.tables.get(TABLE_VERSIONS)
  const [[versionField, versionRow]] = [...versions.entries()]
  const drifted = { ...versionRow, framework: { ...versionRow.framework, 正文: '改过一句' } }
  versions.set(versionField, drifted)
  const facts = cloneFacts(storage)

  const drifts = () => logger.warns.filter(item => item.message.includes('registered with a different caliber')).length
  const records = [holdRecord()]
  await bridge.sync('session-a', records, { frameworkVersion: config.frameworkVersion })
  assert.equal(drifts(), 1, '第一次撞上漂移：点名一次')
  await bridge.sync('session-a', records, { frameworkVersion: config.frameworkVersion })
  assert.equal(drifts(), 1, '同一代里再写：不复读')

  const next = createStorage()
  await bridge.attach(next.storageDomain)
  plantFacts(next, facts)
  next.tables.get(TABLE_VERSIONS).set(versionField, JSON.parse(JSON.stringify(drifted)))

  await bridge.sync('session-a', records, { frameworkVersion: config.frameworkVersion })
  assert.equal(drifts(), 2, '新一代撞上同一份漂移：重新点名一次，不许因为上一代喊过就沉默')
})

/**
 * 去掉注释与字符串字面量，只留结构：数括号、找标识符都在这一份上做。
 *
 * 光去注释不够——代码里某个字符串正文里带一个括号，括号计数就会错；注释里提到
 * `staleCache` 也会被当成"这里自己清了一遍"。
 *
 * @param {string} source - `lib/memory.js` 的正文。
 * @returns {string} 只剩结构的一份。
 */
function structure(source) {
  let out = ''
  let index = 0
  while (index < source.length) {
    const two = source.slice(index, index + 2)
    if (two === '/*') {
      const end = source.indexOf('*/', index + 2)
      index = end === -1 ? source.length : end + 2
      out += ' '
      continue
    }
    if (two === '//') {
      const end = source.indexOf('\n', index)
      index = end === -1 ? source.length : end
      continue
    }
    const ch = source[index]
    if (ch === '"' || ch === "'" || ch === '`') {
      let cursor = index + 1
      while (cursor < source.length) {
        if (source[cursor] === '\\') {
          cursor += 2
          continue
        }
        if (source[cursor] === ch) {
          cursor += 1
          break
        }
        cursor += 1
      }
      out += `${ch}${ch}`
      index = cursor
      continue
    }
    out += ch
    index += 1
  }
  return out
}

/**
 * 一段声明的正文（花括号配对之后的那一块）。
 *
 * @param {string} source - `structure()` 之后的源码。
 * @param {string} header - 声明开头，例如 `attach(storageDomain)`。
 * @returns {string} 正文。
 */
function bodyOf(source, header) {
  const start = source.indexOf(header)
  assert.notEqual(start, -1, `源码里找不到 "${header}"`)
  const open = source.indexOf('{', start + header.length - 1)
  assert.notEqual(open, -1, `"${header}" 后面没有正文`)
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    else if (source[index] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(open + 1, index)
    }
  }
  return assert.fail(`"${header}" 的花括号没有配对`)
}

test('换代清场只有一份清单：attach 与 close 都走它，别处不再各写一遍', async () => {
  const source = structure(await readFile(new URL('../lib/memory.js', import.meta.url), 'utf8'))
  // 清单的九项：换代之后都不再指得上任何库，或者按代说话。
  const items = [
    'syncedSeqs.clear()',
    'storedRows = null',
    'occupied = new Map()',
    'placed = new Map()',
    'profileDirty = false',
    'staleCache = null',
    'releaseCache = null',
    'reportedCaliber.clear()',
    'reportedSealGap.clear()',
  ]

  assert.equal(
    source.split('const clearGenerationState = () =>').length - 1,
    1,
    '换代清场只许有一份清单：再写一份就又会漂成子集',
  )

  const helper = bodyOf(source, 'const clearGenerationState = () =>')
  for (const item of items) {
    assert.ok(helper.includes(item), `清单里必须有 "${item}"——profileDirty 没有对外可观测面，它由这一条守着`)
  }

  for (const header of ['attach(storageDomain)', 'async close()']) {
    const body = bodyOf(source, header)
    assert.equal(
      body.split('clearGenerationState()').length - 1,
      1,
      `${header} 必须走这一份清单`,
    )
    for (const item of items) {
      assert.ok(
        !body.includes(item),
        `${header} 不再自己写 "${item}"：两个调用点各维护一份，就是子集漂移的入口`,
      )
    }
  }
})
