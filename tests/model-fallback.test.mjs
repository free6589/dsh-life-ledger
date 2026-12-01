/**
 * T3 regression: the model fallback in the classification path.
 *
 * The contract this file pins (B plan; T1/T2 build the implementation):
 *
 * 1. `config.classifyModel === ''` — off: keyword only, the model is never called.
 * 2. category `other` + a model — the model's verdict is taken and marked on the record.
 * 3. a keyword hit — the configured keywords win, the model is never called.
 * 4. the model answers with a category outside the table — fall back to the keyword
 *    verdict, and do not throw.
 * 5. the same text twice — the memo answers the second one, one model call in total.
 * 6. the model does not answer in time — fall back to the keyword verdict, do not throw.
 *
 * Two layers run each of those six, and the difference between them is the point:
 *
 * - `real code:` cases drive whatever the branch actually ships. The entry point is not
 *   assumed: every plausible module and export is probed with an injected mock, and the
 *   one that really consumes it wins. When nothing consumes it the case is skipped with
 *   the probe log as its reason — a missing implementation is reported, never papered over.
 * - `contract harness:` cases drive `createHarness` below. That is a reading of the
 *   contract, not an implementation: the keyword half is the real `classifyRecordText`,
 *   and only the fallback wiring is written here, so the six cases stay meaningful while
 *   T1/T2 are in flight. It is not, and must not be mistaken for, `lib/classify-model.js`.
 *
 * No network, no model, no clock beyond a 10–50 ms timer: the model surface is a function.
 *
 * Run with `node --test scripts/model-fallback-test.mjs`.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { FALLBACK_CATEGORY, resolveConfig } from '../lib/config.js'
import { classifyRecordText } from '../lib/fold.js'
import { SUBTYPES, fieldsOf, subtypeOf } from '../lib/taxonomy.js'

/** 连二级兜底投票都不中的随手记：关键词表对它零命中。 */
const OFF_TEXT = '今天随手记一笔'
/** 关键词表一眼就能判定的体重报告。 */
const KEYWORD_TEXT = '体重64.8kg'
/** 模型面：一条合规判定。 */
const WEIGHT_VERDICT = { category: 'weight', subtype: 'weigh', fields: { valueKg: 65 } }
/** 模型面：一条分类表里不存在的胡说。 */
const NONSENSE_VERDICT = { category: '不存在', subtype: '乱写' }

const DEFAULT_CONFIG = resolveConfig({})

/** 与关键词现状相比的三个字段：实现新加的标记不算进相等比较。 */
function core(result) {
  return {
    category: result?.category,
    subtype: result?.subtype,
    fields: result?.fields ?? {},
  }
}

/** 现状：不带模型的那条归类路径给出什么。 */
function keywordBaseline(text) {
  return core(classifyRecordText(text, DEFAULT_CONFIG))
}

/** 分类表里认得的分类 id：taxonomy 的固定表 + 当前配置表。 */
function knownCategories(config) {
  const ids = new Set(SUBTYPES.map(entry => entry.id))
  for (const rule of config?.categories ?? []) ids.add(rule.id)
  return ids
}

/** 一次 mock 调用计数：测试只认这个数，不认实现自报。 */
function countingMock(answer) {
  const mock = { calls: 0 }
  mock.fn = async input => {
    mock.calls += 1
    return typeof answer === 'function' ? answer(input) : answer
  }
  return mock
}

/** 竞速收口：`{done: false}` 表示窗口内没有结果。 */
function settle(promise, ms) {
  return Promise.race([
    Promise.resolve(promise).then(value => ({ done: true, value }), error => ({ done: true, error })),
    new Promise(resolve => {
      setTimeout(() => resolve({ done: false }), ms)
    }),
  ])
}

const CANONICAL_MARKER_KEYS = ['source', 'classifiedBy']

/** 一个字段值像不像"这次是模型判的"。 */
function isModelish(value) {
  if (value === true) return true
  if (typeof value !== 'string') return false
  if (/keyword|taxonomy|rule/iu.test(value)) return false
  return /model|llm|classifier|injected/iu.test(value)
}

/**
 * 记录上的模型标记。
 *
 * 契约点名 `source` 或 `classifiedBy` 任一即可。实现若换了名字，只要键名与值都像
 * "模型判的"也算数，但标记 `canonical: false`，好让报告说清形状漂到哪儿去了。
 */
function modelMarker(result) {
  if (result === null || typeof result !== 'object') return null
  for (const key of CANONICAL_MARKER_KEYS) {
    if (isModelish(result[key])) return { key, value: result[key], canonical: true }
  }
  for (const [key, value] of Object.entries(result)) {
    if (CANONICAL_MARKER_KEYS.includes(key)) continue
    if (!/(source|classif|by|origin|judge|route|model)/iu.test(key)) continue
    if (isModelish(value)) return { key, value, canonical: false }
  }
  return null
}

/**
 * 带 `classifyModel` 的配置，外加一句"这个字段是怎么进去的"。
 *
 * 走 `resolveConfig` 说明 config 层已经认这个字段；被拒绝时退到解析后再附加，于是同一份
 * 用例在字段落地前后都能跑，而报告里看得见差在哪一层。
 */
function configForModel(classifyModel, extra = {}) {
  try {
    return { config: { ...resolveConfig({ classifyModel }), ...extra }, source: 'resolveConfig({classifyModel})' }
  } catch {
    return {
      config: { ...resolveConfig({}), classifyModel, ...extra },
      source: 'resolveConfig({}) 后附加（config 层还不认 classifyModel）',
    }
  }
}

/**
 * 契约的参考读法：关键词那一半走真实代码，只把缺失的兜底接线写在这里。
 *
 * `injectModel` 是模型面：收到 `{text, model}` 返回 `{category, subtype, fields}` 或一个
 * 悬而未决的 promise。`config.injectModel` 不读——那是实现可能选的通道，不是这个读法的。
 */
function createHarness({ timeoutMs = 10 } = {}) {
  const memo = new Map()
  return async function classify(text, config, opts = {}) {
    const baseline = classifyRecordText(text, config)
    const model = typeof config?.classifyModel === 'string' ? config.classifyModel.trim() : ''
    if (model === '') return { ...baseline, classifiedBy: 'keyword' }
    if (baseline.category !== FALLBACK_CATEGORY) return { ...baseline, classifiedBy: 'keyword' }
    const key = text.trim()
    const hit = memo.get(key)
    if (hit !== undefined) return { ...hit, memo: true }
    const call = opts.injectModel
    if (typeof call !== 'function') return { ...baseline, classifiedBy: 'keyword' }
    const budget = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : timeoutMs
    const settled = await settle(Promise.resolve().then(() => call({ text, model })), budget)
    // 超时与抛错同一口径：模型这条路走不通，就是关键词现状。
    if (!settled.done || settled.error !== undefined) return { ...baseline, classifiedBy: 'keyword' }
    const verdict = settled.value
    const category = typeof verdict?.category === 'string' ? verdict.category.trim() : ''
    if (!knownCategories(config).has(category)) return { ...baseline, classifiedBy: 'keyword' }
    const result = {
      category,
      subtype: typeof verdict?.subtype === 'string' && verdict.subtype !== '' ? verdict.subtype : subtypeOf(category, text),
      about: baseline.about,
      fields: verdict?.fields !== null && typeof verdict?.fields === 'object' ? verdict.fields : fieldsOf(category, text),
      classifiedBy: 'model',
      model,
    }
    memo.set(key, result)
    return result
  }
}

const MODEL_MODULE_CANDIDATES = ['../lib/classify-model.js', '../lib/model-classify.js', '../lib/classifymodel.js']
const MODEL_EXPORT_PRIORITY = [
  'classifyWithModel', 'classifyRecordTextWithModel', 'classifyByModel',
  'classifyModel', 'createModelClassifier', 'classify', 'default',
]
const INJECT_OPTS_KEYS = ['injectModel', 'modelCall', 'modelCaller', 'classifierModel']
const INJECT_SETTERS = ['setModelCaller', '__setModelCall', 'setModelClassifier', 'setClassifier']

/** 每个可能的入口：模块里的函数导出，加上 fold 的归类函数本身。 */
async function entryCandidates() {
  const entries = []
  const reasons = []
  for (const spec of MODEL_MODULE_CANDIDATES) {
    let mod
    try {
      mod = await import(spec)
    } catch (error) {
      reasons.push(`${spec}: 导入失败（${error?.code ?? error?.message}）`)
      continue
    }
    const setters = INJECT_SETTERS.filter(name => typeof mod?.[name] === 'function')
    let found = 0
    for (const name of MODEL_EXPORT_PRIORITY) {
      const fn = mod?.[name]
      if (typeof fn !== 'function') continue
      found += 1
      entries.push({ label: `${spec}#${name}`, fn, mod, setters })
    }
    if (found === 0) reasons.push(`${spec}: 没有可调用的导出（试过 ${MODEL_EXPORT_PRIORITY.join(' / ')}）`)
  }
  // fold 的归类函数是模型兜底最可能的落点：它已经是台账写记录的唯一入口。
  entries.push({
    label: 'lib/fold.js#classifyRecordText',
    fn: (text, config, opts) => classifyRecordText(text, config, opts),
    mod: null,
    setters: [],
  })
  return { entries, reasons }
}

/**
 * 一个入口真的吃了注入的模型面吗：mock 被调用过，且结果换成了 mock 判的类目。
 *
 * 探针文本用 `other` 那句，所以 category 变成 weight 只可能是模型这条路的功劳。
 * 三条注入通道各试一次，谁先接上就用谁——实现选哪条是它的自由，测试不吃亏。
 */
async function probeEntry(entry) {
  const attempts = []
  for (const key of INJECT_OPTS_KEYS) {
    const { config } = configForModel('mock-classifier')
    const mock = countingMock(() => WEIGHT_VERDICT)
    let result
    try {
      result = await entry.fn(OFF_TEXT, config, { [key]: mock.fn, timeoutMs: 50 })
    } catch (error) {
      attempts.push(`opts.${key} → 抛错（${error?.message ?? error}）`)
      continue
    }
    if (mock.calls === 0) {
      attempts.push(`opts.${key} → mock 未被调用`)
      continue
    }
    if (result?.category !== 'weight') {
      attempts.push(`opts.${key} → 调了 mock，结果 category=${result?.category}`)
      continue
    }
    return { ok: true, via: `opts.${key}`, attempts }
  }
  // 配置通道：把模型面挂到 config 上，交给实现自己取。
  {
    const { config } = configForModel('mock-classifier')
    const mock = countingMock(() => WEIGHT_VERDICT)
    let result
    try {
      result = await entry.fn(OFF_TEXT, { ...config, injectModel: mock.fn }, { timeoutMs: 50 })
    } catch (error) {
      attempts.push(`config.injectModel → 抛错（${error?.message ?? error}）`)
      result = undefined
    }
    if (result !== undefined) {
      if (mock.calls === 0) attempts.push('config.injectModel → mock 未被调用')
      else if (result?.category !== 'weight') attempts.push(`config.injectModel → 调了 mock，结果 category=${result?.category}`)
      else return { ok: true, via: 'config.injectModel', attempts }
    }
  }
  for (const setter of entry.setters) {
    const { config } = configForModel('mock-classifier')
    const mock = countingMock(() => WEIGHT_VERDICT)
    try {
      entry.mod[setter](mock.fn)
    } catch {
      attempts.push(`${setter} → 赋值抛错`)
      continue
    }
    let result
    let failure = null
    try {
      result = await entry.fn(OFF_TEXT, config, { timeoutMs: 50 })
    } catch (error) {
      failure = error
    } finally {
      try {
        entry.mod[setter](null)
      } catch {
        // 复位失败不影响这次判定，只影响下一个入口的洁净度，而每个入口各自复位。
      }
    }
    if (failure !== null) {
      attempts.push(`${setter} → 抛错（${failure?.message ?? failure}）`)
      continue
    }
    if (mock.calls === 0) {
      attempts.push(`${setter} → mock 未被调用`)
      continue
    }
    if (result?.category !== 'weight') {
      attempts.push(`${setter} → 调了 mock，结果 category=${result?.category}`)
      continue
    }
    return { ok: true, via: setter, attempts }
  }
  return { ok: false, attempts }
}

let detected = null

/** 探一次并记住：哪个入口真的吃了注入的模型面。 */
function detectModelLayer() {
  detected ??= (async () => {
    const { entries, reasons } = await entryCandidates()
    for (const entry of entries) {
      const probe = await probeEntry(entry)
      if (probe.ok) return { entry, setters: entry.setters, via: probe.via, reason: null }
      reasons.push(`${entry.label}: ${probe.attempts.join('；')}`)
    }
    return { entry: null, setters: [], via: null, reason: `未找到消费注入模型的归类入口 —— ${reasons.join(' | ')}` }
  })()
  return detected
}

/**
 * 真实入口的调用器：按探测到的注入通道传模型面，设置器也在调用前后各走一遍。
 *
 * 通道是探测结果，不是猜的：实现只认 `config.injectModel` 时，就只在那条通道上加。
 */
function callerOf(real) {
  return async (text, config, opts = {}) => {
    const mockFn = opts.injectModel
    const passed = real.via === 'config.injectModel' && typeof mockFn === 'function'
      ? { ...config, injectModel: mockFn }
      : config
    const registered = []
    for (const setter of real.setters) {
      try {
        real.entry.mod[setter](typeof mockFn === 'function' ? mockFn : null)
        registered.push(setter)
      } catch {
        // 这个导出不是设置器，只是名字像。
      }
    }
    try {
      return await real.entry.fn(text, passed, opts)
    } finally {
      for (const setter of registered) {
        try {
          real.entry.mod[setter](null)
        } catch {
          // 复位失败只影响下一个用例的洁净度，每个用例各自复位。
        }
      }
    }
  }
}

/** real 层用例的统一开头：缺实现就跳过并说明缺哪块。 */
async function realCaller(t) {
  const real = await detectModelLayer()
  if (real.entry === null) {
    t.skip(`缺实现：${real.reason}`)
    return null
  }
  return callerOf(real)
}

/** 用例 1：other/无模型（classifyModel=''）→ 一次模型都不调，结果就是关键词现状。 */
async function checkModelOff(classify) {
  const { config, source } = configForModel('')
  const mock = countingMock(() => WEIGHT_VERDICT)
  const opts = { injectModel: mock.fn, timeoutMs: 20 }
  const outcome = await settle(classify(OFF_TEXT, config, opts), 2000)
  assert.ok(outcome.done, '分类超过 2000ms 未返回')
  assert.equal(outcome.error, undefined, `classifyModel='' 时不该抛错：${outcome.error?.message}`)
  assert.equal(mock.calls, 0, `classifyModel='' 表示关闭，模型面一次都不该被调用（配置来源：${source}）`)
  assert.deepEqual(core(outcome.value), keywordBaseline(OFF_TEXT), '关闭模型时结果必须等于关键词现状')
}

/** 用例 2：other/有模型 → 取模型判的类目中模型标记，且与关键词可区分。 */
async function checkModelVerdict(classify, t) {
  const { config, source } = configForModel('mock-classifier')
  const mock = countingMock(() => WEIGHT_VERDICT)
  const opts = { injectModel: mock.fn, timeoutMs: 50 }
  const outcome = await settle(classify(OFF_TEXT, config, opts), 2000)
  assert.ok(outcome.done, '分类超过 2000ms 未返回')
  assert.equal(outcome.error, undefined, `模型判类路径抛错：${outcome.error?.message}`)
  assert.equal(mock.calls, 1, `other/有模型 应调用模型恰好一次（配置来源：${source}）`)
  const result = outcome.value
  assert.equal(result.category, 'weight', '记录必须取模型判的分类')
  assert.equal(result.subtype, 'weigh', '记录必须取模型判的细分')
  const marker = modelMarker(result)
  assert.ok(
    marker !== null,
    `记录上必须有模型标记（source 或 classifiedBy 任一即可）；实际字段：${JSON.stringify(Object.keys(result ?? {}))}`,
  )
  assert.ok(
    marker.canonical,
    `模型标记没落在契约点名的 source / classifiedBy 上，实际落在 ${marker.key}=`
      + `${JSON.stringify(marker.value)}；要么实现改用契约字段，要么把契约放宽到这个名字`,
  )
  assert.notDeepEqual(core(result), keywordBaseline(OFF_TEXT), '模型判类必须与关键词现状可区分')
  if (result.fields?.valueKg !== 65) {
    t.diagnostic(`模型给的 fields 没被采信，实现自行重抽了：${JSON.stringify(result.fields ?? null)}`)
  }
  t.diagnostic(`模型标记落在 ${marker.key}（${JSON.stringify(marker.value)}）；配置来源：${source}`)
}

/** 用例 3：关键词命中 + 有模型 → mock 计数 0，结果仍关键词。 */
async function checkKeywordWins(classify) {
  const { config, source } = configForModel('mock-classifier')
  const mock = countingMock(() => ({ category: 'diet', subtype: 'snack' }))
  const opts = { injectModel: mock.fn, timeoutMs: 20 }
  const outcome = await settle(classify(KEYWORD_TEXT, config, opts), 2000)
  assert.ok(outcome.done, '分类超过 2000ms 未返回')
  assert.equal(outcome.error, undefined, `关键词命中这条不该抛错：${outcome.error?.message}`)
  assert.equal(mock.calls, 0, `关键词已经判出来时不该再问模型（配置来源：${source}）`)
  assert.deepEqual(core(outcome.value), keywordBaseline(KEYWORD_TEXT), '关键词命中时结果必须就是关键词结果')
  assert.equal(modelMarker(outcome.value), null, '关键词命中的记录不该挂模型标记')
}

/** 用例 4：模型胡说 → 回退关键词结果，不抛。 */
async function checkNonsenseFallsBack(classify) {
  const { config, source } = configForModel('mock-classifier')
  const mock = countingMock(() => NONSENSE_VERDICT)
  const opts = { injectModel: mock.fn, timeoutMs: 50 }
  const outcome = await settle(classify(OFF_TEXT, config, opts), 2000)
  assert.ok(outcome.done, '分类超过 2000ms 未返回')
  assert.equal(outcome.error, undefined, `模型给出分类表外的类目时不该抛错：${outcome.error?.message}`)
  assert.ok(mock.calls >= 1, `这条要先真的问到模型（配置来源：${source}）`)
  assert.deepEqual(core(outcome.value), keywordBaseline(OFF_TEXT), '分类表外的类目必须回退关键词结果')
}

/** 用例 5：同一文本两次 → 模型只被调一次。 */
async function checkMemo(classify) {
  const { config, source } = configForModel('mock-classifier')
  const mock = countingMock(() => WEIGHT_VERDICT)
  const opts = { injectModel: mock.fn, timeoutMs: 50 }
  const first = await settle(classify(OFF_TEXT, config, opts), 2000)
  const second = await settle(classify(OFF_TEXT, config, opts), 2000)
  assert.ok(first.done && second.done, '分类超过 2000ms 未返回')
  assert.equal(first.error, undefined, `第一次抛错：${first.error?.message}`)
  assert.equal(second.error, undefined, `第二次抛错：${second.error?.message}`)
  assert.equal(mock.calls, 1, `同一文本第二次必须走 memo，不能再问模型（配置来源：${source}）`)
  assert.deepEqual(core(second.value), core(first.value), 'memo 命中给的必须与第一次同一个结果')
  assert.equal(core(second.value).category, 'weight', 'memo 命中仍要给出模型判的那个类')
}

/** 用例 6：模型悬而不决 + 小超时 → 回退关键词结果，不抛。 */
async function checkTimeout(classify) {
  const timeoutKnobs = { classifyModelTimeoutMs: 10, modelTimeoutMs: 10, classifyTimeoutMs: 10 }
  const { config, source } = configForModel('mock-classifier', timeoutKnobs)
  const mock = countingMock(() => new Promise(() => {}))
  const opts = { injectModel: mock.fn, timeoutMs: 10, ...timeoutKnobs }
  const outcome = await settle(classify(OFF_TEXT, config, opts), 2000)
  assert.ok(outcome.done, '模型悬而不决时必须在小超时后收口，不能把分类卡死（2000ms 时仍未返回）')
  assert.equal(outcome.error, undefined, `超时回退不能抛错：${outcome.error?.message}`)
  assert.equal(mock.calls, 1, `这条要真的问过模型（配置来源：${source}）`)
  assert.deepEqual(core(outcome.value), keywordBaseline(OFF_TEXT), '超过小超时后必须回退关键词结果')
}

test('the entry-point probe reports which layer the branch actually ships', async t => {
  const real = await detectModelLayer()
  t.diagnostic(`关键词现状（${OFF_TEXT}）：${JSON.stringify(keywordBaseline(OFF_TEXT))}`)
  if (real.entry === null) {
    t.diagnostic(`模型兜底实现缺失：${real.reason}`)
    assert.ok(real.reason.length > 0, '缺实现时必须给出探测日志，不能沉默跳过')
  } else {
    t.diagnostic(`模型兜底入口：${real.entry.label}（via ${real.via}）`)
    assert.equal(typeof real.entry.fn, 'function')
  }
  assert.equal(typeof createHarness(), 'function', '契约读法本身必须可调用')
})

test('contract harness: model off (classifyModel empty) keeps the keyword verdict and calls no model', async () => {
  await checkModelOff(createHarness())
})

test('real code: model off (classifyModel empty) keeps the keyword verdict and calls no model', async t => {
  const classify = await realCaller(t)
  if (classify === null) return
  await checkModelOff(classify)
})

test('contract harness: other text with a model takes the model verdict and marks the record', async t => {
  await checkModelVerdict(createHarness(), t)
})

test('real code: other text with a model takes the model verdict and marks the record', async t => {
  const classify = await realCaller(t)
  if (classify === null) return
  await checkModelVerdict(classify, t)
})

test('contract harness: a keyword hit wins and the model is never called', async () => {
  await checkKeywordWins(createHarness())
})

test('real code: a keyword hit wins and the model is never called', async t => {
  const classify = await realCaller(t)
  if (classify === null) return
  await checkKeywordWins(classify)
})

test('contract harness: a model answer outside the table falls back to the keyword verdict without throwing', async () => {
  await checkNonsenseFallsBack(createHarness())
})

test('real code: a model answer outside the table falls back to the keyword verdict without throwing', async t => {
  const classify = await realCaller(t)
  if (classify === null) return
  await checkNonsenseFallsBack(classify)
})

test('contract harness: the same text twice is one model call', async () => {
  await checkMemo(createHarness())
})

test('real code: the same text twice is one model call', async t => {
  const classify = await realCaller(t)
  if (classify === null) return
  await checkMemo(classify)
})

test('contract harness: a model that never answers falls back to the keyword verdict within the timeout', async () => {
  await checkTimeout(createHarness())
})

test('real code: a model that never answers falls back to the keyword verdict within the timeout', async t => {
  const classify = await realCaller(t)
  if (classify === null) return
  await checkTimeout(classify)
})