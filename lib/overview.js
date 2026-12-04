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

/**
 * 一句话状态：把总览、置顶认知、最近记忆组一句话（中英各一句）。
 *
 * 为什么是两句一起给：客户端不知道当前是哪种语言（`ctx.locale` 只给 `t`，
 * 不给语言名），猜错语言比双语都摆更糟——分类行（`categories.row`）就是这么
 * 干的（`zh / en`）。叙述是数据（跟 summary 一样），不是界面 chrome，
 * 所以不走 locale 键。
 *
 * 诚实线：
 *
 * - 认知那句永远带成色：confirmed →"已确认"，inferred →"系统推测"，
 *   hypothesis →"待验证的猜测"。推测不许光着身子进句子（AI 行为第 11 条）。
 * - 置顶只取一条：confirmed 优先，同档比 confidence；没有认知就不写那句，
 *   不硬凑。
 * - 记忆那句只引最近一条的 summary（截断），不编细节。
 * - 全空（没目标、没记忆、没认知）就直说空账，不编"一切正常"的假话——
 *   空和正常是两回事（overview 块的 allCalm 是"有账无事"，这里是"没账"）。
 *
 * 纯函数，无时钟（日期取 `overview.generatedAt`），不改入参。
 *
 * @param {{overview: object, cognitions?: object[], memory?: object}} input
 * @returns {{zh: string, en: string}}
 */
export function describeState(input = {}) {
  const overview = input.overview
  if (!isPlainObject(overview)) {
    throw new TypeError('life-ledger overview: 需要总览——input.overview 必须是 summarizeOverview() 的产出')
  }
  const cognitions = Array.isArray(input.cognitions) ? input.cognitions.filter(isPlainObject) : []
  const memory = isPlainObject(input.memory) ? input.memory : {}
  const recent = Array.isArray(memory.recent) ? memory.recent.filter(isPlainObject) : []

  const cut = (text, n) => {
    const clean = String(text ?? '').replace(/\s+/u, ' ').trim()
    return clean.length > n ? `${clean.slice(0, n)}……` : clean
  }
  // 置顶认知：confirmed 优先（用户认过的先说），同档比 confidence。
  const rankOf = item => (item.kind === 'confirmed' ? 0 : item.kind === 'inferred' ? 1 : 2)
  const top = cognitions
    .filter(item => isText(item.statement))
    .sort((a, b) => rankOf(a) - rankOf(b) || (b.confidence ?? 0) - (a.confidence ?? 0))[0] ?? null

  const open = overview.openGoals ?? 0
  const overdue = overview.overdue ?? 0
  const mem = overview.memoryTotal ?? 0
  const urgent0 = Array.isArray(overview.urgent) && overview.urgent.length > 0 ? overview.urgent[0] : null

  const zh = []
  const en = []
  if (open === 0 && mem === 0 && top === null && urgent0 === null) {
    zh.push('空账：还没目标、没记忆、没判断——先在对话里立个目标，账就转起来了。')
    en.push('Empty ledger: no goals, no memories, no judgements yet — set a goal in the conversation and the ledger starts moving.')
    return { zh: zh.join(''), en: en.join('') }
  }
  zh.push(`在走 ${open} 个目标，库里 ${mem} 条。`)
  en.push(`${open} goals running, ${mem} facts stored.`)
  if (urgent0 !== null && isText(urgent0.title)) {
    zh.push(`最紧的是「${cut(urgent0.title, 30)}」${isText(urgent0.detail) ? `（${cut(urgent0.detail, 40)}）` : ''}。`)
    en.push(`Most urgent: ${cut(urgent0.title, 60)}${isText(urgent0.detail) ? ` (${cut(urgent0.detail, 80)})` : ''}.`)
  } else if (overdue === 0 && (overview.stalled ?? 0) === 0 && (overview.closing ?? 0) === 0) {
    zh.push('目标和偏差都干净。')
    en.push('Goals and drifts are all clear.')
  }
  if (top !== null) {
    const markZh = top.kind === 'confirmed' ? '已确认' : top.kind === 'inferred' ? '系统推测' : '待验证的猜测'
    const markEn = top.kind === 'confirmed' ? 'Confirmed' : top.kind === 'inferred' ? 'System guess' : 'Unverified guess'
    zh.push(`${markZh}：${cut(top.statement, 60)}。`)
    en.push(`${markEn}: ${cut(top.statement, 120)}.`)
  }
  if (recent.length > 0 && isText(recent[0].summary)) {
    zh.push(`最近记了「${cut(recent[0].summary, 40)}」。`)
    en.push(`Latest note: ${cut(recent[0].summary, 80)}.`)
  }
  return { zh: zh.join(''), en: en.join('') }
}
