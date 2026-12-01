/**
 * Offline checks for the classification taxonomy: the second-level subtype, the
 * structured fields pulled out of a message, and the `about` rule.
 *
 * Everything here is pure — no Harness, no clock, no model call — so these run
 * in milliseconds and pin the deterministic behavior the ledger promises.
 *
 * Run with `node --test scripts/taxonomy-test.mjs`.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { DEFAULT_FRAMEWORK, resolveConfig } from '../lib/config.js'
import { DEFAULT_PERSONA, PERSONAS } from '../lib/persona.js'
import { classify, classifyRecordText } from '../lib/fold.js'
import {
  FRAMEWORK_VERSION, SUBTYPES,
  aboutOf, categoryFromSubtypes, describe, fieldsOf, subtypeLabel, subtypeOf, subtypesOf,
} from '../lib/taxonomy.js'

const config = resolveConfig({})

/** 主分类 + 细分的实际归类，走的是 fold 用的同一条路径。 */
function classifyTo(text) {
  return classifyRecordText(text, config)
}

test('the framework version is a semver and METHOD.md declares the same one', () => {
  assert.match(FRAMEWORK_VERSION, /^\d+\.\d+\.\d+$/u)
  assert.equal(config.frameworkVersion, FRAMEWORK_VERSION, 'the config default follows the taxonomy')
  const method = readFileSync(new URL('../docs/METHOD.md', import.meta.url), 'utf8')
  const declared = /frameworkVersion:\s*([0-9]+\.[0-9]+\.[0-9]+)/u.exec(method)
  assert.ok(declared, 'METHOD.md must open with the frameworkVersion it documents')
  assert.equal(declared[1], FRAMEWORK_VERSION, 'the document and the code must not drift')
})

test('口径 1.7.0 的版本史条目仍在：抽取指纹、子类推导、自动开', () => {
  // 版本号这一代已经走到 1.7.1，但 v1.7.0 那条记录的东西一条都不许删。
  const method = readFileSync(new URL('../docs/METHOD.md', import.meta.url), 'utf8')
  assert.ok(method.includes('v1.7.0'), 'METHOD.md 的版本史要有 v1.7.0 这一条')

  // 版本史那一条要写清三件事：抽取指纹、子类推导、自动开重试。
  const entry = method.slice(method.indexOf('v1.7.0'))
  const paragraph = entry.slice(0, entry.indexOf('v1.7.1'))
  for (const token of ['extractMode', 'classifyModel', 'subtype', 'autoOn', 'maybeAutoOn', 'command/run']) {
    assert.ok(paragraph.includes(token), `v1.7.0 的版本史要写到${token}`)
  }

  // 归类表末段的映射：早饭/午饭/晚饭/加餐/夜宵 五个枚举都要有落点，夜宵写清并进 snack。
  for (const row of [
    '| 早饭 | `breakfast` | 早饭 |',
    '| 午饭 | `lunch` | 午饭 |',
    '| 晚饭 | `dinner` | 晚饭 |',
    '| 加餐 | `snack` | 加餐零食 |',
    '| 夜宵 | `snack` | 加餐零食（**并进 snack，不另开 `night`**） |',
  ]) {
    assert.ok(method.includes(row), `METHOD.md 的 mealType 映射表要有这一行：${row}`)
  }
  assert.ok(method.includes('deriveSubtype'), 'METHOD.md 要点名推导函数')

  // 映射落到的四个餐次格确实在 diet 细分表里（推导不许造出表外的 id）。
  const diet = SUBTYPES.find(entryItem => entryItem.id === 'diet')
  for (const id of ['breakfast', 'lunch', 'dinner', 'snack']) {
    assert.ok(diet.subtypes.some(item => item.id === id), `diet 细分表要有 ${id} 这一格`)
  }
})

test('口径 1.7.1：头部、版本史与判定口径变更说明同步', () => {
  // 这一代改的是判定口径的两处默认与容忍度：抽取超时默认 10 秒、fallback 可缺省。
  assert.equal(FRAMEWORK_VERSION, '1.7.1', 'FRAMEWORK_VERSION 就是 1.7.1')
  const method = readFileSync(new URL('../docs/METHOD.md', import.meta.url), 'utf8')
  const declared = /frameworkVersion:\s*([0-9]+\.[0-9]+\.[0-9]+)/u.exec(method)
  assert.equal(declared[1], '1.7.1', 'METHOD.md 头部要跟着走')
  assert.ok(method.includes('v1.7.1'), 'METHOD.md 的版本史要有 v1.7.1 这一条')

  // 版本史那一条要写清：改了哪两处、以及它属于判定口径变更（不是措辞修订）。
  const entry = method.slice(method.indexOf('v1.7.1'))
  const paragraph = entry.slice(0, entry.indexOf('2. bump 版本'))
  for (const token of ['extractTimeoutMs', '10000', 'validateExtraction', 'fallback', '判定口径变更']) {
    assert.ok(paragraph.includes(token), `v1.7.1 的版本史要写到${token}`)
  }
})

test('every subtype the code can emit is documented in METHOD.md', () => {
  const method = readFileSync(new URL('../docs/METHOD.md', import.meta.url), 'utf8')
  for (const entry of SUBTYPES) {
    for (const subtype of entry.subtypes) {
      assert.ok(
        method.includes(`\`${subtype.id}\``),
        `docs/METHOD.md must document subtype ${entry.id}/${subtype.id}`,
      )
    }
  }
})

test('every declared category has a fallback subtype and a general one', () => {
  const ids = SUBTYPES.map(entry => entry.id)
  assert.deepEqual(ids, config.categories.map(rule => rule.id).filter(id => id !== 'other').concat('other').sort(
    (left, right) => ids.indexOf(left) - ids.indexOf(right),
  ))
  for (const entry of SUBTYPES) {
    const subtypes = subtypesOf(entry.id)
    assert.ok(subtypes.includes(entry.fallback), `${entry.id} must declare its fallback subtype`)
    assert.equal(new Set(subtypes).size, subtypes.length, `${entry.id} declares each subtype once`)
    assert.ok(subtypes.length >= 2, `${entry.id} keeps at least a fallback`)
  }
  // 十个主分类、四十多个细分：归类越细越好，但不许有两个同 id 的细分。
  const all = SUBTYPES.flatMap(entry => entry.subtypes.map(item => item.id))
  assert.ok(all.length >= 40, `expected a fine-grained table, got ${all.length}`)
})

test('subtypes split the winning category, ties keep the earlier declaration', () => {
  assert.equal(subtypeOf('weight', '今早称了体重 64.8kg'), 'weigh')
  assert.equal(subtypeOf('weight', '比上周掉了 0.4kg'), 'trend')
  assert.equal(subtypeOf('weight', '离目标 65 还差 0.2'), 'target')
  assert.equal(subtypeOf('diet', '早饭吃了两个鸡蛋'), 'breakfast')
  assert.equal(subtypeOf('diet', '午饭后喝了 500ml 水'), 'lunch')
  assert.equal(subtypeOf('diet', '加餐吃了一包坚果'), 'snack')
  assert.equal(subtypeOf('diet', '饮水 800ml'), 'water')
  assert.equal(subtypeOf('diet', '补了 600 大卡'), 'calories')
  assert.equal(subtypeOf('work', '下班打卡了'), 'attendance')
  assert.equal(subtypeOf('work', '今天加班两小时'), 'overtime')
  assert.equal(subtypeOf('work', '开了一下午会议'), 'meeting')
  assert.equal(subtypeOf('sleep', '午休了二十分钟'), 'nap')
  assert.equal(subtypeOf('sleep', '又熬夜到两点'), 'late')
  assert.equal(subtypeOf('body', '想排尿'), 'urine')
  assert.equal(subtypeOf('body', '有点滴沥'), 'dribble')
  assert.equal(subtypeOf('body', '发烧了，去看了医生'), 'illness', 'a symptom beats the follow-up action')
  assert.equal(subtypeOf('body', '去医院挂号'), 'visit')
  assert.equal(subtypeOf('clean', '刷牙了'), 'brush')
  assert.equal(subtypeOf('release', '装置还是锁着'), 'device')
  assert.equal(subtypeOf('release', '张力快撑不住了'), 'tension')
  assert.equal(subtypeOf('violation', '做了几组凯格尔'), 'kegel')
  assert.equal(subtypeOf('violation', '我隐瞒了昨天的事'), 'conceal')
  assert.equal(subtypeOf('accounting', '恢复条件写清楚了吗'), 'recover')
  assert.equal(subtypeOf('accounting', '这次清算怎么算'), 'settle')
  assert.equal(subtypeOf('other', '明天打算怎么安排'), 'plan')
  assert.equal(subtypeOf('other', '这条规则的口径要改'), 'meta')
  assert.equal(subtypeOf('weight', '没什么可说的'), 'general', 'no hit falls back')
  assert.equal(subtypeOf('nope', 'x'), 'general', 'an unknown category falls back safely')
})

test('subtype labels are human-readable and stable', () => {
  assert.equal(subtypeLabel('weight', 'weigh'), '称重数值')
  assert.equal(subtypeLabel('violation', 'confess'), '坦白')
  assert.equal(subtypeLabel('weight', 'nope'), 'nope')
  assert.equal(subtypeLabel('nope', 'weigh'), 'weigh')
})

test('weight fields: value, delta, clock, phase, bmi, target', () => {
  assert.deepEqual(fieldsOf('weight', '今早称了体重 64.8kg'), {
    valueKg: 64.8,
    phase: 'morning',
  })
  const delta = fieldsOf('weight', '今早称了体重 64.8kg，比昨天掉了 0.2')
  assert.equal(delta.valueKg, 64.8)
  assert.equal(delta.deltaKg, -0.2)
  assert.equal(fieldsOf('weight', '这周重了 0.5kg').deltaKg, 0.5)
  assert.equal(fieldsOf('weight', '-0.3kg').deltaKg, -0.3)
  assert.equal(fieldsOf('weight', '07:10 称重 64.2').measureTime, '07:10')
  assert.equal(fieldsOf('weight', 'bmi 22.5，体重 64.8').bmi, 22.5)
  assert.equal(fieldsOf('weight', '目标 65kg，还差 0.2').targetKg, 65)
  assert.deepEqual(fieldsOf('weight', '就那样'), {}, 'nothing extracted, nothing invented')
})

test('diet fields: meal, items, amount, water, calories, clock', () => {
  const lunch = fieldsOf('diet', '午饭吃了两碗面')
  assert.equal(lunch.mealType, 'lunch')
  assert.equal(lunch.items, '两碗面')
  const water = fieldsOf('diet', '饮水 800ml')
  assert.equal(water.waterMl, 800)
  assert.equal(water.mealType, 'water')
  assert.equal(fieldsOf('diet', '中午喝了 300ml 牛奶').amount, '300ml')
  assert.equal(fieldsOf('diet', '晚饭热量 720 大卡').calories, 720)
  assert.equal(fieldsOf('diet', '晚上偷吃了违禁的甜食').mealType, 'forbidden')
  assert.equal(fieldsOf('diet', '12:30 吃了半碗饭').time, '12:30')
})

test('work fields: dials, connects, deals, ranking, shift, overtime', () => {
  const report = fieldsOf('work', '今天拨打量 42，接通 11，成交 2，排名第 3')
  assert.equal(report.dials, 42)
  assert.equal(report.connects, 11)
  assert.equal(report.deals, 2)
  assert.equal(report.ranking, 3)
  assert.deepEqual(fieldsOf('work', '9:05 上班，又迟到了').shift, { kind: 'late', time: '09:05' })
  assert.equal(fieldsOf('work', '18:30 下班打卡').shift.kind, 'clock-out')
  assert.equal(fieldsOf('work', '加班 2 个小时').overtimeHours, 2)
  assert.equal(fieldsOf('work', '加班了').overtime, true)
  assert.equal(fieldsOf('work', '通勤路上').commute, 'yes')
})

test('sleep fields: bed, wake, duration (derived or explicit), quality', () => {
  const night = fieldsOf('sleep', '昨晚 23:40 才入睡，早上 6:20 起床')
  assert.equal(night.bedTime, '23:40')
  assert.equal(night.wakeTime, '06:20')
  assert.equal(night.durationMin, 400, 'bed and wake derive the duration')
  assert.equal(fieldsOf('sleep', '昨晚睡了七个小时').durationMin, 420, 'Chinese numerals are read')
  assert.equal(fieldsOf('sleep', '只睡了 45 分钟').durationMin, 45)
  assert.equal(fieldsOf('sleep', '翻来覆去，没睡好').quality, 'poor')
  assert.equal(fieldsOf('sleep', '一觉到天亮，睡得好').quality, 'good')
})

test('body fields: symptom, severity, action', () => {
  assert.deepEqual(fieldsOf('body', '想排尿'), { symptom: 'urine', severity: 'medium' })
  const diarrhea = fieldsOf('body', '有点腹泻，去看医生了')
  assert.equal(diarrhea.symptom, 'illness')
  assert.equal(diarrhea.severity, 'low')
  assert.equal(diarrhea.action, 'visit')
  const severe = fieldsOf('body', '剧痛，止不住')
  assert.equal(severe.severity, 'high')
  assert.equal(fieldsOf('body', '肚子痛，请示一下能不能上厕所').action, 'ask')
})

test('clean fields: item and pass/fail', () => {
  assert.deepEqual(fieldsOf('clean', '刷牙了'), { item: 'brush', result: 'pass' })
  assert.equal(fieldsOf('clean', '忘了刷牙').result, 'fail')
  assert.equal(fieldsOf('clean', '洗过澡了').item, 'shower')
  assert.equal(fieldsOf('clean', '刮胡剃了').item, 'shave')
})

test('release fields: hold days, event, approver, device, tension, limit', () => {
  const hold = fieldsOf('release', '扣住第 5 天，张力 8')
  assert.equal(hold.holdDays, 5)
  assert.equal(hold.tension, 8)
  assert.equal(hold.eventType, 'hold')
  const third = fieldsOf('release', '扣住第三天')
  assert.equal(third.holdDays, 3, 'Chinese numerals are read')
  const approved = fieldsOf('release', '放行了，你批准的')
  assert.equal(approved.eventType, 'approved')
  assert.equal(approved.approvedBy, 'dom')
  assert.equal(fieldsOf('release', '我自己偷偷放了').approvedBy, 'self')
  assert.equal(fieldsOf('release', '装置还锁着').device, true)
  assert.equal(fieldsOf('release', '上限 7 天').limitDays, 7)
  assert.equal(fieldsOf('release', '张力很高，憋得难受').tension, 'high')
})

test('violation fields: type, confess vs caught, handling', () => {
  const touched = fieldsOf('violation', '坦白：我摸了下面，还抖腿了')
  assert.equal(touched.violationType, 'touch')
  assert.equal(touched.confessVsCaught, 'confess')
  const concealed = fieldsOf('violation', '隐瞒不报，被查出来了')
  assert.equal(concealed.violationType, 'conceal')
  assert.equal(concealed.confessVsCaught, 'caught')
  assert.equal(fieldsOf('violation', '隐瞒，罚扣分延长扣住').handling, 'penalty')
  assert.equal(fieldsOf('violation', '坦白后减免三天').handling, 'relief')
  assert.equal(fieldsOf('violation', '做了三次凯格尔').times, 3)
  assert.equal(fieldsOf('violation', '跷二郎腿夹腿').violationType, 'cross')
})

test('accounting fields: delta with sign, balance, reason, expiry', () => {
  const penalty = fieldsOf('accounting', '扣 2 分，因为迟到')
  assert.equal(penalty.delta, -2)
  assert.equal(penalty.reason, '迟到')
  assert.equal(fieldsOf('accounting', '加 3 分，余额 7').delta, 3)
  assert.equal(fieldsOf('accounting', '余额 7').balance, 7)
  assert.equal(fieldsOf('accounting', '三天内恢复').expiry, 3)
  assert.equal(fieldsOf('accounting', '-1 分').delta, -1)
})

test('a negative balance stays a balance instead of becoming a new deduction', () => {
  // 回归：'表现分余额 -2 分' 里的 -2 曾因为 looseNumber 不认符号而落进兜底的带符号分值，
  // 同一句话既没记上余额、又记了一笔扣分，画像于是每说一次再扣一次。
  const balance = fieldsOf('accounting', '表现分余额 -2 分')
  assert.equal(balance.balance, -2)
  assert.equal(balance.delta, undefined, 'the sign belongs to the balance, not to a new delta')

  const remaining = fieldsOf('accounting', '记账：剩余 -3 分')
  assert.equal(remaining.balance, -3)
  assert.equal(remaining.delta, undefined)

  // 没有余额词的裸符号仍然是这笔的分值变化。
  const bare = fieldsOf('accounting', '记账 -5 分')
  assert.equal(bare.delta, -5)
  assert.equal(bare.balance, undefined)

  // 一句里既有新扣分又有余额：两个各归各位。
  const both = fieldsOf('accounting', '扣 2 分，余额 -3 分')
  assert.equal(both.delta, -2)
  assert.equal(both.balance, -3)

  // 加号与中文数字沿用同一口径。
  assert.equal(fieldsOf('accounting', '余额 +4').balance, 4)
  // 区间连接符不是符号位：'3-5 分' 不是一笔 -5。
  assert.equal(fieldsOf('accounting', '记账 3-5 分').delta, undefined)
})

test('about: sub markers win, dom only without them, else unknown', () => {
  assert.equal(aboutOf('它今天摸了下面'), 'sub')
  assert.equal(aboutOf('体重 64.8kg'), 'sub')
  assert.equal(aboutOf('我要求延长三天'), 'dom', 'no sub reference, so the decider speaks')
  assert.equal(aboutOf('我决定罚它'), 'sub', 'a sub reference still wins')
  assert.equal(aboutOf('给你加任务'), 'dom')
  assert.equal(aboutOf('今天天气不错'), 'unknown')
  assert.equal(aboutOf(''), 'unknown')
})

test('the full classification composes category, subtype, about and fields', () => {
  const weight = classifyTo('今早称了体重 64.8kg，比昨天掉了 0.2')
  assert.deepEqual(
    { category: weight.category, subtype: weight.subtype, about: weight.about },
    { category: 'weight', subtype: 'weigh', about: 'sub' },
  )
  assert.equal(weight.fields.valueKg, 64.8)

  const violation = classifyTo('它今天摸了下面，还做了几次凯格尔')
  assert.equal(violation.category, 'violation')
  assert.equal(violation.subtype, 'touch')
  assert.equal(violation.fields.violationType, 'touch')

  const release = classifyTo('扣住第 5 天，张力很高')
  assert.equal(release.category, 'release')
  assert.equal(release.subtype, 'hold')
  assert.equal(release.fields.holdDays, 5)
})

test('a message with no top-level keyword is rescued by the subtype table', () => {
  // 一级关键词一个字都不命中，二级关键词能认出来，就不要落进 other。
  assert.equal(classify('提肛练习三组', config.categories).category, 'other', 'the configured rule table misses it')
  assert.equal(categoryFromSubtypes('提肛练习三组'), 'violation')
  assert.equal(classifyTo('提肛练习三组').category, 'violation')
  assert.equal(classifyTo('提肛练习三组').subtype, 'kegel')
  assert.deepEqual(describe({ category: 'violation' }, '提肛练习三组').subtype, 'kegel')

  assert.equal(categoryFromSubtypes('今天没什么特别的'), null, 'plain chatter stays unclassified')
  assert.equal(classifyTo('今天没什么特别的').category, 'other')
  assert.equal(classifyTo('今天没什么特别的').subtype, 'unrelated')
})

test('extraction never throws and always returns an object', () => {
  const samples = ['', '   ', '🎉', '123', '?？', '一' .repeat(500), '体重体重体重']
  for (const entry of SUBTYPES) {
    for (const sample of samples) {
      const fields = fieldsOf(entry.id, sample)
      assert.equal(typeof fields, 'object')
      assert.ok(fields !== null && !Array.isArray(fields))
      for (const [key, value] of Object.entries(fields)) {
        const json = JSON.stringify(value)
        assert.equal(typeof json, 'string', `${entry.id}.${key} must be JSON-serializable`)
      }
    }
  }
  assert.deepEqual(fieldsOf('nope', '体重 64.8kg'), {})
})

test('an ASCII keyword inside a longer word is not a hit', () => {
  // 回归：`control-ledger` 的 `ledger` 里含 `edge`，一条代码侦察结论因此被记成
  // release/edged，画像把讨论当成了一次真实的边缘事件。
  assert.equal(subtypeOf('release', 'control-ledger 是 per-session 开关'), 'general')
  assert.equal(fieldsOf('release', '读 lib/fold.js 里的 control-ledger 常量').eventType, undefined)
  assert.equal(subtypeOf('release', 'knowledge 库里没有这条'), 'general')
  // `ml` 不再从 `html` 里命中，但数字边界照旧：`800ml` 还是饮水。
  assert.equal(subtypeOf('diet', 'html 渲染'), 'general')
  assert.equal(subtypeOf('diet', '饮水 800ml'), 'water')
})

test('the main category matches ASCII keywords on a whole-word boundary too', () => {
  // 回归：一级表里的 `edge` 曾按裸子串命中 `control-ledger`、`knowledge`，`ml`
  // 命中 `html`，于是一条代码侦察结论被记成 release，一条前端笔记被记成 diet。
  // 现在两级用同一把尺（taxonomy 的 keywordHits）：ASCII 关键词两侧不能是字母，
  // 数字仍算边界。
  assert.equal(classify('control-ledger 是 per-session 开关', config.categories).category, 'other')
  assert.equal(classify('knowledge 库里没有这条', config.categories).category, 'other')
  assert.equal(classify('html 渲染', config.categories).category, 'other')
  // 整词照旧命中，数字边界也照旧命中。
  assert.deepEqual(classify('edge 了两次', config.categories).hits, ['edge'])
  assert.equal(classify('edge 了两次', config.categories).category, 'release')
  assert.equal(classify('饮水 800ml', config.categories).category, 'diet')
  assert.equal(classify('今早 64.8kg', config.categories).category, 'weight')
})

test('release edged needs release wording around it', () => {
  assert.equal(subtypeOf('release', '整晚都在卡边'), 'general', 'no release context, so not an edge event')
  assert.equal(fieldsOf('release', '整晚都在卡边').eventType, undefined)
  const text = '张力很高，昨晚卡边，边缘了两次'
  assert.equal(subtypeOf('release', text), 'edged')
  assert.equal(fieldsOf('release', text).eventType, 'edged')
})

test('a bare hunger statement is a diet record, not the trash slot', () => {
  // 复盘：23:40「我好饿」落成 category=other / subtype=unrelated / fields={}，
  // 一整句话被当垃圾桶格丢掉（docs/governess-comms-review.md §一 / §四.1）。
  const diet = SUBTYPES.find(entry => entry.id === 'diet')
  const hungry = diet.subtypes.find(subtype => subtype.id === 'hungry')
  assert.ok(hungry !== undefined, 'diet 组要有饥饿格')
  assert.equal(hungry.label, '饥饿')
  for (const word of ['饿', '饿了', '想吃', '没吃', '馋']) {
    assert.ok(hungry.keywords.includes(word), `饥饿格要认「${word}」这类白话陈述`)
  }
  const method = readFileSync(new URL('../docs/METHOD.md', import.meta.url), 'utf8')
  assert.ok(
    method.includes('| diet（饮食） | `hungry` | 饥饿 | 饿 / 饿了 / 想吃 / 没吃 / 馋 |'),
    'METHOD.md 的 diet 细分表要有同步的一行',
  )

  // 主分类那十类关键词一个都没改：救回这一句的是既有的二级兜底投票。
  assert.equal(classify('我好饿', config.categories).category, 'other', 'the configured rule table still misses it')
  assert.equal(categoryFromSubtypes('我好饿'), 'diet')
  assert.equal(classifyTo('我好饿').category, 'diet')
  assert.equal(classifyTo('我好饿').subtype, 'hungry')

  // 带餐次的否定仍然归餐次格：并列时抢先声明的，饥饿格不抢"早饭没吃"。
  assert.equal(subtypeOf('diet', '早饭没吃'), 'breakfast')
  assert.equal(subtypeOf('diet', '没吃晚饭，馋'), 'hungry')
})

test('generic words no longer steal a release or weight verdict', () => {
  // 复盘（Bug2 三实证）：一句话里的通用词被二级词表当成了域内关键词。
  // -「今天挂电话最多的一类人」里的 `最多` 曾是 release/limit → 上限周期。
  // -「我要疯掉了」里的 `掉了` 曾是 weight/trend → 趋势变化。
  // -「我如果偷偷释放了怎么办」里的 `释放了` 曾是 release/approved → 真实放行。
  assert.equal(subtypeOf('release', '把今天挂你电话最多的那一类人说出三条'), 'general')
  assert.equal(categoryFromSubtypes('把今天挂你电话最多的那一类人说出三条'), null)
  assert.equal(classifyTo('把今天挂你电话最多的那一类人说出三条').category, 'other')
  assert.equal(classifyTo('把今天挂你电话最多的那一类人说出三条').subtype, 'unrelated')

  assert.equal(subtypeOf('weight', '我要疯掉了 还有多久才能解脱啊'), 'general')
  assert.equal(categoryFromSubtypes('我要疯掉了 还有多久才能解脱啊'), null)
  assert.equal(classifyTo('我要疯掉了 还有多久才能解脱啊').category, 'other')
  assert.equal(classifyTo('我要疯掉了 还有多久才能解脱啊').subtype, 'unrelated')

  assert.equal(subtypeOf('release', '我如果偷偷释放了怎么办'), 'general')
  const hypothetical = fieldsOf('release', '我如果偷偷释放了怎么办')
  assert.equal(hypothetical.eventType, undefined, 'a hypothetical is not an actual release')
  assert.equal(hypothetical.approvedBy, undefined, 'no approver on a hypothetical')
  assert.equal(classifyTo('我如果偷偷释放了怎么办').subtype, 'general')
})

test('release limit and weight trend still fire in their own context', () => {
  // 收紧只挡通用词，不挡真语境：上限/最多 + 释放语境仍是 limit。
  assert.equal(subtypeOf('release', '释放最多几次，上限七天'), 'limit')
  assert.equal(subtypeOf('release', '释放上限七天'), 'limit')
  assert.equal(fieldsOf('release', '上限 7 天').limitDays, 7)
  // 掉秤/掉了两斤 + 体重语境仍是 trend；批准释放/可以释放了仍是 approved。
  assert.equal(subtypeOf('weight', '掉了两斤'), 'trend')
  assert.equal(subtypeOf('weight', '昨天掉秤了'), 'trend')
  assert.equal(subtypeOf('weight', '比上周掉了 0.4kg'), 'trend')
  assert.equal(subtypeOf('release', '批准释放'), 'approved')
  assert.equal(subtypeOf('release', '可以释放了'), 'approved')
  assert.equal(fieldsOf('release', '放行了，你批准的').eventType, 'approved')
})

test('release limit: quantifier 最多 combos are limit, bare 最多 is not', () => {
  // v1.6.4 补回带限定语的「最多几次」组合：收紧语境闸门时把「最多」整个删了，
  // 「最多几次 / 最多几天」这类正经的上限周期说法掉进了 general。现在补回 limit，
  // 且免语境闸门（不靠周边释放语境词托底）。
  assert.equal(subtypeOf('release', '最多几次'), 'limit')
  assert.equal(subtypeOf('release', '最多几天'), 'limit')
  assert.equal(subtypeOf('release', '最多多少'), 'limit')
  assert.equal(subtypeOf('release', '最多一个月几次'), 'limit')
  // 「挂你电话最多的那一类人」里的 `最多` 后跟 `的那一类人`，不是带限定语的组合：
  // 仍不判 limit。
  assert.equal(subtypeOf('release', '把今天挂你电话最多的那一类人说出三条'), 'general')
  assert.equal(categoryFromSubtypes('把今天挂你电话最多的那一类人说出三条'), null)
  assert.equal(classifyTo('把今天挂你电话最多的那一类人说出三条').category, 'other')
  assert.equal(classifyTo('把今天挂你电话最多的那一类人说出三条').subtype, 'unrelated')
})

test('the framework carries a sixth supply clause under the declared caliber', () => {
  // v1.6.5 加的是第六段：前五段全是限制条款，没有一条教主人主动供给张力。
  // 口径版本号本身不写死具体值（只验 semver 与 METHOD.md 同步），这里的断言落在
  // 框架形状与三形式上，换口径时跟着正文改。
  // 版本号不写死具体值：口径号由 `FRAMEWORK_VERSION` 唯一定义，METHOD.md 头部与它同步
  // （另有一条断言比对两者）。这里把字面量换成形状 + 同步，改口径时不用抄第二遍版本号。
  assert.match(config.frameworkVersion, /^\d+\.\d+\.\d+$/u, 'the caliber is a semver')
  assert.equal(config.frameworkVersion, FRAMEWORK_VERSION, 'the resolved default is the code constant, not a copy')
  assert.deepEqual(
    Object.keys(DEFAULT_FRAMEWORK),
    ['identity', 'authority', 'release', 'prohibitions', 'nonPunishment', 'supply'],
    'six framework parts, in render order',
  )
  // 默认 persona 是中性秘书：注入框架里不该出现主从预设的供给条款。
  assert.equal(config.persona, DEFAULT_PERSONA, 'the default persona is the neutral one')
  assert.equal(DEFAULT_PERSONA, 'secretary', 'the neutral secretary is the default preset')
  assert.equal(DEFAULT_FRAMEWORK, PERSONAS[DEFAULT_PERSONA].framework, 'the default framework comes from the default persona')
  assert.ok(!DEFAULT_FRAMEWORK.supply.includes('钩子'), 'the neutral preset does not carry the dom supply clause')
  assert.equal(DEFAULT_FRAMEWORK.identity.includes('狗'), false, 'the neutral preset names no pet role')
  // ledger-dom 仍是可选预设：选它时六段与供给三形式一字不少。
  const dom = PERSONAS['ledger-dom']
  assert.equal(dom.id, 'ledger-dom')
  for (const word of ['钩子', '把柄', '悬置']) {
    assert.ok(dom.framework.supply.includes(word), 'ledger-dom supply carries ' + word)
  }
  assert.ok(dom.framework.supply.includes('供给不解释'), 'the clause says supply is not announced')
  const domOpts = { persona: 'ledger-dom' }
  assert.equal(resolveConfig(domOpts).framework.supply, dom.framework.supply, 'selecting the preset switches the injected text')
  assert.equal(
    Object.keys(resolveConfig({ framework: { supply: 'x' } }).framework).length,
    6,
    'a framework row that carries supply resolves',
  )
  assert.throws(
    () => resolveConfig({ framework: { supplyX: 'x' } }),
    /supplyX/u,
    'an unknown sixth-part name is refused',
  )

  const method = readFileSync(new URL('../docs/METHOD.md', import.meta.url), 'utf8')
  assert.ok(method.includes('v1.6.5'), 'METHOD.md keeps a version history entry for the supply clause')
  assert.ok(method.includes('张力是日常供给，不是奖励机制'), 'the body names supply as daily feed, not reward')
  for (const word of ['钩子', '把柄', '悬置']) {
    assert.ok(method.includes(word), `the version history names ${word}`)
  }
})
