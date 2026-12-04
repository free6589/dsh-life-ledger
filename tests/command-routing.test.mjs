import assert from 'node:assert/strict'
import test from 'node:test'

import { searchArgs, subcommandOf } from '../index.js'

// 路由回归：Host 的 parseCommand 把 rawInput 原样透传（" export foo"），
// 所以命令路由必须看首词。2026-12-05 实测 Host 源码确认之前 `===` 整串比，
// `export 会话` / `audit 10` / `import [...]` 全掉到未知命令。

test('首词路由：前导空格、大小写、参数都不影响命中', () => {
  assert.equal(subcommandOf(' export foo'), 'export')
  assert.equal(subcommandOf('AUDIT 10'), 'audit')
  assert.equal(subcommandOf('  Import   [{ }]  '), 'import')
  assert.equal(subcommandOf('search 体重 10'), 'search')
  assert.equal(subcommandOf('desk-json'), 'desk-json')
})

test('首词路由：空与坏输入不断言崩', () => {
  assert.equal(subcommandOf(''), '')
  assert.equal(subcommandOf('   '), '')
  assert.equal(subcommandOf(null), '')
  assert.equal(subcommandOf(undefined), '')
})

test('检索参数：末尾纯数字是条数，其余是查询', () => {
  assert.deepEqual(searchArgs('体重 10'), { query: '体重', limit: 10 })
  assert.deepEqual(searchArgs('体重'), { query: '体重', limit: 20 })
})

test('检索参数："search 10" 是查"10"，不是 10 条', () => {
  assert.deepEqual(searchArgs('10'), { query: '10', limit: 20 })
})

test('检索参数：条数 clamp 1..100，关键词里的数字不动', () => {
  assert.deepEqual(searchArgs('体重 0'), { query: '体重', limit: 1 })
  assert.deepEqual(searchArgs('体重 500'), { query: '体重', limit: 100 })
  assert.deepEqual(searchArgs('70.3 公斤'), { query: '70.3 公斤', limit: 20 })
})

test('检索参数：多余空格压掉，空输入给空查询', () => {
  assert.deepEqual(searchArgs('  体重   睡眠  5  '), { query: '体重 睡眠', limit: 5 })
  assert.deepEqual(searchArgs(''), { query: '', limit: 20 })
})
