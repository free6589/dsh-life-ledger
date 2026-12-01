/**
 * Duplicate-title guard for the test suites.
 *
 * R8-1 was a merge where one `test(...)` opening line appeared twice. The stray opener had
 * no body of its own, so Node registered it as a suite and the fifteen cases after it became
 * its children: every assertion still ran, every one still passed, and the printed total
 * looked plausible. The only trace of the damage was two registrations wearing one title.
 * A count cannot catch that, and neither can a green run — so this suite reads the suite
 * files as text and refuses it outright.
 *
 * Two shapes are refused inside one file:
 *
 * - two registrations with the same title (the R8-1 shape);
 * - a registration that does not start at the left margin — an indented `test(` is one that
 *   another test's body swallowed, which is the same bug seen from the other side.
 *
 * The list of suites comes from `package.json`'s `test` script, so a new suite is covered the
 * day it is added instead of the day someone remembers to add it here. This file skips itself:
 * the fixtures below are `test(...)` text on purpose.
 *
 * Run with `node --test tests/test-titles.test.mjs`.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = dirname(HERE)

/** This file's own name: its fixtures must not be scanned as a suite. */
const SELF = 'test-titles.test.mjs'

/**
 * The suite files `npm test` runs, read from `package.json` itself.
 *
 * @returns {string[]} paths relative to the repository root.
 */
function suiteFiles() {
  const manifest = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'))
  const command = String(manifest.scripts?.test ?? '')
  const files = [...command.matchAll(/(?:^|\s)(tests\/[\w.-]+\.mjs)/gu)].map(match => match[1])
  assert.ok(files.length > 0, `package.json 的 test 脚本里没列出任何用例文件："${command}"`)
  return files
}

/** 1-based line number of an offset in a source text. */
function lineOf(source, index) {
  let line = 1
  for (let step = 0; step < index; step += 1) if (source[step] === '\n') line += 1
  return line
}

/**
 * Every `test(...)` registration in one source text: its title, the line it starts on, and
 * whether it is indented (i.e. nested inside another test body).
 *
 * Only a quoted first argument is read as a title. A `test(` inside a string, a comment or a
 * template expression is left alone: the quote right after the parenthesis is what separates
 * a registration from the word.
 *
 * @param {string} source - the file as text.
 * @returns {{title: string, line: number, indented: boolean}[]} the registrations, in file order.
 */
function registrationsOf(source) {
  const found = []
  const call = /^([ \t]*)test(?:\.[a-z]+)?[ \t]*\([ \t]*/gmu
  let match
  while ((match = call.exec(source)) !== null) {
    const start = match.index + match[0].length
    const quote = source[start]
    if (quote !== "'" && quote !== '"' && quote !== '`') continue
    let index = start + 1
    let title = ''
    let closed = false
    for (; index < source.length; index += 1) {
      const char = source[index]
      if (char === '\\') {
        title += source[index + 1] ?? ''
        index += 1
        continue
      }
      // A title that runs past the end of its line is not one of these registrations.
      if (char === '\n') break
      if (char === quote) {
        closed = true
        break
      }
      title += char
    }
    if (!closed) continue
    found.push({ title, line: lineOf(source, match.index), indented: match[1] !== '' })
  }
  return found
}

test('the scanner finds a plain, a quoted, a skipped and an indented registration', () => {
  const source = [
    "test('plain', () => {})",
    'test("double", () => {})',
    "test.skip('skipped', () => {})",
    "  test('indented', () => {})",
    "const note = 'test(\\'not a registration\\')'",
    "// test('commented out', () => {})",
  ].join('\n')
  const found = registrationsOf(source)
  assert.deepEqual(
    found.map(entry => entry.title),
    ['plain', 'double', 'skipped', 'indented'],
    '引号里的 test( 与注释里的 test( 都不算注册',
  )
  assert.deepEqual(found.map(entry => entry.line), [1, 2, 3, 4])
  assert.deepEqual(found.map(entry => entry.indented), [false, false, false, true])
})

test('a title that appears twice in one file is visible to the scanner', () => {
  // R8-1 的形状：多出一个同名 test( 开头（没有函数体），其后 15 条用例连成一个套件。
  // 扫描器必须两条都看见——只看见一条就等于护栏失效，而那正是当初没被抓住的原因。
  const merged = [
    "test('a fact keeps the key of the session that owns it', async () => {",
    '  assert.ok(true)',
    '})',
    '',
    "test('a fact keeps the key of the session that owns it', async () => {",
    '  assert.ok(true)',
    '})',
  ].join('\n')
  const titles = registrationsOf(merged).map(entry => entry.title)
  assert.equal(titles.length, 2, '两条注册都要扫到')
  assert.equal(new Set(titles).size, 1, '两条注册共用一个标题')
})

test('every suite registers its titles once and at the left margin', () => {
  const files = suiteFiles()
  assert.ok(files.length >= 7, `只从 test 脚本里读到 ${files.length} 个用例文件`)
  let total = 0
  for (const file of files) {
    if (file.endsWith(SELF)) continue
    const source = readFileSync(join(REPO, file), 'utf8')
    const found = registrationsOf(source)
    // 空结果不是"这个文件没问题"，是这个护栏自己没读到东西。
    assert.ok(found.length > 0, `${file} 里一条 test( 都没扫到，护栏失效了`)
    total += found.length
    const seen = new Map()
    for (const registration of found) {
      const first = seen.get(registration.title)
      assert.equal(
        first,
        undefined,
        `${file}:${registration.line} 与第 ${first} 行重名（"${registration.title}"）：`
          + '同名会让 Node 把它当成套件，后面的用例会变成它的子节点',
      )
      seen.set(registration.title, registration.line)
      assert.equal(
        registration.indented,
        false,
        `${file}:${registration.line} 的 test( 不在顶格：被别的用例包住了，`
          + '`node --test` 会静默地按子节点跑',
      )
    }
  }
  // 灵敏度下限，不是计数基线：扫描器只要还是这个形状，就该扫到一百多条注册。
  assert.ok(total >= 150, `七个套件只扫到 ${total} 条注册，套件内容是不是没被读到？`)
})
