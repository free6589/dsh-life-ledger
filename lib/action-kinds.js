import { actionOf } from './action.js'

/**
 * L3 的第一个 kind：`digest`（周期小结）。
 *
 * 为什么是它：L3 注册表、网关、执行器、审计链全就绪了三年（PR #15 起），
 * 但一直"有门无路"——没有 kind，登记了也没东西可跑。第一个 kind 必须满足：
 *
 * 1. **纯计算**：只读事实/目标/偏差，产出一段文本；不调外部工具、不碰网络、
 *    不写用户数据。不可逆操作连影子都没有，L3 的"可逆"在这里是 trivially true。
 * 2. **结果自带去处**：文本落在行动账的 `result` 里，`/life-ledger audit`
 *    直接能看到——执行与留痕是同一件事。
 * 3. **防重复有现成的**：actionKey 按天（`digest-YYYY-MM-DD`），同一天跑第二次
 *    走执行器的判重（`skipped`），不用另写逻辑。
 *
 * 不做 generator 注册表：一个 kind 不值得一个注册表。第二个 kind 落地时再
 * 抽象——现在抽象是为架构好看（原则 10）。
 */

export const DIGEST_KIND = 'digest'

const isPlainObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)
const isText = value => typeof value === 'string' && value.trim() !== ''

/**
 * 把总览算成一段话。纯函数，无时钟，不改入参。
 *
 * `headline` 是 `describeState()` 的中文句（总览块顶上那句人话）——给了就
 * 放开头当题眼，空一行再摆计数和条目；没给（null/空/非字符串）就原样输出，
 * 老调用一个字都不用改。
 *
 * @param {object} overview - `summarizeOverview()` 的产出。
 * @param {string|null} [headline] - 可选的题眼句。
 * @returns {string} 小结正文。
 */
export function renderDigestText(overview, headline = null) {
  if (!isPlainObject(overview)) {
    throw new TypeError('life-ledger digest: 需要总览——overview 必须是 summarizeOverview() 的产出')
  }
  const date = isText(overview.generatedAt) ? overview.generatedAt.slice(0, 10) : '(unknown)'
  const lines = []
  if (isText(headline)) {
    lines.push(headline.trim(), '')
  }
  lines.push(
    `周期小结（${date}）：在走 ${overview.openGoals ?? 0} · 到期未结 ${overview.overdue ?? 0} · 长期没动静 ${overview.stalled ?? 0} · 临期 ${overview.closing ?? 0}`,
  )
  const urgent = Array.isArray(overview.urgent) ? overview.urgent : []
  if (urgent.length === 0) {
    lines.push('没要紧事。')
  } else {
    lines.push('要紧：')
    for (const item of urgent) {
      if (!isPlainObject(item)) continue
      const detail = isText(item.detail) ? `：${item.detail}` : ''
      lines.push(`- ${isText(item.title) ? item.title : '(unknown)'}${detail}`)
    }
  }
  return lines.join('\n')
}

/**
 * 造 digest 行动。纯函数——`at` 调用方给（actionOf 的规矩）。
 *
 * @param {{overview: object, at: string}} input
 * @returns {object} `actionOf()` 形状的 L3 行动。
 */
export function buildDigestAction(input = {}) {
  if (!isPlainObject(input.overview)) {
    throw new TypeError('life-ledger digest: 需要总览——input.overview 必须是 summarizeOverview() 的产出')
  }
  if (!isText(input.at) || Number.isNaN(Date.parse(input.at))) {
    throw new TypeError('life-ledger digest: 需要时刻——input.at 必须由调用方注入（本模块无时钟）')
  }
  const day = new Date(input.at).toISOString().slice(0, 10)
  const urgent = Array.isArray(input.overview.urgent) ? input.overview.urgent : []
  return actionOf({
    // 按天：同一天跑第二次是重复，执行器判重直接 `skipped`。
    actionKey: `${DIGEST_KIND}-${day}`,
    level: 'L3',
    kind: DIGEST_KIND,
    reason: '周期小结：把总览算成一段话，记入行动账备查',
    evidence: urgent.filter(isPlainObject).map(item => String(item.title ?? '')).filter(isText).slice(0, 5),
    payload: { reversible: true },
    rollback: '无需回滚：纯计算，无外部效应',
    at: input.at,
  })
}
