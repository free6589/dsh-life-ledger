/**
 * `frameworkHash` 的回归：指纹取定序 JSON，不再把口径正文 `String()` 拍平。
 *
 * 旧算法是 `Object.keys().sort().map(k => `${k}=${String(v)}`).join('\n')` 之后
 * FNV-1a。它有两处失真，两处都在这份文件里复现：
 *
 * - 值里的换行抹掉了键与值的边界：`{identity: '甲\nnonPunishment=乙'}` 与
 *   `{identity: '甲', nonPunishment: '乙'}` 拼出同一段文本，于是两份真不一样的口径
 *   算出同一个 8 位 hex。口径正文本来就是多行段落，这不是构造出来的极端。
 * - 嵌套对象按键序进入文本，同一份口径换个构造顺序就漂出另一个指纹。
 *
 * 新算法先定序（对象递归按键排序、数组保序）再由 `JSON.stringify` 序列化：字符串带
 * 引号与转义，键值各有边界，上面两类碰撞都不成立；返回格式仍是 8 位小写 hex。
 *
 * Run with `node --test scripts/hashjson-test.mjs` (or `npm test`).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { resolveConfig } from '../lib/config.js'
import { frameworkHash } from '../lib/memory.js'

const config = resolveConfig({})
const HASH = /^[0-9a-f]{8}$/u

/** 旧算法的 32 位 FNV-1a（逐字复刻 `lib/memory.js` 里的同一个常数）。 */
function legacyFnv1a(text) {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/** 旧算法的文本：键排序、`k=v`、换行连接。 */
function legacyText(framework) {
  return Object.keys(framework ?? {})
    .sort()
    .map(key => `${key}=${String(framework[key])}`)
    .join('\n')
}

/** 旧算法算出的指纹。 */
function legacyHash(framework) {
  return legacyFnv1a(legacyText(framework))
}

test('a multi-line framework text no longer folds two different frameworks into one hash', () => {
  // 一对真碰撞：左边是一个值里带换行与 `=`，右边是两个键。旧算法把两者拼成同一段文本
  // ——"identity=甲\nnonPunishment=乙"——两种拼法逐字节相同。
  const folded = { identity: '甲\nnonPunishment=乙' }
  const split = { identity: '甲', nonPunishment: '乙' }
  assert.equal(legacyText(folded), legacyText(split), 'the old formula really does produce one text')
  assert.equal(legacyHash(folded), legacyHash(split), 'and therefore one fingerprint for two frameworks')

  assert.notEqual(frameworkHash(folded), frameworkHash(split), 'the JSON fingerprint keeps them apart')
  assert.match(frameworkHash(folded), HASH)
  assert.match(frameworkHash(split), HASH)

  // 同一形状的小例子：值里的换行正好补上另一个键的位置。
  const toyFolded = { a: 'x\ny=z' }
  const toySplit = { a: 'x', y: 'z' }
  assert.equal(legacyHash(toyFolded), legacyHash(toySplit))
  assert.notEqual(frameworkHash(toyFolded), frameworkHash(toySplit))

  // 反方向也成立：值里带 `=` 但不带换行时旧算法本来就分得开，新算法同样不撞。
  assert.notEqual(frameworkHash({ a: 'x=y' }), frameworkHash({ a: 'x', b: 'y' }))
})

test('the fingerprint ignores key order, at the top level and inside nested objects', () => {
  const base = { identity: '甲', nested: { alpha: 1, beta: { gamma: [1, 2], delta: 'z' } }, tail: null }
  const shuffled = { tail: null, nested: { beta: { delta: 'z', gamma: [1, 2] }, alpha: 1 }, identity: '甲' }
  assert.equal(frameworkHash(base), frameworkHash(shuffled), 'insertion order is not part of the fingerprint')

  // 数组是序列，不是集合：顺序改了就是另一份口径。
  assert.notEqual(
    frameworkHash({ a: { b: [1, 2] } }),
    frameworkHash({ a: { b: [2, 1] } }),
    'array order still matters',
  )

  // 真实框架快照换个构造顺序，指纹不变。
  const framework = config.framework
  const reordered = Object.fromEntries(Object.entries(framework).reverse())
  assert.deepEqual(Object.keys(reordered), Object.keys(framework).reverse(), 'the key order really is reversed')
  assert.equal(frameworkHash(reordered), frameworkHash(framework))
})

test('one edited character in the framework moves the fingerprint, still eight hex digits', () => {
  const framework = config.framework
  assert.match(frameworkHash(framework), HASH)
  for (const key of Object.keys(framework)) {
    const edited = { ...framework, [key]: `${framework[key].slice(0, -1)}改` }
    assert.notEqual(frameworkHash(edited), frameworkHash(framework), `editing ${key} must move the hash`)
    assert.match(frameworkHash(edited), HASH)
  }
  // 同一份快照连算两次是同一个值：指纹不能带任何随机成分。
  assert.equal(frameworkHash(framework), frameworkHash({ ...framework }))
})

test('undefined and functions follow JSON semantics instead of leaking into the text', () => {
  // 对象里是"这个键不存在"，数组里是 null：与 `JSON.stringify` 逐字一致。
  assert.equal(frameworkHash({ a: 1, b: undefined }), frameworkHash({ a: 1 }))
  assert.equal(frameworkHash({ a: 1, b: () => 'x' }), frameworkHash({ a: 1 }))
  assert.equal(frameworkHash({ a: [undefined, 1] }), frameworkHash({ a: [null, 1] }))
  // 顶层没有 JSON 表示的值给 null，不抛。
  assert.equal(frameworkHash(undefined), frameworkHash({}))
  assert.equal(frameworkHash(null), frameworkHash({}))
  assert.match(frameworkHash({}), HASH)
  assert.notEqual(frameworkHash({ a: null }), frameworkHash({}), 'an explicit null is a value, not an absent key')
})
