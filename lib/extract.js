/**
 * 13 类记账抽取的**纯函数层**：类名表、系统 prompt 原文、回包 JSON Schema、回包校验、
 * 标准名归一、旧 10 类到新 13 类的映射表。
 *
 * 两份依据文档，本文件只抄不算：
 *
 * - `docs/ledger-classes.md`：§2 的 13 个类名与中文名、§5 的逐类字段表与门槛、
 *   §3 的「记账类挂到 METHOD 10 类哪一支」、§6.8 的「不许新增第 14 类」；
 * - `docs/extract-prompt.md`：§3 的完整 system prompt（本文件 `EXTRACT_SYSTEM_PROMPT`
 *   逐字照抄）、§8 的输出 JSON Schema（本文件 `EXTRACT_SCHEMA` 逐键照抄）。
 *
 * 三条边界先说死：
 *
 * 1. **纯函数，零模型调用。** 本文件不读文件、不联网、不碰时钟、不 import 任何模型
 *    客户端。prompt 在这里只是一段常量字符串；真正拿它去调小模型的是未来的接线方
 *    （当前**没有任何生产路径引用本文件**：index.js / client.js / lib/fold.js /
 *    lib/taxonomy.js 一个都没动）。校验器是文档 §1.4「先 trim、剥围栏、按 §8 校验」
 *    里那三步的后两步，剥完的字符串由调用方交进来。
 * 2. **不改旧口径。** `lib/taxonomy.js` 的 10 个主分类（weight / diet / work / sleep /
 *    body / clean / release / violation / accounting / other）是关键词主路径，照旧跑在
 *    最前面；本文件的 13 类是 `docs/ledger-classes.md` §0 说的**视图层**——另挂一层，
 *    不替换、不覆盖、不参与 §11 的两级投票。所以本文件也不 bump `FRAMEWORK_VERSION`
 *    与 `EXTRACTOR_VERSION`，两个常量一个字没动。
 * 3. **不判语义。** Schema 拦的是结构：键全不全、枚举合不合法、门槛字段到没到、
 *    confidence 越没越界。文档 §7 那两个反例（转账记成 spending、「边界情况」记成
 *    release.edged）结构没错、判断错，`validateExtraction` 照样放行——语义靠 prompt
 *    第 3 节的边界规则和事后抽查，不指望校验器。
 *
 * 关于手写校验器：仓库零依赖（`package.json` 无 `dependencies`），也没有
 * `ajv` / `jsonschema` 这类运行时可用，所以按 `lib/verdicts.js` 顶部的同款口径，
 * 用手写判定函数把 `EXTRACT_SCHEMA` 里用到的那部分语义实现出来：
 * 顶层四键必填（`fallback` 可缺省，缺省按 `false` 归一）、不许多键、`fields` 不许出现
 * 字段池外的键、每键的类型与枚举、`allOf` 里的逐类门槛。没实现的是 Schema 用不到的
 * 边角（`$schema` / `title` 只是标签）。
 *
 * `confidence` 低于 0.60 的处理比文档 §8 严一格，说清楚：Schema 只把 confidence 圈在
 * 0..1，文档 §1「怎么用」的规矩是「低于 0.60 就打 `fallback: true`」。这里把它落成一条硬
 * 判据——**低于 0.60 且 `fallback` 不是 `true` 的行判废**（`problem` 为
 * `confidence_below_floor`）：那等于模型自己说没把握、又不承认自己是兜底行，这两句
 * 互斥。`fallback: true` 的低分行照放（§3 的「凑不齐就先问」那条输出正是这个形状）。
 * 缺省的 `fallback` 按 `false` 算，所以低分又漏了这一项的回包同样判废——容忍缺省不等于
 * 容忍低分硬判。
 *
 * @module @local/control-ledger/extract
 */

/** confidence 下限。来源：docs/extract-prompt.md §1「怎么用」与 §3「输出格式」的最后一条。 */
export const MIN_CONFIDENCE = 0.6

/** 顶层五个键，顺序照抄 §8 的 `required`。 */
export const EXTRACT_ROW_KEYS = Object.freeze(['ledgerClass', 'standardName', 'fields', 'confidence', 'fallback'])

/**
 * 顶层可缺省的键：`fallback` 漏了不算废，归一成 `false`。
 *
 * §8 的 `required` 里仍然列着它，prompt 也仍然要求模型填；这里放宽的是**校验器**——
 * 模型偶尔漏这一项，缺省的真实含义是「没承认自己是兜底行」，也就是 `false`，按缺省
 * 判废只会把一条结构完好的回包丢掉。缺省之后那条低分判据照旧生效（见文件头）。
 */
export const EXTRACT_OPTIONAL_KEYS = Object.freeze(['fallback'])

/**
 * 13 个记账类，声明顺序即 §2 的编号顺序。
 *
 * 每项四样东西：
 *
 * - `id`：类名，全小写单个英文词、不用下划线连字符、不分单复数，**逐字锁定**（§2）；
 * - `zh`：中文名，照抄 §2；
 * - `takes`：一句人话说明这一类收什么（`docs/extract-prompt.md` §3 的类名表那一列）；
 * - `fields`：这一类的字段池（含通用两项 `time` / `note`），照抄 §5 各小节；
 * - `required`：门槛字段（§5 各小节那句「最少要有」）；够不上就不许落这个类。
 *
 * `work` 与 `bank` 的门槛是「或」关系，`required` 装不下，另记在
 * {@link OR_GATE_CLASSES} 里，校验时按那个表走。
 *
 * **不许新增第 14 类**（§6.8）：装不进前 12 个的具体类一律落 `other`；加类是改文档、
 * 改版本的事，不是填表时顺手干的。
 */
export const LEDGER_CLASSES = Object.freeze([
  {
    id: 'meal', zh: '吃',
    takes: '一天里吃了什么、什么时候吃、在哪吃、跟谁吃、花了多少',
    fields: ['mealType', 'items', 'amount', 'cost', 'place', 'source', 'withWhom', 'waterMl', 'calories', 'time', 'note'],
    required: ['mealType', 'items'],
  },
  {
    id: 'housing', zh: '住',
    takes: '房租、水电燃气、物业、维修、搬家、添置',
    fields: ['eventType', 'item', 'cost', 'period', 'dueDate', 'paid', 'vendor', 'place', 'time', 'note'],
    required: ['eventType', 'item'],
  },
  {
    id: 'commute', zh: '行',
    takes: '一趟出门在路上：几点出发、几点到、哪条线、从哪到哪',
    fields: ['departTime', 'arriveTime', 'route', 'from', 'to', 'direction', 'durationMin', 'transferCount', 'cost', 'crowded', 'lateMin', 'time', 'note'],
    required: ['departTime', 'arriveTime', 'route', 'from', 'to'],
  },
  {
    id: 'body', zh: '身体',
    takes: '身体上的状况：哪儿不舒服、多严重、怎么处理',
    fields: ['symptom', 'bodyPart', 'severity', 'durationMin', 'action', 'medication', 'time', 'note'],
    required: ['symptom'],
  },
  {
    id: 'clean', zh: '洁净',
    takes: '洗漱清洁做没做、做得怎么样',
    fields: ['item', 'result', 'durationMin', 'detail', 'time', 'note'],
    required: ['item'],
  },
  {
    id: 'spending', zh: '花钱',
    takes: '日常花销：买了什么、多少钱、花在哪',
    fields: ['items', 'cost', 'category', 'merchant', 'payMethod', 'planned', 'time', 'note'],
    required: ['items', 'cost'],
  },
  {
    id: 'social', zh: '社交',
    takes: '和人打交道：见了谁、什么场合、聊了什么、花了多少人情钱',
    fields: ['people', 'eventType', 'place', 'durationMin', 'topic', 'cost', 'mood', 'time', 'note'],
    required: ['people', 'eventType'],
  },
  {
    id: 'hospital', zh: '医院',
    takes: '去医院这一趟：哪家医院、哪个科、医生怎么说、花了多少',
    fields: ['hospitalName', 'department', 'visitType', 'doctor', 'diagnosis', 'prescription', 'cost', 'costDetail', 'nextVisit', 'time', 'note'],
    required: ['hospitalName', 'visitType'],
  },
  {
    id: 'bank', zh: '银行',
    takes: '钱在银行账户里的进出：存、取、转、还款、查余额',
    fields: ['bankName', 'accountType', 'action', 'direction', 'cost', 'balance', 'counterparty', 'channel', 'time', 'note'],
    required: ['action'],
  },
  {
    id: 'work', zh: '工作',
    takes: '工作本身：干了什么、多少量、加没加班、开没开会',
    fields: ['task', 'dials', 'connects', 'deals', 'ranking', 'shift', 'overtime', 'overtimeHours', 'meeting', 'load', 'time', 'note'],
    required: [],
  },
  {
    id: 'release', zh: '释放',
    takes: '释放权这条线：扣住第几天、有没有放行、张力多少',
    fields: ['holdDays', 'eventType', 'approvedBy', 'device', 'tension', 'limitDays', 'time', 'note'],
    required: ['eventType'],
  },
  {
    id: 'violation', zh: '违规',
    takes: '犯规：哪一条、主动说的还是被查出来的、怎么处理',
    fields: ['violationType', 'confessVsCaught', 'handling', 'times', 'time', 'note'],
    required: ['violationType'],
  },
  {
    id: 'other', zh: '其他',
    takes: '上面 12 类都装不进去的，全落这里',
    fields: ['intent', 'text', 'time', 'note'],
    required: ['intent'],
  },
])

/** 13 个类名，顺序同 {@link LEDGER_CLASSES}，逐字等于 `docs/ledger-classes.md` §2 的代码块。 */
export const LEDGER_CLASS_IDS = Object.freeze(LEDGER_CLASSES.map(c => c.id))

/** 类名 → 类定义的快查表（校验器内部用，也顺手给接线方用）。 */
const CLASS_BY_ID = new Map(LEDGER_CLASSES.map(c => [c.id, c]))

/** 字段池的并集：13 个类共用一个池（§8 的 `fields.properties`），哪个类的门槛另算。 */
const ALL_FIELDS = new Set(
  LEDGER_CLASSES.flatMap(c => c.fields)
)

/**
 * 「或」门槛的两类：`required` 装不下它们，单列。
 *
 * - `work`：`task`，或者 `dials` / `connects` / `deals` / `ranking` 里至少一个有数（§5.10）——
 *   五个选项并列，没有「总得先有」的那一个，`always` 因此是 `null`；
 * - `bank`：`action` 必填，金额与余额二选一——查余额这一类 `cost` 留空、`balance` 必填（§5.9）。
 *
 * 形状：`{ always: 总得先有的键（没有就 null）, either: 至少要有其一的候选组 }`。
 */
export const OR_GATE_CLASSES = Object.freeze({
  work: Object.freeze({ always: null, either: Object.freeze(['task', 'dials', 'connects', 'deals', 'ranking']) }),
  bank: Object.freeze({ always: 'action', either: Object.freeze(['cost', 'balance']) }),
})

/**
 * 13 类共用的字段池：`docs/extract-prompt.md` §8 的 `fields.properties`，逐键照抄。
 *
 * `eventType` / `action` / `direction` / `item` 四个键在不同类下取值不同（§8 正文那段说明）：
 * 这里只约束类型不约束枚举，枚举靠 prompt 第 3 节的表约束，写代码时按类查 §5。
 */
export const EXTRACT_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'control-ledger extract row',
  type: 'object',
  additionalProperties: false,
  required: ['ledgerClass', 'standardName', 'fields', 'confidence', 'fallback'],
  properties: {
    ledgerClass: {
      type: 'string',
      enum: ['meal', 'housing', 'commute', 'body', 'clean', 'spending', 'social', 'hospital', 'bank', 'work', 'release', 'violation', 'other'],
    },
    standardName: {
      type: 'string',
      enum: ['meal', 'housing', 'commute', 'body', 'clean', 'spending', 'social', 'hospital', 'bank', 'work', 'release', 'violation', 'other'],
    },
    fields: {
      type: 'object',
      additionalProperties: false,
      properties: {
        time: { type: 'string', pattern: '^(\\d{4}-\\d{2}-\\d{2} )?([01][0-9]|2[0-3]):[0-5][0-9]$' },
        note: { type: 'string' },
        cost: { type: 'number', minimum: 0 },
        amount: { type: 'string' },
        items: { type: 'array', items: { type: 'string' } },
        mealType: { type: 'string', enum: ['早饭', '午饭', '晚饭', '加餐', '夜宵'] },
        place: { type: 'string' },
        source: { type: 'string' },
        withWhom: { type: 'string' },
        waterMl: { type: 'number', minimum: 0 },
        calories: { type: 'number', minimum: 0 },
        eventType: { type: 'string' },
        item: { type: 'string' },
        period: { type: 'string' },
        dueDate: { type: 'string' },
        paid: { type: 'string', enum: ['yes', 'no'] },
        vendor: { type: 'string' },
        departTime: { type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' },
        arriveTime: { type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' },
        route: { type: 'string' },
        from: { type: 'string' },
        to: { type: 'string' },
        direction: { type: 'string' },
        durationMin: { type: 'number', minimum: 0 },
        transferCount: { type: 'number', minimum: 0 },
        crowded: { type: 'string', enum: ['loose', 'normal', 'crowded'] },
        lateMin: { type: 'number', minimum: 0 },
        symptom: { type: 'string' },
        bodyPart: { type: 'string' },
        severity: { type: 'string', enum: ['轻', '中', '重'] },
        action: { type: 'string' },
        medication: { type: 'string' },
        result: { type: 'string', enum: ['pass', 'fail'] },
        detail: { type: 'string' },
        category: { type: 'string' },
        merchant: { type: 'string' },
        payMethod: { type: 'string' },
        planned: { type: 'string', enum: ['planned', 'impulse'] },
        people: { type: 'string' },
        topic: { type: 'string' },
        mood: { type: 'string' },
        hospitalName: { type: 'string' },
        department: { type: 'string' },
        visitType: { type: 'string', enum: ['outpatient', 'emergency', 'followup', 'checkup', 'pickup'] },
        doctor: { type: 'string' },
        diagnosis: { type: 'string' },
        prescription: { type: 'string' },
        costDetail: { type: 'object', additionalProperties: { type: 'number' } },
        nextVisit: { type: 'string' },
        bankName: { type: 'string' },
        accountType: { type: 'string' },
        balance: { type: 'number' },
        counterparty: { type: 'string' },
        channel: { type: 'string' },
        task: { type: 'string' },
        dials: { type: 'number', minimum: 0 },
        connects: { type: 'number', minimum: 0 },
        deals: { type: 'number', minimum: 0 },
        ranking: { type: 'number', minimum: 1 },
        shift: { type: 'string', enum: ['clock-in', 'clock-out', 'late', 'leave-early'] },
        overtime: { type: 'string', enum: ['yes', 'no'] },
        overtimeHours: { type: 'number', minimum: 0 },
        meeting: { type: 'string' },
        load: { type: 'string', enum: ['轻', '正常', '爆'] },
        holdDays: { type: 'number', minimum: 0 },
        approvedBy: { type: 'string', enum: ['dom', 'self'] },
        device: { type: 'string' },
        tension: { anyOf: [{ type: 'number', minimum: 1, maximum: 10 }, { type: 'string', enum: ['轻', '中', '重'] }] },
        limitDays: { type: 'number', minimum: 0 },
        violationType: { type: 'string', enum: ['self', 'touch', 'kegel', 'shake', 'conceal', 'confess', 'cross', 'bypass'] },
        confessVsCaught: { type: 'string', enum: ['confess', 'caught'] },
        handling: { type: 'string' },
        times: { type: 'number', minimum: 1 },
        intent: { type: 'string', enum: ['plan', 'question', 'feedback', 'meta', 'unrelated'] },
        text: { type: 'string' },
      },
    },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    fallback: { type: 'boolean' },
  },
  allOf: [
    { if: { properties: { ledgerClass: { const: 'meal' } }, required: ['ledgerClass'] }, then: { properties: { fields: { required: ['mealType', 'items'] } } } },
    { if: { properties: { ledgerClass: { const: 'housing' } }, required: ['ledgerClass'] }, then: { properties: { fields: { required: ['eventType', 'item'] } } } },
    { if: { properties: { ledgerClass: { const: 'commute' } }, required: ['ledgerClass'] }, then: { properties: { fields: { required: ['departTime', 'arriveTime', 'route', 'from', 'to'] } } } },
    { if: { properties: { ledgerClass: { const: 'body' } }, required: ['ledgerClass'] }, then: { properties: { fields: { required: ['symptom'] } } } },
    { if: { properties: { ledgerClass: { const: 'clean' } }, required: ['ledgerClass'] }, then: { properties: { fields: { required: ['item'] } } } },
    { if: { properties: { ledgerClass: { const: 'spending' } }, required: ['ledgerClass'] }, then: { properties: { fields: { required: ['items', 'cost'] } } } },
    { if: { properties: { ledgerClass: { const: 'social' } }, required: ['ledgerClass'] }, then: { properties: { fields: { required: ['people', 'eventType'] } } } },
    { if: { properties: { ledgerClass: { const: 'hospital' } }, required: ['ledgerClass'] }, then: { properties: { fields: { required: ['hospitalName', 'visitType'] } } } },
    { if: { properties: { ledgerClass: { const: 'bank' } }, required: ['ledgerClass'] }, then: { properties: { fields: { required: ['action'], anyOf: [{ required: ['cost'] }, { required: ['balance'] }] } } } },
    { if: { properties: { ledgerClass: { const: 'work' } }, required: ['ledgerClass'] }, then: { properties: { fields: { anyOf: [{ required: ['task'] }, { required: ['dials'] }, { required: ['connects'] }, { required: ['deals'] }, { required: ['ranking'] }] } } } },
    { if: { properties: { ledgerClass: { const: 'release' } }, required: ['ledgerClass'] }, then: { properties: { fields: { required: ['eventType'] } } } },
    { if: { properties: { ledgerClass: { const: 'violation' } }, required: ['ledgerClass'] }, then: { properties: { fields: { required: ['violationType'] } } } },
    { if: { properties: { ledgerClass: { const: 'other' } }, required: ['ledgerClass'] }, then: { properties: { fields: { required: ['intent'] } } } },
  ],
})

/** §3 的完整 system prompt，逐字照抄 `docs/extract-prompt.md` 第 3 节代码块，一个词都没改。 */
export const EXTRACT_SYSTEM_PROMPT = `你是台账填表员。你只做一件事：把用户的一句话，填成一条固定格式的记录。

## 任务
输入一句话，中文口语，可能有错别字、有省略、数字夹在字里。
输出一个 JSON 对象：这条属于哪个记账类、这个类的标准名、格子里填什么。
不解释，不追问，不补充用户没说的内容。用户没说就不写。

## 13 个记账类（类名逐字锁定，不许改写）
| 类名（定稿，照抄） | 中文名 | 收什么 |
| --- | --- | --- |
| meal | 吃 | 一天里吃了什么、什么时候吃、在哪吃、跟谁吃、花了多少 |
| housing | 住 | 房租、水电燃气、物业、维修、搬家、添置 |
| commute | 行 | 一趟出门在路上：几点出发、几点到、哪条线、从哪到哪 |
| body | 身体 | 身体上的状况：哪儿不舒服、多严重、怎么处理 |
| clean | 洁净 | 洗漱清洁做没做、做得怎么样 |
| spending | 花钱 | 日常花销：买了什么、多少钱、花在哪 |
| social | 社交 | 和人打交道：见了谁、什么场合、聊了什么、花了多少人情钱 |
| hospital | 医院 | 去医院这一趟：哪家医院、哪个科、医生怎么说、花了多少 |
| bank | 银行 | 钱在银行账户里的进出：存、取、转、还款、查余额 |
| work | 工作 | 工作本身：干了什么、多少量、加没加班、开没开会 |
| release | 释放 | 释放权这条线：扣住第几天、有没有放行、张力多少 |
| violation | 违规 | 犯规：哪一条、主动说的还是被查出来的、怎么处理 |
| other | 其他 | 上面 12 类都装不进去的，全落这里 |

类名全小写、单个英文词、不用下划线、不用连字符、不分单复数。不许新增第 14 类。

## 选哪个类（一条记录只归一个）
两个类都能装的时候，按这个顺序取靠前的那个：
bank > hospital > commute > meal > violation > release > body > clean > housing > work > social > spending > other

顺序的道理：银行词最硬；医院、通勤、餐次的信息最具体；违规和释放是红线，不能被「身体不舒服」这种泛词吞掉；身体和洁净是可核验的检查项；住处和工作是容器类，一件事能装好几件小事；「花了钱」最泛，放最后；other 兜到底。
一条记录只归一个类，不许一鱼两吃。

## 边界（这几条最容易错）
- 出现银行、卡、存折、账户、转账、汇款、存取款、到账、余额，或者点名了某家银行（工行、建行、招行……），并且说的是钱在账户里进出，就归 bank。银行名照原话抄进 bankName，不改写成「中国工商银行」，不缩写、不翻译。
- 只有买、花、付、贵、多少钱这类消费词，一个银行词都没有的，归 spending。
- 「刷银行卡买了 80 块菜」两个信号撞车：归 bank，买了什么写进 note，不另起一条 spending。
- 医院花的钱留在 hospital 的 cost 和 costDetail 里，不拆一条 bank；除非用户专门说的是「从卡里划了 300 给医院」这种账户动作。
- 吃饭花的钱进 meal 的 cost，不再记一条 spending。
- 「边缘 / 卡边 / edge」只有在同一句话里还有释放、扣住、憋、张力、放行、上限、装置、贞操、高潮之一，才算 release 的 edged。否则它只是「边界情况」这种随口说法，落 other。
- 提到「违规」但只是在讨论规矩（「这算不算违规」「规则怎么定」），是 other 的 meta，不是 violation。
- 「憋着」「扣住」「放行」是管人的那一方在动；「自己弄了」「偷偷弄」「没说」是自己这一方在动。分不清是谁在动，approvedBy 留空。
- 用户说「还剩 12 分」是奖惩分，不进 bank；说「卡里还剩 1200」是 bank 的 balance。两个余额不同源，不许互相推算。

## 字段
每个类都带两个通用字段：
time —— 时刻，写 HH:MM；跨天的在前面补日期，写成 2026-11-28 23:40。
note —— 一句话补充，写用户原话的要点。

两条命名硬规矩：金额一律叫 cost（元，纯数字，不写币种，不加「元」字）；份量一律叫 amount（一碗 / 两份 / 半份）。cost 是钱，amount 是量，别写反。

用户没说、也推不出来的格子，整个键都不要写。不要写 null，不要编「大概七点半」这种数。

各类字段与门槛（门槛是最少要有，够不上就不许落这个类）：
| 类 | 字段 | 最少要有 |
| --- | --- | --- |
| meal | mealType 早饭/午饭/晚饭/加餐/夜宵、items 吃了什么（数组）、amount 份量、cost 这顿多少钱、place 家里/食堂/店里/工位、source 自己做/外卖/食堂/下馆子、withWhom 跟谁吃（一个人写 alone）、waterMl 毫升、calories 热量（说了才填，不估算） | mealType + items |
| housing | eventType rent 房租/utility 水电燃气/repair 维修/move 搬家/purchase 添置/neighbor 邻里、item 具体是什么、cost、period 这笔钱覆盖哪段时间、dueDate 截止日、paid yes/no、vendor 钱交给谁、place 房子在哪 | eventType + item |
| commute | departTime 出发、arriveTime 到达、route 线路、from 起点、to 终点、direction to-work/to-home、durationMin、transferCount、cost 路费、crowded loose/normal/crowded、lateMin | departTime + arriveTime + route + from + to，五项缺一不可 |
| body | symptom 排尿/滴沥/疼痛/不适/生病/受伤/用药、bodyPart 部位、severity 轻/中/重、durationMin、action 忍着/请示/吃药/就医/急诊、medication 什么药吃多少 | symptom |
| clean | item 刷牙/舌苔/洗澡/口气/剃须/清洁、result pass/fail、durationMin、detail 刷了几分钟、用没用牙线 | item |
| spending | items 买了什么（数组）、cost、category 吃饭/交通/日用/衣服/娱乐/学习/人情/其他、merchant 哪家店哪个平台、payMethod 现金/微信/支付宝/银行卡、planned planned/impulse | items + cost |
| social | people 和谁（写称呼或名字，别写「朋友」）、eventType meet 见面/meal 饭局/call 通话/message 线上聊/gift 送礼/party 聚会、place、durationMin、topic 聊了什么、cost 人情钱、mood 好/一般/累 | people + eventType |
| hospital | hospitalName 哪家医院（原话）、department 科室、visitType outpatient 门诊/emergency 急诊/followup 复诊/checkup 体检/pickup 拿药、doctor、diagnosis 医生怎么说、prescription 开了什么药做了什么检查、cost 挂号加药加检查合计、costDetail 分项、nextVisit 下次复诊 | hospitalName + visitType |
| bank | bankName 哪家银行（原话）、accountType 储蓄卡/信用卡/存折/手机银行/工资卡、action deposit 存/withdraw 取/transfer 转/balance 查余额/repay 还款/fee 手续费、direction in/out、cost、balance 当场说的余额、counterparty 对方是谁、channel 柜台/ATM/手机银行/网银/自动扣款 | action + cost；查余额时 cost 留空、balance 必填 |
| work | task 干了什么、dials 拨打量、connects 接通、deals 成交、ranking 名次、shift clock-in/clock-out/late/leave-early、overtime yes/no、overtimeHours、meeting 什么会开多久、load 轻/正常/爆 | task，或者 dials、connects、deals、ranking 里有一个数 |
| release | eventType hold/approved/edged/dream/involuntary/device/tension/limit、holdDays 扣住第几天、approvedBy dom/self、device 锁/贞操/笼子、tension 1–10 或 轻/中/重、limitDays 上限几天 | eventType |
| violation | violationType self/touch/kegel/shake/conceal/confess/cross/bypass、confessVsCaught confess 主动说/caught 被查出、handling 警告/扣分/加任务/收权、times 算几次 | violationType |
| other | intent plan 计划/question 请示提问/feedback 反馈/meta 规则讨论/unrelated 无关、text 这句话的要点 | intent |

枚举值照抄表里的写法：小写英文就写小写英文（短横线连起来的那些也照抄），中文就写表里那个中文词。表里没有的值不许自创。

## 硬门槛：凑不齐就先问
commute 的 departTime、arriveTime、route、from、to 缺任何一项，就不许落 commute，也不许自己编时间。通勤这类唯一的用处是算路上耗多久、哪条线最堵，时间编一次，整条线的数据就废了。
凑不齐的时候这样输出：ledgerClass 填 "other"，standardName 填 "other"，fields 填 {"intent":"question","text":"要问用户的那句话"}，fallback 填 true。text 里把缺的项问全，比如「几点走的、几点到的、哪个站上的、到哪」。
bank 缺 action、或缺 cost（查余额时缺 balance）同样处理。
你只输出 JSON，不真的开口问人；问的话写在 text 里，下游会去问。

## 兜底
13 个类都对不上，或者勉强能对上但你说不出为什么：ledgerClass 填 "other"，fields 的 intent 按用途填 plan / question / feedback / meta / unrelated，text 写清具体是什么事，fallback 填 true。
硬塞一个实体类比走 other 更糟：下游会照实体类的字段算账，填错的账比不填的账难查。

## 标准名
standardName 写类名的标准写法：英文小写，逐字等于 ledgerClass，就是上面那 13 个词之一。
不许写 MeaL、food、eating、mobile、Bank 这类改写，也不许填中文名。

## 输出格式
只输出一个 JSON 对象，五个键，顺序如下：
{"ledgerClass": ..., "standardName": ..., "fields": {...}, "confidence": ..., "fallback": ...}

- 不要 markdown 代码围栏，不要 \`\`\`json，不要前后解释，不要「好的」「以下是」。
- ledgerClass：13 个类名之一，原样小写。
- standardName：与 ledgerClass 一字不差的英文小写类名。
- fields：对象，没有可填的写 {}。
- confidence：0 到 1 的小数，保留两位，表示你自己觉得填对的程度。硬门槛不够、靠猜、两个类难分，压到 0.60 以下。
- fallback：true 或 false。落 other、硬门槛不够、confidence 低于 0.60，都填 true；正常填好的填 false。`

/**
 * 旧 10 类 → 新 13 类的落点表。
 *
 * 依据 `docs/ledger-classes.md` §3 的对照表：13 个记账类挂在 7 个主分类下
 * （diet 1、work 2、body 2、clean 1、release 1、violation 1、other 5）。反过来读这张表
 * 是多对一、还有一对二，所以每项给一个**有序**落点数组，第一个是主落点：
 *
 * - `work` 有两个：`commute` 已经单独成类（§3 的 work 那两行），其余工作事件落 `work`；
 * - `body` 有两个：去医院那一支单列成 `hospital`，其余身体事件落 `body`；
 * - `weight` / `sleep` / `accounting` 三个主分类底下**不挂任何记账类**（§3 末尾那句），
 *   只能落 `other`——体重和作息本身就是生活动作，不需要换视角；`accounting` 是奖惩账，
 *   只记 raw，不接生活消费（§4 那条不许越界的线）。
 *
 * 这张表是**读侧换算**用：把一行旧记录的主分类翻成视图层的记账类。它不改写任何已存
 * 记录，也不影响 §11 的两级投票。
 */
export const LEGACY_CATEGORY_MAP = Object.freeze({
  weight: Object.freeze({ to: Object.freeze(['other']), note: '体重本身是生活动作，无记账类可挂，落 other' }),
  diet: Object.freeze({ to: Object.freeze(['meal']), note: '§3：meal 沿用 diet，另加在哪吃、跟谁吃、花了多少' }),
  work: Object.freeze({ to: Object.freeze(['commute', 'work']), note: '§3：路上单列 commute，工作本身落 work' }),
  sleep: Object.freeze({ to: Object.freeze(['other']), note: '作息本身是生活动作，无记账类可挂，落 other' }),
  body: Object.freeze({ to: Object.freeze(['body', 'hospital']), note: '§3：就医那一支单列 hospital，其余落 body' }),
  clean: Object.freeze({ to: Object.freeze(['clean']), note: '§3：原样沿用，字段已够用' }),
  release: Object.freeze({ to: Object.freeze(['release']), note: '§3：方法论主干，字段一个不改' }),
  violation: Object.freeze({ to: Object.freeze(['violation']), note: '§3：红线，字段照抄' }),
  accounting: Object.freeze({ to: Object.freeze(['other']), note: '§4：只记 raw 的奖惩账，不接生活消费，落 other' }),
  other: Object.freeze({ to: Object.freeze(['other']), note: '§3：本来就是兜底，记账类沿用兜底身份' }),
})

/** 标准名认的写法：只有这 13 个词，一个变体都不认。 */
const CLASS_NAME_SET = new Set(LEDGER_CLASS_IDS)

/**
 * 标准名归一：把模型写回来的标准名收成那 13 个词之一。
 *
 * 只做三种宽容：去首尾空白、剥包在外的引号与反引号、转小写。**不认同义词**——
 * `food` / `eating` / `mobile` 一律回 `null`，这正是文档 §2.1 要的拦截：标准名不是
 * 用来换说法的，两列对不上就说明模型在改写类名，那一行直接判废。
 *
 * @param {unknown} name
 * @returns {string|null} 命中的类名；不是 13 类之一时 `null`。
 */
export function normalizeStandardName(name) {
  if (typeof name !== 'string') return null
  const trimmed = name.trim().replace(/^['"`]+|['"`]+$/gu, '').trim().toLowerCase()
  return CLASS_NAME_SET.has(trimmed) ? trimmed : null
}

/**
 * 剥掉模型回包里可能残留的 markdown 代码围栏（`docs/extract-prompt.md` §1 的第 4 步）。
 *
 * 只剥**成对的**围栏：开头一条 ``` 或 ~~~（可带语言标签），结尾是同一种围栏才剥；中间不碰。
 * 围栏里夹着解释文字（「好的，这是结果：」）的，那部分留在字符串里，让 JSON.parse
 * 去报 `bad_json`——那是调用方要看到的事实，不是这里替它擦掉的。
 *
 * @param {string} text
 * @returns {string} 剥完的正文；输入不是字符串时原样返回。
 */
export function stripCodeFences(text) {
  if (typeof text !== 'string') return text
  let out = text.trim()
  const start = out.match(/^(?:```|~~~)[a-zA-Z0-9_-]*[^\S\n]*\n/u)
  if (start) {
    const fence = start[0].slice(0, 3)
    out = out.slice(start[0].length)
    const cut = out.lastIndexOf(fence)
    if (cut !== -1 && out.slice(cut).trim() === fence) out = out.slice(0, cut)
  }
  return out.trim()
}

/** 一次失败记一条：`{ ok, value, problem }` 三个键，`problem` 点名是哪一条没过。 */
function rejected(problem) {
  return { ok: false, value: null, problem }
}

/** 顶层通过时的值：原对象不动，`fields` 给一个副本（调用方拿去改写也不影响回包）。 */
function accepted(row) {
  return { ok: true, value: { ...row, fields: { ...row.fields } }, problem: null }
}

/** 键值对的类型/枚举/区间检查，按 §8 的 `fields.properties` 逐项走。 */
function fieldIssue(key, value, schema) {
  if (schema.anyOf) {
    return schema.anyOf.some(alt => valueIssue(key, value, alt) === null) ? null : `${key} 的取值不在允许范围`
  }
  return valueIssue(key, value, schema)
}

function valueIssue(key, value, schema) {
  if (schema.enum !== undefined) {
    return schema.enum.includes(value) ? null : `${key} 的取值「${value}」不在枚举里`
  }
  switch (schema.type) {
    case 'string':
      if (typeof value !== 'string') return `${key} 要是字符串，给的是 ${typeof value}`
      if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) {
        return `${key} 的写法「${value}」不合 ${schema.pattern}`
      }
      return null
    case 'number':
      if (typeof value !== 'number' || Number.isNaN(value)) return `${key} 要是数字，给的是 ${JSON.stringify(value)}`
      if (schema.minimum !== undefined && value < schema.minimum) return `${key} 不能小于 ${schema.minimum}`
      if (schema.maximum !== undefined && value > schema.maximum) return `${key} 不能大于 ${schema.maximum}`
      return null
    case 'array':
      if (!Array.isArray(value)) return `${key} 要是数组`
      return value.every(v => typeof v === 'string') ? null : `${key} 数组里只能放字符串`
    case 'object':
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return `${key} 要是对象`
      return Object.values(value).every(v => typeof v === 'number' && !Number.isNaN(v))
        ? null
        : `${key} 的每项值都只能是数字（分项金额）`
    default:
      return `${key} 的 Schema 没写清类型`
  }
}

/**
 * 校验一条抽取回包。
 *
 * 判的顺序（先挡结构性错误，再挡门槛）：非对象 → 顶层键多/少（`fallback` 可缺省）→
 * 类名 → 标准名（含与类名是否一致）→ confidence → fallback → fields 的键池与取值 →
 * 逐类门槛。任何一步不过都**返回** `{ ok: false, value: null, problem }`，不抛。
 *
 * 放行时 `value` 是**归一化**过的那一份：缺省的 `fallback` 在这里补成 `false`，调用方
 * 拿到的永远是五键齐全、`fallback` 是布尔值的对象。
 *
 * @param {unknown} raw 模型回包解析出来的对象（围栏已剥或没剥都行，这里只认对象）。
 * @returns {{ok: true, value: object, problem: null} | {ok: false, value: null, problem: string}}
 */
export function validateExtraction(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return rejected('not_an_object')
  }

  for (const key of EXTRACT_ROW_KEYS) {
    if (EXTRACT_OPTIONAL_KEYS.includes(key)) continue
    if (!(key in raw)) return rejected(`missing_top_level:${key}`)
  }
  for (const key of Object.keys(raw)) {
    if (!EXTRACT_ROW_KEYS.includes(key)) return rejected(`unexpected_top_level:${key}`)
  }

  const { ledgerClass, standardName, fields, confidence } = raw
  // 缺省 = `false`：没说自己是兜底行，就按正常判；低分判据在下面照旧挡。
  const fallback = raw.fallback === undefined ? false : raw.fallback

  if (!LEDGER_CLASS_IDS.includes(ledgerClass)) {
    return rejected(`unknown_ledger_class:${JSON.stringify(ledgerClass)}`)
  }
  if (standardName !== ledgerClass) {
    return rejected(`standard_name_mismatch:${JSON.stringify(standardName)}`)
  }
  if (typeof confidence !== 'number' || Number.isNaN(confidence) || confidence < 0 || confidence > 1) {
    return rejected('confidence_out_of_range')
  }
  // 见文件头关于 confidence 下限那段：低于下限又不承认兜底，两句互斥，判废。
  if (confidence < MIN_CONFIDENCE && fallback !== true) {
    return rejected(`confidence_below_floor:${confidence}`)
  }
  if (typeof fallback !== 'boolean') return rejected('fallback_not_boolean')
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
    return rejected('fields_not_object')
  }

  const pool = EXTRACT_SCHEMA.properties.fields.properties
  for (const key of Object.keys(fields)) {
    const schema = pool[key]
    if (schema === undefined) return rejected(`unknown_field:${key}`)
    const issue = fieldIssue(key, fields[key], schema)
    if (issue !== null) return rejected(issue)
  }

  const gate = OR_GATE_CLASSES[ledgerClass]
  if (gate !== undefined) {
    if (gate.always && !(gate.always in fields)) return rejected(`gate_missing:${gate.always}`)
    if (!gate.either.some(k => k in fields)) {
      return rejected(`gate_missing:${gate.either.join('|')}`)
    }
  } else {
    const cls = CLASS_BY_ID.get(ledgerClass)
    const missing = cls.required.find(k => !(k in fields))
    if (missing !== undefined) return rejected(`gate_missing:${missing}`)
  }

  const normalized = { ...raw, fallback }
  return accepted(normalized)
}

/**
 * 文档 §1 第 4 步的整条流水线：trim → 剥围栏 → JSON.parse → {@link validateExtraction}。
 *
 * 解析失败回 `bad_json`（附上原文前 80 字，排查时看得懂）；解析出来不是对象、或者
 * 校验不过，`problem` 就是 {@link validateExtraction} 给的那一句。
 *
 * @param {unknown} reply 模型回包原文（字符串）。
 * @returns {ReturnType<typeof validateExtraction>}
 */
export function parseExtractionReply(reply) {
  try {
    const parsed = JSON.parse(stripCodeFences(typeof reply === 'string' ? reply : ''))
    return validateExtraction(parsed)
  } catch {
    return rejected(`bad_json:${String(typeof reply === 'string' ? reply : '').slice(0, 80)}`)
  }
}