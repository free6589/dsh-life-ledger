/**
 * 模型抽取的纯函数层回归：注入式 completer、memo、超时、回落、缓存。
 *
 * 钉住的是六条行为，全部**不联网、不调真实模型**——模型面是一支假函数：
 *
 * 1. `extractMode` 默认 `'keyword'`：`extractionOptionsOf()` 返回 `null`，一次模型都不问。
 * 2. 开启且配了模型：一次抽取就是一次 completer 调用，回包过 `validateExtraction`。
 * 3. 同一段文本问第二次：memo 命中，completer 计数不涨。
 * 4. 超时：到点返回 `{ok: false, reason: 'timeout'}`，不抛错。
 * 5. 回包非法（`validateExtraction` 不通过 / 不是 JSON）：回落，不抛错。
 * 6. 缓存：按 `(sessionId, seq)` 幂等，同一条事件写第二次不产生第二行；
 *    缓存域的声明过 `assertDomainSpec`（per-record、坏行备份跳过）。
 *
 * Run with `node --test scripts/classify-model-test.mjs`.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createExtractionCache, EXTRACTION_DOMAIN_SPEC, extractionKey, extractionIssue } from '../lib/extraction-cache.js'
import { applyExtraction, createExtractor, extractionOptionsOf } from '../lib/classify-model.js'
import { resolveConfig } from '../lib/config.js'
import { assertDomainSpec, DOMAIN_SPEC, factKey } from '../lib/memory.js'

/** 一条合规的抽取结果：docs/extract-prompt.md §8 的形状，meal 的门槛字段齐。 */
const MEAL = Object.freeze({ ledgerClass: 'meal',
  standardName: 'meal',
  fields: { mealType: '午饭', items: ['两碗面'] },
  confidence: 0.9,
  fallback: false,
})

/** 分类表里没有的类名：结构上就是非法。 */
const NONSENSE = Object.freeze({ ledgerClass: 'food',
  standardName: 'food',
  fields: {},
  confidence: 0.9,
  fallback: false,
})

/** 记数的假 completer：回包可以是值、函数（按请求算）或一个永不返回的 promise。 */
function fakeCompleter(answer) { const state = { calls: 0, requests: [] }
  const fn = request => { state.calls += 1
    state.requests.push(request)
    return typeof answer === 'function' ? answer(request) : answer
  }
  return { fn, state }
}

/** 立刻判定的抽取器（预算给足）。 */
function extractorWith(answer, options = {}) { const fake = fakeCompleter(answer)
  const extractor = createExtractor(fake.fn, { model: 'fake-model', timeoutMs: 100, ...options })
  return { extractor, fake }
}

test('extractMode defaults to keyword, and the gate asks no model', () => { const config = resolveConfig({})
  assert.equal(config.extractMode, 'keyword', '默认档必须是关键词')
  assert.equal(config.extractTimeoutMs, 10000, '超时默认 10 秒')
  // 开档但没单独配预算时，交出去的就是那个默认值。
  const opened = resolveConfig(
    { extractMode: 'model', classifyModel: 'fake-model' },
  )
  assert.equal(extractionOptionsOf(opened).timeoutMs, 10000, '没配预算时取默认 10 秒')
  // 闸门是写入链路唯一的分叉点：关着时它返回 null，写入链路连抽取器都不建。
  assert.equal(extractionOptionsOf(config), null, 'keyword 档不给出抽取参数')
})

test('model 档但没配 classifyModel：仍然一次都不问', () => { const config = resolveConfig({ extractMode: 'model' })
  assert.equal(config.classifyModel, '')
  assert.equal(extractionOptionsOf(config), null, '没有模型就没有抽取参数')
})

test('开档时把模型名与预算一起交出去', () => { const config = resolveConfig({ extractMode: 'model', classifyModel: '  qwen-small  ', extractTimeoutMs: 1200 })
  assert.deepEqual(extractionOptionsOf(config), { model: 'qwen-small', timeoutMs: 1200 })
})

test('一次抽取 = 一次 completer 调用，回包过 validateExtraction', async () => { const { extractor, fake } = extractorWith(JSON.stringify(MEAL))
  const outcome = await extractor.extract('午饭吃了两碗面')
  assert.equal(fake.state.calls, 1, '只问一次')
  assert.equal(outcome.ok, true)
  assert.equal(outcome.source, 'model')
  assert.equal(outcome.extraction.ledgerClass, 'meal')
  assert.equal(fake.state.requests[0].model, 'fake-model', '模型名随请求带出去')
  assert.equal(fake.state.requests[0].text, '午饭吃了两碗面')
  assert.equal(fake.state.requests[0].timeoutMs, 100)
  assert.ok(typeof fake.state.requests[0].systemPrompt === 'string' && fake.state.requests[0].systemPrompt.length > 0,
    'system prompt 用的是 lib/extract.js 那一份')
})

test('解析好的对象也能直接交回来', async () => { const { extractor } = extractorWith(MEAL)
  const outcome = await extractor.extract('午饭吃了两碗面')
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.extraction.fields, MEAL.fields)
})

test('同一段文本问第二次命中 memo，completer 计数不涨', async () => { const { extractor, fake } = extractorWith(MEAL)
  const first = await extractor.extract('午饭吃了两碗面')
  const second = await extractor.extract('午饭吃了两碗面')
  assert.equal(fake.state.calls, 1, '同样的文本只问一次模型')
  assert.equal(second.source, 'memo')
  assert.deepEqual(second.extraction, first.extraction)
  assert.equal(extractor.stats().memoHits, 1)
  // 换一段文本仍然要问：memo 按文本区分，不是一个全局开关。
  await extractor.extract('另一句话')
  assert.equal(fake.state.calls, 2)
})

test('超时回落：到点就返回，不抛错', async () => { const fake = fakeCompleter(() => new Promise(() => {}))
  const extractor = createExtractor(fake.fn, { model: 'fake-model', timeoutMs: 20 })
  const started = Date.now()
  const outcome = await extractor.extract('午饭吃了两碗面')
  assert.equal(outcome.ok, false)
  assert.equal(outcome.reason, 'timeout')
  assert.equal(outcome.source, 'fallback')
  assert.equal(outcome.extraction, null)
  assert.ok(Date.now() - started < 2000, '超时窗口不该把调用方拖住')
  assert.equal(extractor.stats().timeouts, 1)
})

test('completer 抛错回落：错误不往上抛', async () => { const fake = fakeCompleter(() => { throw new Error('upstream 502')
  })
  const extractor = createExtractor(fake.fn, { model: 'fake-model', timeoutMs: 100 })
  const outcome = await extractor.extract('午饭吃了两碗面')
  assert.equal(outcome.ok, false)
  assert.match(String(outcome.reason), /^error:.*upstream 502/u)
  assert.equal(extractor.stats().failures, 1)
})

test('回包非法回落：类名不在 13 类里 / 根本不是 JSON', async () => { const nonsense = extractorWith(NONSENSE)
  const first = await nonsense.extractor.extract('午饭吃了两碗面')
  assert.equal(first.ok, false)
  assert.match(String(first.reason), /^invalid:unknown_ledger_class/u)

  const garbled = extractorWith('这不是 JSON')
  const second = await garbled.extractor.extract('午饭吃了两碗面')
  assert.equal(second.ok, false)
  assert.match(String(second.reason), /^invalid:bad_json/u)

  // 非法回包不进 memo：下一句同样的话还要再问一次（免得一次抖动把这句话钉死）。
  const again = await garbled.extractor.extract('午饭吃了两碗面')
  assert.equal(garbled.fake.state.calls, 2)
  assert.equal(again.ok, false)
})

test('空文本不问模型', async () => { const { extractor, fake } = extractorWith(MEAL)
  const outcome = await extractor.extract('   ')
  assert.equal(outcome.ok, false)
  assert.equal(outcome.reason, 'empty_text')
  assert.equal(fake.state.calls, 0)
})

test('缓存按 (sessionId, seq) 幂等：同一条事件只落一行', async () => { const cache = createExtractionCache()
  const first = await cache.set('session-a', 7, MEAL)
  assert.equal(first.duplicate, false)
  assert.equal(cache.size(), 1)
  assert.deepEqual(cache.get('session-a', 7).extraction, MEAL)
  const second = await cache.set('session-a', 7, MEAL)
  assert.equal(second.duplicate, true, '第二次写是重复，不产生新行')
  assert.equal(cache.size(), 1)
  assert.equal(cache.stats().duplicates, 1)
  // 另一个 seq 是另一条事件。
  await cache.set('session-a', 8, MEAL)
  assert.equal(cache.size(), 2)
  assert.equal(cache.get('session-a', 7).seq, 7)
  assert.equal(cache.get('session-a', 8).seq, 8)
  assert.equal(cache.get('session-b', 7), null, '会话隔离')
})

test('缓存 key 与 facts 的 key 同一套编码', () => { const pairs = [['session-a', 1], ['a:b', 12], ['we_ird-key', 3], ['中文会话', 9]]
  for (const [sessionId, seq] of pairs) { assert.equal(extractionKey(sessionId, seq), factKey(sessionId, seq),
      `缓存 key 与事实 key 必须一致：${sessionId}/${seq}`)
  }
  assert.equal(extractionKey('', 1), null)
  assert.equal(extractionKey('session-a', -1), null)
  assert.equal(extractionKey('session-a', 1.5), null)
})

test('缓存域声明合 DOMAIN_SPEC 契约', () => { assert.equal(assertDomainSpec(EXTRACTION_DOMAIN_SPEC), null, '域声明必须过 assertDomainSpec')
  assert.notEqual(EXTRACTION_DOMAIN_SPEC.name, DOMAIN_SPEC.name, '缓存是另一个域，不挤进记忆域')
  assert.equal(EXTRACTION_DOMAIN_SPEC.layout, 'per-record')
  assert.equal(EXTRACTION_DOMAIN_SPEC.invalidRecords, 'backup-and-skip')
  assert.ok('extractions' in EXTRACTION_DOMAIN_SPEC.tables)
})

test('缓存行 schema 拦住坏行', () => { const row = { sessionId: 'session-a', seq: 1, extraction: MEAL, version: 1, at: '2026-12-01T00:00:00.000Z' }
  assert.equal(extractionIssue(row), null)
  assert.match(String(extractionIssue({ ...row, extraction: NONSENSE })), /extraction is not a valid row/u)
  assert.match(String(extractionIssue({ ...row, seq: -1 })), /seq must be a non-negative integer/u)
  assert.match(String(extractionIssue({ ...row, extra: 1 })), /unexpected key/u)
  assert.throws(() => EXTRACTION_DOMAIN_SPEC.tables.extractions.valueSchema.parse({ ...row, at: 'x' }), /ISO 8601/u)
})

test('从域里读回来：坏行跳过，好行照收', async () => { const stored = new Map([
    [`${'session-a'}_1`, { sessionId: 'session-a', seq: 1, extraction: MEAL, version: 1, at: '2026-12-01T00:00:00.000Z' }],
    ['session-a_2', { sessionId: 'session-a', seq: 2, extraction: NONSENSE, version: 1, at: '2026-12-01T00:00:00.000Z' }],
    ['mismatched-key', { sessionId: 'session-b', seq: 3, extraction: MEAL, version: 1, at: '2026-12-01T00:00:00.000Z' }],
  ])
  const handle = { table: () => ({ entries: () => stored.entries() }) }
  const cache = createExtractionCache()
  const outcome = await cache.hydrate(handle)
  assert.deepEqual(outcome, { loaded: 1, skipped: 2 })
  assert.equal(cache.size(), 1)
  assert.equal(cache.get('session-a', 1).extraction.ledgerClass, 'meal')
})

test('落盘失败不影响内存缓存', async () => { const handle = { table: () => ({ put: async () => { throw new Error('io') } }) }
  const cache = createExtractionCache({ domain: handle })
  const written = await cache.set('session-a', 1, MEAL)
  assert.equal(written.duplicate, false)
  assert.equal(cache.get('session-a', 1).extraction.ledgerClass, 'meal')
  assert.equal(cache.stats().persistFailures, 1)
})

test('applyExtraction 换分类、按抽取结果推导细分，再换字段', () => { const record = { seq: 3, time: '2026-12-01T00:00:00.000Z', role: 'user', category: 'clean', subtype: 'brush',
    about: 'sub', fields: { result: 'pass' }, summary: '刷牙漱口第 1 次', frameworkVersion: '1.7.0',
  }
  const applied = applyExtraction(record, MEAL)
  assert.equal(applied.category, 'diet', 'meal 落回 diet')
  assert.deepEqual(applied.fields, { mealType: '午饭', items: ['两碗面'], ledgerClass: 'meal' })
  assert.equal(applied.subtype, 'lunch', '细分由 mealType 推导，不保留关键词判的 brush')
  assert.equal(applied.about, 'sub', 'about 仍是事件层算的')
  assert.equal(applied.summary, record.summary)
  assert.equal(record.category, 'clean', '原记录不被就地改写')
  assert.equal(record.subtype, 'brush', '原记录的细分也不动')
  // 记账类不在 13 类里：原样返回，不猜。
  assert.equal(applyExtraction(record, { ledgerClass: 'nope', standardName: 'nope', fields: {} }), record)
})

test('subtype 映射：早饭→breakfast、午饭→lunch、晚饭→dinner、加餐/夜宵→snack、无细分→general', () => {
  /** 一份 meal 抽取结果，只换餐次。 */
  const meal = mealType => ({
    ledgerClass: 'meal', standardName: 'meal', fields: { mealType, items: ['面'] }, confidence: 0.9, fallback: false,
  })
  /** 一条关键词判成 clean/brush 的记录：模型答上来之后细分必须被推导结果顶掉。 */
  const record = (category = 'clean', subtype = 'brush') => ({
    seq: 1, time: '2026-12-01T00:00:00.000Z', role: 'user', category, subtype,
    about: 'sub', fields: {}, summary: '早饭吃了面', frameworkVersion: '1.7.0',
  })

  assert.equal(applyExtraction(record(), meal('早饭')).subtype, 'breakfast')
  assert.equal(applyExtraction(record(), meal('午饭')).subtype, 'lunch')
  assert.equal(applyExtraction(record(), meal('晚饭')).subtype, 'dinner')
  // 夜宵并进 snack，不另开 night：关键词那一支判出来的夜宵也一直落在 snack。
  assert.equal(applyExtraction(record(), meal('加餐')).subtype, 'snack')
  assert.equal(applyExtraction(record(), meal('夜宵')).subtype, 'snack')

  // 其余记账类没有可推导的细分信息：落 general，不留关键词那一格。
  const released = applyExtraction(
    { ...record('release', 'edged'), summary: '批准释放' },
    { ledgerClass: 'release', standardName: 'release', fields: {}, confidence: 0.9, fallback: false },
  )
  assert.equal(released.category, 'release')
  assert.equal(released.subtype, 'general', '非 meal 类落 general')

  // meal 缺 mealType（schema 必填，手搓的结果可能没有）：落 general，不猜餐次。
  const noMeal = applyExtraction(record(), {
    ledgerClass: 'meal', standardName: 'meal', fields: { items: ['面'] }, confidence: 0.9, fallback: false,
  })
  assert.equal(noMeal.category, 'diet')
  assert.equal(noMeal.subtype, 'general', '没有 mealType 就落 general')

  // 枚举外的餐次（模型不该给，但手搓结果可以给）：也落 general。
  assert.equal(applyExtraction(record(), meal('早课')).subtype, 'general')
})

test('超时定时器不被 unref——否则事件循环一空就会把在等的调用饿死', async () => {
  // 这条是对 CI 上真出现过的事故的回归：`unref()` 掉的定时器撑不住事件循环，
  // 一个永不落地的 completer 会让 Node 认为无事可做而退出，测试报
  // `Promise resolution is still pending but the event loop has already resolved`。
  // 机器越快越容易撞上，所以这里用「永不 settle」的 completer 直接钉死这个形状。
  const fake = fakeCompleter(() => new Promise(() => {}))
  const extractor = createExtractor(fake.fn, { model: 'fake-model', timeoutMs: 15 })
  const outcome = await extractor.extract('午饭吃了两碗面')
  assert.equal(outcome.reason, 'timeout', '必须真的走到超时分支，而不是被进程退出打断')
  assert.equal(outcome.source, 'fallback')
  assert.equal(extractor.stats().timeouts, 1)
  // 再问一次仍是超时：定时器每次都新起，没被上一次的 unref 状态污染。
  const again = await extractor.extract('晚饭吃了一碗饭')
  assert.equal(again.reason, 'timeout')
  assert.equal(extractor.stats().timeouts, 2)
})
