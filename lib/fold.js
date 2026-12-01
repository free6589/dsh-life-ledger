/**
 * The ledger's pure fold: one `apply(state, event)` over committed session
 * events, plus the read helpers the prompt section and the query tool share.
 *
 * Two things are derived from the log and nothing else:
 *
 * - the per-session on/off switch, folded from the `command/run` /
 *   `command/done` pair that the command registry writes for
 *   `/control-ledger on|off`. Those are existing event types, so the log stays
 *   replayable by readers that know nothing about this plugin; a plugin-owned
 *   event type would force every reader to understand it (or refuse to reopen
 *   the session), which is why none is added.
 * - the classified timeline: every user prompt and assistant reply is scored
 *   against the configured keyword rules, and each hit becomes one record
 *   `{ seq, time, role, category, summary }`.
 *
 * No clock, no I/O, no randomness: the same log always folds to the same
 * state, which is what makes resume, fork and a cache-restored checkpoint agree
 * with a full replay.
 *
 * The fold classifies while the switch is off as well. DSH drives one
 * projection unit across every session and cannot be stopped per session, and
 * the switch must not lose the history written before it was turned on — so
 * "off" is enforced where it is observable: no prompt section, no tool, no
 * client value. See docs/DETAIL.md.
 */

import { FALLBACK_CATEGORY } from './config.js'
import { FRAMEWORK_VERSION, alsoMentions, categoryFromSubtypes, describe, keywordHits } from './taxonomy.js'

/** Projection key this plugin owns. */
export const PROJECTION_KEY = 'controlLedger'

/** Slash command that carries the per-session switch. */
export const COMMAND_NAME = 'control-ledger'

/**
 * Argument marker naming the switch line this plugin writes itself.
 *
 * The command registry stamps every invocation `source: { kind: 'user' }` — it
 * does not record who called `commands.execute` — so the plugin cannot tell its
 * own line from a typed one by any field the log keeps for it. The line itself
 * therefore carries the difference: the directory-scoped auto-on invokes
 * `/control-ledger on --auto`, and the fold counts the marked invocations as
 * `ownedCommands`. That makes authorship a fact of the log, which is what lets
 * the projection persist it instead of a map that a remount empties.
 */
export const OWNED_SWITCH_MARK = '--auto'

/** The arguments the auto-on invokes: a switch intent plus {@link OWNED_SWITCH_MARK}. */
export const OWNED_SWITCH_ARGS = `on ${OWNED_SWITCH_MARK}`

/** Model-facing query tool. */
export const TOOL_NAME = 'control_ledger'

/**
 * Persisted-cache invalidation version; bump when the fold's shape or meaning
 * changes. v2 added `subtype` / `about` / `fields` / `frameworkVersion` to every
 * record; v3 added the `commands` counter, so an older checkpoint must not be
 * reused; v4 added the session context captured at `init` — a v3 checkpoint
 * carries no header and no fork boundary, and the ingest guard must not run on a
 * state that cannot tell an inherited event from one the session produced; v5
 * means the per-category snapshot is trimmed together with the timeline, so a v4
 * checkpoint may still carry a `latest` entry whose record `maxRecords` has
 * already evicted — and that entry would be re-injected as if it had never gone;
 * v6 adds `ownedCommands`, how many of the counted invocations this plugin wrote
 * itself. That count used to live in a Map beside the plugin, which an HMR
 * remount or a Host restart started empty: the plugin's own failed auto-on was
 * then read as a decision the user had made, and the session stayed shut for
 * good. A v5 checkpoint has no field to say which invocations were the plugin's,
 * and cannot be given one — see `createLedgerProjection().stateSchema.parse`.
 */
export const STATE_VERSION = 6

/**
 * Parse one switch argument string into its intent and its authorship.
 *
 * A person writes `/control-ledger on|off|status`. The plugin's directory-scoped
 * auto-on invokes the same command with {@link OWNED_SWITCH_MARK} appended, which
 * changes nothing about the intent and everything about who is recorded as
 * having asked for it.
 *
 * `owned` is deliberately independent of the intent: an invocation the plugin
 * wrote is its own whatever the arguments say, exactly as every invocation
 * counts toward `commands` whether it parsed or not. The two counters then stay
 * comparable — `commands > ownedCommands` reads as "somebody else wrote a line
 * here", which is the only question the auto-on asks.
 *
 * @param {unknown} rawInput - the command's raw argument text.
 * @returns {{intent: boolean|null, owned: boolean}} `intent` is null when the line
 *   is not a switch; `owned` says this plugin wrote it.
 */
export function parseSwitch(rawInput) {
  const words = String(rawInput ?? '').trim().toLowerCase().split(/\s+/u).filter(word => word !== '')
  const owned = words.includes(OWNED_SWITCH_MARK)
  const rest = owned ? words.filter(word => word !== OWNED_SWITCH_MARK) : words
  const intent = rest.length !== 1 ? null : rest[0] === 'on' ? true : rest[0] === 'off' ? false : null
  return { intent, owned }
}

/**
 * How long an unanswered `command/run` may hold the switch slot, in milliseconds
 * of event time.
 *
 * The slot exists for one narrow reason: between its `command/run` and the
 * `command/done` that pairs with it, the handler has already flipped visibility
 * optimistically, and re-deriving visibility from the still-unflipped fold in
 * that gap would re-add a deny. That window is the handler's own lifetime, so it
 * is short.
 *
 * It has to end, though. A run whose done never lands — the handler threw before
 * the registry could pair it, a checkpoint was taken mid-command, a channel
 * dropped the pairing — used to leave the slot set for the life of the log, and
 * `syncSession` skips every later convergence while a slot is open (index.js).
 * One lost pairing therefore froze that session's visibility on whatever the
 * optimistic flip left behind: tool visible while the fold says off, or hidden
 * while the fold says on, with nothing left to break the tie.
 *
 * The deadline is measured on the events' own timestamps, never on a clock read,
 * so a replay reaches the same state as the live pass did: the fold stays a pure
 * function of the log (see the module comment).
 */
export const PENDING_TIMEOUT_MS = 30_000

/** Parse `/control-ledger <input>` into a switch intent, or null when it is not one. */
export function toggleIntent(rawInput) {
  return parseSwitch(rawInput).intent
}

/** Collapse whitespace and bound one message's text to a single summary line. */
export function summarize(value, maxChars) {
  const collapsed = String(value ?? '').replace(/\s+/gu, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`
}

/** Join the text blocks of one message's content; images and other blocks are ignored. */
export function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'object' && block !== null && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/**
 * Score one text against the configured rules.
 *
 * Every distinct keyword that appears counts once; the highest count wins and an
 * equal count keeps the earlier-declared category, so the outcome is a stable
 * function of the configuration rather than of object iteration order.
 *
 * Matching is the taxonomy's `keywordHits`, not a bare `includes`: CJK keywords
 * match as substrings, but a keyword that is pure ASCII has to sit on a word
 * boundary. Without that, `edge` counts inside `control-ledger`, `ml` inside
 * `html`, and a code-review note lands in the ledger as a release event — the
 * same false hit `lib/taxonomy.js` already guards against one level down, so
 * both levels now answer to one rule.
 *
 * @param {string} value - the message text.
 * @param {readonly {id: string, keywords: readonly string[]}[]} rules - configured categories in order.
 * @returns {{category: string, hits: string[]}} the winning category and its hits.
 */
export function classify(value, rules) {
  const haystack = value.toLowerCase()
  let winner = FALLBACK_CATEGORY
  let best = []
  for (const rule of rules) {
    if (rule.keywords.length === 0) continue
    const hits = []
    for (const keyword of rule.keywords) {
      if (keywordHits(haystack, keyword.toLowerCase())) hits.push(keyword)
    }
    if (hits.length > best.length) {
      winner = rule.id
      best = hits
    }
  }
  return { category: winner, hits: best }
}

/**
 * The immutable session metadata the fold keeps.
 *
 * `init(header, inheritedEventCount)` is handed both by the projection registry,
 * so dropping them means the fold cannot answer the one question a fork makes
 * unavoidable: which of these events did this session produce, and which did it
 * inherit from the log it was seeded with?
 *
 * `inheritedEvents` stays `null` when the caller did not say. `0` is a fact — an
 * ordinary session, or a fork taken from an empty log — while `null` is an
 * unknown, and the two must not be conflated: the first means "nothing to skip",
 * the second means "never guess".
 *
 * @param {object} [header] - the `SessionHeader` handed to `init`.
 * @param {number} [inheritedEventCount] - the fork-inherited prefix length.
 * @returns {{id: string, cwd: string|null, seeded: boolean, parentSession: string|null, inheritedEvents: number|null}} the context.
 */
export function sessionContextOf(header, inheritedEventCount) {
  const inherited = Number.isInteger(inheritedEventCount) && inheritedEventCount >= 0
    ? inheritedEventCount
    : null
  return {
    id: typeof header?.id === 'string' ? header.id : '',
    cwd: typeof header?.cwd === 'string' ? header.cwd : null,
    // Fork lineage as the runtime records it. A fork taken from an empty log is
    // seeded with an inherited prefix of zero, so this flag alone never decides
    // what to skip.
    seeded: header?.isSeeded === true,
    // Recorded, not trusted as provenance: an ordinary fork omits it, and a
    // fork of a fork names a parent that never wrote its grandparent's events.
    parentSession: typeof header?.parentSession === 'string' ? header.parentSession : null,
    inheritedEvents: inherited,
  }
}

/**
 * Which session owns a record — the session part of its durable key — or `null`
 * when the record must not be stored at all.
 *
 * A record is owned by the session whose log first carried its event. In a fork,
 * every event inside the inherited prefix belongs to the session that produced
 * it, and no local metadata can name that session: `buildForkSeed` copies the
 * source events verbatim (same `seq`, same `time`) and an ordinary fork carries
 * no `parentSession`, while a fork of a fork inherits events its direct parent
 * never wrote. So an inherited record has no provable owner, and filing it under
 * the fork would be exactly the duplication this guard exists to stop: the fact
 * would gain a second row under a second key.
 *
 * Everything the session appended itself is unambiguously its own.
 *
 * @param {object} sessionContext - `sessionContextOf()` output, from the fold state.
 * @param {{seq?: number}} record - one fold record.
 * @returns {string|null} the owning session id, or null to leave the record out.
 */
export function factOwnerOf(sessionContext, record) {
  const id = typeof sessionContext?.id === 'string' ? sessionContext.id : ''
  if (id === '') return null
  const seq = record?.seq
  if (!Number.isInteger(seq) || seq < 0) return null
  const inherited = sessionContext?.inheritedEvents
  if (inherited === null || inherited === undefined) {
    // A seeded session with no stated boundary: history is present but its cut is
    // unknown, so nothing can be attributed. An ordinary session has no history to
    // mis-attribute, so its own records stay ingestible.
    return sessionContext?.seeded === true ? null : id
  }
  return seq < inherited ? null : id
}

/**
 * Empty fold state: off, no records.
 *
 * `frameworkVersion` is part of the state, not only of each record: a cached
 * checkpoint must be able to say which generation of rules produced it. The
 * session context is part of it for the same reason — it is metadata of the log
 * being folded, not an input to any transition.
 *
 * @param {string} [frameworkVersion] - the resolved methodology version.
 * @param {object} [header] - the `SessionHeader` handed to `init`.
 * @param {number} [inheritedEventCount] - the fork-inherited prefix length.
 * @returns {object} the initial state.
 */
export function initState(frameworkVersion = FRAMEWORK_VERSION, header, inheritedEventCount) {
  return {
    active: false,
    toggles: 0,
    // Every `/control-ledger` invocation in this session's log, successful or
    // not. The directory-scoped auto-on reads it: once the user typed the
    // switch even once, the plugin never opens the ledger on its own again.
    commands: 0,
    // How many of those invocations this plugin wrote itself (an `--auto` line).
    // The auto-on's rule is `commands > ownedCommands`: the difference is
    // somebody else's line. Both counters are part of the folded state, so a
    // checkpoint restore and a full replay reach the same verdict — which a Map
    // in the plugin's own scope could not promise past a remount.
    ownedCommands: 0,
    // The one switch command that has run but not settled yet: `{ commandId,
    // wanted, since, sinceSeq }`. While it is open it keeps visibility where the
    // handler's optimistic flip put it (index.js), so the fold and the agent may
    // disagree for that window and no longer. Both `since` (event time) and
    // `sinceSeq` (log position) are here so the slot can never outlive its
    // window — see `PENDING_TIMEOUT_MS` and `pendingExpired`.
    pending: null,
    records: [],
    latest: {},
    dropped: 0,
    frameworkVersion,
    session: sessionContextOf(header, inheritedEventCount),
  }
}

/**
 * 一条消息事件的正文：两种事件把它放在不同的键上。
 *
 * `user/message` 的正文在 `data.content`；`assistant/message` 的 `data` 顶层只有
 * `turn` / `step` / `message` / `usage` / `stream`，回复本身在 `data.message.content`
 * （`scripts/import-expanded.mjs` 从归档搬记录时读的也是这一把键）。只读
 * `data.content` 的话，assistant 的正文永远是空串，`recordOf` 就在判空那一行把每条
 * 回复都丢掉——而 `config.roles` 默认含 assistant，assistant 又没有 user 那一道
 * `source.kind` 闸门，文档也写着两种消息都折成记录。所以这是取错了键，不是一档过滤。
 *
 * @param {object} event - 一条已提交的会话事件。
 * @returns {unknown} 交给 {@link textOf} 的正文；两种形状都没有时是 undefined。
 */
function messageContentOf(event) {
  const data = event?.data
  if (data === null || typeof data !== 'object') return undefined
  // 两把键不会同时出现，`??` 只用来容忍两种形状，不是在挑优先级。
  return data.content ?? data.message?.content
}

/** `HH:MM` → 当日分钟数；形状不对就是 null（`resolveConfig` 已经拦过，这里只兜底）。 */
function clockMinutes(value) {
  const matched = /^(\d{2}):(\d{2})$/u.exec(typeof value === 'string' ? value : '')
  if (matched === null) return null
  return Number(matched[1]) * 60 + Number(matched[2])
}

/**
 * 睡线之后的 user 消息：`lateNight` 候选标记。
 *
 * 复盘里的 23:40 那条就是这么漏的——过线一小时四十分钟还在线，台账一个字没说，全靠
 * 用户临场想起来。这里只做候选：标一个
 * `fields.lateNight`，不写违规、不写裁决、不改这条消息的分类，用不用归用户。
 *
 * 判线唯一来源是 `config.routine.sleepBaseline`，不写死钟点，也不看分类表：这条消息
 * 最后归哪一格，跟它几点发的，是两件事。窗口取 `[sleepBaseline, 24:00)`——只认当天过了
 * 睡线这一段；凌晨那段没有界线可依（`wakeBaseline` 管的是"该起没起"，不是"还没睡"），
 * 替用户猜出一段，就是替用户定了规矩。
 *
 * 时刻读事件自带的 `time`，按时钟读本地时间（与画像的 `dayIndexOf`、注入段的作息基准
 * 同一把尺），不读当前时钟：重放同一条日志永远得到同一个答案。
 *
 * @param {object} event - 一条会话事件。
 * @param {object} config - resolved plugin config。
 * @returns {boolean} 是否落在睡线之后。
 */
export function lateNightOf(event, config) {
  const line = clockMinutes(config?.routine?.sleepBaseline)
  const millis = eventMillis(event?.time)
  if (line === null || millis === null) return false
  const at = new Date(millis)
  return at.getHours() * 60 + at.getMinutes() >= line
}

/** One assistant/user message event as a ledger record, or null when it is not classifiable. */
function recordOf(event, config) {
  if (event.type !== 'user/message' && event.type !== 'assistant/message') return null
  // A compaction or another rewrite replaces surface nodes; it is derived text,
  // not a new utterance, so it never enters the timeline.
  if (event.surfaceOp !== 'append') return null
  const role = event.type === 'user/message' ? 'user' : 'assistant'
  if (!config.roles.includes(role)) return null
  // `source.kind === 'user'` is a human prompt. Anything else (file-change
  // notices, skill content, cron and goal rounds) is injected context and must
  // not be read as a report from the person.
  if (role === 'user' && event.data?.source?.kind !== 'user') return null
  const body = textOf(messageContentOf(event)).trim()
  if (body === '') return null
  const detail = classifyRecordText(body, config)
  // 候选标记只进 `fields`，两样都不改判定：`also` 是这句话还点到哪些落选档（分类层
  // 算的），`lateNight` 是它几点发的（事件层算的）。两个键都只在为真时出现——`fields`
  // 是"可入上下文的枚举"，空着就空着，不摆一个 false 让读的人自己筛。
  const fields = role === 'user' && lateNightOf(event, config)
    ? { ...detail.fields, lateNight: true }
    : detail.fields
  return {
    seq: event.seq,
    time: new Date(event.time).toISOString(),
    role,
    category: detail.category,
    subtype: detail.subtype,
    about: detail.about,
    fields,
    summary: summarize(body, config.summaryChars),
    frameworkVersion: config.frameworkVersion,
  }
}

/**
 * 一条消息文本的完整归类：主分类（配置规则）→ 细分/字段/about（taxonomy）。
 *
 * 主分类零命中时让二级关键词再投一次票，避免"提肛练习"这种说法落进 other。
 *
 * @param {string} text - 原文。
 * @param {object} config - resolved plugin config。
 * @returns {{category: string, subtype: string, about: string, fields: object}} 归类结果。
 */
export function classifyRecordText(text, config) {
  const { category } = classify(text, config.categories)
  const rescued = category === FALLBACK_CATEGORY ? categoryFromSubtypes(text) : null
  const detail = describe({ category: rescued ?? category }, text)
  // 落选档的候选线索与细分同一层：主分类只能选一格，这句话还说了别的档就记在
  // `fields.also` 里，别让它随落选一起消失（08:20 晨报里的熬夜自白）。
  const also = alsoMentions(text, detail.category)
  const fields = also.length === 0 ? detail.fields : { ...detail.fields, also }
  // 细分与字段按归类那一刻的分类抽（那是 taxonomy 的事），键按当前分类表定——
  // 兜底投票投的是 taxonomy 的固定分类，可能不在 `config.categories` 里，那个 id
  // 写下去，读侧按分类表永远索不到（见 `categoryKey`）。
  return { ...detail, fields, category: categoryKey(config, detail.category) }
}

/**
 * 台账里一条记录的分类键：分类 id 在当前 `categories` 下的规范形式。
 *
 * 写入和读取必须是同一把尺。两边原本各拿一把：写入记下归类那一刻的 id（可能
 * 来自 {@link categoryFromSubtypes} 的二级兜底投票，投的是 taxonomy 的固定表，
 * 跟 `config.categories` 无关），读取却拿 `config.categories` 的 id 去
 * `state.latest` 里索。分类表一改——删掉一档、改了 id，或者本来就是兜底投中的
 * 那一档不在表里——写入的键就不在表里，按表查必然落空：记录还在台账里，注入段
 * 和查询却当它不存在。
 *
 * 所以键统一由当前分类表解释：表里有这个 id 就是它，没有就落到兜底分类，与
 * `classify` 零命中时落 `FALLBACK_CATEGORY` 同一个口径。`resolveConfig` 保证
 * 兜底分类一定在表里，因此归一出来的键总能被读侧在表里取到。
 *
 * @param {object} config - resolved plugin config.
 * @param {string} id - 分类 id，来自归类结果或一条已写下的记录。
 * @returns {string} 当前分类表下的键。
 */
export function categoryKey(config, id) {
  for (const rule of config.categories) {
    if (rule.id === id) return id
  }
  return FALLBACK_CATEGORY
}

/**
 * 读侧换键：一条记录的分类换到当前分类表下的规范键，并记下它原来的 id。
 *
 * 记录里的 `subtype` / `fields` 是归类那一刻按**当时那个分类**抽的（`describe`）。分类表
 * 改过之后读侧只能换键——原文不在手边，重抽不了——于是这条记录会以新分类的名义念出旧
 * 分类的细分与字段：`{category: 'other', subtype: 'kegel', fields: {kegel: 3}}` 念出来像是
 * "其他/未分类"这一档自己抽出了提肛次数。凭空重抽是把没做过的归类说成做过，所以这里
 * 只换键、把原 id 挂在 `rekeyedFrom` 上：细分与字段仍然有出处，读的人知道它们不属于新
 * 分类。键没变就原样返回，不多挂一个键——绝大多数记录走这一支。
 *
 * @param {object} config - resolved plugin config.
 * @param {object} record - 一条已写下的记录（或一条读出来的库行）。
 * @returns {object} 规范键下的记录；键没变就是原来那条。
 */
export function rekeyRecord(config, record) {
  const key = categoryKey(config, record.category)
  if (key === record.category) return record
  // 已经在旧键上标过出处的，保留最初的那个 id：换两次键也只有一次真实的归类。
  return { ...record, category: key, rekeyedFrom: record.rekeyedFrom ?? record.category }
}

/**
 * Whether this event belongs to this plugin's command.
 *
 * A `command/run` counts even without a usable argument: typing the bare command
 * is still a user decision, and the auto-on must stop for it.
 */
function isSwitchEvent(event) {
  if (event.type === 'command/run') return event.data?.name === COMMAND_NAME
  if (event.type === 'command/done') return event.data?.kind !== undefined
  return false
}

/** Apply one switch lifecycle event, or return the same state when it is not ours. */
function applySwitch(state, event) {
  if (event.type === 'command/run') {
    // Count the invocation before looking at its argument: even `/control-ledger
    // status` or a typo is a user decision, and it must stop the auto-on.
    const { intent, owned } = parseSwitch(event.data.args)
    const counted = {
      ...state,
      commands: state.commands + 1,
      // The marker is read here, once, at the event that carries it: nothing has
      // to remember afterwards which lines were the plugin's, so nothing can
      // forget either.
      ownedCommands: (Number.isInteger(state.ownedCommands) ? state.ownedCommands : 0) + (owned ? 1 : 0),
    }
    if (intent === null) return counted
    return {
      ...counted,
      pending: {
        commandId: event.data.commandId,
        wanted: intent,
        // Where the guard window starts, and both ways it ends: the log's own
        // clock for `PENDING_TIMEOUT_MS`, this run's seq for the next turn
        // boundary. A new run replaces the slot outright, window included.
        since: event.time,
        sinceSeq: event.seq,
      },
    }
  }
  const pending = state.pending
  if (pending === null || pending === undefined || event.data.commandId !== pending.commandId) return state
  if (event.data.kind !== 'success' || pending.wanted === state.active) {
    return { ...state, pending: null }
  }
  return { ...state, active: pending.wanted, toggles: state.toggles + 1, pending: null }
}

/** One event timestamp as epoch milliseconds, or `null` when it carries none. */
function eventMillis(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (value instanceof Date) {
    const millis = value.getTime()
    return Number.isFinite(millis) ? millis : null
  }
  if (typeof value === 'string') {
    const millis = Date.parse(value)
    return Number.isNaN(millis) ? null : millis
  }
  return null
}

/** The events that close a turn: no command is wrapped in one, so a slot that outlives them is lost. */
const TURN_BOUNDARY_TYPES = new Set(['turn/start', 'turn/end'])

/**
 * Whether a switch slot's guard window is over.
 *
 * Two independent endings, either one is enough:
 *
 * - **Turn boundary.** `command/run` and `command/done` are log-only appends and
 *   no turn wraps them (dsh-commands, `execute`). A boundary that lands after
 *   the run is therefore proof that this pairing can never settle: whatever the
 *   handler was doing when the turn ended, its done is not coming. The seq
 *   comparison keeps a run inside the turn that just started from closing itself.
 * - **Timeout.** `PENDING_TIMEOUT_MS` of event time is far longer than a handler
 *   that is still going to settle; past it the pairing is lost.
 *
 * A slot with neither `since` nor `sinceSeq` (a checkpoint written by an older
 * state, before the window existed) counts as already over: it cannot be in
 * flight across a restore, and repairing it is the whole point.
 *
 * @param {object} pending - the open slot.
 * @param {object} event - the event being folded.
 * @returns {boolean} true when the slot must be dropped.
 */
function pendingExpired(pending, event) {
  const since = eventMillis(pending.since)
  if (since === null) return true
  const now = eventMillis(event.time)
  if (now !== null && now - since >= PENDING_TIMEOUT_MS) return true
  if (!TURN_BOUNDARY_TYPES.has(event.type)) return false
  const sinceSeq = Number.isInteger(pending.sinceSeq) ? pending.sinceSeq : null
  if (sinceSeq === null) return true
  return Number.isInteger(event.seq) && event.seq > sinceSeq
}

/**
 * Drop a switch slot whose window is over, so the next read is a plain fold read.
 *
 * This is what un-freezes visibility: with the slot gone, `syncSession` no longer
 * short-circuits, and the agent converges back to what the log actually says
 * instead of staying where a lost command left it. Nothing else in the state is
 * touched — the command stays counted, and no switch is invented.
 *
 * @param {object} state - projection state.
 * @param {object} event - the event being folded.
 * @returns {object} the state with an expired slot dropped; `state` when there is nothing to drop.
 */
function expirePending(state, event) {
  const pending = state.pending
  if (pending === null || pending === undefined) return state
  if (!pendingExpired(pending, event)) return state
  return { ...state, pending: null }
}

/**
 * The per-category snapshot after one append and one head trim.
 *
 * The snapshot exists so the injected section and the wire view can name each
 * category's newest record without walking the timeline. It has to be trimmed
 * together with the timeline, or a category keeps pointing at a message that
 * `maxRecords` already dropped — the ledger says the record is gone and the
 * injected paragraph still quotes it.
 *
 * Staying aligned costs no scan: the cap drops from the head and a category's
 * newest record is its last one, so evicting that record evicts every record of
 * that category. An entry whose record sits in the evicted prefix therefore has
 * nothing left to point at, and it is deleted instead of re-pointed. The trim
 * moves one record per event at a steady cap, so this stays O(evictions).
 *
 * `capState()` reuses this for the read-side trim: the same head loss, the same
 * alignment, one call.
 *
 * @param {object} latest - the snapshot before this event.
 * @param {object|null} record - the record just appended, or null when the trim left no timeline.
 * @param {readonly object[]} evicted - the records this trim dropped, oldest first.
 * @returns {object} the aligned snapshot; `latest` itself when nothing changed.
 */
function snapshotOf(latest, record, evicted) {
  let next = latest
  for (const gone of evicted) {
    // 按键名认会漏：槽的键是分类 id，而分类表改过之后同一条记录可能不在它原来那把键
    // 底下（见 `latestCanonical`）。按 `seq` 认领——一条记录的来源事件在会话里唯一——
    // 才不会把一条已经离开时间线的记录留在快照里、再被注入段念出来。
    for (const key of Object.keys(next)) {
      const entry = next[key]
      if (entry === null || typeof entry !== 'object' || entry.seq !== gone.seq) continue
      if (next === latest) next = { ...latest }
      delete next[key]
      break
    }
  }
  if (record === null) return next
  return { ...next, [record.category]: record }
}

/**
 * 快照的键不变量：键就是这条记录当前的分类键，一档一条。
 *
 * 从检查点恢复回来的状态里，`latest` 的键可能是分类表改之前那一版（分类删了、改名了，
 * 或者本来就出自 taxonomy 的兜底投票）。读取侧有 `latestKeyed` 兜着，但不变量只在读侧
 * 成立的话，状态本身就会在同一个分类下坐着两把键：一条旧键的槽淘汰时按键删、另一条删
 * 不掉，快照于是指着一份已经不在时间线里的记录。所以写入前归一一次：这一档只留最新的
 * 那一条，键与记录里的 `category` 一起换成规范键，出处仍记在 `rekeyedFrom` 上（换键
 * 不重抽，见 {@link rekeyRecord}）。键本来就规范时原样返回，不白造一份。
 *
 * @param {object} latest - `state.latest`。
 * @param {object} config - resolved plugin config.
 * @returns {object} 键已归一的快照；本来就规范时就是 `latest`。
 */
function latestCanonical(latest, config) {
  let next = latest
  for (const [id, record] of Object.entries(latest ?? {})) {
    const key = categoryKey(config, id)
    if (key === id && record.category === id) continue
    // 键已经规范时没有"另一把键"要合并，只有记录里的 `category` 与键对不上这一种要改写。
    const held = key === id ? undefined : next[key]
    // 两把旧键落到同一档：留最新的那条，另一条不该再占一格。
    if (held !== undefined && held.seq >= record.seq) {
      if (next === latest) next = { ...latest }
      delete next[id]
      continue
    }
    if (next === latest) next = { ...latest }
    delete next[id]
    next[key] = key === record.category
      ? record
      : { ...record, category: key, rekeyedFrom: record.rekeyedFrom ?? record.category }
  }
  return next
}

/**
 * 读侧裁剪的缓存：`state` 是折叠产出的不可变对象，键随它一起被回收。
 *
 * 一个状态留几个 cap 的槽，不是一格：一次读里可以有两把尺同时在场（注入段按它取的那份
 * 快照裁，跨会话写入按自己那份裁），设置页保存的前后也各有一份。单槽下后一次裁剪会把前
 * 一次的视图挤掉，同一个 `(state, cap)` 再问一次就重新 `slice` 一遍、拿到一个新数组，按
 * 引用比对的读者（画像缓存、线视图）于是每次都判定"记录变了"，白算一遍。
 */
const cappedViews = new WeakMap()

/** 一个状态上留几个 cap 槽：够覆盖同时在场的几把尺，又不随拖动设置页无限长。 */
const CAPPED_VIEW_SLOTS = 4

/**
 * The same ledger, seen through the capacity the config asks for right now.
 *
 * `apply` trims on the event that overflows, so a cap lowered from the settings
 * page (the config is live, see lib/config.js) would otherwise keep the old
 * window until the session appends `oldCap - newCap` more records — the prompt
 * would keep quoting records the settings page says are already gone. Every read
 * therefore goes through this: it trims the head to the current cap and aligns
 * the snapshot in the same call, so the injected section, the query tool and the
 * memory push all see the trimmed window immediately instead of one event later.
 *
 * The folded state is not rewritten — no replay, no destructive trim — this
 * returns a view, and the next append trims the state for real. `dropped` grows
 * by the same count either way: the records left through the cap, reported once
 * on that axis and never on `truncated`.
 *
 * The view is cached per `(state, cap)`, so reading one state twice keeps a
 * single `records` array: the profile memo and the wire view compare by
 * reference, and a fresh slice per read would make both recompute.
 *
 * @param {object} state - projection state.
 * @param {number} maxRecords - the cap in force (`config.maxRecords`).
 * @returns {object} the state trimmed to the cap; the same object when it fits.
 */
export function capState(state, maxRecords) {
  if (typeof state !== 'object' || state === null || !Array.isArray(state.records)) return state
  if (!Number.isInteger(maxRecords) || maxRecords < 1) return state
  const overflow = state.records.length - maxRecords
  if (overflow <= 0) return state
  let slots = cappedViews.get(state)
  if (slots === undefined) {
    slots = new Map()
    cappedViews.set(state, slots)
  }
  const cached = slots.get(maxRecords)
  if (cached !== undefined) return cached
  const kept = state.records.slice(overflow)
  const view = {
    ...state,
    records: kept,
    // The newest record stays in the window, so the snapshot only has to lose
    // the entries whose record the trim took away.
    latest: snapshotOf(state.latest ?? {}, null, state.records.slice(0, overflow)),
    dropped: (Number.isInteger(state.dropped) ? state.dropped : 0) + overflow,
  }
  slots.set(maxRecords, view)
  // 槽位满了就让最早的那个 cap 让位：最近用到的几把尺留着，别的按需重算。
  if (slots.size > CAPPED_VIEW_SLOTS) slots.delete(slots.keys().next().value)
  return view
}

/**
 * 一条台账记录必须带的成员。
 *
 * 检查的正是读侧真的会取的那几个：`seq`（`snapshotOf` 按它认领被裁掉的槽）、`time` 与
 * `summary`（`wireRecord` 照抄进工具结果）、`category`（`latestKeyed` 与 `selectRecords` 当键），
 * 以及 `subtype` / `about` / `fields` / `frameworkVersion`——`wireRecord` 逐字段照抄进工具
 * 结果，`RECORD_SCHEMA` 把它们全列为必填。缺一个不是"空着"，而是一份这个折叠从不产出的
 * 状态：恢复它只会让注入段和查询念出空白，或者让一个 `fields: undefined` 过不了 Host 的
 * 无损 JSON 校验、把整次调用判成 INVALID_TOOL_OUTPUT。
 *
 * 这份清单同时是工具结果 schema 的必填项（`index.js` 的 `RECORD_SCHEMA` 由它拼出来）：
 * 状态校验与对外输出同源，不再是两张各记一半、谁少一项都没人发现表。
 */
export const RECORD_MEMBERS = Object.freeze([
  'seq', 'time', 'category', 'subtype', 'about', 'role', 'fields', 'summary', 'frameworkVersion',
])

/**
 * @param {unknown} value - 快照槽里的一个值，或 `records` 里的一条。
 * @returns {boolean} 成员齐全且类型能用。
 */
function isRecordMember(value) {
  return typeof value === 'object' && value !== null
    && Number.isInteger(value.seq)
    && typeof value.time === 'string' && value.time !== ''
    && typeof value.category === 'string' && value.category !== ''
    && typeof value.subtype === 'string' && value.subtype !== ''
    && typeof value.about === 'string' && value.about !== ''
    && typeof value.role === 'string' && value.role !== ''
    && typeof value.fields === 'object' && value.fields !== null && !Array.isArray(value.fields)
    && typeof value.summary === 'string'
    && typeof value.frameworkVersion === 'string' && value.frameworkVersion !== ''
}

/**
 * Build the projection unit for one resolved config.
 *
 * @param {object} config - resolved plugin config.
 * @returns {object} a `ProjectionDefinition` for `ctx.sessionProjections.register`.
 */
export function createLedgerProjection(config) {
  /**
   * 线视图的缓存：一格状态一格视图，与 `cappedViews` 同一个理由。
   *
   * 一个投影单元跨所有会话跑，`view(state)` 每变一次状态问一次，隔壁会话的状态与它交替
   * 进来。单槽（记住"上一次那份状态"）在交替读下永远命中不了，每次都重新拼一个数组出来，
   * 按引用比对的变更源于是每问一次就报一次变化——线视图明明一模一样。
   */
  const wireViews = new WeakMap()

  return {
    key: PROJECTION_KEY,
    stateVersion: STATE_VERSION,
    stateSchema: {
      parse(value) {
        // The one shape change that has a reading rather than an error. A v5
        // state counted `commands` with no way to say which of them this plugin
        // wrote, and no pre-v6 log carries the marker that would say it either,
        // so `0` is the only answer that cannot mislead: every historical
        // invocation reads as the user's, and the auto-on can lose a retry but
        // never override a decision somebody actually made. A live checkpoint
        // does not take this path — the registry discards a row whose `ver` is
        // not `STATE_VERSION` and refolds from the log instead of migrating it.
        const state = value?.ownedCommands === undefined && Number.isInteger(value?.commands)
          ? { ...value, ownedCommands: 0 }
          : value
        const session = state?.session
        const ok = typeof state === 'object' && state !== null
          && typeof state.active === 'boolean'
          && Number.isInteger(state.toggles)
          && Number.isInteger(state.dropped)
          && Number.isInteger(state.commands)
          // A subset of `commands` by construction; anything else is a state
          // this fold never produced, so it is refused rather than guessed at.
          && Number.isInteger(state.ownedCommands)
          && state.ownedCommands >= 0 && state.ownedCommands <= state.commands
          && typeof state.frameworkVersion === 'string' && state.frameworkVersion !== ''
          && (state.pending === null || typeof state.pending === 'object')
          && Array.isArray(state.records)
          && typeof state.latest === 'object' && state.latest !== null
          && typeof session === 'object' && session !== null
          && typeof session.id === 'string'
          && typeof session.seeded === 'boolean'
          && (session.inheritedEvents === null
            || (Number.isInteger(session.inheritedEvents) && session.inheritedEvents >= 0))
          // 开关槽里的成员：`applySwitch` 按 `commandId` 认领这一槽、按 `wanted` 翻开关。
          // 缺一个，这条槽既 settle 不了也认不出是哪一次命令留下的，只能当没写过。
          && (state.pending === null || (typeof state.pending === 'object'
            && state.pending.commandId !== undefined && state.pending.commandId !== null
            && typeof state.pending.wanted === 'boolean'))
          // 记录与快照槽里的每个成员都得齐：读侧真的按它们取值，缺一个不是"空着"，而是一份
          // 这个折叠从不产出的状态。
          && state.records.every(isRecordMember)
          && Object.values(state.latest).every(isRecordMember)
        if (!ok) throw new Error('control-ledger projection state is malformed')
        return state
      },
    },
    // The registry hands both arguments: the header identifies the session, and
    // the inherited prefix length is where a fork's history ends.
    init: (header, inheritedEventCount) => initState(config.frameworkVersion, header, inheritedEventCount),
    apply: (state, event) => {
      // The pairing is read first: a `command/done` is the one event that can
      // still settle an open slot legitimately, so no expiry may run ahead of it.
      // Every other committed event ages the slot, and the one that finds its
      // window over drops it.
      if (isSwitchEvent(event)) return applySwitch(state, event)
      const current = expirePending(state, event)
      const record = recordOf(event, config)
      if (record === null) return current
      const appended = {
        ...current,
        records: [...current.records, record],
        // 快照的键先归一到当前分类表，再挂这一条：恢复回来的旧键不能就这么坐在状态里，
        // 否则同一个分类下会有两把键，淘汰只删得掉其中一把（见 `latestCanonical`）。
        latest: { ...latestCanonical(current.latest, config), [record.category]: record },
      }
      // One trim path for both sides of the cap: an append that overflows and a
      // read under a cap that was lowered both go through `capState`.
      return capState(appended, config.maxRecords)
    },
    wire: {
      // Phase-2 carriers (the session-header switch, a future ledger panel)
      // read the switch and the per-category snapshot without folding anything.
      viewSchema: {
        parse(value) {
          const view = value
          const ok = typeof view === 'object' && view !== null
            && typeof view.active === 'boolean'
            && Number.isInteger(view.records)
            && typeof view.latest === 'object' && view.latest !== null
          if (!ok) throw new Error('control-ledger wire view is malformed')
          return view
        },
      },
      view: (state) => {
        // What a carrier shows is the timeline under the cap in force, not the
        // one the log grew to before the cap was lowered.
        const ledger = capState(state, config.maxRecords)
        // Reuse the reference across an unchanged state so the change feed stays quiet.
        const cached = typeof ledger === 'object' && ledger !== null ? wireViews.get(ledger) : undefined
        if (cached !== undefined) return cached
        // 同一把尺：快照的键与读取索引用的是 `latestKeyed` 归一出来的键。
        const keyed = latestKeyed(ledger, config)
        const latest = []
        for (const rule of config.categories) {
          const record = keyed[rule.id]
          if (record === undefined) continue
          latest.push({
            id: rule.id,
            label: rule.label,
            seq: record.seq,
            time: record.time,
            role: record.role,
            summary: record.summary,
          })
        }
        const view = { active: ledger.active, records: ledger.records.length, dropped: ledger.dropped, latest }
        // 缓存键是这份裁剪视图本身：同一份状态再问一次拿到同一个对象，别的会话那份也在
        // 自己的格子里，不会被挤掉。
        if (typeof ledger === 'object' && ledger !== null) wireViews.set(ledger, view)
        return view
      },
      // The timeline belongs to the session that produced it: keep it out of
      // session-list summaries and deliver it only to an opened session.
      summary: false,
    },
  }
}

/**
 * `state.latest` 在当前分类表下的视图：每条记录的键先过 {@link categoryKey}。
 *
 * 分类表删档或改名之后，`state.latest` 里还留着旧键——状态是从检查点恢复的，
 * 不会为一次配置改动重放整条日志。读侧按新表去索，这些记录就在注入段、线视图
 * 和查询里一起消失。这里先把旧键归一到新表：落到同一档的多条旧记录取最新的一条，
 * 与"整条时间线按新表重新归类、每档只留最新"是同一个结果。
 *
 * @param {object} state - projection state（未裁剪也可）。
 * @param {object} config - resolved plugin config.
 * @returns {object} 规范键 → 记录；记录上的 `category` 同时换成规范键，原 id 记在
 *   `rekeyedFrom` 上（换键不重抽，见 {@link rekeyRecord}）。
 */
function latestKeyed(state, config) {
  const keyed = {}
  for (const [id, record] of Object.entries(state.latest ?? {})) {
    const key = categoryKey(config, id)
    const held = keyed[key]
    if (held !== undefined && held.seq >= record.seq) continue
    keyed[key] = rekeyRecord(config, record)
  }
  return keyed
}

/** Label of one configured category id. */
export function labelOf(config, id) {
  for (const rule of config.categories) {
    if (rule.id === id) return rule.label
  }
  return id
}

/** Per-category newest record, in configured order. */
export function latestRecords(state, config) {
  const keyed = latestKeyed(state, config)
  const rows = []
  for (const rule of config.categories) {
    const record = keyed[rule.id]
    if (record !== undefined) rows.push(record)
  }
  return rows
}

/**
 * 按类快照：把一份记录数组按当前分类表分组，组序等于分类表声明顺序，组内按
 * `time` 倒序取最近 `limit` 条，空组整组省略。
 *
 * 数据源是跨会话 `facts`（`lib/memory.js` 的 `factsSnapshot`），不是单会话时间线；
 * 分类键先过 {@link categoryKey} 归一，所以分类表改过之后历史事实仍按现在那一档念。
 * 纯函数：不读库、不读盘，只分组、排序、截断。
 *
 * @param {readonly object[]} records - 记录数组（`facts` 或投影的 `records` 皆可）。
 * @param {object} config - 当前配置快照（读 `categories`）。
 * @param {number} [limit=20] - 每组硬上限。
 * @returns {{category: string, label: string, rows: {time: string, summary: string}[]}[]}
 *   按分类表声明顺序排列的组；空类不占位。
 */
export function snapshotGroups(records, config, limit = 20) {
  // 换键走 `rekeyRecord`：键没变就原样返回（绝大多数记录走这一支），变了才挂
  // `rekeyedFrom`。这里不自己比一次键——那只是把同一个判断写两遍。
  const keyed = []
  for (const record of records) keyed.push(rekeyRecord(config, record))
  const buckets = new Map()
  for (const rule of config.categories) buckets.set(rule.id, [])
  for (const record of keyed) {
    const bucket = buckets.get(record.category)
    if (bucket === undefined) continue
    bucket.push(record)
  }
  const cap = Number.isInteger(limit) && limit > 0 ? limit : 0
  if (cap === 0) return []
  const groups = []
  for (const rule of config.categories) {
    const bucket = buckets.get(rule.id)
    if (bucket === undefined || bucket.length === 0) continue
    // 排序只作用于本组自己那份数组（`bucket` 是上面新造的），不动调用方的数组。
    const rows = bucket
      .sort((left, right) => Date.parse(right.time) - Date.parse(left.time))
      .slice(0, cap)
      .map(record => ({ time: record.time, summary: record.summary }))
    groups.push({ category: rule.id, label: rule.label, rows })
  }
  return groups
}

/** Parse one ISO date bound into epoch milliseconds, or throw. */
export function boundToMillis(value, label) {
  const text = String(value ?? '').trim()
  if (text === '') return null
  // A bare calendar date means its whole day, in the reader's own terms.
  const normalized = /^\d{4}-\d{2}-\d{2}$/u.test(text) ? `${text}T00:00:00.000Z` : text
  const millis = Date.parse(normalized)
  if (Number.isNaN(millis)) throw new Error(`${label} must be an ISO 8601 date or timestamp`)
  return millis
}

/**
 * Select timeline records for one query.
 *
 * A query reads the timeline as the cap in force leaves it: pass the state
 * through `capState()` first, so records the current `maxRecords` no longer
 * keeps are neither counted nor returned.
 *
 * 分类维度上，查询要的分类和被查记录的分类都先过 {@link categoryKey}：分类表改
 * 过之后，检查点恢复的记录还带着旧键，按旧表索或按原值比都会 miss，而它其实就
 * 是现在那一档。`cfg` 省略时按记录里的原值比（给不关心分类表的调用留原语义）。
 *
 * @param {object} state - projection state, already capped (see `capState`).
 * @param {object} query - normalized query: `category`, `subtype`, `role`,
 *   `version`, `fromMs`, `toMs`, `limit`, `latest`.
 * @param {object} [cfg] - 调用方这一次取到的那份配置快照（不是活配置）：分类键按它归一。
 * @returns {{total: number, records: readonly object[], latest: readonly object[]}} the selection.
 */
export function selectRecords(state, query, cfg) {
  const keyOf = id => (cfg === undefined ? id : categoryKey(cfg, id))
  /** 命中的记录按规范键对外：分类名要出自当前分类表，而不是写下那一刻的表。 */
  const keyed = (record) => (cfg === undefined ? record : rekeyRecord(cfg, record))
  const wanted = query.category === undefined ? undefined : keyOf(query.category)
  const matches = (record) => {
    if (wanted !== undefined && keyOf(record.category) !== wanted) return false
    if (query.subtype !== undefined && record.subtype !== query.subtype) return false
    if (query.role !== undefined && record.role !== query.role) return false
    if (query.version !== undefined && record.frameworkVersion !== query.version) return false
    const millis = Date.parse(record.time)
    if (query.fromMs !== null && query.fromMs !== undefined && millis < query.fromMs) return false
    if (query.toMs !== null && query.toMs !== undefined && millis > query.toMs) return false
    return true
  }
  const filtered = state.records.filter(matches)
  if (query.latest === true) {
    const seen = new Set()
    const newest = []
    for (let index = filtered.length - 1; index >= 0; index--) {
      const record = filtered[index]
      const key = keyOf(record.category)
      if (seen.has(key)) continue
      seen.add(key)
      newest.push(keyed(record))
    }
    newest.reverse()
    return { total: filtered.length, records: [], latest: newest }
  }
  const limit = query.limit ?? 20
  const records = filtered.length > limit ? filtered.slice(filtered.length - limit) : filtered
  return { total: filtered.length, records: records.map(keyed), latest: [] }
}