/**
 * The injected framework section.
 *
 * Requirement: only the compact core frame reaches the prompt — identity,
 * the three delegated powers, the release logic, the prohibition rule, the
 * non-punishment principle and the supply clause — plus the current
 * per-category snapshot so the
 * model does not re-ask for numbers it can already see, plus the profile
 * conclusion block (weight trend, release state, score balance, violation
 * counts, health flags) so it does not need the originals either.
 *
 * 画像只带结论：体重最新值与趋势、释放状态与剩余、表现分余额、违规计数、健康
 * 标记，各一行，不贴原文；整体超长截断。The full methodology stays in a
 * document (`config.detailDoc`); the prompt names it and never pastes it.
 */

import { capState, snapshotGroups, summarize } from './fold.js'
import { resolvePersona } from './persona.js'
import { profileLines } from './profile.js'

/** 每条快照条目 summary 的原样上限（不压缩、不裁剪，只做防御性截断）。 */
const SNAPSHOT_CHARS = 600

/** 每类快照的硬上限条数。 */
const SNAPSHOT_PER_CATEGORY = 20

/** 事实纪律行：注入段末尾固定一行，逐字不可改。 */
export const FACT_DISCIPLINE_LINE = '事实纪律：涉及任何具体事实（吃了什么、几点睡、做过没做、说过什么），先用 life_ledger 查证再答，禁止凭印象或快照猜测；账上没有就明说没有。本段快照只是最近线索，不是全部账。'

/** 画像结论块的字符上限（超出按行截断）。 */
const PROFILE_CHARS = 420

/**
 * Render the framework section for one session.
 *
 * @param {object} config - resolved plugin config.
 * @param {object} state - the session's projection state; trimmed to
 *   `config.maxRecords` here, so a hot-lowered cap reaches the prompt at once.
 * @param {string} [detailPath] - absolute path of the methodology document, when known.
 * @param {object} [extras] - `profile`（画像结论对象）、`memory`（跨会话记忆状态）、
 *   `injectFiles`（挂载期读好的文件内容数组，`{name, content}`，原样注入）、
 *   `snapshotGroups`（按类分组的快照数组，见 {@link snapshotGroups}；缺省时由本会话
 *   时间线派生，供纯函数调用方与旧测试使用）。
 * @returns {string} the section text, empty while the ledger is off.
 */
export function renderSection(config, state, detailPath, extras = {}) {
  if (state.active !== true) return ''
  // 整段都从一份快照上读。逐字段读每次都自己判一次是否过期，两次读之间落了热更新，
  // 这一段的正文就会拼出一份从未同时成立过的配置（新 cap 配旧 framework、旧口径版本
  // 配新禁项）。plain 配置没有 `snapshot`，它就是它自己的快照。
  const live = typeof config.snapshot === 'function' ? config.snapshot() : config
  // 容量是热配置：设置页把 maxRecords 调小后，折叠状态要等下一条记录进来才真的
  // 裁剪，而注入段读的是"现在"。这里按当前 cap 立即裁一次读侧视图，别把设置页
  // 已经判死的记录继续念给模型（裁剪口径与 apply 的淘汰是同一套，见 capState）。
  const ledger = capState(state, live.maxRecords)
  const frame = live.framework
  // 注入段的六个小标题与配额用词都跟 persona 走：默认的秘书预设不该被读成主从框架，
  // 选了 ledger-dom 的部署也不该看到中性措辞。数据模型（分类表、画像字段）不随
  // persona 变——persona 只换注入文本与标签。
  const persona = resolvePersona(live.persona)
  const labels = persona.labels
  const terms = persona.terms
  // 超出容量上限被裁掉的记录不在这条时间线里，注入段必须自己说出来：只报条数会
  // 让模型把被裁过的台账当成全量历史（工具的 renderResult 报的是同一件事）。
  const dropped = Number.isInteger(ledger.dropped) && ledger.dropped > 0 ? ledger.dropped : 0
  const dropNote = dropped > 0 ? `；最旧 ${dropped} 条因超容量已丢弃，别把 ${ledger.records.length} 条当成全部历史` : ''
  const lines = [
    '## ' + persona.heading,
    '',
    labels.identity + '：' + frame.identity,
    labels.authority + '：' + frame.authority,
    labels.release + '：' + frame.release,
    labels.prohibitions + '：' + frame.prohibitions,
    labels.nonPunishment + '：' + frame.nonPunishment,
    labels.supply + '：' + frame.supply,
    '',
    `基准：作息 ${live.routine.wakeBaseline} 起 / ${live.routine.sleepBaseline} 睡；体重目标 ${live.weightTarget.targetKg}kg（容差 ±${live.weightTarget.toleranceKg}）；${terms.limit} ${live.releaseLimit.maxReleases} 次 / ${live.releaseLimit.windowDays} 天。`,
    `口径版本：v${live.frameworkVersion}——每条记录都按这个版本归类，查历史可用 ${'life_ledger'} 的 version 参数分开看。`,
    `台账：${ledger.records.length} 条记录${dropNote}。查历史、按分类或按时间范围用 ${'life_ledger'} 工具，不要凭记忆复述数字。`,
  ]

  // 框架六段 → AGENTS 文件（挂载期读好、原样注入）→ 画像 → 按类快照 → 事实纪律行。
  // AGENTS 文件在框架段之后、画像之前：它们是人设与行为约束，属于框架的展开面，
  // 不在结论块之后。文件缺失或读失败时调用方根本不放入 `injectFiles`，这里只拼有的。
  const injectFiles = Array.isArray(extras.injectFiles) ? extras.injectFiles : []
  for (const file of injectFiles) {
    if (file === null || file === undefined) continue
    const name = typeof file.name === 'string' ? file.name : ''
    const content = typeof file.content === 'string' ? file.content : ''
    if (content === '') continue
    lines.push('', name === '' ? content : `【${name}】`)
    if (name !== '') lines.push('')
    lines.push(...content.split('\n'))
  }

  const profile = extras.profile
  if (typeof profile === 'object' && profile !== null) {
    lines.push('', '画像结论（只带结论，不回贴原文）：')
    let used = 0
    for (const line of profileLines(profile, { terms })) {
      if (used + line.length > PROFILE_CHARS) {
        lines.push('- …（画像结论过长，已截断）')
        break
      }
      used += line.length
      lines.push(line)
    }
  }

  const memory = extras.memory
  if (typeof memory === 'object' && memory !== null) {
    if (memory.status === 'ready') {
      lines.push(`跨会话记忆：已入库 ${memory.facts ?? 0} 条 / ${memory.sessions ?? 0} 个会话；跨会话查用 life_ledger 的 scope: "global"。`)
    } else {
      lines.push(`跨会话记忆：不可用（${memory.reason ?? memory.error ?? memory.status}）；本会话仍照常记账。`)
    }
  }

  // 按类快照：数据源是跨会话 facts 全量（index.js 组装点经 `factsSnapshot` 取来并分组），
  // 每类一组、组序=分类表声明顺序、组内按 time 倒序、最多 20 条、空类整组省略。
  // `extras.snapshotGroups` 缺省时回退到本会话时间线派生，让纯函数调用方（与旧测试）
  // 不需要一个真实跨会话库也能渲染。
  const groups = Array.isArray(extras.snapshotGroups)
    ? extras.snapshotGroups
    : snapshotGroups(ledger.records, live, SNAPSHOT_PER_CATEGORY)
  if (groups.length > 0) {
    lines.push('', '按类快照（跨会话库最近 20 条 / 类；这只是最近线索，不是全部账）：')
    for (const group of groups) {
      lines.push(`### ${group.label}`)
      for (const row of group.rows) {
        lines.push(`- ${row.time}：${summarize(row.summary, SNAPSHOT_CHARS)}`)
      }
    }
  }

  // 认知块与行动块：都接在快照之后、纪律行之前。两块都由调用方算好传进来——
  // 本文件是纯渲染，不自己派生认知、不自己跑发现（那要读事实与任务本，都是 I/O）。
  // 缺省时整块省略，纯函数调用方（与旧测试）不需要它们也能渲染。
  const cognitionBlock = typeof extras.cognitionBlock === 'string' ? extras.cognitionBlock : ''
  if (cognitionBlock !== '') lines.push('', cognitionBlock)
  const actionBlock = typeof extras.actionBlock === 'string' ? extras.actionBlock : ''
  if (actionBlock !== '') lines.push('', actionBlock)

  lines.push(`完整方法论：${detailPath ?? live.detailDoc}（需要细则时读该文件，不要在此展开）。`)
  // 纪律行压在整段最末：它是这一段的收口，读的人（模型）最后看到的必须是"先查再答"
  // 那一条，而不是路径提示。放在快照与路径之间会被读成快照的注脚。
  lines.push('', FACT_DISCIPLINE_LINE)
  return lines.join('\n')
}
