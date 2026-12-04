/**
 * 审计视图：把"谁动了什么"摆在一页上。
 *
 * 数据只读、现算、不落盘——审计是"看"，不是"记"。三块：
 *
 * 1. 行动账（本进程内存里的那一份，重启即空——看"这一轮谁试过什么"）：
 *    按状态计数 + 最近 N 条（key/级别/种类/状态/时刻/原因）。
 * 2. 事实修订（落盘的，重启还在）：`revisions` 非空的事实，每条列修订次数与
 *    最后一次修订（时刻/谁/为什么）。
 * 3. 生成时刻：这一页是什么时候算的。
 *
 * 纯函数，无时钟，不改入参：`now` 必须由调用方给（本模块无时钟），
 * 宿主传 `new Date()`，测试传固定串。
 */

const isPlainObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)
const isText = value => typeof value === 'string' && value.length > 0

const ACTION_STATUSES = Object.freeze(['pending', 'done', 'failed', 'refused', 'skipped'])

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 100

function limitOf(value) {
  if (value === undefined || value === null) return DEFAULT_LIMIT
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (!Number.isInteger(n)) return DEFAULT_LIMIT
  return Math.min(Math.max(n, 1), MAX_LIMIT)
}

function instantOf(value) {
  if (value instanceof Date) return value.toISOString()
  if (isText(value) && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString()
  return null
}

/**
 * 算一页审计。
 *
 * `watermark` 是桥的水位账（`memory.watermarkAudit()`：`{resyncs, scanned,
 * adopted, dropped}`）——跨写者收敛看得见，全靠这一组数。宿主传，没有就 null
 * （审计命令在库不可用时也照跑，水位那一行不显）。数字只认非负整数，
 * 其他一律按缺席算（坏数不进审计账）。
 *
 * @param {{actions?: object[], facts?: object[], now: Date|string, limit?: number,
 *          watermark?: object|null}} input
 * @returns {{generatedAt: string, actions: {total: number, byStatus: object, recent: object[]},
 *            revisions: {factId: string, sessionId: string|null, seq: number|null,
 *                        revisionCount: number, lastAt: string|null, lastBy: string, lastReason: string}[],
 *            watermark: {resyncs: number, adopted: number, dropped: number,
 *                        textZh: string, textEn: string}|null}}
 */
export function summarizeAudit(input = {}) {
  const at = instantOf(input.now)
  if (at === null) {
    throw new TypeError('life-ledger audit: 需要时刻——input.now 必须由调用方注入（本模块无时钟）')
  }
  const limit = limitOf(input.limit)
  const actions = Array.isArray(input.actions) ? input.actions.filter(isPlainObject) : []
  const facts = Array.isArray(input.facts) ? input.facts.filter(isPlainObject) : []

  const byStatus = {}
  for (const status of ACTION_STATUSES) byStatus[status] = 0
  for (const entry of actions) {
    if (isText(entry.status) && entry.status in byStatus) byStatus[entry.status] += 1
  }
  const recent = actions.slice(-limit).reverse().map(entry => ({
    actionKey: isText(entry.actionKey) ? entry.actionKey : '(unknown)',
    level: isText(entry.level) ? entry.level : 'L0',
    kind: isText(entry.kind) ? entry.kind : 'unknown',
    status: isText(entry.status) ? entry.status : 'pending',
    at: isText(entry.at) ? entry.at : null,
    // 失败说失败的理由，拒绝说拒绝的理由，成功理由在 reason 里——三者不混。
    note: entry.status === 'failed' && isText(entry.failure)
      ? entry.failure
      : entry.status === 'refused' && isText(entry.refuseReason)
        ? entry.refuseReason
        : typeof entry.reason === 'string' ? entry.reason : '',
  }))

  const revisions = []
  for (const fact of facts) {
    if (!Array.isArray(fact.revisions) || fact.revisions.length === 0) continue
    const last = fact.revisions[fact.revisions.length - 1]
    revisions.push({
      factId: isText(fact.id) ? fact.id : '(unknown)',
      sessionId: isText(fact.sessionId) ? fact.sessionId : null,
      seq: Number.isInteger(fact.seq) ? fact.seq : null,
      revisionCount: fact.revisions.length,
      lastAt: isPlainObject(last) && isText(last.at) ? last.at : null,
      lastBy: isPlainObject(last) && isText(last.by) ? last.by : 'system',
      lastReason: isPlainObject(last) && typeof last.reason === 'string' ? last.reason : '',
    })
  }
  revisions.sort((a, b) => {
    if (a.lastAt === null && b.lastAt === null) return 0
    if (a.lastAt === null) return 1
    if (b.lastAt === null) return -1
    return a.lastAt < b.lastAt ? 1 : a.lastAt > b.lastAt ? -1 : 0
  })

  return {
    generatedAt: at,
    actions: { total: actions.length, byStatus, recent },
    revisions: revisions.slice(0, limit),
    watermark: watermarkOf(input.watermark),
  }
}

/**
 * 水位账归一：四个数 + 中英各一句（客户端直接摆，零新 locale 键——
 * narrative 同例：叙述是数据，不是界面 chrome）。
 *
 * @param {unknown} raw - `memory.watermarkAudit()` 的产出，或缺席。
 * @returns {{resyncs: number, adopted: number, dropped: number,
 *            textZh: string, textEn: string}|null}
 */
function watermarkOf(raw) {
  if (!isPlainObject(raw)) return null
  const num = value => (Number.isInteger(value) && value >= 0 ? value : null)
  const resyncs = num(raw.resyncs)
  const adopted = num(raw.adopted)
  const dropped = num(raw.dropped)
  if (resyncs === null || adopted === null || dropped === null) return null
  return {
    resyncs,
    adopted,
    dropped,
    textZh: `跨写者收敛：水位重读 ${resyncs} 次，收养 ${adopted} 行，丢弃 ${dropped} 行。`,
    textEn: `Cross-writer convergence: watermark re-read ${resyncs} times, ${adopted} rows adopted, ${dropped} dropped.`,
  }
}

/**
 * 把一页审计排成给人看的正文（命令通道用）。
 *
 * @param {object} view - `summarizeAudit()` 的产物。
 * @returns {string}
 */
export function renderAuditBlock(view) {
  if (!isPlainObject(view)) throw new TypeError('renderAuditBlock needs a summarizeAudit() view')
  const lines = [`审计（${view.generatedAt} 现算，只读）：`]
  const byStatus = isPlainObject(view.actions?.byStatus) ? view.actions.byStatus : {}
  const total = Number.isInteger(view.actions?.total) ? view.actions.total : 0
  const parts = []
  for (const status of ACTION_STATUSES) {
    if (byStatus[status] > 0) parts.push(`${status} ${byStatus[status]}`)
  }
  lines.push(`行动账（本进程，重启即空）：共 ${total} 条${parts.length > 0 ? `（${parts.join('、')}）` : '。'}`)
  const recent = Array.isArray(view.actions?.recent) ? view.actions.recent : []
  if (recent.length === 0) {
    lines.push('- 这一轮还没行动。')
  } else {
    for (const entry of recent) {
      const note = isText(entry.note) && entry.note !== '' ? `——${entry.note}` : ''
      lines.push(`- [${entry.status}] ${entry.actionKey}（${entry.level}/${entry.kind}${entry.at ? `，${entry.at}` : ''}）${note}`)
    }
  }
  const revisions = Array.isArray(view.revisions) ? view.revisions : []
  lines.push(`事实修订（落盘，重启还在）：${revisions.length} 条事实被改过。`)
  for (const item of revisions) {
    const reason = isText(item.lastReason) && item.lastReason !== '' ? `——${item.lastReason}` : ''
    lines.push(`- ${item.factId}：${item.revisionCount} 次修订，最后 ${item.lastAt ?? '时刻未知'}（${item.lastBy}）${reason}`)
  }
  // 水位行：桥那边的跨写者收敛账。null（库不可用时）就不显这一句，
  // 审计缺一行比编一行诚实。
  if (isPlainObject(view.watermark) && isText(view.watermark.textZh)) {
    lines.push(view.watermark.textZh)
  }
  return lines.join('\n')
}
