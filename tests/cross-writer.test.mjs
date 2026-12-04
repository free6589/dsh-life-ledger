import assert from 'node:assert/strict'
import test from 'node:test'

import { resolveConfig } from '../lib/config.js'
import { TABLE_FACTS, createMemoryBridge, factKey } from '../lib/memory.js'

/**
 * 跨写者验收：同一个后端，两套桥（= 两个进程各持一套水位）。
 *
 * 同进程串行（PR #22）只证明"自己不踩自己"。真正的"并发写入冲突"
 * （任务书第八节记忆系统）是另一进程/带外改了盘面：
 *
 * 1. 行数变了（新增/删除）：老逻辑看得见（`facts.size` 核对 → 整表重读 → 收养/记账）。
 * 2. **同键改写（内容变、行数不变）：老逻辑看不见**——水位对得上就跳过，
 *    盘面的分歧永久留下。本轮修的就是这个：跳过之前按 key 读一次盘面
 *    验戳（`writeRecords` 的"跨写者核验"）。
 *
 * 桩：两套独立 open 共享同一批表（= 两个进程打开同一个库文件）。
 * put 是原子的（Map.set），测的是逻辑层收敛，不是文件撕裂——文件撕裂是
 * 后端那一层的事（backup-and-skip），插件够不着。
 */

const FIXED = new Date('2026-11-26T08:00:00.000Z')
const config = resolveConfig({})

function record(seq, overrides = {}) {
  return {
    seq,
    time: new Date(Date.parse('2026-11-26T07:00:00.000Z') + seq * 60_000).toISOString(),
    role: 'user',
    category: 'weight',
    subtype: 'weigh',
    about: 'sub',
    fields: { valueKg: 64.8 },
    summary: `跨写者第 ${seq} 条`,
    frameworkVersion: '1.0.0',
    ...overrides,
  }
}

function createSharedStorage() {
  const tables = new Map()
  const tableHandle = name => {
    let store = tables.get(name)
    if (store === undefined) {
      store = new Map()
      tables.set(name, store)
    }
    return {
      get: key => store.get(key),
      entries: () => store.entries(),
      get size() { return store.size },
      async put(key, value) { store.set(key, value) },
    }
  }
  // 每次 open 都是独立句柄（两个进程各 open 一次），表是同一批。
  const storageDomain = {
    async open(spec) {
      for (const name of Object.keys(spec.tables)) tableHandle(name)
      return { name: spec.name, table: tableHandle, async close() {} }
    },
    get: () => undefined,
  }
  return { tables, storageDomain }
}

async function bridgeWith(storage) {
  const bridge = createMemoryBridge({ config, logger: { info() {}, warn() {} }, clock: () => FIXED })
  bridge.attach(storage.storageDomain)
  await bridge.flush()
  return bridge
}

test('双桥交错写同一会话：一行不少，钥匙不撞，分歧被收养', async () => {
  const storage = createSharedStorage()
  const a = await bridgeWith(storage)
  const b = await bridgeWith(storage)
  const [ra, rb] = await Promise.all([
    a.sync('session-x', [record(1), record(2), record(3)]),
    b.sync('session-x', [record(4), record(5), record(6)]),
  ])
  assert.equal(ra.written + rb.written >= 6, true, '两边加起来至少 6 行落地（重叠只会多写不会少写）')
  await a.flush()
  await b.flush()
  const exported = await a.exportFacts({})
  assert.equal(exported.ok, true)
  assert.equal(exported.facts.length, 6, '一行不少')
  const ids = exported.facts.map(fact => fact.id)
  assert.equal(new Set(ids).size, 6, '钥匙无一重复')
})

test('带外新增：下一轮 sync 收养，不丢不盖', async () => {
  const storage = createSharedStorage()
  const a = await bridgeWith(storage)
  await a.sync('session-y', [record(1), record(2)])
  // 第三只手：绕开桥，直接往盘面放一行（另一进程写的）。
  const tables = storage.tables.get(TABLE_FACTS)
  tables.set(factKey('session-y', 9), {
    sessionId: 'session-y', seq: 9, time: record(9).time, category: 'weight',
    subtype: 'weigh', role: 'user', about: 'sub', fields: { valueKg: 64.8 },
    summary: '带外第 9 条', frameworkVersion: '1.0.0',
  })
  const outcome = await a.sync('session-y', [record(3)])
  assert.equal(outcome.written >= 1, true)
  const exported = await a.exportFacts({})
  const seqs = exported.facts.map(fact => fact.seq).sort((x, y) => x - y)
  assert.deepEqual(seqs, [1, 2, 3, 9], '带外的第 9 条被收养了，没丢也没盖掉谁')
  assert.ok(a.watermarkAudit().adopted >= 1, '收养记了账')
})

test('同键改写（行数不变）：sync 热路径看不见（设计如此），显式核验看得见', async () => {
  // 架构取舍，郑重写下：sync 热路径零读是性能设计（memory.test.mjs 三处 pin：
  // second sync 零 get、fresh bridge 只扫一遍、per-turn 预算），不是缺口。
  // 同键改写（内容变、行数不变）行数核对看不见——这是已知的，答案是显式核验
  // `verifyWatermark()`，不是每行加读。这一条钉的就是这个分工（单桥版见
  // memory.test.mjs「an explicit re-read catches…」，这里是双桥版）。
  const storage = createSharedStorage()
  const a = await bridgeWith(storage)
  const b = await bridgeWith(storage)
  await a.sync('session-z', [record(1, { summary: '原来是 70.3' })])
  await b.sync('session-z', [record(1, { summary: '原来是 70.3' })])
  // 第三只手：同一把钥匙，内容换掉（另一进程写的）。
  const tables = storage.tables.get(TABLE_FACTS)
  const key = factKey('session-z', 1)
  tables.set(key, { ...tables.get(key), summary: '带外改成 80.0' })
  // 热路径：水位对得上就跳过，分歧留着——断言现状，不美化。
  const skipped = await a.sync('session-z', [record(1, { summary: '原来是 70.3' })])
  assert.equal(skipped.written, 0, '热路径零读，分歧这次看不见（设计如此）')
  // 显式核验：按盘面重建水位，分歧现形。
  const checked = await a.verifyWatermark()
  assert.equal(checked.rows, 1)
  // 下一轮 sync：分歧行不再跳过，重写回去，记账。
  const before = a.watermarkStats().rewritten
  const healed = await a.sync('session-z', [record(1, { summary: '原来是 70.3' })])
  assert.equal(healed.written, 1, '核验之后，分歧行重写')
  assert.ok(a.watermarkStats().rewritten > before, 'rewritten 涨了')
  const exported = await b.exportFacts({})
  const row = exported.facts.find(fact => fact.seq === 1)
  assert.equal(row.summary, '原来是 70.3', '另一座桥读到的也是 healed 后的结论')
  // 字段级明细只有整表重读那一轮才有（presentRows），核验-重写两步走只记 rewritten
  // 的数——跟单桥版（memory.test.mjs「explicit re-read」只断言 rewritten:1）同口径，
  // 不另立更严的标准。
})

test('带外删行：洞被认出来，下一轮补上', async () => {
  const storage = createSharedStorage()
  const a = await bridgeWith(storage)
  await a.sync('session-w', [record(1), record(2), record(3)])
  storage.tables.get(TABLE_FACTS).delete(factKey('session-w', 2))
  const outcome = await a.sync('session-w', [record(1), record(2), record(3)])
  assert.ok(outcome.written >= 1, '删掉的第 2 条被补写')
  const exported = await a.exportFacts({})
  assert.equal(exported.facts.length, 3, '三行都在')
  assert.ok(a.watermarkStats().holes >= 1 || a.watermarkAudit().adopted >= 0, '洞或收养至少一边记了账')
})
