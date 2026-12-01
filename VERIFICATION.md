# 验证记录

这份文件按版本记两段：第一版（纯引擎）与第二版（中性默认 + 全量更名 + 插件层）。
两段都是在本机跑出来的原始输出，命令与结果原样抄录；没有跑的项写进「未做与限制」。

# 第一版：纯引擎

日期 2026-12-01。环境：Node v26.8.1，npm 11.19.0，Linux。

## 结论

公开版第一版可跑：`npm test` 0 fail，`npm run check` 通过，从零安装（`npm pack` → 装 tgz）
能拿到命令行与库入口，persona 默认中性秘书、`ledger-dom` 为可选预设，仓库里没有原私有仓的
真实路径、会话原文或密钥。远端已配好；实际推送与远端核验见第 22 节。

## 1. 测试

```
$ npm test
ℹ tests 307
ℹ pass 301
ℹ fail 0
ℹ skipped 6
```

6 条 skip 来自 `tests/model-fallback.test.mjs`：这几条要一个真实的模型抽取层，公开版没有装
后端，用例检测到缺实现后调用 `t.skip` 并打印缺哪块，不是静默通过。

## 2. 语法检查

```
$ npm run check
> for f in lib/*.js bin/*.mjs; do node --check "$f" || exit 1; done
（无输出即通过）
```

## 3. 从零安装

```
$ npm pack --pack-destination /tmp
life-ledger-0.1.0.tgz   （total files: 25）

$ mkdir /tmp/ll-zero && cd /tmp/ll-zero && npm init -y && npm install /tmp/life-ledger-0.1.0.tgz
added 1 package, and audited 2 packages in 1s

$ ./node_modules/.bin/life-ledger personas
secretary	中性秘书	(default)
ledger-dom	归属台账（主从）	可选预设…仅供选择，不是默认值。

$ node -e "import('life-ledger').then(m => console.log(m.classifyMessage('昨晚23:40睡，今早64.8kg').category, m.DEFAULT_PERSONA))"
weight secretary
```

## 4. persona 切换

默认（不传 persona）：

```
$ life-ledger section | head -9
## 生活台账（本会话已开启）
身份：你是这台生活台账的秘书…
职责：…
配额逻辑：…
记录纪律：…
不罚原则：…
提醒方式：…
基准：作息 06:30 起 / 23:00 睡；体重目标 65kg（容差 ±0.5）；配额上限 1 次 / 7 天。
```

（那一行基准是**第一版的值**。第二版已换成中性示例值，见下面第 10 节。）

显式选 `ledger-dom`：

```
$ life-ledger section --persona ledger-dom | head -3
## 归属台账（本会话已开启）
身份：狗是归属主人的所有物、玩物…
三权交出：…
```

## 5. 隐私复查

复查方式是关键词检索，检索式本身留在私有侧，不进这个仓库——本文件只记结论与命中数。
检索面：`lib/ bin/ tests/ personas/ docs/` 与 `README.md`、`PRIVACY-REVIEW.md`、本文件。

| 检索项 | 结果 |
| --- | --- |
| 私有仓绝对路径（家目录名 + 项目目录名） | 0 命中（`PRIVACY-REVIEW.md` 里一律写成 `/home/<user>/...`） |
| 私有会话存储目录名、会话 id 前缀 | 0 命中 |
| 人物档案里的角色名 | 0 命中 |
| `sk-*` / `ghp_*` / `BEGIN PRIVATE KEY` | 0 命中 |
| 手机号、邮箱 | 0 命中 |

第二轮复查修掉了两处残留：`tests/profile.test.mjs` 的用例注释原本点出真实库里的会话 id 与
seq 并逐字引用报备原文（已改成自造假设句与普通序号）；本文件第 5 节原本把检索式原样贴出来
（已改成只记结论）。

## 6. 仓库与远端

```
$ git remote -v
origin  https://github.com/free6589/life-ledger (fetch)
origin  https://github.com/free6589/life-ledger (push)
```

`life-ledger/` 是独立 git 仓库（有自己的 `.git`），不进入外层私有仓的提交；
外层 `git status` 只会看到 `?? life-ledger/` 这一条。当轮未推送，推送记录见第 22 节。

## 7. 未做与限制

- **第一版当轮没推远端。**按任务要求只配了 origin；实际推送在 2026-12-02，见第 22 节。
- **第一版不含 DSH 宿主适配层。**第二版补上了，见下。
- **6 条 skip。**缺的是模型抽取后端，不是被压成静默通过。

# 第二版：中性默认 + 全量更名 + 插件层

日期 2026-12-02。同一台机器，Node v26.8.1。

## 8. 默认值换成中性示例值

`lib/config.js` 的 `DEFAULTS` 是唯一来源（native schema 的字段默认值也从它取）：

| 字段 | 第一版 | 第二版 |
| --- | --- | --- |
| `routine` | 06:30 起 / 23:00 睡 | 07:00 起 / 23:30 睡 |
| `weightTarget` | 65kg ±0.5 | 60kg ±1 |
| `releaseLimit` | 1 次 / 7 天 | 4 次 / 30 天 |

依赖旧默认的断言同步改掉，共 5 个文件 10 条用例：`tests/profile.test.mjs`（4 处：目标偏差、
上限天数、memo 重算用例、目标被忽略的用例）、`tests/goals.test.mjs`（睡线用例）、
`tests/persona.test.mjs`（4 处配额措辞）、`tests/daybucket.test.mjs`（2 处上限天数）、
`tests/negzero.test.mjs`（负零用例显式钉死 65kg 目标——造负零靠的是"比目标低一点点"，
跟默认是多少无关）。

改完的输出：

```
$ life-ledger section | grep 基准
基准：作息 07:00 起 / 23:30 睡；体重目标 60kg（容差 ±1）；配额上限 4 次 / 30 天。

$ echo '[]' | life-ledger profile
- 体重：暂无称重记录
- 配额：无配额记录 · 配额上限 30 天
- 违规：坦白 0 / 查出 0
- 健康标记：无
```

`frameworkVersion` 没动：默认基准是部署配置，不是判定规则。这条口径写进了 `docs/METHOD.md`
的「默认值与版本」一节。

## 9. 全量更名

对旧域前缀的三种写法（蛇形、连字符、驼峰）逐项检索整仓：**各 0 命中**。检索式本身
不写进这个仓库——把它抄进来，等于把要挡的字面量留成正文，下一次扫描就会命中这份记录。

换到的三个形态：`life_ledger`（域前缀与工具名）、`life-ledger`（包名、命令、行 id、设置命名空间、
浏览器模块注册 id）、`Life Ledger` / `lifeLedger`（文档标题、宿主投影键）。`README.md` 的
「命名」一节是这份对照表；`tests/plugin-layer.test.mjs` 有一条扫描钉着它，防止下一次复制
粘贴又把旧名带回来。

## 10. 插件层（`index.js`、`client.js`、`locale/`、`cordis.patch.yml`、`icon.svg`）

搬进来的同时做了脱敏，逐项见 `PRIVACY-REVIEW.md` 的「第二版：宿主适配层」。要点：旧名三种
写法全换；浏览器注册 id 改成等于包名（DSH 要求）；主从称呼改中性（主从框架只留在可选预设
里）；注释里对私有文档名的引用删掉；示例地址换 `127.0.0.1`；`autoOnDirs` 默认仍是空清单。

清单形状：

```
exports: "." → ./index.js   ./engine → ./lib/index.js   ./client   ./persona   ./taxonomy
         ./config   ./locale/*.json   ./icon   ./package.json
dsh.bundle.patch: ./cordis.patch.yml
dsh.client: { platform: web, immediately: true, inject: [dsh-client-ui-conversation, dsh-client-ui-settings] }
```

`. → index.js` 之后，库的用法靠入口把引擎再导出一次来保住（`export * from './lib/index.js'`），
内部路径仍被 exports 挡住：

```
$ node -e "import('life-ledger/lib/config.js')"
internal path blocked: ERR_PACKAGE_PATH_NOT_EXPORTED
```

## 11. 测试与语法检查

```
$ npm test
ℹ tests 316
ℹ pass 310
ℹ fail 0
ℹ skipped 6

$ npm run check
> for f in index.js client.js lib/*.js bin/*.mjs; do node --check "$f" || exit 1; done
> node -e "for (const f of ['locale/en.json','locale/zh.json','package.json']) JSON.parse(...)"
（无输出即通过）
```

316 = 第一版的 307 + 新增 `tests/plugin-layer.test.mjs` 的 9 条。skip 仍是那 6 条模型层用例。

## 12. 从零安装（打包 → 装 tgz → 用）

```
$ npm pack --pack-destination /tmp/...
life-ledger-0.2.0.tgz   （total files: 31）

$ cd /tmp/.../consumer && npm install --no-audit --no-fund --no-save /tmp/.../life-ledger-0.2.0.tgz
added 1 package in 461ms

$ node -e "import('life-ledger').then(m => …)"
plugin entry ok: function inject: tools,systemPrompt,sessionProjections,agents
engine via dot: function function function
engine subpath: function 26
defaults: {"routine":{"wakeBaseline":"07:00","sleepBaseline":"23:30"},
           "weight":{"targetKg":60,"toleranceKg":1},
           "quota":{"windowDays":30,"maxReleases":4},"persona":"secretary"}

$ ./node_modules/.bin/life-ledger classify "体重 58.6kg"
{ "category": "weight", "subtype": "weigh", "about": "sub", "fields": { "valueKg": 58.6 … }

$ ./node_modules/.bin/life-ledger personas
secretary	中性秘书	(default)
ledger-dom	归属台账（主从）	可选预设…仅供选择，不是默认值。
```

仍然零第三方依赖，`npm install` 不拉运行期包。tar 包内 31 个文件，含 `index.js`、`client.js`、
`cordis.patch.yml`、`locale/{en,zh}.json`、`icon.svg`、16 个 `lib/*.js`、2 个 persona、CLI、
3 份文档与 LICENSE。

DSH 插件挂载这一步：**没在活着的 profile 上装过**。这个会话的审批是关的，装 bundle 属于
改宿主状态的动作，够不着。所以对"可安装"的验证是清单与形状级别的：入口被 import 得出
`apply` / `Config` / `inject`，bundle patch 的行 id / name 与包名对得上，浏览器注册 id 与
包名一致，locale 两份 JSON 能解析且 `meta.title` 非空，`files` 覆盖全部运行时文件。
这五条都由 `tests/plugin-layer.test.mjs` 钉住。

## 13. persona 默认仍是秘书

```
$ echo '[]' | life-ledger profile                       # 默认，secretary
- 体重：暂无称重记录
- 配额：无配额记录 · 配额上限 30 天
- 违规：坦白 0 / 查出 0
- 健康标记：无

$ echo '[]' | life-ledger profile --persona ledger-dom
- 体重：暂无称重记录
- 释放：无释放记录 · 释放上限 30 天
- 违规：坦白 0 / 查出 0
- 健康标记：无
```

顺带修了命令行一处：`profile` 以前把 persona 只喂给 `deriveProfile`，画像那几行的用词仍是
默认预设的（`--persona ledger-dom` 出来还是「配额」）。现在按 `termsOf(config.persona)` 取词，
上面两组输出就是修完的样子。

`resolveConfig({})` 的 `persona` 仍是 `secretary`；主从预设要显式选。`test` 里
`tests/persona.test.mjs` 与 `tests/plugin-layer.test.mjs` 各有一条钉着默认值。

## 14. 仓库状态

```
$ git remote -v
origin  https://github.com/free6589/life-ledger (fetch)
origin  https://github.com/free6589/life-ledger (push)

$ git status --short
（空）
```

单 commit 落在 `master`（这个仓只有一条主线，见 `git log -1`）。当轮未推送：任务没有给
push 指令。推送在 2026-12-02 补做，见第 22 节。

外层私有仓这边：`life-ledger/` 是独立仓库，第二版的全部改动都在它内部，
外层 tracked 文件一个没动（`git status --short` 里仍然只有 `?? life-ledger/` 那一条未跟踪项）。

## 15. 未做与限制

- **第二版当轮没推远端。**推送在 2026-12-02 补做，见第 22 节。
- **没在活 profile 上装插件。**见第 12 节最后一段：清单形状验证过了，宿主里真挂一次没做。
- **插件层没有界面级测试。**`client.js` 是浏览器 bundle，公开版没有前端测试基建，只做了
  `node --check` 与静态断言（注册 id、语言服务、`ctx.configForms`）；面板渲染没验过。
- **6 条 skip 仍是模型抽取层**，与第一版相同。
- **主从框架仍在仓库里**（`personas/ledger-dom.json`，可选预设），这是设计：persona 换注入
  文本，不换数据模型；默认预设是中性秘书。

> 2026-12-02 已在隔离 `DSH_HOME` 里补做真机挂载，见第三版（第 16–21 节）。

# 第三版：隔离 profile 真机验证

日期 2026-12-02。环境：DSH 0.2.2-rc.5，Node v26.8.1，pnpm 12.4.2，Linux。

## 结论

装进一个独立的 `DSH_HOME`，跑通了真机三段：挂载、开关、落库。挂载是 `dump-config` 里有行、
插件页有卡片、设置页五张卡能打开；开关是会话头部按一下，日志里落下 `/life-ledger on` 的
command/run + command/done；落库是一条称重报备入库为 `weight/weigh`，画像 counts 随之更新。
persona 默认仍是秘书。主 profile 与私有数据没有改动，远端未推。

## 16. 环境与隔离

```
$ DSH_HOME=/home/<user>/.dsh-verify-life-ledger dsh plugin --profile web add link:/home/<user>/<private-path>/control-ledger/life-ledger
dsh: initialized profile web at /home/<user>/.dsh-verify-life-ledger/profiles/web
Already up to date

dependencies:
+ life-ledger link:../../../<private-path>/control-ledger/life-ledger

Done in 1.2s using pnpm v12.4.2
```

新 home 是空的，`profiles/web` 由 `dsh plugin add` 按 shipped web 模板初始化，只多一条
`life-ledger` 依赖。

主实例在验证期间一直活着：

```
$ ps -p 2093240 -o pid=,etime=,cmd=
2093240 05:42:16 …/bin/node /home/<user>/.local/bin/dsh web --host 127.0.0.1 --port 3080 --no-open

$ curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3080/
401                      # token 栅栏照旧，服务在

$ stat -c '%y %n' ~/.dsh/profiles/web/cordis.patch.yml ~/.dsh/profiles/web/package.json
2026-12-01 22:25:19 ~/.dsh/profiles/web/cordis.patch.yml
2026-12-01 22:08:51 ~/.dsh/profiles/web/package.json
```

私有 facts 目录里最新的几行属于 `session-<id>…`（主 profile 里正在跑的那场对话），时间
01:08–01:11，早于本次第一次动隔离 home 的 01:13；没有一行指向隔离 home 里的会话。

## 17. 挂载

bundle patch 在 `dump-config` 里展开成两行：

```
$ DSH_HOME=/home/<user>/.dsh-verify-life-ledger dsh --profile web --dump-config | grep -A6 '^# == life-ledger'
# == life-ledger
- id: life-ledger
  name: life-ledger
  config: {}
- id: preset-life-ledger
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: life-ledger
```

插件页「已安装插件」列着「生活台账」，说明文字完整（截图 `docs/verify-isolated/plugins-list.png`）。
会话头部出现 `Life ledger` 开关（`role="switch"`、`aria-checked="false"`、`title="Life ledger off
(default): no framework, no records, no query tool…"`），侧边栏出现「账桌」入口——客户端注册的
三个槽位都挂住了。

## 18. 设置页

设置 → 生活台账，五张卡都在：运行状态（只读）、跨会话库（写库开关勾选、自动开目录空列表）、
远端备份（默认关闭，地址 http://127.0.0.1:8000，sealed）、账桌面板、完整规则书指针；高级折叠区
收着分类关键词与框架六段。值来自 `ctx.configForms`。语言切到中文后，导航从 Life ledger 变成
生活台账，整页文案跟着换（截图 `docs/verify-isolated/settings-zh.png`），说明 locale 字典两份都
解析得动、切换时重新绑定了命名空间。

## 19. 开关与落库

会话里按头部开关，状态翻转：

```
aria-checked: false -> true
data-life-ledger-toggle: off -> on
title: Life ledger on: the framework is injected, messages are recorded, and the query tool is available…
```

日志里落下一对命令事件：

```
command/run  {"commandId":"cmd-be360911-1","name":"life-ledger","args":" on","source":{"kind":"user"}}
command/done {"commandId":"cmd-be360911-1","kind":"success","text":"生活台账已开启：设定摘要会注入本会话，消息开始进入台账，跨会话累计开始入库，life_ledger 可查。"}
```

开启后的那一轮系统提示里出现注入段，开头是「## 生活台账（本会话已开启）」，身份行是「你是这台
生活台账的秘书……」。默认 persona 取的是 `secretary`。

发一条测试报备「早上称重 70.3 公斤。」，turn 结束后入库：

```
$ cat storages/life_ledger_memory/facts/session-<id>-…_26.json
{ "category": "weight", "subtype": "weigh", "role": "user",
  "fields": { "valueKg": 70.3, "phase": "morning" },
  "summary": "早上称重 70.3 公斤。", "frameworkVersion": "1.7.1" }

$ cat storages/life_ledger_memory/profile/current.json
counts: { "facts": 2, "sessions": 1, "weightSamples": 2, … }
weight: { "latestKg": 70.3, "avg7d": 70.4, "trendKg": -0.2, "samples": 2 }
```

先发的那条「今天体重 70.5 公斤。」也被这次入库一并带上：开关打开后重折整条日志，键幂等，不会
重复入库。

模型层要说清楚：隔离 home 没配任何凭证，两轮 turn 都以 `MISSING_CREDENTIAL` 结束。`turn/end`
照常触发，记账与入库照常发生。这一轮真机验的是挂载、开关、注入与落库；assistant 回复的分类
路径仍只有单元测试覆盖。

## 20. 默认值

```
$ node -e "import('./lib/config.js').then(m=>{const c=m.resolveConfig({});console.log(c.persona, c.memory, JSON.stringify(c.autoOnDirs), c.frameworkVersion)})"
secretary true [] 1.7.1
```

## 21. 未做与限制

- **隔离验证当轮没推远端。**推送在 2026-12-02 补做，见第 22 节。
- **没在用户的活 profile 上装。**隔离是这次的目的，主实例全程未重启。
- **远端备份与卸载重装没验。**
- **模型回复路径没在真机跑到**（assistant 侧分类、`life_ledger` 工具调用），原因见第 19 节。
- 隔离 home 留着可复查：`/home/<user>/.dsh-verify-life-ledger`；临时 web 实例验完就停了。

# 公开推送

日期 2026-12-02。推之前先补了一遍去敏：本文件里的本机绝对路径写成 `/home/<user>/...`，私网
地址写成 `127.0.0.1`，私有 facts 的会话 id 前缀换成 `session-<id>…`；正文事实未改。首推回执：

```
$ git push -u origin master
To https://github.com/free6589/life-ledger
 * [new branch]      master -> master
branch 'master' set up to track 'origin/master'.
```

远端当时是空仓（`gh api .../git/refs` 返回 409 Git Repository is empty），推完 `default_branch`
为 `master`、可见性 public。

## 历史去敏

首推之后复查发现：正文干净了，历史没有。重写前有两个 commit 的验证文档还带着本机绝对路径、
私网地址、两段真实会话 id，另有一条检索式点名了私有人物名与会话 id 前缀。公开仓 clone 下来
`git log -p` 就能翻到，这不算干净。

于是把 master 的六个 commit 全部重写（`git filter-branch --tree-filter`），逐条等义替换：

| 原内容 | 换成 |
| --- | --- |
| 本机绝对路径 | `/home/<user>/...` |
| 两个私网 IP | `127.0.0.1` |
| 外层私有仓目录名、私有仓名 | `<private-path>`、`<private-repo>` |
| 私有人物名 | `<private-name>` |
| 独立会话 id 前缀一处、`session-` 开头的会话 id 三处 | `<id>`、`session-<id>` |

`PRIVACY-REVIEW.md` 里「把某个内网示例地址换成 `http://127.0.0.1:8000`」那一行要特殊处理：照字面
替换会变成「把 127.0.0.1 换成 127.0.0.1」，于是改成「内网地址换成 `http://127.0.0.1:8000`」，
说法保留、原值不留。

重写后的链（作者、日期、提交说明不变，树只动了上面这几行；本节所在的提交接在 00226c3 之后）：

```
9141153 feat: life-ledger 公开版第一版
8f1eba5 fix: 去敏复查补漏，测试注释与验证文档不再带私有标识
dca1937 feat: 第二版——中性默认值、全量更名与 DSH 插件层
96b2c19 docs: 隔离 profile 真机验证（挂载/设置页/开关/落库）
3bdfe40 docs: 去敏补漏——验证文档的本机绝对路径、私网地址与会话 id 换成占位
00226c3 docs: 记录公开推送与远端核验结果
```

旧头 `9c39e60` 那六个原始 commit 只留在本机（`backup/pre-scrub` 分支与
`/tmp/life-ledger-prescrub.bundle`），没有推。改写的是已经公开的历史，所以用带租约的强推：

```
$ git push --force-with-lease=master:9c39e60… origin master
To https://github.com/free6589/life-ledger
 + 9c39e60...00226c3 master -> master (forced update)
```

## 远端核验

```
$ gh api repos/free6589/life-ledger --jq '{visibility,default_branch}'
{"default_branch":"master","visibility":"public"}
```

`git ls-remote origin` 的两行（`HEAD` 与 `refs/heads/master`）都指向本节所在的提交，与本地
`git rev-parse HEAD` 逐字节一致。

从远端重新 clone 一份核对：60 个受版本控制的文件，`README.md`、`LICENSE`、`lib/`（16 项）、
`personas/`（2 个预设）、`docs/`（`METHOD.md` 与 `verify-isolated/` 三张截图）都在。对这份
clone 的全部历史（`git grep` 跑遍 `git rev-list --all`）扫私有路径、私网地址、私有人物名、
真实会话 id、密钥形状：0 命中。通用模式 `session-[0-9a-f]{8}` 只命中 `tests/memory.test.mjs`
里的假占位与本节的引用，`sk-*`／`ghp_*`／`PRIVATE KEY` 只命中几处描述检索式本身的文字。

主 profile、私有 facts 库与外层私有仓的 tracked 文件全程没动。
