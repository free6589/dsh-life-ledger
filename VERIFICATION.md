# 验证记录

这份文件按版本记两段：第一版（纯引擎）与第二版（中性默认 + 全量更名 + 插件层）。
两段都是在本机跑出来的原始输出，命令与结果原样抄录；没有跑的项写进「未做与限制」。

# 第一版：纯引擎

日期 2026-12-01。环境：Node v26.8.1，npm 11.19.0，Linux。

## 结论

公开版第一版可跑：`npm test` 0 fail，`npm run check` 通过，从零安装（`npm pack` → 装 tgz）
能拿到命令行与库入口，persona 默认中性秘书、`ledger-dom` 为可选预设，仓库里没有原私有仓的
真实路径、会话原文或密钥。远端已配好，未推送。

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
外层 `git status` 只会看到 `?? life-ledger/` 这一条。**未推送**。

## 7. 未做与限制

- **没推远端。**按任务要求，配置好 origin 即可，push 需要用户确认。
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

单 commit 落在 `master`（这个仓只有一条主线，见 `git log -1`）。**未推送**：任务没有给
push 指令，push 要用户明确说。

外层私有仓这边：`life-ledger/` 是独立仓库，第二版的全部改动都在它内部，
外层 tracked 文件一个没动（`git status --short` 里仍然只有 `?? life-ledger/` 那一条未跟踪项）。

## 15. 未做与限制

- **没推远端。**等用户明确指令。
- **没在活 profile 上装插件。**见第 12 节最后一段：清单形状验证过了，宿主里真挂一次没做。
- **插件层没有界面级测试。**`client.js` 是浏览器 bundle，公开版没有前端测试基建，只做了
  `node --check` 与静态断言（注册 id、语言服务、`ctx.configForms`）；面板渲染没验过。
- **6 条 skip 仍是模型抽取层**，与第一版相同。
- **主从框架仍在仓库里**（`personas/ledger-dom.json`，可选预设），这是设计：persona 换注入
  文本，不换数据模型；默认预设是中性秘书。
