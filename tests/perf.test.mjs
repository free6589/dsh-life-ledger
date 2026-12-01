/**
 * Performance regression: what one step and one settled turn cost while the
 * ledger sits at its record ceiling.
 *
 * The fold is O(1) per event and the durable write is meant to be O(new
 * records) per turn — the two properties R6's incremental write and profile
 * cache bought. Timing alone is a poor guard: a busy machine hides a real
 * regression and a slow machine invents one, so every case below pairs a
 * wall-clock budget with the structural facts that make the cost what it is —
 * how many rows one turn writes, and how often it looks into the table. Timing
 * says "this got slower"; the counters say "this is no longer incremental".
 *
 * Budgets are medians, not means: one GC pause must not fail the suite, and
 * each budget sits ten times (per step) to four times (per turn) above the
 * observed baseline, so only a change of shape trips it. The measured
 * baselines are printed next to the limits on every run.
 * A regression smaller than that — the kind that costs a fraction of a
 * millisecond per step — is under this net by construction; the structural
 * counters, not the clock, are what decide whether a write is still incremental.
 *
 * What this cannot prove: the real backend. The `per-record` layout pays a
 * syscall per row, so a lost watermark hurts far more on disk than it does in
 * the in-memory stub — here the counters, not the clock, are what catch it.
 *
 * Run with `node --test scripts/perf-test.mjs`.
 */

import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'

import { resolveConfig } from '../lib/config.js'
import { createLedgerProjection, factOwnerOf } from '../lib/fold.js'
import { DOMAIN_NAME, TABLE_FACTS, TABLE_PROFILE, createMemoryBridge } from '../lib/memory.js'

/** The ceiling this suite measures at: `maxRecords` configured to 20000. */
const SCALE = 20_000
/** Per step: enough applies for a stable median, few enough to stay fast. */
const STEP_SAMPLES = 400
/**
 * 单步预算。实测中位 0.08–0.10ms（不是均值：数组扩容那几次会把均值抬到 0.2ms），
 * 六核跑满时中位也只涨到 0.10ms——中位数对抖动不敏感，所以上限可以贴着设。
 * 1ms 是基线的十倍上下，而折里多一遍 O(n) 扫描（排序约 1.7ms、全表过滤约 0.3ms、
 * 重新提炼画像约 9ms）里，凡是真会让每步慢一个量级的那种都会越线。
 */
const STEP_LIMIT_MS = 1
/** Per turn: 3 rounds of 12, and the steadiest round is what gets compared. */
const TURN_ROUNDS = 3
const TURN_SAMPLES = 12
/**
 * 每 turn 预算。实测中位 10.3ms（六核跑满 13.0ms），其中约 9ms 是"整表一遍"的
 * 画像提炼——记录到 20000 条就必然有的线性开销，不是回归。上限 40ms 在冷启动
 * 全量写（97–159ms；R15 把判重指纹改成整 value 的 sha256 之后实测 302ms，仍远在
 * 上限之上）之下、基线之上三四倍：一次 turn 又退回写全表就会越线，而机器抖动只影响
 * 几毫秒。冷启动那一次没有预算：它是"每 turn 都全量写"的量级参照，而真实后端上
 * 20000 次 per-record 写入本身就在秒级。
 */
const TURN_LIMIT_MS = 40
/**
 * 没有新记录的 turn 预算（只是判重，不该重扫、重刷画像）。实测中位 1.0ms；
 * 每次 sync 都重刷画像要 10ms 以上，会被这条和下面"一行都不写"一起抓住。
 */
const IDLE_LIMIT_MS = 8
/** 一次 turn 除新增那一行外最多再看几行（versions 的幂等登记是 1 次）。 */
const TURN_GET_LIMIT = 2

/** 真实感的会话文本：够长、够杂，分类与字段提取都是常温路径。 */
const SAMPLES = [
  '今早称了体重 64.8kg，还行',
  '早饭两个鸡蛋一杯牛奶，午饭食堂盖饭',
  '上午做完了报表，下午开会两小时',
  '昨晚一点半才睡，睡眠很差',
  '今天提肛练习做了三组，每组二十次',
  '晚上洗澡换衣服，顺便打扫了房间',
  '十点半了，关机准备睡觉',
  '写代码调试了一个 bug，挺费劲',
  '喝了三杯水，下午又喝了两杯',
  '今天没有破戒，忍住了，记录一下',
  '看书半小时，做笔记',
  '晚饭吃了半碗米饭加青菜',
]

const FIXED_NOW = new Date('2026-11-20T00:00:00.000Z')
const BASE_TIME = Date.parse('2026-09-01T00:00:00.000Z')

/** One message event as the log delivers it: contiguous seq, appending to the surface. */
function eventOf(seq) {
  const assistant = seq % 4 === 0
  const text = SAMPLES[seq % SAMPLES.length]
  return {
    type: assistant ? 'assistant/message' : 'user/message',
    seq,
    time: BASE_TIME + seq * 60_000,
    surfaceOp: 'append',
    data: {
      source: { kind: 'user' },
      content: [{ type: 'text', text: assistant ? `记下了：${text}` : text }],
    },
  }
}

/** Median of one sample set — the statistic the budgets are written against. */
function median(values) {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)]
}

/**
 * A storageDomain stand-in with the shape the bridge uses, counting the calls
 * that decide whether a write is incremental.
 */
function createStorage() {
  const tables = new Map()
  const calls = { puts: [], gets: [] }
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
      get: (key) => {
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
        return store.entries()
      },
      get size() {
        assertReadable()
        return store.size
      },
      async put(key, value) {
        assertReadable()
        spec.tables[name].valueSchema.parse(value)
        calls.puts.push({ table: name, key })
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

/**
 * The 20000-record ledger both cases measure on. Built once: the fold is what
 * is being measured, so the fixture must not be rebuilt per test.
 */
let shared
function fixture() {
  if (shared !== undefined) return shared
  const config = resolveConfig({ maxRecords: SCALE })
  const projection = createLedgerProjection(config)
  let state = projection.init({ id: 'perf-session' }, 0)
  for (let seq = 0; seq < SCALE; seq += 1) state = projection.apply(state, eventOf(seq))
  shared = { config, projection, state, nextSeq: SCALE }
  return shared
}

test('per-step: one fold + classification at the 20000-record ceiling', () => {
  const found = fixture()
  assert.equal(found.state.records.length, SCALE, 'the timeline must be full for this measurement to mean anything')

  const samples = []
  let state = found.state
  let seq = found.nextSeq
  for (let index = 0; index < STEP_SAMPLES; index += 1) {
    const event = eventOf(seq)
    seq += 1
    const start = performance.now()
    state = found.projection.apply(state, event)
    samples.push(performance.now() - start)
  }

  const observed = median(samples)
  const worst = Math.max(...samples)
  console.log(
    `per-step  median ${observed.toFixed(3)}ms  max ${worst.toFixed(3)}ms  `
      + `limit ${STEP_LIMIT_MS}ms  (${STEP_SAMPLES} steps, timeline ${state.records.length})`,
  )
  assert.ok(
    state.records.length === SCALE,
    `the cap must still trim to ${SCALE} records, got ${state.records.length}`,
  )
  assert.ok(
    observed <= STEP_LIMIT_MS,
    `per-step fold+classify is over budget: median ${observed.toFixed(3)}ms > limit ${STEP_LIMIT_MS}ms `
      + `(max ${worst.toFixed(3)}ms over ${STEP_SAMPLES} steps at ${SCALE} records)`,
  )
})

test('per-turn: turn/end fold + incremental write + profile at the 20000-record ceiling', async () => {
  const found = fixture()
  const storage = createStorage()
  const bridge = createMemoryBridge({
    config: found.config,
    logger: { info() {}, warn() {} },
    clock: () => FIXED_NOW,
  })
  bridge.attach(storage.storageDomain)
  await bridge.flush()
  const facts = storage.storageDomain.get(DOMAIN_NAME).table(TABLE_FACTS)

  // 属主规则与 index.js 的 turn/end 一致：本会话追加的记录归本会话。
  let state = found.state
  let seq = found.nextSeq
  const meta = () => ({
    frameworkVersion: found.config.frameworkVersion,
    methodPath: 'docs/METHOD.md',
    ownerOf: record => factOwnerOf(state.session, record),
  })

  // 冷启动对照：库里还没有行，这一次要写整条时间线。只报告，不设预算——它是
  // "每 turn 都全量写"那种退化的成本量级，用来对照下面的增量 turn。
  const coldStart = performance.now()
  const seeded = await bridge.sync('perf-session', state.records, meta())
  const coldMs = performance.now() - coldStart
  assert.equal(seeded?.written, SCALE, 'the cold sync must land the whole timeline')

  const rounds = []
  const turnFacts = { puts: 0, gets: 0 }
  let turnProfilePuts = 0
  let turnGets = 0
  for (let round = 0; round < TURN_ROUNDS; round += 1) {
    const samples = []
    for (let index = 0; index < TURN_SAMPLES; index += 1) {
      const rowsBefore = facts.size
      storage.calls.puts = []
      storage.calls.gets = []
      const start = performance.now()
      state = found.projection.apply(state, eventOf(seq))
      seq += 1
      const written = await bridge.sync('perf-session', state.records, meta())
      samples.push(performance.now() - start)
      // 结构性断言：这一 turn 只碰新增的那一行。丢了水位就会退回逐条判重，
      // 那是两万次 get，和毫秒抖动不在一个量级上。
      assert.equal(written?.written, 1, 'one turn must write exactly the one new record')
      assert.equal(facts.size, rowsBefore + 1, 'the fact table must grow by exactly one row')
      turnFacts.puts = Math.max(
        turnFacts.puts,
        storage.calls.puts.filter(call => call.table === TABLE_FACTS).length,
      )
      turnFacts.gets = Math.max(
        turnFacts.gets,
        storage.calls.gets.filter(call => call.table === TABLE_FACTS).length,
      )
      turnProfilePuts = Math.max(
        turnProfilePuts,
        storage.calls.puts.filter(call => call.table === TABLE_PROFILE).length,
      )
      turnGets = Math.max(turnGets, storage.calls.gets.length)
    }
    rounds.push(median(samples))
  }
  const observed = Math.min(...rounds)

  const idle = []
  storage.calls.puts = []
  storage.calls.gets = []
  for (let index = 0; index < 8; index += 1) {
    const start = performance.now()
    await bridge.sync('perf-session', state.records, meta())
    idle.push(performance.now() - start)
  }
  const idleObserved = median(idle)
  const idlePuts = storage.calls.puts.length
  const idleGets = storage.calls.gets.length / 8

  console.log(
    `per-turn  median ${observed.toFixed(2)}ms  limit ${TURN_LIMIT_MS}ms  `
      + `(cold full write ${coldMs.toFixed(1)}ms for ${SCALE} rows)`,
  )
  console.log(
    `idle turn median ${idleObserved.toFixed(2)}ms  limit ${IDLE_LIMIT_MS}ms  (${facts.size} rows in the table)`,
  )

  assert.ok(
    turnFacts.puts === 1 && turnFacts.gets === 0,
    `one turn must touch only the new fact row: ${turnFacts.puts} put(s) / ${turnFacts.gets} get(s) `
      + `on the facts table (expected 1 / 0; a get there means the whole table is being de-duplicated)`,
  )
  assert.ok(
    turnProfilePuts <= 1,
    `one turn must not re-derive the profile more than once: ${turnProfilePuts} profile writes`,
  )
  assert.ok(
    turnGets <= TURN_GET_LIMIT,
    `one turn read ${turnGets} row(s), limit ${TURN_GET_LIMIT}: the write is no longer incremental`,
  )
  assert.ok(
    observed <= TURN_LIMIT_MS,
    `per-turn cost is over budget: median ${observed.toFixed(2)}ms > limit ${TURN_LIMIT_MS}ms `
      + `(rounds ${rounds.map(value => value.toFixed(2)).join('/')}ms, `
      + `cold full write ${coldMs.toFixed(1)}ms, ${facts.size} rows)`,
  )
  assert.ok(
    idlePuts === 0,
    `a turn with nothing new must not write: ${idlePuts} put(s) over 8 syncs`,
  )
  assert.ok(
    idleObserved <= IDLE_LIMIT_MS,
    `a turn with nothing new is over budget: median ${idleObserved.toFixed(2)}ms > limit ${IDLE_LIMIT_MS}ms `
      + `(samples ${idle.map(value => value.toFixed(2)).join('/')}ms, ${idleGets} gets each)`,
  )

  await bridge.close()
})

/** 稀疏时间线的第 i 条 seq：现网是 9、104、113…909，这里用同形状的跳跃。 */
function sparseSeq(index) {
  return 9 + index * 7 + Math.floor(index / 25) * 300
}

/**
 * 现网的时间线本来就是稀疏的（9、104、113…909）：账页被重放和裁剪之后，相邻两条
 * 记录之间常常空出一大段。水位若按"连续到哪儿"算，这样的线永远立不住，于是每 turn
 * 都把整条时间线重写一遍、顺带全表重刷画像——这一条钉的就是它。
 *
 * 断言全是结构性的：一 turn 只碰新增那一行、facts 上零 get、画像最多刷一次。时钟只在
 * 最后给一个宽松上限，真正的判据是"一 turn 的代价与时间线长度无关"。
 */
test('per-turn: a sparse timeline writes one row per turn, never the whole line', async () => {
  const SPARSE_ROWS = 2000
  const config = resolveConfig({ maxRecords: SPARSE_ROWS })
  const projection = createLedgerProjection(config)
  let state = projection.init({ id: 'sparse-session' }, 0)
  let index = 0
  for (; index < SPARSE_ROWS; index += 1) state = projection.apply(state, eventOf(sparseSeq(index)))
  assert.equal(state.records.length, SPARSE_ROWS, 'the sparse timeline must be full for this measurement')
  assert.notEqual(state.records[1].seq, state.records[0].seq + 1, 'the fixture must actually be sparse')

  const storage = createStorage()
  const bridge = createMemoryBridge({
    config,
    logger: { info() {}, warn() {} },
    clock: () => FIXED_NOW,
  })
  bridge.attach(storage.storageDomain)
  await bridge.flush()
  const facts = storage.storageDomain.get(DOMAIN_NAME).table(TABLE_FACTS)
  const meta = () => ({
    frameworkVersion: config.frameworkVersion,
    methodPath: 'docs/METHOD.md',
    ownerOf: record => factOwnerOf(state.session, record),
  })

  const seeded = await bridge.sync('sparse-session', state.records, meta())
  assert.equal(seeded?.written, SPARSE_ROWS, 'the cold sync lands the whole sparse line')

  const samples = []
  let turnProfilePuts = 0
  for (let round = 0; round < TURN_SAMPLES; round += 1) {
    state = projection.apply(state, eventOf(sparseSeq(index)))
    index += 1
    storage.calls.puts = []
    storage.calls.gets = []
    const start = performance.now()
    const written = await bridge.sync('sparse-session', state.records, meta())
    samples.push(performance.now() - start)
    assert.equal(written?.written, 1, 'one turn must write exactly the one new record')
    const factPuts = storage.calls.puts.filter(call => call.table === TABLE_FACTS).length
    const factGets = storage.calls.gets.filter(call => call.table === TABLE_FACTS).length
    assert.equal(factPuts, 1, `one turn wrote ${factPuts} fact rows: the sparse watermark did not hold`)
    assert.equal(factGets, 0, `one turn read ${factGets} fact rows: it is de-duplicating the whole line`)
    turnProfilePuts = Math.max(
      turnProfilePuts,
      storage.calls.puts.filter(call => call.table === TABLE_PROFILE).length,
    )
  }

  // 没有新记录的一 turn：不写、不扫、不重刷画像。
  storage.calls.puts = []
  storage.calls.gets = []
  const idleStart = performance.now()
  const idle = await bridge.sync('sparse-session', state.records, meta())
  const idleMs = performance.now() - idleStart
  assert.equal(idle?.written, 0, 'a replay of the sparse line writes nothing')
  assert.equal(storage.calls.puts.length, 0, `a replay wrote ${storage.calls.puts.length} row(s)`)
  // versions 的幂等登记本来就要问一次 key；facts 上零 get 才是"没有逐条判重"。
  const idleFactGets = storage.calls.gets.filter(call => call.table === TABLE_FACTS).length
  assert.equal(idleFactGets, 0, `a replay read ${idleFactGets} fact row(s)`)

  const observed = median(samples)
  console.log(
    `sparse per-turn median ${observed.toFixed(2)}ms  limit ${TURN_LIMIT_MS}ms  `
      + `(idle ${idleMs.toFixed(2)}ms, ${facts.size} rows, ${SPARSE_ROWS}-record sparse line)`,
  )

  assert.ok(
    turnProfilePuts <= 1,
    `one turn must not re-derive the profile more than once: ${turnProfilePuts} profile writes`,
  )
  assert.ok(
    observed <= TURN_LIMIT_MS,
    `sparse per-turn cost is over budget: median ${observed.toFixed(2)}ms > limit ${TURN_LIMIT_MS}ms `
      + `(${SPARSE_ROWS}-record sparse line, ${facts.size} rows)`,
  )

  await bridge.close()
})
