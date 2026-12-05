/**
 * 生活台账 / Life Ledger — Client half.
 *
 * Five registrations, one per surface:
 *
 * 1. `conversation.input.model.options` — the per-session switch, rendered as
 *    one row ("启用生活台账") in the model menu. It sorts after the
 *    agent-teamwork row (which registers without an explicit order, host
 *    default 0) and after the other ledger row (`order: 10` there, `20`
 *    here). The value comes from the Host projection
 *    (`lifeLedger`), so the Client never folds session events itself;
 *    flipping it runs the same `/life-ledger on|off` command the composer
 *    accepts, which is what writes the switch into the session log. No
 *    separate RPC surface, and nothing the agent could call to flip it.
 * 2. `settings.section` + `settings.section.icon` — a first-level Settings page
 *    (nav id `life-ledger`, order 16, next to the shipped entries).
 * 3. `settings.plugins.tab` — the same page as a tab inside the Plugins section,
 *    so the plugin also has real options where users look for plugin settings.
 * 4. `sidebar.panellist` + `main` — 账桌 (the desk), a read-only panel: what is
 *    still owed, what went wrong lately, where the account stands. It renders
 *    the Host's `/life-ledger desk` text and offers no way to close a task —
 *    only the conversation can.
 *
 * 2 and 3 render the same component over the same injected face. Writes go
 * through `ctx.configForms` — the settings domain's form mirror over the Host
 * plugin entry that owns this namespace — so nothing here writes files, and
 * nothing here can touch the per-session switch, which stays in the session log.
 *
 * What the form can show is decided by the Host: the settings mirror publishes
 * an entry only when its Config is a schemastery schema carrying `.volatile()`
 * fields, and a write is refused for any path that is not volatile. The Host
 * half declares exactly that — every field volatile — so a save here is a hot
 * commit into the running plugin: no restart, and no session log is replayed to
 * pick the new value up. A deployment whose Config falls back to the
 * hand-written Standard Schema (the Host's schema package unreachable) has no
 * entry in the mirror, and this page degrades to a read-only inventory that
 * names the fields and the file to edit — it never invents values it cannot read.
 */

window.__ModuleLoader__.load({
  id: 'life-ledger',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'life-ledger'
    const KEY = 'lifeLedger'
    /** Profile entry id of the Host plugin; also the settings namespace the form reads. */
    const ENTRY_ID = 'life-ledger'
    /** Settings navigation key; the icon registration must reuse it verbatim. */
    const SECTION_ID = 'life-ledger'
    /** Sits right after the Plugins entry (order 15) in the Settings nav. */
    const SECTION_ORDER = 16
    /** Sits after the read-only inventory tab (order 10) on the Plugins page. */
    const TAB_ORDER = 20
    /**
     * 账桌面板的 id。左侧那列的图标与主区的页面用同一个 key 对上（`sidebar.panellist` +
     * `main`），所以点图标进的就是这一页。
     */
    const DESK_PANEL_ID = 'life-ledger-desk'
    /** 排在插件、自动化任务之后。 */
    const DESK_ORDER = 40

    /**
     * Codes for a settings write that did not land.
     *
     * Three ways a save can come back non-true, and they have to stay apart: the
     * write channel is absent, the Host validated the ops against the schema and
     * refused the batch, or the write itself threw. The card's sentence carries
     * the code (plus the Host's own reason when it has one), so a refusal can be
     * quoted in a report instead of reading as one indistinguishable "save
     * failed" — the same rule the session switch already follows for its
     * transport-level failures.
     */
    const WRITE_CODE = {
      /** No settings form for this entry: the mirror never mounted, or has no `mutate`. */
      unavailable: 'form-unavailable',
      /** The Host did not accept the batch; the card names what it carried. */
      rejected: 'rejected',
      /** The write threw — transport, stale revision, anything from the Host side. */
      threw: 'mutate-threw',
    }

    /**
     * Fallback for the methodology path the settings page shows.
     *
     * `DEFAULTS.detailDoc` in `lib/config.js` is the one definition of that path;
     * this copy only stands in while the settings mirror has no value to read — a
     * namespace that is not served renders the page as a read-only inventory, and
     * its placeholder still has to name a real path. A served value always wins
     * over this constant.
     */
    const METHOD_PATH_DEFAULT = 'docs/METHOD.md'

    const DICTIONARIES = {
      zh: {
        'label': '生活台账',
        'nav': '生活台账',
        'on': '生活台账已开启：设定注入本会话，消息进入台账，查询工具可用。点按关闭。',
        'off': '生活台账已关闭（默认）：设定不注入、不产出台账、查询工具隐藏。点按开启。',
        'busy': '正在切换生活台账…',
        'failed': '生活台账切换失败：{reason}',
        'count': '已记录 {count} 条',

        'mode.label': '启用生活台账',
        'mode.description': '按会话记账：开着时设定注入本会话，用户和模型的消息进入台账，查询工具可用；默认关闭。',

        'section.title': '设置',
        'section.intro': '管理个人记忆、记录范围与行动权限。',
        'status.session': '会话级控制',
        'collection.autoOn.title': '自动开启',
        'collection.autoOn.note': '设置哪些工作目录中的新会话可以自动开启生活台账。',
        'memory.addItem': '添加目录',
        'memory.addFile': '添加文件',
        'memory.addScope': '添加操作范围',
        'memory.removeItem': '移除此项',
        'persona.title': 'Persona 预设',
        'persona.note': '预设提供框架分段标签与相关术语；六段注入文本由下方单独管理。',
        'persona.secretary': '中性秘书',
        'persona.ledgerDom': '归属台账（主从）',
        'frameworkVersion.title': 'Framework Version',
        'frameworkVersion.note': '分类规则或注入框架发生变化时同步升级，版本记录会附着在后续记忆记录上。',

        'status.title': '运行状态',
        'status.note': '生活台账的开关按会话生效，不在这里切换。请在模型菜单中开启，或运行下方命令。',

        'categories.title': '分类关键词（十类）',
        'categories.note': '命中关键词最多的分类胜出，并列时取先声明的一个，都不命中落「其他/未分类」。用逗号或换行分隔；留空表示这一类不参与匹配，记录仍会保留。',
        'categories.row': '关键词',

        'roles.title': '记录哪些对话',
        'roles.note': '选择要记录的消息来源；至少保留一项。',
        'roles.user': '用户消息',
        'roles.assistant': '模型回复',

        'memory.title': '长期记忆',
        'memory.memory': '启用跨会话记忆',
        'memory.memoryNote': '保存重要记录，让不同会话之间能够延续上下文。关闭后停止新增写入，已有数据不会删除。',
        'memory.autoOn': '按目录自动开启',
        'memory.autoOnNote': '只对下方目录中新建的会话生效；手动关闭后，不会再次自动开启。',
        'memory.autoOnDirs': '自动开启目录',
        'memory.injectFiles': '注入文件',
        'memory.injectFilesNote': '插件加载时只读取一次，并按原文注入提示词，不解析也不外传。文件不存在或无法读取时会跳过；修改后需重启会话生效。',

        'remote.title': '远端 Graphiti 出口',
        'remote.note': '本地记忆始终是事实来源。远端出口为可选能力，默认关闭；启用后会把符合条件的记录发送到配置的 Graphiti 服务。',
        'remote.enabled': '启用远端出口',
        'remote.enabledNote': '关闭时不会向远端发送数据，本地记录与查询照常工作。',
        'remote.url': '远端地址',
        'remote.urlNote': '例如 http://127.0.0.1:8000；留空表示没有可达地址（远端关着时通常就是空）。',
        'remote.sealMode': '密封模式',
        'remote.sealModeNote': 'sealed=密文信封（默认）；plain=明文，仅供测试。',
        'remote.sealSealed': 'sealed（密文信封）',
        'remote.sealPlain': 'plain（明文，测试用）',

        'deskPanel.title': '账桌面板',
        'deskPanel.enabled': '显示账桌面板',
        'deskPanel.enabledNote': '账桌是侧边栏那列给用户看的只读面板（欠账/案底/赏罚）。关掉后侧边栏入口与主区页面都不再出现；这是机器配置，随时可再开。',

        'grants.title': '允许自动执行的操作范围',
        'grants.note': '只允许范围内且满足可逆条件的操作通过；预授权不等于自动执行。删除、数据外发等高风险操作仍需当场批准。',

        'data.title': '数据进出口',
        'data.exportHint': '导出事实（JSON）：后面可跟会话和分类，一次最多 500 条。',
        'data.importHint': '导回事实：后面贴 JSON 数组，一次最多 100 条，先用 life-ledger validate-import 在本地验一遍。',
        'data.auditHint': '看审计：后面可跟条数，只读，默认 20 条。',
        'data.searchHint': '按词找事实：多词是"都要出现"，只看有效行，默认 20 条。',

        'framework.title': '注入的框架文本',
        'framework.note': '只在会话开着时注入，六段各一段。改措辞请一并 bump 口径版本。',
        'framework.identity': '身份',
        'framework.authority': '三权交出',
        'framework.release': '释放权逻辑',
        'framework.prohibitions': '禁项总则',
        'framework.nonPunishment': '不罚原则',
        'framework.supply': '供给条款',

        'doc.title': '完整规则书',
        'doc.note': '方法论的完整文本，按需查阅。路径在高级区配置；提示词里只给解析后的绝对路径，不把全文塞进上下文。',
        'doc.method': '完整方法论：',

        'method.title': '方法论文档路径',
        'method.note': '相对本插件包目录；提示词里只给解析后的绝对路径。',
        'method.detailDoc': '方法论文档路径',
        'method.detailDocNote': '相对本插件包目录；提示词里只给解析后的绝对路径。',

        'advanced.title': '高级配置',
        'advanced.warning': '这里包括分类关键词、Persona、注入框架文本和方法论文档路径。任何修改都必须同步升级 Framework Version；旧记录不会按新口径重新解释。',

        'save': '保存',
        'revert': '还原',
        'saved': '已写入',
        'writing': '正在写入…',
        'invalid': '有字段格式不对，没提交：{fields}',
        'rejected': '保存未被接受：Host 拒了这次写入，运行中的配置没改。这次要改的字段：{fields}。设置表单只把答复折成一个布尔传过来，Host 自己的拒绝码（input-invalid、conflict 之类）到不了这一页，需要的话看 Host 日志。错误码 {code}。',
        'saveFailed': '保存失败：{reason}。错误码 {code}。',
        'unavailable': '写入通道不可用。错误码 {code}。',

        'form.loading': '正在读取配置镜像…',
        'form.ready': '该 profile 允许写入。',
        'form.readonly': '该 profile 现在不允许写入，只能查看。',
        'form.unavailable': '设置镜像没有发布这个插件的可编辑字段，所以这里只能看清单、不能改值。',
        'form.unavailableWhy': '原因：Host 的 settings.describe() 只发布 schemastery 里带 .volatile() 的 Config 字段。本插件的 Config 已经是这样的 schema；这条 entry 仍然缺失，说明这次部署里 Host 的 @deepseek-ai/schemastery 解析不到（例如 link: 安装的 checkout 没有装它），插件于是退回手写 Standard Schema —— 校验照旧，只是不进镜像。',
        'form.unavailableWhere': '要改值，编辑 profile 的 cordis.patch.yml 里 id 为 life-ledger 的那行 config；下面是字段骨架，值以 lib/config.js 的默认与校验规则为准。',
        'form.writeNote': '保存写入 profile 的 cordis.patch.yml。全部字段都是 volatile，所以保存是把新值提交进正在运行的插件：不重启、不重放会话日志、已产出的记录不重算；改出来的规则从下一次归类、下一段注入、下一次查账开始生效。',
        'form.empty': '（未设置，用默认值）',
        'unknown': '—',

        'desk.panel': '账桌',
        'desk.title': '账桌（只读）',
        'desk.note': '三块：还欠什么、最近做错了什么、账上什么情况。全部只读——没有「标记完成」、没有申诉、没有删差事。差事要不要销，只在对话里由她判。',
        'desk.disabled': '账桌面板已关闭（Config.deskPanel）。要再看，去设置页打开账桌面板。',
        'desk.owe': '欠账',
        'desk.case': '案底',
        'desk.score': '赏罚',
        'desk.refresh': '重新读一遍',
        'desk.loading': '正在读账…',
        'desk.failed': '读不到账：{reason}',
        'desk.noSession': '还没有会话：开一个会话，账桌才有她的账可念。',
        'desk.empty': '这一块现在没东西。',
        'desk.source': '账由宿主渲染（/life-ledger desk），这一页只排版。',
        'desk.owe.overdue': '逾期',
        'desk.owe.watching': '在盯',
        'desk.owe.deadline': '时限',
        'desk.owe.quote': '原话',
        'desk.case.judged': '判',
        'desk.score.balance': '余额',
        'desk.score.flow': '最近流水',
        'section.kicker': 'LIFE LEDGER / 个人智能工作区',
        "settings.group.basicNote": "管理常用开关与记录来源。",
        "settings.group.basic": "基础设置",
        "settings.group.collectNote": "设置自动开启范围，并管理需要注入的文件。",
        "settings.group.collect": "记忆与自动采集",
        "settings.group.securityNote": "管理远端出口、行动授权和数据操作。",
        "settings.group.security": "安全与数据",
        'desk.brain.tagline': '记录、理解、规划与管理你的生活。',
        'desk.brain.navigation': '大脑视图导航',
        'desk.brain.statusLoading': '正在读取',
        'desk.brain.statusReady': '数据已就绪',
        'desk.brain.statusFailed': '部分数据不可用',
        'desk.brain.refreshing': '正在刷新…',
        'desk.brain.tabOverview': '总览',
        'desk.brain.tabPlanning': '规划',
        'desk.brain.tabCognition': '认知',
        'desk.brain.tabMemory': '记忆',
        'desk.brain.tabActions': '行动',
        'desk.brain.tabAudit': '审计',
        'desk.brain.tabLedger': '生活台账',
        'desk.brain.metricFacts': '已记录事实',
        'desk.brain.metricCognitions': '当前认知',
        'desk.brain.metricGoals': '活跃目标',
        'desk.brain.metricTasks': '待办任务',
        'desk.brain.metricOverdue': '逾期任务',
        'desk.brain.metricActions': '行动记录',
      },
      en: {
        'label': 'Life ledger',
        'nav': 'Life ledger',
        'on': 'Life ledger on: the framework is injected, messages are recorded, and the query tool is available. Activate to turn it off.',
        'off': 'Life ledger off (default): no framework, no records, no query tool. Activate to turn it on.',
        'busy': 'Switching the life ledger…',
        'failed': 'Could not switch the life ledger: {reason}',
        'count': '{count} recorded',

        'mode.label': 'Enable life ledger',
        'mode.description': 'Record this session: while on, the framework is injected, user and model messages enter the ledger, and the query tool is available. Off by default.',

        'section.title': 'Settings',
        'section.intro': 'Manage personal memory, recording scope, and action permissions.',
        'status.session': 'Per-session control',
        'collection.autoOn.title': 'Automatic opening',
        'collection.autoOn.note': 'Choose which working directories may automatically enable Life Ledger for new sessions.',
        'memory.addItem': 'Add directory',
        'memory.addFile': 'Add file',
        'memory.addScope': 'Add action scope',
        'memory.removeItem': 'Remove this item',
        'persona.title': 'Persona preset',
        'persona.note': 'The preset supplies framework section labels and related terminology; manage the six injected sections separately below.',
        'persona.secretary': 'Neutral secretary',
        'persona.ledgerDom': 'Ownership ledger',
        'frameworkVersion.title': 'Framework Version',
        'frameworkVersion.note': 'Bump this when classification rules or injected framework text changes. The version is attached to subsequent memory records.',

        'status.title': 'Runtime status',
        'status.note': 'The Life Ledger switch is controlled per session, not from this page. Enable it from the model menu or use the command below.',

        'categories.title': 'Classification keywords (ten categories)',
        'categories.note': 'The category with the most keyword hits wins; ties go to the one declared first, and no hit falls back to Other/uncategorised. Separate with commas or newlines; an empty list means that category never matches — records are still kept.',
        'categories.row': 'Keywords',

        'roles.title': 'Messages to record',
        'roles.note': 'Choose which messages are recorded. Keep at least one source enabled.',
        'roles.user': 'User messages',
        'roles.assistant': 'Assistant replies',

        'memory.title': 'Long-term memory',
        'memory.memory': 'Enable cross-session memory',
        'memory.memoryNote': 'Keep important records available across conversations. Turning this off stops new writes; existing data is kept.',
        'memory.autoOn': 'Enable automatically by directory',
        'memory.autoOnNote': 'Applies to new sessions in the listed directories. A session turned off manually will not be reopened automatically.',
        'memory.autoOnDirs': 'Directories that can open automatically',
        'memory.injectFiles': 'Injected files',
        'memory.injectFilesNote': 'Read once when the plugin mounts and injected verbatim. It is not parsed or sent elsewhere. Missing or unreadable files are skipped; changes require a new session.',

        'remote.title': 'Remote Graphiti outlet',
        'remote.note': 'Local memory remains the source of truth. The remote outlet is optional and off by default; when enabled, eligible records are sent to the configured Graphiti service.',
        'remote.enabled': 'Enable the remote outlet',
        'remote.enabledNote': 'When disabled, no data is sent remotely. Local recording and search continue to work.',
        'remote.url': 'Remote URL',
        'remote.urlNote': 'For example http://127.0.0.1:8000; empty means no reachable address (the usual value while the remote is off).',
        'remote.sealMode': 'Seal mode',
        'remote.sealModeNote': 'sealed = encrypted envelope (default); plain = cleartext, for tests only.',
        'remote.sealSealed': 'sealed (encrypted envelope)',
        'remote.sealPlain': 'plain (cleartext, tests)',

        'deskPanel.title': 'Desk panel',
        'deskPanel.enabled': 'Show the desk panel',
        'deskPanel.enabledNote': 'The desk is the read-only sidebar panel for the subject (owed / record / account). Turning it off removes both the sidebar entry and the main page; this is machine configuration and can be turned back on at any time.',

        'grants.title': 'Allowed automatic action scope',
        'grants.note': 'Only listed actions that meet the reversibility requirement can pass. Pre-authorization does not trigger execution; high-risk actions still require approval at the time.',

        'data.title': 'Data takeout',
        'data.exportHint': 'exports facts as JSON, optionally filtered by session and category, up to 500 rows per call.',
        'data.importHint': 'imports facts from a pasted JSON array, up to 100 rows per call; pre-check locally with life-ledger validate-import.',
        'data.auditHint': 'shows the audit page, read-only, 20 rows by default.',
        'data.searchHint': 'finds facts by keywords (all terms must appear), visible rows only, 20 rows by default.',

        'framework.title': 'Injected framework text',
        'framework.note': 'Injected only while a session is on, one line per part. When you change the wording, bump the rule version too.',
        'framework.identity': 'Identity',
        'framework.authority': 'Delegated powers',
        'framework.release': 'Release logic',
        'framework.prohibitions': 'Prohibition rule',
        'framework.nonPunishment': 'Non-punishment',
        'framework.supply': 'Supply clause',

        'doc.title': 'Full rulebook',
        'doc.note': 'The complete methodology text, for reference on demand. Its path is configured in the advanced area; the prompt only ever carries the resolved absolute path, never the whole text.',
        'doc.method': 'Full methodology: ',

        'method.title': 'Methodology document path',
        'method.note': 'Relative to this plugin package; the prompt only ever carries the resolved absolute path.',
        'method.detailDoc': 'Methodology document path',
        'method.detailDocNote': 'Relative to this plugin package; the prompt only ever carries the resolved absolute path.',

        'advanced.title': 'Advanced configuration',
        'advanced.warning': 'This area contains classification keywords, Persona, injected framework text, and the methodology path. Every change requires a Framework Version bump; existing records are not reinterpreted under new rules.',

        'save': 'Save',
        'revert': 'Revert',
        'saved': 'Saved',
        'writing': 'Writing…',
        'invalid': 'Nothing was submitted; these fields are not valid: {fields}',
        'rejected': 'Save not accepted: the Host refused this write and the running config is unchanged. Fields this save carried: {fields}. The settings form folds the answer into a single boolean, so the Host\'s own reason (input-invalid, conflict, a schema verdict) does not reach this page — check the Host log. Code {code}.',
        'saveFailed': 'Save failed: {reason}. Code {code}.',
        'unavailable': 'Write path unavailable. Code {code}.',

        'form.loading': 'Reading the configuration mirror…',
        'form.ready': 'This profile accepts writes.',
        'form.readonly': 'This profile does not accept writes right now, so this page is read-only.',
        'form.unavailable': 'The settings mirror publishes no editable fields for this plugin, so the page can list them but cannot change them.',
        'form.unavailableWhy': 'Why: the Host\'s settings.describe() publishes only Config fields declared with .volatile() on a schemastery schema. This plugin\'s Config is one; an entry that is still missing therefore means the Host\'s @deepseek-ai/schemastery is unreachable in this deployment (a link: checkout without it, for example), so the plugin fell back to a hand-written Standard Schema — validation is unchanged, only the mirror entry is gone.',
        'form.unavailableWhere': 'To change values, edit the config of the row with id life-ledger in the profile\'s cordis.patch.yml. The skeleton below lists the keys; lib/config.js holds the defaults and the validation rules.',
        'form.writeNote': 'Saving writes the profile\'s cordis.patch.yml. Every field is volatile, so a save commits the new values into the running plugin: no restart, no session-log replay, and records already produced are not recomputed — the new rules apply from the next classification, the next injected section and the next query.',
        'form.empty': '(unset — defaults apply)',
        'unknown': '—',

        'desk.panel': 'Desk',
        'desk.title': 'Desk (read-only)',
        'desk.note': 'Three blocks: what is still owed, what went wrong lately, and where the account stands. All read-only — no mark-as-done, no appeal, no delete. Only the conversation closes a task.',
        'desk.disabled': 'The desk panel is off (Config.deskPanel). To see it again, turn it on in the settings page.',
        'desk.owe': 'Owed',
        'desk.case': 'Record',
        'desk.score': 'Account',
        'desk.refresh': 'Read again',
        'desk.loading': 'Reading the desk…',
        'desk.failed': 'Cannot read the desk: {reason}',
        'desk.noSession': 'No session yet: open one and the desk has something to read.',
        'desk.empty': 'Nothing here right now.',
        'desk.source': 'The Host renders this text (/life-ledger desk); this page only lays it out.',
        'desk.owe.overdue': 'Overdue',
        'desk.owe.watching': 'Watching',
        'desk.owe.deadline': 'Due',
        'desk.owe.quote': 'Said',
        'desk.case.judged': 'Judged',
        'desk.score.balance': 'Balance',
        'desk.score.flow': 'Recent entries',
        'section.kicker': 'LIFE LEDGER / PERSONAL INTELLIGENCE',
        "settings.group.basicNote": "Control everyday settings and recording sources.",
        "settings.group.basic": "Basics",
        "settings.group.collectNote": "Set automatic-opening rules and manage injected files.",
        "settings.group.collect": "Memory & automatic capture",
        "settings.group.securityNote": "Manage the optional remote outlet, action permissions, and data commands.",
        "settings.group.security": "Security & data",
        'desk.brain.tagline': 'A calm space to record, understand, plan, and manage your life.',
        'desk.brain.navigation': 'Brain view navigation',
        'desk.brain.statusLoading': 'Reading data',
        'desk.brain.statusReady': 'Data is ready',
        'desk.brain.statusFailed': 'Some data is unavailable',
        'desk.brain.refreshing': 'Refreshing…',
        'desk.brain.tabOverview': 'Overview',
        'desk.brain.tabPlanning': 'Planning',
        'desk.brain.tabCognition': 'Cognition',
        'desk.brain.tabMemory': 'Memory',
        'desk.brain.tabActions': 'Actions',
        'desk.brain.tabAudit': 'Audit',
        'desk.brain.tabLedger': 'Life ledger',
        'desk.brain.metricFacts': 'Recorded facts',
        'desk.brain.metricCognitions': 'Current cognitions',
        'desk.brain.metricGoals': 'Active goals',
        'desk.brain.metricTasks': 'Open tasks',
        'desk.brain.metricOverdue': 'Overdue tasks',
        'desk.brain.metricActions': 'Action records',
      },
    }

    const TRACK = {
      position: 'relative',
      width: 28,
      height: 16,
      borderRadius: 8,
      flex: 'none',
      transition: 'background 120ms ease',
    }
    const THUMB = {
      position: 'absolute',
      top: 2,
      width: 12,
      height: 12,
      borderRadius: '50%',
      background: 'var(--dsw-alias-bg-layer-2, Canvas)',
      boxShadow: '0 1px 2px rgba(0, 0, 0, 0.25)',
      transition: 'left 120ms ease',
    }

    /* One row in the model menu, below the agent-teamwork row: label on the
     * left (native tooltip carries the description), the same custom switch
     * on the right. Failures go to the menu owner's toast via
     * `reportFailure`, exactly like the teamwork row; the inline `!` is only
     * the fallback when the owner passes no reporter.
     */
    function LifeLedgerModeToggle(props) {
      const { useProjection, toggleLedger, t, locked, reportFailure } = props
      const ledger = useProjection(KEY)
      const [busy, setBusy] = React.useState(false)
      const [failure, setFailure] = React.useState(null)
      const alive = React.useRef(true)
      React.useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      if (ledger === undefined) return null
      const active = ledger.active === true
      const count = typeof ledger.records === 'number' ? ledger.records : 0
      const hint = active ? t('on') : t('off')
      const title = `${hint}${count > 0 ? ` · ${t('count', { count })}` : ''}`
      const unavailable = busy || locked === true

      const report = (reason) => {
        if (typeof reportFailure === 'function') reportFailure(t('failed', { reason }))
        else setFailure(reason)
      }

      const onToggle = () => {
        if (unavailable) return
        setBusy(true)
        setFailure(null)
        const settled = toggleLedger(active !== true)
        Promise.resolve(settled).then(
          (reason) => {
            if (!alive.current) return
            setBusy(false)
            if (typeof reason === 'string' && reason !== '') report(reason)
          },
          (error) => {
            if (!alive.current) return
            setBusy(false)
            report(String(error && error.message ? error.message : error))
          },
        )
      }

      return h(
        'div',
        {
          role: 'group',
          'aria-label': t('mode.label'),
          title: t('mode.description'),
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            width: '100%',
            padding: '6px 2px',
          },
        },
        h(
          'span',
          {
            style: {
              flex: '1 1 auto',
              fontSize: 13,
              lineHeight: '20px',
              color: 'var(--dsw-alias-label-primary)',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            },
          },
          t('mode.label'),
        ),
        h(
          'button',
          {
            type: 'button',
            role: 'switch',
            'aria-checked': active,
            'aria-label': t('mode.label'),
            'aria-busy': busy,
            'data-life-ledger-toggle': active ? 'on' : 'off',
            title: busy ? t('busy') : title,
            disabled: unavailable,
            onClick: onToggle,
            style: {
              ...TRACK,
              background: active
                ? 'var(--dsw-alias-state-business-primary, Highlight)'
                : 'var(--dsw-alias-border-l2, GrayText)',
              opacity: unavailable ? 0.6 : 1,
              cursor: unavailable ? 'progress' : 'pointer',
            },
          },
          h('span', { style: { ...THUMB, left: active ? 14 : 2 } }),
        ),
        failure === null
          ? null
          : h(
              'span',
              {
                'role': 'status',
                'aria-label': t('failed', { reason: failure }),
                'title': t('failed', { reason: failure }),
                style: { color: 'var(--dsw-alias-state-error-primary, red)', fontWeight: 600 },
              },
              '!',
            ),
      )
    }

    /* ------------------------------------------------------------------ *
     * Settings page — shared by `settings.section` and `settings.plugins.tab`
     * ------------------------------------------------------------------ */

    /**
     * Ten main categories, in the declared order `lib/config.js` uses. The ids
     * and their order decide the `categories[i]` path a keyword edit addresses,
     * and they are the only rows drawn when the settings mirror has no value to
     * read. Labels below are the UI fallback; a served value supplies its own.
     */
    const CATEGORY_ROWS = [
      { id: 'weight', zh: '体重记录', en: 'Weight' },
      { id: 'diet', zh: '饮食记录', en: 'Diet' },
      { id: 'work', zh: '工作汇报', en: 'Work' },
      { id: 'sleep', zh: '作息睡眠', en: 'Sleep' },
      { id: 'body', zh: '身体/内急', en: 'Body' },
      { id: 'clean', zh: '洁净记录', en: 'Cleanliness' },
      { id: 'release', zh: '释放管理', en: 'Release' },
      { id: 'violation', zh: '违规坦白', en: 'Violation' },
      { id: 'accounting', zh: '奖惩记账', en: 'Scorekeeping' },
      { id: 'other', zh: '其他/未分类', en: 'Other' },
    ]

    /** The six framework parts, keyed exactly as `config.framework` keys them. */
    const FRAMEWORK_ROWS = ['identity', 'authority', 'release', 'prohibitions', 'nonPunishment', 'supply']
    const PERSONA_OPTIONS = [
      { id: 'secretary', labelKey: 'persona.secretary' },
      { id: 'ledger-dom', labelKey: 'persona.ledgerDom' },
    ]
    const FRAMEWORK_VERSION_PATTERN = new RegExp('^\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?$')

    /** Field skeleton shown when the mirror publishes no value to bind to. */
    const CONFIG_SKELETON = [
      '- id: life-ledger',
      '  config:',
      '    categories:            # [{ id, label, keywords: [..] }]，十类主分类',
      '    summaryChars:          # 整数 20..2000，单条摘要字符数',
      '    maxRecords:            # 整数 10..20000，时间线容量',
      '    roles:                 # [user, assistant] 的子集',
      '    routine:               # { wakeBaseline, sleepBaseline }，HH:MM',
      '    weightTarget:          # { targetKg > 0, toleranceKg >= 0 }',
      '    releaseLimit:          # { windowDays 1..365, maxReleases 0..100 }',
      '    detailDoc:             # 方法论文档相对路径',
      '    framework:             # { identity, authority, release, prohibitions, nonPunishment, supply }',
      '    frameworkVersion:      # semver；改规则必须 bump',
      '    classifyModel:         # 模型 id；空串 = 不调模型，关键词直判',
      '    memory:                # 布尔，跨会话库',
      '    autoOn:                # 布尔，目录级自动开',
      '    autoOnDirs:            # 绝对路径数组',
      '    injectFiles:           # 绝对路径数组；挂载期读一次，内容原样注入',
      '    deskPanel:             # 布尔，账桌面板（默认开）',
      '    remote:                # { enabled, url, timeoutMs, queueLimit, sealMode, keyPath }，远端 Graphiti 出口',
    ].join('\n')

    const PAGE = { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', alignContent: 'start', columnGap: 28, rowGap: 2, padding: '12px 10px 28px', width: '100%', maxWidth: 980, margin: '0 auto', minWidth: 0, boxSizing: 'border-box', color: 'var(--dsw-alias-label-primary, CanvasText)', fontSize: 13, lineHeight: '20px' }
    const CARD = {
      border: '0',
      borderRadius: 0,
      padding: '12px 4px 16px',
      background: 'transparent',
      minWidth: 0,
      boxSizing: 'border-box',
    }
    const CARD_TITLE = {
      margin: '0 0 6px',
      fontSize: 14,
      lineHeight: '20px',
      fontWeight: 650,
      color: 'var(--dsw-alias-label-primary, CanvasText)',
    }
    const NOTE = {
      margin: '0 0 10px',
      fontSize: 12,
      lineHeight: '18px',
      color: 'var(--dsw-alias-label-secondary, GrayText)',
    }
    const LABEL = {
      fontSize: 12,
      fontWeight: 600,
      color: 'var(--dsw-alias-label-secondary, GrayText)',
    }
    const ROW = { display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-start', minWidth: 0 }
    const HINT = { fontSize: 11, color: 'var(--dsw-alias-label-tertiary, GrayText)' }
    const UI_CSS = "[data-cl-settings-page], [data-cl-surface=\"brain\"], [data-cl-surface=\"desk\"] { min-width: 0; }\n[data-cl-settings-page] { grid-template-columns: repeat(2, minmax(0, 1fr)); }\n[data-cl-settings-page] [data-cl-card], [data-cl-settings-page] [data-cl-advanced] { min-width: 0; }\n[data-cl-settings-page] [data-cl-settings-group] { grid-column: 1 / -1; margin-top: 12px; padding: 16px 4px 3px; border-top: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.24)); }\n[data-cl-settings-page] [data-cl-card] { border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.18)); }\n[data-cl-settings-page] [data-cl-card=\"status\"], [data-cl-settings-page] [data-cl-advanced], [data-cl-settings-page] [data-cl-card=\"mirror\"] { grid-column: 1 / -1; }\n[data-cl-settings-page] button, [data-cl-surface=\"brain\"] button, [data-cl-surface=\"desk\"] button { transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease, opacity 120ms ease; }\n[data-cl-settings-page] button:not(:disabled):hover, [data-cl-surface=\"brain\"] button:not(:disabled):hover, [data-cl-surface=\"desk\"] button:not(:disabled):hover { border-color: var(--dsw-alias-label-tertiary, GrayText); }\n[data-cl-settings-page] button:focus-visible, [data-cl-settings-page] input:focus-visible, [data-cl-settings-page] select:focus-visible, [data-cl-settings-page] textarea:focus-visible, [data-cl-surface=\"brain\"] button:focus-visible, [data-cl-surface=\"desk\"] button:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, Highlight); outline-offset: 2px; }\n[data-cl-settings-page] button:disabled, [data-cl-surface=\"brain\"] button:disabled, [data-cl-surface=\"desk\"] button:disabled { cursor: not-allowed; opacity: .55; }\n[data-cl-settings-page] input, [data-cl-settings-page] select, [data-cl-settings-page] textarea { max-width: 100%; }\n[data-cl-settings-page] [data-cl-dir-list] > div, [data-cl-settings-page] [data-cl-file-list] > div, [data-cl-settings-page] [data-cl-grant-list] > div { min-width: 0; }\n[data-cl-settings-page] [data-cl-dir-list] input, [data-cl-settings-page] [data-cl-file-list] input, [data-cl-settings-page] [data-cl-grant-list] input { flex: 1 1 auto; min-width: 0; }\n[data-cl-settings-page] [data-cl-advanced] { border: 0 !important; border-top: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.24)) !important; border-radius: 0 !important; background: transparent !important; padding: 18px 4px 12px !important; }\n[data-cl-surface=\"brain\"] [role=\"tab\"][aria-selected=\"true\"] { color: var(--dsw-alias-label-primary, CanvasText); background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.1)); border-color: var(--dsw-alias-border-l2, rgba(128,128,128,.3)); }\n[data-cl-surface=\"brain\"] [role=\"tab\"]:hover:not([aria-selected=\"true\"]) { color: var(--dsw-alias-label-primary, CanvasText); }\n@media (max-width: 720px) { [data-cl-settings-page] { grid-template-columns: minmax(0, 1fr) !important; column-gap: 0; padding-left: 6px; padding-right: 6px; } }\n@media (prefers-reduced-motion: reduce) { [data-cl-settings-page] *, [data-cl-surface=\"brain\"] *, [data-cl-surface=\"desk\"] * { transition-duration: 0.01ms !important; animation-duration: 0.01ms !important; } }"

    function inputStyle(disabled) {
      return {
        boxSizing: 'border-box',
        width: '100%',
        minWidth: 0,
        padding: '8px 10px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.32))',
        background: disabled
          ? 'var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.08))'
          : 'var(--dsw-alias-bg-base, Canvas)',
        color: disabled
          ? 'var(--dsw-alias-label-secondary, GrayText)'
          : 'var(--dsw-alias-label-primary, CanvasText)',
        font: 'inherit',
        fontSize: 13,
        lineHeight: '20px',
      }
    }

    const BUTTON = {
      padding: '7px 12px',
      minHeight: 34,
      borderRadius: 8,
      border: '1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.32))',
      background: 'var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.08))',
      color: 'var(--dsw-alias-label-primary, CanvasText)',
      font: 'inherit',
      fontSize: 12,
      lineHeight: '18px',
      cursor: 'pointer',
    }

    /**
     * Live bridge onto this entry's settings form.
     *
     * Every method resolves the service at call time: `configForms` mounts with
     * the settings domain, which may be later than this plugin, and a page that
     * captured it once would stay stuck on "unavailable" forever. The Host form
     * controller is shared per namespace, so subscribing here costs one listener
     * and no extra wire call.
     *
     * @param {object} ctx - the browser plugin context.
     * @returns {{read: Function, subscribe: Function, mutate: Function, dispose: Function}} the face the page renders.
     */
    function createConfigBridge(ctx) {
      let form = null
      let off = null
      const listeners = new Set()

      const service = () => {
        let value
        try {
          value = typeof ctx.get === 'function' ? ctx.get('configForms') : ctx.configForms
        } catch {
          value = undefined
        }
        return value !== null && typeof value === 'object' && typeof value.get === 'function' ? value : null
      }

      /**
       * Resolve the shared form controller, retrying on every call until the
       * settings domain is mounted: a page that gave up on the first miss would
       * stay unreadable in a profile whose settings plugin loads second.
       */
      const resolve = () => {
        if (form !== null) return form
        const forms = service()
        if (forms === null) return null
        try {
          form = forms.get(ENTRY_ID)
        } catch {
          return null
        }
        if (form !== null && typeof form.subscribe === 'function') {
          off = form.subscribe(() => {
            for (const listener of [...listeners]) listener()
          })
        }
        return form
      }

      /** @returns the form snapshot, or a bare `unavailable` marker when no mirror is mounted. */
      const read = () => {
        const target = resolve()
        if (target === null || typeof target.getSnapshot !== 'function') return { status: 'unavailable' }
        let snapshot
        try {
          snapshot = target.getSnapshot()
        } catch {
          return { status: 'unavailable' }
        }
        if (snapshot === null || typeof snapshot !== 'object') return { status: 'unavailable' }
        return snapshot
      }

      const subscribe = (listener) => {
        listeners.add(listener)
        resolve()
        return () => {
          listeners.delete(listener)
        }
      }

      /**
       * Submit ordered path writes to the entry's form.
       *
       * The revision the page rendered from goes along with the ops: the Host
       * then refuses an edit built on a stale form instead of silently merging
       * over a write that landed in between. A snapshot without a revision
       * still sends its ops — the Host treats a missing revision as "check
       * nothing", which is exactly today's behaviour.
       *
       * A refusal comes back as `rejected:<fields>` rather than a bare flag. The
       * settings form hands the answer over as a boolean — it folds the Host's
       * `{ ok, code, message }` down to `true`/`false` before the plugin sees it
       * — so a refusal cannot name its own cause here: a schema verdict, an
       * input turned away at the gateway boundary and a stale revision all
       * arrive as the same `false`. The field names are what the card can still
       * vouch for, because it composed them; the sentence around them therefore
       * says the write was not accepted and does not claim which check refused
       * it. Without the names a refused save is indistinguishable from a channel
       * that never opened.
       *
       * The ordering, the races, and where the guards sit — none of it is visible
       * in the code alone:
       *
       * - Snapshot first, write second. The revision is read synchronously,
       *   before the first `await`, so it describes the form the page clicked
       *   from. Reading it after the await would hand the Host a baseline that
       *   another write may already have moved.
       * - One batch, one call. A card's ops leave together and the client never
       *   splits them, so there is no window in which half a card has landed and
       *   half has not.
       * - Cards can be in flight at the same time. `busy` is per card, so two
       *   cards saving concurrently each carry their own revision; the Host's
       *   revision gate turns the loser into a refusal rather than a silent
       *   merge, and each card renders its own outcome.
       * - No queue and no cancellation. A write that has been sent lands whether
       *   or not its card is still mounted; unmounting drops the state update
       *   (the page's `alive` ref), never the write.
       * - The double-submit guard is the row's disabled button (`busy`), not this
       *   function: `mutate` is re-entrant by design and holds no lock. Two
       *   dispatches in one frame would both be sent, and the second would come
       *   back refused on the revision it shares with the first.
       *
       * @param {ReadonlyArray<object>} ops - `{ op: 'set'|'unset', path, value }` operations.
       * @returns {Promise<string|null>} null once the Host accepted the write, else the coded reason to show.
       */
      const mutate = async (ops) => {
        const target = resolve()
        if (target === null || typeof target.mutate !== 'function') return WRITE_CODE.unavailable
        let revision
        try {
          const snapshot = typeof target.getSnapshot === 'function' ? target.getSnapshot() : null
          if (snapshot !== null && typeof snapshot === 'object' && Number.isInteger(snapshot.revision)) {
            revision = snapshot.revision
          }
        } catch {
          revision = undefined
        }
        try {
          const accepted = await target.mutate(ops, revision)
          if (accepted === true) return null
          return `${WRITE_CODE.rejected}:${ops.map(op => op.path.join('.')).join(', ')}`
        } catch (error) {
          return `${WRITE_CODE.threw}: ${String(error && error.message ? error.message : error)}`
        }
      }

      const dispose = () => {
        listeners.clear()
        if (typeof off === 'function') off()
        off = null
      }

      return { read, subscribe, mutate, dispose }
    }

    /** Subscribe a component to a snapshot face, with a safe default while it is absent. */
    function useSnapshot(bridge) {
      const [snapshot, setSnapshot] = React.useState(() => (
        bridge !== undefined && bridge !== null && typeof bridge.read === 'function'
          ? bridge.read()
          : { status: 'loading' }
      ))
      React.useEffect(() => {
        if (bridge === undefined || bridge === null || typeof bridge.read !== 'function') return undefined
        let live = true
        const sync = () => {
          if (!live) return
          setSnapshot(bridge.read())
        }
        sync()
        const unsubscribe = typeof bridge.subscribe === 'function' ? bridge.subscribe(sync) : undefined
        return () => {
          live = false
          if (typeof unsubscribe === 'function') unsubscribe()
        }
      }, [bridge])
      return snapshot
    }

    function Card(props) {
      return h(
        'section',
        { 'data-cl-card': props.id, style: { ...CARD, gridColumn: ['categories', 'framework'].includes(props.id) ? '1 / -1' : undefined } },
        h('h3', { style: CARD_TITLE }, props.title),
        props.note === undefined ? null : h('p', { style: NOTE }, props.note),
        props.children,
      )
    }

    function Field(props) {
      return h(
        'label',
        { style: { display: 'flex', flexDirection: 'column', gap: 4, flex: props.wide === true ? '1 1 100%' : '1 1 180px', minWidth: 0 } },
        h('span', { style: LABEL }, props.label),
        props.children,
        props.hint === undefined ? null : h('span', { style: HINT }, props.hint),
      )
    }

    function SaveRow(props) {
      const { t, status, dirty, busy, onSave, onRevert, card } = props
      // `commit` hands this row a finished sentence (or the literal `'saved'`);
      // the row does not re-wrap it, so a refusal says which fields were refused
      // instead of borrowing the switch's failure wording.
      const message = status === null || status === undefined
        ? null
        : status === 'saved'
          ? t('saved')
          : status
      return h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 10, flexWrap: 'wrap' } },
        h('button', {
          type: 'button',
          'data-cl-save': card,
          disabled: busy === true || dirty !== true,
          onClick: onSave,
          style: { ...BUTTON, opacity: busy === true || dirty !== true ? 0.5 : 1, cursor: busy === true || dirty !== true ? 'default' : 'pointer' },
        }, busy === true ? t('writing') : t('save')),
        h('button', {
          type: 'button',
          'data-cl-revert': card,
          disabled: busy === true || dirty !== true,
          onClick: onRevert,
          style: { ...BUTTON, opacity: busy === true || dirty !== true ? 0.5 : 1 },
        }, t('revert')),
        message === null
          ? null
          : h('span', {
              role: 'status',
              'data-cl-status': card,
              style: {
                fontSize: 11,
                color: status === 'saved'
                  ? 'var(--dsw-alias-state-success-primary, inherit)'
                  : 'var(--dsw-alias-state-error-primary, inherit)',
              },
            }, message),
      )
    }

    /** Trim a list of keywords typed as comma/newline separated text. */
    function splitList(text) {
      return String(text ?? '')
        .split(/[,，、\n]/u)
        .map(item => item.trim())
        .filter(item => item !== '')
    }

    function numberValue(text) {
      const raw = String(text ?? '').trim()
      if (raw === '') return undefined
      const parsed = Number(raw)
      return Number.isFinite(parsed) ? parsed : undefined
    }

    function dirsValue(text) {
      const lines = String(text ?? '').split('\n').map(line => line.trim()).filter(line => line !== '')
      return lines.length === 0 ? undefined : lines
    }

    function textAt(value, path) {
      let node = value
      for (const key of path) {
        if (node === null || typeof node !== 'object') return undefined
        node = node[key]
      }
      return node
    }

    function joinedLines(value, path) {
      const found = textAt(value, path)
      return Array.isArray(found) ? found.join('\n') : found
    }

    /**
     * The settings page: one form over the plugin entry's config namespace.
     *
     * @param {object} props - slot props (locale `t`, section `close`) plus the injected `form` bridge.
     * @returns the page element tree.
     */
    function LifeLedgerSettingsPage(props) {
      const { t, form } = props
      const snapshot = useSnapshot(form)
      const [edits, setEdits] = React.useState({})
      const [busy, setBusy] = React.useState({})
      const [outcome, setOutcome] = React.useState({})
      // 高级折叠区默认合上：关键词表、框架六段与方法论文档路径会改变规则口径，展开后仍需按原机制独立保存。
      const [advancedOpen, setAdvancedOpen] = React.useState(false)
      const alive = React.useRef(true)
      React.useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      const status = typeof snapshot.status === 'string' ? snapshot.status : 'loading'
      const ready = status === 'ready'
      const value = ready ? snapshot.value : undefined
      const writable = ready && snapshot.writable !== false

      /** Draft-or-current text for one field path. */
      const shown = (path, current) => {
        const key = path.join('.')
        return Object.prototype.hasOwnProperty.call(edits, key) ? edits[key] : current
      }
      const edit = (path, next) => {
        const key = path.join('.')
        setEdits(prev => ({ ...prev, [key]: next }))
      }
      const revert = (card, paths) => {
        setEdits((prev) => {
          const next = { ...prev }
          for (const path of paths) delete next[path.join('.')]
          return next
        })
        setOutcome(prev => ({ ...prev, [card]: null }))
      }
      const dirtyOf = (paths) => paths.some(path => Object.prototype.hasOwnProperty.call(edits, path.join('.')))

      /**
       * Compose the ops for one card from the drafts, skipping fields whose
       * draft is present but unparseable, and report the skipped fields instead
       * of sending a value the Host would reject.
       */
      const commit = (card, build) => {
        const built = build()
        if (built.invalid.length > 0) {
          setOutcome(prev => ({ ...prev, [card]: t('invalid', { fields: built.invalid.join(', ') }) }))
          return
        }
        if (built.ops.length === 0) return
        /**
         * 一次写入被拒之后卡片上要显示什么。
         *
         * 三种结果分开写：通道不可用、Host 没接受这次写入、以及写入本身抛错。
         * 合并成一句"失败"是上一版的写法，Host 的拒绝因而被显示成开关切换
         * 失败，用户看到的是个不相干的句子，也就无从知道是哪个字段没被接受。
         *
         * 「没接受」那句只能说到这一步：设置表单把 Host 的
         * `{ ok, code, message }` 折成一个布尔才交给插件，schema 判不合规、
         * 网关层 input-invalid、revision 过期三种都长成同一个 false。所以那句话
         * 不许再写成「值超范围／格式不对」——那是替 Host 猜原因，而真实的拒绝码
         * 根本到不了这一层。卡片能担保的只有它自己拼出来的字段名，于是字段按
         * 「这次要改的字段」出现，而不是「被判不合规的字段」。
         *
         * 三句都带码（{@link WRITE_CODE}），码跟着文案一起出现：用户能照着念，
         * 日志里能搜到，"通道没开"和"Host 拒了"也不会再读成同一件事。带 detail
         * 的码在第一个冒号处切开——前半段是码，后半段是这条码自带的内容
         * （`rejected:<本次提交的字段>`、`mutate-threw: <Host 的话>`）。
         */
        const refused = (reason) => {
          const text = String(reason ?? '')
          const at = text.indexOf(':')
          const code = at === -1 ? text : text.slice(0, at)
          const detail = at === -1 ? '' : text.slice(at + 1).trim()
          if (text === WRITE_CODE.unavailable) return t('unavailable', { code: WRITE_CODE.unavailable })
          if (code === WRITE_CODE.rejected && at !== -1) return t('rejected', { code, fields: detail })
          if (code === WRITE_CODE.threw && at !== -1) return t('saveFailed', { code, reason: detail })
          // An uncoded string from a Host that does not use the codes above: keep
          // its words, and label it with the class we can still vouch for.
          return t('saveFailed', { code: WRITE_CODE.threw, reason: text })
        }
        setBusy(prev => ({ ...prev, [card]: true }))
        setOutcome(prev => ({ ...prev, [card]: null }))
        const settled = form !== undefined && form !== null && typeof form.mutate === 'function'
          ? form.mutate(built.ops)
          : WRITE_CODE.unavailable
        Promise.resolve(settled).then(
          (reason) => {
            if (!alive.current) return
            setBusy(prev => ({ ...prev, [card]: false }))
            setOutcome(prev => ({ ...prev, [card]: reason === null ? 'saved' : refused(reason) }))
            if (reason === null) {
              setEdits((prev) => {
                const next = { ...prev }
                for (const op of built.ops) delete next[op.path.join('.')]
                return next
              })
            }
          },
          (error) => {
            if (!alive.current) return
            setBusy(prev => ({ ...prev, [card]: false }))
            // The bridge already turns a throw into a coded reason; this is the
            // last line of defence, so it carries the same code.
            setOutcome(prev => ({
              ...prev,
              [card]: t('saveFailed', {
                code: WRITE_CODE.threw,
                reason: String(error && error.message ? error.message : error),
              }),
            }))
          },
        )
      }

      const card = (id, titleKey, noteKey, paths, build, children) => h(
        Card,
        { id, title: t(titleKey), note: noteKey === undefined ? undefined : t(noteKey) },
        h('div', { style: ROW }, children),
        writable
          ? h(SaveRow, {
              t,
              card: id,
              status: outcome[id] === undefined ? null : outcome[id],
              busy: busy[id] === true,
              dirty: dirtyOf(paths),
              onSave: () => commit(id, build),
              onRevert: () => revert(id, paths),
            })
          : null,
      )

      const groupLabel = (titleKey, noteKey) => h('div', {
        style: { gridColumn: '1 / -1', display: 'flex', flexDirection: 'column', gap: 2, padding: '4px 4px 0', minWidth: 0 },
        'data-cl-settings-group': titleKey,
      },
      h('h3', { style: { margin: 0, fontSize: 13, lineHeight: '18px', fontWeight: 650, color: 'var(--dsw-alias-label-primary, CanvasText)' } }, t(titleKey)),
      h('p', { style: { ...NOTE, margin: 0 } }, t(noteKey)))

      const readOnlyRow = (extraStyle) => ({
        ...inputStyle(true),
        color: 'var(--dsw-alias-label-secondary, GrayText)',
        ...extraStyle,
      })

      // Category rows: served values win (they carry the resolved order and the
      // deployed labels); the static ten are the fallback.
      //
      // `index` is the path segment, so it is built as a string and not as the
      // array position it came from: every settings path crosses the Host's
      // typert boundary, which types a path as `string[]` and refuses the whole
      // call before `edit()` ever runs when a segment arrives as a Number
      // (gateway/input-invalid). The Host's own path helpers read `"2"` as
      // index 2, so the string is the faithful spelling, not a workaround.
      const servedCategories = ready && Array.isArray(value?.categories) ? value.categories : undefined
      const categoryRows = servedCategories === undefined
        ? CATEGORY_ROWS.map((row, index) => ({
            index: String(index),
            id: row.id,
            // Bilingual, because a fallback page has no value to localize from
            // and a wrong-language guess would be worse than both at once.
            label: `${row.zh} / ${row.en}`,
            keywords: undefined,
          }))
        : servedCategories.map((row, index) => ({
            index: String(index),
            id: typeof row?.id === 'string' ? row.id : CATEGORY_ROWS[index]?.id ?? `category-${index}`,
            label: typeof row?.label === 'string' && row.label !== '' ? row.label : CATEGORY_ROWS[index]?.zh ?? row?.id ?? '',
            keywords: Array.isArray(row?.keywords) ? row.keywords.join(', ') : '',
          }))
      const categoryPaths = categoryRows.map(row => ['categories', row.index, 'keywords'])

      const rolePaths = [['roles']]
      const memoryPaths = [['memory']]
      const autoOnPaths = [['autoOn'], ['autoOnDirs']]
      const grantsPaths = [['actionGrants']]
      // 注入文件单独成卡，位于记忆与存储分组；撤销与脏标记跟着自己的路径走。
      const injectFilesPaths = [['injectFiles']]
      // 远端备份只展示 enabled / url / sealMode。timeoutMs、queueLimit、keyPath 是
      // 内部参数与安全考虑，配置键保留、页面不渲染。
      const remotePaths = [['remote', 'enabled'], ['remote', 'url'], ['remote', 'sealMode']]
      const frameworkPaths = FRAMEWORK_ROWS.map(key => ['framework', key])
      const personaPaths = [['persona']]
      const frameworkVersionPaths = [['frameworkVersion']]
      const docPaths = [['detailDoc']]
      const deskPanelPaths = [['deskPanel']]
      // The methodology path as text, not as a second copy of a literal: a served
      // value is the deployment's real path (it may well not be the packaged
      // default), and the constant only stands in while no mirror has answered.
      const servedDoc = ready ? textAt(value, ['detailDoc']) : undefined
      const methodPath = typeof servedDoc === 'string' && servedDoc !== '' ? servedDoc : METHOD_PATH_DEFAULT

      // 跨会话库的目录多行列表：草稿数组优先，否则用服务端的值。空数组合法。
      const dirsList = () => {
        if (Object.prototype.hasOwnProperty.call(edits, 'autoOnDirs')) {
          return Array.isArray(edits.autoOnDirs) ? edits.autoOnDirs : []
        }
        const served = textAt(value, ['autoOnDirs'])
        return Array.isArray(served) ? served : []
      }
      const setDirs = (next) => edit(['autoOnDirs'], next)
      const addDir = () => setDirs([...dirsList(), ''])
      const removeDir = (index) => setDirs(dirsList().filter((_, at) => at !== index))
      const updateDir = (index, text) => setDirs(dirsList().map((dir, at) => (at === index ? text : dir)))

      // L3 预授权范围：草稿数组优先，否则用服务端的值。空数组合法（= L3 全关）。
      // 与目录列表同一套交互（加号添加、行内删除），只是条目是行动种类名、
      // 不校验绝对路径——空行在收集时丢掉，不拦保存（见收集函数）。
      const grantsList = () => {
        if (Object.prototype.hasOwnProperty.call(edits, 'actionGrants')) {
          return Array.isArray(edits.actionGrants) ? edits.actionGrants : []
        }
        const served = textAt(value, ['actionGrants'])
        return Array.isArray(served) ? served : []
      }
      const setGrants = (next) => edit(['actionGrants'], next)
      const addGrant = () => setGrants([...grantsList(), ''])
      const removeGrant = (index) => setGrants(grantsList().filter((_, at) => at !== index))
      const updateGrant = (index, text) => setGrants(grantsList().map((scope, at) => (at === index ? text : scope)))

      // 注入文件的多行列表：与 autoOnDirs 同一套交互（加号添加、行内删除、空数组合法），
      // 只是不折尾部斜杠——文件路径折了就不是同一个文件。
      const filesList = () => {
        if (Object.prototype.hasOwnProperty.call(edits, 'injectFiles')) {
          return Array.isArray(edits.injectFiles) ? edits.injectFiles : []
        }
        const served = textAt(value, ['injectFiles'])
        return Array.isArray(served) ? served : []
      }
      const setFiles = (next) => edit(['injectFiles'], next)
      const addFile = () => setFiles([...filesList(), ''])
      const removeFile = (index) => setFiles(filesList().filter((_, at) => at !== index))
      const updateFile = (index, text) => setFiles(filesList().map((file, at) => (at === index ? text : file)))

      return h(
        'div',
        { 'data-cl-settings-page': props.mode === 'tab' ? 'tab' : 'section', style: PAGE },
        h('style', { 'data-cl-ui-style': 'settings' }, UI_CSS),
        h('header', { style: { gridColumn: '1 / -1', display: 'flex', flexDirection: 'column', gap: 5, padding: '6px 4px 10px', minWidth: 0 } },
          h('span', { style: { fontSize: 10, fontWeight: 700, letterSpacing: '0.14em', color: 'var(--dsw-alias-state-success-primary, #64816f)' } }, t('section.kicker')),
          h('h2', { style: { margin: 0, fontSize: 25, lineHeight: '1.2', fontWeight: 650, letterSpacing: '-0.025em' } }, t('section.title')),
          h('p', { style: { ...NOTE, margin: 0, maxWidth: 760 } }, t('section.intro')),
        ),

        status === 'unavailable'
          ? h(Card, { id: 'mirror', title: t('unavailable') },
              h('p', { style: NOTE }, t('form.unavailable')),
              h('p', { style: NOTE }, t('form.unavailableWhy')),
              h('p', { style: NOTE }, t('form.unavailableWhere')),
              h('pre', {
                'data-cl-skeleton': 'config',
                style: {
                  margin: 0,
                  padding: 10,
                  borderRadius: 8,
                  background: 'var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.08))',
                  border: '1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.32))',
                  fontSize: 11,
                  lineHeight: '16px',
                  whiteSpace: 'pre',
                  overflowX: 'auto',
                },
              }, CONFIG_SKELETON),
            )
          : status === 'loading'
            ? h(Card, { id: 'mirror', title: t('unavailable') }, h('p', { style: NOTE }, t('form.loading')))
            // 镜像就绪时不占卡：正常状态就是五张主卡，没有多余的一块"可写"说明。
            : null,

        groupLabel('settings.group.basic', 'settings.group.basicNote'),
        // 1. 运行状态 — 只读。开关按会话生效，住在会话日志里，全局页不能摆它。
        h(Card, { id: 'status', title: t('status.title'), note: t('status.note') },
          h('div', { 'data-cl-readonly': 'true', 'aria-readonly': 'true', style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10 } },
            h('span', { style: { display: 'inline-flex', alignItems: 'center', padding: '3px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.28))', color: 'var(--dsw-alias-label-secondary, GrayText)', fontSize: 11 } }, t('status.session')),
            h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary, GrayText)' } }, t('label')),
            h('code', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary, GrayText)' } }, '/life-ledger on | off | status'),
          ),
        ),

            card('roles', 'roles.title', 'roles.note', rolePaths, () => {
              if (!Object.prototype.hasOwnProperty.call(edits, 'roles')) return { ops: [], invalid: [] }
              const next = Array.isArray(edits.roles) ? edits.roles : []
              if (next.length === 0) return { ops: [], invalid: ['roles'] }
              return { ops: [{ op: 'set', path: ['roles'], value: next }], invalid: [] }
            }, [
              roleCheckbox({ t, path: 'roles', role: 'user', label: t('roles.user'), value, edits, edit, writable }),
              roleCheckbox({ t, path: 'roles', role: 'assistant', label: t('roles.assistant'), value, edits, edit, writable }),
            ]),


        // 4. 账桌面板 — 开关。关掉后账桌入口与页面不再出现。
        card('deskPanel', 'deskPanel.title', undefined, deskPanelPaths, () => {
          const ops = []
          const invalid = []
          if (Object.prototype.hasOwnProperty.call(edits, 'deskPanel')) {
            ops.push({ op: 'set', path: ['deskPanel'], value: edits.deskPanel === true })
          }
          return { ops, invalid }
        }, [
          h('div', { key: 'deskPanelFlags', style: { display: 'flex', flexDirection: 'column', gap: 6, flex: '1 1 180px' } },
            booleanRow({ t, field: 'deskPanel', label: t('deskPanel.enabled'), hint: t('deskPanel.enabledNote'), value, edits, edit, writable }),
          ),
        ]),

        // Long-term memory is a basic setting; directory auto-open has its own save group.
        card('memory', 'memory.title', undefined, memoryPaths, () => {
          if (!Object.prototype.hasOwnProperty.call(edits, 'memory')) return { ops: [], invalid: [] }
          return { ops: [{ op: 'set', path: ['memory'], value: edits.memory === true }], invalid: [] }
        }, [
          booleanRow({ t, field: 'memory', label: t('memory.memory'), hint: t('memory.memoryNote'), value, edits, edit, writable }),
        ]),

        groupLabel('settings.group.collect', 'settings.group.collectNote'),
        card('autoOn', 'collection.autoOn.title', 'collection.autoOn.note', autoOnPaths, () => {
          const ops = []
          const invalid = []
          if (Object.prototype.hasOwnProperty.call(edits, 'autoOn')) {
            ops.push({ op: 'set', path: ['autoOn'], value: edits.autoOn === true })
          }
          if (Object.prototype.hasOwnProperty.call(edits, 'autoOnDirs')) {
            const raw = Array.isArray(edits.autoOnDirs) ? edits.autoOnDirs : []
            const dirs = raw.map(dir => String(dir ?? '').trim()).filter(dir => dir !== '')
            const bad = dirs.filter(dir => !dir.startsWith('/'))
            if (bad.length > 0) invalid.push('autoOnDirs')
            else {
              const served = textAt(value, ['autoOnDirs'])
              const servedList = Array.isArray(served) ? served : []
              if (JSON.stringify(dirs) !== JSON.stringify(servedList)) {
                ops.push({ op: 'set', path: ['autoOnDirs'], value: dirs })
              }
            }
          }
          return { ops, invalid }
        }, [
          h('div', { key: 'autoOnFlags', style: { display: 'flex', flexDirection: 'column', gap: 6, flex: '1 1 180px' } },
            booleanRow({ t, field: 'autoOn', label: t('memory.autoOn'), hint: t('memory.autoOnNote'), value, edits, edit, writable }),
          ),
          h('div', { key: 'dirs', 'data-cl-dir-list': 'true', style: { flex: '1 1 100%', display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 } },
            h('span', { style: LABEL }, t('memory.autoOnDirs')),
            dirsList().map((dir, index) => h('div', { key: String(index), style: { display: 'flex', gap: 6, alignItems: 'center', minWidth: 0 } },
              h('input', {
                type: 'text',
                'data-cl-field': `autoOnDirs.${index}`,
                value: dir,
                disabled: !writable,
                placeholder: t('form.empty'),
                onChange: event => updateDir(index, event && event.target ? event.target.value : ''),
                style: { ...inputStyle(!writable), flex: '1 1 auto', minWidth: 0 },
              }),
              h('button', {
                type: 'button',
                'data-cl-dir-remove': String(index),
                'aria-label': t('memory.removeItem'),
                disabled: !writable,
                onClick: () => removeDir(index),
                style: BUTTON,
              }, '×'),
            )),
            h('button', {
              type: 'button',
              'data-cl-dir-add': 'true',
              disabled: !writable,
              onClick: addDir,
              style: { ...BUTTON, alignSelf: 'flex-start' },
            }, t('memory.addItem')),
          ),
        ]),
            card('injectFiles', 'memory.injectFiles', 'memory.injectFilesNote', injectFilesPaths, () => {
              if (!Object.prototype.hasOwnProperty.call(edits, 'injectFiles')) return { ops: [], invalid: [] }
              const raw = Array.isArray(edits.injectFiles) ? edits.injectFiles : []
              const files = raw.map(file => String(file ?? '').trim()).filter(file => file !== '')
              const bad = files.filter(file => !file.startsWith('/'))
              if (bad.length > 0) return { ops: [], invalid: ['injectFiles'] }
              const served = textAt(value, ['injectFiles'])
              const servedList = Array.isArray(served) ? served : []
              if (JSON.stringify(files) === JSON.stringify(servedList)) return { ops: [], invalid: [] }
              return { ops: [{ op: 'set', path: ['injectFiles'], value: files }], invalid: [] }
            }, [
              h('div', { key: 'files', 'data-cl-file-list': 'true', style: { flex: '1 1 100%', display: 'flex', flexDirection: 'column', gap: 6 } },
                filesList().map((file, index) => h('div', { key: `${index}`, style: { display: 'flex', gap: 6, alignItems: 'center' } },
                  h('input', {
                    type: 'text',
                    'data-cl-field': `injectFiles.${index}`,
                    value: file,
                    disabled: !writable,
                    placeholder: t('form.empty'),
                    onChange: event => updateFile(index, event && event.target ? event.target.value : ''),
                    style: { ...inputStyle(!writable), flex: '1 1 auto', minWidth: 0 },
                  }),
                  h('button', {
                    type: 'button',
                    'data-cl-file-remove': String(index),
                    'aria-label': t('memory.removeItem'),
                    disabled: !writable,
                    onClick: () => removeFile(index),
                    style: BUTTON,
                  }, '×'),
                )),
                h('button', {
                  type: 'button',
                  'data-cl-file-add': 'true',
                  'aria-label': t('memory.addFile'),
                  disabled: !writable,
                  onClick: addFile,
                  style: { ...BUTTON, alignSelf: 'flex-start' },
                }, '+'),
              ),
            ]),

        groupLabel('settings.group.security', 'settings.group.securityNote'),
        // 3. 远端备份 — 只展示 enabled / url / sealMode。timeoutMs、queueLimit、keyPath
        //    是内部参数与安全考虑（密钥路径不摆上设置页），配置键保留、页面不渲染。
        card('remote', 'remote.title', 'remote.note', remotePaths, () => {
          const ops = []
          const invalid = []
          const has = key => Object.prototype.hasOwnProperty.call(edits, key)
          if (has('remote.enabled')) {
            ops.push({ op: 'set', path: ['remote', 'enabled'], value: edits['remote.enabled'] === true })
          }
          if (has('remote.url')) {
            const next = String(edits['remote.url'] ?? '').trim()
            if (next !== (textAt(value, ['remote', 'url']) ?? '')) ops.push({ op: 'set', path: ['remote', 'url'], value: next })
          }
          if (has('remote.sealMode')) {
            const next = String(edits['remote.sealMode'] ?? '')
            if (next !== 'sealed' && next !== 'plain') invalid.push('remote.sealMode')
            else if (next !== textAt(value, ['remote', 'sealMode'])) ops.push({ op: 'set', path: ['remote', 'sealMode'], value: next })
          }
          return { ops, invalid }
        }, [
          h('div', { key: 'remoteFlags', style: { display: 'flex', flexDirection: 'column', gap: 6, flex: '1 1 180px' } },
            h('label', { style: { display: 'flex', alignItems: 'flex-start', gap: 8 } },
              h('input', {
                type: 'checkbox',
                'data-cl-field': 'remote.enabled',
                checked: Object.prototype.hasOwnProperty.call(edits, 'remote.enabled')
                  ? edits['remote.enabled'] === true
                  : textAt(value, ['remote', 'enabled']) === true,
                disabled: !writable,
                onChange: event => edit(['remote', 'enabled'], event && event.target ? event.target.checked === true : false),
                style: { marginTop: 3 },
              }),
              h('span', { style: { display: 'flex', flexDirection: 'column' } },
                h('span', { style: LABEL }, t('remote.enabled')),
                h('span', { style: HINT }, t('remote.enabledNote')),
              ),
            ),
          ),
          h(Field, { key: 'remoteUrl', wide: true, label: t('remote.url'), hint: t('remote.urlNote') }, h('input', {
            type: 'text',
            'data-cl-field': 'remote.url',
            value: shown(['remote', 'url'], textAt(value, ['remote', 'url']) ?? ''),
            placeholder: 'http://127.0.0.1:8000',
            disabled: !writable,
            onChange: event => edit(['remote', 'url'], event && event.target ? event.target.value : ''),
            style: inputStyle(!writable),
          })),
          h(Field, { key: 'remoteSeal', label: t('remote.sealMode'), hint: t('remote.sealModeNote') }, h('select', {
            'data-cl-field': 'remote.sealMode',
            value: shown(['remote', 'sealMode'], textAt(value, ['remote', 'sealMode']) ?? 'sealed'),
            disabled: !writable,
            onChange: event => edit(['remote', 'sealMode'], event && event.target ? event.target.value : ''),
            style: inputStyle(!writable),
          },
            h('option', { value: 'sealed' }, t('remote.sealSealed')),
            h('option', { value: 'plain' }, t('remote.sealPlain')),
          )),
        ]),

                // 5. L3 预授权范围 — 行动种类名多行列表（加号添加、行内删除）。
        //    空数组合法（= L3 全关）；登记只是允许过闸，执行仍要求可逆并留痕。
        card('grants', 'grants.title', 'grants.note', grantsPaths, () => {
          const ops = []
          const invalid = []
          if (Object.prototype.hasOwnProperty.call(edits, 'actionGrants')) {
            const raw = Array.isArray(edits.actionGrants) ? edits.actionGrants : []
            // 空行丢掉再比：摆着没填完就按保存，不该因为一个空行拦下整张卡。
            // 拦保存的只剩" served 值"对不上的情况——而服务端只认非空字符串，
            // 空行本来也落不进去，两边口径一致。
            const scopes = raw.map(scope => String(scope ?? '').trim()).filter(scope => scope !== '')
            const served = textAt(value, ['actionGrants'])
            const servedList = Array.isArray(served) ? served : []
            if (JSON.stringify(scopes) !== JSON.stringify(servedList)) {
              ops.push({ op: 'set', path: ['actionGrants'], value: scopes })
            }
          }
          return { ops, invalid }
        }, [
          h('div', { key: 'grants', 'data-cl-grant-list': 'true', style: { flex: '1 1 100%', display: 'flex', flexDirection: 'column', gap: 6 } },
            grantsList().map((scope, index) => h('div', { key: `${index}`, style: { display: 'flex', gap: 6, alignItems: 'center' } },
              h('input', {
                type: 'text',
                'data-cl-field': `actionGrants.${index}`,
                value: scope,
                disabled: !writable,
                placeholder: t('form.empty'),
                onChange: event => updateGrant(index, event && event.target ? event.target.value : ''),
                style: { ...inputStyle(!writable), flex: '1 1 auto', minWidth: 0 },
              }),
              h('button', {
                type: 'button',
                'data-cl-grant-remove': String(index),
                'aria-label': t('memory.removeItem'),
                disabled: !writable,
                onClick: () => removeGrant(index),
                style: BUTTON,
              }, '×'),
            )),
            h('button', {
              type: 'button',
              'data-cl-grant-add': 'true',
              'aria-label': t('memory.addScope'),
              disabled: !writable,
              onClick: addGrant,
              style: { ...BUTTON, alignSelf: 'flex-start' },
            }, '+'),
          ),
        ]),

        // 6. 数据进出口 — 只读指引。导出/导回/审计都在会话命令里做，
        //    设置页不摆按钮：导出是大段 JSON，下载链路没经过浏览器验证，
        //    先把命令和上限写清楚，比摆一个没验过的按钮诚实。
        h(Card, { id: 'data', title: t('data.title') },
          h('div', { style: { flex: '1 1 100%', display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12, color: 'var(--dsw-alias-label-secondary, GrayText)' } },
            h('p', { key: 'export', style: { margin: 0 } }, h('code', { style: { fontFamily: 'monospace' } }, '/life-ledger export'), ` ${t('data.exportHint')}`),
            h('p', { key: 'import', style: { margin: 0 } }, h('code', { style: { fontFamily: 'monospace' } }, '/life-ledger import'), ` ${t('data.importHint')}`),
            h('p', { key: 'audit', style: { margin: 0 } }, h('code', { style: { fontFamily: 'monospace' } }, '/life-ledger audit'), ` ${t('data.auditHint')}`),
            h('p', { key: 'search', style: { margin: 0 } }, h('code', { style: { fontFamily: 'monospace' } }, '/life-ledger search'), ` ${t('data.searchHint')}`),
          ),
        ),

        // 7. 完整规则书 — 一行指针。按需查阅，不进上下文；路径配置在高级区。
        h(Card, { id: 'doc', title: t('doc.title'), note: t('doc.note') },
          h('div', { style: { flex: '1 1 100%', fontSize: 12, color: 'var(--dsw-alias-label-secondary, GrayText)' } },
            t('doc.method'),
            h('code', { 'data-cl-link': 'method', style: { fontFamily: 'monospace' } }, methodPath),
          ),
        ),

        // 高级折叠区（默认合上）：分类关键词表、注入框架文本与方法论文档路径。
        // 这些内容会改变识别规则或方法口径，保留原有风险提示与独立保存机制。
        h('section', { 'data-cl-advanced': 'true', style: { gridColumn: '1 / -1', border: 0, borderTop: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.24))', borderRadius: 0, padding: '18px 4px 12px', background: 'transparent', minWidth: 0 } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h('button', {
              type: 'button',
              'data-cl-advanced-toggle': 'true',
              'aria-expanded': advancedOpen,
              'aria-controls': 'cl-advanced-content',
              onClick: () => setAdvancedOpen(prev => !prev),
              style: { ...BUTTON, background: 'transparent', border: 'none', padding: 0, fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary, CanvasText)', display: 'flex', alignItems: 'center', gap: 6 },
            },
              h('span', { style: { display: 'inline-block', transition: 'transform 120ms', transform: advancedOpen ? 'rotate(90deg)' : 'none' } }, '▸'),
              t('advanced.title'),
            ),
          ),
          h('p', { style: { ...NOTE, margin: '6px 0 0' } }, t('advanced.warning')),
          advancedOpen ? h('div', { id: 'cl-advanced-content', style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 320px), 1fr))', gap: 12, marginTop: 14, minWidth: 0 } },
            card('categories', 'categories.title', 'categories.note', categoryPaths, () => {
              const ops = []
              const invalid = []
              for (const row of categoryRows) {
                const path = ['categories', row.index, 'keywords']
                const current = row.keywords
                if (!Object.prototype.hasOwnProperty.call(edits, path.join('.'))) continue
                const next = splitList(edits[path.join('.')])
                if (JSON.stringify(next) === JSON.stringify(splitList(current))) continue
                ops.push({ op: 'set', path, value: next })
              }
              return { ops, invalid }
            }, categoryRows.map(row => h(Field, {
              key: row.id,
              label: `${row.label} · ${row.id}`,
              hint: t('categories.row'),
            }, h('input', {
              type: 'text',
              'data-cl-field': `categories.${row.index}.keywords`,
              value: shown(['categories', row.index, 'keywords'], row.keywords ?? ''),
              placeholder: t('form.empty'),
              disabled: !writable,
              onChange: event => edit(['categories', row.index, 'keywords'], event && event.target ? event.target.value : ''),
              style: inputStyle(!writable),
            })))),
            card('framework', 'framework.title', 'framework.note', frameworkPaths, () => {
              const ops = []
              const invalid = []
              for (const key of FRAMEWORK_ROWS) {
                const path = ['framework', key]
                if (!Object.prototype.hasOwnProperty.call(edits, path.join('.'))) continue
                const next = String(edits[path.join('.')]).trim()
                if (next === '') {
                  invalid.push(path.join('.'))
                  continue
                }
                ops.push({ op: 'set', path, value: next })
              }
              return { ops, invalid }
            }, FRAMEWORK_ROWS.map(key => h(Field, {
              key,
              wide: true,
              label: t(`framework.${key}`),
            }, h('textarea', {
              rows: key === 'identity' ? 2 : 3,
              'data-cl-field': `framework.${key}`,
              value: shown(['framework', key], textAt(value, ['framework', key]) ?? ''),
              disabled: !writable,
              onChange: event => edit(['framework', key], event && event.target ? event.target.value : ''),
              style: { ...inputStyle(!writable), resize: 'vertical', fontFamily: 'inherit' },
            })))),
            card('method', 'method.title', 'method.note', docPaths, () => {
              const ops = []
              const invalid = []
              const path = ['detailDoc']
              const current = textAt(value, path) ?? ''
              if (Object.prototype.hasOwnProperty.call(edits, 'detailDoc')) {
                const next = String(edits.detailDoc).trim()
                if (next === '') invalid.push('detailDoc')
                else if (next !== current) ops.push({ op: 'set', path, value: next })
              }
              return { ops, invalid }
            }, [
              h(Field, { key: 'detailDoc', label: t('method.detailDoc'), hint: t('method.detailDocNote') }, h('input', {
                type: 'text',
                'data-cl-field': 'detailDoc',
                value: shown(['detailDoc'], textAt(value, ['detailDoc']) ?? ''),
                placeholder: METHOD_PATH_DEFAULT,
                disabled: !writable,
                onChange: event => edit(['detailDoc'], event && event.target ? event.target.value : ''),
                style: inputStyle(!writable),
              })),
            ]),
            card('persona', 'persona.title', 'persona.note', personaPaths, () => {
              if (!Object.prototype.hasOwnProperty.call(edits, 'persona')) return { ops: [], invalid: [] }
              const next = String(edits.persona ?? '')
              if (!PERSONA_OPTIONS.some(option => option.id === next)) return { ops: [], invalid: ['persona'] }
              if (next === textAt(value, ['persona'])) return { ops: [], invalid: [] }
              return { ops: [{ op: 'set', path: ['persona'], value: next }], invalid: [] }
            }, [
              h(Field, { key: 'persona', label: t('persona.title') }, h('select', {
                'data-cl-field': 'persona',
                value: shown(['persona'], textAt(value, ['persona']) ?? 'secretary'),
                disabled: !writable,
                onChange: event => edit(['persona'], event && event.target ? event.target.value : ''),
                style: inputStyle(!writable),
              }, PERSONA_OPTIONS.map(option => h('option', { key: option.id, value: option.id }, t(option.labelKey))))),
            ]),
            card('frameworkVersion', 'frameworkVersion.title', 'frameworkVersion.note', frameworkVersionPaths, () => {
              if (!Object.prototype.hasOwnProperty.call(edits, 'frameworkVersion')) return { ops: [], invalid: [] }
              const next = String(edits.frameworkVersion ?? '').trim()
              if (!FRAMEWORK_VERSION_PATTERN.test(next)) return { ops: [], invalid: ['frameworkVersion'] }
              if (next === textAt(value, ['frameworkVersion'])) return { ops: [], invalid: [] }
              return { ops: [{ op: 'set', path: ['frameworkVersion'], value: next }], invalid: [] }
            }, [
              h(Field, { key: 'frameworkVersion', label: t('frameworkVersion.title') }, h('input', {
                type: 'text',
                'data-cl-field': 'frameworkVersion',
                value: shown(['frameworkVersion'], textAt(value, ['frameworkVersion']) ?? ''),
                placeholder: '1.0.0',
                disabled: !writable,
                onChange: event => edit(['frameworkVersion'], event && event.target ? event.target.value : ''),
                style: inputStyle(!writable),
              })),
            ]),
          ) : null,
        ),
      )
    }

    /** One boolean row backed by the draft map (checkbox pairs share a card save). */
    function booleanRow(props) {
      const { t, field, label, hint, value, edits, edit, writable } = props
      const current = value !== undefined && typeof value === 'object' ? value[field] === true : false
      const checked = Object.prototype.hasOwnProperty.call(edits, field) ? edits[field] === true : current
      return h('label', { style: { display: 'flex', alignItems: 'flex-start', gap: 8 } },
        h('input', {
          type: 'checkbox',
          'data-cl-field': field,
          checked,
          disabled: !writable,
          onChange: event => edit([field], event && event.target ? event.target.checked === true : false),
          style: { marginTop: 3 },
        }),
        h('span', { style: { display: 'flex', flexDirection: 'column' } },
          h('span', { style: LABEL }, label),
          hint === undefined ? null : h('span', { style: HINT }, hint),
        ),
      )
    }

    /** One `roles` checkbox; the pair is written as a single array field. */
    function roleCheckbox(props) {
      const { path, role, label, value, edits, edit, writable } = props
      const current = Array.isArray(textAt(value, [path])) ? textAt(value, [path]) : null
      const draft = Object.prototype.hasOwnProperty.call(edits, path) ? edits[path] : undefined
      const list = Array.isArray(draft) ? draft : (current ?? [])
      return h('label', { key: role, style: { display: 'flex', alignItems: 'center', gap: 8, flex: '1 1 140px' } },
        h('input', {
          type: 'checkbox',
          'data-cl-field': `${path}.${role}`,
          checked: list.includes(role),
          disabled: !writable,
          onChange: (event) => {
            const on = event && event.target ? event.target.checked === true : false
            const base = Array.isArray(draft) ? draft : (current ?? [])
            const next = on ? [...new Set([...base, role])] : base.filter(item => item !== role)
            edit([path], next)
          },
          style: { margin: 0 },
        }),
        h('span', { style: LABEL }, label),
      )
    }

    /**
     * 把宿主渲染好的账桌正文按三个抬头切开。
     *
     * 面板不自己算账：本子在宿主手上（`life_ledger_tasks` 域），浏览器这半边拿不到。
     * 宿主念一份正文，面板只负责排版——所以账在哪里改都是一处，面板永远和宿主说一样的
     * 话。切不出来（老宿主、坏输出）时整段原样放进第一块，不吞。
     *
     * @param {string} text - `/life-ledger desk` 的输出。
     * @returns {{owe: string[], record: string[], account: string[]}} 三段的行。
     */
    function parseDesk(text) {
      const blocks = { owe: [], record: [], account: [] }
      let current = null
      for (const raw of String(text === undefined || text === null ? '' : text).split('\n')) {
        const line = raw.replace(/\s+$/u, '')
        if (line === '【欠账】') {
          current = blocks.owe
          continue
        }
        if (line === '【案底】') {
          current = blocks.record
          continue
        }
        if (line === '【赏罚】') {
          current = blocks.account
          continue
        }
        if (line !== '') {
          if (current === null) blocks.owe.push(line)
          else current.push(line)
        }
      }
      return blocks
    }

    /** 一行 `- 逾期｜差事｜时限｜…` 切成字段；句首那个列表点是排版记号，不是字段。 */
    function deskFields(line) {
      return String(line).replace(/^[-·•]\s*/u, '').split('｜').map(field => field.trim())
    }

    /**
     * 欠账一行 → 结构化的一条。
     *
     * 宿主的字段是位置制：`状态｜差事｜[原话]｜时限｜还剩多久`。原话是可选那一格——
     * 本子上有（`task.quote`），念不念在宿主，所以这里按格数认：三格=没有原话，四格起=
     * 第二格是原话。认出来的字段只用来摆，面板不替宿主编任何一格。
     *
     * @param {string} line - 宿主正文的一行。
     * @returns {{fields: string[], state: string, content: string, quote: string, deadline: string, left: string, late: boolean}} 一条欠账。
     */
    function oweOf(line) {
      const fields = deskFields(line)
      const rest = fields.slice(1)
      const withQuote = rest.length >= 4
      const left = withQuote ? rest.slice(3).join('｜') : (rest[2] ?? '')
      return {
        fields,
        state: fields[0] ?? '',
        content: rest[0] ?? '',
        quote: withQuote ? (rest[1] ?? '') : '',
        deadline: withQuote ? (rest[2] ?? '') : (rest[1] ?? ''),
        left,
        // 状态词与"已逾期"两处任一成立都算逾期：改过口、扫描还没跑到，也不许念成没欠。
        late: /逾期/u.test(fields[0] ?? '') || /^已逾期/u.test(left),
      }
    }

    /** 案底一行 → 结构化的一条：何时、错在哪、她判了什么（判词里那个箭头把两半切开）。 */
    function caseOf(line) {
      const fields = deskFields(line)
      const verdict = fields.slice(2).join('｜')
      const cut = verdict.indexOf('→')
      return {
        fields,
        time: fields[0] ?? '',
        caseType: fields[1] ?? '',
        reason: cut === -1 ? verdict : verdict.slice(0, cut).trim(),
        judgement: cut === -1 ? '' : verdict.slice(cut + 1).trim(),
      }
    }

    /**
     * 赏罚一行 → 结构化的一条：何时、流水摘要、加减分、余额。
     *
     * 余额夹在宿主摘要的尾巴上（`… -2，余额 12`），取出来是给块顶那一个数用的；这一行
     * 没有余额就把 `balance` 留成 null，不拿别处的旧值顶上此刻的账。
     *
     * @param {string} line - 宿主正文的一行。
     * @returns {{fields: string[], time: string, summary: string, delta: string, balance: number|null}} 一条流水。
     */
    function flowOf(line) {
      const fields = deskFields(line)
      let summary = fields.slice(1).join('｜')
      let balance = null
      const tail = /[，,]\s*余额\s*(-?\d+)\s*$/u.exec(summary)
      if (tail !== null) {
        balance = Number(tail[1])
        summary = summary.slice(0, tail.index).trim()
      }
      const delta = /([+-]\d+)\s*$/u.exec(summary)
      return {
        fields,
        time: fields[0] ?? '',
        summary: delta === null ? summary : summary.slice(0, delta.index).trim(),
        delta: delta === null ? '' : delta[1],
        balance,
      }
    }

    const DESK_STYLE = {
      page: { display: 'flex', flexDirection: 'column', gap: 16, width: '100%', height: '100%', minHeight: 0, overflowY: 'auto', maxWidth: 1180, margin: '0 auto', padding: '20px clamp(12px, 2.8vw, 26px) 28px', minWidth: 0, boxSizing: 'border-box', color: 'var(--dsw-alias-label-primary, CanvasText)', fontSize: 13, lineHeight: '1.55' },
      subPage: { display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0, width: '100%', padding: 0, boxSizing: 'border-box' },
      brandHeader: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap', minWidth: 0 },
      brand: { display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 },
      kicker: { fontSize: 10, lineHeight: '14px', fontWeight: 700, letterSpacing: '0.14em', color: 'var(--dsw-alias-state-success-primary, #64816f)' },
      title: { fontSize: 25, lineHeight: '1.2', fontWeight: 650, letterSpacing: '-0.025em', margin: 0, color: 'var(--dsw-alias-label-primary, CanvasText)' },
      note: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary, GrayText)', margin: 0, maxWidth: 720 },
      head: { display: 'flex', alignItems: 'center', gap: 10, justifyContent: 'space-between', flexWrap: 'wrap' },
      statusPill: { display: 'inline-flex', alignItems: 'center', gap: 6, padding: '5px 9px', borderRadius: 999, border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.3))', background: 'var(--dsw-alias-bg-layer-1, transparent)', color: 'var(--dsw-alias-label-secondary, GrayText)', fontSize: 11, lineHeight: '16px', whiteSpace: 'nowrap' },
      statusDot: { width: 6, height: 6, borderRadius: '50%', background: 'var(--dsw-alias-state-success-primary, #64816f)', flex: 'none' },
      metrics: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 142px), 1fr))', gap: 10, minWidth: 0 },
      metric: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, padding: '13px 14px', border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.26))', borderRadius: 11, background: 'var(--dsw-alias-bg-layer-1, transparent)' },
      metricLabel: { fontSize: 11, lineHeight: '16px', color: 'var(--dsw-alias-label-secondary, GrayText)' },
      metricValue: { fontSize: 27, lineHeight: '30px', fontWeight: 650, letterSpacing: '-0.03em', fontVariantNumeric: 'tabular-nums', color: 'var(--dsw-alias-label-primary, CanvasText)' },
      tabBar: { display: 'flex', alignItems: 'center', gap: 4, overflowX: 'auto', overflowY: 'hidden', minWidth: 0, padding: '0 0 7px', borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.25))', scrollbarWidth: 'thin' },
      tabButton: { flex: '0 0 auto', border: '1px solid transparent', borderRadius: 8, background: 'transparent', color: 'var(--dsw-alias-label-secondary, GrayText)', padding: '7px 11px', font: 'inherit', fontSize: 12, lineHeight: '18px', cursor: 'pointer', whiteSpace: 'nowrap' },
      tabActive: { color: 'var(--dsw-alias-label-primary, CanvasText)', background: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.1))', borderColor: 'var(--dsw-alias-border-l2, rgba(128,128,128,0.3))', fontWeight: 600 },
      tabPanel: { minWidth: 0, outline: 'none' },
      tabContent: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 330px), 1fr))', gap: 14, alignItems: 'start', minWidth: 0 },
      block: { border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.26))', borderRadius: 12, padding: '14px 15px', minWidth: 0, background: 'var(--dsw-alias-bg-layer-1, transparent)' },
      blockTitle: { fontSize: 13, lineHeight: '18px', fontWeight: 650, margin: '0 0 12px', color: 'var(--dsw-alias-label-primary, CanvasText)' },
      line: { fontSize: 12, lineHeight: '19px', margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
      button: { fontSize: 12, lineHeight: '18px', padding: '7px 11px', minHeight: 32, borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.32))', background: 'var(--dsw-alias-bg-layer-1, transparent)', color: 'var(--dsw-alias-label-primary, CanvasText)', cursor: 'pointer', fontWeight: 550 },
      status: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary, #bd6262)', margin: 0, overflowWrap: 'anywhere' },
      rows: { display: 'flex', flexDirection: 'column', gap: 0, minWidth: 0 },
      brainRow: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', minWidth: 0, padding: '10px 0', borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.18))' },
      brainMain: { flex: '1 1 180px', minWidth: 0, fontSize: 12, lineHeight: '19px', overflowWrap: 'anywhere' },
      brainMeta: { flex: '0 1 auto', maxWidth: '100%', fontSize: 10, lineHeight: '16px', padding: '2px 7px', borderRadius: 999, background: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.1))', color: 'var(--dsw-alias-label-secondary, GrayText)', overflowWrap: 'anywhere' },
      empty: { margin: 0, padding: '14px 12px', border: '1px dashed var(--dsw-alias-border-l2, rgba(128,128,128,0.3))', borderRadius: 9, fontSize: 12, color: 'var(--dsw-alias-label-tertiary, GrayText)', textAlign: 'center' },
      oweRow: { display: 'flex', flexDirection: 'column', gap: 5, padding: '11px 0 11px 11px', borderLeft: '2px solid transparent', minWidth: 0 },
      oweRowLate: { borderLeftColor: 'var(--dsw-alias-state-error-primary, #bd6262)' },
      oweHead: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', minWidth: 0 },
      badge: { fontSize: 10, lineHeight: '16px', padding: '1px 7px', borderRadius: 999, border: '1px solid currentColor', whiteSpace: 'nowrap' },
      badgeLate: { color: 'var(--dsw-alias-state-error-primary, #bd6262)' },
      badgeQuiet: { color: 'var(--dsw-alias-label-secondary, GrayText)' },
      oweContent: { fontSize: 13, lineHeight: '20px', fontWeight: 600, minWidth: 0, overflowWrap: 'anywhere' },
      meta: { display: 'flex', gap: 10, flexWrap: 'wrap', fontSize: 11, lineHeight: '16px', color: 'var(--dsw-alias-label-secondary, GrayText)' },
      metaLate: { color: 'var(--dsw-alias-state-error-primary, #bd6262)' },
      quote: { fontSize: 12, lineHeight: '18px', margin: '3px 0 0', color: 'var(--dsw-alias-label-secondary, GrayText)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
      timeline: { display: 'flex', flexDirection: 'column', gap: 0 },
      caseRow: { position: 'relative', display: 'flex', flexDirection: 'column', gap: 5, padding: '3px 0 14px 14px', marginLeft: 3, borderLeft: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.4))', minWidth: 0 },
      dot: { position: 'absolute', left: -4, top: 9, width: 7, height: 7, borderRadius: 5, background: 'var(--dsw-alias-label-tertiary, GrayText)' },
      caseHead: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', minWidth: 0 },
      stamp: { fontSize: 10, lineHeight: '16px', color: 'var(--dsw-alias-label-secondary, GrayText)', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
      kind: { fontSize: 10, lineHeight: '16px', padding: '1px 7px', borderRadius: 999, background: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.12))', color: 'var(--dsw-alias-label-secondary, GrayText)', whiteSpace: 'nowrap' },
      verdict: { fontSize: 12, lineHeight: '19px', margin: 0, overflowWrap: 'anywhere' },
      reason: { color: 'var(--dsw-alias-label-secondary, GrayText)' },
      score: { display: 'flex', flexDirection: 'column', minWidth: 0 },
      ballast: { display: 'flex', alignItems: 'baseline', gap: 9, margin: '0 0 10px', flexWrap: 'wrap' },
      ballastLabel: { fontSize: 11, lineHeight: '16px', color: 'var(--dsw-alias-label-secondary, GrayText)' },
      ballastValue: { fontSize: 30, lineHeight: '34px', fontWeight: 650, letterSpacing: '-0.03em', fontVariantNumeric: 'tabular-nums' },
      caption: { fontSize: 11, lineHeight: '16px', margin: '0 0 5px', color: 'var(--dsw-alias-label-secondary, GrayText)' },
      flow: { display: 'flex', flexDirection: 'column', gap: 0 },
      flowRow: { display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: '4px 10px', padding: '8px 0', borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.18))', fontSize: 12, lineHeight: '18px', minWidth: 0 },
      flowText: { flex: '1 1 150px', minWidth: 0, overflowWrap: 'anywhere' },
      plus: { color: 'var(--dsw-alias-state-success-primary, #64816f)', fontVariantNumeric: 'tabular-nums', fontWeight: 650, whiteSpace: 'nowrap' },
      minus: { color: 'var(--dsw-alias-state-error-primary, #bd6262)', fontVariantNumeric: 'tabular-nums', fontWeight: 650, whiteSpace: 'nowrap' },
    }

    /**
     * 账桌：欠账 / 案底 / 赏罚，全只读。
     *
     * 三个块永远都在——没有内容也留抬头和一句"没东西"，因为"这一块空着"和"这一块读不
     * 出来"是两件事，不能长得一样。
     *
     * @param {object} props - 注入的 `t` / `readDesk`，加标准的 `useSessions`。
     * @returns {object} React 树。
     */
    function LifeLedgerDeskPanel(props) {
      const { t, useSessions, readDesk, readBrain, form } = props
      // 账桌面板开关（Config.deskPanel）：关掉时整页不显示账，只说明它被关了。
      // 判定放在所有 hooks 之前，但不在它们中间提前 return——React 的 hook 顺序
      // 必须跨渲染稳定，所以 `deskOn` 只在最后的返回值上做选择。
      const snapshot = useSnapshot(form)
      const deskValue = snapshot && snapshot.status === 'ready' ? snapshot.value : undefined
      const deskOn = deskValue === undefined || deskValue.deskPanel !== false
      // 最近一个会话：宿主列表按最近排，账桌念的就是它那一桌。
      const sessionId = typeof useSessions === 'function'
        ? useSessions(state => (state !== undefined && Array.isArray(state.ids) && state.ids.length > 0 ? state.ids[0] : undefined))
        : undefined
      const [phase, setPhase] = React.useState({ status: 'idle', text: '', error: null })
      // 大脑视图：结构化数据（desk-json）。与正文那一路各自加载、各自失败——
      // JSON 通道坏了不该让文字账桌也变空白。
      const [brain, setBrain] = React.useState({ status: 'idle', data: null, error: null })
      const [brainTab, setBrainTab] = React.useState('overview')
      // 注入面是父级每次渲染现拼的一份对象，`readDesk` 的引用不保证跨渲染不变。放进
      // ref 里取，effect 就只跟会话走——否则父级每渲染一次就查一次账，等于自己刷自己。
      const readLatest = React.useRef(readDesk)
      readLatest.current = readDesk
      const readBrainLatest = React.useRef(readBrain)
      readBrainLatest.current = readBrain
      const alive = React.useRef(true)
      React.useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])
      const load = () => {
        if (typeof sessionId !== 'string' || sessionId === '') {
          setPhase({ status: 'empty', text: '', error: null })
          return
        }
        setPhase(previous => ({ status: 'loading', text: previous.text, error: null }))
        Promise.resolve(readLatest.current(sessionId)).then(
          result => {
            if (!alive.current) return
            if (result !== undefined && result.ok === true) setPhase({ status: 'ready', text: String(result.text ?? ''), error: null })
            else setPhase({ status: 'failed', text: '', error: String((result && result.error) ?? t('desk.failed', { reason: '?' })) })
          },
          error => {
            if (!alive.current) return
            setPhase({ status: 'failed', text: '', error: String(error && error.message ? error.message : error) })
          },
        )
      }
      /** 拉结构化数据。失败只记在自己那一路，不污染文字账桌。 */
      const loadBrain = () => {
        if (typeof sessionId !== 'string' || sessionId === '') {
          setBrain({ status: 'empty', data: null, error: null })
          return
        }
        setBrain(previous => ({ status: 'loading', data: previous.data, error: null }))
        Promise.resolve(readBrainLatest.current(sessionId)).then(
          result => {
            if (!alive.current) return
            if (result !== undefined && result.ok === true) setBrain({ status: 'ready', data: result.data ?? null, error: null })
            else setBrain({ status: 'failed', data: null, error: String((result && result.error) ?? '?') })
          },
          error => {
            if (!alive.current) return
            setBrain({ status: 'failed', data: null, error: String(error && error.message ? error.message : error) })
          },
        )
      }
      React.useEffect(load, [sessionId])
      React.useEffect(loadBrain, [sessionId])

      const blocks = parseDesk(phase.text)
      const reading = phase.status === 'idle' || phase.status === 'loading'
      /** 宿主的两个状态词换成本页字典；别的词原样照摆，不替它改口。 */
      const stateWord = word => (word === '逾期' ? t('desk.owe.overdue') : word === '在盯' ? t('desk.owe.watching') : word)
      const emptyOf = key => h('p', { style: DESK_STYLE.empty, 'data-cl-empty': key }, reading ? t('desk.loading') : t('desk.empty'))
      const brainReading = brain.status === 'idle' || brain.status === 'loading'
      const emptyBrainOf = key => h('p', { style: DESK_STYLE.empty, 'data-cl-empty': key }, brainReading ? t('desk.loading') : t('desk.empty'))
      // 宿主多说的一句整话（"没欠着。""读到的是几点那份"）没有字段，就当说明原样摆，
      // 不硬塞进一条差事的模子里，也不吞。
      const noteOf = (key, line, index) => h('p', { key: `${key}-${index}`, style: DESK_STYLE.line }, line)

      // 欠账：顺序沿用宿主（逾期在前、待办在后），逾期那条红标打头；每条摆出差事本身、
      // 时限、还剩多久，宿主念了原话就把原话摆出来。
      const oweRow = (line, index) => {
        const row = oweOf(line)
        if (row.fields.length < 2) return noteOf('owe', line, index)
        return h('div', {
          key: `owe-${index}`,
          style: row.late ? { ...DESK_STYLE.oweRow, ...DESK_STYLE.oweRowLate } : DESK_STYLE.oweRow,
          'data-cl-owe': row.late ? 'late' : 'watching',
        },
        h('div', { style: DESK_STYLE.oweHead },
          h('span', { style: row.late ? { ...DESK_STYLE.badge, ...DESK_STYLE.badgeLate } : { ...DESK_STYLE.badge, ...DESK_STYLE.badgeQuiet } }, stateWord(row.state)),
          h('span', { style: DESK_STYLE.oweContent }, row.content)),
        row.deadline === '' && row.left === ''
          ? null
          : h('div', { style: DESK_STYLE.meta },
            // 宿主说"不限时"时那一格本身就是答案，再加个"时限"就成了"时限 不限时"。
            row.deadline === '' ? null : h('span', null, row.deadline.startsWith('不限') ? row.deadline : `${t('desk.owe.deadline')} ${row.deadline}`),
            row.left === '' ? null : h('span', { style: row.late ? DESK_STYLE.metaLate : undefined }, row.left)),
        row.quote === '' ? null : h('p', { style: DESK_STYLE.quote }, `${t('desk.owe.quote')}「${row.quote}」`),
        )
      }

      // 案底：一条一行的时间线——何时、错在哪（懒 / 坏 / 拖）、她判了什么。
      const caseRow = (line, index) => {
        const row = caseOf(line)
        if (row.fields.length < 2) return noteOf('case', line, index)
        return h('div', { key: `case-${index}`, style: DESK_STYLE.caseRow },
          h('span', { style: DESK_STYLE.dot, 'aria-hidden': true }),
          h('div', { style: DESK_STYLE.caseHead },
            h('span', { style: DESK_STYLE.stamp }, row.time),
            row.caseType === '' ? null : h('span', { style: DESK_STYLE.kind }, row.caseType)),
          h('p', { style: DESK_STYLE.verdict },
            row.reason === '' ? null : h('span', { style: row.judgement === '' ? undefined : DESK_STYLE.reason }, row.reason),
            row.judgement === '' ? null : h('span', null, `${row.reason === '' ? '' : ' → '}${t('desk.case.judged')} ${row.judgement}`)))
      }

      // 赏罚：头顶一个余额数，底下最近流水；加减分是宿主给的那一格，罚红赏绿。
      const flowRow = (line, index) => {
        const row = flowOf(line)
        if (row.fields.length < 2) return noteOf('account', line, index)
        return h('div', { key: `flow-${index}`, style: DESK_STYLE.flowRow },
          h('span', { style: DESK_STYLE.stamp }, row.time),
          h('span', { style: DESK_STYLE.flowText }, row.summary),
          row.delta === '' ? null : h('span', { style: row.delta.startsWith('+') ? DESK_STYLE.plus : DESK_STYLE.minus }, row.delta))
      }
      const flowRows = blocks.account.map(flowOf).filter(row => row.fields.length >= 2)
      // 最近的流水排在最前面（宿主就是这么念的），所以第一行带余额的那条就是账上最近说过的那个数。
      const balance = flowRows.reduce((found, row) => (found === null && row.balance !== null ? row.balance : found), null)

      const block = (key, titleKey, children) => h('section', { key, style: { ...DESK_STYLE.block, gridColumn: ['overview', 'memory', 'audit'].includes(key) ? '1 / -1' : undefined }, 'data-cl-desk': key },
        h('h3', { style: DESK_STYLE.blockTitle }, t(titleKey)),
        children,
      )

      // ── 大脑视图 ──────────────────────────────────────────────
      // 结构化脑视图分成七个可切换区域；生活台账单独挂在最后一个标签里。
      // 数据来自 `desk-json`，与上面那份文字账桌互不影响——一路坏了另一路照样显示。
      const raw = brain.data
      const brainRow = (key, main, meta) => h('div', { key, style: DESK_STYLE.brainRow, 'data-cl-brain': key }, h('div', { style: DESK_STYLE.brainMain }, main), meta === undefined ? null : h('span', { style: DESK_STYLE.brainMeta }, meta))

      const cognitionRows = Array.isArray(raw && raw.cognitions) ? raw.cognitions : []
      const goalRows = Array.isArray(raw && raw.goals) ? raw.goals : []
      const driftRows = Array.isArray(raw && raw.drifts) ? raw.drifts : []
      const candidateRows = Array.isArray(raw && raw.candidates) ? raw.candidates : []
      const actionRows = Array.isArray(raw && raw.actions) ? raw.actions : []
      // 差事本：desk-json 整包里本来就有（payload.tasks），之前这一页没摆——
      // 任务中心与行动中心的数据早到了，缺的是两块排版，不是数据口（§8 路由评估同理）。
      const taskRows = Array.isArray(raw && raw.tasks) ? raw.tasks : []
      const brainStats = (raw && raw.stats) || {}
      // 记忆与审计：PR #17 起宿主在 desk-json 里给数据，这一页只排版。
      // 缺了就是空（老宿主/坏块），不 whole 页报错——与上面各块同一口径。
      const memoryView = (raw && raw.memory) || {}
      const memoryRows = Array.isArray(memoryView.recent) ? memoryView.recent : []
      const memoryCats = memoryView.byCategory !== null && typeof memoryView.byCategory === 'object' && !Array.isArray(memoryView.byCategory)
        ? memoryView.byCategory
        : {}
      const auditView = (raw && raw.audit) || null
      const auditActions = (auditView && auditView.actions) || {}
      const auditRecent = Array.isArray(auditActions.recent) ? auditActions.recent : []
      const auditByStatus = auditActions.byStatus !== null && typeof auditActions.byStatus === 'object' && !Array.isArray(auditActions.byStatus)
        ? auditActions.byStatus
        : {}
      const auditRevisions = (auditView && Array.isArray(auditView.revisions)) ? auditView.revisions : []
      // 水位行：服务端算好的中英两句（narrative 同例：数据，不是 chrome，零新键）。
      // null（库不可用时）就不显，计数行照摆。
      const auditWatermark = (auditView !== null && typeof auditView.watermark === 'object' && auditView.watermark !== null)
        ? auditView.watermark
        : null
      // 总览：八个视图之首。宿主给计数 + 要紧事，null 就是那一路坏了——
      // 显失败行，不冒充"一切正常"。
      const overviewView = (raw && raw.overview) || null
      const urgentRows = (overviewView && Array.isArray(overviewView.urgent)) ? overviewView.urgent : []
      const driftKind = kind => (kind === 'overdue' ? t('desk.brain.overdue')
        : kind === 'closing' ? t('desk.brain.closing') : t('desk.brain.stalled'))

      const cognitionKind = kind => (kind === 'confirmed' ? t('desk.brain.confirmed') : kind === 'hypothesis' ? t('desk.brain.hypothesis') : t('desk.brain.inferred'))

      const normalDesk = h('div', { style: DESK_STYLE.subPage, 'data-cl-surface': 'desk' },
        h('div', { style: DESK_STYLE.head },
          h('h2', { style: DESK_STYLE.title }, t('desk.title')),
          h('button', { type: 'button', style: DESK_STYLE.button, 'data-cl-action': 'desk-refresh', 'aria-busy': phase.status === 'loading', disabled: phase.status === 'loading', onClick: load }, phase.status === 'loading' ? t('desk.loading') : t('desk.refresh')),
        ),
        h('p', { style: DESK_STYLE.note }, t('desk.note')),
        phase.error === null ? null : h('p', { style: DESK_STYLE.status, role: 'status', 'data-cl-desk-error': 'true' }, phase.error),
        typeof sessionId === 'string' && sessionId !== ''
          ? null
          : h('p', { style: DESK_STYLE.note, 'data-cl-desk-empty': 'session' }, t('desk.noSession')),
        block('owe', 'desk.owe',
          blocks.owe.length === 0
            ? emptyOf('owe')
            : h('div', { style: DESK_STYLE.rows }, blocks.owe.map(oweRow))),
        block('record', 'desk.case',
          blocks.record.length === 0
            ? emptyOf('record')
            : h('div', { style: DESK_STYLE.timeline }, blocks.record.map(caseRow))),
        block('account', 'desk.score',
          blocks.account.length === 0
            ? emptyOf('account')
            : h('div', { style: DESK_STYLE.score },
              balance === null ? null : h('div', { style: DESK_STYLE.ballast, 'data-cl-balance': String(balance) },
                h('span', { style: DESK_STYLE.ballastLabel }, t('desk.score.balance')),
                h('span', { style: DESK_STYLE.ballastValue }, String(balance))),
              flowRows.length === 0 ? null : h('p', { style: DESK_STYLE.caption }, t('desk.score.flow')),
              h('div', { style: DESK_STYLE.flow }, blocks.account.map(flowRow)))),
        h('p', { style: DESK_STYLE.note }, t('desk.source')),
      )
      const openGoalCount = overviewView !== null && Number.isFinite(Number(overviewView.openGoals))
        ? Number(overviewView.openGoals)
        : goalRows.filter(goal => goal && ['active', 'paused', 'needs-review'].includes(goal.status)).length
      const overdueCount = overviewView !== null && Number.isFinite(Number(overviewView.overdue))
        ? Number(overviewView.overdue)
        : taskRows.filter(task => task && task.status === 'overdue').length
      const pendingTaskCount = taskRows.filter(task => task && task.status !== 'completed').length
      const metric = (key, label, value) => h('div', { key, style: DESK_STYLE.metric, 'data-cl-metric': key },
        h('span', { style: DESK_STYLE.metricLabel }, label),
        h('strong', { style: DESK_STYLE.metricValue }, brain.status === 'ready' && value !== undefined && value !== null ? String(value) : '—'))
      const brainTabs = [
        { id: 'overview', label: t('desk.brain.tabOverview') },
        { id: 'planning', label: t('desk.brain.tabPlanning') },
        { id: 'cognition', label: t('desk.brain.tabCognition') },
        { id: 'memory', label: t('desk.brain.tabMemory') },
        { id: 'actions', label: t('desk.brain.tabActions') },
        { id: 'audit', label: t('desk.brain.tabAudit') },
        { id: 'ledger', label: t('desk.brain.tabLedger') },
      ]
      const tabContent = {
        overview: h('div', { style: DESK_STYLE.tabContent },
          block('overview', 'desk.brain.overview', overviewView === null
            ? h('p', { style: DESK_STYLE.line }, t('desk.brain.overviewFailed'))
            : h('div', null,
              overviewView.narrative !== null && typeof overviewView.narrative === 'object'
                ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3, marginBottom: 10 } },
                  h('p', { style: DESK_STYLE.line }, String(overviewView.narrative.zh ?? '')),
                  h('p', { style: DESK_STYLE.note }, String(overviewView.narrative.en ?? '')))
                : null,
              h('p', { style: { ...DESK_STYLE.line, color: 'var(--dsw-alias-label-secondary, GrayText)', marginBottom: 10 } },
                t('desk.brain.active') + ' ' + String(overviewView.openGoals ?? 0) + ' · ' +
                t('desk.brain.overdue') + ' ' + String(overviewView.overdue ?? 0) + ' · ' +
                t('desk.brain.stalled') + ' ' + String(overviewView.stalled ?? 0) + ' · ' +
                t('desk.brain.closing') + ' ' + String(overviewView.closing ?? 0)),
              urgentRows.length === 0
                ? h('p', { style: DESK_STYLE.empty }, t('desk.brain.allCalm'))
                : h('div', { style: DESK_STYLE.rows }, urgentRows.map((item, index) =>
                  brainRow('urg-' + index, String(item.title ?? '') + (item.detail ? '：' + String(item.detail) : ''), driftKind(item.kind)))))),
          block('state', 'desk.brain.status',
            h('div', { style: DESK_STYLE.rows },
              brainRow('state-memory', t('desk.brain.facts'), String(brainStats.facts ?? 0)),
              brainRow('state-cognition', t('desk.brain.cognitions'), String(cognitionRows.length)),
              brainRow('state-planning', t('desk.brain.goals'), String(openGoalCount)),
              brainRow('state-action', t('desk.brain.actions'), String(actionRows.length)))),
        ),
        planning: h('div', { style: DESK_STYLE.tabContent },
          block('goal', 'desk.brain.goals', goalRows.length === 0
            ? emptyBrainOf('goal')
            : h('div', { style: DESK_STYLE.rows }, goalRows.map((goal, index) => {
              const depth = Number.isInteger(goal.depth) ? goal.depth : 0
              const mark = goal.status === 'active' ? t('desk.brain.active')
                : goal.status === 'achieved' ? t('desk.brain.achieved')
                  : goal.status === 'paused' ? t('desk.brain.paused')
                    : goal.status === 'needs-review' ? t('desk.brain.review')
                      : goal.status === 'failed' ? t('desk.brain.failed') : t('desk.brain.dropped')
              const due = goal.dueAt ? ' · ' + t('desk.brain.goalDue') + ' ' + String(goal.dueAt).slice(0, 10) : ''
              return brainRow('goal-' + index, '　'.repeat(depth) + String(goal.title ?? ''), mark + due)
            }))),
          block('tasks', 'desk.brain.tasks', taskRows.length === 0
            ? emptyBrainOf('tasks')
            : h('div', null,
              h('p', { style: { ...DESK_STYLE.note, marginBottom: 5 } }, t('desk.brain.memoryTotal') + ' ' + String(taskRows.length)),
              h('div', { style: DESK_STYLE.rows }, taskRows.slice(0, 10).map((task, index) => {
                const mark = task.status === 'overdue' ? t('desk.brain.overdue')
                  : task.status === 'blocked' ? t('desk.brain.taskBlocked')
                    : task.status === 'completed' ? t('desk.brain.taskDone') : t('desk.brain.taskPending')
                const when = task.deadline ? ' · ' + String(task.deadline).slice(0, 10) : ''
                const depends = Array.isArray(task.dependsOn) && task.dependsOn.length > 0
                  ? t('desk.brain.taskDepends') + ' ' + String(task.dependsOn.length) : ''
                const blockers = Array.isArray(task.blockedBy) && task.blockedBy.length > 0
                  ? t('desk.brain.taskBlockedBy') + ' ' + String(task.blockedBy.length) : ''
                const taskMeta = [mark, depends, blockers].filter(Boolean).join(' · ')
                return brainRow('task-' + index, String(task.taskContent ?? '') + when, taskMeta)
              })))),
          driftRows.length === 0 ? null : block('drift', 'desk.brain.drift',
            h('div', { style: DESK_STYLE.rows }, driftRows.map((row, index) =>
              brainRow('drift-' + index, String(row.title ?? '') + '：' + String(row.detail ?? ''),
                row.kind === 'overdue' ? t('desk.brain.overdue')
                  : row.kind === 'closing' ? t('desk.brain.closing') : t('desk.brain.stalled'))))),
        ),
        cognition: h('div', { style: DESK_STYLE.tabContent },
          block('cognition', 'desk.brain.cognitions', cognitionRows.length === 0
            ? emptyBrainOf('cognition')
            : h('div', { style: DESK_STYLE.rows }, cognitionRows.map((item, index) =>
              brainRow('cog-' + index, String(item.statement ?? ''), cognitionKind(item.kind))))),
        ),
        memory: h('div', { style: DESK_STYLE.tabContent },
          block('memory', 'desk.brain.memory',
            h('div', null,
              h('p', { style: { ...DESK_STYLE.note, marginBottom: 8 } },
                t('desk.brain.memoryTotal') + ' ' + String(memoryView.total ?? 0) +
                (Object.keys(memoryCats).length === 0 ? '' : '（' + Object.entries(memoryCats).map(([cat, n]) => cat + ' ' + String(n)).join(' · ') + '）')),
              memoryRows.length === 0 ? emptyBrainOf('memory')
                : h('div', { style: DESK_STYLE.rows }, memoryRows.map((item, index) =>
                  brainRow('mem-' + index, String(item.summary ?? ''),
                    String(item.category ?? '') + (item.time ? ' · ' + String(item.time) : '')))))),
        ),
        actions: h('div', { style: DESK_STYLE.tabContent },
          block('candidate', 'desk.brain.candidates', candidateRows.length === 0
            ? emptyBrainOf('candidate')
            : h('div', { style: DESK_STYLE.rows }, candidateRows.map((item, index) =>
              brainRow('cand-' + index, String(item.reason ?? ''), '[' + String(item.level ?? 'L1') + ']')))),
          block('actions', 'desk.brain.actions', actionRows.length === 0
            ? emptyBrainOf('actions')
            : h('div', null,
              h('p', { style: { ...DESK_STYLE.note, marginBottom: 5 } }, t('desk.brain.memoryTotal') + ' ' + String(actionRows.length)),
              h('div', { style: DESK_STYLE.rows }, actionRows.slice(-10).reverse().map((entry, index) =>
                brainRow('act-' + index, String(entry.actionKey ?? '') + (entry.note ? '——' + String(entry.note) : ''),
                  '[' + String(entry.status ?? 'pending') + '] ' + String(entry.level ?? '') + ' ' + String(entry.kind ?? '')))))),
        ),
        audit: h('div', { style: DESK_STYLE.tabContent },
          block('audit', 'desk.brain.audit', auditView === null
            ? h('p', { style: DESK_STYLE.line }, t('desk.brain.auditFailed'))
            : h('div', null,
              h('p', { style: { ...DESK_STYLE.note, marginBottom: 8 } },
                t('desk.brain.auditActions') + ' ' + String(auditActions.total ?? 0) +
                (Object.entries(auditByStatus).filter(([, n]) => n > 0).length === 0 ? '' : '（' +
                  Object.entries(auditByStatus).filter(([, n]) => n > 0).map(([status, n]) => status + ' ' + String(n)).join(' · ') + '）') +
                ' · ' + t('desk.brain.auditRevisions') + ' ' + String(auditRevisions.length)),
              auditWatermark === null ? null : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3, marginBottom: 8 } },
                h('p', { style: DESK_STYLE.line }, String(auditWatermark.textZh ?? '')),
                h('p', { style: DESK_STYLE.note }, String(auditWatermark.textEn ?? ''))),
              h('div', { style: DESK_STYLE.rows }, auditRecent.map((entry, index) =>
                brainRow('aud-' + index, String(entry.actionKey ?? '') + (entry.note ? '——' + String(entry.note) : ''),
                  '[' + String(entry.status ?? 'pending') + ']'))),
              h('div', { style: DESK_STYLE.rows }, auditRevisions.map((item, index) =>
                brainRow('rev-' + index, String(item.factId ?? ''),
                  String(item.revisionCount ?? 0) + t('desk.brain.revisionTimes') + (item.lastAt ? ' · ' + String(item.lastAt) : '')))))),
        ),
        ledger: h('div', { style: { minWidth: 0, gridColumn: '1 / -1' } }, normalDesk),
      }
      const selectedTab = tabContent[brainTab] === undefined ? 'overview' : brainTab
      const statusText = brain.status === 'failed' ? t('desk.brain.statusFailed')
        : brain.status === 'ready' ? t('desk.brain.statusReady') : t('desk.brain.statusLoading')
      const brainSections = h('div', { style: DESK_STYLE.page, 'data-cl-surface': 'brain' },
        h('style', { 'data-cl-ui-style': 'brain' }, UI_CSS),
        h('header', { style: DESK_STYLE.brandHeader },
          h('div', { style: DESK_STYLE.brand },
            h('span', { style: DESK_STYLE.kicker }, 'LIFE LEDGER / PERSONAL INTELLIGENCE'),
            h('h2', { style: DESK_STYLE.title }, t('desk.brain.title')),
            h('p', { style: DESK_STYLE.note }, t('desk.brain.tagline'))),
          h('div', { style: DESK_STYLE.head },
            h('span', { style: DESK_STYLE.statusPill, role: 'status', 'aria-live': 'polite' },
              h('span', { style: { ...DESK_STYLE.statusDot, background: brain.status === 'failed' ? 'var(--dsw-alias-state-error-primary, #bd6262)' : undefined }, 'aria-hidden': true }),
              statusText),
            h('button', {
              type: 'button', style: DESK_STYLE.button, 'data-cl-action': 'brain-refresh',
              'aria-busy': brain.status === 'loading', disabled: brain.status === 'loading', onClick: loadBrain,
            }, brain.status === 'loading' ? t('desk.brain.refreshing') : t('desk.refresh'))),
        ),
        h('div', { style: DESK_STYLE.metrics, 'data-cl-metrics': 'true' },
          metric('facts', t('desk.brain.metricFacts'), brainStats.facts),
          metric('cognitions', t('desk.brain.metricCognitions'), cognitionRows.length),
          metric('goals', t('desk.brain.metricGoals'), openGoalCount),
          metric('tasks', t('desk.brain.metricTasks'), pendingTaskCount),
          metric('overdue', t('desk.brain.metricOverdue'), overdueCount),
          metric('actions', t('desk.brain.metricActions'), actionRows.length)),
        brain.error === null ? null : h('p', { style: DESK_STYLE.status, role: 'status' }, brain.error),
        h('nav', { style: DESK_STYLE.tabBar, role: 'tablist', 'aria-label': t('desk.brain.navigation') },
          brainTabs.map((tab, index) => h('button', {
            key: tab.id, id: 'll-tab-' + tab.id, type: 'button', role: 'tab',
            'data-cl-brain-tab': tab.id, 'aria-selected': selectedTab === tab.id,
            'aria-controls': 'll-brain-panel', tabIndex: selectedTab === tab.id ? 0 : -1,
            style: selectedTab === tab.id ? { ...DESK_STYLE.tabButton, ...DESK_STYLE.tabActive } : DESK_STYLE.tabButton,
            onClick: () => setBrainTab(tab.id),
            onKeyDown: event => {
              if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft' && event.key !== 'Home' && event.key !== 'End') return
              event.preventDefault()
              const nextIndex = event.key === 'Home' ? 0
                : event.key === 'End' ? brainTabs.length - 1
                  : (index + (event.key === 'ArrowRight' ? 1 : brainTabs.length - 1)) % brainTabs.length
              setBrainTab(brainTabs[nextIndex].id)
              const nodes = event.currentTarget.parentElement && event.currentTarget.parentElement.querySelectorAll
                ? event.currentTarget.parentElement.querySelectorAll('[role="tab"]')
                : []
              if (nodes[nextIndex] && typeof nodes[nextIndex].focus === 'function') nodes[nextIndex].focus()
            },
          }, tab.label))),
        h('section', { id: 'll-brain-panel', role: 'tabpanel', 'aria-labelledby': 'll-tab-' + selectedTab, tabIndex: 0, style: DESK_STYLE.tabPanel },
          tabContent[selectedTab]),
        h('p', { style: DESK_STYLE.note }, t('desk.brain.source')),
      )

      // 账桌面板关掉时整页不显示账，只说明它被关了（Config.deskPanel）。
      if (!deskOn) {
        return h('div', { style: DESK_STYLE.page, 'data-cl-surface': 'desk' },
          h('h2', { style: DESK_STYLE.title }, t('desk.title')),
          h('p', { style: DESK_STYLE.note }, t('desk.disabled')),
        )
      }
      // 结构化大脑与文字账桌都保留；台账只在独立标签内展示，继续只读。
      return brainSections
    }

    /** 侧边栏那列的图标：与设置页同一张账页，缩小到 16px。 */
    function LifeLedgerDeskIcon(props) {
      const { form } = props
      // 账桌面板关掉时侧边栏入口一起收走（Config.deskPanel）。
      const snapshot = useSnapshot(form)
      const deskValue = snapshot && snapshot.status === 'ready' ? snapshot.value : undefined
      if (deskValue !== undefined && deskValue.deskPanel === false) return null
      const size = typeof props.size === 'number' && props.size > 0 ? props.size : 16
      const active = props.active === true
      return h('svg', {
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        'aria-hidden': true,
        focusable: 'false',
        style: { display: 'block', color: active ? 'var(--dsw-alias-state-business-primary, Highlight)' : 'currentColor' },
      },
      h('rect', {
        x: 4.5, y: 3.8, width: 15, height: 16.4, rx: 2,
        fill: 'none', stroke: 'currentColor', strokeWidth: active ? 1.8 : 1.5,
      }),
      h('path', {
        d: 'M8.6 3.8v16.4',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.1, opacity: 0.65,
      }),
      h('path', {
        d: 'M11.6 8.6h5.2M11.6 12h5.2M11.6 15.4h3.2',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round',
      }),
      )
    }

    /** Navigation glyph: the same ledger sheet as `icon.svg`, in line art at 16px. */
    function LifeLedgerSectionIcon(props) {
      const size = typeof props.size === 'number' && props.size > 0 ? props.size : 16
      const active = props.active === true
      const color = active
        ? 'var(--dsw-alias-state-business-primary, Highlight)'
        : 'var(--dsw-alias-label-secondary, GrayText)'
      return h('svg', {
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        'aria-hidden': true,
        focusable: 'false',
        style: { display: 'block', color },
      },
      h('rect', {
        x: 4.5, y: 3.8, width: 15, height: 16.4, rx: 2,
        fill: 'none', stroke: 'currentColor', strokeWidth: active ? 1.8 : 1.5,
      }),
      h('path', { d: 'M8.6 3.8v16.4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.1, opacity: 0.65 }),
      h('path', {
        d: 'M11.2 9.2h5.6M11.2 12.6h5.6M11.2 16h3.4',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round',
      }),
      )
    }

    return {
      inject: ['slots', 'remote', 'remote.commands', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'life-ledger: browser dictionaries')

        const toggleInjected = (sessionId) => ({
          /**
           * Run the switch for this Session through the command registry.
           * @returns null on success, or the failure reason to show.
           */
          toggleLedger: async (enabled) => {
            const line = `/life-ledger ${enabled ? 'on' : 'off'}`
            const result = await ctx.remote.commands.execute(sessionId, line, [])
            if (!result.ok) return `${result.error.message} (${result.error.code})`
            if (result.value === undefined) return `unknown command: ${line}`
            if (result.value.result && result.value.result.kind === 'error') return result.value.result.text
            return null
          },
        })

        // The per-session switch, rendered in the model menu below the
        // agent-teamwork row. The teamwork entry registers without an
        // explicit order (host default 0); the other ledger row uses 10,
        // so 20 sorts this row after both. If the host ever sorts menu
        // rows differently, the worst case is the rows swapping places —
        // placement only, no behavior.
        ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
          name: 'conversation.input.model.options',
          id: 'life-ledger',
          order: 20,
          locale: NS,
          inject: toggleInjected,
        }, LifeLedgerModeToggle))

        // The settings form bridge is one per plugin: both settings entries read
        // the same service handle, so they can never disagree about the entry.
        const t = ctx.locale.bind(NS)
        const form = createConfigBridge(ctx)
        ctx.effect(() => () => form.dispose(), 'life-ledger: settings form bridge')
        const pageInjected = mode => () => ({ form, mode })

        // A. First-level Settings page. Registered unconditionally, like the
        //    shipped sections: the page itself is what explains an unserved
        //    namespace, so gating it on `whileServed` would hide the explanation.
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: SECTION_ID,
          order: SECTION_ORDER,
          label: () => t('nav'),
          locale: NS,
          inject: pageInjected('section'),
          children: {},
        }, LifeLedgerSettingsPage))

        // The nav glyph addressed by the section id above.
        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: SECTION_ID,
          order: SECTION_ORDER,
          label: () => t('nav'),
          locale: NS,
        }, LifeLedgerSectionIcon))

        // B. The same page as a tab on the Plugins settings page.
        ctx.slots.inject('settings.plugins.tab', () => ctx.slots.register({
          name: 'settings.plugins.tab',
          id: 'life-ledger',
          order: TAB_ORDER,
          label: () => t('nav'),
          locale: NS,
          inject: pageInjected('tab'),
        }, LifeLedgerSettingsPage))

        // C. 账桌：侧边栏那列的一个面板，与「插件 / 自动化任务」同排。
        //    图标是入口，页面是正文；两处用同一个 `DESK_PANEL_ID` 对上。
        //
        //    数据只有一个来源：宿主渲染的 `/life-ledger desk`（本子在宿主手上，浏览器
        //    拿不到），这里只排版。整页只读——没有能核销的按钮，核销权在对话里。
        const deskInjected = () => ({
          // 账桌是否出现由 Config.deskPanel 决定。设置镜像没挂载
          // 时读不到值，按默认开着处理——账桌是只读面板，宁可多显示也不误收。
          form,
          /**
           * 请宿主给一份结构化的账桌数据（`desk-json`）。
           *
           * 为什么走同一个命令通道：插件能拿到的通道就这一条。宿主把 JSON 塞在
           * `text` 里（前缀 `__JSON__`），这里剥掉前缀再解析。解析不了就当失败——
           * 宁可显示"读不出来"，也不要把半截 JSON 当数据显示。
           *
           * @param {string} sessionId - 读哪个会话。
           * @returns {Promise<{ok: boolean, data?: object, error?: string}>}
           */
          readBrain: async (sessionId) => {
            try {
              const result = await ctx.remote.commands.execute(sessionId, '/life-ledger desk-json', [])
              if (!result.ok) return { ok: false, error: `${result.error.message} (${result.error.code})` }
              if (result.value === undefined) return { ok: false, error: 'unknown command: /life-ledger desk-json' }
              const outcome = result.value.result === undefined ? result.value : result.value.result
              if (outcome.kind === 'error') return { ok: false, error: String(outcome.text ?? '') }
              const text = String(outcome.text ?? '')
              if (!text.startsWith('__JSON__')) return { ok: false, error: '宿主没返回结构化数据' }
              return { ok: true, data: JSON.parse(text.slice('__JSON__'.length)) }
            } catch (error) {
              return { ok: false, error: String(error && error.message ? error.message : error) }
            }
          },
          /**
           * 请宿主念一遍账桌。
           * @param {string} sessionId - 念哪一桌（最近一个会话）。
           * @returns {Promise<{ok: boolean, text?: string, error?: string}>} 正文或失败原因。
           */
          readDesk: async (sessionId) => {
            try {
              const result = await ctx.remote.commands.execute(sessionId, '/life-ledger desk', [])
              if (!result.ok) return { ok: false, error: `${result.error.message} (${result.error.code})` }
              if (result.value === undefined) return { ok: false, error: 'unknown command: /life-ledger desk' }
              const outcome = result.value.result === undefined ? result.value : result.value.result
              if (outcome.kind === 'error') return { ok: false, error: String(outcome.text ?? '') }
              return { ok: true, text: String(outcome.text ?? '') }
            } catch (error) {
              return { ok: false, error: String(error && error.message ? error.message : error) }
            }
          },
        })

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: DESK_PANEL_ID,
          order: DESK_ORDER,
          label: () => t('desk.panel'),
          locale: NS,
          inject: deskInjected,
        }, LifeLedgerDeskIcon))

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: DESK_PANEL_ID,
          locale: NS,
          inject: deskInjected,
        }, LifeLedgerDeskPanel))
      },
    }
  },
})