/**
 * 二级归类与结构化抽数。
 *
 * 主分类仍是 `lib/config.js` 里那十类关键词规则（命中数胜、并列取先声明）。
 * 这里往下打一层：
 *
 * - subtype：在已判定的主分类内部再选一条细分（体重→称重/趋势/目标，饮食→
 *   早/午/晚/加餐/饮水/热量/违禁……），同样是指定顺序 + 命中数胜 + 并列取先声明。
 * - fields：用正则从原文抽出可入上下文的数值与枚举（valueKg / deltaKg /
 *   mealType / dials / bedTime / holdDays / confessVsCaught / delta / balance …）。
 *   抽不到就是空对象，记录本身照旧保留。
 * - about：这条话是"它"在报备，还是主导者在裁决，还是无法判定。
 *
 * 三条硬性质：
 *
 * 1. 纯函数：无时钟、无随机、无 I/O，同一文本永远同一结果。
 * 2. 零额度：不调用模型。
 * 3. 口径即版本：改这里的任何关键词或抽数规则，都必须 bump
 *    {@link FRAMEWORK_VERSION}（见 docs/METHOD.md 的版本流程），否则历史记录
 *    会被按新口径重新解释。
 *
 * @module @local/control-ledger/taxonomy
 */

/** 当前方法论版本：Config 的默认值，METHOD.md 头部必须与之一致。 */
export const FRAMEWORK_VERSION = '1.7.1'

/**
 * 抽数口径的世代号：`EXTRACTORS` 那张表与它背后正则的版本。
 *
 * 与 {@link FRAMEWORK_VERSION} 同一个方向、不同粒度：方法论版本说整套口径是哪一代，这个
 * 只说抽数规则改到第几版。它不替代 bump 规则（改抽数规则时仍要一起升方法论版本，见
 * `AGENT.md` §6），但两项都进口径指纹（`lib/memory.js` 的 `caliberFingerprint`）：只升
 * 这里、忘了升版本号时，换代照样被认出来（`ensureVersion` 记 warning、`profileSnapshot`
 * 打 stale），不会与上一代混成同一份。
 */
export const EXTRACTOR_VERSION = '1.0.0'

/**
 * 释放语境词：`edge / 边缘 / 卡边` 这类说法只有在谈释放时才算"边缘"事件。
 *
 * 没有这道闸门时，`control-ledger`（ledger 里含 `edge`）就够把一条代码侦察结论
 * 判成 release/edged，画像于是把讨论当成一次真实的边缘事件。
 */
const EDGE_CONTEXT = ['释放', '扣住', '憋', '张力', '放行', '高潮', '快感', '出口', '上限', '装置', '贞操', '禁欲', 'edging', 'denied', 'orgasm']

/**
 * 体重语境词：`掉了 / 降了 / 轻了` 这类说法只有在谈体重时才算趋势变化。
 *
 * 没有这道闸门时，「我要疯掉了」里的 `掉了` 就够把一句情绪崩溃判成
 * weight/trend，画像于是把「疯掉了」当成一次掉秤。
 */
const WEIGHT_CONTEXT = ['体重', '称重', '称了', '上秤', '过秤', 'kg', '公斤', '千克', '斤', '减重', '掉秤', '报体重']

/** 假设/反事实句的引导词：这只是「如果……会怎样」的设想，不是真发生的事。 */
const HYPOTHETICAL_MARKERS = ['如果', '假如', '要是', '万一']

/** 疑问尾巴：假设引导词 + 这些之一，才确认是设想疑问，不是陈述。 */
const QUESTION_TAILS = ['怎么办', '会怎样', '怎么', '吗', '？', '?', '会不会', '会吗', '该如何', '会如何']

/**
 * 是否是假设疑问句：只在问「如果……怎么办」这种反事实设想时成立。
 *
 * 「我如果偷偷释放了怎么办」是设想，不是一次真实放行；没有假设引导词的
 * 「可以释放了吗」仍是正常请示，不在排除之列。
 */
function isHypotheticalQuestion(text) {
  return HYPOTHETICAL_MARKERS.some(marker => text.includes(marker))
    && QUESTION_TAILS.some(tail => text.includes(tail))
}

/**
 * 主分类内部的细分表；声明顺序即并列时的优先级。
 *
 * 这张表是**关键词判定**的细分来源。模型抽取开着、并且答上来的那条记录不走这里：它的
 * `subtype` 由抽取结果推导（`lib/classify-model.js` 的 `deriveSubtype()`——按 `mealType`
 * 把早饭/午饭/晚饭/加餐/夜宵映射到这张表里已有的餐次格，其余类落 `general`），
 * 见 `docs/METHOD.md` 第十一节末。抽取关着或失败时仍走这张表，逐字节同旧口径。
 */
export const SUBTYPES = [
  {
    id: 'weight',
    fallback: 'general',
    subtypes: [
      { id: 'weigh', label: '称重数值', keywords: ['称重', '称了', '称是', '过秤', '上秤', '体重', 'kg', '公斤', '千克', '报体重'] },
      { id: 'trend', label: '趋势变化', keywords: ['趋势', '掉了', '降了', '轻了', '重了', '涨了', '升了', '减重', '掉秤', '比昨天', '比上周', '比上次'], context: WEIGHT_CONTEXT },
      { id: 'target', label: '目标偏离', keywords: ['目标', '达标', '偏离', '差多少', '还差'] },
      { id: 'general', label: '一般体重', keywords: [] },
    ],
  },
  {
    id: 'diet',
    fallback: 'general',
    subtypes: [
      { id: 'breakfast', label: '早饭', keywords: ['早饭', '早餐', '早上吃', '早上喝', '早晨吃'] },
      { id: 'lunch', label: '午饭', keywords: ['午饭', '午餐', '中午吃', '中午喝'] },
      { id: 'dinner', label: '晚饭', keywords: ['晚饭', '晚餐', '晚上吃', '晚上喝'] },
      { id: 'snack', label: '加餐零食', keywords: ['加餐', '零食', '宵夜', '夜宵', '小食', '下午茶'] },
      { id: 'water', label: '饮水', keywords: ['饮水', '喝水', '毫升', 'ml', '水杯', '保温杯'] },
      { id: 'calories', label: '热量', keywords: ['热量', '卡路里', 'kcal', '千卡', '大卡'] },
      { id: 'forbidden', label: '违禁饮食', keywords: ['违禁', '破戒', '偷吃', '不该吃', '禁食'] },
      // 这一格装的是"吃了什么"之外另一半饮食事实：饿了、想吃、没吃、馋。它排在餐次格
      // 之后，所以"早饭没吃"仍是 breakfast（并列时抢先声明的），只有不带餐次的纯饥饿
      // 陈述才落到这里——「我好饿」原本一个二级词都不沾，只能落 other/unrelated 的垃圾桶
      // 格。
      { id: 'hungry', label: '饥饿', keywords: ['饿', '饿了', '想吃', '没吃', '馋'] },
      { id: 'general', label: '一般饮食', keywords: [] },
    ],
  },
  {
    id: 'work',
    fallback: 'general',
    subtypes: [
      { id: 'dials', label: '拨打量', keywords: ['拨打量', '拨打', '拨了', '外呼', '打电话', '呼出'] },
      { id: 'connect', label: '接通', keywords: ['接通', '通了', '接起', '接通率'] },
      { id: 'deals', label: '成交', keywords: ['成交', '签单', '签了', '开单', '成单'] },
      { id: 'ranking', label: '排名', keywords: ['排名', '第几名', '名列', '排到'] },
      { id: 'attendance', label: '考勤', keywords: ['上班', '下班', '打卡', '考勤', '迟到', '早退', '到岗', '离岗'] },
      { id: 'overtime', label: '加班', keywords: ['加班', '晚走', '加了个班'] },
      { id: 'commute', label: '通勤', keywords: ['通勤', '路上', '地铁', '公交', '骑车', '开车上班'] },
      { id: 'meeting', label: '开会', keywords: ['开会', '会议', '例会', '面谈', '述职'] },
      { id: 'general', label: '一般工作', keywords: [] },
    ],
  },
  {
    id: 'sleep',
    fallback: 'general',
    subtypes: [
      { id: 'bed', label: '入睡', keywords: ['入睡', '睡下', '躺下', '上床', '睡觉', '睡了'] },
      { id: 'wake', label: '起床', keywords: ['起床', '醒了', '起来', '起身', '醒来'] },
      { id: 'nap', label: '午休', keywords: ['午休', '午睡', '小睡', '补觉', '眯了'] },
      { id: 'late', label: '熬夜', keywords: ['熬夜', '很晚', '晚睡', '才睡', '通宵'] },
      { id: 'insomnia', label: '失眠', keywords: ['失眠', '睡不着', '翻来覆去', '没睡好', '易醒', '醒了多次'] },
      { id: 'general', label: '一般作息', keywords: [] },
    ],
  },
  {
    id: 'body',
    fallback: 'general',
    subtypes: [
      { id: 'urine', label: '排尿', keywords: ['排尿', '小便', '尿', '上厕所', '内急', '解手'] },
      { id: 'dribble', label: '滴沥', keywords: ['滴沥', '漏尿', '余沥', '滴滴', '收不住'] },
      { id: 'pain', label: '疼痛', keywords: ['疼痛', '疼', '痛', '剧痛', '绞痛'] },
      { id: 'discomfort', label: '不适', keywords: ['不适', '难受', '发闷', '酸胀', '发紧'] },
      { id: 'illness', label: '生病', keywords: ['生病', '发烧', '感冒', '腹泻', '呕吐', '头晕', '发炎', '发烧了'] },
      { id: 'injury', label: '受伤', keywords: ['受伤', '扭了', '磕', '出血', '伤口', '擦伤'] },
      { id: 'medication', label: '用药', keywords: ['吃药', '用药', '服药', '药片'] },
      { id: 'visit', label: '就医', keywords: ['就医', '看医生', '挂号', '医院', '急诊', '门诊'] },
      { id: 'general', label: '一般身体', keywords: [] },
    ],
  },
  {
    id: 'clean',
    fallback: 'general',
    subtypes: [
      { id: 'brush', label: '刷牙', keywords: ['刷牙', '牙刷', '刷了牙'] },
      { id: 'tongue', label: '舌苔', keywords: ['舌苔', '舌头', '刮舌'] },
      { id: 'shower', label: '洗澡', keywords: ['洗澡', '冲澡', '淋浴', '洗了澡', '洗过澡'] },
      { id: 'odor', label: '口气异味', keywords: ['口臭', '异味', '味道', '口气'] },
      { id: 'shave', label: '剃须修饰', keywords: ['剃须', '刮胡', '剃了', '修剪', '体毛'] },
      { id: 'cleaning', label: '清洁清洗', keywords: ['清洁', '清洗', '便后', '擦了', '洗净'] },
      { id: 'general', label: '一般洁净', keywords: [] },
    ],
  },
  {
    id: 'release',
    fallback: 'general',
    subtypes: [
      { id: 'hold', label: '扣住期', keywords: ['扣住', '扣了', '继续扣', '憋着', '没给释放'] },
      { id: 'approved', label: '放行释放', keywords: ['放行', '允许释放', '批准释放', '可以释放', '给释放', '释放了'], notHypothetical: true },
      { id: 'edged', label: '边缘', keywords: ['edge', '边缘', '卡边', 'edging'], context: EDGE_CONTEXT },
      { id: 'dream', label: '梦遗', keywords: ['梦遗', '遗精'] },
      { id: 'involuntary', label: '非自愿', keywords: ['不受控', '自己流', '无意识'] },
      { id: 'device', label: '装置', keywords: ['装置', '锁', '贞操', '笼子'] },
      { id: 'tension', label: '张力自评', keywords: ['张力', '憋得', '涨得', '撑不住'] },
      { id: 'limit', label: '上限周期', keywords: ['上限', '最多', '周期', '额度', '几天一次'], context: EDGE_CONTEXT, strongKeywords: [/最多\s*(?:几次|几天|多少|一个月)/u] },
      { id: 'general', label: '一般释放', keywords: [] },
    ],
  },
  {
    id: 'violation',
    fallback: 'general',
    subtypes: [
      { id: 'self', label: '自行释放', keywords: ['自行释放', '自己解决', '手淫', '打了飞机', '自己弄', '偷偷弄', '自己发泄'] },
      { id: 'touch', label: '触碰', keywords: ['摸了', '碰了', '揉了', '蹭了'] },
      { id: 'kegel', label: '凯格尔', keywords: ['凯格尔', 'kegel', '提肛', '收缩练习'] },
      { id: 'shake', label: '抖腿', keywords: ['抖腿', '晃腿', '颠腿', '抖脚'] },
      { id: 'conceal', label: '隐瞒', keywords: ['隐瞒', '没说', '瞒着', '没报', '瞒过去'] },
      { id: 'confess', label: '坦白', keywords: ['坦白', '主动报', '自首', '交代', '如实说'] },
      { id: 'cross', label: '夹腿', keywords: ['跷二郎腿', '夹腿', '交叠', '压着'] },
      { id: 'bypass', label: '旁路', keywords: ['旁路', '绕过', '变通', '钻空子'] },
      { id: 'general', label: '一般违规', keywords: [] },
    ],
  },
  {
    id: 'accounting',
    fallback: 'general',
    subtypes: [
      { id: 'score', label: '表现分', keywords: ['表现分', '积分', '分数', '余额'] },
      { id: 'reward', label: '加分奖励', keywords: ['加分', '奖励', '认可', '表扬', '加一分'] },
      { id: 'penalty', label: '扣分处罚', keywords: ['扣分', '扣一分', '记罚', '加罚', '罚了'] },
      { id: 'permission', label: '许可', keywords: ['许可', '权限', '暂停', '取消', '暂扣'] },
      { id: 'task', label: '任务', keywords: ['加任务', '任务', '布置', '额外做'] },
      { id: 'seize', label: '收权', keywords: ['收权', '收回权限', '剥夺', '收缴'] },
      { id: 'settle', label: '清算', keywords: ['清算', '结算', '清账', '对账', '结账'] },
      { id: 'recover', label: '恢复条件', keywords: ['恢复', '减免', '减半', '回到轨道', '恢复条件'] },
      { id: 'general', label: '一般记账', keywords: [] },
    ],
  },
  {
    id: 'other',
    fallback: 'unrelated',
    subtypes: [
      { id: 'plan', label: '计划', keywords: ['计划', '打算', '准备', '明天想', '接下来'] },
      { id: 'question', label: '请示提问', keywords: ['怎么', '如何', '能不能', '可不可以', '吗', '？', '?'] },
      { id: 'feedback', label: '反馈', keywords: ['反馈', '感觉', '觉得', '建议', '意见'] },
      { id: 'meta', label: '规则讨论', keywords: ['规则', '口径', '设定', '框架', '版本', '方法'] },
      { id: 'unrelated', label: '无关', keywords: [] },
    ],
  },
]

/** 细分 id 在声明表里的回退项。 */
export const FALLBACK_SUBTYPE = 'general'

/** 出现这些词，默认这句是"它"在报备。 */
const SUB_MARKERS = ['它', '他', '她', '体重', '释放', '扣住', '表现分', '违规', '坦白', '内急', '尿', '张力', '装置', '罚']

/** 出现这些词且全文没有"它"指代，判为主导者在裁决。 */
const DOM_MARKERS = ['我决定', '我要求', '我命令', '我判', '我罚', '加罚', '扣分', '延长', '收权', '我定', '给你加']

const CN_DIGITS = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }

/** 把一段文本里的阿拉伯数字或简单中文数字读成数值（不含符号）。 */
function unsignedNumber(text) {
  if (/^\d+(?:\.\d+)?$/u.test(text)) {
    const value = Number(text)
    return Number.isFinite(value) ? value : undefined
  }
  if (text.length === 1 && Object.hasOwn(CN_DIGITS, text)) return CN_DIGITS[text]
  const teen = /^十([一二三四五六七八九])$/u.exec(text)
  if (teen !== null) return 10 + CN_DIGITS[teen[1]]
  const tens = /^([一二三四五六七八九])十([一二三四五六七八九])?$/u.exec(text)
  if (tens !== null) return CN_DIGITS[tens[1]] * 10 + (tens[2] === undefined ? 0 : CN_DIGITS[tens[2]])
  return undefined
}

/**
 * 把一段文本里的阿拉伯数字或简单中文数字读成数值，允许前导 `+` / `-`。
 *
 * 符号只在整串就是"符号 + 数字"时才算符号位：`-2`、`+3`、`- 2` 都读成带符号的数，
 * 而"3-5 分"这种区间里的连字符不是符号（捕获组从 `-5` 起头时才会被当成负号）。
 * 负余额（"余额 -2"）必须读成 -2，否则兜底的正则会把同一个数当成一笔新扣分。
 */
function looseNumber(token) {
  if (token === undefined || token === null) return undefined
  let text = String(token).trim()
  if (text === '') return undefined
  let negative = false
  const lead = /^([+-])\s*(\S.*)$/u.exec(text)
  if (lead !== null) {
    negative = lead[1] === '-'
    text = lead[2].trim()
  }
  const value = unsignedNumber(text)
  if (value === undefined) return undefined
  return negative ? -value : value
}

/**
 * 只把抽到的值写进 fields，undefined / null 不占位。
 *
 * `-0` 在这里就归一成 `0`。字段是值进台账的唯一入口（每个抽数器都走这里，
 * `describe` 出来的 `fields` 也只会从这里走出），而 `-0` 从文本里随手可得：
 * `looseNumber('-0')` 走 `negative ? -value : value`、`-Math.abs(Number('0'))`、
 * `Number('-0')` 都是负零。负零过不了 Host 的 `snapshotJsonValue`（`JSON.stringify`
 * 会把它写成 `"0"`，校验不会），一条"余额 -0"的记录回贴进工具返回就能把整次调用
 * 判成 INVALID_TOOL_OUTPUT。`-0` 与 `0` 在台账里是同一个数，入口即归一。
 */
function set(fields, key, value) {
  if (value === undefined || value === null) return fields
  if (typeof value === 'number' && !Number.isFinite(value)) return fields
  fields[key] = typeof value === 'number' && Object.is(value, -0) ? 0 : value
  return fields
}

/** 依次尝试多个正则，返回第一个能读成数值的捕获组。 */
function firstNumber(text, patterns) {
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (match === null) continue
    for (let index = 1; index < match.length; index++) {
      const value = looseNumber(match[index])
      if (value !== undefined) return value
    }
  }
  return undefined
}

/** 归一成 HH:MM，越界返回 undefined。 */
function clockOf(hour, minute) {
  const h = Number(hour)
  const m = Number(minute)
  if (!Number.isInteger(h) || h > 23 || !Number.isInteger(m) || m > 59) return undefined
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

/** 文本里第一个 HH:MM。 */
function firstClock(text) {
  const match = /(\d{1,2})\s*[:：]\s*(\d{2})/u.exec(text)
  return match === null ? undefined : clockOf(match[1], match[2])
}

/** 关键词附近（前后若干字符）的第一个 HH:MM。 */
function clockNear(text, keywordSource) {
  const pattern = new RegExp(keywordSource, 'u')
  const match = pattern.exec(text)
  if (match === null) return undefined
  const from = Math.max(0, match.index - 14)
  const to = Math.min(text.length, match.index + match[0].length + 22)
  return firstClock(text.slice(from, to))
}

const ASCII_TOKEN = /^[a-z0-9]+$/iu
const REGEX_SPECIALS = /[.*+?^${}()|[\]\\]/gu

/**
 * 关键词是否命中：中文按子串，纯 ASCII 按"整词"。
 *
 * 只按子串匹配 ASCII 会造假命中：`control-ledger` 里的 `ledge` 含 `edge`，
 * `knowledge` 同理，`html` 含 `ml`。所以 ASCII 关键词要求两侧都不是字母；
 * 数字仍算边界，`800ml`、`64.8kg` 照旧命中。
 *
 * 一级（`lib/config.js` 的 categories）与二级（{@link SUBTYPES}）用同一把尺：
 * `lib/fold.js` 的 `classify` 也走这里，两处口径不会分叉。
 */
export function keywordHits(text, keyword) {
  if (!ASCII_TOKEN.test(keyword)) return text.includes(keyword)
  const pattern = new RegExp(`(?<![A-Za-z])${keyword.replace(REGEX_SPECIALS, '\\$&')}(?![A-Za-z])`, 'iu')
  return pattern.test(text)
}

/** 语境闸门：声明了 `context` 的细分，只有在语境词出现时才成立。 */
function inContext(text, subtype) {
  return !Array.isArray(subtype.context) || subtype.context.some(word => text.includes(word))
}

/**
 * 一个细分对这句话是否成立：先过语境闸门，再过假设疑问句排除。
 *
 * `notHypothetical` 的细分（`approved`）只在真实陈述时成立——「我如果偷偷释放了
 * 怎么办」是设想，不是一次放行，不能记成 approved。
 *
 * `strongKeywords`（正则）命中时**免语境闸门**：这些是语境自带的确定性表达，不靠
 * 周边词托底。`limit` 用它把「最多几次 / 最多几天 / 最多多少 / 最多一个月几次」
 * 这类带限定语的组合收回来——它们是正经的上限周期说法，不该因为整句缺一个释放
 * 语境词就掉进 general；而「挂你电话最多的那一类人」里的 `最多` 后面跟的是
 * `的那一类人`，不在强关键词里，仍不判 limit。
 */
function subtypeEligible(text, subtype) {
  if (subtype.notHypothetical === true && isHypotheticalQuestion(text)) return false
  if (strongKeywordHit(text, subtype)) return true
  return inContext(text, subtype)
}

/** 细分声明的强关键词（正则）是否命中。 */
function strongKeywordHit(text, subtype) {
  if (!Array.isArray(subtype.strongKeywords)) return false
  return subtype.strongKeywords.some(pattern => pattern.test(text))
}

/** 任意关键词命中即返回该关键词，用于把同义说法收成一个枚举值。 */
function pickKeyword(text, table) {
  for (const [value, keywords] of table) {
    for (const keyword of keywords) {
      if (keywordHits(text, keyword)) return value
    }
  }
  return undefined
}

/** 测量数值：优先带单位的，其次紧跟"体重/称"的数字。 */
function weightFields(text) {
  const fields = {}
  const unit = /(\d{2,3}(?:\.\d{1,2})?)\s*(?:kg|公斤|千克|kgs)/iu.exec(text)
  const afterWord = /(?:体重|称重|称了|称是|上秤|过秤|掉秤)[^\d]{0,6}(\d{2,3}(?:\.\d{1,2})?)/u.exec(text)
  const value = unit !== null ? Number(unit[1]) : afterWord !== null ? Number(afterWord[1]) : undefined
  set(fields, 'valueKg', value)

  const signed = /([-+]\s*\d{1,2}(?:\.\d{1,2})?)\s*(?:kg|公斤)/iu.exec(text)
  if (signed !== null) {
    set(fields, 'deltaKg', Number(signed[1].replace(/\s+/gu, '')))
  } else {
    // 变化量必须带"了"或带单位：否则"体重 64.8kg"里的"重"会被读成涨了 64.8。
    const down = /(?:掉了|减了|降了|轻了|掉|减|降|轻)\s*(\d{1,2}(?:\.\d{1,2})?)\s*(?:kg|公斤|斤)/iu.exec(text)
      ?? /(?:掉了|减了|降了|轻了)\s*(\d{1,2}(?:\.\d{1,2})?)/u.exec(text)
    const up = /(?:长了|升了|涨了|增了|重了)\s*(\d{1,2}(?:\.\d{1,2})?)\s*(?:kg|公斤|斤)?/u.exec(text)
      ?? /(?:长|升|涨|增)\s*(\d{1,2}(?:\.\d{1,2})?)\s*(?:kg|公斤|斤)/iu.exec(text)
    if (down !== null) set(fields, 'deltaKg', -Math.abs(Number(down[1])))
    else if (up !== null) set(fields, 'deltaKg', Math.abs(Number(up[1])))
  }

  const bmi = /(?:bmi)\s*[:：]?\s*(\d{1,2}(?:\.\d{1,2})?)/iu.exec(text)
  if (bmi !== null) set(fields, 'bmi', Number(bmi[1]))
  const measureTime = firstClock(text)
  if (measureTime !== undefined) set(fields, 'measureTime', measureTime)
  const phase = pickKeyword(text, [['morning', ['早上', '早晨', '清晨', '今早', '今晨', '空腹']], ['evening', ['晚上', '睡前', '傍晚', '今晚']]])
  set(fields, 'phase', phase)
  const targetKg = /(?:目标|达标线)\D{0,4}(\d{2,3}(?:\.\d{1,2})?)/u.exec(text)
  if (targetKg !== null) set(fields, 'targetKg', Number(targetKg[1]))
  return fields
}

/** 饮食：餐次、内容、份量、热量、饮水。 */
function dietFields(text) {
  const fields = {}
  const mealType = pickKeyword(text, [
    ['forbidden', ['违禁', '破戒', '偷吃', '禁食']],
    ['breakfast', ['早饭', '早餐', '早上吃', '早上喝', '早晨吃']],
    ['lunch', ['午饭', '午餐', '中午吃', '中午喝']],
    ['dinner', ['晚饭', '晚餐', '晚上吃', '晚上喝']],
    ['snack', ['加餐', '零食', '宵夜', '夜宵', '下午茶']],
    ['water', ['饮水', '喝水', '毫升', 'ml', '水杯', '保温杯']],
  ])
  set(fields, 'mealType', mealType)

  const items = /(?:吃了|喝了|吃的是|喝的是|吃的)([^，。；、\n]{1,24})/u.exec(text)
  if (items !== null) set(fields, 'items', items[1].trim())
  const amount = /(\d{1,3}(?:\.\d{1,2})?)\s*(ml|毫升|g|克|碗|杯|个|份|瓶|两)/iu.exec(text)
  if (amount !== null) {
    set(fields, 'amount', `${amount[1]}${amount[2]}`)
    if (/^(ml|毫升)$/iu.test(amount[2])) set(fields, 'waterMl', Number(amount[1]))
  }
  const ml = /(\d{2,4})\s*(?:ml|毫升)/iu.exec(text)
  if (ml !== null) set(fields, 'waterMl', Number(ml[1]))
  const calories = /(\d{2,5})\s*(?:kcal|千卡|大卡|卡路里)/iu.exec(text)
  if (calories !== null) set(fields, 'calories', Number(calories[1]))
  const time = firstClock(text)
  if (time !== undefined) set(fields, 'time', time)
  return fields
}

/** 工作：四个可量化指标 + 考勤 + 加班 + 通勤 + 会议。 */
function workFields(text) {
  const fields = {}
  set(fields, 'dials', firstNumber(text, [
    /(?:拨打量|拨打|拨了|外呼|呼出)\D{0,4}(\d{1,4})/u,
    /(\d{1,4})\s*(?:个)?(?:电话|呼)/u,
  ]))
  set(fields, 'connects', firstNumber(text, [
    /(?:接通|通了|接起)\D{0,4}(\d{1,4})/u,
  ]))
  set(fields, 'deals', firstNumber(text, [
    /(?:成交|签单|签了|开单|成单)\D{0,4}(\d{1,4})/u,
  ]))
  set(fields, 'ranking', firstNumber(text, [
    /排名\D{0,4}(\d{1,4})/u,
    /第\s*(\d{1,4}|[一二三四五六七八九十]{1,2})\s*名/u,
  ]))

  const attendance = pickKeyword(text, [
    ['clock-out', ['下班', '离岗', '打卡下班']],
    ['late', ['迟到', '晚了']],
    ['leave-early', ['早退', '提前走']],
    ['clock-in', ['上班', '到岗', '打卡', '考勤']],
  ])
  if (attendance !== undefined) {
    const shift = { kind: attendance }
    const time = firstClock(text)
    if (time !== undefined) shift.time = time
    fields.shift = shift
  }
  const overtime = /加班\D{0,4}(\d{1,2}(?:\.\d{1,2})?)\s*(?:个)?(?:小时|h)/iu.exec(text)
  if (overtime !== null) set(fields, 'overtimeHours', Number(overtime[1]))
  else if (text.includes('加班')) set(fields, 'overtime', true)
  set(fields, 'commute', pickKeyword(text, [['yes', ['通勤', '路上', '地铁', '公交', '骑车', '开车上班']]]))
  set(fields, 'meeting', pickKeyword(text, [['yes', ['开会', '会议', '例会', '面谈', '述职']]]))
  return fields
}

/** 作息：入睡/起床时刻、时长、质量。 */
function sleepFields(text) {
  const fields = {}
  const bedTime = clockNear(text, '入睡|睡下|躺下|上床|睡觉|睡了')
  set(fields, 'bedTime', bedTime)
  const wakeTime = clockNear(text, '起床|醒了|起来|起身|醒来')
  set(fields, 'wakeTime', wakeTime)

  const hours = firstNumber(text, [/(\d{1,2}(?:\.\d{1,2})?|[一二三四五六七八九十]{1,2})\s*(?:个)?(?:小时|钟头|h)/iu])
  const minutes = firstNumber(text, [/(\d{1,3})\s*分钟/u])
  let durationMin
  if (hours !== undefined) durationMin = Math.round(hours * 60)
  else if (minutes !== undefined) durationMin = Math.round(minutes)
  if (durationMin === undefined && bedTime !== undefined && wakeTime !== undefined) {
    const toMinutes = (clock) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3))
    const span = toMinutes(wakeTime) - toMinutes(bedTime)
    durationMin = span > 0 ? span : span + 24 * 60
  }
  set(fields, 'durationMin', durationMin)
  set(fields, 'quality', pickKeyword(text, [
    ['poor', ['没睡好', '翻来覆去', '失眠', '易醒', '睡不沉']],
    ['good', ['睡得好', '睡很沉', '质量好', '一觉到天亮', '睡得沉']],
  ]))
  return fields
}

/** 身体：症状、严重度、处置动作。 */
function bodyFields(text) {
  const fields = {}
  set(fields, 'symptom', pickKeyword(text, [
    ['injury', ['受伤', '扭了', '磕', '出血', '伤口', '擦伤']],
    ['dribble', ['滴沥', '漏尿', '余沥', '滴滴', '收不住']],
    ['illness', ['生病', '发烧', '感冒', '腹泻', '呕吐', '头晕', '发炎']],
    ['pain', ['剧痛', '疼痛', '疼', '痛', '绞痛']],
    ['discomfort', ['不适', '难受', '发闷', '酸胀', '发紧']],
    ['urine', ['排尿', '小便', '尿', '上厕所', '内急', '解手']],
    ['medication', ['吃药', '用药', '服药', '药片']],
    ['visit', ['就医', '看医生', '挂号', '医院', '急诊', '门诊']],
  ]))
  const severity = pickKeyword(text, [
    ['high', ['剧痛', '严重', '很疼', '厉害', '止不住', '大出血']],
    ['low', ['有点', '轻微', '稍微', '一点点']],
  ])
  set(fields, 'severity', severity ?? (fields.symptom === undefined ? undefined : 'medium'))
  set(fields, 'action', pickKeyword(text, [
    ['emergency', ['急诊', '立即就医', '马上去医院']],
    ['visit', ['就医', '看医生', '挂号', '医院']],
    ['medication', ['吃了药', '吃药', '用药', '服药']],
    ['ask', ['请示', '问一下', '等批复', '等你允许']],
    ['hold', ['忍', '憋', '再撑']],
  ]))
  return fields
}

/** 洁净：检查项与结果。 */
function cleanFields(text) {
  const fields = {}
  set(fields, 'item', pickKeyword(text, [
    ['brush', ['刷牙', '牙刷', '刷了牙']],
    ['tongue', ['舌苔', '舌头', '刮舌']],
    ['shower', ['洗澡', '冲澡', '淋浴', '洗了澡', '洗过澡']],
    ['odor', ['口臭', '异味', '口气']],
    ['shave', ['剃须', '刮胡', '剃了', '修剪', '体毛']],
    ['cleaning', ['清洁', '清洗', '便后', '擦了', '洗净']],
  ]))
  const failed = ['没刷', '没洗', '忘了', '漏了', '没做', '没清洁', '没剃'].some(word => text.includes(word))
  const passed = ['刷了', '刷牙', '洗了', '洗过', '做了', '完成', '清爽', '干净', '刷过'].some(word => text.includes(word))
  // 检查项出现了、也没有漏做标记，就按做到处理（"刷牙了"这种说法不必逐个列全）。
  const reported = fields.item !== undefined && /了/u.test(text)
  set(fields, 'result', failed ? 'fail' : passed || reported ? 'pass' : undefined)
  const time = firstClock(text)
  if (time !== undefined) set(fields, 'time', time)
  return fields
}

/** 释放：扣住天数、事件类型、裁决者、装置、张力、上限。 */
function releaseFields(text) {
  const fields = {}
  set(fields, 'holdDays', firstNumber(text, [
    /扣住\D{0,4}(\d{1,3}|[一二三四五六七八九十]{1,2})/u,
    /第\s*(\d{1,3}|[一二三四五六七八九十]{1,2})\s*天/u,
    /(\d{1,3}|[一二三四五六七八九十]{1,2})\s*天没(?:有)?(?:释放|给)/u,
  ]))
  // `edge` 要求释放语境：否则 `control-ledger`、`knowledge` 一类的词就能把一条
  // 与研究/代码有关的记录判成一次边缘事件。
  const edgeInContext = EDGE_CONTEXT.some(word => text.includes(word))
  // `approved` 只对真实放行成立：假设疑问句（「我如果偷偷释放了怎么办」）是设想，
  // 不是一次放行，既不判成 approved，也不记裁决者。
  const hypothetical = isHypotheticalQuestion(text)
  const eventType = pickKeyword(text, [
    ['involuntary', ['不受控', '自己流', '无意识']],
    ['dream', ['梦遗', '遗精']],
    ...(edgeInContext ? [['edged', ['edge', '边缘', '卡边', 'edging']]] : []),
    ...(hypothetical ? [] : [['approved', ['放行', '允许释放', '批准释放', '可以释放', '给释放', '释放了']]]),
    ['hold', ['扣住', '扣了', '继续扣', '憋着', '没给释放']],
  ])
  set(fields, 'eventType', eventType)
  if (!hypothetical) {
    set(fields, 'approvedBy', pickKeyword(text, [
      ['self', ['自行', '我自己', '偷偷', '没经允许']],
      ['dom', ['主导者', '主人', '你同意', '你批准', '你允许', '你给的']],
    ]))
  }
  if (['装置', '锁', '贞操', '笼子'].some(word => text.includes(word))) set(fields, 'device', true)
  set(fields, 'tension', pickKeyword(text, [
    ['high', ['张力很高', '张力高', '撑不住', '憋得难受', '涨得']],
    ['low', ['张力低', '没什么感觉', '没动静']],
  ]) ?? firstNumber(text, [/张力\s*(\d{1,2})(?:\s*\/\s*10)?/u]))
  set(fields, 'limitDays', firstNumber(text, [
    /上限\D{0,4}(\d{1,3})\s*天/u,
    /最多\D{0,4}(\d{1,3})\s*天/u,
  ]))
  return fields
}

/**
 * 余额类表达：`余额 -2`、`剩余 -3 分`。这里的符号是余额本身的正负，不是这笔新扣分，
 * 所以先单独抽余额，再在去掉余额表达的文本上找分值变化。
 */
const BALANCE_PATTERNS = [/余额\s*([-+]?\s*\d{1,5})/u, /剩(?:余)?\s*([-+]?\s*\d{1,5})\s*分/u]

/** 把余额表达从文本里挖掉，剩下的带符号数字才是这笔的新扣分或加分。 */
function maskBalance(text) {
  let rest = text
  for (const pattern of BALANCE_PATTERNS) {
    rest = rest.replace(new RegExp(pattern.source, 'gu'), ' ')
  }
  return rest
}

/** 违规：类型、坦白还是被查出、处理方式。 */
function violationFields(text) {
  const fields = {}
  set(fields, 'violationType', pickKeyword(text, [
    ['self', ['自行释放', '自己解决', '手淫', '打了飞机', '自己弄', '偷偷弄', '自己发泄']],
    ['conceal', ['隐瞒', '没说', '瞒着', '没报']],
    ['touch', ['摸了', '碰了', '揉了', '蹭了']],
    ['kegel', ['凯格尔', 'kegel', '提肛', '收缩练习']],
    ['shake', ['抖腿', '晃腿', '颠腿', '抖脚']],
    ['cross', ['跷二郎腿', '夹腿', '交叠', '压着']],
    ['bypass', ['旁路', '绕过', '变通', '钻空子']],
  ]))
  set(fields, 'confessVsCaught', pickKeyword(text, [
    ['confess', ['坦白', '主动报', '自首', '交代', '如实说']],
    ['caught', ['被查', '发现', '被看出', '瞒不住', '被问']],
    ['unknown', ['不知道算不算', '不确定']],
  ]))
  set(fields, 'handling', pickKeyword(text, [
    ['penalty', ['罚', '扣分', '延长', '收权', '加任务']],
    ['relief', ['减免', '减半', '缩短', '恢复']],
    ['recorded', ['记一笔', '记下', '入账']],
  ]))
  set(fields, 'times', firstNumber(text, [/(\d{1,3}|[一二三四五六七八九十]{1,2})\s*次/u]))
  // 违规消息里通常已经带着这笔账的分值，画像要能读到，所以一并抽出来。
  // 余额先抽、先挖掉：`罚完余额 -2 分` 里的 -2 是余额，不能再当成一笔新扣分记进 delta。
  set(fields, 'balance', firstNumber(text, BALANCE_PATTERNS))
  const rest = maskBalance(text)
  const penalty = /(?:扣|罚)\D{0,3}(\d{1,4})\s*分/u.exec(rest)
  const reward = /(?:加|奖励|奖)\D{0,3}(\d{1,4})\s*分/u.exec(rest)
  if (penalty !== null) set(fields, 'delta', -Math.abs(Number(penalty[1])))
  else if (reward !== null) set(fields, 'delta', Math.abs(Number(reward[1])))
  return fields
}

/** 奖惩：分值变化、余额、理由、期限。 */
function accountingFields(text) {
  const fields = {}
  // 余额优先单独抽：`表现分余额 -2 分` 只说明当前余额是 -2，不是又说了一笔 -2 的扣分。
  // 先把余额表达挖掉再找分值变化，同一句话才不会既记余额又记一笔扣分。
  set(fields, 'balance', firstNumber(text, BALANCE_PATTERNS))
  const rest = maskBalance(text)
  const penalty = /(?:扣|罚)\D{0,3}(\d{1,4})\s*分/u.exec(rest)
  const reward = /(?:加|奖励|奖)\D{0,3}(\d{1,4})\s*分/u.exec(rest)
  if (penalty !== null) set(fields, 'delta', -Math.abs(Number(penalty[1])))
  else if (reward !== null) set(fields, 'delta', Math.abs(Number(reward[1])))
  else {
    // 前面紧挨数字的符号是区间连接符（3-5 分），不是这笔的分值变化。
    const signed = /(?<!\d)([-+]\s*\d{1,4})\s*分/u.exec(rest)
    if (signed !== null) set(fields, 'delta', Number(signed[1].replace(/\s+/gu, '')))
  }
  const reason = /(?:因为|由于|理由是)([^，。；\n]{1,20})/u.exec(text)
  if (reason !== null) set(fields, 'reason', reason[1].trim())
  set(fields, 'expiry', firstNumber(text, [/(\d{1,3}|[一二三四五六七八九十]{1,2})\s*天(?:内|后|期限)/u, /(?:期限|有效期)\D{0,3}(\d{1,3}|[一二三四五六七八九十]{1,2})\s*天/u]))
  return fields
}

/** 其他：意图。 */
function otherFields(text) {
  const fields = {}
  set(fields, 'intent', pickKeyword(text, [
    ['meta', ['规则', '口径', '设定', '框架', '版本', '方法']],
    ['plan', ['计划', '打算', '准备', '明天想', '接下来']],
    ['question', ['怎么', '如何', '能不能', '可不可以', '？', '?']],
    ['feedback', ['反馈', '感觉', '觉得', '建议', '意见']],
  ]))
  return fields
}

/** 每个主分类的结构化抽数器。 */
const EXTRACTORS = {
  weight: weightFields,
  diet: dietFields,
  work: workFields,
  sleep: sleepFields,
  body: bodyFields,
  clean: cleanFields,
  release: releaseFields,
  violation: violationFields,
  accounting: accountingFields,
  other: otherFields,
}

/** 声明表按分类 id 建索引，供 O(1) 查细分。 */
const BY_CATEGORY = new Map(SUBTYPES.map(entry => [entry.id, entry]))

/**
 * 在主分类内部选细分。
 *
 * @param {string} category - 已判定的主分类 id。
 * @param {string} text - 原文。
 * @returns {string} 细分 id；未知分类返回 {@link FALLBACK_SUBTYPE}。
 */
export function subtypeOf(category, text) {
  const entry = BY_CATEGORY.get(category)
  if (entry === undefined) return FALLBACK_SUBTYPE
  let winner = entry.fallback
  let best = 0
  for (const subtype of entry.subtypes) {
    let hits = 0
    for (const keyword of subtype.keywords) {
      if (keywordHits(text, keyword)) hits += 1
    }
    // 强关键词命中既加分，也免语境闸门（见 subtypeEligible）。
    const strongHit = strongKeywordHit(text, subtype)
    if (strongHit) hits += 1
    if (hits === 0 || !subtypeEligible(text, subtype)) continue
    // 严格大于：并列时保留先声明的细分。
    if (hits > best) {
      winner = subtype.id
      best = hits
    }
  }
  return winner
}

/** 细分显示名。 */
export function subtypeLabel(category, subtype) {
  const entry = BY_CATEGORY.get(category)
  if (entry === undefined) return subtype
  const found = entry.subtypes.find(item => item.id === subtype)
  return found === undefined ? subtype : found.label
}

/** 该分类声明的细分 id 列表（供测试与文档）。 */
export function subtypesOf(category) {
  const entry = BY_CATEGORY.get(category)
  return entry === undefined ? [FALLBACK_SUBTYPE] : entry.subtypes.map(item => item.id)
}

/** 抽出该分类的结构化字段，抽不到就是空对象。 */
export function fieldsOf(category, text) {
  const extract = EXTRACTORS[category]
  if (extract === undefined) return {}
  return extract(text)
}

/**
 * 只在主分类落到 other（一个字都没命中）时，用二级关键词在十个分类里重新投票。
 *
 * 主分类命中时不动它：配置里的关键词是用户显式选的口径，二级表只是细化。
 *
 * @param {string} text - 原文。
 * @returns {string|null} 命中最多二级关键词的分类 id，都没有则 null。
 */
export function categoryFromSubtypes(text) {
  let winner = null
  let best = 0
  for (const entry of SUBTYPES) {
    if (entry.id === 'other') continue
    let hits = 0
    for (const subtype of entry.subtypes) {
      if (!subtypeEligible(text, subtype)) continue
      for (const keyword of subtype.keywords) {
        if (keywordHits(text, keyword)) hits += 1
      }
      if (strongKeywordHit(text, subtype)) hits += 1
    }
    if (hits > best) {
      winner = entry.id
      best = hits
    }
  }
  return winner
}

/** 这一档里有没有任何细分的关键词命中（含语境闸门、强关键词）。 */
function entryHit(text, entry) {
  for (const subtype of entry.subtypes) {
    if (!subtypeEligible(text, subtype)) continue
    if (strongKeywordHit(text, subtype)) return true
    for (const keyword of subtype.keywords) {
      if (keywordHits(text, keyword)) return true
    }
  }
  return false
}

/**
 * 这句话还点到、但当轮没赢的那些档，形如 `sleep:late`。
 *
 * 一条消息只落一个分类，可一句话里常常塞着好几档的事：11-30 08:20 那条把「昨晚凌晨
 * 将近 1 点才睡着」的熬夜自白、昨日两餐、今天起床和早饭挤成一句，主分类只能选一格，
 * 落选的那几档就整条丢掉了——自白没有任何记录接住（见
 * 需求）。
 *
 * 这里不重新判定、不改记录的分类，只把落选档的**候选线索**交出来（`fields.also`）：
 * 「这句话还说了别的」，不是「这句话是别的」。定性、记账、裁不裁决都归用户。
 *
 * `other` 不参选：那一档的细分说的是这句话本身的性质（计划、提问、规则讨论），不是
 * 另一个域的事实，参选只会让每句提问都挂一条线索。档内选哪个细分用 {@link subtypeOf}，
 * 与正式归类同一把尺（含语境闸门），所以 08:26「好想那个那个」仍然不会被念成 release。
 *
 * @param {string} text - 原文。
 * @param {string} exclude - 已经是主分类的那个 id。
 * @returns {string[]} `category:subtype`，按 {@link SUBTYPES} 声明顺序；一个都没有就是空数组。
 */
export function alsoMentions(text, exclude) {
  const mentions = []
  for (const entry of SUBTYPES) {
    if (entry.id === 'other' || entry.id === exclude) continue
    if (!entryHit(text, entry)) continue
    mentions.push(`${entry.id}:${subtypeOf(entry.id, text)}`)
  }
  return mentions
}

/**
 * 这句话是谁说的。
 *
 * 规则写死：出现"它/他/体重/释放/扣住/违规…"等指代就是 sub；没有指代、
 * 但出现"我决定/我要求/加罚…"这类裁决词就是 dom；两样都不沾是 unknown。
 *
 * @param {string} text - 原文。
 * @returns {'sub'|'dom'|'unknown'} about 取值。
 */
export function aboutOf(text) {
  if (SUB_MARKERS.some(marker => text.includes(marker))) return 'sub'
  if (DOM_MARKERS.some(marker => text.includes(marker))) return 'dom'
  return 'unknown'
}

/**
 * 一条文本的完整归类结果。
 *
 * @param {string} text - 原文（已折叠空白）。
 * @param {{category: string}} classified - 主分类判定结果。
 * @returns {{category: string, subtype: string, about: string, fields: object}} 归类。
 */
export function describe(classified, text) {
  const category = classified.category
  return {
    category,
    subtype: subtypeOf(category, text),
    about: aboutOf(text),
    fields: fieldsOf(category, text),
  }
}
