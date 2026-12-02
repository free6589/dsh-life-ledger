/**
 * Persona presets: the default is the neutral secretary, `ledger-dom` is opt-in.
 *
 * The point of these assertions is that the demotion is real — not a comment —
 * and that switching is a config value rather than a code edit.
 *
 * Run with `node --test tests/persona.test.mjs`.
 */

import assert from 'node:assert/strict'
import{  test } from 'node:test'

import{  DEFAULT_FRAMEWORK, resolveConfig } from '../lib/config.js'
import{  DEFAULT_PERSONA, PERSONAS, PERSONA_IDS, resolvePersona, termsOf } from '../lib/persona.js'
import{  deriveProfile, profileLines } from '../lib/profile.js'
import{  renderSection } from '../lib/section.js'

const FRAMEWORK_PARTS = ['identity', 'authority', 'release', 'prohibitions', 'nonPunishment', 'supply']

test('the default persona is the neutral secretary', () => {
  assert.equal(DEFAULT_PERSONA, 'secretary')
  assert.equal(PERSONA_IDS[0], 'secretary', 'declaration order makes the first preset the default')
  const config = resolveConfig()
  assert.equal(config.persona, 'secretary')
  assert.deepEqual(Object.keys(config.framework), FRAMEWORK_PARTS)
  assert.equal(config.framework.identity, PERSONAS.secretary.framework.identity)
  assert.equal(DEFAULT_FRAMEWORK, PERSONAS.secretary.framework, 'the config default is the preset, not a copy')
})

test('the neutral preset names no pet or master role', () => {
  const framework = PERSONAS.secretary.framework
  for (const word of ['狗', '主人', '归属']) {
    for (const part of FRAMEWORK_PARTS) {
      assert.equal(
        framework[part].includes(word),
        false,
        'secretary.' + part + ' must not carry ' + word,
      )
    }
  }
})

test('ledger-dom is a selectable preset with the original six parts', () => {
  const opts ={  persona: 'ledger-dom' }
  const config = resolveConfig(opts)
  assert.equal(config.persona, 'ledger-dom')
  assert.equal(config.framework.identity, PERSONAS['ledger-dom'].framework.identity)
  for (const word of ['钩子', '把柄', '悬置']) {
    assert.ok(config.framework.supply.includes(word), 'the dom preset keeps its supply clause')
  }
  // 切 persona 不碰数据模型：分类表与画像字段都照旧。
  const base = resolveConfig()
  assert.deepEqual(config.categories, base.categories)
  assert.equal(config.releaseLimit.maxReleases, base.releaseLimit.maxReleases)
})

test('an unknown persona is refused before it can blank the section', () => {
  const opts ={  persona: 'no-such-persona' }
  assert.throws(() => resolveConfig(opts), /persona must be one of/u)
})

test('an explicit framework still wins over the preset', () => {
  const opts ={  persona: 'ledger-dom', framework:{  identity: 'CUSTOM' } }
  const config = resolveConfig(opts)
  assert.equal(config.framework.identity, 'CUSTOM')
  assert.equal(
    config.framework.authority,
    PERSONAS['ledger-dom'].framework.authority,
    'the parts not overridden come from the selected preset',
  )
})

test('the section follows the persona: heading, labels and quota wording', () => {
  const state ={  active: true, records: [] }
  const neutral = renderSection(resolveConfig(), state)
  assert.match(neutral, /^## 生活台账（本会话已开启）/u)
  assert.match(neutral, /^身份：/mu)
  assert.match(neutral, /^职责：/mu)
  assert.match(neutral, /^配额逻辑：/mu)
  assert.match(neutral, /配额上限 4 次 \/ 30 天/u)
  assert.doesNotMatch(neutral, /狗是归属主人/u)
  assert.doesNotMatch(neutral, /释放权逻辑：/u)

  const domOpts ={  persona: 'ledger-dom' }
  const dom = renderSection(resolveConfig(domOpts), state)
  assert.match(dom, /^## 归属台账（本会话已开启）/u)
  assert.match(dom, /^三权交出：/mu)
  assert.match(dom, /^释放权逻辑：/mu)
  assert.match(dom, /释放上限 4 次 \/ 30 天/u)
  assert.match(dom, /狗是归属主人/u)
})

test('the profile line uses the persona words for the quota state', () => {
  const empty = deriveProfile([], resolveConfig())
  const neutral = profileLines(empty).join('\n')
  assert.match(neutral, /^- 配额：无配额记录 · 配额上限 30 天/mu)

  const dom = profileLines(empty,{  terms: termsOf('ledger-dom') }).join('\n')
  assert.match(dom, /^- 释放：无释放记录 · 释放上限 30 天/mu)
})

test('a persona preset resolves to itself and unknown ids fall back', () => {
  assert.equal(resolvePersona('ledger-dom').id, 'ledger-dom')
  assert.equal(resolvePersona('nope').id, DEFAULT_PERSONA)
  assert.equal(resolvePersona(undefined).id, DEFAULT_PERSONA)
})

test('注入段：认知块与行动块接在快照之后、纪律行之前', () => {
  const live = resolveConfig()
  const state = { active: true, records: [], dropped: 0 }
  const base = renderSection(live, state, '/x/docs/METHOD.md', {})

  // 没传就是没有：旧调用方不受影响。
  assert.equal(base.includes('## 认知'), false)
  assert.equal(base.includes('## 待办行动'), false)

  const withBlocks = renderSection(live, state, '/x/docs/METHOD.md', {
    cognitionBlock: '## 认知（推断，不是事实；可以纠正）\n- [推断] 体重在降',
    actionBlock: '## 待办行动（AI 建议，不是已执行）\n- [L1] 该休息了',
  })
  const cogAt = withBlocks.indexOf('## 认知（推断，不是事实；可以纠正）')
  const actAt = withBlocks.indexOf('## 待办行动（AI 建议，不是已执行）')
  const discAt = withBlocks.indexOf('事实纪律：')
  assert.ok(cogAt > 0, '认知块要在')
  assert.ok(actAt > cogAt, '行动块在认知块之后')
  assert.ok(discAt > actAt, '纪律行仍是整段最末')

  // 空串不进（省略，不留空行）。
  const empty = renderSection(live, state, '/x/docs/METHOD.md', { cognitionBlock: '', actionBlock: '' })
  assert.equal(empty, base, '空块等于没传')
})
