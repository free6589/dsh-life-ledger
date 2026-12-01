/**
 * 长期画像：只存结论，不存原文。
 *
 * 输入是一批台账记录（本会话的派生记录，或 storageDomain 里跨会话的全部
 * facts），输出是一份固定形状的结论对象：体重趋势、释放状态机、
 * 违规计数（坦白 / 查出分开）、健康异常标记。注入提示词与工具返回都只带这些
 * 结论，不回贴原话。
 *
 * 纯函数：同一批记录 + 同一份 config + 同一个 now，永远同一结果。`now` 由调用方
 * 传入（跨会话写入用真实时钟，测试传固定值），所以画像不依赖折叠时的时钟。
 *
 * @module @local/control-ledger/profile
 */

import{  termsOf } from './persona.js'

/** 体重采样窗口。 */
const WEIGHT_WINDOW_DAYS = 7

/** 合理的体重区间，用来挡掉把"第 3 天"读成体重的噪声。 */
const WEIGHT_MIN_KG = 25
const WEIGHT_MAX_KG = 400

/**
 * 算式结果统一保留一位小数，避免浮点尾巴进提示词。
 *
 * 负零归一成 `0`：`-0.02` 这种小负数四舍五入到一位小数正是 `-0`（`Math.round(-0.2)`
 * 就是 `-0`），而负零是 JSON 里不存在的值——Host 的 `snapshotJsonValue` 见到它就把
 * 整次工具调用判成 INVALID_TOOL_OUTPUT。这里归一是因为结论里的"差 -0.02kg"本来就该
 * 念成"持平"；`-0` 与 `0` 在这个口径下是同一个结论。
 */
function round1(value) {
  const rounded = Math.round(value * 10) / 10
  return rounded === 0 ? 0 : rounded
}

/** ISO 时间串 → 毫秒；非法返回 null。 */
function millisOf(time) {
  const millis = Date.parse(String(time ?? ''))
  return Number.isNaN(millis) ? null : millis
}

/** `now` 参数（Date / 毫秒数 / 时间串）→ 毫秒；时间串非法时为 null。 */
function nowMillisOf(now) {
  if (now instanceof Date) return now.getTime()
  if (typeof now === 'number') return now
  return millisOf(now)
}

/**
 * 记录按时间升序（同一批次里本来就是升序，这里对乱序输入也成立）。
 *
 * 时间只解析一次：先把每条记录的 `time` 换成毫秒（非法 = null），再用下标兜平手。
 * 原来把 `Date.parse` 写在比较器里，同一个串会在 O(n log n) 次比较中被反复解析；
 * 解析挪到排序前，顺序与稳定性不变——`null` 仍排最前，毫秒相同或同为 `null` 时
 * 仍按输入顺序（与 V8 稳定排序一致，这里显式写出，不依赖引擎实现）。
 */
function byTime(records) {
  return [...records]
    .map((record, index) => ({ record, index, millis: millisOf(record.time) }))
    .sort((left, right) => {
      if (left.millis === null && right.millis === null) return left.index - right.index
      if (left.millis === null) return -1
      if (right.millis === null) return 1
      return left.millis === right.millis ? left.index - right.index : left.millis - right.millis
    })
    .map(entry => entry.record)
}

/**
 * 某一类里"谁的数据算数"。
 *
 * 体重、释放、健康是"它"的报备：有 user 记录就按 user 记录算，避免模型复述一遍
 * 数字就被当成第二次称重。某一类完全没有该角色的记录时退回全部角色，不让口径
 * 变成漏数。违规不走这里——它只认 user（见 {@link violationProfile}）。
 */
function preferRole(records, category, role) {
  const scoped = records.filter(record => record.category === category)
  const preferred = scoped.filter(record => record.role === role)
  return preferred.length > 0 ? preferred : scoped
}

/** 来源不是报备的那些 `source.kind`：见 {@link isLedgerFact}。 */
const NON_LEDGER_SOURCE_KINDS = new Set(['repo', 'lingshu'])

/**
 * 这条记录算不算台账里的报备。
 *
 * 两类不算：
 *
 * - `meta`：规则、口径、版本这类关于方法论本身的讨论（`other/meta`）；
 * - `source.kind` 是 `repo` / `lingshu` 的行：那是"关于代码、关于记忆库"的结论，
 *   由 `scripts/import-*.mjs` 从侦察结果搬进来，不是被记录者的一次报备。
 *
 * `source.kind === 'archive'` 反过来要留：那是会话原文的逐字拷贝（import 脚本校验
 * 折叠后的原文与归档逐字相等），它就是真报备本身；把它一起排掉会把体重底数、
 * 健康标记这类唯一的 user 记录清空。
 *
 * 没有 `source` 字段的历史行按报备处理（fail-open）：宁可多算一条真记录，
 * 也不把没有来源标注的旧数据整批丢掉。
 *
 * @param {object} record - 画像输入里的一条记录。
 * @returns {boolean} 是否计入画像。
 */
export function isLedgerFact(record) {
  if (typeof record !== 'object' || record === null) return false
  if (record.category === 'meta' || record.subtype === 'meta') return false
  const kind = record.source?.kind
  return !(typeof kind === 'string' && NON_LEDGER_SOURCE_KINDS.has(kind))
}

/** 一条记录的结构化字段。 */
function fieldsOfRecord(record) {
  const fields = record?.fields
  return typeof fields === 'object' && fields !== null ? fields : {}
}

/**
 * 画像读的两支口径值，一次取值、一次归一。
 *
 * 这两个归一就是结论本身的定义：`weight.targetDelta` 只在目标是有限数字时成立，
 * `release.limitDays` 由 `??` 落到 null。memo 用它判断"口径变没变"，分支用它算
 * 结论，旧口径回退缓存的键也吃这份值（memory.js 的 `staleProfile`）——几处必须吃同
 * 一个值，否则会出现"键记的是 65、结论按 70 算"的错位：下一
 * 轮键对上了，复用的却是另一个口径的结论。
 *
 * 活对象（`lib/config.js` 的 `liveConfig`）先取一份 snapshot：逐字段读会各自
 * re-resolve，两次读之间落了热更新，拼出来的口径从未同时成立过。
 *
 * @param {object} config - resolved plugin config，或它的活视图。
 * @returns {{targetKg: number|null, windowDays: number|null}} 归一后的口径。
 */
export function caliberOf(config) {
  const source = typeof config?.snapshot === 'function' ? config.snapshot() : config
  const target = source?.weightTarget?.targetKg
  const window = source?.releaseLimit?.windowDays
  return {
    targetKg: typeof target === 'number' && Number.isFinite(target) ? target : null,
    windowDays: window ?? null,
  }
}

/** 体重结论。 */
function weightProfile(records, targetKg) {
  const samples = []
  for (const record of byTime(preferRole(records, 'weight', 'user'))) {
    if (record.category !== 'weight') continue
    const value = fieldsOfRecord(record).valueKg
    if (typeof value !== 'number' || !Number.isFinite(value)) continue
    if (value < WEIGHT_MIN_KG || value > WEIGHT_MAX_KG) continue
    samples.push({ time: record.time, value, millis: millisOf(record.time) })
  }
  const profile = {
    latestKg: null,
    measuredAt: null,
    avg7d: null,
    trendKg: null,
    samples: samples.length,
    targetDelta: null,
  }
  if (samples.length === 0) return profile
  const latest = samples[samples.length - 1]
  profile.latestKg = round1(latest.value)
  profile.measuredAt = latest.time
  // 每条样本的毫秒在采集时就解析好了，窗口过滤只做数字比较。
  const latestMillis = latest.millis
  const window = latestMillis === null
    ? samples.slice(-1)
    : samples.filter(sample => {
      return sample.millis !== null && latestMillis - sample.millis <= WEIGHT_WINDOW_DAYS * 86_400_000
    })
  const values = window.map(sample => sample.value)
  profile.avg7d = round1(values.reduce((sum, value) => sum + value, 0) / values.length)
  profile.trendKg = round1(values[values.length - 1] - values[0])
  if (targetKg !== null) profile.targetDelta = round1(latest.value - targetKg)
  return profile
}

const RELEASED_EVENTS = new Set(['approved', 'edged', 'dream', 'involuntary'])

/**
 * 读侧放行闸门：假设句 / 疑问句里的"放行"不是真放行。
 *
 * 写侧（lib/taxonomy.js 的 `isHypotheticalQuestion`）在归类当场就把假设疑问句排除在
 * approved 之外，但库里还躺着旧口径下判成 `eventType: "approved"` 的历史记录——按
 * "旧记录不重写"原则它们原样保留，`summary` 仍是那句假设句。画像重算时若照旧把它
 * 算成一次放行，就会念出「已放行 · 最近放行 11-29」，而事实上从未放行。这道闸门只在
 * **读侧**复核：一条 release 记录要计入放行事件（或 held 判定），它的原文必须不是
 * 假设 / 疑问句式。
 *
 * 判定规则（写进 METHOD.md）：
 * - 命中"如果/要是/假如/万一/假设/会不会/是不是"且同句出现
 *   "怎么办/咋办/如何/吗/？/?" → 不算放行；
 * - 以"吗/么/呢"收尾，或整句只有一个问号且无祈使/裁决语气
 *   （"给我/准你/批准/放你/可以释放了/今晚放"）→ 不算放行；
 * - 反例必须仍算放行：「批准释放」「可以释放了」「今晚放你一次」「我放行了」。
 *
 * 闸门只作用于放行类 eventType（approved/edged/dream/involuntary）与 held 判定，
 * 不影响违规、体重、其他分类；不改写任何已存记录，只改读侧结论。
 */
const HYPOTHETICAL_MARKERS = ['如果', '要是', '假如', '万一', '假设', '会不会', '是不是']
const QUESTION_TAILS = ['怎么办', '咋办', '如何', '吗', '？', '?']
const QUESTION_ENDINGS = ['吗', '么', '呢']
const IMPERATIVE_MARKERS = ['给我', '准你', '批准', '放你', '可以释放了', '今晚放']

/** 一条 release 记录的原文是不是假设/疑问句式（真放行的反面）。 */
function isHypotheticalReleaseText(text) {
  if (typeof text !== 'string' || text === '') return false
  // 规则一：假设引导词 + 疑问尾巴同现。
  const markerHit = HYPOTHETICAL_MARKERS.some(word => text.includes(word))
  const tailHit = QUESTION_TAILS.some(word => text.includes(word))
  if (markerHit && tailHit) return true
  // 规则二：疑问收尾，或唯一问号且无祈使/裁决语气。
  const trimmed = text.trim()
  if (QUESTION_ENDINGS.some(word => trimmed.endsWith(word))) return true
  const questionMarks = (text.match(/[？?]/gu) ?? []).length
  if (questionMarks === 1 && !IMPERATIVE_MARKERS.some(word => text.includes(word))) return true
  return false
}

/**
 * 释放状态机：held / released / none，加扣住天数与上限。
 *
 * `holdDays` 只在这一支里跟 `now` 走：记录里写了明确天数就用它，否则数"锚点那一天
 * 到今天过了几个自然日"。粒度是自然日（`dayIndexOf`），不是"满 24 小时的整数倍"——
 * 后者与读侧的缓存判定不同步，会让"第 N 天"停在昨天。
 */
function releaseProfile(records, windowDays, nowMillis) {
  const events = byTime(preferRole(records, 'release', 'user'))
  const profile = {
    state: 'none',
    holdDays: null,
    limitDays: windowDays ?? null,
    lastReleaseAt: null,
    tension: null,
  }
  if (events.length > 0) {
    let lastReleaseAt = null
    let holdDays = null
    for (const record of events) {
      const fields = fieldsOfRecord(record)
      if (typeof fields.holdDays === 'number' && Number.isFinite(fields.holdDays)) holdDays = fields.holdDays
      if (typeof fields.tension === 'number' || typeof fields.tension === 'string') profile.tension = fields.tension
      // 读侧闸门：假设句/疑问句里的"放行"不是真放行，不计入 lastReleaseAt。
      if (RELEASED_EVENTS.has(fields.eventType) && !isHypotheticalReleaseText(record.summary)) {
        lastReleaseAt = record.time
      }
    }
    // 状态由最近一条"表达状态"的记录决定，而不是整个列表的最后一条。一条只写上限的
    // 记录（limitDays、无 eventType）排在最后时，不该把更早的放行盖成 none——否则会
    // 与 lastReleaseAt 打架，输出"无释放记录 · 最近放行 …"这种矛盾行。表达状态 =
    // 放行类 eventType、hold、或带 holdDays（"第 N 天没给"这类没匹配到关键词的扣住）。
    // 读侧闸门同时作用于 held 判定：假设句/疑问句既不算放行，也不表达扣住状态。
    const stateEvent = [...events].reverse().find(record => {
      const fields = fieldsOfRecord(record)
      const eventType = fields.eventType
      if (isHypotheticalReleaseText(record.summary)) return false
      return RELEASED_EVENTS.has(eventType) || eventType === 'hold'
        || (typeof fields.holdDays === 'number' && Number.isFinite(fields.holdDays))
    })
    if (stateEvent !== undefined) {
      const eventType = fieldsOfRecord(stateEvent).eventType
      if (RELEASED_EVENTS.has(eventType)) profile.state = 'released'
      else profile.state = 'held'
    }
    profile.lastReleaseAt = lastReleaseAt
    if (holdDays !== null) {
      profile.holdDays = holdDays
    } else if (profile.state === 'held') {
      // 自然日桶，不是"满 24 小时"。`holdDays` 是"第几天"，读侧缓存判定用的是
      // `dayIndexOf(now)` 那一个粒度；两处一旦不同（锚点 23:00、换天在 00:00，
      // 可"满一天"要到次日 23:00），就会出现"缓存说还在同一天、结论该往前跳一天"
      // 的错位，注入段于是把昨天算的第 N 天继续念下去。两端都换成自然日序号，
      // 差值就是同一把尺子量出来的天数。
      // 锚点取最近一次真放行；没有真放行时退回第一条非假设/疑问的记录，不拿
      // 假设句的时间当锚点（它从没表达过状态）。
      const anchor = lastReleaseAt
        ?? (events.find(record => !isHypotheticalReleaseText(record.summary))?.time ?? null)
      const anchorDay = dayIndexOf(millisOf(anchor))
      const nowDay = dayIndexOf(nowMillis)
      if (anchorDay !== null && nowDay !== null) {
        profile.holdDays = Math.max(0, nowDay - anchorDay)
      }
    }
  }
  return profile
}

/**
 * 违规计数：坦白与被查出分开记，只数"它"自己的报备。
 *
 * 没有 user 记录时计数就是 0，不再退回全部角色：那一批 assistant 行通常是主导者
 * 或模型在复述规则（"隐瞒要罚"），把它当违规会让"讨论违规"变成"发生违规"。
 */
function violationProfile(records) {
  const profile = { confess: 0, caught: 0, unknown: 0, total: 0 }
  for (const record of records) {
    if (record.category !== 'violation' || record.role !== 'user') continue
    profile.total += 1
    const verdict = fieldsOfRecord(record).confessVsCaught
    if (verdict === 'confess') profile.confess += 1
    else if (verdict === 'caught') profile.caught += 1
    else profile.unknown += 1
  }
  return profile
}

const HEALTH_SUBTYPES = new Set(['illness', 'injury'])

/**
 * 标记里一段的可逆转义：`:` 与 `@` 是两处分隔符，`%` 是转义符本身，都要编码掉。
 *
 * 不转义的话，subtype/severity 里只要出现一个 `:` 或 `@`，拼出来的串就会被
 * `humanFlag()` 切在错的位置上：subtype 是 `injury:deep`、severity 是 `high` 的一条
 * 标记，读出来成了 `injury(deep) …`，后面的段全部串位。`encodeURIComponent` 可逆，
 * 且 `[A-Za-z0-9-]` 与 `_` 原样保留，所以真实的 subtype/severity/day
 * （`illness:high@2026-11-25`）逐字节不变。
 *
 * @param {unknown} value - 原始段（subtype / severity / day）。
 * @returns {string} 不含 `:`、`@`、`%` 的段。
 */
function encodeFlagPart(value) {
  const text = String(value ?? '')
  try {
    return encodeURIComponent(text)
  } catch {
    // 孤立代理项编不出来：原样留着。一个读得难看的标记，好过让画像推导抛错。
    return text
  }
}

/**
 * `encodeFlagPart()` 的反向。
 *
 * 存量标记（或手工写进库的值）里本来就有 `%` 而不构成合法转义时，`decodeURIComponent`
 * 会抛 `URIError`：那段原样返回，不猜、不炸。段缺失（`undefined`）经 `String()`
 * 还原成 `undefined`，与旧实现的输出一致。
 *
 * @param {unknown} part - 标记里的一段。
 * @returns {string} 原始段。
 */
function decodeFlagPart(part) {
  const text = String(part)
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** 健康异常标记：高严重度、病症、或就医动作各留一条结论。 */
function healthProfile(records) {
  const flags = new Set()
  for (const record of byTime(preferRole(records, 'body', 'user'))) {
    const fields = fieldsOfRecord(record)
    const severity = typeof fields.severity === 'string' ? fields.severity : 'medium'
    const subtype = typeof record.subtype === 'string' ? record.subtype : 'general'
    const notable = severity === 'high'
      || HEALTH_SUBTYPES.has(subtype)
      || fields.action === 'emergency'
      || fields.action === 'visit'
      || fields.action === 'medication'
    if (!notable) continue
    const day = String(record.time ?? '').slice(0, 10)
    flags.add(`${encodeFlagPart(subtype)}:${encodeFlagPart(severity)}@${encodeFlagPart(day)}`)
  }
  return { flags: [...flags].sort() }
}

/** semver 的形状：主体三段数字 + 可选预发布段（`2.0.0-beta.1`）。 */
const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/u

/**
 * 口径版本 → 可比较的四元组；不是 semver 的返回 null。
 *
 * 末位记「有没有预发布段」（有记 0），按 semver 的次序让 `1.0.0` 高过 `1.0.0-rc.1`。
 */
function versionRank(version) {
  const match = SEMVER_PATTERN.exec(String(version ?? '').trim())
  if (match === null) return null
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? 1 : 0]
}

/**
 * 两个口径版本里取靠后的那个。
 *
 * 取最大，不取「最后一条」：per-record 后端的遍历顺序就是 `readdir` 顺序
 * （`dsh-storage-json` 的 `readdir` 不排序），文件名里的序号只跟落盘先后有关。
 * 旧记录不重写、不追溯，一个库里多代口径共存是常态，按末行取等于让画像上的
 * 版本行变成文件系统顺序的函数——三代混放时报出最旧的那个也不奇怪。
 *
 * 不是 semver 的值只当兜底：能解析的版本永远压过它，一条手工写坏的行不至于
 * 顶掉真正的口径号。
 */
function laterVersion(current, candidate) {
  if (typeof candidate !== 'string' || candidate === '') return current
  if (current === null) return candidate
  const held = versionRank(current)
  const offered = versionRank(candidate)
  if (offered === null) return current
  if (held === null) return candidate
  for (let index = 0; index < offered.length; index += 1) {
    if (offered[index] !== held[index]) return offered[index] > held[index] ? candidate : current
  }
  return current
}

/** 画像的四个结论分支。一条记录只可能落进它自己命中的那几支。 */
const BRANCH_KEYS = ['weight', 'release', 'violations', 'health']

/** 四支都还没被碰过。 */
function untouchedBranches() {
  return { weight: false, release: false, violations: false, health: false }
}

/**
 * 一条记录落在哪些分支的输入里——四支谓词的镜像。
 *
 * 增量推导靠这一步判断"哪几支要重算"：没被碰到的分支输入没变，结论按引用复用。
 * 这一步必须与分支实现同口径，否则复用的就是错的结论。
 *
 * @param {object} record - 台账记录。
 * @param {object} touched - 累加用的标记表。
 * @returns {object} 同一个标记表。
 */
function touchBranches(record, touched) {
  const category = record.category
  if (category === 'weight') touched.weight = true
  else if (category === 'release') touched.release = true
  else if (category === 'violation') touched.violations = true
  else if (category === 'body') touched.health = true
  return touched
}

/** 台账的会话集合与口径版本：`counts.sessions` 与 `frameworkVersion` 的来源。 */
function metaOf(ledger) {
  const sessions = new Set()
  let frameworkVersion = null
  for (const record of ledger) {
    if (typeof record.sessionId === 'string' && record.sessionId !== '') sessions.add(record.sessionId)
    frameworkVersion = laterVersion(frameworkVersion, record.frameworkVersion)
  }
  return { sessions, frameworkVersion }
}

/**
 * 只登记新增行的会话与口径版本（纯追加时用，省一遍全扫）。
 *
 * 追加既不会让已有的会话消失，也不会让口径版本变小（`laterVersion` 取最大），所以
 * 上一批的形状能接着算；会话集合没变时连那个 `Set` 都不复制。
 */
function extendMeta(meta, added) {
  let sessions = meta.sessions
  let frameworkVersion = meta.frameworkVersion
  for (const record of added) {
    const sessionId = record.sessionId
    if (typeof sessionId === 'string' && sessionId !== '' && !sessions.has(sessionId)) {
      if (sessions === meta.sessions) sessions = new Set(sessions)
      sessions.add(sessionId)
    }
    frameworkVersion = laterVersion(frameworkVersion, record.frameworkVersion)
  }
  if (sessions === meta.sessions && frameworkVersion === meta.frameworkVersion) return meta
  return { sessions, frameworkVersion }
}

/** 重算一支结论。 */
function deriveBranch(key, ledger, caliber, nowMillis) {
  if (key === 'weight') return weightProfile(ledger, caliber.targetKg)
  if (key === 'release') return releaseProfile(ledger, caliber.windowDays, nowMillis)
  if (key === 'violations') return violationProfile(ledger)
  if (key === 'health') return healthProfile(ledger)
  throw new Error(`control-ledger profile: unknown branch "${key}"`)
}

/**
 * 画像时间戳。
 *
 * 默认取 `now`；缓存跨日重算时间字段时会显式传上一份，因为那一轮数据没变，
 * 时间戳不该被改写（见 {@link createProfileMemo}）。
 */
function stampOf(options, nowMillis) {
  const given = options?.updatedAt
  if (typeof given === 'string' && given !== '') return given
  return new Date(nowMillis === null ? 0 : nowMillis).toISOString()
}

/**
 * 分支结论 + 计数 → 一份画像对象。
 *
 * @param {object} parts - 四支结论、台账、输入规模、会话集合、口径版本、时间戳。
 * @returns {object} 画像。
 */
function assemble(parts) {
  return {
    weight: parts.weight,
    release: parts.release,
    violations: parts.violations,
    health: parts.health,
    counts: {
      facts: parts.ledger.length,
      sessions: parts.sessions.size,
      weightSamples: parts.weight.samples,
      excluded: parts.listLength - parts.ledger.length,
    },
    frameworkVersion: parts.frameworkVersion,
    updatedAt: parts.updatedAt,
  }
}

/**
 * 从一批记录提炼画像。
 *
 * @param {readonly object[]} records - 台账记录（可跨会话）。
 * @param {object} config - resolved plugin config（读 weightTarget / releaseLimit）。
 * @param {string|number|Date} now - 计算相对天数用的当前时间。
 * @param {object} [options] - `updatedAt`：显式指定画像时间戳。只有"数据没变、只有时钟
 *   往前走"的重算才该传它——那一轮结论里的时间字段新了，数据本身没变。
 * @returns {object} 画像结论。
 */
export function deriveProfile(records, config, now = new Date(), options = {}) {
  const list = Array.isArray(records) ? records : []
  // 口径入口：先剔掉不是报备的行，四路都只吃这一份，避免某一路自己判一遍。
  const ledger = list.filter(isLedgerFact)
  const nowMillis = nowMillisOf(now)
  const meta = metaOf(ledger)
  const caliber = caliberOf(config)
  return assemble({
    weight: weightProfile(ledger, caliber.targetKg),
    release: releaseProfile(ledger, caliber.windowDays, nowMillis),
    violations: violationProfile(ledger),
    health: healthProfile(ledger),
    ledger,
    listLength: list.length,
    sessions: meta.sessions,
    frameworkVersion: meta.frameworkVersion,
    updatedAt: stampOf(options, nowMillis),
  })
}

/**
 * 只推导释放那一支。
 *
 * 四支里只有它跟 `now` 走，所以"时钟往前挪了一天、快照没变"时该重算的只有它。
 * 读侧（memory.js 的 `clockedRelease`）拿这一支去替换存量快照里的同名支，其余三支
 * 原样复用；单独导出比让调用方为了取一支跑整份 `deriveProfile` 更省，也把"只重算
 * release"这条约束写进了接口。
 *
 * `windowDays` 由调用方给（读侧用的是快照自己记的 `limitDays`），不在这里重读配置：
 * 热改设置本身不触发重算，只有时钟推进才触发。
 *
 * @param {readonly object[]} records - 台账记录（可跨会话）。
 * @param {number|null} windowDays - 释放上限。
 * @param {string|number|Date} now - 当前时间。
 * @returns {{state: string, holdDays: number|null, limitDays: number|null,
 *   lastReleaseAt: string|null, tension: unknown}} 释放支结论。
 */
export function deriveRelease(records, windowDays, now = new Date()) {
  const list = Array.isArray(records) ? records : []
  return releaseProfile(list.filter(isLedgerFact), windowDays, nowMillisOf(now))
}

/** 一天的毫秒数。 */
const DAY_MILLIS = 86_400_000

/**
 * `now` → 自然日序号；时间不可解析时为 null（此时不参与缓存判定）。
 *
 * 导出的理由与 {@link caliberOf} 相同：`deriveProfile` 的时间输入只吃这一天粒度
 * （`release.holdDays` 就是两个自然日序号的差，见 `releaseProfile`），任何按 `now`
 * 判断"结论还能不能复用"的地方都得用同一个归一，见 memory.js 的 `staleProfile` 与
 * `clockedRelease`。
 */
export function dayIndexOf(now) {
  const millis = nowMillisOf(now)
  if (millis === null || Number.isNaN(millis)) return null
  return Math.floor(millis / DAY_MILLIS)
}

/** 缓存里最多留几批记录：两个会话交替渲染够用，超出就整份重推。 */
const MEMO_DEPTH = 4

/**
 * 画像缓存 + 增量推导。
 *
 * 注入提示词的段落每渲染一次就要一份画像，而记录集在一次渲染里通常没变——折叠只在
 * 落新记录时换来新的 `state.records` 数组。所以先按 `records` 引用认批：同一批就复用，
 * 换了批次就找它的前身（共享区段），只重算受影响的那几支。
 *
 * 三件事分开算，这是这段代码的全部要点：
 *
 * - **数据变了必须重算**。折叠给的是新数组：尾部追加、或头部裁掉几条再追加。两种都
 *   落在"共享区段 + 新增尾巴"这一个形状里，共享段里的记录连引用都没变，它们的结论
 *   可以按支复用；落进共享段之外的记录（头部被裁掉的、尾部新增的）才决定要重算哪几支。
 *   同一个数组被就地追加也算数据变了——长度单独记一份，引用看不出来这件事。
 * - **时间字段跟 `now` 走，但时间戳不跟**。`release.holdDays` 是 `now` 的函数，跨了
 *   自然日必须重算，否则"第 N 天"会停在被缓存那天；可那一轮数据没变，所以
 *   `updatedAt` 原地不动。换天的判定（`dayIndexOf`）与这个字段算天数用的是同一个
 *   自然日桶，所以"换天"与"holdDays 该变"永远同时发生——不会出现缓存说还没换天、
 *   结论却该往前跳一天的错位。
 * - **口径值变了只重算读它的那支**。配置是活对象：热更新在记录不动的情况下也能改
 *   `weightTarget.targetKg`（只影响 `weight`）与 `releaseLimit.windowDays`（只影响
 *   `release`），只比引用抓不到的正是这种情况。这两支口径由 {@link caliberOf} 一次取出
 *   并归一：记进状态的键、`settle`/`extend` 的比较、分支算结论用的是同一个值。
 *
 * `updatedAt` 因此是"结论据以成立的数据是什么时候变的"，不是"这份结论什么时候被问过"。
 * 命中返回同一个对象（引用相等）；不命中时结果与直接调 {@link deriveProfile} 逐字段一致。
 *
 * 每个记录集各存一份（最多 `MEMO_DEPTH` 批，最近用过的在前）：两个会话交替渲染时不会
 * 互相把对方的结论挤掉，挤掉的下一轮按新批次重推。
 *
 * @returns {(records: readonly object[], config: object, now?: string|number|Date) => object}
 *   缓存化的推导函数。
 */
export function createProfileMemo() {
  /** 最近几批记录的推导状态，最近用过的在前。 */
  const recent = []

  /** 把一份状态提到最前，并压掉超出深度的旧状态。 */
  const remember = (state) => {
    const at = recent.indexOf(state)
    if (at !== -1) recent.splice(at, 1)
    recent.unshift(state)
    while (recent.length > MEMO_DEPTH) recent.pop()
    return state
  }

  /**
   * `before` 与 `after` 共享的那一段：存在 `offset` 使 `after[0..shared-1]` 逐条
   * 等于 `before[offset..offset+shared-1]`。
   *
   * 折叠只做两件事——尾部追加、头部裁掉几条再追加——两种都是这个形状。返回 null 表示
   * 不是一条链上的两批（顺序被换过、同一位置被换掉、或压根不是同一批记录），此时没有
   * 可信的复用依据，整份重推。
   *
   * @returns {{offset: number, shared: number}|null} 共享段，或 null。
   */
  const overlapOf = (before, after) => {
    if (before.length === 0 || after.length === 0) return null
    for (let offset = 0; offset < before.length; offset += 1) {
      if (before[offset] !== after[0]) continue
      const shared = Math.min(before.length - offset, after.length)
      let same = true
      for (let step = 1; step < shared; step += 1) {
        if (after[step] !== before[offset + step]) {
          same = false
          break
        }
      }
      if (same) return { offset, shared }
    }
    return null
  }

  /** 一份推导状态的形状：记录批次、台账（输入顺序 + 源下标）、计数依据、四支结论。 */
  const stateOf = (records, ledger, indices, meta, parts, caliber, day, profile) => {
    return {
      records,
      recordsLength: records.length,
      head: records.length === 0 ? undefined : records[0],
      tail: records.length === 0 ? undefined : records[records.length - 1],
      ledger,
      indices,
      meta,
      listLength: records.length,
      parts,
      targetKg: caliber.targetKg,
      windowDays: caliber.windowDays,
      day,
      profile,
    }
  }

  /** 从零推导一批记录（也用来兜底"说不清差在哪"的输入）。 */
  const fresh = (records, caliber, nowMillis, day) => {
    const ledger = []
    const indices = []
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index]
      if (!isLedgerFact(record)) continue
      ledger.push(record)
      indices.push(index)
    }
    const meta = metaOf(ledger)
    const parts = {}
    for (const key of BRANCH_KEYS) parts[key] = deriveBranch(key, ledger, caliber, nowMillis)
    const profile = assemble({
      ...parts,
      ledger,
      listLength: records.length,
      sessions: meta.sessions,
      frameworkVersion: meta.frameworkVersion,
      updatedAt: stampOf({}, nowMillis),
    })
    return remember(stateOf(records, ledger, indices, meta, parts, caliber, day, profile))
  }

  /**
   * 数据没变，只有时钟（或口径值）往前走了：只重算受影响的那几支。
   *
   * 时间戳保持上一份：这一轮变的不是数据。全部口径值都没动、又还在同一个自然日时，
   * 直接还上一份对象。
   */
  const settle = (state, caliber, nowMillis, day) => {
    const dayMoved = state.day !== day
    const sameTarget = Object.is(state.targetKg, caliber.targetKg)
    const sameWindow = Object.is(state.windowDays, caliber.windowDays)
    if (!dayMoved && sameTarget && sameWindow) return state
    const parts = { ...state.parts }
    if (!sameTarget) parts.weight = weightProfile(state.ledger, caliber.targetKg)
    // `release` 同时读 `now` 与释放上限：跨日、或上限被热更新改过，都只重算这一支。
    if (dayMoved || !sameWindow) parts.release = releaseProfile(state.ledger, caliber.windowDays, nowMillis)
    const profile = assemble({
      ...parts,
      ledger: state.ledger,
      listLength: state.listLength,
      sessions: state.meta.sessions,
      frameworkVersion: state.meta.frameworkVersion,
      updatedAt: state.profile.updatedAt,
    })
    state.parts = parts
    state.targetKg = caliber.targetKg
    state.windowDays = caliber.windowDays
    state.day = day
    state.profile = profile
    return state
  }

  /**
   * 换了一批记录：共享段按引用复用，只重算落在变化里那几支。
   *
   * `shared` 是 `records[0..shared-1]` 与 `prev.records[offset..]` 共用的那一段——这一段
   * 里的记录连对象都没换，它们的结论可以整支复用。落不进共享段的记录有两类，都算变化：
   * 头部被容量裁掉的（它们曾参与结论），以及共享段之后新增的尾巴。
   *
   * @returns {object} 新的推导状态。
   */
  const extend = (prev, records, offset, shared, caliber, nowMillis, day) => {
    const ledger = []
    const indices = []
    const added = []
    const touched = untouchedBranches()
    let dropped = 0
    for (let index = 0; index < prev.ledger.length; index += 1) {
      const shifted = prev.indices[index] - offset
      if (shifted >= 0 && shifted < shared) {
        ledger.push(prev.ledger[index])
        indices.push(shifted)
        continue
      }
      touchBranches(prev.ledger[index], touched)
      dropped += 1
    }
    for (let position = shared; position < records.length; position += 1) {
      const record = records[position]
      if (!isLedgerFact(record)) continue
      ledger.push(record)
      indices.push(position)
      added.push(record)
      touchBranches(record, touched)
    }
    // 头部裁过记录时，被裁掉的那几条可能改变了会话集合与口径版本，只能全扫一遍。
    const meta = dropped === 0 ? extendMeta(prev.meta, added) : metaOf(ledger)
    const dayMoved = prev.day !== day
    const parts = { ...prev.parts }
    if (touched.weight || !Object.is(prev.targetKg, caliber.targetKg)) {
      parts.weight = weightProfile(ledger, caliber.targetKg)
    }
    if (touched.release || dayMoved || !Object.is(prev.windowDays, caliber.windowDays)) {
      parts.release = releaseProfile(ledger, caliber.windowDays, nowMillis)
    }
    if (touched.violations) parts.violations = violationProfile(ledger)
    if (touched.health) parts.health = healthProfile(ledger)
    const profile = assemble({
      ...parts,
      ledger,
      listLength: records.length,
      sessions: meta.sessions,
      frameworkVersion: meta.frameworkVersion,
      // 记录批次换了就是数据变了，时间戳跟着这一次的 `now` 走。
      updatedAt: stampOf({}, nowMillis),
    })
    return remember(stateOf(records, ledger, indices, meta, parts, caliber, day, profile))
  }

  return function profileOf(records, config, now = new Date()) {
    // 非数组输入（测试里的空输入）没有可比较的引用，按原样推导，不进缓存。
    if (!Array.isArray(records)) return deriveProfile(records, config, now)
    const nowMillis = nowMillisOf(now)
    const day = dayIndexOf(now)
    // 口径只取一次：缓存键的比较与分支结论都吃这一份（见 `caliberOf`）。
    const caliber = caliberOf(config)
    const exact = recent.find(state => state.records === records)
    if (exact !== undefined) {
      if (records.length === exact.recordsLength) {
        const same = records.length === 0
          || (records[0] === exact.head && records[records.length - 1] === exact.tail)
        // 同一个数组、首尾都没换：同一批记录，缓存命中（时间字段另说，见 `settle`）。
        if (same) return settle(remember(exact), caliber, nowMillis, day).profile
        // 同一个数组、内容被换过：不是一条链了，整份重推。
        return fresh(records, caliber, nowMillis, day).profile
      }
      // 同一个数组被就地追加：引用还是那一个，长度变了，共享段就是上一次记下的那几条。
      if (records.length > exact.recordsLength && records[0] === exact.head) {
        return extend(exact, records, 0, exact.recordsLength, caliber, nowMillis, day).profile
      }
      // 就地变短：说不清丢的是哪几条，整份重推。
      return fresh(records, caliber, nowMillis, day).profile
    }
    // 换了一批数组：在最近几批里找共享区段最长的那个前身。
    let prev = null
    let offset = 0
    let shared = 0
    for (const state of recent) {
      const run = overlapOf(state.records, records)
      if (run === null) continue
      if (prev === null || run.shared > shared) {
        prev = state
        offset = run.offset
        shared = run.shared
      }
      // 上一批整条都在里面了，不会再有更长的共享段。
      if (run.offset === 0 && run.shared === state.records.length) break
    }
    if (prev === null) return fresh(records, caliber, nowMillis, day).profile
    return extend(prev, records, offset, shared, caliber, nowMillis, day).profile
  }
}

/** 一行的最大长度，超出截断。 */
function clip(text, maxChars) {
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`
}

/** ISO 时间 → MM-DD HH:MM。 */
function shortTime(time) {
  const text = String(time ?? '')
  if (text.length < 16) return text
  return `${text.slice(5, 10)} ${text.slice(11, 16)}`
}

/** ISO 时间 → MM-DD。 */
function shortDay(time) {
  const text = String(time ?? '')
  if (text.length < 10) return text
  return text.slice(5, 10)
}

/**
 * 把健康标记还原成人能读的样子。
 *
 * 切分点只认第一个 `@`（之前那段里第一个 `:`）：写侧的 subtype/severity/day 已经
 * 转义过（见 `encodeFlagPart`），分隔符不可能出现在段内，所以这样切是单义的。
 * 用 `indexOf` 而不是 `split` 的另一点：段里万一还留着旧格式的分隔符，也按"第一个
 * 分隔符切开、其余归后段"处理，而不是把尾巴丢掉。
 */
function humanFlag(flag) {
  const text = String(flag)
  const at = text.indexOf('@')
  const head = at === -1 ? text : text.slice(0, at)
  const day = at === -1 ? undefined : text.slice(at + 1)
  const colon = head.indexOf(':')
  const kind = decodeFlagPart(colon === -1 ? head : head.slice(0, colon))
  const severity = decodeFlagPart(colon === -1 ? undefined : head.slice(colon + 1))
  return `${kind}(${severity})${day === undefined ? '' : ` ${decodeFlagPart(day).slice(5)}`}`
}

/** 口径变化的项 → 提示词里读得懂的说法（来源见 memory.js 的 `profileCaliberDrift`）。 */
const STALE_REASON_LABELS = {
  taxonomy: '分类法版本',
  version: '口径版本',
  extractor: '抽数版本',
  extractMode: '抽取方式',
  classifyModel: '抽取模型',
  categories: '分类/关键词口径',
  subtypes: '二级细分口径',
  framework: '框架正文',
  rules: '口径',
}

/**
 * 旧口径快照的标记尾句：变的是哪一项、快照记的版本、以及这份结论是怎么来的。
 *
 * 读侧发现存量快照不是按现口径出的时会重算并打上 `stale`，这里把那件事念出来——
 * 不标的话，模型会把旧口径下的结论当成当前规则算的。同一版本号下就地改了口径时
 * （关键词/分类/分类法变了、版本号没动），"快照记 vX，现口径 vX" 是一句废话，所以
 * 有 `staleReasons` 时只念变的是哪一项。
 *
 * @param {object} profile - 带 `stale` 的画像。
 * @returns {string} 尾句（以 `；` 开头）。
 */
function staleNote(profile) {
  const reasons = Array.isArray(profile.staleReasons)
    ? profile.staleReasons.filter(reason => typeof reason === 'string' && reason !== '')
    : []
  const storedKnown = typeof profile.staleFrameworkVersion === 'string' && profile.staleFrameworkVersion !== ''
  const expectedKnown = typeof profile.expectedFrameworkVersion === 'string' && profile.expectedFrameworkVersion !== ''
  const stored = storedKnown ? `快照记 v${profile.staleFrameworkVersion}` : '快照未记版本'
  if (reasons.length > 0) {
    const what = reasons.map(reason => STALE_REASON_LABELS[reason] ?? reason).join('、')
    if (storedKnown && expectedKnown && profile.staleFrameworkVersion === profile.expectedFrameworkVersion) {
      return `；旧口径快照：v${profile.staleFrameworkVersion} 下${what}已变，结论已按现有事实重算`
    }
    return `；旧口径快照：${stored}，${what}已变，结论已按现有事实重算`
  }
  const expected = expectedKnown ? `现口径 v${profile.expectedFrameworkVersion}` : '口径版本已变'
  return `；旧口径快照：${stored}，${expected}，结论已按现有事实重算`
}

/**
 * 画像 → 注入/返回用的若干行结论。不贴原文，每行一句。
 *
 * @param {object} profile - {@link deriveProfile} 的结果。
 * @param {object} [options] - `maxChars` 单行上限。
 * @returns {string[]} 行列表。
 */
export function profileLines(profile, options = {}) {
  const maxChars = options.maxChars ?? 160
  const terms = options.terms ?? termsOf('secretary')
  if (typeof profile !== 'object' || profile === null) return []
  const lines = []
  const weight = profile.weight ?? {}
  if (weight.latestKg !== null && weight.latestKg !== undefined) {
    const parts = [`最新 ${weight.latestKg}kg`]
    if (weight.measuredAt) parts.push(shortTime(weight.measuredAt))
    if (weight.avg7d !== null && weight.avg7d !== undefined) parts.push(`7 日均值 ${weight.avg7d}kg`)
    if (weight.trendKg !== null && weight.trendKg !== undefined) {
      parts.push(`7 日趋势 ${weight.trendKg > 0 ? '+' : ''}${weight.trendKg}kg`)
    }
    if (weight.targetDelta !== null && weight.targetDelta !== undefined) {
      parts.push(`距目标 ${weight.targetDelta > 0 ? '+' : ''}${weight.targetDelta}kg`)
    }
    lines.push(clip(`- 体重：${parts.join(' · ')}`, maxChars))
  } else {
    lines.push('- 体重：暂无称重记录')
  }

  const release = profile.release ?? {}
  const releaseParts = []
  if (release.state === 'held') releaseParts.push(terms.held)
  else if (release.state === 'released') releaseParts.push(terms.released)
  else releaseParts.push(terms.none)
  if (release.holdDays !== null && release.holdDays !== undefined) releaseParts.push(`第 ${release.holdDays} 天`)
  if (release.limitDays !== null && release.limitDays !== undefined) releaseParts.push(`${terms.limit} ${release.limitDays} 天`)
  // `state === 'none'` 表示没有任何释放记录：这时即使 `lastReleaseAt` 有值（存量
  // 快照、口径切换前的旧结果），也不该同念"无释放记录 · 最近放行 …"，那是矛盾行。
  if (release.lastReleaseAt && release.state !== 'none') releaseParts.push(`${terms.last} ${shortDay(release.lastReleaseAt)}`)
  if (release.tension !== null && release.tension !== undefined) releaseParts.push(`张力 ${release.tension}`)
  lines.push(clip(`- ${terms.release}：${releaseParts.join(' · ')}`, maxChars))

  const violations = profile.violations ?? {}
  lines.push(clip(
    `- 违规：坦白 ${violations.confess ?? 0} / 查出 ${violations.caught ?? 0}`
    + (violations.unknown ? ` / 未判 ${violations.unknown}` : ''),
    maxChars,
  ))

  const flags = Array.isArray(profile.health?.flags) ? profile.health.flags : []
  lines.push(clip(
    flags.length === 0 ? '- 健康标记：无' : `- 健康标记：${flags.map(humanFlag).join('、')}`,
    maxChars,
  ))

  if (typeof profile.frameworkVersion === 'string' && profile.frameworkVersion !== '') {
    const counts = profile.counts ?? {}
    const tail = counts.facts === undefined
      ? ''
      : counts.sessions > 0
        ? `（${counts.facts} 条记录 / ${counts.sessions} 个会话）`
        : `（${counts.facts} 条记录）`
    // 读侧把旧口径快照重算过时会打 `stale`，这一行必须自己说出来（见 staleNote）。
    const stale = profile.stale === true ? staleNote(profile) : ''
    lines.push(clip(`- 口径版本：v${profile.frameworkVersion}${tail}${stale}`, maxChars))
  }
  return lines
}
