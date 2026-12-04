import assert from 'node:assert/strict'
import test from 'node:test'

import { register, taskEventFromSuggestion, taskIdOf, taskOf } from '../lib/tasks.js'

/**
 * `act <key> [deadline]` 的纯映射一半。
 *
 * 规矩只有一条：机器不发明——正文抄建议原话，时限按用户给的解析，
 * 没给就不建（走原来的"记下"路），"还没问"不滑成"不设时限"。
 */

const BASE = {
  reason: '目标「减重」到期 3 天没结',
  sessionId: 'session-act-0001',
  seq: 7,
  issuedAt: '2026-03-15T08:00:00.000Z',
  frameworkVersion: '1.7.1',
}

test('日期简写 → 当天 00:00 UTC', () => {
  const event = taskEventFromSuggestion({ ...BASE, deadline: '2026-12-20' })
  assert.equal(event.deadline, '2026-12-20T00:00:00.000Z')
  assert.equal(event.taskContent, BASE.reason, '正文原样抄，不加前缀')
})

test('完整 ISO → 归一；三种"无" → null', () => {
  assert.equal(
    taskEventFromSuggestion({ ...BASE, deadline: '2026-12-20T15:00:00+08:00' }).deadline,
    '2026-12-20T07:00:00.000Z',
  )
  for (const word of ['无', 'null', 'NULL', '不限']) {
    assert.equal(taskEventFromSuggestion({ ...BASE, deadline: word }).deadline, null)
  }
})

test('看不懂的时限抛：空、乱写、不存在的日子', () => {
  assert.throws(() => taskEventFromSuggestion({ ...BASE, deadline: '' }), /时限看不懂/)
  assert.throws(() => taskEventFromSuggestion({ ...BASE, deadline: '下周三' }), /时限看不懂/)
  assert.throws(() => taskEventFromSuggestion({ ...BASE, deadline: '2026-02-30' }), /不存在的日子/)
  assert.throws(() => taskEventFromSuggestion({ ...BASE }), /时限看不懂/, '缺格≠无，缺了就抛')
})

test('缺正文、缺会话、缺时刻都抛', () => {
  assert.throws(() => taskEventFromSuggestion({ ...BASE, reason: '  ', deadline: '无' }), /原话/)
  assert.throws(() => taskEventFromSuggestion({ ...BASE, sessionId: '', deadline: '无' }), /session id/)
  assert.throws(() => taskEventFromSuggestion({ ...BASE, deadline: '无', issuedAt: undefined }), /时刻/)
})

test('goalId 透传挂靠：有就带，没有就不带格', () => {
  const withGoal = taskEventFromSuggestion({ ...BASE, deadline: '无', goalId: 'g-1' })
  assert.equal(withGoal.goalId, 'g-1')
  const withoutGoal = taskEventFromSuggestion({ ...BASE, deadline: '无' })
  assert.equal('goalId' in withoutGoal, false)
})

test('映射产出能直接过 taskOf，且幂等登记是同一行', () => {
  const event = taskEventFromSuggestion({ ...BASE, deadline: '2026-12-20', goalId: 'g-1' })
  const row = taskOf(event)
  assert.equal(row.taskId, taskIdOf(BASE.sessionId, BASE.seq))
  assert.equal(row.goalId, 'g-1')
  assert.equal(row.deadline, '2026-12-20T00:00:00.000Z')
  const first = register([], row)
  assert.equal(first.created, true)
  const second = register(first.tasks, row)
  assert.equal(second.created, false, '同一 key 重建交回同一行，不立第二格')
  assert.equal(second.tasks.length, 1)
})

test('不改入参', () => {
  const input = { ...BASE, deadline: '2026-12-20' }
  const before = JSON.stringify(input)
  taskEventFromSuggestion(input)
  assert.equal(JSON.stringify(input), before)
})
