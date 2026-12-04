/**
 * 生活台账 / Life Ledger — Host half.
 *
 * A per-session, user-owned switch decides whether this plugin takes part in a
 * session. The switch is stored in the session log (the `command/run` and
 * `command/done` pair the command registry writes for `/life-ledger on|off`)
 * and folded into a `ctx.sessionProjections` unit, so resume, fork and replay
 * restore it without any plugin-side switch state and without a custom event
 * type.
 *
 * Off (the default): no framework section in the system prompt, no ledger
 * value published to carriers, no cross-session writes, and `life_ledger` is
 * hidden from that session's agent through `ctx.tools.restrict()`.
 * On: the framework section is injected, messages fold into the classified
 * timeline, the query tool is visible and callable, and durable turn ends push
 * the newly derived records into the cross-session memory domain.
 *
 * The flip is user-only: the switch is either the session-header toggle
 * (`client.js`, which runs the same command through the remote command API) or
 * the typed command. The agent has no tool that could turn it on.
 *
 * Memory layering (three read/write layers over the same records):
 *
 * - A 跨会话累计 — `facts` in the `life_ledger_memory` domain, one row per
 *   record, written after a durable `turn/end`, read through `scope: "global"`.
 * - B 长期画像 — `profile` in the same domain: conclusions only (weight trend,
 *   release state, violation counts, health flags), never the
 *   originals; injected as a conclusion block and returned first by the tool.
 * - C 方法论版本 — `frameworkVersion` on every record, `versions` rows holding
 *   the framework snapshot per version, and a `version` filter on the tool.
 *
 * @module life-ledger
 */

import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Config as PluginConfig, liveConfig } from './lib/config.js'
import { EXTRACT_SYSTEM_PROMPT } from './lib/extract.js'
import {
  COMMAND_NAME, OWNED_SWITCH_ARGS, PROJECTION_KEY, RECORD_MEMBERS, TOOL_NAME,
  boundToMillis, capState, createLedgerProjection, factOwnerOf, labelOf, selectRecords,
  snapshotGroups, toggleIntent,
} from './lib/fold.js'
import { normalizeNegativeZero } from './lib/json.js'
import { createMemoryBridge } from './lib/memory.js'
import { createProfileMemo, profileLines } from './lib/profile.js'
import { renderSection } from './lib/section.js'
import { CASE_TYPES, CASE_TYPE_LABELS, createVerdictStore } from './lib/verdicts.js'
import { activeCognitions, cognitionIdOf, deriveCognitions, renderCognitionBlock } from './lib/cognition.js'
import { applyDispositions, dispositionOf } from './lib/cognition-ledger.js'
import { actionOf, createActionLog, createExecutor, discoverCandidates, renderActionBlock } from './lib/action.js'
import { buildDigestAction, renderDigestText } from './lib/action-kinds.js'
import { createGoalStore, goalDrift, renderGoalDrift } from './lib/goals.js'
import { exportFacts, findConflicts, importFacts, memorySample, searchFacts } from './lib/facts.js'
import { renderAuditBlock, summarizeAudit } from './lib/audit.js'
import { describeState, summarizeOverview } from './lib/overview.js'
import { TASK_STATUSES, listPending, taskEventFromSuggestion, taskIdOf, taskOf } from './lib/tasks.js'
import { SUBTYPES, subtypeLabel } from './lib/taxonomy.js'

/**
 * 引擎那一半也从这个入口出去。
 *
 * 包里的 `.` 必须指向本文件（DSH 按 `exports["."]` 找插件入口），但库的用法
 * （`import { classifyMessage } from 'life-ledger'`）不该因此断掉，所以这里把
 * `lib/index.js` 的公共面原样再导出一遍。两边同名的常量以本文件的为准。
 */
export * from './lib/index.js'

/** Plugin config schema (Standard Schema v1), validated when the row activates. */
export const Config = PluginConfig

/** Services this plugin cannot work without. `storageDomain` is optional. */
export const inject = ['tools', 'systemPrompt', 'sessionProjections', 'agents']

/** Every subtype id the tool accepts as a filter. */
const KNOWN_SUBTYPES = new Set(SUBTYPES.flatMap(entry => entry.subtypes.map(item => item.id)))

/**
 * Whether a session's cwd is one of the auto-on directories.
 *
 * An exact match or any directory below it counts; nothing else does, so a
 * session started anywhere else keeps the plugin's default-off behavior.
 *
 * @param {unknown} cwd - the session's creation directory.
 * @param {readonly string[]} dirs - configured absolute directories.
 * @returns {boolean} true when this session belongs to an auto-on directory.
 */
export function directoryMatches(cwd, dirs) {
  if (typeof cwd !== 'string' || cwd === '') return false
  const normalized = cwd.length > 1 && cwd.endsWith('/') ? cwd.slice(0, -1) : cwd
  for (const dir of dirs) {
    if (normalized === dir) return true
    if (normalized.startsWith(`${dir}/`)) return true
  }
  return false
}

/** Resolve `config.detailDoc` beside this package so the model can read it directly. */
function absoluteDetailPath(detailDoc) {
  try {
    return fileURLToPath(new URL(detailDoc, new URL('.', import.meta.url)))
  } catch {
    return detailDoc
  }
}

/**
 * 挂载期读一次注入文件，读不到的静默跳过。
 *
 * 内容原样进提示词：这里只做一次 `readFileSync`，不解析、不裁剪、不去重、不总结——
 * 文件归用户所有，插件只负责搬。两个文件之间的空行分隔由渲染层（`lib/section.js`）
 * 负责，不在内容里动刀。
 *
 * 读失败（不存在、无权限、是目录、编码坏了）静默跳过：这些文件住在报备会话的工作目录
 * 里，`autoOnDirs` 之外的部署根本没有它们，缺失是常态而不是故障。跳过时不塞占位符、
 * 不记 warning——一条每轮都要念的提示词不该因为一个可选文件而变脏。
 *
 * @param {readonly string[]} paths - `config.injectFiles`，绝对路径，顺序即注入顺序。
 * @returns {{name: string, content: string}[]} 读到的文件；空内容的不算读到。
 */
export function readInjectFiles(paths) {
  const files = []
  if (!Array.isArray(paths)) return files
  for (const path of paths) {
    if (typeof path !== 'string' || path === '') continue
    try {
      const content = readFileSync(path, 'utf8')
      // 只有空白的文件等于没写：注入一段空行只会把提示词撑开，不添一条信息。
      if (typeof content !== 'string' || content.trim() === '') continue
      files.push({ name: basename(path), content })
    } catch {
      // 缺失即跳过（见上）。
    }
  }
  return files
}

const RECORD_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  // 必填项就是折叠写下的成员（`RECORD_MEMBERS`，状态校验用同一份）+ 渲染用的 `label`：
  // 一张表说了两遍就会有一遍是旧的，这里只有一份。
  required: [...RECORD_MEMBERS, 'label'],
  properties: {
    seq: { type: 'integer', description: '会话事件序号（来源事件 id）' },
    time: { type: 'string', description: 'ISO 8601 时间戳' },
    sessionId: { type: 'string', description: '记录所属会话（跨会话查询时给出）' },
    category: { type: 'string', description: '主分类 id' },
    label: { type: 'string', description: '主分类显示名' },
    subtype: { type: 'string', description: '二级细分 id' },
    subtypeLabel: { type: 'string', description: '二级细分显示名' },
    about: { type: 'string', enum: ['sub', 'dom', 'unknown'], description: '这句话是谁说的' },
    role: { type: 'string', enum: ['user', 'assistant'], description: '来源角色' },
    fields: { type: 'object', description: '结构化字段（数值/枚举，抽不到为空对象）' },
    summary: { type: 'string', description: '原始摘要' },
    frameworkVersion: { type: 'string', description: '该条按哪个方法论版本归类' },
    rekeyedFrom: { type: 'string', description: '分类表改过、这条记录被读侧换到规范键时的原 id；subtype/fields 仍是按原分类抽的（读侧没有原文，不重抽）' },
  },
}

const PROFILE_OUTPUT = {
  type: 'object',
  description: '长期画像结论（只含结论，不含原文）',
  properties: {
    weight: { type: 'object', description: 'latestKg / avg7d / trendKg / targetDelta / measuredAt / samples' },
    release: { type: 'object', description: 'state / holdDays / limitDays / lastReleaseAt / tension' },
    violations: { type: 'object', description: 'confess / caught / unknown / total' },
    health: { type: 'object', description: 'flags[] 健康异常标记' },
    counts: { type: 'object', description: 'facts / sessions / weightSamples' },
    frameworkVersion: { type: 'string', description: '画像覆盖到的记录里最大的口径版本（按 semver，不按落盘顺序）' },
    updatedAt: { type: 'string', description: '画像时间戳：结论所依据的数据最后变化的时刻（跨日重算时间字段、或热更新口径值都不改写它）' },
    stale: { type: 'boolean', description: 'true 表示存量快照不是按现口径出的（口径版本换了，或同一版本号下关键词/分类/分类法被改过，或那一行的印章没盖齐缺 subtypes/extractor）：这份结论是读侧按现有事实重算的，不是快照原文' },
    staleFrameworkVersion: { type: 'string', description: '快照里记的旧口径版本（stale 时给出）' },
    expectedFrameworkVersion: { type: 'string', description: '当前代码的口径版本（stale 时给出）' },
    staleReasons: { type: 'array', items: { type: 'string' }, description: 'stale 时说明是哪一项口径变了：taxonomy（分类法版本）/ version（口径版本）/ categories（分类或关键词）/ subtypes（二级细分口径）/ extractor（抽数版本）/ framework（框架正文）/ rules（看不出是哪一项：印章缺失或半截，或者窄印章缺 subtypes/extractor）' },
  },
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['active', 'scope', 'total', 'returned', 'truncated', 'dropped', 'records', 'latest', 'memory'],
  properties: {
    active: { type: 'boolean', description: '台账在本会话是否开启' },
    scope: { type: 'string', enum: ['session', 'global'], description: '本次查询的范围' },
    total: { type: 'integer', description: '本次范围内过滤后命中的记录条数（上限截断前）；已因容量淘汰的记录早已不在范围内，不计入' },
    returned: { type: 'integer', description: '本次实际返回的记录条数（records + latest），恒有 total = returned + truncated' },
    truncated: { type: 'integer', description: '本次命中因上限未返回的条数（时间线的 limit，或 latest 的分类快照口径），恒等于 total - returned；不含容量淘汰' },
    dropped: { type: 'integer', description: '本会话台账超过容量（maxRecords）后淘汰的最旧记录数，与本次返回无关、不计入 truncated；global 读库不受容量限制，恒为 0' },
    records: { type: 'array', items: RECORD_SCHEMA, description: '按时间升序的记录' },
    latest: { type: 'array', items: RECORD_SCHEMA, description: '各分类最新一条（latest 模式）' },
    profile: PROFILE_OUTPUT,
    memory: {
      type: 'object',
      description: '跨会话记忆状态：status 为 ready 时 facts/sessions 可用',
      properties: {
        status: { type: 'string', description: 'idle / opening / ready / failed / closed / disabled' },
        facts: { type: 'integer', description: '已入库记录数' },
        sessions: { type: 'integer', description: '已入库会话数' },
        error: { type: 'string', description: '不可用时的原因' },
        reason: { type: 'string', description: '不可用时的可读原因' },
      },
    },
    // 只在 `scope: "global"` 的结果上出现（session 结果不带，也不在 required 里）：
    // `readMerged` 的远端小结原样透传，记录本身一个远端字段都不加。
    remote: {
      type: 'object',
      description: '远端合并小结：status 为 ok 时 merged/remoteOnly/conflict/rejected 说明两源如何合并；disabled 表示远端关着（默认），其余为降级状态。记录本身不含任何远端字段。',
      properties: {
        status: { type: 'string', enum: ['ok', 'unreachable', 'timeout', 'bad-response', 'disabled', 'open-circuit'], description: '远端这一次的结果' },
        returned: { type: 'integer', description: '远端返回的条数' },
        merged: { type: 'integer', description: '两边都有、内容一致、采用本地那份的条数' },
        remoteOnly: { type: 'integer', description: '只有远端有、补进结果的条数' },
        conflict: { type: 'integer', description: '两边都有但内容不一致、按本地优先的条数' },
        rejected: { type: 'integer', description: '远端单条读不回来、被丢弃的条数' },
      },
    },
  },
}

/**
 * Validate one `life_ledger` call's arguments.
 *
 * @param {unknown} args - raw model arguments.
 * @param {object} config - resolved plugin config.
 * @returns {object} the normalized query.
 * @throws {Error} on an unknown category, subtype, role, scope, version, bound or limit.
 */
function readQuery(args, config) {
  const input = typeof args === 'object' && args !== null ? args : {}
  let category
  if (input.category !== undefined && input.category !== null && input.category !== '') {
    if (typeof input.category !== 'string') throw new Error('category must be a string')
    const known = config.categories.some(rule => rule.id === input.category)
    if (!known) {
      throw new Error(`unknown category "${input.category}"; known: ${config.categories.map(rule => rule.id).join(', ')}`)
    }
    category = input.category
  }
  let subtype
  if (input.subtype !== undefined && input.subtype !== null && input.subtype !== '') {
    if (typeof input.subtype !== 'string') throw new Error('subtype must be a string')
    if (!KNOWN_SUBTYPES.has(input.subtype)) {
      throw new Error(`unknown subtype "${input.subtype}"; see the category/subtype table in the ledger documentation`)
    }
    subtype = input.subtype
  }
  let role
  if (input.role !== undefined && input.role !== null && input.role !== '') {
    if (input.role !== 'user' && input.role !== 'assistant') throw new Error('role must be "user" or "assistant"')
    role = input.role
  }
  let scope = 'session'
  if (input.scope !== undefined && input.scope !== null && input.scope !== '') {
    if (input.scope !== 'session' && input.scope !== 'global') throw new Error('scope must be "session" or "global"')
    scope = input.scope
  }
  let version
  if (input.version !== undefined && input.version !== null && input.version !== '') {
    if (typeof input.version !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.-]*$/u.test(input.version)) {
      throw new Error('version must be a frameworkVersion string such as "1.0.0"')
    }
    version = input.version
  }
  let limit
  if (input.limit !== undefined && input.limit !== null) {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 200) {
      throw new Error('limit must be an integer in 1..200')
    }
    limit = input.limit
  }
  if (input.latest !== undefined && input.latest !== null && typeof input.latest !== 'boolean') {
    throw new Error('latest must be a boolean')
  }
  if (input.profile !== undefined && input.profile !== null && typeof input.profile !== 'boolean') {
    throw new Error('profile must be a boolean')
  }
  return {
    category,
    subtype,
    role,
    scope,
    version,
    fromMs: boundToMillis(input.from, 'from'),
    toMs: boundToMillis(input.to, 'to'),
    limit: limit ?? 20,
    latest: input.latest === true,
    profile: input.profile === true,
  }
}

/** Projection/fact record → model-facing record payload. */
function wireRecord(record, config, sessionId) {
  return {
    seq: record.seq,
    time: record.time,
    sessionId: record.sessionId ?? sessionId,
    category: record.category,
    label: labelOf(config, record.category),
    subtype: record.subtype,
    subtypeLabel: subtypeLabel(record.category, record.subtype),
    about: record.about,
    role: record.role,
    fields: record.fields,
    summary: record.summary,
    frameworkVersion: record.frameworkVersion,
    // 换过键的记录把原 id 一起交出去：subtype/fields 是按那个分类抽的，标签却出自新分类，
    // 不说明出处就是把两次归类念成一次。键没换过的记录不带这个键——`undefined` 过不了
    // Host 的无损 JSON 校验（整次调用会判 INVALID_TOOL_OUTPUT）。
    ...(typeof record.rekeyedFrom === 'string' && record.rekeyedFrom !== ''
      ? { rekeyedFrom: record.rekeyedFrom }
      : {}),
  }
}

/**
 * Human-readable rendering of one query result.
 *
 * 标签不在这里查：每条记录的 `label` 已由 `wireRecord` 按发起这次调用的那份快照落定，
 * 渲染只念 `value` 里的值。`render` 跑在 `execute` 之外，它若自己再取一份配置，就是
 * 同一份结果里的第二份快照——两代口径又会见面。
 */
function renderResult(value) {
  const scopeLabel = value.scope === 'global' ? '跨会话' : '本会话'
  const lines = [`生活台账（开启 · ${scopeLabel}）：符合条件 ${value.total} 条，本次返回 ${value.returned} 条。`]
  if (typeof value.profile === 'object' && value.profile !== null) {
    lines.push('画像（结论，不含原文）：')
    for (const line of profileLines(value.profile)) lines.push(line)
  }
  if (value.memory !== undefined && value.memory.status !== 'ready') {
    lines.push(`跨会话记忆：${value.memory.reason ?? value.memory.error ?? value.memory.status}`)
  }
  if (value.dropped > 0) {
    lines.push(`台账超过容量，最旧 ${value.dropped} 条已丢弃；缩小时间范围可看到更近的记录。`)
  }
  if (value.truncated > 0) {
    lines.push(`另有 ${value.truncated} 条命中未返回（limit 上限或 latest 快照口径）；要全量时加大 limit、缩小时间范围或去掉 latest。`)
  }
  for (const record of value.records) {
    const fields = record.fields === undefined || Object.keys(record.fields).length === 0 ? '' : ` ${JSON.stringify(record.fields)}`
    const where = value.scope === 'global' && record.sessionId !== undefined ? `${record.sessionId} · ` : ''
    lines.push(
      `- ${record.time} [${record.label}/${record.subtype} · ${record.about} · ${record.role}] ${record.summary}${fields} (${where}seq ${record.seq} · v${record.frameworkVersion})`,
    )
  }
  if (value.latest.length > 0) {
    lines.push('各分类最新：')
    for (const record of value.latest) {
      lines.push(`- ${record.label}/${record.subtype}（${record.time}）${record.summary} (seq ${record.seq} · v${record.frameworkVersion})`)
    }
  }
  if (value.total === 0) lines.push('没有命中记录：换个分类、放开时间范围，或让用户先聊几句再查。')
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * `render` 的兜底：认不出的结果原样透传，不吞。
 *
 * 渲染只认 `renderResult` 那一种形状。走到别的形状（新一代的字段、半截的值、上游改过的
 * 结构）时，旧写法回一句"result could not be rendered"就完了——查询明明跑成功了，模型
 * 却拿到一句空话，只能重查或者凭记忆复述数字，而这正是工具存在的理由。所以兜底把整份值
 * 序列化念出去：排版丢了，数据不丢。
 *
 * @param {unknown} value - the tool result the Host asked to render.
 * @returns {{type: string, text: string}[]} the rendered blocks.
 */
export function renderLedgerResult(value) {
  try {
    return renderResult(value)
  } catch {
    let payload
    try {
      payload = JSON.stringify(value)
    } catch {
      payload = String(value)
    }
    return [{
      type: 'text',
      text: `life_ledger: 这一份结果的形状渲染器不认识，原样透传（未排版，数据完整）：\n${payload}`,
    }]
  }
}

/* ------------------------------------------------------------------------- *
 * 期三：差事本（登记 / 核销 / 改口 / 到点推送）与先例注入
 *
 * 数据层在 `lib/tasks.js`（一张本子一个域）与 `lib/verdicts.js`（另一张本子另一个
 * 域），这里只做三件接线活：把四个 action 挂到工具上、把差事与先例织进每轮的注入段、
 * 把带时限的差事挂到 DSH 的定时器上。
 *
 * 推送走 `ctx.schedule`，调用全部经 `createTaskPusher` 这一层：它接受任何有
 * `list`/`create`/`edit` 的服务（测试拿伪造的实现就行），所以闹钟的创建、拆除、改口
 * 重建都能离线验，不需要真起一个 Host。
 * ------------------------------------------------------------------------- */

/** 差事工具名。和查询工具分开：一张本子一个口子，参数也不一样。 */
export const TASK_TOOL_NAME = 'life_ledger_task'

/** 目标查询工具名。只读：登记与结项仍走命令与设置页。 */
export const GOAL_TOOL_NAME = 'life_ledger_goal'

/** 认知查询/纠正工具名。 */
export const COGNITION_TOOL_NAME = 'life_ledger_cognition'

/** 四个 action。没有第五个——撤销不在本系统里。 */
export const TASK_ACTIONS = Object.freeze(['register', 'complete', 'amend', 'list'])

/**
 * 命令首词：`/life-ledger export foo` 里 Host 给的 rawInput 是 " export foo"
 * （前导空格 + 整段参数，见 `parseCommand`），所以路由看首词，不看整串。
 * 纯函数，提出来只为让回归测试钉住它——逻辑只有一行。
 */
export function subcommandOf(rawInput) {
  const word = String(rawInput ?? '').trim().toLowerCase()
  return word.split(/\s+/u)[0] ?? ''
}

/**
 * 检索参数：最后一个纯数字词算条数（ clamp 1..100），其余拼起来是查询。
 * 关键词本身含数字（如 70.3）不受影响，因为条数只认末尾那一个。
 * 纯函数，提出来只为让回归测试钉住边界——"search 10" 是查"10"不是 10 条。
 */
export function searchArgs(rest) {
  const tokens = String(rest ?? '').trim().split(/\s+/u).filter(token => token !== '')
  const tail = tokens[tokens.length - 1]
  const hasLimit = tokens.length > 1 && /^[0-9]+$/u.test(tail ?? '')
  const limit = hasLimit ? Math.min(Math.max(parseInt(tail, 10), 1), 100) : 20
  const query = hasLimit ? tokens.slice(0, -1).join(' ') : tokens.join(' ')
  return { query, limit }
}

/**
 * 参数里表示「用户明确说不设时限」的那个词。
 *
 * `deadline` 是必填的：缺这一格不是"无限期"，是"还没问"——登记前先把「盯到几点」问
 * 出来（§4.2）。所以缺省报错而不是替它填 null。
 */
export const DEADLINE_NONE = 'none'

/**
 * 闹钟标题的前缀 + 差事 id：闹钟与本子上那一行的对应关系全在标题里，不另存一张表。
 *
 * 存表就要维护表：进程重启、HMR 重挂、面板里手删过一条，表都会和 Host 的真实清单对
 * 不上。标题是 Host 那边稳定存在的字段（`title` 必填、去空格、非空），靠它回找比靠
 * 内存可靠。
 */
export const SCHEDULE_TITLE_PREFIX = 'life-ledger:task:'

/** 回找闹钟时一次读多少条 Host 任务（`list` 的上限就是 500）。 */
const SCHEDULE_SCAN_LIMIT = 500

/** 闹钟标题里认出这条闹钟属于哪个差事；不是本插件的返回 null。 */
function taskIdOfScopeTitle(title) {
  if (typeof title !== 'string' || !title.startsWith(SCHEDULE_TITLE_PREFIX)) return null
  const taskId = title.slice(SCHEDULE_TITLE_PREFIX.length)
  return taskId === '' ? null : taskId
}

/** 任意时间入参 → ISO 串；读不出来返回 null（比较时限时按"对不上"处理）。 */
function isoOrNull(value) {
  if (typeof value === 'string' && value.trim() !== '') {
    const ms = Date.parse(value)
    if (!Number.isNaN(ms)) return new Date(ms).toISOString()
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString()
  return null
}

/** 一处时刻写成「11-29 18:00」，按宿主本机时区；念给人看用。 */
function clockText(value) {
  const iso = isoOrNull(value)
  if (iso === null) return ''
  const date = new Date(iso)
  const pad = number => String(number).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 时限离现在多远，人话。 */
function distanceText(deadline, nowMs) {
  const ms = Date.parse(deadline)
  if (Number.isNaN(ms) || Number.isNaN(nowMs)) return ''
  const minutes = Math.round(Math.abs(ms - nowMs) / 60_000)
  if (minutes < 60) return `${Math.max(minutes, 1)} 分钟`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours} 小时`
  return `${Math.round(hours / 24)} 天`
}

/**
 * 到点推送投进去的那句话。
 *
 * 纯文字、用户的声口（§4.8）：不甩链接、不带卡片、不铺垫。这条消息进的是会话，模型
 * 接令开口——所以它是"叫她开口"的指令，不是发给用户的文案本身。
 *
 * @param {object} task - 本子上的一行。
 * @returns {string} 投递文案。
 */
export function reminderPrompt(task) {
  const content = String(task?.taskContent ?? '').trim()
  const said = typeof task?.quote === 'string' ? task.quote.trim() : ''
  const lines = [`到点了：${content || '那条差事'}还欠着，时限就是现在。`]
  if (said !== '') lines.push(`布置的时候原话是「${said}」。`)
  lines.push('不垫场，直接开口收。交没交、几时交，问清楚；答不上来就按没交判。')
  return lines.join('\n')
}

/**
 * 这条差事此刻算不算逾期。
 *
 * 状态是派生的（`scanOverdue` 每轮翻一次），但读侧不该只信存下来的那个字符串：一行
 * 的时限明明过去了、状态还停在 `pending`（刚改过口、扫描还没跑到），念成"还剩负数"
 * 就是把欠账说成没欠。所以这里按"时限到了 + 没核销"当场判一遍，与写侧同一条口径
 * （严格小于；无时限永远不算逾期）。
 *
 * @param {object} task - 本子上的一行。
 * @param {number} nowMs - 此刻。
 * @returns {boolean} 是否逾期。
 */
function isOverdue(task, nowMs) {
  if (task === null || typeof task !== 'object') return false
  if (task.status === 'completed') return false
  if (task.deadline === null || task.deadline === undefined) return false
  const deadlineMs = Date.parse(task.deadline)
  if (Number.isNaN(deadlineMs) || Number.isNaN(nowMs)) return false
  return deadlineMs < nowMs
}

/** 还没交差的差事：逾期在前，其余按时限，无时限垫底。 */
function orderForBlock(tasks, nowMs) {
  const rank = task => (isOverdue(task, nowMs) ? 0 : task.deadline === null ? 2 : 1)
  return listPending(tasks).sort((left, right) => rank(left) - rank(right))
}

/**
 * 差事摘要（注入段里的一块）：待办与逾期，逾期置顶。
 *
 * 无档位（§4.3）：有逾期就是每轮都在，没有开关可以关掉它。别的会话的逾期只报条数，
 * 不把别人的差事端到这一桌来——差事在哪布置就在哪催，推送也是投回那个会话。
 *
 * @param {{tasks?: object[], sessionId?: string, now?: Date|string}} options - 全本差事、本会话、此刻。
 * @returns {string} 注入文案；没有可说的返回空串。
 */
export function renderTaskBlock({ tasks = [], sessionId = '', now = new Date() } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now)
  const rows = Array.isArray(tasks) ? tasks : []
  const mine = orderForBlock(rows.filter(task => task.sessionId === sessionId), nowMs)
  const elsewhere = orderForBlock(rows.filter(task => task.sessionId !== sessionId), nowMs).filter(task => isOverdue(task, nowMs))
  if (mine.length === 0 && elsewhere.length === 0) return ''
  const overdue = mine.filter(task => isOverdue(task, nowMs))
  const lines = ['## 差事本（每轮都在，没有开关）']
  if (overdue.length > 0) {
    lines.push(`逾期 ${overdue.length} 条：${overdue.map(task => task.taskContent).join('；')}`)
  } else if (mine.length > 0) {
    lines.push(`没有逾期的差事，手上还盯着 ${mine.length} 条。`)
  }
  for (const task of mine) {
    const when = task.deadline === null ? '不限时' : clockText(task.deadline)
    const late = isOverdue(task, nowMs)
    const tail = task.deadline === null
      ? '（永远不算逾期，但一直挂着）'
      : late
        ? `（已逾期 ${distanceText(task.deadline, nowMs)}）`
        : `（还剩 ${distanceText(task.deadline, nowMs)}）`
    lines.push(`- ${late ? '逾期' : '在盯'}｜${task.taskContent}｜${when}${tail}`)
  }
  if (elsewhere.length > 0) {
    lines.push(`别的会话还有 ${elsewhere.length} 条逾期（它们的账在它们那桌，这里只报个数）。`)
  }
  lines.push('差事只判两头：交了、没交。没交就把时限和没交这件事一起摆出来，别替用户圆场。')
  return lines.join('\n')
}

/** 每堆先例最多端上来几条（§4.4 的"最近 5 条"）。 */
export const PRECEDENT_LIMIT = 5

/**
 * 三堆各取最近 N 条先例。
 *
 * 归堆看**错在哪**（懒 / 坏 / 拖），不看差事种类；这次该归哪堆由当场判定，所以三堆都
 * 端出来，而不是替模型先挑一堆。`recall` 一般是裁决先例库的 `recallByType`。
 *
 * @param {(caseType: string, limit: number) => object[]} recall - 按堆取先例。
 * @param {{limit?: number}} [options] - 每堆几条（默认 {@link PRECEDENT_LIMIT}）。
 * @returns {{caseType: string, verdicts: object[]}[]} 三堆，含空的那几堆。
 */
export function recallGroups(recall, { limit = PRECEDENT_LIMIT } = {}) {
  return CASE_TYPES.map(caseType => ({ caseType, verdicts: recall(caseType, limit) }))
}

/**
 * 先例注入（注入段里的一块）：新违规发生时，把同类旧裁决端上来。
 *
 * 参考制不是判例法（§4.4）：先例只封底不封顶，判多重当场定，也允许自创一条。所以这
 * 一块的抬头就把话说明白——「参考，不是硬约束」，免得模型把它当成本次必须照抄的判
 * 决值。
 *
 * @param {{record?: object, groups?: {caseType: string, verdicts: object[]}[]}} options -
 *   触发这一块的那条记录、以及按 caseType 归堆的旧裁决。
 * @returns {string} 注入文案；没有同类旧裁决时返回空串。
 */
export function renderPrecedentBlock({ record = null, groups = [] } = {}) {
  const filled = (Array.isArray(groups) ? groups : [])
    .filter(group => Array.isArray(group?.verdicts) && group.verdicts.length > 0)
  if (filled.length === 0) return ''
  const lines = ['## 先例（参考，不是硬约束）']
  const trigger = typeof record?.summary === 'string' && record.summary !== ''
    ? `最近一条是违规（${record.summary}，${clockText(record.time)}）。`
    : '最近一条是违规。'
  lines.push(`${trigger}同类旧裁决端上来，判多重当场定；想在先例之外自创一条也行。`)
  for (const group of filled) {
    const label = CASE_TYPE_LABELS[group.caseType] ?? group.caseType
    for (const verdict of group.verdicts) {
      const rule = typeof verdict.ruleReference === 'string' && verdict.ruleReference !== ''
        ? `（依据 ${verdict.ruleReference}）`
        : '（自创，未引规矩）'
      lines.push(`- ${label}｜${clockText(verdict.createdAt)}：${verdict.reason} → ${verdict.punishment}${rule}`)
    }
  }
  lines.push('先例只用来对齐狠劲，不是判例法：用户不该算出「反正就这一下」。')
  return lines.join('\n')
}

/* ------------------------------------------------------------------------- *
 * 期二·写侧：记罚当场写一张裁决卡（§4.4）
 *
 * 账本是被动的：一条「扣 2 分」的回复由 fold 折成 `accounting` 记录，记的是
 * `delta`，记不下「错在哪」——那是模型的当场裁决（懒 / 坏 / 拖），数据层不猜。
 * 所以裁决卡走两步：
 *
 * 1. 模型在它记账那一次工具调用里把这四格带上（`readVerdictCall` 校验）；
 * 2. 这一轮 `turn/end` 时，找到这一轮真正落下的记罚记录（`accounting` 且
 *    `delta ≠ 0`），用**那条记录的 seq** 当事件身份写卡（`verdictDraftOf`）。
 *
 * 为什么不在工具调用里直接写：一条回复的 seq 要等它进日志才定得下来，工具跑的时候
 * 那句话还没落地。等一轮，卡才有事件身份；`verdictId` 由 `sessionId + seq` 派生，
 * 同一轮重放（重试、重挂、重放日志）拿到同一个 id，`recordVerdict` 因此幂等。
 *
 * 为什么参数挂在差事本工具上：`life_ledger` 是查询口，它的参数集在
 * `scripts/host-smoke.mjs` 里逐字钉死（`Object.keys(parameters.properties)`）；而记罚
 * 与「加一笔差事」本来就是同一句话（扣分 + 加任务），模型手上能带参数的那次记账调用
 * 就是它。四格全是可选的：不带 `caseType` 就什么都不写——只有模型明确判了「错在哪」
 * 才落卡。
 * ------------------------------------------------------------------------- */

/**
 * 四个可选参数的声明，挂到差事本工具上。
 *
 * 全都是可选的：不记罚的登记（单纯派活）照旧不带它们，`additionalProperties: false`
 * 也不因此放宽——多给一格仍是拼错了。
 */
export const VERDICT_PARAMETERS = Object.freeze({
  caseType: {
    type: 'string',
    enum: [...CASE_TYPES],
    description: '这次惩戒错在哪：lazy 没做 / fake 报假 / late 超时。带上它才会写裁决卡；单纯派活别带。',
  },
  reason: {
    type: 'string',
    description: '因为什么（写清楚是哪件事没做 / 哪句话是假的 / 什么时间该交没交）。带 caseType 时必填。',
  },
  punishment: {
    type: 'string',
    description: '判了什么（例如「扣 2 分 + 加跑 3 公里」）。带 caseType 时必填。',
  },
  ruleReference: {
    type: 'string',
    description: '依据哪条规矩；自创裁决不引规矩就留空（裁决卡里记 null）。',
  },
})

/** 带上 `caseType` 时还必须给的两格：卡上「因为什么、判了什么」缺一不可。 */
const VERDICT_REQUIRED_FIELDS = Object.freeze(['reason', 'punishment'])

/**
 * 校验一次工具调用里的裁决四格，返回归一后的草稿。
 *
 * @param {unknown} args - 原始工具参数。
 * @returns {{caseType: string, reason: string, punishment: string, ruleReference: string|null}|undefined}
 *   归一后的草稿；没给 `caseType` 时是 `undefined`（＝这次不写卡）。
 * @throws {Error} `caseType` 不在枚举里，或者给了 `caseType` 却漏了 reason / punishment。
 */
export function readVerdictCall(args) {
  const input = typeof args === 'object' && args !== null ? args : {}
  if (input.caseType === undefined || input.caseType === null || input.caseType === '') {
    // 没判「错在哪」就不写卡。其余三格给了也不猜：猜出来的先例比没先例更坏。
    return undefined
  }
  if (typeof input.caseType !== 'string' || !CASE_TYPES.includes(input.caseType)) {
    throw new Error(
      `caseType must be one of ${CASE_TYPES.join(', ')}（错在哪：没做 / 报假 / 超时），got ${JSON.stringify(input.caseType)}`,
    )
  }
  for (const key of VERDICT_REQUIRED_FIELDS) {
    if (typeof input[key] !== 'string' || input[key].trim() === '') {
      throw new Error(`${key} is required when caseType is given（裁决卡要写清楚因为什么、判了什么）`)
    }
  }
  if (input.ruleReference !== undefined && input.ruleReference !== null && typeof input.ruleReference !== 'string') {
    throw new Error('ruleReference must be a string')
  }
  const rule = typeof input.ruleReference === 'string' ? input.ruleReference.trim() : ''
  return {
    caseType: input.caseType,
    reason: input.reason.trim(),
    punishment: input.punishment.trim(),
    // 自创裁决不引规矩：空串与省略都记成 null（schema 只认 string | null）。
    ruleReference: rule === '' ? null : rule,
  }
}

/**
 * 这一轮落下的那条记罚记录：`accounting` 且 `delta ≠ 0`，取 seq 最大的那条。
 *
 * 为什么只认 `accounting`：`violation` 记的是「违规类型」（坦白 / 瞒报），分记在
 * `accounting` 的 `delta` 里（§11 / §12）。一张裁决卡对应的是「扣了几分」那一笔，
 * 所以锚在带分的记录上；同一个回合扣了两笔就取最后一笔（最新那一判）。
 *
 * @param {readonly object[]} records - 本会话（或本会话属主的）记录，按时间升序。
 * @param {{fromSeq?: number}} [options] - `fromSeq`：只认这一轮里的记录（含该 seq）。
 * @returns {object|null} 记罚记录；这一轮没有就 `null`。
 */
export function penaltyRecordOf(records, { fromSeq = 0 } = {}) {
  const rows = Array.isArray(records) ? records : []
  const floor = Number.isInteger(fromSeq) ? fromSeq : 0
  let newest = null
  for (const record of rows) {
    if (record?.category !== 'accounting') continue
    const delta = record?.fields?.delta
    if (typeof delta !== 'number' || delta === 0) continue
    if (!Number.isInteger(record?.seq) || record.seq < floor) continue
    if (newest === null || record.seq >= newest.seq) newest = record
  }
  return newest
}

/**
 * 裁决草稿：把「模型的当场裁决」钉到「这一轮的记罚事件」上。
 *
 * 事件身份只从这里来——`sessionId` + `record.seq`。所以同一轮重复触发（重放、重试）
 * 得到同一个 `verdictId`，落库幂等；而不同轮的同一句话是不同的事件，各留一张卡。
 *
 * @param {{sessionId?: string, record?: object|null, call?: object}} options - 会话、记罚记录、裁决四格。
 * @returns {object|null} 交给 `recordVerdict` / `verdicts.record` 的草稿；没有 `caseType` 时为 `null`。
 */
export function verdictDraftOf({ sessionId, record = null, call = undefined } = {}) {
  if (call === undefined || call === null || typeof call.caseType !== 'string') return null
  if (record === null || typeof record !== 'object') return null
  const seq = record.seq
  if (!Number.isInteger(seq) || seq < 0) return null
  return {
    sessionId,
    sourceEventRef: { sessionId, seq },
    caseType: call.caseType,
    reason: call.reason,
    punishment: call.punishment,
    ruleReference: typeof call.ruleReference === 'string' ? call.ruleReference : null,
  }
}

/**
 * 账桌的正文（只读，给面板念的）。
 *
 * 三块，按用户最在意什么排（§8.1）：欠账、案底、赏罚。面板按这三行抬头切段渲染，所以抬头
 * 是固定的方括号词。全部只读——这里没有、也不该有能核销的按钮。
 *
 * @param {{tasks?: object[], verdicts?: object[], records?: object[], now?: Date|string}} options -
 *   全本差事、裁决卡、本会话台账记录。
 * @returns {string} 三段正文，抬头齐全（没有内容也留抬头和一句"没有"）。
 */
export function renderDesk({ tasks = [], verdicts = [], records = [], now = new Date() } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now)
  const owed = orderForBlock(Array.isArray(tasks) ? tasks : [], nowMs)
  const owedLines = owed.length === 0
    ? ['没欠着。']
    : owed.map(task => {
      const when = task.deadline === null ? '不限时' : clockText(task.deadline)
      const late = isOverdue(task, nowMs)
      const tail = task.deadline === null
        ? '永远不算逾期'
        : late
          ? `已逾期 ${distanceText(task.deadline, nowMs)}`
          : `还剩 ${distanceText(task.deadline, nowMs)}`
      // 原话也念出来（§8.1：欠账每条要「她布置的原话」）。本子上没记就整格省掉，不留
      // 一个空字段；原话里自带的竖线换成空格、换行压成一行，免得一条差事在面板上被
      // 读成两条、或者一行原话把后面两格挤走。
      const quote = typeof task.quote === 'string'
        ? task.quote.trim().replace(/[｜|]/gu, ' ').replace(/\s*[\r\n]+\s*/gu, ' ')
        : ''
      return `- ${late ? '逾期' : '在盯'}｜${task.taskContent}${quote === '' ? '' : `｜${quote}`}｜${when}｜${tail}`
    })
  const cards = (Array.isArray(verdicts) ? verdicts : []).slice(0, 10)
  const caseLines = cards.length > 0
    ? cards.map(card => `- ${clockText(card.createdAt)}｜${CASE_TYPE_LABELS[card.caseType] ?? card.caseType}｜${card.reason} → ${card.punishment}`)
    : (Array.isArray(records) ? records : [])
      .filter(record => record?.category === 'violation')
      .slice(-10)
      .reverse()
      .map(record => `- ${clockText(record.time)}｜${record.subtype ?? '违规'}｜${record.summary}`)
  const ledgerLines = (Array.isArray(records) ? records : [])
    .filter(record => record?.category === 'accounting')
    .slice(-10)
    .reverse()
    .map(record => {
      const fields = record?.fields ?? {}
      const delta = fields.delta === undefined ? '' : ` ${fields.delta > 0 ? '+' : ''}${fields.delta}`
      const balance = fields.balance === undefined ? '' : `，余额 ${fields.balance}`
      return `- ${clockText(record.time)}｜${record.summary}${delta}${balance}`
    })
  return [
    '【欠账】',
    ...owedLines,
    '【案底】',
    ...(caseLines.length > 0 ? caseLines : ['没有案底。']),
    '【赏罚】',
    ...(ledgerLines.length > 0 ? ledgerLines : ['这阵子账上没有进出。']),
  ].join('\n')
}

/**
 * 期三的推送层：差事 ↔ DSH 闹钟的对应关系只走标题，不另存一张表。
 *
 * 三个动作：挂（`create` `kind: 'at'`）、拆（`edit` `action: 'delete'`）、对齐
 * （`reconcile`：读一遍 Host 清单，该拆的拆、该挂的挂）。改口不改 id——同一行差事的
 * 时限变了，旧闹钟拆掉、按新时限重建，标题还是那一个，所以错开两代也不会留下两个闹钟
 * （§4.2 不许冤枉：时限改了，铃也得跟着改）。
 *
 * 服务从 `schedule` 参数拿：可以是一个服务对象，也可以是一个返回服务的函数（Cordis 的
 * 可选注入是异步挂上的，用函数取"现在那一个"）。测试给伪造的实现即可。
 *
 * @param {{schedule?: object|Function|null, logger?: object, clock?: Function}} [options] - 依赖。
 * @returns {object} 推送层句柄。
 */
export function createTaskPusher({ schedule = null, logger = undefined, clock = () => new Date() } = {}) {
  /** taskId → { id, deadline }；只是缓存，真话在 Host 的清单里。 */
  const armed = new Map()

  const serviceOf = () => {
    try {
      const service = typeof schedule === 'function' ? schedule() : schedule
      return service === null || service === undefined ? null : service
    } catch {
      // 取服务这一步也不许把调用方带崩：拿不到就是"这台 Host 没有定时器"。
      return null
    }
  }
  const describe = cause => (cause instanceof Error ? cause.message : String(cause))
  const nowMs = () => {
    const value = clock()
    return value instanceof Date ? value.getTime() : Date.parse(value)
  }
  const titleOf = taskId => `${SCHEDULE_TITLE_PREFIX}${taskId}`

  /** Host 清单里属于本插件的那些闹钟。读不到就抛——调用方决定是降级还是报错。 */
  const scan = async (service) => {
    if (typeof service.list !== 'function') return []
    const page = await service.list({ limit: SCHEDULE_SCAN_LIMIT })
    const items = Array.isArray(page?.items) ? page.items : []
    return items
      .map(item => ({ id: item?.id, title: item?.title, scheduledAt: item?.scheduledAt, taskId: taskIdOfScopeTitle(item?.title) }))
      .filter(item => item.taskId !== null && typeof item.id === 'string')
  }

  /**
   * 把本子上「该有闹钟的差事」与 Host 上的闹钟对齐。
   *
   * - 带时限、还没核销 → 该有一个，`scheduledAt` 就是时限；
   * - 核销了 / 改成无时限 / 差事不在本子上 → 不该有，拆；
   * - 时限改口 → `scheduledAt` 对不上，拆了按新时限重建。
   *
   * 已经对上的一律不动（幂等）：每轮跑一次也不会把铃重挂一遍。
   *
   * @param {object[]} tasks - 全本差事。
   * @param {{actorSessionId?: string}} [options] - 记账用的会话 id（Host 的 `create` 第二个参数）。
   * @returns {Promise<{status: string, armed?: number, disarmed?: number, failed?: object[], reason?: string}>} 结果。
   */
  const reconcile = async (tasks, { actorSessionId = undefined } = {}) => {
    const service = serviceOf()
    if (service === null) return { status: 'skipped', reason: 'schedule 服务没有挂上（这份 Host 没有定时器）' }
    const rows = Array.isArray(tasks) ? tasks : []
    /** 该有闹钟的差事：taskId → 规范化后的时限。 */
    const wanted = new Map()
    for (const task of rows) {
      if (task === null || typeof task !== 'object') continue
      if (task.status === 'completed') continue
      const at = isoOrNull(task.deadline)
      if (at === null) continue
      wanted.set(task.taskId, at)
    }
    let found
    try {
      found = await scan(service)
    } catch (cause) {
      return { status: 'failed', reason: `读不到 Host 的闹钟清单：${describe(cause)}` }
    }
    let removed = 0
    let posted = 0
    const failed = []
    /** 已经认下的差事：同一条差事只留一个铃，多出来的按拆处理。 */
    const adopted = new Set()
    // 拆：本插件的闹钟里，差事不该再有闹钟（核销 / 改成不限时 / 本子上没有）、时限改口
    // 的，以及同一条差事多出来的那一个。
    for (const item of found) {
      const want = wanted.get(item.taskId)
      const same = want !== undefined && isoOrNull(item.scheduledAt) === want && !adopted.has(item.taskId)
      if (same) {
        // 对得上：认下它，别重建（这是"重启后不重复挂"的那一步）。
        adopted.add(item.taskId)
        armed.set(item.taskId, { id: item.id, deadline: want })
        continue
      }
      try {
        await service.edit({ id: item.id, action: 'delete' })
        // 拆掉的是"多余的那一个"时，已经认下的那个还要留着：对应关系只按差事记一次。
        if (!adopted.has(item.taskId)) armed.delete(item.taskId)
        removed += 1
      } catch (cause) {
        if (!adopted.has(item.taskId)) armed.delete(item.taskId)
        failed.push({ taskId: item.taskId, reason: `拆不掉旧闹钟：${describe(cause)}` })
      }
    }
    // 挂：该有、但清单里没有（或是刚拆完要重建）的。
    for (const [taskId, at] of wanted) {
      const known = armed.get(taskId)
      if (known !== undefined && known.deadline === at) continue
      const task = rows.find(row => row?.taskId === taskId)
      if (task === undefined) continue
      if (Date.parse(at) <= nowMs()) {
        // 时限已经过去：没有未来发生可挂。到点这件事由每轮的注入段说，不补一个立即投递。
        continue
      }
      try {
        const created = await service.create({
          title: titleOf(taskId),
          prompt: reminderPrompt(task),
          timing: { kind: 'at', at },
          target: { kind: 'session', sessionId: task.sessionId },
        }, actorSessionId)
        if (typeof created?.id !== 'string') {
          failed.push({ taskId, reason: 'Host 建了闹钟但没给出 id' })
          continue
        }
        armed.set(taskId, { id: created.id, deadline: at })
        posted += 1
      } catch (cause) {
        const reason = describe(cause)
        logger?.warn?.('life-ledger: 差事的闹钟挂不上（%s）：%s', taskId, reason)
        failed.push({ taskId, reason })
      }
    }
    return { status: failed.length > 0 ? 'partial' : 'ok', armed: posted, disarmed: removed, failed }
  }

  return {
    /** 现在这一个服务挂上没挂上。 */
    get available() {
      return serviceOf() !== null
    },
    /** 内存里的对应关系（诊断用；真话在 Host 清单里）。 */
    listArmed() {
      return [...armed.entries()].map(([taskId, value]) => ({ taskId, ...value }))
    },
    reconcile,
    /** 插件卸载：闹钟留在 Host 上（它们是耐久的，重启后照样该响），只放掉内存里的缓存。 */
    close() {
      armed.clear()
    },
  }
}

/** 校验一条 action 参数，返回归一后的调用；不合法就抛。 */
function readTaskCall(args) {
  const input = typeof args === 'object' && args !== null ? args : {}
  const action = input.action
  if (typeof action !== 'string' || !TASK_ACTIONS.includes(action)) {
    throw new Error(`action must be one of ${TASK_ACTIONS.join(', ')}`)
  }
  const call = { action, taskId: undefined, taskContent: undefined, quote: undefined, deadline: undefined, note: undefined, seq: undefined, all: input.all === true, verdict: readVerdictCall(input) }
  if (action === 'list') return call
  // 登记是"从无到有"，没有 id 可给；核销与改口改的是本子上已有的一行，必须指认。
  if (action !== 'register') {
    if (typeof input.taskId !== 'string' || input.taskId.trim() === '') {
      throw new Error('taskId is required for complete and amend (it is the taskId the register/list result returned)')
    }
    call.taskId = input.taskId.trim()
  }
  if (action === 'complete') {
    if (input.note !== undefined && input.note !== null) {
      if (typeof input.note !== 'string') throw new Error('note must be a string')
      call.note = input.note
    }
    return call
  }
  // amend 与 register 都要看内容与时限，只是 amend 允许只改一项。
  if (input.taskContent !== undefined && input.taskContent !== null) {
    if (typeof input.taskContent !== 'string' || input.taskContent.trim() === '') {
      throw new Error('taskContent must be a non-empty string')
    }
    call.taskContent = input.taskContent.trim()
  }
  if (input.quote !== undefined && input.quote !== null) {
    if (typeof input.quote !== 'string') throw new Error('quote must be a string')
    call.quote = input.quote
  }
  if (input.deadline !== undefined && input.deadline !== null) {
    if (typeof input.deadline !== 'string' || input.deadline.trim() === '') {
      throw new Error(`deadline must be an ISO 8601 timestamp or "${DEADLINE_NONE}" (用户明确说不设时限)`)
    }
    const raw = input.deadline.trim()
    if (raw !== DEADLINE_NONE && isoOrNull(raw) === null) {
      throw new Error(`deadline must be an ISO 8601 timestamp or "${DEADLINE_NONE}", got ${JSON.stringify(raw)}`)
    }
    call.deadline = raw === DEADLINE_NONE ? null : isoOrNull(raw)
    call.deadlineGiven = true
  }
  if (input.seq !== undefined && input.seq !== null) {
    if (!Number.isInteger(input.seq) || input.seq < 0) throw new Error('seq must be a non-negative integer')
    call.seq = input.seq
  }
  if (action === 'register') {
    if (call.taskContent === undefined) throw new Error('taskContent is required for register (差事本身那句话)')
    if (call.deadlineGiven !== true) {
      throw new Error(`deadline is required for register: an ISO 8601 timestamp, or "${DEADLINE_NONE}" when the owner said it has no deadline. 没问过就先问「盯到几点」，问到再登记。`)
    }
  }
  if (action === 'amend' && call.taskContent === undefined && call.deadlineGiven !== true) {
    throw new Error('amend needs at least one of taskContent or deadline')
  }
  return call
}

/** 一行差事出口的形状（工具结果里带着它，调用方不用再查一遍）。 */
export const TASK_WIRE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['taskId', 'sessionId', 'seq', 'taskContent', 'quote', 'issuedAt', 'deadline', 'status', 'amendCount', 'frameworkVersion'],
  properties: {
    taskId: { type: 'string', description: '差事 id（确定性 uuid，从 sessionId + seq 派生）' },
    sessionId: { type: 'string', description: '布置这条差事的会话' },
    seq: { type: 'integer', description: '登记事件序号' },
    taskContent: { type: 'string', description: '差事本身' },
    quote: { type: 'string', description: '布置时的原话' },
    issuedAt: { type: 'string', description: '布置时间（ISO 8601）' },
    deadline: { oneOf: [{ type: 'string' }, { type: 'null' }], description: '时限；null 是用户明确说不设时限（永远不算逾期）' },
    status: { type: 'string', enum: [...TASK_STATUSES], description: 'pending / overdue / completed' },
    amendCount: { type: 'integer', description: '改口次数（改口痕迹在本子上）' },
    frameworkVersion: { type: 'string', description: '登记时的口径版本' },
  },
}

/** 工具入参：四个 action 加各自要的那几格。`required` 只有 action——其余按 action 校验。 */
export const TASK_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: { type: 'string', enum: [...TASK_ACTIONS], description: 'register 登记 / complete 核销 / amend 改口 / list 列出' },
    taskId: { type: 'string', description: '差事 id（register 与 list 的结果里带着）' },
    taskContent: { type: 'string', description: '差事本身，例如「30 分钟跑步」' },
    quote: { type: 'string', description: '用户布置时的原话（照抄，不要改写）' },
    deadline: { type: 'string', description: '时限：ISO 8601（例如 "2026-11-29T22:00:00+08:00"）；用户明确说不设时限填 "none"；没问过别登记' },
    note: { type: 'string', description: '核销备注（怎么交的差）' },
    seq: { type: 'integer', description: '登记事件序号；一般不用给，缺省按这一眼的时刻派生（同一个 seq 重复登记是幂等的）' },
    all: { type: 'boolean', description: 'list 时连核销过的一起列' },
    // 记罚时的四格（§4.4）。全可选：单纯派活不带，这次就不写裁决卡。
    ...VERDICT_PARAMETERS,
  },
}

export const TASK_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['action', 'tasks', 'book'],
  properties: {
    action: { type: 'string', enum: [...TASK_ACTIONS], description: '这次调用的 action' },
    task: TASK_WIRE_SCHEMA,
    tasks: { type: 'array', items: TASK_WIRE_SCHEMA, description: '本会话的差事（list 时是全部，其余是变更后的在办）' },
    created: { type: 'boolean', description: 'register 是否真的新增了一行（false = 同一件事已经在本子上，幂等）' },
    changed: { type: 'boolean', description: '核销 / 改口是否改动了这一行' },
    schedule: {
      type: 'object',
      additionalProperties: false,
      required: ['status'],
      properties: {
        status: { type: 'string', description: 'armed / disarmed / skipped / failed / partial / ok' },
        reason: { type: 'string', description: '没挂上 / 没拆掉的原因' },
        armed: { type: 'integer', description: '这一次新建了几个闹钟' },
        disarmed: { type: 'integer', description: '这一次拆了几个闹钟' },
      },
    },
    book: {
      type: 'object',
      additionalProperties: false,
      required: ['status'],
      properties: {
        status: { type: 'string', description: 'ready / unavailable' },
        reason: { type: 'string', description: '任务本不可用的原因' },
      },
    },
  },
}

/** 一行差事 → 工具出口的那一份。 */
function wireTask(task) {
  return {
    taskId: task.taskId,
    sessionId: task.sessionId,
    seq: task.seq,
    taskContent: task.taskContent,
    quote: typeof task.quote === 'string' ? task.quote : '',
    issuedAt: task.issuedAt,
    deadline: task.deadline === null ? null : task.deadline,
    status: task.status,
    amendCount: Array.isArray(task.amendHistory) ? task.amendHistory.length : 0,
    frameworkVersion: typeof task.frameworkVersion === 'string' ? task.frameworkVersion : '',
  }
}

/** 差事工具结果的人话渲染。 */
function renderTaskResult(value) {
  const lines = []
  const book = value.book?.status ?? 'unknown'
  if (book !== 'ready') lines.push(`任务本不可用（${value.book?.reason ?? book}）。`)
  const schedule = value.schedule
  const scheduleLine = schedule === undefined ? ''
    : schedule.status === 'failed' || schedule.status === 'partial'
      ? `闹钟：${schedule.reason ?? '有一部分没对上（核销照旧记，到点推送可能不会响）'}`
      : schedule.status === 'skipped'
        ? `闹钟：${schedule.reason ?? '这次没动'}`
        : `闹钟：挂上 ${schedule.armed ?? 0} 个，拆掉 ${schedule.disarmed ?? 0} 个。`
  if (value.action === 'register') {
    lines.push(value.created === true
      ? `登记了：${value.task?.taskContent ?? ''}（${value.task?.deadline === null ? '不限时' : `盯到 ${clockText(value.task?.deadline)}`}）`
      : `这条已经在本子上了，没重复登记：${value.task?.taskContent ?? ''}`)
    // 复述是模型行为（§4.1）：注入口径，不替它写台词。
    if (value.created === true) lines.push('把这次理解织进当轮回复（盯的是什么、盯到几点），听岔了当场改口。')
  } else if (value.action === 'complete') {
    lines.push(value.changed === true ? `核销了：${value.task?.taskContent ?? ''}` : '这条早就核销过，核销记录保留第一次的。')
  } else if (value.action === 'amend') {
    lines.push(value.changed === true ? `改口了：${value.task?.taskContent ?? ''}（${value.task?.deadline === null ? '不限时' : `盯到 ${clockText(value.task?.deadline)}`}）` : '改的这一项与原来一样，没有落笔。')
  } else {
    lines.push(`本会话差事 ${value.tasks.length} 条。`)
  }
  if (scheduleLine !== '') lines.push(scheduleLine)
  for (const task of value.tasks) {
    const when = task.deadline === null ? '不限时' : clockText(task.deadline)
    lines.push(`- ${task.status}｜${task.taskContent}｜${when}｜${task.taskId}`)
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * 把 `classifyModel` 的 "provider/model" 路由拆成两段。
 *
 * 只按**第一个**斜杠拆：斜杠前面是 provider 注册名（不带斜杠），后面整段都是
 * 上游模型 id——有的模型 id 自己还带斜杠（`opencode-go/muse-spark-1.3-contributor`），
 * 再拆一次就会把路由拼错。拆不出两段的返回 `null`，由调用方按降级处理，不猜。
 *
 * @param {unknown} value - `config.classifyModel` 或一次请求里带的模型串。
 * @returns {{provider: string, model: string}|null} 拆好的路由；不合法时 `null`。
 */
export function splitClassifyModel(value) {
  const route = typeof value === 'string' ? value.trim() : ''
  if (route === '') return null
  const slash = route.indexOf('/')
  if (slash <= 0 || slash === route.length - 1) return null
  const provider = route.slice(0, slash).trim()
  const model = route.slice(slash + 1).trim()
  if (provider === '' || model === '') return null
  return { provider, model }
}

/**
 * 从一个流式 chunk 里取出可见文本。
 *
 * 宿主协议是 `{ type: 'text-delta', text }`；有的适配器给 `{ type: 'text', text }`，
 * 有的把整段内容包在 `{ content: [{ type: 'text', text }] }` 里。只收可见文本：
 * reasoning 与 tool-call 的片段一律不进抽取，免得把思考过程当成台账的字段。
 *
 * @param {unknown} chunk - 流里的一项。
 * @returns {string} 这一段要拼进去的文本；不认识时是空串。
 */
export function streamChunkText(chunk) {
  if (chunk === null || chunk === undefined) return ''
  if (typeof chunk === 'string') return chunk
  if (typeof chunk !== 'object') return ''
  if ((chunk.type === 'text-delta' || chunk.type === 'text') && typeof chunk.text === 'string') {
    return chunk.text
  }
  if (Array.isArray(chunk.content)) {
    let text = ''
    for (const block of chunk.content) {
      if (typeof block === 'string') {
        text += block
        continue
      }
      if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
        text += block.text
      }
    }
    return text
  }
  // 有些 OpenAI 兼容适配器把增量放在 `delta.text` 里。
  if (chunk.delta !== null && typeof chunk.delta === 'object' && typeof chunk.delta.text === 'string') {
    return chunk.delta.text
  }
  return ''
}

/**
 * 用运行时的 `llm` 服务造一个抽取用的 completer（`lib/classify-model.js` 的注入面）。
 *
 * 每次调用都重新读 `ctx.get('llm')` 与活配置里的 `classifyModel`：设置页热提交后
 * 不必重挂插件，服务晚挂上也能用。`llm` 是可选服务——缺失、没有 `stream()`、路由
 * 拆不开时记一次降级日志并返回空串，由 `lib/classify-model.js` 判废后回落关键词；
 * 流本身报错则抛出，同样由 `createExtractor` 收口。两种落点都不会进记账主流程。
 *
 * 流式回包按 chunk 逐段拼成完整字符串（形状见 {@link streamChunkText}），再交给
 * `parseExtractionReply` / `validateExtraction`。
 *
 * @param {object} ctx - 插件上下文（只用到可选的 `llm` 服务与 `logger`）。
 * @param {object} config - 活配置（`classifyModel` 是 "provider/model" 路由串）。
 * @returns {(request: {model?: string, systemPrompt?: string, text?: string,
 *   timeoutMs?: number, signal?: AbortSignal|null}) => Promise<string>} completer。
 */
export function createLlmCompleter(ctx, config) {
  const logger = ctx?.logger
  const warned = new Set()
  const warnOnce = (key, message, ...args) => {
    if (warned.has(key)) return
    warned.add(key)
    if (typeof logger?.warn === 'function') logger.warn(message, ...args)
  }
  const reasonOf = cause => (cause instanceof Error ? cause.message : String(cause))

  return async function complete(request = {}) {
    let llm
    try {
      llm = typeof ctx?.get === 'function' ? ctx.get('llm') : undefined
    } catch (cause) {
      warnOnce('lookup', 'life-ledger: 模型抽取降级为关键词：读取 llm 服务失败（%s）', reasonOf(cause))
      return ''
    }
    if (llm === undefined || llm === null) {
      warnOnce('missing', 'life-ledger: 模型抽取降级为关键词：llm 服务未挂载')
      return ''
    }
    if (typeof llm.stream !== 'function') {
      warnOnce('no-stream', 'life-ledger: 模型抽取降级为关键词：llm 服务没有 stream()')
      return ''
    }
    const routeValue = typeof request.model === 'string' && request.model.trim() !== ''
      ? request.model
      : config?.classifyModel
    const route = splitClassifyModel(routeValue)
    if (route === null) {
      warnOnce(`route:${String(routeValue ?? '')}`,
        'life-ledger: 模型抽取降级为关键词：classifyModel 不是 "provider/model" 路由（%s）',
        String(routeValue ?? ''))
      return ''
    }
    const system = typeof request.systemPrompt === 'string' && request.systemPrompt !== ''
      ? request.systemPrompt
      : EXTRACT_SYSTEM_PROMPT
    const prompt = typeof request.text === 'string' ? request.text : ''
    const options = {
      provider: route.provider,
      model: route.model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      temperature: 0.1,
      maxTokens: 400,
    }
    if (request.signal !== undefined && request.signal !== null) options.signal = request.signal

    let stream
    try {
      stream = llm.stream(options)
    } catch (cause) {
      throw new Error(`llm.stream() threw: ${reasonOf(cause)}`)
    }
    let reply = ''
    for await (const chunk of stream) {
      if (chunk !== null && typeof chunk === 'object' && chunk.type === 'finish') {
        const kind = chunk.reason?.kind
        if (kind === 'error' || kind === 'aborted') {
          const failure = chunk.reason?.failure
          const detail = [failure?.code, failure?.message]
            .filter(part => typeof part === 'string' && part !== '')
            .join(': ')
          throw new Error(`llm stream ended with ${kind}${detail === '' ? '' : ` (${detail})`}`)
        }
        continue
      }
      reply += streamChunkText(chunk)
    }
    if (reply.trim() === '') throw new Error('llm stream produced no text')
    return reply
  }
}

/**
 * Activate the plugin.
 *
 * @param {object} ctx - the plugin's Cordis context.
 * @param {object} rawConfig - the row's config, already validated by Cordis.
 */
export async function apply(ctx, rawConfig) {
  // Live, not a snapshot: a settings save commits new values into the
  // references this object reads, so no read below needs a restart and no
  // session log is replayed to pick one up.
  const config = liveConfig(rawConfig, ctx.logger)
  const detailPathNow = () => absoluteDetailPath(config.detailDoc)
  /**
   * 注入文件：挂载期读一次，之后每轮从这份缓存取。
   *
   * 挂载期读、而不是每轮读，是这一波的明确口径：这些文件是人设与行为约束的正本，
   * 不是每轮都在变的账。代价是文件改了要重启会话才生效——设置页那张卡的说明写的就是
   * 这一句，别让用户以为保存完就换上了。
   */
  const injectFileCache = readInjectFiles(config.injectFiles)
  const handle = await ctx.sessionProjections.register(createLedgerProjection(config))
  const ledgerOf = session => handle.stateOf(session)
  /**
   * 一份快照上的台账视图：`maxRecords` 来自调用方给的那次解析（见 `liveConfig.snapshot`）。
   *
   * 一次工具调用只该取一份快照，开头取、之后每个读都吃它——跨过 `await` 再逐字段读
   * `config` 就会把两代配置拼进同一份结果。
   */
  const ledgerViewOn = (snapshot, session) => capState(ledgerOf(session), snapshot.maxRecords)
  /**
   * 读侧台账：折叠状态一直按当前 `maxRecords` 裁过再读。
   *
   * `apply` 只在有新记录时裁剪，所以设置页把 cap 调小后，状态里的旧窗口要等
   * `旧 cap - 新 cap` 条新记录才会消失。注入段、查询工具、状态命令和跨会话写入
   * 都读这个视图，cap 一改就立即生效，不等下一次折叠（见 `capState`）。
   */
  const ledgerViewOf = session => ledgerViewOn(config.snapshot(), session)

  // Cross-session memory. `storageDomain` is optional: the plugin still works
  // (session scope + session-derived profile) when the profile does not mount
  // the storage stack, and every global read then reports why instead of
  // returning a silently partial answer.
  // The command registry is the only channel that may flip the switch, so
  // auto-on goes through it too; kept here because the listener runs later.
  let commandRuntime = null

  // 期一的任务本与期二的裁决先例库都挂在插件自己的作用域上，各是各的域、各是各的
  // 代际，跟记忆库不共生死（§4.6 双线）：记忆开关关掉，差事照样记、先例照样念。
  const verdicts = createVerdictStore({ now: () => new Date(), logger: ctx.logger })
  // 目标本是第四张本子：自己的域、自己的代际。与记忆开关无关——库关了目标还在。
  const goals = createGoalStore({ now: () => new Date(), logger: ctx.logger })
  /**
   * 行动账与执行器。
   *
   * 账是内存态的（有界、幂等、留痕）；执行器把授权判定与真正干活串起来。
   * 默认只放行 L0–L2：L0 只读、L1 建议、L2 建任务与提醒。L3 要登记范围，
   * L4 要当场批准——两者默认都不开，这是刻意的：这个插件是给人管自己的，
   * 不是给人替自己做决定的。
   */
  /**
   * 认知纠正簿（内存态）。
   *
   * 只存"哪条判断被怎么处置了"，不存判断正文——正文由事实派生，存两处只会带来
   * 两套说法。重启后簿子是空的（用户得重新驳回一次），这是刻意的：驳回是人对
   * 具体判断的反应，跨重启保留一条"你以前不认这个"反而容易错怪。
   */
  const cognitionBook = new Map()

  /** 把当前认知按纠正簿过滤/改写。 */
  const correctCognitions = (items, now) => {
    const entries = [...cognitionBook.values()]
    return entries.length === 0 ? items : applyDispositions(items, entries, { now })
  }

  const actionLog = createActionLog({ limit: 500, now: () => new Date() })
  // L3 注册表：allowed 里常挂 L3，但闸认的是 grants——默认空 = L3 全拒。
  // grants 走 live 配置的现取函数，设置页手写 profile 加一行不用重启就生效。
  // 注意：登记只是"允许过闸"，L3 仍要求可逆且每次留痕；L4 不在这里，
  // 它只认当场批准（见 lib/action.js 的 authorize）。
  const executor = createExecutor({
    log: actionLog,
    allowed: ['L0', 'L1', 'L2', 'L3'],
    grants: () => {
      try {
        const value = config.actionGrants
        return Array.isArray(value) ? value : []
      } catch {
        return []
      }
    },
    now: () => new Date(),
  })

  /**
   * 这一轮模型报上来的当场裁决（`caseType` 等四格），按会话存。
   *
   * 工具调用发生在回复落地之前，而裁决卡要用那条记罚记录的 `seq` 当事件身份，所以
   * 这里只记"这一轮判了错在哪"，真正的写卡等 `turn/end`（见下面的监听器）。一轮一
   * 次：`turn/end` 一到就取走，这一轮没落下记罚就丢掉，绝不带到下一轮去认别人的账。
   */
  const pendingVerdicts = new Map()

  /**
   * 上一次 `turn/end` 的事件序号，按会话存。
   *
   * 裁决卡只认**这一轮**落下的记罚：不然上一轮那笔旧账会被这一轮的判定重新认领一次。
   * 本进程还没见过这个会话的 `turn/end`（刚挂载、刚恢复）时从头算——那种情况下时间
   * 线上本来就只有旧账，而同一事件已有卡时幂等会以先落的为准，不会改判。
   */
  const turnBoundaries = new Map()

  /** 差事本的 facility 重新挂回去（记忆桥关掉时会把它的句柄一起交还）。 */
  const bindTaskBook = () => {
    if (storageService === null) return
    memory.taskBook.attach(storageService)
  }

  // 模型抽取的模型面：`extractMode` 默认关着，这里只把 completer 交下去，关着时
  // `lib/memory.js` 一次都不调；开着时每次抽取都经 `ctx.get('llm')` 现取服务，
  // 设置页换模型/换预算不必重挂插件（见 `createLlmCompleter`）。
  const memory = createMemoryBridge({
    config,
    logger: ctx.logger,
    clock: () => new Date(),
    complete: createLlmCompleter(ctx, config),
  })
  // `memory` is a live field, so the gate follows it: turning the library off
  // closes the domain, turning it back on reopens it, and neither touches the
  // projection or the facts already on disk. The storage stack is still only
  // asked for once the library is actually on — a profile that does not mount
  // it never sees this plugin request it for a feature that is off.
  let memoryGate = config.memory === true
  let storageBound = false
  let storageService = null
  /**
   * 任务本与裁决先例库跟记忆开关无关（§4.6 双线）：记忆库关了，差事照样记、先例照样
   * 念。所以存储栈一到就挂它们，只有记忆桥本身还听同一个开关。
   *
   * 记忆桥 `close()` 会把任务本一起交还（见 `lib/memory.js` 的 `close`），而关掉记忆
   * 不该顺手关掉差事本——所以关完之后把它重新挂回同一个 facility（`attach` 同库是
   * 空操作，重挂不重开）。
   */
  const bindStorage = () => {
    if (storageBound) return
    storageBound = true
    ctx.inject(['storageDomain'], (storageCtx) => {
      storageService = storageCtx.storageDomain
      memory.taskBook.attach(storageCtx.storageDomain)
      // 裁决先例库：自己的域、自己的代际，只跟着插件走。
      void verdicts.attach(storageCtx.storageDomain)
      storageCtx.effect(() => () => {
        void verdicts.close()
      }, 'life-ledger: close the verdict store with its fiber')
      // 目标本：同上，与记忆开关无关。
      void goals.attach(storageCtx.storageDomain)
      storageCtx.effect(() => () => {
        void goals.close()
      }, 'life-ledger: close the goal store with its fiber')
      storageCtx.effect(() => {
        if (config.memory !== true) return undefined
        void memory.attach(storageCtx.storageDomain)
        return () => {
          void memory.close()
        }
      }, 'life-ledger: close the cross-session memory domain with its fiber')
    })
  }
  const syncMemory = () => {
    const wanted = config.memory === true
    if (wanted === memoryGate) return
    memoryGate = wanted
    if (!wanted) {
      // 记忆库关掉：差事本刚被它交还，重新挂回同一个库（不重开域）。
      void Promise.resolve(memory.close()).then(
        () => bindTaskBook(),
        () => bindTaskBook(),
      )
      return
    }
    bindStorage()
    if (storageService !== null) void memory.attach(storageService)
  }
  bindStorage()
  ctx.on('loader/volatile-update', syncMemory)

  /**
   * 差事本的内存镜像。
   *
   * 注入段是同步拼的（`systemPrompt.section` 的 `text` 只收字符串），而本子在盘上、
   * 逾期还得先扫一遍。所以读侧走一份镜像：挂载后、每次回合边界、每次差事工具改动了
   * 本子，都把全本读回来放这儿；拼段那次只念镜像。
   */
  let mirror = { tasks: [], status: 'idle', error: null, readAt: null }
  let refreshing = null
  const refreshTasks = () => {
    if (refreshing !== null) return refreshing
    const run = (async () => {
      try {
        // `scan` 返回扫过逾期的整本：一遍读，既翻状态又拿全量。
        const outcome = await memory.taskBook.scan(new Date())
        mirror = { tasks: outcome.tasks, status: 'ready', error: null, readAt: new Date().toISOString() }
      } catch (cause) {
        mirror = {
          tasks: mirror.tasks,
          status: 'unavailable',
          error: cause instanceof Error ? cause.message : String(cause),
          readAt: mirror.readAt,
        }
      }
    })()
    refreshing = run.finally(() => {
      refreshing = null
    })
    return refreshing
  }
  const bookReport = () => (mirror.status === 'ready'
    ? { status: 'ready' }
    : { status: 'unavailable', reason: mirror.error ?? (mirror.status === 'idle' ? '任务本还没打开' : mirror.status) })

  // 期三的推送层。定时器是可选服务：`inject` 里不列它（列了就等于要求整份 Host 都得有
  // 定时器），每次用到时用 `ctx.get('schedule')` 取现在那一个——挂上、摘下、再挂上都
  // 跟着走，本子上带时限的差事照样能在下一轮补上闹钟。
  const pusher = createTaskPusher({
    schedule: () => (typeof ctx.get === 'function' ? ctx.get('schedule') : null),
    logger: ctx.logger,
  })

  /**
   * 点注入段里的先例块：只在"最近一条是违规"时出现。
   *
   * 「新违规」不另存一个已读位：这条时间线的最后一条记录就是最新说出口的那句话，它
   * 是违规就说明这一轮该把旧裁决端上来；下一句一说，它自然退场。这样不需要跨进程
   * 记住"哪些先例念过了"，重放也得到同一个结论。
   *
   * @param {object} state - 本会话的折叠状态。
   * @returns {string} 注入文案，没有就空串。
   */
  let verdictWarned = false
  const precedentBlockOf = (state) => {
    const records = Array.isArray(state.records) ? state.records : []
    const latest = records[records.length - 1]
    if (latest === undefined || latest.category !== 'violation') return ''
    let groups
    try {
      groups = recallGroups((caseType, limit) => verdicts.recallByType(caseType, limit))
    } catch (cause) {
      // 读不出来只喊一次：这条违规还挂在时间线末端的每一轮都会走到这里，逐轮刷同一条
      // warning 只会把日志变成噪音，而原因一个字都不会变。
      if (!verdictWarned) {
        verdictWarned = true
        ctx.logger.warn('life-ledger: 先例库读不出（%s），这条违规这一轮不注入先例', cause instanceof Error ? cause.message : String(cause))
      }
      return ''
    }
    verdictWarned = false
    return renderPrecedentBlock({ record: latest, groups })
  }

  /** 注入段里期三那两块（差事摘要 + 先例）。 */
  const workbenchText = (state, agent) => {
    const blocks = []
    const taskBlock = renderTaskBlock({ tasks: mirror.tasks, sessionId: agent.session.id })
    if (taskBlock !== '') blocks.push(taskBlock)
    else if (mirror.status === 'unavailable') {
      blocks.push(`## 差事本\n任务本暂时读不出来（${mirror.error ?? '未知原因'}），这一轮看不见欠着什么；先照常对话，别假装账是空的。`)
    }
    const precedent = precedentBlockOf(state)
    if (precedent !== '') blocks.push(precedent)
    return blocks.join('\n\n')
  }

  /**
   * 画像：跨会话库里有事实就用全量结论，否则退回本会话派生。
   *
   * 刚打开还没入库时库里的画像是空的，这时必须用本会话的派生结果，否则注入的
   * 结论块会显示"暂无记录"而会话里明明有。
   *
   * 本会话这一路走缓存：同一条 `state.records` 引用不再重推（见 `createProfileMemo`），
   * 折叠落新记录时 `apply` 会换一个新数组，缓存随之失效。库里有事实时用库里的快照，
   * 两者互不覆盖。
   */
  /**
   * 认知块：从跨会话事实现算，只带当前有效的那些。
   *
   * 现算而不是存盘，是因为认知是**事实的函数**——事实一变（修正、删除、新增），
   * 认知就该跟着变。存盘只会带来"认知说 A、事实说 B"这种两个人各说一套的局面。
   *
   * 算不出来（库不可用、没有事实）就返回空串：注入段少一块，好过念一条错的。
   *
   * @param {object} snapshot - 一份配置快照（分类表随它归一）。
   * @returns {string}
   */
  const cognitionTextOf = (snapshot) => {
    let facts
    try {
      facts = memory.factsSnapshot()
    } catch (cause) {
      ctx.logger.warn('life-ledger: 认知块这一轮算不出来（%s）', cause instanceof Error ? cause.message : String(cause))
      return ''
    }
    if (!Array.isArray(facts) || facts.length === 0) return ''
    try {
      const conflicts = findConflicts(facts)
      const items = deriveCognitions(facts, { now: new Date(), conflicts })
      // 用户驳回过的先按簿子过滤掉，再算"当前有效"。
      const kept = correctCognitions(items, new Date())
      const live = activeCognitions(kept, { now: new Date() })
      return renderCognitionBlock(live)
    } catch (cause) {
      ctx.logger.warn('life-ledger: 认知块这一轮渲染失败（%s）', cause instanceof Error ? cause.message : String(cause))
      return ''
    }
  }
  /**
   * 行动块：把"该做什么"摆出来，**只建议不执行**。
   *
   * 候选一律 L1（分析建议）；真要动手得走 `authorize()`，而那一步不在这里。
   *
   * @param {object[]} tasks - 差事本全量。
   * @returns {string}
   */
  const actionTextOf = (tasks) => {
    try {
      const facts = memory.factsSnapshot()
      const conflicts = Array.isArray(facts) && facts.length > 0 ? findConflicts(facts) : []
      const items = Array.isArray(facts) && facts.length > 0
        ? activeCognitions(deriveCognitions(facts, { now: new Date(), conflicts }), { now: new Date() })
        : []
      return renderActionBlock(discoverCandidates({
        cognitions: items,
        tasks,
        // 目标偏差也进发现：到期没结、临期、长期没动静都是信号。读不出来就传空。
        drifts: (() => {
          try {
            return goalDrift(goals.list(), { now: new Date() })
          } catch {
            return []
          }
        })(),
        now: new Date(),
      }))
    } catch (cause) {
      ctx.logger.warn('life-ledger: 行动块这一轮算不出来（%s）', cause instanceof Error ? cause.message : String(cause))
      return ''
    }
  }

  /**
   * 账桌的"大脑"那一段：认知、目标、行动各念一块，只读。
   *
   * 与注入段用同一批派生函数，所以用户看到的和模型看到的是一回事——不会出现
   * "模型以为我体重在降、面板上写着持平"这种两套说法。
   *
   * @returns {string} 三段拼接；都没有时返回空串。
   */
  const brainText = () => {
    const blocks = []
    // 认知：现算，只念有效的那些。
    try {
      const facts = memory.factsSnapshot()
      if (Array.isArray(facts) && facts.length > 0) {
        const items = activeCognitions(
          deriveCognitions(facts, { now: new Date(), conflicts: findConflicts(facts) }),
          { now: new Date() },
        )
        const text = renderCognitionBlock(items, { limit: 8 })
        if (text !== '') blocks.push(text)
      }
    } catch (cause) {
      blocks.push(`## 认知\n这一眼算不出来（${cause instanceof Error ? cause.message : String(cause)}）。`)
    }
    // 目标：树 + 进度。读不出来就说读不出来，不假装没有。
    try {
      const tree = goals.tree()
      if (Array.isArray(tree) && tree.length > 0) {
        const lines = ['## 目标（只读）']
        for (const goal of tree.slice(0, 10)) {
          const depth = Number.isInteger(goal.depth) ? '  '.repeat(goal.depth) : ''
          const mark = goal.status === 'active' ? '在走' : goal.status === 'achieved' ? '已达' : '已弃'
          lines.push(`${depth}- [${mark}] ${goal.title}`)
        }
        blocks.push(lines.join('\n'))
      }
    } catch {
      blocks.push('## 目标\n目标本还没打开。')
    }
    // 目标偏差：查得到的事实，不是评价。
    try {
      const drift = renderGoalDrift(goalDrift(goals.list(), { now: new Date() }))
      if (drift !== '') blocks.push(drift)
    } catch {
      // 读不出来就不念。
    }
    // 行动：候选建议（不执行）。
    try {
      const facts = memory.factsSnapshot()
      const items = Array.isArray(facts) && facts.length > 0
        ? activeCognitions(
          deriveCognitions(facts, { now: new Date(), conflicts: findConflicts(facts) }),
          { now: new Date() },
        )
        : []
      const text = renderActionBlock(discoverCandidates({
        cognitions: items,
        tasks: mirror.tasks,
        drifts: (() => {
          try {
            return goalDrift(goals.list(), { now: new Date() })
          } catch {
            return []
          }
        })(),
        now: new Date(),
      }))
      if (text !== '') blocks.push(text)
    } catch {
      // 行动块算不出来就不念，不影响上面两块。
    }
    // 健康摘要：四个引擎各自一句话。用户看这一段就知道"大脑在不在动"，
    // 不用去翻日志。读不出来的那项自己说读不出来。
    try {
      const stats = memory.stats()
      const factRows = memory.factsSnapshot()
      const facts = Array.isArray(factRows) ? factRows.length : 0
      const line = []
      line.push(`记忆：${stats.status === 'ready' ? `${facts} 条事实 / ${stats.sessions ?? 0} 个会话` : `不可用（${memory.unavailableReason()}）`}`)
      const liveCognitions = (() => {
        try {
          if (!Array.isArray(factRows) || factRows.length === 0) return 0
          return activeCognitions(
            deriveCognitions(factRows, { now: new Date(), conflicts: findConflicts(factRows) }),
            { now: new Date() },
          ).length
        } catch {
          return null
        }
      })()
      line.push(`认知：${liveCognitions === null ? '算不出来' : `${liveCognitions} 条有效判断`}`)
      const pendingGoals = (() => {
        try {
          return goals.tree().filter(goal => goal.status === 'active').length
        } catch {
          return null
        }
      })()
      line.push(`目标：${pendingGoals === null ? '目标本没打开' : `${pendingGoals} 条在走`}`)
      const blockedTasks = mirror.tasks.filter(task => task.status === 'blocked').length
      const actionStats = actionLog.stats()
      line.push(`行动：${actionStats.total} 条记录（${actionStats.byStatus.done} 成 / ${actionStats.byStatus.failed} 败 / ${actionStats.byStatus.refused} 拒）`)
      blocks.push(`## 大脑状态\n${line.map(item => `- ${item}`).join('\n')}`)
      if (blockedTasks > 0) blocks.push(`（有 ${blockedTasks} 条差事卡在上游，见上面的差事本。）`)
    } catch {
      // 健康摘要算不出来就不念——它本身不该成为负担。
    }
    return blocks.join('\n\n')
  }

  const profileOf = createProfileMemo()
  /** 同上，但口径取调用方给的那份快照：一次调用里不再重读 `config`。 */
  const profileForOn = (snapshot, state) => {
    const fromMemory = memory.profileSnapshot()
    if (fromMemory !== null && (fromMemory.counts?.facts ?? 0) > 0) return fromMemory
    return profileOf(state.records, snapshot, new Date())
  }
  const profileFor = (state) => profileForOn(config.snapshot(), state)

  // 1. Framework section — the whole reason the switch exists. Empty text while
  // off contributes nothing to the assembly, so an off session carries no
  // framework text at all.
  ctx.systemPrompt.section({
    name: 'life-ledger:framework',
    // Sits with the policy-level sections, before the per-tool ones.
    order: ctx.systemPrompt.getSectionOrder('PLAN_POLICY') - 50,
    text: (context) => {
      const agent = context?.agent
      if (agent === undefined) return ''
      const state = ledgerViewOf(agent.session)
      if (state.active !== true) return ''
      const stats = memory.stats()
      const frame = renderSection(config, state, detailPathNow(), {
        profile: profileFor(state),
        // This payload never reaches the Host's lossless JSON check: that gate
        // only covers a tool result (`snapshotJsonValue`, see `memoryReport`
        // below). What reads it here is `renderSection`, which joins it into
        // text — and reads `reason` only when the status is not ready. So the
        // key is attached on that branch alone: one payload shape in both
        // places, and no field claiming a value it does not have.
        memory: {
          status: stats.status,
          facts: stats.facts,
          sessions: stats.sessions,
          ...(stats.status === 'ready' ? {} : { reason: memory.unavailableReason() }),
        },
        // 人设与行为约束的正本（挂载期读好的缓存，原样注入）。
        injectFiles: injectFileCache,
        // 按类快照的数据源是跨会话 facts 全量，不是本会话时间线：本会话今天一条没
        // 记，昨天的饮食、上周的体重仍然要被念出来，否则模型会把「这个会话没有」
        // 当成「账上没有」。分组与截断在 `snapshotGroups` 里（每类 20 条硬上限）。
        snapshotGroups: snapshotGroups(memory.factsSnapshot(), config.snapshot()),
        // 认知块：从跨会话事实里现算，只带**当前有效**的那些（过期的、被用户驳回的
        // 都不进来）。算不出来就省略——注入段少一块好过念一条错的。
        cognitionBlock: cognitionTextOf(config.snapshot()),
        // 行动块：只摆建议，不执行。它读的是同一批认知与差事本，所以两块口径一致。
        actionBlock: actionTextOf(mirror.tasks),
      })
      // 期三：差事摘要与先例接在框架正文后面。框架说"你是谁"，这两块说"你现在欠
      // 什么、以前怎么判"。开关关着时整段都是空的（上面已经 return），所以它们跟着
      // 同一个开关走，没有自己的档位（§4.3）。
      const bench = workbenchText(state, agent)
      return bench === '' ? frame : `${frame}\n\n${bench}`
    },
  })

  // 2. Durable write side. The projection stays the source of truth; after a
  // turn settles, the session's records are turned into facts and put into the
  // memory domain. Idempotent keys make a replay or a repeated turn end a
  // no-op, and a failure only logs — it never blocks the session.
  //
  // Fork guard, on the same rule as the directory auto-on below (see
  // `maybeAutoOn`): a seeded session's log opens with the events it inherited,
  // and those facts already belong to the session that produced them. Writing
  // them again from the fork would give every one of them a second row under a
  // second key — the parent's two facts must stay two rows after a fork.
  // `factOwnerOf` names the session that owns a record; null means it was
  // inherited, so it is left out rather than re-filed under a guess.
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end') return
    if (config.memory !== true) return
    const sessionId = typeof session?.id === 'string' ? session.id : ''
    if (sessionId === '') return
    const state = ledgerViewOf(session)
    if (state.active !== true) return
    const ownerOf = record => factOwnerOf(state.session, record)
    const records = state.records.filter(record => ownerOf(record) !== null)
    if (records.length === 0) return
    void memory.sync(sessionId, records, {
      frameworkVersion: config.frameworkVersion,
      methodPath: detailPathNow(),
      ownerOf,
    })
  })

  // 2b. 期二·写侧：这一轮要是模型报了「错在哪」，就把裁决卡钉在这一轮的记罚记录上
  // （§4.4）。和记忆库那条线分开挂：先例库跟记忆开关无关（§4.6 双线），记忆关着
  // 也照写。整段包在 try 里，写卡失败只记一句日志——记账主流程一个字都不能因为它
  // 停下。
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end') return
    const sessionId = typeof session?.id === 'string' ? session.id : ''
    if (sessionId === '') return
    // 这一轮从哪开始：上一次 turn/end 之后。卡只认这一轮落下的记罚——不然上一轮那笔
    // 旧账会被这一轮的判定重新认领一次（本进程还没见过这个会话的 turn/end 时从头算，
    // 见 `turnBoundaries` 那段）。
    const floor = turnBoundaries.has(sessionId) ? turnBoundaries.get(sessionId) + 1 : 0
    if (typeof event.seq === 'number') turnBoundaries.set(sessionId, event.seq)
    const declared = pendingVerdicts.get(sessionId)
    if (declared === undefined) return
    // 一次性取走：这一轮没用上（没落下记罚）就不留到下一轮。
    pendingVerdicts.delete(sessionId)
    try {
      const state = ledgerViewOf(session)
      if (state.active !== true) return
      // 继承来的记录属于父会话，不为它写卡（跟记忆那条线同一条属主规则）。
      const record = penaltyRecordOf(
        state.records.filter(entry => factOwnerOf(state.session, entry) !== null),
        { fromSeq: floor },
      )
      if (record === null) {
        ctx.logger.warn(
          'life-ledger: %s 带了 caseType，但这一轮没有落下记罚记录（accounting 且 delta != 0），裁决卡没写',
          sessionId,
        )
        return
      }
      const draft = verdictDraftOf({ sessionId, record, call: declared })
      if (draft === null) return
      void verdicts.record(draft).catch((cause) => {
        ctx.logger.warn(
          'life-ledger: 裁决卡没写成（记账不受影响）：%s',
          cause instanceof Error ? cause.message : String(cause),
        )
      })
    } catch (cause) {
      // 包括「先例库没挂上」与任何意料之外的形状：一句话记下来，这一轮照常结束。
      ctx.logger.warn(
        'life-ledger: 裁决卡没写成（记账不受影响）：%s',
        cause instanceof Error ? cause.message : String(cause),
      )
    }
  })

  // 3. Query tool. Registered for every session and gated twice: the `when`
  // condition keeps it out of an off session's step (and out of the window
  // between activation and the first restriction), while the per-agent
  // restriction below is what actually removes it from that agent's registry
  // view.
  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Query this session\'s ownership ledger as classified records (category + subtype + structured fields + original summary) and the long-term profile derived from them. `scope: "global"` reads every session recorded in the local database; `profile: true` returns the conclusion block; `version` separates records written under different framework rule versions.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        category: { type: 'string', description: '分类 id，例如 weight / diet / work / sleep / body / clean / release / violation / accounting / other。省略表示全部分类。' },
        subtype: { type: 'string', description: '二级细分 id，例如 weigh / trend / breakfast / dials / attendance / hold / confess / penalty / water / illness。省略表示全部细分。' },
        scope: { type: 'string', enum: ['session', 'global'], description: '查询范围：session（默认）只读本会话派生记录；global 读本地库里跨会话累计的事实。' },
        profile: { type: 'boolean', description: 'true 时先返回长期画像结论（体重趋势、释放状态、违规计数、健康标记），再返回记录。画像由入库事实提炼，因此是跨会话结论；跨会话库不可用时退回本会话派生。' },
        version: { type: 'string', description: '只取按该 frameworkVersion 归类的记录（例如 "1.3.0"），用于区分规则迭代前后的口径。' },
        from: { type: 'string', description: '起始时间（含），ISO 8601；也可以只写日期，表示当天 00:00 起。' },
        to: { type: 'string', description: '结束时间（含），ISO 8601；只写日期表示当天 00:00 止，需要整天时写到 23:59:59。' },
        role: { type: 'string', enum: ['user', 'assistant'], description: '只取该角色产生的记录：user = 用户报备，assistant = 模型回复中的判定。' },
        limit: { type: 'integer', description: '最多返回多少条（1..200），默认 20；取最近的 limit 条。' },
        latest: { type: 'boolean', description: 'true 时返回各分类最新一条快照，忽略 limit 与返回时间线（仅 session 范围）。' },
      },
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => renderLedgerResult(value),
    },
    execute: async (args, exec) => {
      // 一次调用只取一份口径：`cfg` 是某一次解析的配置，下面跨过 `await` 之后一律读它。
      // 逐字段读 `config` 的旧写法在一次调用里会跨 await 撞上设置页的写入，于是本次结果
      // 里前半段来自旧一代、后半段来自新一代（按旧分类表验证过的查询，用新分类表的标签
      // 念出来），而这两段从未同时成立过。
      const cfg = config.snapshot()
      const agent = exec.agent
      if (agent === undefined) throw new Error(`${TOOL_NAME} needs a session`)
      const state = ledgerViewOn(cfg, agent.session)
      if (state.active !== true) {
        throw new Error('生活台账在本会话未开启：请用户在输入框执行 /life-ledger on 后再查')
      }
      const query = readQuery(args, cfg)
      const stats = memory.stats()
      // Lossless-gated tool output: `undefined` never survives `JSON.stringify`,
      // so a key holding one turns the whole result into INVALID_TOOL_OUTPUT
      // (fork真机: on 后 10/10 全同错). The ready state used to attach
      // `error: undefined` + `reason: undefined` unconditionally — only attach
      // the failure fields when they carry text.
      const memoryReport = {
        status: stats.status,
        facts: stats.facts,
        sessions: stats.sessions,
      }
      if (typeof stats.error === 'string' && stats.error !== '') memoryReport.error = stats.error
      if (stats.status !== 'ready') memoryReport.reason = memory.unavailableReason()

      if (query.scope === 'global') {
        // A global read that cannot reach the database must say so, never fall
        // back to the session slice as if it were the whole history.
        let read
        try {
          // 双源读：本地 `readFacts` 原样当本地一半，远端（关着时一行不跑）
          // 按其超时合并进来；合并结果只念不写回（见 wiring §5.5）。
          read = await memory.readMerged(query)
        } catch (cause) {
          // readMerged 经由 readFacts 降级 bridge 并给出可读中文原因；这里再包一层，
          // 让模型知道这次查询没有产出，且原生 domain 错误不会漏进会话。
          const reason = cause instanceof Error && cause.message !== '' ? cause.message : '跨会话记忆不可用'
          throw new Error(`跨会话查询没有执行：${reason}`)
        }
        const records = read.records.map(fact => wireRecord(fact, cfg))
        return normalizeNegativeZero({
          active: true,
          scope: 'global',
          total: read.total,
          returned: records.length,
          // `limit` is the only cap on a library read, and the library holds no
          // capacity-evicted rows, so `dropped` is structurally 0 here.
          truncated: read.total - records.length,
          dropped: 0,
          records,
          latest: [],
          ...query.profile ? { profile: read.profile ?? profileForOn(cfg, state) } : {},
          memory: memoryReport,
          // 远端小结原样透传：`readMerged` 已经算好 status 与五个计数，这里不加工。
          remote: read.remote,
        })
      }

      // 配置只从这次调用开头那一份 `cfg` 来：分类的键跟注入段、线视图用同一把尺归一（见
      // `categoryKey`）。这里若再读一次活配置，前半段按旧表验过的查询就会被新表解释。
      const selected = selectRecords(state, query, cfg)
      const returned = selected.records.length + selected.latest.length
      // 出口归一：两处 `return` 都过 `normalizeNegativeZero`。
      // `-0` 过不了 Host 的无损 JSON 校验（`snapshotJsonValue` 见负零即判整次调用
      // INVALID_TOOL_OUTPUT）。返回里的数有两个来源：算出来的结论（`round1` 已归一）
      // 与抽出来的 `fields`（`lib/taxonomy.js` 的 `set()` 已归一）——那两处是逐点设防，
      // 新加一个字段就得记得再补一次。出口这一关是结构性的：整份过一次，谁加的字段都
      // 自动被覆盖（见 `lib/json.js`）。
      return normalizeNegativeZero({
        active: true,
        scope: 'session',
        total: selected.total,
        returned,
        // Two caps withhold matches, and both are counted here: the timeline's
        // `limit`, and `latest`'s one-per-category snapshot. Capacity eviction
        // is not one of them — those records left the timeline before this
        // query ran, so they are reported once, in `dropped`, never twice.
        truncated: selected.total - returned,
        dropped: state.dropped,
        records: selected.records.map(record => wireRecord(record, cfg, agent.session.id)),
        latest: selected.latest.map(record => wireRecord(record, cfg, agent.session.id)),
        ...query.profile ? { profile: profileForOn(cfg, state) } : {},
        memory: memoryReport,
      })
    },
  }, {
    when: ({ agent }) => ledgerOf(agent.session).active === true,
  })

  // 3b. 差事本的工具（期一登记 / 核销 / 改口 + 期二的先例在这里被念出来，期三的闹钟
  // 跟着登记走）。和查询工具分开一个名字：一张本子一个口子，参数各是各的，模型不用
  // 在一堆无关的参数里挑。
  //
  // 挂载时登记 vs 第一次真有人开着时登记：登记是一次性的、之后一直在，所以两种做法
  // 对最终形态没有区别；差别只在没人开启的那些进程里要不要揣着一个永远不可见的工具。
  // 这里选后者，让 off 会话的工具目录从第一刻起就没有它。
  let taskToolRegistered = false
  const TASK_TOOL_DESCRIPTION = [
    '差事本：把用户布置的差事登记下来、核销掉、改对，以及列出现在还欠着什么。',
    'register 需要 taskContent（差事本身）和 deadline（ISO 8601；用户明确说不设时限就填 "none"；还没问过就先问「盯到几点」再登记）；',
    '同一件事重复登记是幂等的（同一个 sessionId + seq 派生同一个 taskId）。',
    'complete 要 taskId 与可选 note：核销是终点，没有撤销，核销过的不能改口。',
    'amend 要 taskId 加 taskContent / deadline 至少一项：改口是把它改对，原值进痕，不是删除。',
    'list 列出本会话的差事（默认只列还欠着的，all: true 连核销过的一起列）。',
    '记罚时（扣分 / 加罚那一句）额外带上 caseType（lazy 没做 / fake 报假 / late 超时）+ reason + punishment，可选 ruleReference：这一轮的记罚会留下一张裁决卡，下次同类违规端出来当参考。单纯派活不要带——没判「错在哪」就不写卡。',
  ].join(' ')
  /**
   * 目标查询工具：只读。
   *
   * 为什么只读——目标的状态变更（登记、达成的确认、放弃）是**主人的决定**，
   * 不是模型可以替用户拍板的（§4.1 三权交出）。模型能做的是把树念清楚：
   * 哪几条在走、卡在哪、进度多少。
   */
  let goalToolRegistered = false
  const ensureGoalTool = () => {
    if (goalToolRegistered) return
    goalToolRegistered = true
    ctx.tools.register({
      name: GOAL_TOOL_NAME,
      description: [
        '只读查询长期目标本：目标树、每个目标的期限与进度、哪些在走哪些已结项。',
        '不写——目标的新建、达成、放弃由用户在命令或设置页做。',
        'target: "tree" 看整棵树（默认）；"list" 平铺全部；"summary" 只看进度汇总。',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          target: {
            type: 'string',
            enum: ['tree', 'list', 'summary'],
            description: '看什么：tree（默认，目标树）/ list（平铺）/ summary（进度汇总）。',
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            target: { type: 'string' },
            goals: { type: 'array', items: { type: 'object', additionalProperties: true } },
            summary: { type: ['object', 'null'], additionalProperties: true },
            status: { type: 'string' },
            reason: { type: 'string' },
          },
          required: ['target', 'status'],
        },
        render: (_args, value) => {
          if (value.status !== 'ready') return `目标本读不出来：${value.reason ?? '未知原因'}`
          if (value.target === 'summary') return `目标进度：${JSON.stringify(value.summary)}`
          const rows = Array.isArray(value.goals) ? value.goals : []
          if (rows.length === 0) return '目标本还是空的。'
          return rows.map((goal) => {
            const depth = Number.isInteger(goal.depth) ? '  '.repeat(goal.depth) : ''
            const mark = goal.status === 'active' ? '在走' : goal.status === 'achieved' ? '已达' : '已弃'
            return `${depth}- [${mark}] ${goal.title}${goal.goalId ? ` (${String(goal.goalId).slice(0, 8)})` : ''}`
          }).join('\n')
        },
      },
      execute: async (args, exec) => {
        const agent = exec.agent
        if (agent === undefined) throw new Error(`${GOAL_TOOL_NAME} needs a session`)
        const target = typeof args?.target === 'string' ? args.target : 'tree'
        try {
          const rows = goals.list()
          if (target === 'summary') {
            return { target, status: 'ready', summary: goals.summary(), goals: [] }
          }
          return { target, status: 'ready', goals: target === 'tree' ? goals.tree() : rows, summary: null }
        } catch (cause) {
          return {
            target,
            status: 'unavailable',
            reason: cause instanceof Error ? cause.message : String(cause),
            goals: [],
            summary: null,
          }
        }
      },
    })
  }

  /**
   * 认知工具：查 + 纠正。
   *
   * 查：只念当前有效的判断（过期的、被驳过的不出现），每条带证据 id。
   * 纠正：reject（不再念）/ confirm（升格成用户认过的）/ pin（过期也留着）。
   *
   * 为什么纠正要按 id 而不是按文案匹配：认知是现算的，同一类判断每轮都是新对象；
   * 按 id（domain + 证据集合）记住才撑得过重算。
   */
  let cognitionToolRegistered = false
  const ensureCognitionTool = () => {
    if (cognitionToolRegistered) return
    cognitionToolRegistered = true
    ctx.tools.register({
      name: COGNITION_TOOL_NAME,
      description: [
        '查询系统当前对你的判断（每条都带证据），或纠正其中一条。',
        'action: "list"（默认）列出当前有效判断；"reject" 驳回一条（须给 reason）；"confirm" 确认一条；"pin" 让它不因时效过期。',
        '纠正按 cognitionId 定位——从 list 的输出里拿。判断是推断不是事实，用户可以推翻。',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'reject', 'confirm', 'pin'],
            description: 'list 查询（默认）/ reject 驳回 / confirm 确认 / pin 保留。',
          },
          cognitionId: {
            type: 'string',
            description: '要纠正的那一条的 id（action 不是 list 时必给）。',
          },
          reason: {
            type: 'string',
            description: 'reject 时必给：为什么不认这条。',
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string' },
            status: { type: 'string' },
            cognitions: { type: 'array', items: { type: 'object', additionalProperties: true } },
            reason: { type: 'string' },
          },
          required: ['action', 'status'],
        },
        render: (_args, value) => {
          if (value.status !== 'ready') return `认知读不出来：${value.reason ?? '未知原因'}`
          if (value.action !== 'list') return `已记录：${value.action}`
          const rows = Array.isArray(value.cognitions) ? value.cognitions : []
          if (rows.length === 0) return '现在没有能得出的判断。'
          return rows.map((item) => {
            const tag = item.kind === 'confirmed' ? '已确认' : item.kind === 'hypothesis' ? '待验证' : '推断'
            return `- [${tag}] ${item.statement}（证据 ${item.evidence.length} 条，id ${item.id}）`
          }).join('\n')
        },
      },
      execute: async (args, exec) => {
        const agent = exec.agent
        if (agent === undefined) throw new Error(`${COGNITION_TOOL_NAME} needs a session`)
        const action = typeof args?.action === 'string' && args.action !== '' ? args.action : 'list'
        const now = new Date()
        let items = []
        try {
          const facts = memory.factsSnapshot()
          items = Array.isArray(facts) && facts.length > 0
            ? deriveCognitions(facts, { now, conflicts: findConflicts(facts) })
            : []
        } catch (cause) {
          return { action, status: 'unavailable', reason: cause instanceof Error ? cause.message : String(cause), cognitions: [] }
        }

        if (action === 'list') {
          const kept = correctCognitions(items, now)
          const live = activeCognitions(kept, { now })
          return { action, status: 'ready', cognitions: live, reason: '' }
        }

        // 纠正：id 必须对得上一件现算出来的判断，不能凭空造。
        const id = typeof args?.cognitionId === 'string' ? args.cognitionId.trim() : ''
        if (id === '') return { action, status: 'refused', reason: '要纠正就得给 cognitionId', cognitions: [] }
        const target = items.find(item => (item.id ?? cognitionIdOf(item)) === id)
        if (target === undefined) {
          return { action, status: 'refused', reason: `现在没有这条判断：${id}`, cognitions: [] }
        }
        const reason = typeof args?.reason === 'string' ? args.reason : ''
        if (action === 'reject' && reason.trim() === '') {
          return { action, status: 'refused', reason: '驳回必须说明为什么不认', cognitions: [] }
        }
        cognitionBook.set(id, dispositionOf({ cognitionId: id, disposition: action, at: now.toISOString(), reason }))
        return { action, status: 'ready', cognitions: [], reason: '' }
      },
    })
  }

  const ensureTaskTool = () => {
    if (taskToolRegistered) return
    taskToolRegistered = true
    ctx.tools.register({
      name: TASK_TOOL_NAME,
      description: TASK_TOOL_DESCRIPTION,
      parameters: TASK_PARAMETERS,
      output: {
        schema: TASK_OUTPUT_SCHEMA,
        render: (_args, value) => renderTaskResult(value),
      },
      execute: async (args, exec) => {
        const cfg = config.snapshot()
        const agent = exec.agent
        if (agent === undefined) throw new Error(`${TASK_TOOL_NAME} needs a session`)
        const state = ledgerViewOn(cfg, agent.session)
        if (state.active !== true) {
          throw new Error('生活台账在本会话未开启：请用户在输入框执行 /life-ledger on 后再用差事本')
        }
        const call = readTaskCall(args)
        const sessionId = agent.session.id
        // 记罚的四格先欠着：这一轮 `turn/end` 时再钉到那条带分的记录上（见
        // `pendingVerdicts` 与写侧监听器）。不带 `caseType` 就是单纯派活，什么都不写。
        if (call.verdict !== undefined) pendingVerdicts.set(sessionId, call.verdict)
        const mine = () => listPending(mirror.tasks.filter(task => task.sessionId === sessionId)).map(wireTask)

        if (call.action === 'list') {
          await refreshTasks()
          const rows = mirror.tasks.filter(task => task.sessionId === sessionId)
          return {
            action: 'list',
            tasks: (call.all === true ? rows : listPending(rows)).map(wireTask),
            book: bookReport(),
          }
        }

        await refreshTasks()
        if (mirror.status !== 'ready') {
          throw new Error(`任务本不可用，这次没有记：${bookReport().reason ?? '未知原因'}`)
        }
        let outcome
        try {
          if (call.action === 'register') {
            // 缺省 seq 取这一眼的毫秒时刻：同一毫秒里连着登记两条也不会撞成一条
            // （撞了就往后挪一格）。显式给 seq 就是"这一次事件"——重复调用幂等。
            let seq = call.seq
            if (seq === undefined) {
              seq = Date.now()
              const taken = new Set(mirror.tasks.map(task => task.taskId))
              while (taken.has(taskIdOf(sessionId, seq))) seq += 1
            }
            const event = {
              sessionId,
              seq,
              taskContent: call.taskContent,
              quote: call.quote ?? '',
              issuedAt: new Date(),
              deadline: call.deadline,
              frameworkVersion: cfg.frameworkVersion,
            }
            // 参数校验走本子上那一份 schema：`taskOf` 内部就是 `lib/tasks.js` 的
            // `TASK_SCHEMA.parse`（还顺带派生 taskId、把时间归一成 ISO）。校验只有那一份，
            // 工具这边不另养一份更宽松的——两处各写一遍，迟早有一处先松掉。
            taskOf(event)
            outcome = await memory.taskBook.registerTask(event)
          } else if (call.action === 'complete') {
            outcome = await memory.taskBook.completeTask(call.taskId, { at: new Date(), note: call.note })
          } else {
            const patch = {}
            if (call.taskContent !== undefined) patch.taskContent = call.taskContent
            if (call.deadlineGiven === true) patch.deadline = call.deadline
            outcome = await memory.taskBook.amendTask(call.taskId, patch, { at: new Date() })
          }
        } catch (cause) {
          throw new Error(`差事本没有落笔：${cause instanceof Error ? cause.message : String(cause)}`)
        }
        // 本子变了，闹钟跟着对齐：核销的拆、改口的重建、新登记的挂上（§4.8）。
        await refreshTasks()
        const schedule = await pusher.reconcile(mirror.tasks, { actorSessionId: sessionId })
        const value = {
          action: call.action,
          task: wireTask(outcome.task),
          tasks: mine(),
          schedule: {
            status: schedule.status,
            ...(typeof schedule.reason === 'string' ? { reason: schedule.reason } : {}),
            ...(Number.isInteger(schedule.armed) ? { armed: schedule.armed } : {}),
            ...(Number.isInteger(schedule.disarmed) ? { disarmed: schedule.disarmed } : {}),
          },
          book: bookReport(),
        }
        if (typeof outcome.created === 'boolean') value.created = outcome.created
        if (typeof outcome.changed === 'boolean') value.changed = outcome.changed
        return value
      },
    }, {
      when: ({ agent }) => ledgerOf(agent.session).active === true,
    })
  }

  // 4. Per-agent visibility. `tools.restrict` is the supported way to hide one
  // global tool from one agent: schema presentation, lookup and execution all
  // read the same filtered view, so the model can neither see nor call it.
  const restrictions = new Map()
  let restrictWarned = false

  const restrictAgent = (agent) => {
    if (restrictions.has(agent)) return
    let release
    try {
      release = agent.ctx.tools.restrict({ deny: [TOOL_NAME] })
    } catch (error) {
      if (!restrictWarned) {
        restrictWarned = true
        ctx.logger.warn('life-ledger: cannot hide "%s" for one session: %o', TOOL_NAME, error)
      }
      return
    }
    let lifted = false
    restrictions.set(agent, () => {
      if (lifted) return
      lifted = true
      restrictions.delete(agent)
      release()
    })
  }

  const syncAgent = (agent, wantActive) => {
    const active = wantActive === undefined ? ledgerOf(agent.session).active === true : wantActive
    if (active) {
      restrictions.get(agent)?.()
      // 差事本与目标本的工具跟着"第一次真的有人开着"登记；之后一直在，`when` 挡着
      // off 会话。目标工具只读——目标的状态变更不是模型能替用户拍板的。
      ensureTaskTool()
      ensureGoalTool()
      ensureCognitionTool()
    } else restrictAgent(agent)
  }

  const agentOf = (session) => {
    for (const agent of ctx.agents.list()) {
      if (agent.session === session) return agent
      if (agent.session?.id !== undefined && agent.session.id === session?.id) return agent
    }
    return undefined
  }

  /**
   * Converge one session's live agent with the folded switch.
   *
   * `agent/created` fires once per agent, but the fold moves without one: a
   * switch command settles through any channel (typed, header toggle,
   * directory auto-on), a resumed log finishes loading after its agent was
   * announced, a remount replays history under live agents. Every one of those
   * lands as a session event before the next step resolves its tool set, so
   * re-deriving the restriction here — instead of only at creation and in the
   * command handler — is what keeps `when` and the per-agent restriction from
   * disagreeing across rounds. All call sites derive from the same fold, so
   * repeats are no-ops: an on session lifts once, an off session restricts
   * once.
   *
   * @param {object} session - the event's session; skipped when it has no live agent yet.
   */
  const syncSession = (session) => {
    if (session === undefined || session === null) return
    const agent = agentOf(session)
    if (agent === undefined) return
    const ledger = ledgerOf(agent.session)
    // A `command/run` without its `command/done` owns the visibility window:
    // the handler (or the auto-on attempt) already flipped optimistically for
    // the intent it is about to commit, and re-deriving from the still-false
    // fold here would re-add a deny between the lift and the done. The done
    // lands as its own session event and converges then.
    //
    // The window is bounded by the fold, not by this listener: an open slot is
    // dropped at the next turn boundary or after `PENDING_TIMEOUT_MS` of event
    // time (lib/fold.js), so a pairing that never lands cannot leave this return
    // on for the life of the session. The event that drops it converges right
    // here — the projection unit drives every committed event before this
    // plugin's own `session/event` listener sees it.
    if (ledger.pending !== null) return
    // Only one live agent owns a session id, so an entry for the same id under
    // a different object is a replaced agent. Release it first, then forget it:
    // the entry IS the only handle on that restriction, so dropping the entry
    // without lifting leaves a deny nobody can lift any more — harmless when
    // the old scope really was torn down (the lift is idempotent, a disposed
    // effect ignores its disposer), permanent when the disposal edge never
    // reported it. Lifting first is what makes the two cases the same.
    for (const known of [...restrictions.keys()]) {
      if (known === agent) continue
      const knownId = known.session?.id
      if (knownId !== undefined && session.id !== undefined && knownId === session.id) {
        restrictions.get(known)?.()
        restrictions.delete(known)
      }
    }
    syncAgent(agent)
  }

  ctx.effect(
    () => () => {
      for (const lift of [...restrictions.values()]) lift()
      restrictions.clear()
    },
    'life-ledger: drop per-agent tool restrictions',
  )

  ctx.on('agent/created', ({ agent }) => {
    syncAgent(agent)
  })
  // The agent's own context drops its restriction on disposal; forgetting the
  // entry here keeps the map from holding disposed agents for the plugin's life.
  ctx.on('agent/disposed', ({ agent }) => {
    restrictions.delete(agent)
  })
  // Sessions that already existed when this plugin activated (HMR, or a row
  // added to a running profile) get their first restriction here.
  for (const agent of ctx.agents.list()) syncAgent(agent)

  // 4b. Directory-scoped auto-on. The deployment default stays off; a session
  // created inside one of `config.autoOnDirs` opens its own ledger once, at the
  // first turn, and only through the command channel — so the session log keeps
  // a `command/run` + `command/done` pair, exactly as if the user had typed it.
  // The fold's command counter makes this a one-shot per session: the user's own
  // `/life-ledger off` (or any other invocation) is final. A failed attempt is
  // not final — it is rolled back and retried on the next turn, so a broken
  // command channel can never leave the session closed for good. What separates the
  // two is `ownedCommands` in the folded state (see `OWNED_SWITCH_MARK`), not a map
  // in this closure, so a remount disturbs neither the one-shot rule nor the retry.
  // An attempt that never had an agent to run on does not consume the turn's slot:
  // the agent is announced by its own event, and that event can land after the turn
  // boundary, so the next session event retries instead of the session staying
  // closed for its whole life.
  const autoOnConsidered = new Set()
  // 自动开的准入与"每轮最多一次"都按**观察到的回合序号**分槽：`turn/start` 一次加一，
  // `0` 表示这个会话还没见过回合边界（旧口径就是"第一个回合"）。只按会话记一个布尔值时，
  // `agent` 还没登记的那一次会白白占掉这个会话的唯一名额；改成按槽记，缺的那一轮不占名额，
  // 后面的回合照常再试。
  const autoOnTurns = new Map()
  // 每个会话最近一次真正发过命令的回合序号：同一轮里失败不再重发，下一个回合边界才再试
  // （一个坏掉的命令通道不该在每个事件上重写一行 `command/run`）。
  const autoOnAttemptedTurn = new Map()
  // Which switch commands in the log this code wrote itself is not tracked here.
  // The fold counts them (`state.ownedCommands`) off the `--auto` marker on the
  // line, so the answer is part of the projection state: a checkpoint restore or a
  // full refold reaches the same verdict. Bookkeeping in this scope would be empty
  // again after an HMR remount or a Host restart, and the plugin's own failed
  // attempt would then read as a decision the user had made — shutting the session
  // against auto-on for good.
  // An attempt whose command has not settled yet: a turn boundary that arrives
  // in the meantime must not issue a second one.
  const autoOnInflight = new Set()
  // One warning per session is enough to make a broken channel visible; the
  // retry itself keeps going quietly.
  const autoOnWarned = new Set()

  const maybeAutoOn = (session, event) => {
    if (config.autoOn !== true) return
    const sessionId = typeof session?.id === 'string' ? session.id : ''
    if (sessionId === '') return
    // 回合边界先记账：准入与"每轮最多一次"都按这个序号算。
    if (event?.type === 'turn/start') autoOnTurns.set(sessionId, (autoOnTurns.get(sessionId) ?? 0) + 1)
    const turn = autoOnTurns.get(sessionId) ?? 0
    // 还没见过第一个回合边界：这个会话的自动开还没到点（旧口径是"第一个回合"）。
    if (turn === 0) return
    if (autoOnConsidered.has(sessionId)) return
    if (autoOnInflight.has(sessionId)) return
    if (autoOnAttemptedTurn.get(sessionId) === turn) return
    // Forks and delegated children inherit the parent's cwd; they are not new
    // sessions the user started here, so they keep whatever switch state the
    // inherited log already decides.
    if (session?.header?.isSeeded === true || session?.header?.parentSession !== undefined) return
    const cwd = session?.header?.cwd
    if (!directoryMatches(cwd, config.autoOnDirs)) return
    const state = ledgerOf(session)
    if (state.active === true) {
      // Already on: leave it alone.
      autoOnConsidered.add(sessionId)
      return
    }
    // A switch command the user typed is final. `ownedCommands` is the fold's count
    // of the ones this code wrote — subtracted here so a failed attempt of ours does
    // not read as a decision the user made. Both numbers come from the state, which
    // is what keeps this verdict identical across a remount.
    if (state.commands > state.ownedCommands) {
      autoOnConsidered.add(sessionId)
      return
    }
    const agent = agentOf(session)
    if (agent === undefined) {
      // `agent/created` 与本插件自己的 `session/event` 监听没有先后保证：第一个回合边界
      // 到得比 agent 登记早时，旧实现直接静默放弃，这个会话就再也不会自动开。现在不占
      // 名额、也不记 `autoOnConsidered`——后面任何一个 session 事件都会再走一遍这里，
      // 直到 agent 出现（成功）或用户自己开关（`commands > ownedCommands`）。
      return
    }
    // 这一轮的名额在这里用掉：同一轮里再多的 session 事件都不再发第二次命令。
    autoOnAttemptedTurn.set(sessionId, turn)
    if (commandRuntime === null) {
      ctx.logger.warn('life-ledger: auto-on skipped for "%s": the command registry is not mounted', sessionId)
      autoOnConsidered.add(sessionId)
      return
    }
    autoOnInflight.add(sessionId)
    // Flip visibility synchronously: the step resolves its tool set after this
    // event, so the query tool is already visible when it matters. The flip is
    // optimistic — `finish` undoes it when the command does not get through.
    syncAgent(agent, true)
    const finish = (reason) => {
      autoOnInflight.delete(sessionId)
      const after = ledgerOf(session)
      // The attempt's own attribution needs no bookkeeping here: its `command/run`
      // carried the marker, so the fold already counted it in `ownedCommands` —
      // whether it succeeded, failed, or lands after this call returns.
      if (after.active === true) {
        // The folded state is what the tool gate and the next turn read, so that
        // — not the registry's `ok` — is what decides success.
        autoOnConsidered.add(sessionId)
        ctx.logger.info('life-ledger: auto-on for "%s" (cwd %s)', sessionId, cwd)
        return
      }
      // The ledger is still off, so the optimistic flip is rolled back from the
      // folded state rather than forced to `false`.
      syncAgent(agent)
      if (autoOnWarned.has(sessionId)) return
      autoOnWarned.add(sessionId)
      ctx.logger.warn('life-ledger: auto-on failed for "%s", retrying on the next turn: %o', sessionId, reason)
    }
    // The durable trace comes from the command itself, not from this call — and the
    // line carries `--auto`, so that trace also says who wrote it.
    void Promise.resolve(commandRuntime.execute(agent, `/${COMMAND_NAME} ${OWNED_SWITCH_ARGS}`, [], new AbortController().signal))
      .then(result => finish(result?.ok === false ? result.error : result))
      .catch(error => finish(error))
  }

  ctx.on('session/event', (session, event) => {
    // State-driven convergence: any committed event may move the fold (a
    // switch `command/done`, a resumed log catching up, a replay), and the
    // next step resolves its tool set after this dispatch. The restriction
    // follows every event, and so does `maybeAutoOn` — the turn boundary is its
    // usual entry, not its only one (see there).
    syncSession(session)
    // 自动开：回合边界是常规入口；agent 还没登记时，后面任何一个 session 事件都会
    // 再试一次（每轮最多一次，见 `maybeAutoOn`）。
    maybeAutoOn(session, event)
    if (event?.type !== 'turn/start') return
    // 回合边界扫一遍本子：逾期是派生的，注入段要念的"逾期几条"得是这一刻的账。
    // 只读不写（`scan` 只把翻了的行写回去，通常一行都没变），开关关着不碰它。
    // 顺手对齐闹钟（幂等）：定时器迟到、或者上一轮挂的时候 Host 还没就位，这里补上。
    if (ledgerOf(session)?.active === true) {
      void refreshTasks().then(() => pusher.reconcile(mirror.tasks), () => undefined)
    }
  })

  // 5. The switch. A user action, not an agent tool: the command registry logs
  // each invocation as `command/run` + `command/done`, which the projection
  // folds, and the client toggle reaches the same handler through
  // `ctx.remote.commands.execute`.
  ctx.inject(['commands'], (commandCtx) => {
    commandRuntime = commandCtx.commands
    commandCtx.commands.register({
      name: COMMAND_NAME,
      description: '开关本会话的生活台账：设定注入、记录派生、跨会话累计与查询工具。`desk` 念一遍账桌（欠账 / 案底 / 赏罚 / 认知 / 目标 / 行动，只读）；`desk-json` 给界面用的结构化输出；`export [sessionId] [category]` 导出事实（JSON）；`import <JSON数组>` 导回事实（一次最多 100 条）；`audit [n]` 看审计（只读）；`search <关键词> [条数]` 按词找事实；`digest` 跑周期小结（L3，需登记 digest 范围）；`act <key> [时限]` 记下建议，加时限则派成差事',
      input: { hint: 'on|off|status|desk|desk-json|export|import|audit|search|digest|act <key> [时限]' },
      handler: ({ agent, rawInput }) => {
        const word = rawInput.trim().toLowerCase()
        // 子命令是首词：`parseCommand` 给的 rawInput 带前导空格、后跟整段参数
        // （" export foo"），所以 `word === 'export'` 这种比法只能命中无参调用——
        // 带参的全掉到未知命令（`export 会话`、`audit 10`、`import [...]` 今天
        // 就是这么坏的：实测 Host 源码的 parseCommand，rawInput 原样透传）。
        // 首词切出来再比，各命令的 slice 取参原样不动；无参的 desk/desk-json/
        // status 保持 `===` 不动——"desk 多打个词"继续报错，不替用户猜。
        const sub = subcommandOf(rawInput)
        // 账桌：只读面板念的三段正文。面板拿不到本子，只把这里的抬头切段显示；
        // 核销权在对话里，所以这里一个能改账的入口都没有（§8.1）。
        //
        // 处理器是同步的（命令注册表与既有调用点都按这个形状写的），所以念的是镜像里
        // 那一份：每次差事工具改完本子都会重读，回合边界也会扫一遍逾期。顺手踢一次后台
        // 刷新，下一眼就是新的——但这一念不假装自己刚读过。
        // 结构化账桌：给 WebUI 的独立视图用，返回 JSON 而不是排版好的正文。
        //
        // 为什么用命令通道而不是新开一个 RPC：插件能拿到的通道就这一条（命令注册表），
        // 客户端也只有 `ctx.remote.commands.execute`。与其另造一条需要 Host 配合的
        // 通道，不如让同一条命令多一种输出形态——`desk` 给人看，`desk json` 给界面看。
        // 导出：`/life-ledger export [sessionId] [category]`
        //
        // 导出是用户权利的实现——数据是他的，要能拿走。默认导出全部可见事实
        // （墓碑与已被取代的不给，要得显式要），产出可直接存盘的 JSON。
        //
        // 走命令通道的理由同 desk-json：插件只有这一条通道。前缀 `__JSON__` 让
        // 客户端/用户知道这是机器读的。
        // 导入：`/life-ledger import <JSON数组>`
        //
        // export 的反方向——把以前导出的事实拿回来。JSON 直接贴在命令后面。
        // 处理器是同步的（见上），写库是异步的，所以这里分两步走：
        // 同步做解析 + 校验 + 去重（纯的 `importFacts`），能要的排队写库，
        // 返回里如实写"已排队"而不是"已写入"——写完没写完，这一眼还不知道。
        // 下一眼用 export / desk 就能看见它们在不在。
        //
        // 一次最多 100 条：命令通道是纯文本，几千条的 JSON 会撑爆一条消息。
        // 超了就报数，让用户分批导——静默截断等于让人以为"都恢复了"。
        if (sub === 'import') {
          const jsonText = rawInput.trim().slice('import'.length).trim()
          if (jsonText === '') {
            return {
              kind: 'error',
              text: '用法：/life-ledger import <JSON数组>（先用 `life-ledger validate-import` 在本地验一遍，再贴进来；一次最多 100 条）',
            }
          }
          let incoming
          try {
            incoming = JSON.parse(jsonText)
          } catch {
            return { kind: 'error', text: 'JSON 解析失败：贴进来的不是合法 JSON 数组（export 导出的 `facts` 那一段直接贴就行）' }
          }
          if (!Array.isArray(incoming)) {
            return { kind: 'error', text: '导入要的是 JSON 数组；export 导出的 `facts` 字段就是，直接贴那一段' }
          }
          const IMPORT_LIMIT = 100
          const batch = incoming.slice(0, IMPORT_LIMIT)
          const { kept, skipped, remapped } = importFacts(
            (() => { try { return memory.factsSnapshot() } catch { return [] } })(),
            batch,
          )
          const lines = [`收到 ${incoming.length} 条，本次处理 ${batch.length} 条：能要 ${kept.length} 条，跳过 ${skipped.length} 条。`]
          if (incoming.length > batch.length) {
            lines.push(`还有 ${incoming.length - batch.length} 条没处理——分批贴，每次最多 ${IMPORT_LIMIT} 条。`)
          }
          for (const skip of skipped.slice(0, 10)) {
            lines.push(`- 跳过 ${skip.id}：${skip.reason}`)
          }
          if (skipped.length > 10) lines.push(`……还有 ${skipped.length - 10} 条跳过，原因同上类推。`)
          for (const move of remapped.slice(0, 10)) {
            lines.push(`- 换槽 ${move.id}：seq ${move.fromSeq} → ${move.toSeq}（槽位被占，id 不动）`)
          }
          if (remapped.length > 10) lines.push(`……还有 ${remapped.length - 10} 条换槽。`)
          if (kept.length > 0) {
            // 写库是异步的，这里只排队：结果进日志，下一眼用 export / desk 验证。
            void memory.writeFactRows(kept).then(
              outcome => {
                if (outcome.ok !== true) ctx.logger?.warn('life-ledger: import 写入失败：%s', outcome.problem ?? '未知原因')
              },
              error => {
                ctx.logger?.warn('life-ledger: import 写入异常：%s', error instanceof Error ? error.message : String(error))
              },
            )
            lines.push(`已排队写入 ${kept.length} 条（异步落盘，用 export / desk 验证下一眼）。`)
          }
          return { kind: 'success', text: lines.join('\n') }
        }
        // 周期小结：`/life-ledger digest`
        //
        // L3 的第一个 kind——"有门无路"到"有路可走"的分界。纯计算：总览算成一段话，
        // 文本落行动账的 result 里（执行与留痕是同一件事）。按天去重：
        // 同一天跑第二次走执行器判重（skipped）。
        //
        // 处理器是同步的（act 同例）：正文现算现给，记账走 Promise。
        // 默认配置（actionGrants 为空）下会被拒——拒了也有痕：
        // 去设置页把 digest 登记上，或跑 audit 看拒的理由。
        if (word === 'digest') {
          try {
            const facts = (() => { try { return memory.factsSnapshot() } catch { return [] } })()
            const rows = Array.isArray(facts) && facts.length > 0 ? facts : []
            const goalRows = (() => { try { return goals.tree() } catch { return [] } })()
            const driftRows = (() => { try { return goalDrift(goals.list(), { now: new Date() }) } catch { return [] } })()
            const total = (() => {
              try { return memorySample(rows, { limit: 1 }).total } catch { return 0 }
            })()
            const overview = summarizeOverview({
              goals: goalRows,
              drifts: driftRows,
              candidates: [],
              memoryTotal: total,
              now: new Date(),
            })
            // 题眼句：同一批输入多算一步（认知 + 最近记忆），坏了只丢这句，
            // 计数和条目不受影响——digest 为 null 也不该把整段小结端走。
            let headline = null
            try {
              const factsForCognition = rows
              const cognitions = factsForCognition.length > 0
                ? activeCognitions(correctCognitions(deriveCognitions(factsForCognition, { now: new Date(), conflicts: findConflicts(factsForCognition) }), new Date()), { now: new Date() })
                : []
              const memoryView = memorySample(rows, { limit: 1 })
              const said = describeState({ overview, cognitions, memory: memoryView })
              headline = said.zh
            } catch {
              headline = null
            }
            const at = new Date().toISOString()
            const action = buildDigestAction({ overview, at })
            const text = renderDigestText(overview, headline)
            // perform 只包纯计算：读的全是上面已经算好的数，不重新读库。
            const done = executor.run({ action, perform: () => ({ text }) })
            void done.then(
              outcome => {
                if (outcome.ok !== true && outcome.status !== 'skipped') {
                  ctx.logger?.warn('life-ledger: digest 没记成（%s）', outcome.reason)
                }
              },
              error => {
                ctx.logger?.warn('life-ledger: digest 执行失败：%s', error instanceof Error ? error.message : String(error))
              },
            )
            return {
              kind: 'success',
              text: `${text}\n已送行动账记入（${action.actionKey}；结果以 /life-ledger audit 为准——没登记 digest 范围会被拒，拒了也有痕）。`,
            }
          } catch (cause) {
            return {
              kind: 'error',
              text: '小结算不出来：' + (cause instanceof Error ? cause.message : String(cause)),
            }
          }
        }
        // 检索：`/life-ledger search <关键词> [条数]`
        //
        // 结构化过滤（分类/时间/会话）之外的另一条路：按词找话。子串匹配，
        // 不分词（中文没空格可切，子串最诚实）；多词是 AND；只看有效行
        // （墓碑软删，检索不可见是它的语义）。最后一个纯数字词算条数，
        // 其余拼起来是查询——关键词本身含数字（如 70.3）不受影响，
        // 因为条数只认末尾那一个。
        if (sub === 'search') {
          const rest = rawInput.trim().slice('search'.length).trim()
          if (rest === '') {
            return { kind: 'error', text: '用法：/life-ledger search <关键词> [条数]（如：/life-ledger search 体重 10）' }
          }
          const { query, limit } = searchArgs(rest)
          try {
            const facts = (() => { try { return memory.factsSnapshot() } catch { return [] } })()
            const found = searchFacts(facts, { q: query, limit })
            if (found.total === 0) {
              return { kind: 'success', text: '没找到含“' + query + '”的事实。换词试试，或按分类/会话用 export 翻。' }
            }
            const lines = ['找到 ' + String(found.total) + ' 条（含“' + query + '”），看前 ' + String(found.hits.length) + ' 条：']
            for (const hit of found.hits) {
              const fact = hit.fact
              const when = typeof fact.time === 'string' && fact.time !== '' ? '（' + fact.time + '）' : ''
              lines.push('- ' + String(fact.id ?? '(unknown)') + when + '：' + String(fact.summary ?? ''))
            }
            if (found.total > found.hits.length) {
              lines.push('还有 ' + String(found.total - found.hits.length) + ' 条没摆下——加词收窄，或调大条数（上限 100）。')
            }
            return { kind: 'success', text: lines.join('\n') }
          } catch (cause) {
            return {
              kind: 'error',
              text: '检索失败：' + (cause instanceof Error ? cause.message : String(cause)),
            }
          }
        }
        // 审计：`/life-ledger audit [n]`
        //
        // 谁动了什么只读一页：本进程的行动账（重启即空）+ 落盘的事实修订。
        // 纯现算，不记新账——审计是看，看一眼不能留下痕迹。
        // n 是最近条数（默认 20，上限 100），非法输入回默认，不报错。
        if (sub === 'audit') {
          const parts = rawInput.trim().split(/\s+/u).slice(1)
          const arg = parts[0] !== undefined && parts[0] !== '' ? parts[0] : undefined
          try {
            const view = summarizeAudit({
              actions: (() => { try { return actionLog.list() } catch { return [] } })(),
              facts: (() => { try { return memory.factsSnapshot() } catch { return [] } })(),
              now: new Date(),
              limit: arg,
              // 水位账：桥的跨写者收敛计数。库不可用时 null，审计照跑、水位行不显。
              watermark: (() => { try { return memory.watermarkAudit() } catch { return null } })(),
            })
            return { kind: 'success', text: renderAuditBlock(view) }
          } catch (cause) {
            return {
              kind: 'error',
              text: `审计失败：${cause instanceof Error ? cause.message : String(cause)}`,
            }
          }
        }
        if (sub === 'export') {
          const parts = rawInput.trim().split(/\s+/u).slice(1)
          const filter = {}
          if (parts[0] !== undefined && parts[0] !== '') filter.sessionId = parts[0]
          if (parts[1] !== undefined && parts[1] !== '') filter.category = parts[1]
          try {
            const facts = memory.factsSnapshot()
            const rows = exportFacts(Array.isArray(facts) ? facts : [], filter)
            // 通道是纯文本，几千条事实的 JSON 会撑爆一条消息。给个上限并如实说
            // 截到哪了——导出被静默截断等于让人以为拿到的是全部，那是最坏的一种
            // "看起来成功"。要全量就按 sessionId / category 分开导。
            const EXPORT_LIMIT = 500
            const kept = rows.slice(0, EXPORT_LIMIT)
            const payload = {
              exportedAt: new Date().toISOString(),
              filter,
              count: rows.length,
              truncated: rows.length > kept.length,
              ...(rows.length > kept.length
                ? { hint: `共 ${rows.length} 条，只导出了前 ${kept.length} 条；按 sessionId 或 category 分开导能拿全` }
                : {}),
              facts: kept,
            }
            return { kind: 'success', text: `__JSON__${JSON.stringify(payload)}` }
          } catch (cause) {
            return {
              kind: 'error',
              text: `导出失败：${cause instanceof Error ? cause.message : String(cause)}`,
            }
          }
        }
        if (word === 'desk-json') {
          void refreshTasks()
          const state = ledgerViewOf(agent.session)
          let cards = []
          try {
            cards = verdicts.listAll()
          } catch {
            cards = []
          }
          // 认知：现算 + 纠正簿过滤 + 只看有效的。
          let cognitions = []
          try {
            const facts = memory.factsSnapshot()
            if (Array.isArray(facts) && facts.length > 0) {
              const items = deriveCognitions(facts, { now: new Date(), conflicts: findConflicts(facts) })
              cognitions = activeCognitions(correctCognitions(items, new Date()), { now: new Date() })
            }
          } catch {
            cognitions = []
          }
          // 目标：树 + 偏差。
          let goalRows = []
          let driftRows = []
          try {
            goalRows = goals.tree()
            driftRows = goalDrift(goals.list(), { now: new Date() })
          } catch {
            goalRows = []
            driftRows = []
          }
          // 行动：候选 + 已执行记录。
          let candidates = []
          try {
            candidates = discoverCandidates({
              cognitions,
              tasks: mirror.tasks,
              drifts: driftRows,
              now: new Date(),
            })
          } catch {
            candidates = []
          }
          // 记忆一览 + 审计：八个视图的数据层第一步。只给数据，不排版——
          // 排版是客户端的事（client.js 的大脑视图以后按块认领）。
          // 块各自 try，坏一块不连累整页（与上面各块同一口径）。
          let memoryView = { total: 0, byCategory: {}, recent: [] }
          try {
            memoryView = memorySample(
              (() => { try { return memory.factsSnapshot() } catch { return [] } })(),
              { limit: 20 },
            )
          } catch {
            memoryView = { total: 0, byCategory: {}, recent: [] }
          }
          let auditView = null
          try {
            auditView = summarizeAudit({
              actions: (() => { try { return actionLog.list() } catch { return [] } })(),
              facts: (() => { try { return memory.factsSnapshot() } catch { return [] } })(),
              now: new Date(),
              limit: 10,
              watermark: (() => { try { return memory.watermarkAudit() } catch { return null } })(),
            })
          } catch {
            auditView = null
          }
          // 总览：八个视图之首。输入是上面已经算好的四样，不重新读库。
          // 叙述句是总览的附带产出（同一批输入多算一步），坏了只丢句子，
          // 计数和要紧事不受影响——总览为 null 时整块都是 null，不半吊子。
          let overviewView = null
          try {
            overviewView = summarizeOverview({
              goals: goalRows,
              drifts: driftRows,
              candidates,
              memoryTotal: memoryView.total,
              now: new Date(),
            })
            try {
              overviewView.narrative = describeState({ overview: overviewView, cognitions, memory: memoryView })
            } catch {
              overviewView.narrative = null
            }
          } catch {
            overviewView = null
          }
          const payload = {
            active: state.active === true,
            readAt: mirror.readAt === null ? null : new Date(mirror.readAt).toISOString(),
            tasks: mirror.tasks,
            verdicts: cards,
            cognitions,
            goals: goalRows,
            drifts: driftRows,
            candidates,
            actions: actionLog.list(),
            actionStats: actionLog.stats(),
            memory: memoryView,
            audit: auditView,
            overview: overviewView,
            stats: {
              facts: (() => {
                try {
                  const facts = memory.factsSnapshot()
                  return Array.isArray(facts) ? facts.length : 0
                } catch {
                  return 0
                }
              })(),
              memoryStatus: memory.stats().status,
            },
          }
          // 结构化返回走 success + text：命令通道的 value 形状是既定的，text 是唯一
          // 能带任意内容的地方。前缀 `__JSON__` 让客户端知道这不是给人读的。
          return { kind: 'success', text: `__JSON__${JSON.stringify(payload)}` }
        }
        if (word === 'desk') {
          void refreshTasks()
          const state = ledgerViewOf(agent.session)
          let cards = []
          try {
            cards = verdicts.listAll()
          } catch {
            cards = []
          }
          const desk = renderDesk({ tasks: mirror.tasks, verdicts: cards, records: state.records })
          const stale = mirror.readAt === null ? '这一眼还没读到本子上。' : `读到的是 ${clockText(mirror.readAt)} 那一份账。`
          const note = state.active === true ? '' : '（本会话还没开启台账，案底与赏罚是空的；欠账照念。）\n'
          // 数字大脑那段：认知、目标、行动各念一块。读者是用户本人——他要能看见
          // "系统现在怎么理解我"，以及"它想做什么、凭什么"。三块都只读，也都没有
          // 一个能改状态的入口。
          const brain = brainText()
          return { kind: 'success', text: `${note}${desk}\n${stale}${brain === '' ? '' : `\n\n${brain}`}` }
        }
        // 执行一条已提出的建议：`/life-ledger act <actionKey> [时限]`。
        //
        // 只认账上真的提出过的那一条（先 discoverCandidates 现算一遍，再按 key 找），
        // 所以不能凭手打一个 key 就凭空执行。级别由那条建议自己带着——现在全是 L1。
        //
        // 不带时限 = 老路：只"记下"（L1，不动账）。带时限 = 用户亲手派活：
        // 建议原话抄成差事内容，时限按给的解析，L2 建差事 + 挂闹钟 + 行动账留痕。
        // 时限是用户亲手给的，机器不发明——这就是 L2 在这里唯一的生产者。
        if (word.startsWith('act')) {
          const rest = rawInput.trim().slice(3).trim()
          const gap = rest.search(/\s/u)
          const key = gap < 0 ? rest : rest.slice(0, gap)
          const deadlineRaw = gap < 0 ? '' : rest.slice(gap).trim()
          if (key === '') return { kind: 'error', text: '用法：/life-ledger act <actionKey> [时限]（先跑 /life-ledger desk 看有哪些；时限如 2026-12-20，或"无"）' }
          void refreshTasks()
          const candidates = discoverCandidates({
            drifts: (() => {
              try {
                return goalDrift(goals.list(), { now: new Date() })
              } catch {
                return []
              }
            })(),
            cognitions: (() => {
              try {
                const facts = memory.factsSnapshot()
                if (!Array.isArray(facts) || facts.length === 0) return []
                return activeCognitions(
                  deriveCognitions(facts, { now: new Date(), conflicts: findConflicts(facts) }),
                  { now: new Date() },
                )
              } catch {
                return []
              }
            })(),
            tasks: mirror.tasks,
            now: new Date(),
          })
          const picked = candidates.find(item => item.actionKey === key)
          if (picked === undefined) {
            return { kind: 'error', text: `账上没有这条建议：${key}。跑 /life-ledger desk 看现在有哪些。` }
          }
          // 派活路：L1 建议 + 用户亲手给的时限 = L2 建差事。digest 那种 L3 不在此路；
          // 非 L1 的建议（以后万一有）也不在此路——升级只能用户亲手升，不能 Routine 滑。
          if (deadlineRaw !== '') {
            if (picked.level !== 'L1') {
              return { kind: 'error', text: `这条是 ${picked.level}，act 只给 L1 建议派活——不可逆的事不在输入框里办。` }
            }
            const sessionId = agent.session.id
            let event = null
            let taskId = ''
            try {
              // 缺省 seq 取这一眼的毫秒时刻：同一毫秒里连着派两条也不会撞成一条
              // （差事工具同例，撞了往后挪一格）。显式给 seq 就是"这一次事件"。
              let seq = Date.now()
              const taken = new Set(mirror.tasks.map(task => task.taskId))
              while (taken.has(taskIdOf(sessionId, seq))) seq += 1
              taskId = taskIdOf(sessionId, seq)
              const cfg = config.snapshot()
              const goalId = picked.payload !== null && typeof picked.payload === 'object'
                && typeof picked.payload.goalId === 'string' ? picked.payload.goalId : undefined
              event = taskEventFromSuggestion({
                reason: picked.reason,
                goalId,
                sessionId,
                seq,
                deadline: deadlineRaw,
                issuedAt: new Date(),
                frameworkVersion: cfg.frameworkVersion,
              })
              taskOf(event)
            } catch (cause) {
              return {
                kind: 'error',
                text: '差事没派出去：' + (cause instanceof Error ? cause.message : String(cause)),
              }
            }
            const at = new Date().toISOString()
            const action = actionOf({
              actionKey: `act-task:${picked.actionKey}`,
              level: 'L2',
              kind: 'create-task',
              reason: `派活：${picked.reason}`,
              evidence: [picked.actionKey, ...picked.evidence],
              payload: { reversible: true, taskId },
              rollback: '完成或改口该差事（差事工具 complete/amend）',
              at,
            })
            // perform 里三连：落本子、刷新这一眼、对齐闹钟（差事工具同序）。
            // 同一 key 同一天重派走执行器判重（skipped），不会立第二格。
            const done = executor.run({
              action,
              perform: async () => {
                const outcome = await memory.taskBook.registerTask(event)
                await refreshTasks()
                await pusher.reconcile(mirror.tasks, { actorSessionId: sessionId })
                return { taskId: outcome.task.taskId, created: outcome.created }
              },
            })
            void done.then((outcome) => {
              if (outcome.ok !== true && outcome.status !== 'skipped') {
                ctx.logger.warn('life-ledger: 派活 %s 没成（%s）', picked.actionKey, outcome.reason)
              }
            })
            return {
              kind: 'success',
              text: `派活已送出：${picked.reason}\n时限 ${event.deadline === null ? '不设时限' : event.deadline}。差事 ${taskId}（同一条重派会判重，不立第二格）。落账与闹钟走行动账，结果以 /life-ledger audit 为准。`,
            }
          }
          // 执行体只做"记下来"这一件事：把这条建议写进行动账，作为"已确认要跟进"。
          // 真正改状态的动作（建差事、发提醒）走既有工具，不在这里重复实现。
          const done = executor.run({
            action: picked,
            perform: () => ({ acknowledged: picked.actionKey, at: new Date().toISOString() }),
          })
          // 处理器是同步的：先把话说出去，账由 Promise 自己落。
          void done.then((outcome) => {
            if (outcome.ok !== true) {
              ctx.logger.warn('life-ledger: 行动 %s 没成（%s）', picked.actionKey, outcome.reason)
            }
          })
          return {
            kind: 'success',
            text: `记下了：${picked.reason}\n级别 ${picked.level}（建议，不动账）。要派成差事，在 key 后面加时限：/life-ledger act ${picked.actionKey} 2026-12-20（或"无"）。`,
          }
        }
        if (word === '' || word === 'status') {
          const state = ledgerViewOf(agent.session)
          const stats = memory.stats()
          const memoryLine = stats.status === 'ready'
            ? `跨会话库：${stats.facts} 条 / ${stats.sessions} 个会话。`
            : `跨会话库：不可用（${memory.unavailableReason()}）。`
          // Self-proof: the visible verdict below reads the same two gates a
          // step resolves (the `when` condition and this agent's restriction),
          // so `active` and what this agent can call cannot silently disagree.
          // A mismatch reads as blocked: the restriction converges on the next
          // session event, and the report says so instead of claiming on.
          const visible = state.active === true && !restrictions.has(agent)
          const visibilityLine = visible
            ? '本 agent 可调用 life_ledger。'
            : state.active === true
              ? '本 agent 暂不可调用 life_ledger（限制收敛中，下一个会话事件后恢复）。'
              : '本 agent 不可见 life_ledger。'
          return {
            kind: 'success',
            text: state.active
              ? `生活台账已开启：${state.records.length} 条记录，${Object.keys(state.latest).length} 个分类有新快照，口径 v${config.frameworkVersion}。${memoryLine}${visibilityLine}用 /life-ledger off 关闭。`
              : `生活台账已关闭（默认）。用 /life-ledger on 在本会话开启。${memoryLine}${visibilityLine}`,
          }
        }
        const wanted = toggleIntent(rawInput)
        if (wanted === null) return { kind: 'error', text: `用法：/${COMMAND_NAME} on | off | status` }
        // Flip visibility now. A step resolves its tool set (`tools.resolve`)
        // before `agent/pre-step` dispatches, so a pre-step listener would be
        // one step late; the command handler already knows the intent it is
        // about to commit.
        syncAgent(agent, wanted)
        return {
          kind: 'success',
          text: wanted
            ? '生活台账已开启：设定摘要会注入本会话，消息开始进入台账，跨会话累计开始入库，life_ledger 可查。'
            : '生活台账已关闭：设定不再注入，查询工具隐藏，台账不再对外产出，也不再写入跨会话库。已产出的记录保留在派生状态与本地库里，重新开启即完整。',
        }
      },
    })
  })

  // 挂载期这一次读也走一份快照：两个字段逐次读，中间落了热更新，日志里念的就是
  // 一份从未同时成立的配置。第一次解析失败时 `snapshot()` 给的是默认值，挂载照样
  // 走完（见 `liveConfig`）。
  const mounted = config.snapshot()
  ctx.logger.info(
    'life-ledger: ready (%d categories, projection "%s", framework v%s)',
    mounted.categories.length,
    PROJECTION_KEY,
    mounted.frameworkVersion,
  )
}
