import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  createRemote,
  deriveUuid,
  expandHome,
  factKeyOf,
  packFact,
  sealFact,
  unsealFact,
} from '../lib/remote.js'

/**
 * 远端出口（Graphiti 那一头）的边界验收。
 *
 * `tests/memory.test.mjs` 钉的是桥这一侧（fake 客户端、不冻结配置）；
 * 这里钉的是 `lib/remote.js` 自己——三条硬边界，一个都不能只靠注释：
 *
 * 1. **第 11 键不出门**：`packFact` 只取十个键，`source` 等本地键一律不带走。
 * 2. **fail-closed**：白名单之外的字符串一律密封；错钥解不开（抛，不给原文）。
 * 3. **`enabled: false` 是 no-op**：不碰 fs / crypto / 网络；远端挂了本地照写
 *    （那一侧由 memory.test 的 fake 钉，这里只钉"远端自己不抛、不卡"）。
 *
 * 全部离线：唯一碰网络的用例打 `http://127.0.0.1:1`（端口 1 永远拒绝，
 * 连接瞬间失败；失败路径不 sleep，只有 bad-response 才等重试——那条不走网络，
 * 这里不测）。
 */

function factRow(overrides = {}) {
  return {
    sessionId: 'session-remote-0001',
    seq: 1,
    time: '2026-01-02T03:04:05.000Z',
    category: 'weight',
    subtype: 'weigh',
    role: 'user',
    about: 'sub',
    fields: { valueKg: 70.3, note: '早上称的' },
    summary: '早上称了 70.3 公斤',
    frameworkVersion: '1.7.1',
    ...overrides,
  }
}

test('enabled:false 是 no-op：形状对、不碰 fs、不碰网络', async () => {
  const keyPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'll-remote-')), 'k')
  const client = createRemote({ enabled: false, url: 'http://127.0.0.1:1', keyPath })
  assert.equal(client.enabled, false)
  assert.deepEqual(await client.send(factRow()), { status: 'disabled', queued: false })
  assert.deepEqual(await client.flush(), { status: 'disabled', flushed: 0 })
  const found = await client.search({ q: 'x' })
  assert.equal(found.remote.status, 'disabled')
  assert.deepEqual(found.records, [])
  assert.equal(fs.existsSync(keyPath), false, 'no-op 连钥匙文件都不建')
  const stats = client.stats()
  assert.equal(stats.sent, 0)
  assert.equal(stats.failed, 0)
})

test('packFact 只取十个键：第 11 键 source 留在本地', () => {
  const packed = packFact({ ...factRow(), source: { kind: 'user' }, archiveFile: '/x', extraKey: 1 })
  assert.deepEqual(Object.keys(packed).sort(), [
    'about', 'category', 'fields', 'frameworkVersion', 'role',
    'seq', 'sessionId', 'subtype', 'summary', 'time',
  ].sort(), '不多不少十个键')
  assert.equal('source' in packed, false)
  assert.equal('archiveFile' in packed, false)
  assert.equal('extraKey' in packed, false)
})

test('packFact 坏行抛错：调用方按单条拒绝计数', () => {
  assert.throws(() => packFact(null), /plain object/)
  assert.throws(() => packFact({ ...factRow(), seq: -1 }), /bad seq/)
  assert.throws(() => packFact({ ...factRow(), summary: 42 }), /bad summary/)
})

test('密封往返 + fail-closed：白名单明文，其余一律密封', () => {
  const key = crypto.randomBytes(32)
  const sealed = sealFact(factRow(), { key })
  // 白名单明文过线。
  assert.equal(sealed.fields.valueKg, 70.3, '数字明文')
  // 白名单之外：字符串也密封（fail-closed，多加密一个不是错）。
  assert.ok(sealed.fields.note !== null && typeof sealed.fields.note === 'object', '未登记的字符串键密封')
  assert.ok(sealed.summary !== null && typeof sealed.summary === 'object', 'summary 整条密封')
  // 往返：钥匙对了原文回来。
  const back = unsealFact(sealed, { key })
  assert.equal(back.fields.note, '早上称的')
  assert.equal(back.summary, '早上称了 70.3 公斤')
  // 错钥：抛，不给原文。
  assert.throws(() => unsealFact(sealed, { key: crypto.randomBytes(32) }), /./, '错钥必须抛')
})

test('plain 档：原样返回（仅内网自建用）', () => {
  const row = factRow()
  const packed = sealFact(row, { sealMode: 'plain' })
  assert.equal(packed.fields.note, '早上称的')
  assert.equal(packed.summary, row.summary)
})

test('远端挂了：send/search 不抛、不卡，状态说人话', async () => {
  const client = createRemote({
    enabled: true,
    url: 'http://127.0.0.1:1',
    sealMode: 'plain',
    timeoutMs: 800,
    retryDelaysMs: [],
    cooldownMs: 60000,
    failureThreshold: 100,
  })
  const started = Date.now()
  const sent = await client.send(factRow())
  assert.equal(sent.status, 'unreachable', '拒接的状态叫 unreachable，不叫 error')
  assert.equal(sent.queued, true, '发不出去进补发队列，不丢')
  const found = await client.search({ q: 'x' })
  assert.equal(found.remote.status, 'unreachable')
  assert.deepEqual(found.records, [])
  assert.ok(Date.now() - started < 10000, '拒接是瞬间的事，不等超时')
  const stats = client.stats()
  assert.ok(stats.failed >= 1, '失败计数涨了（审计能看到）')
})

test('factKeyOf/deriveUuid：确定性 + uuid 形状', () => {
  assert.equal(factKeyOf('s', 3), factKeyOf('s', 3))
  assert.notEqual(factKeyOf('s', 3), factKeyOf('s', 4))
  const uuid = deriveUuid(factKeyOf('session-remote-0001', 1))
  assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u)
})

test('expandHome：~ 展开，其余不动', () => {
  assert.equal(expandHome('~/a/b'), path.join(os.homedir(), 'a/b'))
  assert.equal(expandHome('/abs/path'), '/abs/path')
  assert.equal(expandHome('rel/path'), 'rel/path')
})
