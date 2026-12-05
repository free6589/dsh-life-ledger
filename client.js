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

        'section.title': 'Life Ledger',
        'section.subtitle': '设置',
        'section.intro': '按会话记账：开着才注入设定、才产出台账。这里管的是机器配置，改完随手保存，不碰任何一个会话的开关。',

        'status.title': '会话开关',
        'status.note': '按会话生效，写在会话日志里；翻页、重启都不影响别的会话，这一页也不碰它。',
        'status.hint': '在模型菜单点「启用生活台账」，或在输入框执行上面的命令。',

        'row.readonly': '只读',
        'group.dirty': '有未保存的改动',
        'group.clean': '已是最新',
        'list.add': '添加',
        'list.remove': '删除这一项',
        'list.empty': '（还没有条目）',

        'categories.title': '分类关键词',
        'categories.note': '命中关键词最多的类胜出，并列取先声明的一类，都不命中落「其他/未分类」。逗号或换行分隔；留空表示这一类不参与匹配，记录仍会保留。',
        'categories.row': '关键词',

        'roles.title': '采集哪些消息',
        'roles.note': '哪一方的消息进台账。两边都关等于不记账，至少留一个。',
        'roles.user': '用户消息',
        'roles.assistant': '模型回复',

        'memory.title': '跨会话记忆',
        'memory.memory': '写入跨会话库',
        'memory.memoryNote': '存在本机的跨会话小库里，事实与结论都进去；关掉只停写，已经入库的数据不删。',
        'memory.autoOn': '目录级自动开',
        'memory.autoOnNote': '只对下面列出的目录生效：那里的新会话在首个 turn 走正常命令通道开一次，日志留痕；手动关掉之后不再自动开。',
        'memory.autoOnDirs': '自动开启目录',
        'memory.autoOnDirsNote': '绝对路径，一行一个；留空表示没有目录会触发自动开。',
        'memory.autoOnDirsAdd': '添加目录',
        'memory.injectFiles': '注入文件',
        'memory.injectFilesNote': '挂载期只读一次，内容原样进提示词，不解析、不外传；文件缺失或读不动就静默跳过，不占位、不报错。文件改动要重开会话才生效。',
        'memory.injectFilesAdd': '添加文件',

        'remote.title': '远端出口',
        'remote.note': '默认关闭。打开后每条本地落地的事实会多发一份到远端；远端连不上时，本地写、查、画像照常，只是少一份抄本。超时、队列与密钥路径是内部参数，这里不设。',
        'remote.enabled': '启用远端出口',
        'remote.enabledNote': '关着时远端出口是空转的：不读文件、不加密、不联网，本地行为与没配过时一模一样。',
        'remote.offNotice': '远端出口现在是关闭的（默认）：什么都不往外发。密钥路径等参数仍留在部署配置里，不摆在这一页。',
        'remote.url': '远端地址',
        'remote.urlNote': '例如 http://127.0.0.1:8000；留空表示没有可达地址。',
        'remote.sealMode': '密封模式',
        'remote.sealModeNote': 'sealed = 密文信封（默认）；plain = 明文，仅供测试。',
        'remote.sealSealed': 'sealed（密文信封）',
        'remote.sealPlain': 'plain（明文，测试用）',

        'deskPanel.title': '账桌面板',
        'deskPanel.enabled': '显示账桌面板',
        'deskPanel.enabledNote': '账桌是侧边栏那列给用户看的只读面板（欠账/案底/赏罚）。关掉后侧边栏入口与主区页面都不再出现；这是机器配置，随时可再开。',

        'grants.title': 'L3 预授权范围',
        'grants.note': '行动种类名，一行一个；空着就是 L3 全关。登记只是允许过闸，执行仍要求可逆并留痕。',
        'grants.add': '添加授权',

        'data.title': '数据进出口',
        'data.note': '导出、导回、审计与搜索都在会话命令里做，这一页只列用法。导出是大段 JSON，这里不摆没验过的下载按钮。',
        'data.exportHint': '导出事实（JSON）：后面可跟会话和分类，一次最多 500 条。',
        'data.importHint': '导回事实：后面贴 JSON 数组，一次最多 100 条，先用 life-ledger validate-import 在本地验一遍。',
        'data.auditHint': '看审计：后面可跟条数，只读，默认 20 条。',
        'data.searchHint': '按词找事实：多词是"都要出现"，只看有效行，默认 20 条。',

        'framework.title': '注入的框架文本',
        'framework.note': '只在会话开着时注入，六段各一段。改措辞请与上面的版本号一起改。',
        'framework.identity': '身份',
        'framework.authority': '三权交出',
        'framework.release': '释放权逻辑',
        'framework.prohibitions': '禁项总则',
        'framework.nonPunishment': '不罚原则',
        'framework.supply': '供给条款',

        'persona.title': 'Persona 预设',
        'persona.note': '决定注入段怎么开口：抬头、六个小标题与配额用词。不改分类，也不改记录字段。',
        'persona.label': '当前预设',
        'persona.hint': '预设文本在包里的 personas/ 目录；部署方可以复制一份、另起一个 id。',
        'persona.secretary': '秘书（默认，中性）',
        'persona.ledger-dom': '主从台账',

        'frameworkVersion.title': 'Framework Version',
        'frameworkVersion.note': '规则版本，跟着每条记录走。改规则或框架措辞就 bump 它；旧记录不按新规则重解（流程见 docs/METHOD.md 第十四节）。',
        'frameworkVersion.label': '版本号',
        'frameworkVersion.hint': '三段式版本号（例如 1.2.3）；与框架正文同一次保存，才算一次完整的口径升级。',

        'doc.title': '完整规则书',
        'doc.note': '方法论的完整文本，按需查阅。路径在高级配置里；提示词里只给解析后的绝对路径，不把全文塞进上下文。',
        'doc.method': '完整方法论：',

        'method.title': '方法论路径',
        'method.note': '相对本插件包目录；提示词里只给解析后的绝对路径。',
        'method.detailDoc': '方法论文档路径',
        'method.detailDocNote': '相对本插件包目录。',

        'advanced.title': '高级配置',
        'advanced.tag': '改规则',
        'advanced.warning': '这里的值就是规则本身：分类关键词、Persona、框架六段、方法论路径与 Framework Version。改动会改变识别与注入，必须一起 bump Framework Version；旧记录不按新规则重解（docs/METHOD.md 第十四节）。',

        'save': '保存',
        'revert': '撤销',
        'saved': '已保存',
        'writing': '正在保存…',
        'invalid': '没有提交：这些字段不合法：{fields}',
        'rejected': '保存未被接受：Host 拒了这次写入（值不合规、通道拒绝，或这一页读到的版本已被别处改过——版本冲突时刷新后再试），运行中的配置没变。这次提交的字段：{fields}。错误码 {code}。',
        'saveFailed': '保存失败：{reason}。错误码 {code}。',
        'unavailable': '写入通道不可用。错误码 {code}。',

        'form.loading': '正在读取配置镜像…',
        'form.ready': '该 profile 允许写入。',
        'form.readonly': '该 profile 现在不允许写入，只能查看。',
        'form.unavailable': '设置镜像没有发布这个插件的可编辑字段，所以这里只能看清单、不能改值。',
        'form.unavailableWhy': '原因：Host 的 settings.describe() 只发布 schemastery 里带 .volatile() 的 Config 字段。本插件的 Config 已经是这样的 schema；这条 entry 仍然缺失，说明这次部署里 Host 的 @deepseek-ai/schemastery 解析不到（例如 link: 安装的 checkout 没有装它），插件于是退回手写 Standard Schema —— 校验照旧，只是不进镜像。',
        'form.unavailableWhere': '要改值，编辑 profile 的 cordis.patch.yml 里 id 为 life-ledger 的那行 config；下面是字段骨架，值以 lib/config.js 的默认与校验规则为准。',
        'form.writeNote': '保存直接改部署配置，并把新值交给正在运行的插件：不用重启、不重放会话日志、已产出的记录不重算；改出来的规则从下一次归类、下一段注入、下一次查账开始生效。',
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
        "settings.group.runtime": "基础设置",
        "settings.group.runtimeNote": "会话开关的边界、采集范围与账桌入口。",
        "settings.group.storage": "记忆与自动采集",
        "settings.group.storageNote": "跨会话记忆、目录级自动开，以及挂载期注入的文件。",
        "settings.group.safety": "安全与数据",
        "settings.group.safetyNote": "预授权、远端出口与数据进出口。",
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

        'section.title': 'Life Ledger',
        'section.subtitle': 'Settings',
        'section.intro': 'A per-session ledger: while a session is on, the framework is injected and messages are recorded. This page holds machine values only; saving here never flips another session.',

        'status.title': 'Session switch',
        'status.note': 'Per session, written into the session log; paging or restarting never affects another session, and this page never touches it.',
        'status.hint': 'Flip it from the model menu ("Enable life ledger"), or run the command above in the composer.',

        'row.readonly': 'Read-only',
        'group.dirty': 'Unsaved changes',
        'group.clean': 'Up to date',
        'list.add': 'Add',
        'list.remove': 'Remove this entry',
        'list.empty': '(no entries yet)',

        'categories.title': 'Classification keywords',
        'categories.note': 'The category with the most keyword hits wins; ties go to the one declared first, and no hit falls back to Other/uncategorised. Separate with commas or newlines; an empty list means that category never matches, and records are still kept.',
        'categories.row': 'Keywords',

        'roles.title': 'What gets captured',
        'roles.note': 'Which side feeds the ledger. Turning both off records nothing; keep at least one.',
        'roles.user': 'User messages',
        'roles.assistant': 'Assistant replies',

        'memory.title': 'Cross-session memory',
        'memory.memory': 'Write the cross-session store',
        'memory.memoryNote': 'Facts and conclusions go into a small cross-session store on this machine; turning this off stops writes only, and stored rows are kept.',
        'memory.autoOn': 'Directory auto-on',
        'memory.autoOnNote': 'Applies only to the directories below: a new session there opens its ledger once at the first turn through the ordinary command channel, leaving a log trace. After a manual off it never auto-opens again.',
        'memory.autoOnDirs': 'Auto-on directories',
        'memory.autoOnDirsNote': 'Absolute paths, one per line; empty means no directory triggers auto-on.',
        'memory.autoOnDirsAdd': 'Add directory',
        'memory.injectFiles': 'Injected files',
        'memory.injectFilesNote': 'Read once at mount and passed into the prompt verbatim — never parsed, never sent anywhere. A missing or unreadable file is skipped silently, with no placeholder and no error. Changing a file needs a session restart to take effect.',
        'memory.injectFilesAdd': 'Add file',

        'remote.title': 'Remote outlet',
        'remote.note': 'Off by default. When on, every fact row that lands locally is also sent to the remote; if the remote is unreachable the local write, read and profile carry on with only that copy missing. Timeout, queue and the key path are internal parameters, not set here.',
        'remote.enabled': 'Enable the remote outlet',
        'remote.enabledNote': 'When off the outlet idles: it reads no file, encrypts nothing and opens no connection, so local behavior matches an install that was never configured.',
        'remote.offNotice': 'The remote outlet is off right now (the default): nothing leaves the machine. The key path and the other parameters stay in the deployment config, not on this page.',
        'remote.url': 'Remote URL',
        'remote.urlNote': 'For example http://127.0.0.1:8000; empty means no reachable address.',
        'remote.sealMode': 'Seal mode',
        'remote.sealModeNote': 'sealed = encrypted envelope (default); plain = cleartext, for tests only.',
        'remote.sealSealed': 'sealed (encrypted envelope)',
        'remote.sealPlain': 'plain (cleartext, tests)',

        'deskPanel.title': 'Desk panel',
        'deskPanel.enabled': 'Show the desk panel',
        'deskPanel.enabledNote': 'The desk is the read-only sidebar panel for the subject (owed / record / account). Turning it off removes both the sidebar entry and the main page; this is machine configuration and can be turned back on at any time.',

        'grants.title': 'L3 granted scopes',
        'grants.note': 'One action kind per line; empty means L3 is fully off. Granting only opens the gate — execution still requires reversibility and leaves an audit trail.',
        'grants.add': 'Add a scope',

        'data.title': 'Data takeout',
        'data.note': 'Export, import, audit and search all run as session commands; this page lists the usage. Exports are large JSON blobs, so there is no download button that was never verified.',
        'data.exportHint': 'exports facts as JSON, optionally filtered by session and category, up to 500 rows per call.',
        'data.importHint': 'imports facts from a pasted JSON array, up to 100 rows per call; pre-check locally with life-ledger validate-import.',
        'data.auditHint': 'shows the audit page, read-only, 20 rows by default.',
        'data.searchHint': 'finds facts by keywords (all terms must appear), visible rows only, 20 rows by default.',

        'framework.title': 'Injected framework text',
        'framework.note': 'Injected only while a session is on, one section per part. When the wording changes, change the version with it.',
        'framework.identity': 'Identity',
        'framework.authority': 'Delegated powers',
        'framework.release': 'Release logic',
        'framework.prohibitions': 'Prohibition rule',
        'framework.nonPunishment': 'Non-punishment',
        'framework.supply': 'Supply clause',

        'persona.title': 'Persona preset',
        'persona.note': 'Decides how the injected section speaks: its heading, the six part labels and the quota wording. It changes no category and no record field.',
        'persona.label': 'Current preset',
        'persona.hint': 'Preset text lives in the package personas/ directory; a deployment can copy one and give it its own id.',
        'persona.secretary': 'Secretary (default, neutral)',
        'persona.ledger-dom': 'Ownership ledger',

        'frameworkVersion.title': 'Framework version',
        'frameworkVersion.note': 'The rule generation every record carries. Bump it whenever the rules or the framework wording change; old records are not re-judged (flow in docs/METHOD.md section 14).',
        'frameworkVersion.label': 'Version',
        'frameworkVersion.hint': 'A three-part version such as 1.2.3; saving it together with the framework text is one complete generation change.',

        'doc.title': 'Full rulebook',
        'doc.note': 'The complete methodology text, for reference on demand. Its path is configured in the advanced area; the prompt only ever carries the resolved absolute path, never the whole text.',
        'doc.method': 'Full methodology: ',

        'method.title': 'Methodology path',
        'method.note': 'Relative to this plugin package; the prompt only ever carries the resolved absolute path.',
        'method.detailDoc': 'Methodology document path',
        'method.detailDocNote': 'Relative to this plugin package.',

        'advanced.title': 'Advanced',
        'advanced.tag': 'rules',
        'advanced.warning': 'These values are the rules themselves: classification keywords, the persona, the six framework parts, the methodology path and the framework version. A change here changes classification and injection, so it must bump the framework version; old records are never re-judged under the new wording (docs/METHOD.md section 14).',

        'save': 'Save',
        'revert': 'Revert',
        'saved': 'Saved',
        'writing': 'Saving…',
        'invalid': 'Nothing was submitted; these fields are not valid: {fields}',
        'rejected': 'Save not accepted: the Host refused this write (a value it rejects, a channel refusal, or a stale revision — if this page read an older form, refresh and retry). The running config is unchanged. Fields this save carried: {fields}. Code {code}.',
        'saveFailed': 'Save failed: {reason}. Code {code}.',
        'unavailable': 'Write path unavailable. Code {code}.',

        'form.loading': 'Reading the configuration mirror…',
        'form.ready': 'This profile accepts writes.',
        'form.readonly': 'This profile does not accept writes right now, so this page is read-only.',
        'form.unavailable': 'The settings mirror publishes no editable fields for this plugin, so the page can list them but cannot change them.',
        'form.unavailableWhy': 'Why: the Host\'s settings.describe() publishes only Config fields declared with .volatile() on a schemastery schema. This plugin\'s Config is one; an entry that is still missing therefore means the Host\'s @deepseek-ai/schemastery is unreachable in this deployment (a link: checkout without it, for example), so the plugin fell back to a hand-written Standard Schema — validation is unchanged, only the mirror entry is gone.',
        'form.unavailableWhere': 'To change values, edit the config of the row with id life-ledger in the profile\'s cordis.patch.yml. The skeleton below lists the keys; lib/config.js holds the defaults and the validation rules.',
        'form.writeNote': 'Saving edits the deployment config and hands the new values to the running plugin: no restart, no session-log replay, and records already produced are not recomputed — the new rules apply from the next classification, the next injected section and the next query.',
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
        "settings.group.runtime": "Basics",
        "settings.group.runtimeNote": "Where the session switch lives, what gets captured, and the desk entry.",
        "settings.group.storage": "Memory and capture",
        "settings.group.storageNote": "Cross-session memory, directory auto-on, and the files injected at mount.",
        "settings.group.safety": "Safety and data",
        "settings.group.safetyNote": "Pre-authorization, the remote outlet, and data takeout.",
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

    const PAGE = {
      display: 'block',
      width: '100%',
      maxWidth: 1000,
      margin: '0 auto',
      padding: '26px clamp(16px, 4vw, 34px) 44px',
      minWidth: 0,
      boxSizing: 'border-box',
      color: 'var(--dsw-alias-label-primary, CanvasText)',
      fontSize: 13,
      lineHeight: '1.55',
    }

    /** Persona ids this page offers; a served id that is not here is appended. */
    const PERSONA_CHOICES = ['secretary', 'ledger-dom']

    /**
     * Local sanity check for `frameworkVersion`.
     *
     * The Host schema is the authority — this copy only lets the page say
     * "this does not look like a version" before a round trip, and mirrors the
     * pattern in `lib/config.js` so the two cannot disagree about what a
     * version looks like.
     */
    const SEMVER = /^\s*\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\s*$/u

    /**
     * Page-local stylesheet.
     *
     * The page is one column of groups, and inside a group two columns of rows
     * on a wide screen and one on a narrow one. Layout and every state (hover,
     * focus, disabled, hovered switch, saved and refused status) live here so
     * the component tree stays about structure; all colors, radii and shadows
     * are DSH tokens, and the fallbacks only stand in for a container that does
     * not define them.
     */
    const SETTINGS_CSS = [
      '[data-cl-settings-page],[data-cl-surface="brain"],[data-cl-surface="desk"]{min-width:0}',
      '[data-cl-settings-page] *,[data-cl-settings-page] *::before,[data-cl-settings-page] *::after{box-sizing:border-box}',
      '[data-cl-header]{display:flex;flex-direction:column;gap:8px;padding:0 0 20px;min-width:0}',
      '[data-cl-header] h2{margin:0;font-size:26px;line-height:1.2;font-weight:620;letter-spacing:-0.02em;color:var(--dsw-alias-label-primary,CanvasText)}',
      '[data-cl-title-row]{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;min-width:0}',
      '[data-cl-subtitle]{padding-left:12px;border-left:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.3));font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary,GrayText)}',
      '[data-cl-intro]{margin:0;max-width:660px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary,GrayText)}',
      '[data-cl-group]{border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));padding:20px 0 2px;min-width:0}',
      '[data-cl-group]+[data-cl-group]{margin-top:24px}',
      '[data-cl-group-head]{display:flex;flex-direction:column;gap:3px;padding:0 0 2px;min-width:0}',
      '[data-cl-group-head] h3{margin:0;font-size:13px;line-height:20px;font-weight:650;color:var(--dsw-alias-label-primary,CanvasText)}',
      '[data-cl-group-head] p{margin:0;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-tertiary,GrayText)}',
      '[data-cl-rows]{display:grid;grid-template-columns:minmax(0,1fr);gap:0 36px;align-items:stretch;min-width:0}',
      '@media (min-width:880px){[data-cl-rows]{grid-template-columns:repeat(2,minmax(0,1fr))}}',
      '[data-cl-card]{display:flex;flex-direction:column;gap:9px;padding:15px 0;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));min-width:0;height:100%}',
      '[data-cl-card][data-cl-wide="true"]{grid-column:1/-1}',
      '[data-cl-card-title]{margin:0;font-size:12px;line-height:18px;font-weight:650;color:var(--dsw-alias-label-primary,CanvasText)}',
      '[data-cl-card-note]{margin:0;max-width:660px;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-tertiary,GrayText)}',
      '[data-cl-body]{display:flex;flex-direction:column;gap:10px;min-width:0}',
      '[data-cl-fields]{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:10px;min-width:0}',
      '[data-cl-row]{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;min-width:0}',
      '[data-cl-row-main]{display:flex;flex-direction:column;gap:2px;flex:1 1 auto;min-width:0}',
      '[data-cl-label]{font-size:13px;line-height:20px;font-weight:550;color:var(--dsw-alias-label-primary,CanvasText)}',
      '[data-cl-hint]{font-size:11px;line-height:1.5;color:var(--dsw-alias-label-tertiary,GrayText);overflow-wrap:anywhere}',
      '[data-cl-tag]{flex:none;font-size:10px;line-height:16px;padding:1px 7px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.3));color:var(--dsw-alias-label-secondary,GrayText);white-space:nowrap}',
      '[data-cl-readonly]{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary,GrayText)}',
      '[data-cl-settings-page] input[type="text"],[data-cl-settings-page] input[type="number"],[data-cl-settings-page] select,[data-cl-settings-page] textarea{box-sizing:border-box;width:100%;min-width:0;min-height:34px;padding:0 10px;font:inherit;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary,CanvasText);background:var(--dsw-alias-bg-layer-3,Canvas);border:.5px solid var(--dsw-alias-border-l4,rgba(128,128,128,.36));border-radius:var(--dsw-radius-md,8px);transition:border-color 120ms ease,background-color 120ms ease}',
      '[data-cl-settings-page] textarea{padding:8px 10px;line-height:1.55;resize:vertical}',
      '[data-cl-settings-page] input::placeholder,[data-cl-settings-page] textarea::placeholder{color:var(--dsw-alias-label-tertiary,GrayText)}',
      '[data-cl-settings-page] input:hover:not(:disabled),[data-cl-settings-page] select:hover:not(:disabled),[data-cl-settings-page] textarea:hover:not(:disabled){border-color:var(--dsw-alias-border-l2,rgba(128,128,128,.4))}',
      '[data-cl-settings-page] input:focus-visible,[data-cl-settings-page] select:focus-visible,[data-cl-settings-page] textarea:focus-visible{border-color:var(--dsw-alias-state-business-primary,Highlight);outline:none}',
      '[data-cl-settings-page] input:disabled,[data-cl-settings-page] select:disabled,[data-cl-settings-page] textarea:disabled{color:var(--dsw-alias-label-tertiary,GrayText);background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08));cursor:default}',
      '[data-cl-settings-page] input[type="checkbox"]{margin:0;accent-color:var(--dsw-alias-state-business-primary,Highlight)}',
      '[data-cl-settings-page] button{font:inherit;font-size:12px;line-height:18px;min-height:32px;padding:7px 12px;border-radius:var(--dsw-radius-md,8px);border:.5px solid var(--dsw-alias-border-l4,rgba(128,128,128,.36));background:var(--dsw-alias-bg-layer-3,Canvas);color:var(--dsw-alias-label-primary,CanvasText);cursor:pointer;transition:background-color 120ms ease,border-color 120ms ease,color 120ms ease,opacity 120ms ease}',
      '[data-cl-settings-page] button:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}',
      '[data-cl-settings-page] button:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,Highlight));outline-offset:2px}',
      '[data-cl-settings-page] button:disabled{cursor:default;opacity:.45}',
      '[data-cl-settings-page] button[data-cl-variant="primary"]{background:var(--dsw-alias-label-primary,CanvasText);border-color:transparent;color:var(--dsw-alias-bg-layer-3,Canvas);font-weight:550}',
      '[data-cl-settings-page] button[data-cl-variant="primary"]:not(:disabled):hover{background:var(--dsw-alias-label-primary,CanvasText);opacity:.88}',
      '[data-cl-settings-page] button[data-cl-variant="ghost"]{background:transparent;border-color:transparent;color:var(--dsw-alias-label-secondary,GrayText)}',
      '[data-cl-settings-page] button[data-cl-variant="ghost"]:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary,CanvasText)}',
      '[data-cl-settings-page] [data-cl-switch]{position:relative;flex:none;width:30px;height:18px;min-height:18px;padding:0;border:none;border-radius:9px;background:var(--dsw-alias-border-l2,rgba(128,128,128,.45));cursor:pointer;transition:background-color 120ms ease}',
      '[data-cl-settings-page] [data-cl-switch][aria-checked="true"]{background:var(--dsw-alias-state-business-primary,Highlight)}',
      '[data-cl-settings-page] [data-cl-switch]:not(:disabled):hover{opacity:.88}',
      '[data-cl-settings-page] [data-cl-switch]:disabled{cursor:default;opacity:.45}',
      '[data-cl-settings-page] [data-cl-switch]>span{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-bg-layer-3,Canvas);box-shadow:0 1px 2px rgba(0,0,0,.28);transition:left 120ms ease}',
      '[data-cl-settings-page] [data-cl-switch][aria-checked="true"]>span{left:14px}',
      '[data-cl-row-list]{display:flex;flex-direction:column;gap:6px;min-width:0}',
      '[data-cl-row-item]{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px;align-items:center;min-width:0}',
      '[data-cl-row-item] button{padding:0 10px}',
      '[data-cl-savebar]{display:flex;align-items:center;justify-content:flex-end;gap:10px;flex-wrap:wrap;padding:14px 0 2px;min-width:0}',
      '[data-cl-status]{flex:1 1 220px;min-width:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,GrayText);overflow-wrap:anywhere}',
      '[data-cl-status][data-cl-tone="success"]{color:var(--dsw-alias-state-success-primary,#64816f)}',
      '[data-cl-status][data-cl-tone="error"]{color:var(--dsw-alias-state-error-primary,#bd6262)}',
      '[data-cl-advanced]{border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));margin-top:24px;padding:20px 0 0;min-width:0}',
      '[data-cl-advanced-head]{display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-width:0}',
      '[data-cl-settings-page] [data-cl-advanced-toggle]{display:inline-flex;align-items:center;gap:8px;min-height:0;padding:0;border:none;background:transparent;color:var(--dsw-alias-label-primary,CanvasText);font-size:13px;font-weight:650}',
      '[data-cl-settings-page] [data-cl-advanced-toggle]:not(:disabled):hover{background:transparent;color:var(--dsw-alias-state-business-primary,Highlight)}',
      '[data-cl-chevron]{display:inline-block;color:var(--dsw-alias-label-tertiary,GrayText);transition:transform 140ms ease}',
      '[data-cl-chevron="open"]{transform:rotate(90deg)}',
      '[data-cl-advanced-warning]{margin:6px 0 0;max-width:720px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary,GrayText)}',
      '[data-cl-settings-page] code{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11px;padding:1px 5px;border-radius:var(--dsw-radius-xs,4px);background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.1));color:var(--dsw-alias-label-primary,CanvasText)}',
      '@media (prefers-reduced-motion: reduce){[data-cl-settings-page] *{transition-duration:0.01ms !important;animation-duration:0.01ms !important}}',
    ].join('\n')
    /**
     * Stylesheet the 账桌 brain view and the desk surface share.
     *
     * The settings page no longer uses this one — it ships its own sheet
     * (`SETTINGS_CSS`), so the two surfaces cannot fight over layout rules.
     */
    const UI_CSS = "\n[data-cl-settings-page], [data-cl-surface=\"brain\"], [data-cl-surface=\"desk\"] { min-width: 0; }\n[data-cl-settings-page] [data-cl-card], [data-cl-settings-page] [data-cl-advanced] { min-width: 0; }\n[data-cl-settings-page] [data-cl-card=\"status\"], [data-cl-settings-page] [data-cl-advanced] { grid-column: 1 / -1; }\n[data-cl-settings-page] button, [data-cl-surface=\"brain\"] button, [data-cl-surface=\"desk\"] button { transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease, opacity 120ms ease; }\n[data-cl-settings-page] button:not(:disabled):hover, [data-cl-surface=\"brain\"] button:not(:disabled):hover, [data-cl-surface=\"desk\"] button:not(:disabled):hover { border-color: var(--dsw-alias-label-tertiary, GrayText); }\n[data-cl-settings-page] button:focus-visible, [data-cl-settings-page] input:focus-visible, [data-cl-settings-page] select:focus-visible, [data-cl-settings-page] textarea:focus-visible, [data-cl-surface=\"brain\"] button:focus-visible, [data-cl-surface=\"desk\"] button:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, Highlight); outline-offset: 2px; }\n[data-cl-settings-page] button:disabled, [data-cl-surface=\"brain\"] button:disabled, [data-cl-surface=\"desk\"] button:disabled { cursor: not-allowed; opacity: .55; }\n[data-cl-surface=\"brain\"] [role=\"tab\"][aria-selected=\"true\"] { color: var(--dsw-alias-label-primary, CanvasText); background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.1)); border-color: var(--dsw-alias-border-l2, rgba(128,128,128,.3)); }\n[data-cl-surface=\"brain\"] [role=\"tab\"]:hover:not([aria-selected=\"true\"]) { color: var(--dsw-alias-label-primary, CanvasText); }\n[data-cl-settings-page] input, [data-cl-settings-page] select, [data-cl-settings-page] textarea { max-width: 100%; }\n@media (prefers-reduced-motion: reduce) { [data-cl-settings-page] *, [data-cl-surface=\"brain\"] *, [data-cl-surface=\"desk\"] * { transition-duration: 0.01ms !important; animation-duration: 0.01ms !important; } }\n"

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

    /**
     * One settings row.
     *
     * A row is a label line, one sentence of explanation, and the control it
     * owns. No nested box and no second frame: the group already draws the
     * separators, so a row is only spacing and alignment. `wide` opts a row out
     * of the two-column grid when its content is a list or a block of prose.
     */
    function Card(props) {
      return h(
        'div',
        { 'data-cl-card': props.id, 'data-cl-wide': props.wide === true ? 'true' : undefined },
        h('h4', { 'data-cl-card-title': 'true' }, props.title),
        props.note === undefined || props.note === null ? null : h('p', { 'data-cl-card-note': 'true' }, props.note),
        h('div', { 'data-cl-body': 'true' }, props.children),
      )
    }

    /** Label above its control; `hint` is the small print under it. */
    function Field(props) {
      return h(
        'label',
        { style: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 } },
        h('span', { 'data-cl-label': 'true' }, props.label),
        props.children,
        props.hint === undefined ? null : h('span', { 'data-cl-hint': 'true' }, props.hint),
      )
    }

    /** A boolean row: label and hint on the left, the switch on the right. */
    function Toggle(props) {
      const { label, hint, field, checked, disabled, onChange } = props
      return h(
        'div',
        { 'data-cl-row': 'true' },
        h('div', { 'data-cl-row-main': 'true' },
          h('span', { 'data-cl-label': 'true' }, label),
          hint === undefined ? null : h('span', { 'data-cl-hint': 'true' }, hint)),
        h('button', {
          type: 'button',
          role: 'switch',
          'data-cl-switch': 'true',
          'data-cl-field': field,
          'aria-checked': checked === true,
          'aria-label': label,
          disabled: disabled === true,
          onClick: () => {
            if (disabled !== true) onChange(checked !== true)
          },
        }, h('span', { 'aria-hidden': true })),
      )
    }

    /**
     * One group's save bar.
     *
     * Each group saves on its own — there is deliberately no page-level save.
     * The pair belongs to the group, the status line carries that group's last
     * outcome, and a group in flight cannot be submitted twice.
     */
    function SaveRow(props) {
      const { t, status, dirty, busy, onSave, onRevert, group } = props
      const idle = status === null || status === undefined
      const message = idle
        ? (dirty === true ? t('group.dirty') : t('group.clean'))
        : status === 'saved' ? t('saved') : status
      const tone = idle ? 'muted' : status === 'saved' ? 'success' : 'error'
      const disabled = busy === true || dirty !== true
      return h(
        'div',
        { 'data-cl-savebar': group },
        h('span', { role: 'status', 'aria-live': 'polite', 'data-cl-status': group, 'data-cl-tone': tone }, message),
        h('button', {
          type: 'button',
          'data-cl-revert': group,
          'data-cl-variant': 'ghost',
          disabled,
          onClick: onRevert,
        }, t('revert')),
        h('button', {
          type: 'button',
          'data-cl-save': group,
          'data-cl-variant': 'primary',
          'aria-busy': busy === true,
          disabled,
          onClick: onSave,
        }, busy === true ? t('writing') : t('save')),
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
      const commit = (card, build, paths) => {
        const built = build()
        if (built.invalid.length > 0) {
          setOutcome(prev => ({ ...prev, [card]: t('invalid', { fields: built.invalid.join(', ') }) }))
          return
        }
        // 没有要写的 ops 不等于"还有草稿"：用户可能只是点了个加号又没填，或者
        // 改回了原值。把这些草稿按组清掉，状态回到"已是最新"，不让一个空行把
        // 分组永远顶在"有未保存的改动"上。
        if (built.ops.length === 0) {
          setEdits((prev) => {
            const next = { ...prev }
            for (const path of paths ?? []) delete next[path.join('.')]
            return next
          })
          setOutcome(prev => ({ ...prev, [card]: null }))
          return
        }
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
                for (const path of paths ?? built.ops.map(op => op.path)) delete next[path.join('.')]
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

      /**
       * One builder per group.
       *
       * A builder reads only its own group's drafts, so a save can never carry a
       * value from another group. A field whose draft cannot be parsed is named
       * in `invalid` and the whole batch is withheld rather than half-sent — the
       * Host would otherwise refuse the batch as a whole and say less.
       */
      const buildRuntime = () => {
        const ops = []
        const invalid = []
        if (Object.prototype.hasOwnProperty.call(edits, 'roles')) {
          const next = Array.isArray(edits.roles) ? edits.roles : []
          if (next.length === 0) invalid.push('roles')
          else ops.push({ op: 'set', path: ['roles'], value: next })
        }
        if (Object.prototype.hasOwnProperty.call(edits, 'deskPanel')) {
          ops.push({ op: 'set', path: ['deskPanel'], value: edits.deskPanel === true })
        }
        return { ops, invalid }
      }

      const buildStorage = () => {
        const ops = []
        const invalid = []
        for (const [path, key] of [[['memory'], 'memory'], [['autoOn'], 'autoOn']]) {
          if (!Object.prototype.hasOwnProperty.call(edits, key)) continue
          ops.push({ op: 'set', path, value: edits[key] === true })
        }
        if (Object.prototype.hasOwnProperty.call(edits, 'autoOnDirs')) {
          const raw = Array.isArray(edits.autoOnDirs) ? edits.autoOnDirs : []
          const dirs = raw.map(dir => String(dir ?? '').trim()).filter(dir => dir !== '')
          if (dirs.some(dir => !dir.startsWith('/'))) invalid.push('autoOnDirs')
          else {
            const served = textAt(value, ['autoOnDirs'])
            if (JSON.stringify(dirs) !== JSON.stringify(Array.isArray(served) ? served : [])) {
              ops.push({ op: 'set', path: ['autoOnDirs'], value: dirs })
            }
          }
        }
        if (Object.prototype.hasOwnProperty.call(edits, 'injectFiles')) {
          const raw = Array.isArray(edits.injectFiles) ? edits.injectFiles : []
          const files = raw.map(file => String(file ?? '').trim()).filter(file => file !== '')
          if (files.some(file => !file.startsWith('/'))) invalid.push('injectFiles')
          else {
            const served = textAt(value, ['injectFiles'])
            if (JSON.stringify(files) !== JSON.stringify(Array.isArray(served) ? served : [])) {
              ops.push({ op: 'set', path: ['injectFiles'], value: files })
            }
          }
        }
        return { ops, invalid }
      }

      const buildSafety = () => {
        const ops = []
        const invalid = []
        if (Object.prototype.hasOwnProperty.call(edits, 'actionGrants')) {
          const raw = Array.isArray(edits.actionGrants) ? edits.actionGrants : []
          // 空行丢掉再比：摆着没填完就按保存，不该因为一个空行拦下整组。
          const scopes = raw.map(scope => String(scope ?? '').trim()).filter(scope => scope !== '')
          const served = textAt(value, ['actionGrants'])
          if (JSON.stringify(scopes) !== JSON.stringify(Array.isArray(served) ? served : [])) {
            ops.push({ op: 'set', path: ['actionGrants'], value: scopes })
          }
        }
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
      }

      const buildAdvanced = () => {
        const ops = []
        const invalid = []
        for (const row of categoryRows) {
          const path = ['categories', row.index, 'keywords']
          if (!Object.prototype.hasOwnProperty.call(edits, path.join('.'))) continue
          const next = splitList(edits[path.join('.')])
          if (JSON.stringify(next) !== JSON.stringify(splitList(row.keywords))) {
            ops.push({ op: 'set', path, value: next })
          }
        }
        if (Object.prototype.hasOwnProperty.call(edits, 'persona')) {
          const next = String(edits.persona ?? '')
          if (next === '') invalid.push('persona')
          else if (next !== textAt(value, ['persona'])) ops.push({ op: 'set', path: ['persona'], value: next })
        }
        if (Object.prototype.hasOwnProperty.call(edits, 'frameworkVersion')) {
          const next = String(edits.frameworkVersion ?? '').trim()
          if (!SEMVER.test(next)) invalid.push('frameworkVersion')
          else if (next !== String(textAt(value, ['frameworkVersion']) ?? '').trim()) {
            ops.push({ op: 'set', path: ['frameworkVersion'], value: next })
          }
        }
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
        if (Object.prototype.hasOwnProperty.call(edits, 'detailDoc')) {
          const next = String(edits.detailDoc).trim()
          if (next === '') invalid.push('detailDoc')
          else if (next !== (textAt(value, ['detailDoc']) ?? '')) ops.push({ op: 'set', path: ['detailDoc'], value: next })
        }
        return { ops, invalid }
      }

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
      const deskPaths = [['deskPanel']]
      const storagePaths = [['memory'], ['autoOn'], ['autoOnDirs'], ['injectFiles']]
      const grantPaths = [['actionGrants']]
      // 远端只展示 enabled / url / sealMode。timeoutMs、queueLimit、keyPath 是
      // 内部参数与安全考虑，配置键保留、页面不渲染。
      const remotePaths = [['remote', 'enabled'], ['remote', 'url'], ['remote', 'sealMode']]
      const frameworkPaths = FRAMEWORK_ROWS.map(key => ['framework', key])
      const advancedPaths = [...categoryPaths, ['persona'], ['frameworkVersion'], ...frameworkPaths, ['detailDoc']]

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

      /** One group's bar; a group without a write channel simply has none. */
      const saveBar = (group, paths, build) => (writable
        ? h(SaveRow, {
            t,
            group,
            status: outcome[group] === undefined ? null : outcome[group],
            busy: busy[group] === true,
            dirty: dirtyOf(paths),
            onSave: () => commit(group, build, paths),
            onRevert: () => revert(group, paths),
          })
        : null)

      /** One row; the group owns the save bar, so a row only lays out its controls. */
      const card = (id, titleKey, noteKey, children, options) => h(
        Card,
        {
          id,
          title: t(titleKey),
          note: noteKey === undefined || noteKey === null ? undefined : t(noteKey),
          wide: options !== undefined && options.wide === true,
        },
        children,
      )

      const groupLabel = (titleKey, noteKey) => h('div', { 'data-cl-group-head': 'true' },
        h('h3', null, t(titleKey)),
        h('p', null, t(noteKey)))

      /** Boolean state for one field: a draft wins over the served value. */
      const booleanRow = (field, label, hint, path) => h(Toggle, {
        key: field,
        field,
        label,
        hint,
        checked: Object.prototype.hasOwnProperty.call(edits, field)
          ? edits[field] === true
          : textAt(value, path) === true,
        disabled: !writable,
        onChange: next => edit(path, next),
      })

      /** A row list: one text input per entry, add and remove inline. */
      const rowList = (field, items, update, remove, add, addLabel, placeholder) => h(
        'div',
        { 'data-cl-row-list': 'true' },
        items.length === 0
          ? h('span', { key: 'empty', 'data-cl-hint': 'true' }, t('list.empty'))
          : null,
        items.map((item, index) => h('div', { key: `${index}`, 'data-cl-row-item': 'true' },
          h('input', {
            type: 'text',
            'data-cl-field': `${field}.${index}`,
            value: item,
            disabled: !writable,
            placeholder,
            onChange: event => update(index, event && event.target ? event.target.value : ''),
          }),
          h('button', {
            type: 'button',
            'data-cl-remove': `${field}.${index}`,
            'data-cl-variant': 'ghost',
            'aria-label': t('list.remove'),
            disabled: !writable,
            onClick: () => remove(index),
          }, '×'))),
        h('button', {
          type: 'button',
          'data-cl-add': field,
          'data-cl-variant': 'ghost',
          disabled: !writable,
          onClick: add,
          style: { alignSelf: 'flex-start' },
        }, '+ ' + addLabel),
      )

      const servedPersona = ready ? textAt(value, ['persona']) : undefined
      const personaOptions = typeof servedPersona === 'string'
        && servedPersona !== ''
        && !PERSONA_CHOICES.includes(servedPersona)
        ? [...PERSONA_CHOICES, servedPersona]
        : PERSONA_CHOICES
      const personaValue = shown(
        ['persona'],
        typeof servedPersona === 'string' && servedPersona !== '' ? servedPersona : (PERSONA_CHOICES[0] ?? ''),
      )
      const personaLabel = id => (PERSONA_CHOICES.includes(id) ? t(`persona.${id}`) : id)

      const remoteOn = Object.prototype.hasOwnProperty.call(edits, 'remote.enabled')
        ? edits['remote.enabled'] === true
        : textAt(value, ['remote', 'enabled']) === true
      const advancedDirty = dirtyOf(advancedPaths)

      const commandRows = [
        ['export', 'data.exportHint'],
        ['import', 'data.importHint'],
        ['audit', 'data.auditHint'],
        ['search', 'data.searchHint'],
      ]

      return h(
        'div',
        { 'data-cl-settings-page': props.mode === 'tab' ? 'tab' : 'section', style: PAGE },
        h('style', { 'data-cl-ui-style': 'settings' }, SETTINGS_CSS),

        h('header', { 'data-cl-header': 'true' },
          h('div', { 'data-cl-title-row': 'true' },
            h('h2', null, t('section.title')),
            h('span', { 'data-cl-subtitle': 'true' }, t('section.subtitle'))),
          h('p', { 'data-cl-intro': 'true' }, t('section.intro'))),

        // 镜像缺席时的说明：只能看清单、不能改值。就绪时不占位置。
        status === 'unavailable'
          ? h('section', { 'data-cl-group': 'mirror' },
              h(Card, { id: 'mirror', title: t('unavailable') },
                h('p', { 'data-cl-card-note': 'true' }, t('form.unavailable')),
                h('p', { 'data-cl-card-note': 'true' }, t('form.unavailableWhy')),
                h('p', { 'data-cl-card-note': 'true' }, t('form.unavailableWhere')),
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
                }, CONFIG_SKELETON)))
          : status === 'loading'
            ? h('section', { 'data-cl-group': 'mirror' },
                h(Card, { id: 'mirror', title: t('unavailable') },
                  h('p', { 'data-cl-card-note': 'true' }, t('form.loading'))))
            : null,

        // 1. 基础设置：开关的边界、采集范围与账桌入口。
        h('section', { 'data-cl-group': 'runtime' },
          groupLabel('settings.group.runtime', 'settings.group.runtimeNote'),
          h('div', { 'data-cl-rows': 'true' },
            // 会话开关 — 只读：它住在会话日志里，全局页不摆控件。
            h(Card, { id: 'status', title: t('status.title'), note: t('status.note') },
              h('div', { 'data-cl-readonly': 'true' },
                h('span', { 'data-cl-tag': 'true' }, t('row.readonly')),
                h('code', null, '/life-ledger on | off | status'),
                h('span', { 'data-cl-hint': 'true' }, t('status.hint')))),
            card('roles', 'roles.title', 'roles.note', [
              h('div', { key: 'roles', style: { display: 'flex', flexWrap: 'wrap', gap: '10px 18px', minWidth: 0 } },
                roleCheckbox({ path: 'roles', role: 'user', label: t('roles.user'), value, edits, edit, writable }),
                roleCheckbox({ path: 'roles', role: 'assistant', label: t('roles.assistant'), value, edits, edit, writable })),
            ]),
            card('deskPanel', 'deskPanel.title', undefined, [
              booleanRow('deskPanel', t('deskPanel.enabled'), t('deskPanel.enabledNote'), ['deskPanel']),
            ])),
          saveBar('runtime', [...rolePaths, ...deskPaths], buildRuntime)),

        // 2. 记忆与自动采集：跨会话记忆、目录级自动开、挂载期注入的文件。
        h('section', { 'data-cl-group': 'storage' },
          groupLabel('settings.group.storage', 'settings.group.storageNote'),
          h('div', { 'data-cl-rows': 'true' },
            card('memory', 'memory.title', undefined, [
              booleanRow('memory', t('memory.memory'), t('memory.memoryNote'), ['memory']),
            ]),
            card('autoOn', 'memory.autoOn', undefined, [
              booleanRow('autoOn', t('memory.autoOn'), t('memory.autoOnNote'), ['autoOn']),
            ]),
            card('autoOnDirs', 'memory.autoOnDirs', 'memory.autoOnDirsNote', [
              rowList('autoOnDirs', dirsList(), updateDir, removeDir, addDir, t('memory.autoOnDirsAdd'), '/absolute/path'),
            ], { wide: true }),
            card('injectFiles', 'memory.injectFiles', 'memory.injectFilesNote', [
              rowList('injectFiles', filesList(), updateFile, removeFile, addFile, t('memory.injectFilesAdd'), '/absolute/path'),
            ], { wide: true })),
          saveBar('storage', storagePaths, buildStorage)),

        // 3. 安全与数据：预授权、远端出口、数据进出口与规则书指针。
        h('section', { 'data-cl-group': 'safety' },
          groupLabel('settings.group.safety', 'settings.group.safetyNote'),
          h('div', { 'data-cl-rows': 'true' },
            card('grants', 'grants.title', 'grants.note', [
              rowList('actionGrants', grantsList(), updateGrant, removeGrant, addGrant, t('grants.add'), t('form.empty')),
            ], { wide: true }),
            card('remote', 'remote.title', 'remote.note', [
              booleanRow('remote.enabled', t('remote.enabled'), t('remote.enabledNote'), ['remote', 'enabled']),
              remoteOn ? null : h('p', { key: 'off', 'data-cl-card-note': 'true' }, t('remote.offNotice')),
              h('div', { key: 'remoteFields', 'data-cl-fields': 'true' },
                h(Field, { key: 'url', label: t('remote.url'), hint: t('remote.urlNote') }, h('input', {
                  type: 'text',
                  'data-cl-field': 'remote.url',
                  value: shown(['remote', 'url'], textAt(value, ['remote', 'url']) ?? ''),
                  placeholder: 'http://127.0.0.1:8000',
                  disabled: !writable,
                  onChange: event => edit(['remote', 'url'], event && event.target ? event.target.value : ''),
                })),
                h(Field, { key: 'seal', label: t('remote.sealMode'), hint: t('remote.sealModeNote') }, h('select', {
                  'data-cl-field': 'remote.sealMode',
                  value: shown(['remote', 'sealMode'], textAt(value, ['remote', 'sealMode']) ?? 'sealed'),
                  disabled: !writable,
                  onChange: event => edit(['remote', 'sealMode'], event && event.target ? event.target.value : ''),
                },
                  h('option', { value: 'sealed' }, t('remote.sealSealed')),
                  h('option', { value: 'plain' }, t('remote.sealPlain')),
                ))),
            ], { wide: true }),
            card('data', 'data.title', 'data.note', [
              h('div', { key: 'commands', style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 } },
                commandRows.map(([command, hintKey]) => h('p', {
                  key: command,
                  style: { margin: 0, fontSize: 12, lineHeight: '1.6', color: 'var(--dsw-alias-label-secondary, GrayText)', overflowWrap: 'anywhere' },
                },
                  h('code', null, '/life-ledger ' + command),
                  ' ',
                  t(hintKey)))),
            ], { wide: true }),
            card('doc', 'doc.title', 'doc.note', [
              h('p', { key: 'doc', style: { margin: 0, fontSize: 12, lineHeight: '1.6', color: 'var(--dsw-alias-label-secondary, GrayText)' } },
                t('doc.method'),
                h('code', { 'data-cl-link': 'method' }, methodPath)),
            ])),
          saveBar('safety', [...grantPaths, ...remotePaths], buildSafety)),

        // 4. 高级配置（默认合上）：分类关键词、Persona、框架文本、方法论路径、
        //    Framework Version。渐进展示，风险提示与版本升级纪律常驻可见。
        h('section', { 'data-cl-group': 'advanced', 'data-cl-advanced': 'true' },
          h('div', { 'data-cl-advanced-head': 'true' },
            h('button', {
              type: 'button',
              'data-cl-advanced-toggle': 'true',
              'aria-expanded': advancedOpen === true,
              'aria-controls': 'll-advanced-body',
              onClick: () => setAdvancedOpen(open => open !== true),
            },
              h('span', { 'data-cl-chevron': advancedOpen === true ? 'open' : 'closed', 'aria-hidden': true }, '›'),
              t('advanced.title')),
            h('span', { 'data-cl-tag': 'true' }, t('advanced.tag'))),
          h('p', { 'data-cl-advanced-warning': 'true' }, t('advanced.warning')),
          advancedOpen
            ? h('div', { id: 'll-advanced-body', 'data-cl-rows': 'true', style: { marginTop: 14 } },
                card('categories', 'categories.title', 'categories.note', [
                  h('div', { key: 'categories', 'data-cl-fields': 'true' },
                    categoryRows.map(row => h(Field, { key: row.id, label: `${row.label} · ${row.id}` }, h('input', {
                      type: 'text',
                      'data-cl-field': `categories.${row.index}.keywords`,
                      value: shown(['categories', row.index, 'keywords'], row.keywords ?? ''),
                      placeholder: t('form.empty'),
                      disabled: !writable,
                      onChange: event => edit(['categories', row.index, 'keywords'], event && event.target ? event.target.value : ''),
                    })))),
                ], { wide: true }),
                card('persona', 'persona.title', 'persona.note', [
                  h(Field, { key: 'persona', label: t('persona.label'), hint: t('persona.hint') }, h('select', {
                    'data-cl-field': 'persona',
                    value: personaValue,
                    disabled: !writable,
                    onChange: event => edit(['persona'], event && event.target ? event.target.value : ''),
                  }, personaOptions.map(id => h('option', { key: id, value: id }, personaLabel(id))))),
                ]),
                card('frameworkVersion', 'frameworkVersion.title', 'frameworkVersion.note', [
                  h(Field, { key: 'version', label: t('frameworkVersion.label'), hint: t('frameworkVersion.hint') }, h('input', {
                    type: 'text',
                    'data-cl-field': 'frameworkVersion',
                    value: shown(['frameworkVersion'], textAt(value, ['frameworkVersion']) ?? ''),
                    disabled: !writable,
                    onChange: event => edit(['frameworkVersion'], event && event.target ? event.target.value : ''),
                  })),
                ]),
                card('framework', 'framework.title', 'framework.note', [
                  h('div', { key: 'framework', 'data-cl-fields': 'true' },
                    FRAMEWORK_ROWS.map(key => h(Field, { key, label: t(`framework.${key}`) }, h('textarea', {
                      rows: key === 'identity' ? 2 : 3,
                      'data-cl-field': `framework.${key}`,
                      value: shown(['framework', key], textAt(value, ['framework', key]) ?? ''),
                      disabled: !writable,
                      onChange: event => edit(['framework', key], event && event.target ? event.target.value : ''),
                    })))),
                ], { wide: true }),
                card('method', 'method.title', 'method.note', [
                  h(Field, { key: 'detailDoc', label: t('method.detailDoc'), hint: t('method.detailDocNote') }, h('input', {
                    type: 'text',
                    'data-cl-field': 'detailDoc',
                    value: shown(['detailDoc'], textAt(value, ['detailDoc']) ?? ''),
                    placeholder: METHOD_PATH_DEFAULT,
                    disabled: !writable,
                    onChange: event => edit(['detailDoc'], event && event.target ? event.target.value : ''),
                  })),
                ]))
            : null,
          advancedOpen || advancedDirty ? saveBar('advanced', advancedPaths, buildAdvanced) : null),
      )
    }

    /** One `roles` checkbox; the pair is written as a single array field. */
    function roleCheckbox(props) {
      const { path, role, label, value, edits, edit, writable } = props
      const current = Array.isArray(textAt(value, [path])) ? textAt(value, [path]) : null
      const draft = Object.prototype.hasOwnProperty.call(edits, path) ? edits[path] : undefined
      const list = Array.isArray(draft) ? draft : (current ?? [])
      return h('label', { key: role, style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 } },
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
        }),
        h('span', { 'data-cl-label': 'true' }, label),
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