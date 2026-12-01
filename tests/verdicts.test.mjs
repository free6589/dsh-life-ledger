/**
 * 裁决先例库数据层的离线检查：确定性 verdictId、schema 的枚举与字段校验、
 * 幂等落账、同类召回（只回同 caseType、倒序、limit、空库不炸）、以及域句柄
 * 在 storageDomain 上的写读一条龙。
 *
 * storageDomain 用桩件，照着 lib/memory.js 依赖的那部分形状写（open → table
 * 句柄 get/put/entries/size、close 之后抛 DomainError('closed')、open 时校验存量
 * 记录并把坏行挪走）。桩件证明不了的是真后端：目录落在 `~/.dsh/storages` 下、
 * 目录 700 / 文件 600、跨进程可见——那几条得装进 Host 才算数。
 *
 * 跑法：`node --test scripts/verdicts-test.mjs`。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  CASE_TYPES, CASE_TYPE_LABELS, DOMAIN_NAME, DOMAIN_SPEC, TABLE_VERDICTS, VERDICT_DOMAIN_VERSION, VERDICT_SCHEMA,
  assertDomainSpec, createVerdictStore, listAll, recallByType, recordVerdict, verdictIdOf, verdictOf,
} from '../lib/verdicts.js'

const SESSION = 'session-verdict-test'
const FIXED = new Date('2026-11-28T10:00:00.000Z')

/** 一张裁决草稿：seq 与 createdAt 同向递增，倒序断言才有意义。 */
function card(seq, overrides = {}) {
  return {
    sessionId: SESSION,
    sourceEventRef: { sessionId: SESSION, seq },
    caseType: 'lazy',
    reason: `第 ${seq} 件事没做`,
    punishment: `扣 ${seq} 分`,
    createdAt: new Date(Date.parse('2026-11-20T00:00:00.000Z') + seq * 3_600_000).toISOString(),
    ...overrides,
  }
}

/** 一条合法裁决（补齐后的形状）。 */
function verdict(seq, overrides = {}) {
  return verdictOf(card(seq, overrides), { now: () => FIXED })
}

/** 一个够用的 storageDomain 桩件。 */
function createStorage({ failOpen = false } = {}) {
  const tables = new Map()
  const openDomains = new Map()
  const calls = { opens: 0, closes: 0, puts: [], backups: [] }
  const RECORD_KEY = /^[A-Za-z0-9_-]+$/u

  const storeOf = name => {
    let store = tables.get(name)
    if (store === undefined) {
      store = new Map()
      tables.set(name, store)
    }
    return store
  }

  const handleFor = (spec, state) => {
    const assertOpen = () => {
      if (state.closed) {
        throw Object.assign(new Error(`domain '${spec.name}' is closed`), { code: 'closed' })
      }
    }
    return {
      table(name) {
        assertOpen()
        const store = storeOf(name)
        const schema = spec.tables[name]?.valueSchema
        return {
          get: key => {
            assertOpen()
            return store.get(key)
          },
          keys: () => {
            assertOpen()
            return store.keys()
          },
          entries: () => {
            assertOpen()
            return store.entries()
          },
          size: () => {
            assertOpen()
            return store.size
          },
          put: async (key, value) => {
            assertOpen()
            if (!RECORD_KEY.test(key)) throw new Error(`per-record key "${key}" is not allowed`)
            // 真后端在落盘边界校验一次 schema；桩件照做，坏值进不了库。
            schema.parse(value)
            calls.puts.push({ table: name, key })
            store.set(key, structuredClone(value))
          },
          delete: key => {
            assertOpen()
            store.delete(key)
          },
        }
      },
      async close() {
        if (state.closed) return
        state.closed = true
        calls.closes += 1
        openDomains.delete(spec.name)
      },
    }
  }

  const storageDomain = {
    async open(spec) {
      calls.opens += 1
      if (failOpen) throw new Error('后端不可用')
      if (openDomains.has(spec.name)) {
        throw Object.assign(new Error(`domain '${spec.name}' is already open`), { code: 'already-open' })
      }
      // 后端在 open 时校验存量记录，坏行备份后跳过。
      for (const [table, declaration] of Object.entries(spec.tables)) {
        const store = storeOf(table)
        for (const [key, value] of [...store]) {
          try {
            declaration.valueSchema.parse(value)
          } catch {
            calls.backups.push({ table, key })
            store.delete(key)
          }
        }
      }
      const handle = handleFor(spec, { closed: false })
      openDomains.set(spec.name, handle)
      return handle
    },
    get: name => openDomains.get(name),
  }

  return { storageDomain, tables, calls, openDomains }
}

test('verdictIdOf 是确定性的 uuid v5：同一事件同一串，换 seq 或换会话就换', () => {
  const first = verdictIdOf(SESSION, 7)
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
  assert.equal(verdictIdOf(SESSION, 7), first, '同一输入必须得到同一串')
  assert.notEqual(verdictIdOf(SESSION, 8), first, '换 seq 就是另一条裁决')
  assert.notEqual(verdictIdOf('session-other', 7), first, '换会话就是另一条裁决')
  assert.match(verdictIdOf(SESSION, 7), /^[A-Za-z0-9_-]+$/u, 'id 必须能当 per-record 的 key')
  assert.throws(() => verdictIdOf('', 1), /sessionId/u)
  assert.throws(() => verdictIdOf(SESSION, -1), /seq/u)
  assert.throws(() => verdictIdOf(SESSION, 1.5), /seq/u)
})

test('verdictOf 补 id 与 createdAt，键序固定；手写的 id 对不上就拒', () => {
  const draft = verdictOf(
    {
      sessionId: SESSION,
      sourceEventRef: { sessionId: SESSION, seq: 3 },
      caseType: 'late',
      reason: '差事拖了两小时',
      punishment: '加跑 3 公里',
    },
    { now: () => FIXED },
  )
  assert.deepEqual(Object.keys(draft), [
    'verdictId', 'createdAt', 'caseType', 'reason', 'punishment', 'ruleReference', 'sessionId', 'sourceEventRef',
  ])
  assert.equal(draft.verdictId, verdictIdOf(SESSION, 3))
  assert.equal(draft.createdAt, FIXED.toISOString())
  assert.equal(draft.ruleReference, null, '默认不引用规矩：参考制允许自创')
  assert.equal(draft.sourceEventRef.seq, 3)

  assert.throws(
    () => verdictOf({ ...card(4), verdictId: verdictIdOf(SESSION, 99) }),
    /verdictId 与 sourceEventRef 不符/u,
  )
  assert.throws(() => verdictOf(null), /必须是对象/u)
})

test('VERDICT_SCHEMA：caseType 只认 lazy|fake|late，其他值一律拒收', () => {
  for (const caseType of CASE_TYPES) {
    assert.equal(VERDICT_SCHEMA.parse(verdict(1, { caseType })).caseType, caseType)
  }
  assert.deepEqual(Object.keys(CASE_TYPE_LABELS), [...CASE_TYPES], '标签齐三堆，不多不少')
  for (const caseType of ['greedy', '懒', 'LAZY', '', null, 0, undefined]) {
    assert.throws(
      () => VERDICT_SCHEMA.parse(verdict(1, { caseType })),
      /caseType 只允许 lazy\|fake\|late/u,
      `caseType=${JSON.stringify(caseType)} 必须被拒`,
    )
  }
})

test('VERDICT_SCHEMA：逐字段校验，缺字段、空串、坏时间、未知键都拒', () => {
  const good = verdict(2)
  VERDICT_SCHEMA.parse(good)

  for (const key of Object.keys(good)) {
    const missing = { ...good }
    delete missing[key]
    assert.throws(() => VERDICT_SCHEMA.parse(missing), new RegExp(`缺字段 "${key}"`, 'u'), `缺 ${key} 必须被拒`)
  }
  assert.throws(() => VERDICT_SCHEMA.parse({ ...good, reason: '   ' }), /reason 必须是非空字符串/u)
  assert.throws(() => VERDICT_SCHEMA.parse({ ...good, punishment: '' }), /punishment 必须是非空字符串/u)
  assert.throws(() => VERDICT_SCHEMA.parse({ ...good, createdAt: '昨天' }), /createdAt/u)
  assert.throws(() => VERDICT_SCHEMA.parse({ ...good, ruleReference: '  ' }), /ruleReference/u)
  assert.throws(() => VERDICT_SCHEMA.parse({ ...good, score: 1 }), /不接受字段 "score"/u)
  assert.throws(() => VERDICT_SCHEMA.parse({ ...good, verdictId: 'not-a-uuid' }), /uuid v5/u)
  assert.throws(
    () => VERDICT_SCHEMA.parse({ ...good, sourceEventRef: { sessionId: 'session-other', seq: 2 } }),
    /sourceEventRef.sessionId 必须与顶层 sessionId 一致/u,
  )
  assert.throws(
    () => VERDICT_SCHEMA.parse({ ...good, sourceEventRef: { ...good.sourceEventRef, seq: -1 } }),
    /seq 必须是非负整数/u,
  )
  assert.throws(
    () => VERDICT_SCHEMA.parse({ ...good, sourceEventRef: { ...good.sourceEventRef, extra: true } }),
    /sourceEventRef 不接受字段 "extra"/u,
  )
  // ruleReference 为 null 合法：自创裁决不引用规矩。
  assert.equal(VERDICT_SCHEMA.parse({ ...good, ruleReference: null }).ruleReference, null)
})

test('recordVerdict 幂等：同一事件记两次只留一条，先落的为准', () => {
  const first = recordVerdict([], card(5))
  assert.equal(first.created, true)
  assert.equal(first.records.length, 1)

  const again = recordVerdict(first.records, card(5, { reason: '换了个说法的同一件事', punishment: '扣 10 分' }))
  assert.equal(again.created, false, '同一 sessionId+seq 不该再落一条')
  assert.equal(again.records.length, 1)
  assert.equal(again.verdict.reason, '第 5 件事没做', '以先落的为准，不覆盖')
  assert.equal(again.verdict.punishment, '扣 5 分')
  assert.deepEqual(again.records, first.records, '幂等时原数组原样返回')

  const other = recordVerdict(again.records, card(6))
  assert.equal(other.created, true, '另一个事件是另一个先例')
  assert.equal(other.records.length, 2)
  assert.notEqual(other.records[1].verdictId, other.records[0].verdictId)
})

test('recallByType 只回同一 caseType，按 createdAt 倒序，默认最近 5 条', () => {
  let records = []
  // 8 条懒、3 条拖、2 条坏：交错落账，验证过滤与排序互不干扰。
  for (let seq = 1; seq <= 8; seq += 1) records = recordVerdict(records, card(seq, { caseType: 'lazy' })).records
  for (let seq = 9; seq <= 11; seq += 1) records = recordVerdict(records, card(seq, { caseType: 'late' })).records
  for (let seq = 12; seq <= 13; seq += 1) records = recordVerdict(records, card(seq, { caseType: 'fake' })).records

  const lazy = recallByType(records, 'lazy')
  assert.equal(lazy.length, 5, '默认 limit 是 5')
  assert.deepEqual(lazy.map(entry => entry.sourceEventRef.seq), [8, 7, 6, 5, 4], '最近的在前')
  assert.ok(lazy.every(entry => entry.caseType === 'lazy'), '只回同 caseType')
  assert.ok(lazy.every(entry => entry.punishment.startsWith('扣')), '回的是整张卡，不只是 id')

  const late = recallByType(records, 'late')
  assert.deepEqual(late.map(entry => entry.sourceEventRef.seq), [11, 10, 9])

  assert.deepEqual(
    recallByType(records, 'lazy', 2).map(entry => entry.sourceEventRef.seq),
    [8, 7],
    'limit 生效',
  )
  assert.deepEqual(recallByType(records, 'lazy', 0), [], 'limit 0 等于不取')
  assert.equal(recallByType(records, 'lazy', 99).length, 8, 'limit 超过条数就全给')
  assert.equal(recallByType(records, 'fake').length, 2)
})

test('recallByType：同一时刻落的账按 seq 倒序，比较器是全序', () => {
  const at = '2026-11-20T00:00:00.000Z'
  let records = []
  for (const seq of [2, 5, 3]) records = recordVerdict(records, card(seq, { createdAt: at })).records
  assert.deepEqual(
    recallByType(records, 'lazy').map(entry => entry.sourceEventRef.seq),
    [5, 3, 2],
    'createdAt 相同也要有确定的先后',
  )
  assert.deepEqual(records.map(entry => entry.sourceEventRef.seq), [2, 5, 3], '排序不动入参')
})

test('recallByType：空库 / 没有同类旧账都返回空数组，不报错', () => {
  assert.deepEqual(recallByType([], 'lazy'), [])
  const records = recordVerdict([], card(1, { caseType: 'late' })).records
  assert.deepEqual(recallByType(records, 'lazy'), [], '没有同类先例是常态')
  assert.deepEqual(recallByType(records, 'fake'), [])
  assert.equal(recallByType(records, 'late').length, 1)
})

test('recallByType / listAll：枚举与 limit 先于数据检查，给错就抛', () => {
  const records = [verdict(1)]
  assert.throws(() => recallByType(records, 'lazyish'), /caseType 只允许/u)
  assert.throws(() => recallByType(records, '懒'), /caseType 只允许/u)
  assert.throws(() => recallByType(records, 'lazy', -1), /limit 必须是非负整数/u)
  assert.throws(() => recallByType(records, 'lazy', 2.5), /limit 必须是非负整数/u)
  assert.throws(() => recallByType(records, 'lazy', '5'), /limit 必须是非负整数/u)
  assert.throws(() => recallByType(null, 'lazy'), /records 必须是数组/u)
  assert.throws(() => listAll(null), /records 必须是数组/u)
})

test('listAll 给全库倒序副本，不动入参', () => {
  let records = []
  for (const [seq, caseType] of [[1, 'late'], [2, 'lazy'], [3, 'fake']]) {
    records = recordVerdict(records, card(seq, { caseType })).records
  }
  const before = records.map(entry => entry.verdictId)
  const all = listAll(records)
  assert.deepEqual(all.map(entry => entry.sourceEventRef.seq), [3, 2, 1])
  assert.equal(all.length, 3)
  assert.deepEqual(records.map(entry => entry.verdictId), before, 'listAll 只排序，不改原数组')
  assert.notEqual(all, records)
  assert.deepEqual(listAll([]), [])
})

test('DOMAIN_SPEC 声明：control_ledger_verdicts，per-record + 坏行备份跳过，一张 verdicts 表', () => {
  assert.equal(DOMAIN_SPEC.name, DOMAIN_NAME)
  assert.equal(DOMAIN_NAME, 'control_ledger_verdicts')
  assert.match(DOMAIN_NAME, /^[a-z][a-z0-9_]*$/u, 'domain 名必须过 UNIT_NAME_RE')
  assert.equal(DOMAIN_SPEC.version, VERDICT_DOMAIN_VERSION)
  assert.equal(DOMAIN_SPEC.layout, 'per-record', '一条裁决一个文件')
  assert.equal(DOMAIN_SPEC.invalidRecords, 'backup-and-skip')
  assert.deepEqual(Object.keys(DOMAIN_SPEC.tables), [TABLE_VERDICTS])
  assert.equal(typeof DOMAIN_SPEC.tables[TABLE_VERDICTS].valueSchema.parse, 'function')
  assert.equal(assertDomainSpec(DOMAIN_SPEC), null)
  // 声明不变就意味着目录落在 ~/.dsh/storages/control_ledger_verdicts/verdicts/ 下。
  assert.equal(DOMAIN_SPEC.tables[TABLE_VERDICTS].valueSchema, VERDICT_SCHEMA)
})

test('assertDomainSpec 拒收不合契约的声明', () => {
  assert.match(assertDomainSpec(null), /must be an object/u)
  assert.match(assertDomainSpec({ name: 'control-ledger-verdicts', version: 1 }), /must match/u)
  assert.match(assertDomainSpec({ name: DOMAIN_NAME, version: 1.5 }), /non-negative integer/u)
  assert.match(assertDomainSpec({ name: DOMAIN_NAME, version: 1, layout: 'flat' }), /layout/u)
  assert.match(assertDomainSpec({ name: DOMAIN_NAME, version: 1, invalidRecords: 'ignore' }), /invalidRecords/u)
  assert.match(assertDomainSpec({ name: DOMAIN_NAME, version: 1, global: {} }), /no global slot/u)
  assert.match(
    assertDomainSpec({ name: DOMAIN_NAME, version: 1, tables: { 'bad-name': { valueSchema: VERDICT_SCHEMA } } }),
    /table "bad-name" must match/u,
  )
  assert.match(
    assertDomainSpec({ name: DOMAIN_NAME, version: 1, tables: { verdicts: {} } }),
    /must declare a valueSchema with parse\(\)/u,
  )
})

test('域句柄：挂载 → 记 → 召回 → 全量，一条记录一个 key', async () => {
  const storage = createStorage()
  const store = createVerdictStore({ now: () => FIXED })
  assert.equal(await store.attach(storage.storageDomain), store)
  assert.deepEqual(store.stats(), { attached: true, owned: true, error: null, skipped: 0 })

  const written = await store.record(card(1, { caseType: 'fake' }))
  assert.equal(written.created, true)
  const rows = storage.tables.get(TABLE_VERDICTS)
  assert.deepEqual([...rows.keys()], [written.verdict.verdictId], 'key 就是 verdictId')
  assert.deepEqual(rows.get(written.verdict.verdictId), written.verdict, 'value 是整张裁决卡')
  assert.equal(storage.calls.puts.length, 1, 'per-record：一条裁决一次 put')

  // 幂等落到盘上：同一事件再记一次不会再 put。
  const again = await store.record(card(1, { caseType: 'fake', punishment: '扣 99 分' }))
  assert.equal(again.created, false)
  assert.equal(again.verdict.punishment, '扣 1 分', '以盘上先落的为准')
  assert.equal(storage.calls.puts.length, 1, '幂等时不写盘')
  assert.equal(rows.size, 1)

  for (const seq of [2, 3, 4]) await store.record(card(seq, { caseType: 'lazy' }))
  await store.record(card(5, { caseType: 'late' }))

  assert.deepEqual(
    store.recallByType('lazy').map(entry => entry.sourceEventRef.seq),
    [4, 3, 2],
    '只回同类，倒序',
  )
  assert.deepEqual(store.recallByType('lazy', 1).map(entry => entry.sourceEventRef.seq), [4], 'limit 生效')
  assert.equal(store.recallByType('fake').length, 1)
  assert.equal(store.listAll().length, 5)
  assert.deepEqual(store.recallByType('lazy', 0), [])

  // 读回来的行仍然是 schema 认可的整张卡（readAll 再校验一遍）。
  assert.doesNotThrow(() => VERDICT_SCHEMA.parse(store.listAll()[0]))
  await store.close()
  assert.deepEqual(store.stats(), { attached: false, owned: false, error: null, skipped: 0 })
})

test('域句柄：没挂载就记/召回会报未挂载，不静默当空库', async () => {
  const store = createVerdictStore()
  await assert.rejects(store.record(card(1)), /未挂载 storageDomain/u)
  assert.throws(() => store.recallByType('lazy'), /未挂载 storageDomain/u)
  assert.throws(() => store.listAll(), /未挂载 storageDomain/u)
  // 空桩件（未注入 storageDomain）也是同一种不可用，且原因留在 stats 里。
  assert.equal(await store.attach(undefined), null)
  assert.match(store.stats().error, /未注入/u)
  await assert.rejects(store.record(card(1)), /未注入/u)
})

test('域句柄：打开失败是可查的状态，不是把库当空的', async () => {
  const storage = createStorage({ failOpen: true })
  const store = createVerdictStore()
  assert.equal(await store.attach(storage.storageDomain), null)
  const stats = store.stats()
  assert.equal(stats.attached, false)
  assert.match(stats.error, /后端不可用/u)
  await assert.rejects(store.record(card(1)), /后端不可用/u)
  assert.throws(() => store.recallByType('lazy'), /后端不可用/u)
})

test('域句柄：第二个挂载点撞 already-open 就共享连接，且不替别人关库', async () => {
  const storage = createStorage()
  const owner = createVerdictStore({ now: () => FIXED })
  await owner.attach(storage.storageDomain)
  await owner.record(card(1, { caseType: 'late' }))

  const sharer = createVerdictStore({ now: () => FIXED })
  assert.equal(await sharer.attach(storage.storageDomain), sharer)
  assert.equal(storage.calls.opens, 2, '第二次 open 撞 already-open')
  assert.deepEqual(sharer.stats(), { attached: true, owned: false, error: null, skipped: 0 })
  assert.equal(sharer.recallByType('late').length, 1, '共享的那条连接读得到先例')

  await sharer.close()
  assert.equal(storage.calls.closes, 0, '共享来的连接不能替属主关掉')
  assert.equal(owner.recallByType('late').length, 1, '属主那边照旧可用')

  // 同一 facility 上重复挂载不重开（fiber 重跑、开关重放）。
  const opensBefore = storage.calls.opens
  assert.equal(await owner.attach(storage.storageDomain), owner)
  assert.equal(storage.calls.opens, opensBefore, '重复挂载不重开')

  await owner.close()
  assert.equal(storage.calls.closes, 1)
  await assert.rejects(owner.record(card(2)), /未挂载 storageDomain/u)
})

test('域句柄：盘上的坏行被跳过并计数，好行照常召回', async () => {
  const storage = createStorage()
  const store = createVerdictStore({ now: () => FIXED })
  await store.attach(storage.storageDomain)
  await store.record(card(1, { caseType: 'lazy' }))
  await store.record(card(2, { caseType: 'lazy' }))

  const rows = storage.tables.get(TABLE_VERDICTS)
  rows.set('deadbeef-0000-5000-8000-000000000000', { caseType: 'lazy', reason: '半条记录' })
  // 键与 value 里那个 id 对不上的行也不能算那条先例。
  rows.set(verdictIdOf(SESSION, 3), { ...verdict(4), caseType: 'lazy' })

  const recalled = store.recallByType('lazy')
  assert.equal(recalled.length, 2, '两份坏行都不该混进先例')
  assert.deepEqual(recalled.map(entry => entry.sourceEventRef.seq), [2, 1])
  assert.equal(store.stats().skipped, 2, '跳过的行数要能查')
  assert.equal(store.listAll().length, 2)
})

test('域句柄：open 时坏行被后端备份后跳过，库照开', async () => {
  const storage = createStorage()
  const rows = new Map()
  storage.tables.set(TABLE_VERDICTS, rows)
  rows.set('junk-key', { nothing: true })

  const store = createVerdictStore({ now: () => FIXED })
  assert.equal(await store.attach(storage.storageDomain), store, '一条坏记录不该让整库打不开')
  assert.deepEqual(storage.calls.backups, [{ table: TABLE_VERDICTS, key: 'junk-key' }])
  assert.equal(store.listAll().length, 0)
  const written = await store.record(card(1))
  assert.equal(written.created, true)
  assert.equal(store.listAll().length, 1)
})

test('域句柄：键上已有读不出来的残行时不覆盖，直接报出来', async () => {
  const storage = createStorage()
  const store = createVerdictStore({ now: () => FIXED })
  await store.attach(storage.storageDomain)
  const id = verdictIdOf(SESSION, 9)
  storage.tables.get(TABLE_VERDICTS).set(id, { ...verdict(9), reason: '' })

  await assert.rejects(store.record(card(9)), /无法解析的旧记录/u)
  assert.equal(storage.calls.puts.length, 0, '别人的残行不替它销账')
})

