/**
 * 大脑总览：八个视图之首，"个人现在怎么样"一页说完。
 *
 * 只做派生，不做判断：输入是 desk-json 里已经算好的四样东西
 * （目标树、偏差、候选、记忆一览），输出是计数 + 按严重程度排好的
 * 最多 5 条要紧事（到期未结 > 长期没动静 > 临期）。排版是客户端的事，
 * 这里只给"哪几条最要紧、每样各有几个"。
 *
 * 纯函数，无时钟，不改入参：`now` 必须由调用方给（本模块无时钟）。
 */

const isPlainObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)
const isText = value => typeof value === 'string' && value.length > 0

const OPEN_GOAL = new Set(['active', 'paused', 'needs-review'])
const SEVERITY = { overdue: 0, stalled: 1, closing: 2 }

const MAX_URGENT = 5

function instantOf(value) {
  if (value instanceof Date) return value.toISOString()
  if (isText(value) && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString()
  return null
}

/**
 * 算一页总览。
 *
 * @param {{goals?: object[], drifts?: object[], candidates?: object[],
 *          memoryTotal?: number, now: Date|string}} input
 * @returns {{generatedAt: string, openGoals: number, overdue: number, stalled: number,
 *            closing: number, candidates: number, memoryTotal: number,
 *            urgent: {title: string, detail: string, kind: string}[]}}
 */
export function summarizeOverview(input = {}) {
  const at = instantOf(input.now)
  if (at === null) {
    throw new TypeError('life-ledger overview: 需要时刻——input.now 必须由调用方注入（本模块无时钟）')
  }
  const goals = Array.isArray(input.goals) ? input.goals.filter(isPlainObject) : []
  const drifts = Array.isArray(input.drifts) ? input.drifts.filter(isPlainObject) : []
  const candidates = Array.isArray(input.candidates) ? input.candidates.filter(isPlainObject) : []
  const memoryTotal = Number.isInteger(input.memoryTotal) && input.memoryTotal >= 0 ? input.memoryTotal : 0

  const openGoals = goals.filter(goal => OPEN_GOAL.has(goal.status)).length
  const byKind = { overdue: [], stalled: [], closing: [] }
  for (const drift of drifts) {
    if (isText(drift.kind) && drift.kind in byKind) byKind[drift.kind].push(drift)
  }
  // 严重程度排：到期未结永远在最前，临期最后。同级按原顺序（宿主给的就是时间序）。
  const urgent = [...byKind.overdue, ...byKind.stalled, ...byKind.closing]
    .slice(0, MAX_URGENT)
    .map(drift => ({
      title: isText(drift.title) ? drift.title : '(unknown)',
      detail: isText(drift.detail) ? drift.detail : '',
      kind: drift.kind,
    }))

  return {
    generatedAt: at,
    openGoals,
    overdue: byKind.overdue.length,
    stalled: byKind.stalled.length,
    closing: byKind.closing.length,
    candidates: candidates.length,
    memoryTotal,
    urgent,
  }
}
