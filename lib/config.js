/**
 * Deployment-editable knobs for the ownership ledger.
 *
 * Everything here is global: classification keywords, the routine/weight/
 * release baselines the injected framework quotes, and the framework summary
 * itself. The per-session on/off switch is deliberately NOT here — it lives in
 * the session log, so changing it never reloads the plugin and never leaks
 * across sessions.
 *
 * `Config` is the schema Cordis validates the row with, and it exists twice:
 *
 * - Native — when `@deepseek-ai/schemastery` resolves, `Config` is a real
 *   schemastery schema with every field marked `.volatile()`. That is the only
 *   shape the Host's settings mirror publishes, and a volatile-only change is
 *   committed into the running references instead of remounting the plugin, so
 *   a save from the settings page never replays a session log. The package is a
 *   peer dependency, not a bundled one: read it from the Host so the schema
 *   dialect cannot drift from the Host's.
 * - Hand-written — when it does not resolve (a plain `npm test` checkout), the
 *   Standard Schema below still validates the row; only the settings mirror
 *   stays empty and the page degrades to a read-only inventory.
 *
 * Both paths validate through `resolveConfig`, so a bad value fails with the
 * same message either way. The native schema additionally carries the numeric
 * bounds and the formats of every field, because that schema is what the Host
 * validates a settings write against *before* persisting it: a constraint only
 * `resolveConfig` knows about would be enforced after the write was committed,
 * which is how a bad value used to land in the running config and then get
 * papered over by a fallback nobody saw. What the native schema cannot express
 * (duplicate category ids, unknown keys, since schemastery objects pass extra
 * keys through) stays in `resolveConfig`, and `liveConfig` reports that residue
 * at error level instead of quietly serving the previous config. At mount there
 * is no previous config to serve, so that residue falls back to the published
 * defaults instead of failing the mount — the mount has the whole plugin behind
 * it, and one hand-edited key must not cost the projection, the tool and the
 * command.
 *
 * `liveConfig` is the read side of that split: it wraps whatever Cordis handed
 * `apply` and re-resolves on access, so `config.summaryChars` keeps meaning the
 * value in force right now rather than the one captured at activation.
 */

import { FRAMEWORK_VERSION } from './taxonomy.js'
import{  DEFAULT_PERSONA, PERSONA_IDS, resolvePersona } from './persona.js'

/**
 * 目录级自动开：默认空。公开版不绑定任何本机目录；需要自动开的部署在 Config 里
 * 显式写 `autoOnDirs`。
 */
export const DEFAULT_AUTO_ON_DIRS = []

/** Framework summary injected while a session is on: the default persona six parts. */
export const DEFAULT_FRAMEWORK = resolvePersona(DEFAULT_PERSONA).framework

/** Default classification rules: first-declared category wins on equal hits. */
export const DEFAULT_CATEGORIES = [
  {
    id: 'weight',
    label: '体重记录',
    keywords: ['体重', 'kg', '公斤', '称重', '称了', '过秤', 'bmi', '掉秤', '减重', '体脂'],
  },
  {
    id: 'diet',
    label: '饮食记录',
    keywords: ['吃了', '饮食', '早饭', '午饭', '晚饭', '加餐', '饮水', '喝水', 'ml', '毫升', '热量', '卡路里', '外卖'],
  },
  {
    id: 'work',
    label: '工作汇报',
    keywords: ['拨打量', '接通', '成交', '排名', '上班', '下班', '报备', '业绩', '客户', '工位', '开会', '加班', '通勤'],
  },
  {
    id: 'sleep',
    label: '作息睡眠',
    keywords: ['入睡', '睡觉', '起床', '午休', '熬夜', '躺下', '睡着', '醒了', '赖床'],
  },
  {
    id: 'body',
    label: '身体/内急',
    keywords: ['排尿', '内急', '小便', '滴沥', '尿', '疼痛', '不适', '头晕', '腹泻', '呕吐', '请示', '憋'],
  },
  {
    id: 'clean',
    label: '洁净记录',
    keywords: ['刷牙', '舌苔', '洗澡', '冲澡', '漱口', '口臭', '清洗', '便后', '清洁', '剃'],
  },
  {
    id: 'release',
    label: '释放管理',
    keywords: ['扣住', '放行', '张力', '梦遗', '晨勃', '装置', '锁', '释放', 'edge', '边缘', '球'],
  },
  {
    id: 'violation',
    label: '违规坦白',
    keywords: ['违规', '坦白', '主动报', '隐瞒', '摸了', '忍不住', '凯格尔', '抖腿', '偷', '破了', '没忍住'],
  },
  {
    id: 'accounting',
    label: '奖惩记账',
    keywords: ['扣分', '加分', '表现分', '奖惩', '加任务', '收回', '收权', '记账', '清算', '罚', '奖励', '认可'],
  },
  {
    id: 'other',
    label: '其他/未分类',
    keywords: [],
  },
]

/** Id every message falls back to when no category matches. */
export const FALLBACK_CATEGORY = 'other'

/**
 * 注入文件默认清单：默认空（公开版不读任何本机文件）。需要注入正本的部署在
 * Config 里显式写 `injectFiles`，绝对路径，挂载期读一次。
 */
export const DEFAULT_INJECT_FILES = []

/**
 * Every default in one place.
 *
 * The native schema publishes these as field defaults — that is where the
 * settings form gets its values from, because a field with no default would
 * render blank even though the plugin is running fine — so `resolveConfig` must
 * read the same numbers instead of carrying a second copy.
 */
export const DEFAULTS = {
  summaryChars: 120,
  maxRecords: 800,
  roles: ['user', 'assistant'],
  // 三项基准都是中性的示例值，不是任何人的作息与目标：装好就能跑，真要用于自己
  // 的生活，在 Config 里换成自己的数。默认值原先跟着上一个部署的私人作息（06:30 起 /
  // 23:00 睡、65kg±0.5、1 次 / 7 天），换一个人装就是一句错的基准，还会被注入框架当成
  // 事实念出来。
  routine: { wakeBaseline: '07:00', sleepBaseline: '23:30' },
  weightTarget: { targetKg: 60, toleranceKg: 1 },
  releaseLimit: { windowDays: 30, maxReleases: 4 },
  detailDoc: 'docs/METHOD.md',
  persona: DEFAULT_PERSONA,
  frameworkVersion: FRAMEWORK_VERSION,
  classifyModel: '',
  // 模型抽取开关：'keyword' 是现状（零模型调用），'model' 才走抽取器。
  // 默认关：行为与今天逐字节相同，见 lib/classify-model.js。
  extractMode: 'keyword',
  // 模型抽取的超时上限（毫秒）：超时即回落到关键词结果，不抛错。默认 10 秒——
  // 3 秒对真实上游太紧，一次正常的抽取会被当成超时白白回落；上限仍是 60 秒。
  extractTimeoutMs: 10000,
  memory: true,
  autoOn: true,
  autoOnDirs: DEFAULT_AUTO_ON_DIRS,
  // 注入文件：挂载期用 node:fs 读一次并缓存，内容原样注入框架段之后、画像之前。
  // 两项是报备会话的工作目录说明与人设正本；autoOnDirs 之外的目录没有这两个文件是
  // 常态，所以缺失必须静默跳过（index.js 的挂载期读取）。空数组合法 = 不注入任何文件。
  injectFiles: DEFAULT_INJECT_FILES,
  // 账桌面板：默认开着。关掉后侧边栏那列的账桌入口与主区页面都不再出现——
  // 只读面板：不需要这一块时整个收起来。
  deskPanel: true,
  // L3 预授权范围：kind 名数组，默认空 = L3 保持关闭。
  // L3 是"在预先授权范围内调用工具、执行可逆操作"——范围必须由部署者在 Config 里
  // 显式登记，一个 kind 一行。空数组合法（= 不预授权任何范围，L3 全拒）。
  // 注意：登记只是"允许过闸"，闸本身还在——L3 要求可逆（reversible 不得为 false），
  // 且每一次执行照样留痕（ refused/done/failed 进同一份行动账）。
  actionGrants: [],
  // 远端 Graphiti 出口的一组开关。默认关着：`enabled: false` 时 `lib/remote.js`
  // 返回一个不碰 fs / crypto / 网络的 no-op 客户端，本地行为与今天逐字节相同。
  // `keyPath` 只存路径字符串，插件从不在这里读密钥内容。
  remote: {
    enabled: false,
    url: '',
    timeoutMs: 1200,
    queueLimit: 200,
    sealMode: 'sealed',
    keyPath: '~/.dsh/life-ledger/remote.key',
  },
}

/** Field order of the settings form and of every unknown-key message. */
export const CONFIG_FIELDS = [
  'categories', 'summaryChars', 'maxRecords', 'roles',
  'routine', 'weightTarget', 'releaseLimit', 'detailDoc', 'persona', 'framework',
  'frameworkVersion', 'classifyModel', 'extractMode', 'extractTimeoutMs', 'memory', 'autoOn', 'autoOnDirs',
  'injectFiles', 'deskPanel', 'actionGrants', 'remote',
]

const KNOWN_KEYS = new Set(CONFIG_FIELDS)

const CATEGORY_ID = /^[a-z][a-z0-9_-]*$/
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/
/** 方法论版本：semver 主体 + 可选预发布段。 */
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u
/**
 * 至少一个非空白字符：`text()` 先 trim 再判空，所以纯空白也算非法。
 *
 * 这条正则存在的意义是让 native schema 和 `resolveConfig` 对"什么算空"给
 * 出同一个答案——一个只在 `resolveConfig` 里成立的空值校验，到了设置页就是
 * 一次"保存成功但没生效"。
 */
const NON_BLANK = /\S/u
/** `frameworkVersion` 先 trim 再匹配，schema 不能比它更严。 */
const TRIMMED_SEMVER = /^\s*\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\s*$/u
/** `autoOnDirs` 的每一项先 trim 再看首字符，所以前导空白合法。 */
const ABSOLUTE_DIR = /^\s*\//u
/**
 * `injectFiles`：与 `ABSOLUTE_DIR` 同一条首字符判定，但**不折尾部 `/`**——目录尾部
 * 的斜杠可以折掉，文件路径 `/tmp/a.md/` 不是同一个文件，折掉就把错误吞了。
 */
const ABSOLUTE_PATH = /^\s*\//u
/**
 * `classifyModel`：空串合法（= 不调模型），非空则 trim 后必须有非空白字符。
 *
 * 不能用 `NON_BLANK`——空串是这份配置的默认值，也是"零模型"这件事本身的写法，
 * 一个必须非空的 pattern 会让设置页连默认值都存不回去。所以这里写成"空串，或
 * 含一个非空白字符"，与 `classifyModel()` 的判定同义：纯空白两边都拒。
 */
const BLANK_OR_MODEL_ID = /^(?:|\s*\S[\s\S]*)$/u

/**
 * 数字字段的范围表。
 *
 * `resolveConfig` 与 native schema 都从这里取边界：两处各写一份数字，改了一处
 * 忘了另一处，就是"页面拒绝但运行时报错"或反过来"页面接受但运行时不生效"。
 * `integer` 对应 `resolveConfig` 的 `Number.isInteger`，在 schema 里是 `.step(1)`。
 */
const LIMITS = {
  summaryChars: { min: 20, max: 2000, integer: true },
  maxRecords: { min: 10, max: 20000, integer: true },
  windowDays: { min: 1, max: 365, integer: true },
  maxReleases: { min: 0, max: 100, integer: true },
  targetKg: { min: 1 },
  toleranceKg: { min: 0 },
  // 远端出口的两个数字：毫秒超时与补发队列上限（与 `lib/remote.js` 的
  // `positiveInt` 同义，都要求正整数）。
  remoteTimeoutMs: { min: 1, max: 60000, integer: true },
  remoteQueueLimit: { min: 1, max: 100000, integer: true },
  // 模型抽取的超时（毫秒）：正整数，正与 `lib/remote.js` 的 `positiveInt` 同一口径。
  extractTimeoutMs: { min: 1, max: 60000, integer: true },
}

function fail(message) {
  throw new Error(`life-ledger config: ${message}`)
}

function plainObject(value, label) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(`${label} must be an object`)
  }
  return value
}

function strictKeys(value, label, keys) {
  const unknown = Object.keys(value).filter(key => !keys.includes(key))
  if (unknown.length > 0) fail(`${label} has unknown key(s) ${unknown.join(', ')}; known: ${keys.join(', ')}`)
}

function text(value, label, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || value.trim() === '') fail(`${label} must be a non-empty string`)
  return value.trim()
}

function integer(value, label, min, max, fallback) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < min || value > max) {
    fail(`${label} must be an integer in ${min}..${max}`)
  }
  return value
}

function positiveNumber(value, label, min, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
    fail(`${label} must be a finite number >= ${min}`)
  }
  return value
}

function clock(value, label, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || !CLOCK.test(value)) fail(`${label} must be HH:MM (24h)`)
  return value
}

function categories(value) {
  if (value === undefined) return DEFAULT_CATEGORIES.map(entry => ({ ...entry, keywords: [...entry.keywords] }))
  if (!Array.isArray(value) || value.length === 0) fail('categories must be a non-empty array')
  const seen = new Set()
  const resolved = value.map((entry, index) => {
    const label = `categories[${index}]`
    const record = plainObject(entry, label)
    strictKeys(record, label, ['id', 'label', 'keywords'])
    if (typeof record.id !== 'string' || !CATEGORY_ID.test(record.id)) {
      fail(`${label}.id must match ${String(CATEGORY_ID)}`)
    }
    if (seen.has(record.id)) fail(`${label}.id "${record.id}" is duplicated`)
    seen.add(record.id)
    const labelText = text(record.label, `${label}.label`, record.id)
    if (record.keywords === undefined) return { id: record.id, label: labelText, keywords: [] }
    if (!Array.isArray(record.keywords)) fail(`${label}.keywords must be an array of strings`)
    const keywords = record.keywords.map((keyword, at) => {
      if (typeof keyword !== 'string' || keyword.trim() === '') {
        fail(`${label}.keywords[${at}] must be a non-empty string`)
      }
      return keyword.trim()
    })
    return { id: record.id, label: labelText, keywords }
  })
  if (!seen.has(FALLBACK_CATEGORY)) {
    const fallback = DEFAULT_CATEGORIES.find(entry => entry.id === FALLBACK_CATEGORY)
    resolved.push({ ...fallback, keywords: [...fallback.keywords] })
  }
  return resolved
}

function roles(value) {
  if (value === undefined) return [...DEFAULTS.roles]
  if (!Array.isArray(value) || value.length === 0) fail('roles must be a non-empty array')
  const allowed = new Set(['user', 'assistant'])
  for (const role of value) {
    if (!allowed.has(role)) fail('roles may only contain "user" and "assistant"')
  }
  return [...new Set(value)]
}

function framework(value, personaKey = DEFAULT_PERSONA){ 
  const base = resolvePersona(personaKey).framework
  const keys = Object.keys(base)
  if (value === undefined){ 
    const copy = {}
    for (const key of keys) copy[key] = base[key]
    return copy
  }
  const record = plainObject(value, 'framework')
  strictKeys(record, 'framework', keys)
  const resolved = {}
  for (const key of keys) resolved[key] = text(record[key], 'framework.' + key, base[key])
  return resolved
}

/**
 * 一个 persona 代号：只认 `personas/` 里声明过的 id。
 *
 * 未知 id 在写入前就判死，别让一次设置保存把注入框架换成一个空段。
 */
function personaOf(value){ 
  if (value === undefined) return DEFAULT_PERSONA
  const id = text(value, 'persona', DEFAULT_PERSONA)
  if (!PERSONA_IDS.includes(id)){ 
    fail('persona must be one of ' + PERSONA_IDS.join(', ') + ', got "' + id + '"')
  }
  return id
}

function frameworkVersion(value) {
  if (value === undefined) return FRAMEWORK_VERSION
  if (typeof value !== 'string' || !SEMVER.test(value.trim())) {
    fail(`frameworkVersion must be a semver string such as "1.0.0", got ${String(value)}`)
  }
  return value.trim()
}

/**
 * 分类兜底模型：空串=不调模型（零模型现状），非空=模型 id。
 *
 * 空串是唯一合法的"空"：它明确表示"关键词直判，不调模型"。纯空白不是空串，
 * 与 `text()` 同规先 trim 再判空——一个想配模型却敲了空格的人应该当场看到拒绝，
 * 而不是以为兜底已经打开。
 *
 * @param {unknown} value - the row's `classifyModel` value.
 * @returns {string} '' or a trimmed model id.
 */
function classifyModel(value) {
  if (value === undefined) return DEFAULTS.classifyModel
  if (typeof value !== 'string') fail(`classifyModel must be a string, got ${typeof value}`)
  if (value === '') return ''
  const trimmed = value.trim()
  if (trimmed === '') fail('classifyModel must be empty (keyword-only) or a non-blank model id')
  return trimmed
}

/**
 * 模型抽取这一波的开关：只认 `keyword`（现状，零模型调用）与 `model` 两档。
 *
 * 与 `classifyModel` 的「空串即关」不同：这一档没有「空」这种写法，因为抽取走的就是
 * `config.extractMode` 这一个字段，默认值就是 `keyword`。写成枚举而不写布尔，是为
 * 了将来多一档（比如 `model-only`）不必再改字段名。
 *
 * @param {unknown} value - the row's `extractMode` value.
 * @returns {'keyword'|'model'}
 */
function extractMode(value) {
  if (value === undefined) return DEFAULTS.extractMode
  if (value !== 'keyword' && value !== 'model') {
    fail(`extractMode must be "keyword" or "model", got ${String(value)}`)
  }
  return value
}

function bool(value, label, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') fail(`${label} must be a boolean`)
  return value
}

/**
 * 远端地址：空串合法（远端关着时就是空），非空先 trim。
 *
 * 不能用 `text()`——那个把空串当非法，会把默认值一起拒掉。这里只认类型：
 * 非字符串当场拒绝，其余照原样交给 `lib/remote.js`（它自己也把非字符串降级成
 * 空串，但配置层先挡一道，坏值就不会进运行中的 config）。
 */
function remoteUrl(value, label, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'string') fail(`${label} must be a string`)
  return value.trim()
}

/** `sealMode` 只认两档：`sealed`（默认，密文信封）与 `plain`（测试用明文）。 */
function sealMode(value, label, fallback) {
  if (value === undefined) return fallback
  if (value !== 'sealed' && value !== 'plain') fail(`${label} must be "sealed" or "plain"`)
  return value
}

/** 目录列表：绝对路径、去重、保序。 */
function absoluteDirs(value, label, fallback) {
  if (value === undefined) return [...fallback]
  if (!Array.isArray(value)) fail(`${label} must be an array of absolute paths`)
  const seen = new Set()
  const dirs = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim() === '') fail(`${label} entries must be non-empty strings`)
    const dir = entry.trim()
    if (!dir.startsWith('/')) fail(`${label} entries must be absolute paths, got "${dir}"`)
    const normalized = dir.length > 1 && dir.endsWith('/') ? dir.slice(0, -1) : dir
    if (seen.has(normalized)) continue
    seen.add(normalized)
    dirs.push(normalized)
  }
  return dirs
}

/**
 * L3 预授权范围：kind 名数组，trim + 去空 + 去重 + 保序。
 *
 * 与 absolutePaths 同一副骨架，但没有"绝对路径"约束——kind 名是行动种类
 * （如 `remind` / `create-task`），不是文件路径。空数组合法（= L3 全拒）。
 */
function grantScopes(value, label, fallback) {
  if (value === undefined) return [...fallback]
  if (!Array.isArray(value)) fail(`${label} must be an array of action kind names`)
  const seen = new Set()
  const scopes = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim() === '') fail(`${label} entries must be non-empty strings`)
    const scope = entry.trim()
    if (seen.has(scope)) continue
    seen.add(scope)
    scopes.push(scope)
  }
  return scopes
}

/**
 * 文件列表：绝对路径、去重、保序（注入文件用）。
 *
 * 与 {@link absoluteDirs} 只差一处：目录要把尾部 `/` 折掉，文件不能——`/tmp/a.md/` 不是
 * 一个合法文件路径，折掉就把错误吞了。其余口径一致：非字符串项被拒、不以 `/` 开头的
 * 相对路径被拒、空数组合法（= 不注入任何文件）。
 */
function absolutePaths(value, label, fallback) {
  if (value === undefined) return [...fallback]
  if (!Array.isArray(value)) fail(`${label} must be an array of absolute paths`)
  const seen = new Set()
  const paths = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim() === '') fail(`${label} entries must be non-empty strings`)
    const path = entry.trim()
    if (!path.startsWith('/')) fail(`${label} entries must be absolute paths, got "${path}"`)
    if (seen.has(path)) continue
    seen.add(path)
    paths.push(path)
  }
  return paths
}

/**
 * Validate one plugin row's config and materialize every default.
 *
 * @param {unknown} raw - the row's `config` value.
 * @returns {object} a detached, fully populated config.
 * @throws {Error} when a field is unknown or malformed.
 */
export function resolveConfig(raw) {
  const input = raw === undefined || raw === null ? {} : plainObject(raw, 'config')
  const unknown = Object.keys(input).filter(key => !KNOWN_KEYS.has(key))
  if (unknown.length > 0) {
    fail(`unknown key(s) ${unknown.join(', ')}; known: ${[...KNOWN_KEYS].join(', ')}`)
  }
  const routine = plainObject(input.routine ?? {}, 'routine')
  strictKeys(routine, 'routine', ['wakeBaseline', 'sleepBaseline'])
  const weightTarget = plainObject(input.weightTarget ?? {}, 'weightTarget')
  strictKeys(weightTarget, 'weightTarget', ['targetKg', 'toleranceKg'])
  const releaseLimit = plainObject(input.releaseLimit ?? {}, 'releaseLimit')
  strictKeys(releaseLimit, 'releaseLimit', ['windowDays', 'maxReleases'])
  const remote = plainObject(input.remote ?? {}, 'remote')
  strictKeys(remote, 'remote', ['enabled', 'url', 'timeoutMs', 'queueLimit', 'sealMode', 'keyPath'])
  const persona = personaOf(input.persona)
  return {
    categories: categories(input.categories),
    summaryChars: integer(input.summaryChars, 'summaryChars', LIMITS.summaryChars.min, LIMITS.summaryChars.max, DEFAULTS.summaryChars),
    maxRecords: integer(input.maxRecords, 'maxRecords', LIMITS.maxRecords.min, LIMITS.maxRecords.max, DEFAULTS.maxRecords),
    roles: roles(input.roles),
    routine: {
      wakeBaseline: clock(routine.wakeBaseline, 'routine.wakeBaseline', DEFAULTS.routine.wakeBaseline),
      sleepBaseline: clock(routine.sleepBaseline, 'routine.sleepBaseline', DEFAULTS.routine.sleepBaseline),
    },
    weightTarget: {
      targetKg: positiveNumber(weightTarget.targetKg, 'weightTarget.targetKg', LIMITS.targetKg.min, DEFAULTS.weightTarget.targetKg),
      toleranceKg: positiveNumber(weightTarget.toleranceKg, 'weightTarget.toleranceKg', LIMITS.toleranceKg.min, DEFAULTS.weightTarget.toleranceKg),
    },
    releaseLimit: {
      windowDays: integer(releaseLimit.windowDays, 'releaseLimit.windowDays', LIMITS.windowDays.min, LIMITS.windowDays.max, DEFAULTS.releaseLimit.windowDays),
      maxReleases: integer(releaseLimit.maxReleases, 'releaseLimit.maxReleases', LIMITS.maxReleases.min, LIMITS.maxReleases.max, DEFAULTS.releaseLimit.maxReleases),
    },
    detailDoc: text(input.detailDoc, 'detailDoc', DEFAULTS.detailDoc),
    persona,
    framework: framework(input.framework, persona),
    frameworkVersion: frameworkVersion(input.frameworkVersion),
    classifyModel: classifyModel(input.classifyModel),
    extractMode: extractMode(input.extractMode),
    extractTimeoutMs: integer(
      input.extractTimeoutMs, 'extractTimeoutMs',
      LIMITS.extractTimeoutMs.min, LIMITS.extractTimeoutMs.max, DEFAULTS.extractTimeoutMs,
    ),
    memory: bool(input.memory, 'memory', DEFAULTS.memory),
    autoOn: bool(input.autoOn, 'autoOn', DEFAULTS.autoOn),
    autoOnDirs: absoluteDirs(input.autoOnDirs, 'autoOnDirs', DEFAULTS.autoOnDirs),
    injectFiles: absolutePaths(input.injectFiles, 'injectFiles', DEFAULTS.injectFiles),
    deskPanel: bool(input.deskPanel, 'deskPanel', DEFAULTS.deskPanel),
    actionGrants: grantScopes(input.actionGrants, 'actionGrants', DEFAULTS.actionGrants),
    remote: {
      enabled: bool(remote.enabled, 'remote.enabled', DEFAULTS.remote.enabled),
      url: remoteUrl(remote.url, 'remote.url', DEFAULTS.remote.url),
      timeoutMs: integer(remote.timeoutMs, 'remote.timeoutMs', LIMITS.remoteTimeoutMs.min, LIMITS.remoteTimeoutMs.max, DEFAULTS.remote.timeoutMs),
      queueLimit: integer(remote.queueLimit, 'remote.queueLimit', LIMITS.remoteQueueLimit.min, LIMITS.remoteQueueLimit.max, DEFAULTS.remote.queueLimit),
      sealMode: sealMode(remote.sealMode, 'remote.sealMode', DEFAULTS.remote.sealMode),
      keyPath: text(remote.keyPath, 'remote.keyPath', DEFAULTS.remote.keyPath),
    },
  }
}

/**
 * Standard Schema v1 wrapper: the dialect used when the Host's schema package
 * is out of reach. Cordis validates any Standard Schema, so the row still
 * loads; it just never enters the settings mirror.
 *
 * @returns {object} the hand-written validator.
 */
function standardConfig() {
  return {
    '~standard': {
      version: 1,
      vendor: 'life-ledger',
      validate(value) {
        try {
          return { value: resolveConfig(value) }
        } catch (error) {
          return { issues: [{ message: error instanceof Error ? error.message : String(error) }] }
        }
      },
    },
  }
}

/**
 * The native schema: field types, the shared bounds and formats, the defaults,
 * and `.volatile()` on every field.
 *
 * Volatility is what makes a settings write a hot commit instead of a remount:
 * the Host compares raw configs while ignoring volatile fields, parses the
 * candidate, and writes the new values into the running references. Marking a
 * whole object or array volatile also covers the paths inside it, which is why
 * `categories[i].keywords` is writable even though it is nested two levels deep.
 *
 * The bounds and formats are not decoration. The Host validates a settings write
 * with this schema (`ConfigEditor.edit` calls the row's `resolveConfig`) before
 * it writes the profile patch, so a value that violates them is refused with a
 * message on the settings card and never reaches the running plugin. A rule that
 * lives only in `resolveConfig` is enforced *after* the commit instead: the
 * volatile update lands, the next read fails to resolve, and the whole config
 * falls back with nothing visible on screen — one bad field silently dragging
 * every other field back, which is exactly what this schema is here to prevent.
 *
 * What stays in `resolveConfig`: the rules schemastery's object resolver cannot
 * express — duplicate category ids, unknown keys, the appended fallback category.
 * `liveConfig` reports those at error level if a hand-edited profile gets one in.
 *
 * @param {Function} Schema - the Host's schemastery factory.
 * @returns {object} the native schema.
 */
function nativeConfig(Schema) {
  /** 一个数字字段：整数走 `.step(1)`，与 `resolveConfig` 的 `Number.isInteger` 同义。 */
  const bounded = (schema, { min, max, integer }) => {
    let out = schema
    if (integer === true) out = out.step(1)
    if (min !== undefined) out = out.min(min)
    if (max !== undefined) out = out.max(max)
    return out
  }
  const category = Schema.object({
    id: Schema.string().pattern(CATEGORY_ID),
    label: Schema.string().pattern(NON_BLANK),
    keywords: Schema.array(Schema.string().pattern(NON_BLANK)),
  })
  // Inner defaults matter as much as the outer ones: a save can write one key
  // of a nested object (`framework.identity`, say), and the page renders from
  // the parsed config — a nested field without a default would display blank
  // while the plugin is running on the default.
  const routine = Schema.object({
    wakeBaseline: Schema.string().pattern(CLOCK).default(DEFAULTS.routine.wakeBaseline),
    sleepBaseline: Schema.string().pattern(CLOCK).default(DEFAULTS.routine.sleepBaseline),
  })
  const weightTarget = Schema.object({
    targetKg: bounded(Schema.number(), LIMITS.targetKg).default(DEFAULTS.weightTarget.targetKg),
    toleranceKg: bounded(Schema.number(), LIMITS.toleranceKg).default(DEFAULTS.weightTarget.toleranceKg),
  })
  const releaseLimit = Schema.object({
    windowDays: bounded(Schema.number(), LIMITS.windowDays).default(DEFAULTS.releaseLimit.windowDays),
    maxReleases: bounded(Schema.number(), LIMITS.maxReleases).default(DEFAULTS.releaseLimit.maxReleases),
  })
  const framework = Schema.object({
    identity: Schema.string().pattern(NON_BLANK).default(DEFAULT_FRAMEWORK.identity),
    authority: Schema.string().pattern(NON_BLANK).default(DEFAULT_FRAMEWORK.authority),
    release: Schema.string().pattern(NON_BLANK).default(DEFAULT_FRAMEWORK.release),
    prohibitions: Schema.string().pattern(NON_BLANK).default(DEFAULT_FRAMEWORK.prohibitions),
    nonPunishment: Schema.string().pattern(NON_BLANK).default(DEFAULT_FRAMEWORK.nonPunishment),
    supply: Schema.string().pattern(NON_BLANK).default(DEFAULT_FRAMEWORK.supply),
  })
  // `remote.url` 默认空串（远端关着时就是空），所以这里用不带 pattern 的
  // `Schema.string()`，与 `remoteUrl` 一致；其余字段的边界来自 `LIMITS`。
  const remote = Schema.object({
    enabled: Schema.boolean().default(DEFAULTS.remote.enabled),
    url: Schema.string().default(DEFAULTS.remote.url),
    timeoutMs: bounded(Schema.number(), LIMITS.remoteTimeoutMs).default(DEFAULTS.remote.timeoutMs),
    queueLimit: bounded(Schema.number(), LIMITS.remoteQueueLimit).default(DEFAULTS.remote.queueLimit),
    sealMode: Schema.union([Schema.const('sealed'), Schema.const('plain')]).default(DEFAULTS.remote.sealMode),
    keyPath: Schema.string().pattern(NON_BLANK).default(DEFAULTS.remote.keyPath),
  })
  return Schema.object({
    categories: Schema.array(category).min(1).default(DEFAULT_CATEGORIES).volatile(),
    summaryChars: bounded(Schema.number(), LIMITS.summaryChars).default(DEFAULTS.summaryChars).volatile(),
    maxRecords: bounded(Schema.number(), LIMITS.maxRecords).default(DEFAULTS.maxRecords).volatile(),
    // `roles` may only hold the two roles the fold reads, and may not be empty.
    roles: Schema.array(Schema.union([Schema.const('user'), Schema.const('assistant')])).min(1).default(DEFAULTS.roles).volatile(),
    routine: routine.default(DEFAULTS.routine).volatile(),
    weightTarget: weightTarget.default(DEFAULTS.weightTarget).volatile(),
    releaseLimit: releaseLimit.default(DEFAULTS.releaseLimit).volatile(),
    detailDoc: Schema.string().pattern(NON_BLANK).default(DEFAULTS.detailDoc).volatile(),
    persona: Schema.union(PERSONA_IDS.map(id => Schema.const(id))).default(DEFAULT_PERSONA).volatile(),
    framework: framework.default(DEFAULT_FRAMEWORK).volatile(),
    frameworkVersion: Schema.string().pattern(TRIMMED_SEMVER).default(DEFAULTS.frameworkVersion).volatile(),
    // 空串=关键词直判，是默认值也是合法值，所以这里用"空串或模型 id"的宽松 pattern
    // 而不是 `NON_BLANK`：模式必须允许默认值存回去，又必须把纯空白挡在写入之前。
    classifyModel: Schema.string().pattern(BLANK_OR_MODEL_ID).default(DEFAULTS.classifyModel).volatile(),
    // 两档枚举与正整数超时：设置页这一版不渲染它们（进 profile 手写），但 schema 必须
    // 认得，否则一次设置页保存会把这两个字段连同值一起丢掉。
    extractMode: Schema.union([Schema.const('keyword'), Schema.const('model')]).default(DEFAULTS.extractMode).volatile(),
    extractTimeoutMs: bounded(Schema.number(), LIMITS.extractTimeoutMs).default(DEFAULTS.extractTimeoutMs).volatile(),
    memory: Schema.boolean().default(DEFAULTS.memory).volatile(),
    autoOn: Schema.boolean().default(DEFAULTS.autoOn).volatile(),
    // An empty list is valid (`autoOn` then never fires automatically); a
    // relative entry is not, because `directoryMatches` compares absolute cwds.
    autoOnDirs: Schema.array(Schema.string().pattern(ABSOLUTE_DIR)).default(DEFAULTS.autoOnDirs).volatile(),
    // 注入文件：绝对路径数组，空数组合法（= 不注入任何文件）。文件在挂载期读一次，
    // 所以改这里要重启会话才生效——卡片说明写的就是这一句。
    injectFiles: Schema.array(Schema.string().pattern(ABSOLUTE_PATH)).default(DEFAULTS.injectFiles).volatile(),
    deskPanel: Schema.boolean().default(DEFAULTS.deskPanel).volatile(),
    // L3 预授权范围：设置页这一版不渲染（进 profile 手写），但 schema 必须认得，
    // 否则一次设置页保存会把这个字段连同值一起丢掉（与 extractMode 同一道理）。
    actionGrants: Schema.array(Schema.string().pattern(NON_BLANK)).default(DEFAULTS.actionGrants).volatile(),
    remote: remote.default(DEFAULTS.remote).volatile(),
  })
}

/**
 * Load the Host's schema package, or null when this deployment cannot see it.
 *
 * It is a peer dependency rather than a bundled one: the schema dialect has to
 * match the Host's, and a second copy is the shape that drifts. A plugin
 * installed as a package finds it in the profile's `node_modules`; a row
 * mounted through a `link:` symlink does not, because Node resolves bare
 * specifiers from the real path of the importing file.
 */
const Schema = await (async () => {
  try {
    const loaded = await import('@deepseek-ai/schemastery')
    return loaded.default ?? null
  } catch {
    return null
  }
})()

/** Whether this deployment got the native schema (i.e. the settings mirror can publish the row). */
export const NATIVE_CONFIG = Schema !== null

/** Schema Cordis validates the plugin row with; also the settings form's source. */
export const Config = Schema === null ? standardConfig() : nativeConfig(Schema)

/**
 * Key cosmokit stores a volatile reference's setter under.
 *
 * A global registry symbol, so a reference created by another copy of the
 * library — the Host's — is still recognized here without importing it.
 */
export const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/**
 * Whether a parsed config node is a volatile reference (read with `.get()`).
 *
 * @param {unknown} value - any parsed config node.
 * @returns {boolean} true for a reference rather than a plain value.
 */
export function isVolatileRef(value) {
  return typeof value === 'object' && value !== null && VOLATILE_WRITE in value
}

function volatileRefsOf(value, into = []) {
  if (isVolatileRef(value)) {
    into.push(value)
    return into
  }
  if (Array.isArray(value)) {
    for (const item of value) volatileRefsOf(item, into)
    return into
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) volatileRefsOf(item, into)
  }
  return into
}

/**
 * Replace every volatile reference with the value it currently holds.
 *
 * @param {unknown} value - parsed config, possibly with references.
 * @returns {unknown} plain data `resolveConfig` accepts.
 */
export function unwrapVolatile(value) {
  if (isVolatileRef(value)) return unwrapVolatile(value.get())
  if (Array.isArray(value)) return value.map(unwrapVolatile)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, unwrapVolatile(child)]))
  }
  return value
}

/**
 * A live view over the config object Cordis handed `apply`.
 *
 * Reads stay property reads — `config.summaryChars` — but each one is answered
 * from the values in force now: the references the Host commits a volatile
 * update into are the same ones this view reads, so a settings save reaches the
 * next fold, prompt render and tool call without remounting the plugin and
 * without replaying a session log.
 *
 * The view deliberately does not re-resolve on every access: references are
 * compared by the value they hold, and the resolved config is rebuilt only when
 * one of them actually changed.
 *
 * @param {unknown} parsed - the row's config as Cordis passed it (plain object in tests).
 * @param {object} [logger] - optional logger for an unusable hot-update candidate.
 * @returns {object} an object with one live getter per config field.
 */
export function liveConfig(parsed, logger) {
  let resolved
  let seen = []
  /** 报一句"这次的值没生效"。`logger.error` 优先，没有就退到 `warn`。 */
  const report = (message, error) => {
    const sink = logger !== undefined && typeof logger.error === 'function'
      ? logger.error
      : logger?.warn
    if (typeof sink !== 'function') return
    sink.call(logger, message, error instanceof Error ? error.message : String(error))
  }
  const current = () => {
    const refs = volatileRefsOf(parsed)
    const held = refs.map(ref => ref.get())
    const stale = resolved === undefined || held.length !== seen.length
      || held.some((value, at) => value !== seen[at])
    if (!stale) return resolved
    try {
      resolved = resolveConfig(unwrapVolatile(parsed))
      seen = held
    } catch (error) {
      // Reaching here means a committed value is not one this plugin accepts.
      // That is now rare on purpose: the native schema carries the bounds and
      // formats, so a settings write is refused before it commits. What is left
      // is the residue schemastery cannot express (duplicate category ids, a key
      // nobody declared), which arrives by hand-editing the profile.
      seen = held
      if (resolved === undefined) {
        // 挂载期的第一次读没有"上一次有效的值"可退。抛出去就是整个插件不挂载：
        // 没有投影、没有工具、没有命令，一个坏键换来整块功能消失——代价远大于
        // 它本身。所以退到发布默认值继续跑，并把"这份配置没有生效"报到 error，
        // 让它在日志里显形，而不是靠缺功能去猜。
        resolved = resolveConfig({})
        report('life-ledger: 配置无法解析，按默认值挂载（这份配置没有生效）：%s', error)
        return resolved
      }
      // 挂载之后：沿用上一次有效的值。静默降级才是这套安排要杜绝的失败，
      // 所以这里必须报出来。
      report('life-ledger: 配置热更新无法解析，继续用上一次有效的值（这次写入没有生效）：%s', error)
    }
    return resolved
  }
  const view = {}
  for (const field of CONFIG_FIELDS) {
    Object.defineProperty(view, field, { enumerable: true, get: () => current()[field] })
  }
  // 一次读取拿一份口径。逐字段读每次都自己判一次是否过期，两次读之间落了热更新，
  // 拼出来的就是一份从未同时成立过的配置（旧 `summaryChars` 配新 `memory`）。
  // 要跨字段判断的读侧取一次 `snapshot()`，在它上面读完整段。
  // 不可枚举：它不是一个配置字段，不该出现在字段清单里。
  Object.defineProperty(view, 'snapshot', { value: () => current() })
  return view
}