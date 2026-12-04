# life-ledger

个人生活台账：把一条条消息归成带类型的记录，折成一份会话投影，算出只含结论的画像，
再把要注入的框架段落按所选的 persona 渲染出来。引擎是纯函数——不联网、不落盘、不调模型；
外面套一层 DeepSeek Harness（DSH）插件，把同一套东西接进宿主：会话头部一个开关、
系统提示里一段框架、一个查询工具、一页只读账桌。

## 这是什么

五个可拆开的环节：

- **归类**（`lib/taxonomy.js`、`lib/fold.js`）：十类主分类往下再分细分，命中数多者胜，
  并列取先声明。一句话没命中主分类时，细分词表还能把它救回来。另有一套正则从原文抽出
  体重、餐次、拨打量、入睡时刻这类结构化字段。
- **折叠**（`lib/fold.js`）：把一串会话事件折成当前状态——按类分组的记录、计数、被裁掉的条数。
- **画像**（`lib/profile.js`）：只从记录里算结论，不存原文：体重最新值与趋势、配额状态与
  剩余、违规计数、健康标记。
- **注入段**（`lib/section.js`、`lib/persona.js`）：把框架六段、画像结论、按类快照拼成一段
  文本。框架文本由 persona 预设提供。
- **宿主接线**（`index.js`、`client.js`）：插件入口、按会话的开关、查询工具、设置页与账桌
  面板。只有挂进 DSH 才有意义，单独 import 也能跑（入口会把引擎再导出）。

数据层（`lib/tasks.js`、`lib/goals.js`、`lib/verdicts.js`、`lib/memory.js`、`lib/remote.js`）
也在仓库里，都是自带依赖的纯模块，可单独用。

## 数字大脑能力（P1–P5）

从"台账"往"数字大脑"走了一层。四个引擎，各有独立模块与测试：

| 引擎 | 模块 | 做什么 |
| --- | --- | --- |
| 记忆 | `lib/memory.js` + `lib/facts.js` | 事实模型 v2：来源、可信度、生命周期、修正历史、墓碑删除、导出 |
| 认知 | `lib/cognition.js` + `lib/cognition-ledger.js` | 从事实派生判断，每条回指证据 id；用户的驳回长期生效 |
| 规划 | `lib/tasks.js` + `lib/goals.js` | 差事有依赖与阻塞；目标六档状态 + 偏差识别（到期/临期/长期没动静） |
| 行动 | `lib/action.js` | L0–L4 分级授权、幂等、执行审计、执行器、主动发现 |

### 四个工具

| 工具 | 做什么 |
| --- | --- |
| `life_ledger` | 查账（按分类/时间/会话，跨会话用 `scope: "global"`） |
| `life_ledger_task` | 差事：派、销、改、列 |
| `life_ledger_goal` | 目标树（**只读**——目标的新建与结项是主人的决定） |
| `life_ledger_cognition` | 查当前判断并按 id 纠正（驳回 / 确认 / 保留） |

### 账桌面板

`/life-ledger desk` 念正文（欠账 / 案底 / 赏罚 + 认知 / 目标 / 大脑状态三段，只读）；
大页面另有七块大脑视图（总览为首：先一句人话，再计数、要紧事、认知、目标、行动、
记忆、审计），数据走 `/life-ledger desk-json`，两路各自加载、各自失败。

### 会话命令（输入框里用）

| 命令 | 做什么 |
| --- | --- |
| `/life-ledger desk` | 念一遍账桌（只读） |
| `/life-ledger desk-json` | 给界面用的结构化输出 |
| `/life-ledger export [会话] [分类]` | 导出事实 JSON（一次最多 500 条，超了如实说截到哪） |
| `/life-ledger import <JSON 数组>` | 导回事实（一次最多 100 条，先用 CLI `validate-import` 本地验） |
| `/life-ledger audit [条数]` | 看审计：行动计数 + 事实修订（只读，默认 20 条） |
| `/life-ledger search <关键词> [条数]` | 按词找事实（多词 AND，只看有效行，默认 20 条） |
| `/life-ledger digest` | 跑周期小结（L3，需登记 `digest` 范围；默认被拒，拒了有痕） |
| `/life-ledger act <key> [时限]` | 记下一条行动建议；加时限（如 2026-12-20 或"无"）则派成差事（L2，挂闹钟，留痕） |

带参命令按首词路由（`export 会话`、`audit 10` 这种全走得通；以前整串比对，带参全掉线，PR #21 修好）。

### 三条硬规矩

1. **推断不是事实。** 事实分五类认识论：`stated` / `reported` / `extracted`（证据）
   与 `inferred` / `hypothesis`（解释）。解释升格为证据只有一条路——用户确认
   （`canEscalate(..., {by: 'user'})`），系统自己做不到。
2. **推断能回指证据。** 认知引擎产出 `evidence: [事实 id]`，为空一律不产出。
3. **不可逆的事每次都问。** L4（删除、数据外发、财务决定）不认历史批准、不认配置
   放开，每次都要当场批准。

### 用户对自己的数据有什么权利

- 改：`governFact(op: 'revise')`，旧值进 `revisions` 历史
- 确认：`governFact(op: 'confirm')`，可顺带把假设升格
- 删：`governFact(op: 'forget')`，墓碑软删（检索不可见、审计可见）
- 拿：`exportFacts()`，按会话/分类/时间/认识论过滤，深拷贝独立副本
- 找：`/life-ledger search <关键词>`，子串 + 多词 AND，只看有效行
- 对：`life-ledger reconcile`（CLI，stdin 吃 `{mine, theirs}`），跨库同 id 分歧字段级摆出来，机器不替人选

## 第二版包含什么

| 有 | 说明 |
| --- | --- |
| 归类、折叠、画像、注入段 | `lib/` 下的引擎，`npm test` 覆盖 |
| persona 预设 | `personas/secretary.json`（默认）、`personas/ledger-dom.json`（可选） |
| 差事 / 目标 / 裁决先例 / 跨会话存储 / 远端出口 | `lib/` 下的数据层模块 |
| **DSH 插件层** | `index.js`（宿主）、`client.js`（web 界面）、`locale/`、`cordis.patch.yml`、`icon.svg` |
| 命令行 | `bin/life-ledger.mjs`：classify / profile / section / personas / cognize / actions / validate-import / reconcile |
| 测试 | 44 个用例文件，554 个用例（548 过 / 0 失败 / 6 跳过） |

第二版改了三件事：

1. **默认值换成中性示例值。**作息、体重目标、配额上限不再是上一个部署的私人基准：
   `07:00 起 / 23:30 睡`、`60kg ±1`、`4 次 / 30 天`。装好就能跑，要用自己的数就在
   Config 里改——`lib/config.js` 的 `DEFAULTS` 是唯一来源。
2. **全量更名。**域前缀、工具名、storageDomain、投影键、包名、命令、文档标题全部统一成
   `life_ledger` / `life-ledger` / `Life Ledger`，旧名在仓库里 0 命中。
3. **补齐宿主层。**第一版说"DSH 接线留在私有仓"的那部分搬回来了，脱敏之后可作为插件安装。

## 安装与运行

零第三方依赖，Node ≥ 20。

### 当库用 / 当命令行用

```bash
npm install          # 无第三方依赖，只是建个 node_modules 让 import 解析
npm test
npm run check

life-ledger classify "体重 58.6kg"
# { "category": "weight", "subtype": "weigh", "about": "sub", "fields": { "valueKg": 58.6 } }

life-ledger section --persona ledger-dom | head -3   # 看主从预设的注入段
echo '[]' | life-ledger profile                     # 空账的画像结论
life-ledger personas                                # 列出可选预设
```

从本地包或其他项目里引用：

```bash
npm install /path/to/life-ledger-0.2.0.tgz
```

```js
// 包根同时是插件入口与引擎入口：引擎面原样再导出一遍，库的用法不断
import { classifyMessage, resolveConfig, deriveProfile, profileLines, renderSection } from 'life-ledger'
// 只想拿引擎、不想碰宿主文件时：
import { classifyMessage } from 'life-ledger/engine'

const record = classifyMessage('昨晚 23:40 睡，今早 58.6kg')
const config = resolveConfig({ persona: 'secretary' })
const profile = deriveProfile([record], config)
console.log(profileLines(profile).join('\n'))
```

### 当 DSH 插件装

包里带了 `cordis.patch.yml`（bundle patch，本体 + 可选 preset）与 `client.js`（web 界面），所以它是一份
完整的 bundle。在 DSH 里安装：

```
plugin_manager  action: install_bundle   target: /path/to/life-ledger-0.2.0.tgz
```

装完 `cordis.patch.yml` 会插两行：

- `life-ledger`——插件本体，应用级。开关仍是按会话、默认关闭：任何目录的会话都要用户自己
  `/life-ledger on` 才开启。
- `preset-life-ledger`——可选 agent preset，把同一个插件装进一个会话组合里，供"这个工作区
  专用"的会话选用。没被选中时它只是一条定义，不产生任何行为。

要用自己的目录自动开、或关掉跨会话库，在 profile 的 `cordis.patch.yml` 里加同名行覆盖配置：

```yaml
- insert:
    - id: life-ledger
      name: life-ledger
      config: { autoOnDirs: ['/srv/life-ledger-workspace'], memory: true }
```

设置页里能改的是机器配置（运行状态、跨会话库、远端出口、账桌面板、L3 预授权范围、
数据进出口、高级区的分类关键词、框架文本与文档路径）；作息/体重/配额基准是规矩，
在对话里改，不进设置页。

## persona：默认中性秘书

注入框架的六段（身份、职责、配额逻辑、记录纪律、不罚原则、提醒方式）以及段落标签、
配额用词，全部由 persona 预设提供。默认是 `secretary`——一个只记账、只核对、只提醒的秘书，
不带任何主从角色。

`ledger-dom` 是可选预设，保留原始的归属主从框架。它**只在显式选择时**生效：

```js
resolveConfig({ persona: 'ledger-dom' })   // 切到主从预设
```

写一份自己的预设：复制 `personas/secretary.json` 改文字，放进 `personas/`，再到
`lib/persona.js` 的 `PRESET_FILES` 清单里登记 id，就能用 `persona: '<你的 id>'` 选中。
预设只换注入文本与用词，不改分类表、不改画像字段。

## 命名

三套写法，各管一段，都从旧名换过来了：

| 形态 | 用在哪 |
| --- | --- |
| `life_ledger` | 域前缀（`life_ledger_memory`、`life_ledger_tasks`、`life_ledger_goals`、`life_ledger_verdicts`、`life_ledger_extractions`）、查询工具名 `life_ledger`、差事工具名 `life_ledger_task` |
| `life-ledger` | 包名、`/life-ledger on\|off\|status\|desk` 命令、插件行 id、设置页命名空间、模块注册 id |
| `Life Ledger` / `lifeLedger` | 文档标题、宿主投影键 `lifeLedger` |

旧域前缀的三种写法（蛇形、连字符、驼峰）在仓库、测试、文档、locale 里都是 0 命中；
`tests/plugin-layer.test.mjs` 有一条扫描钉着这件事，避免下一次复制粘贴又带回来。

## 目录结构

```
life-ledger/
  index.js        Host 插件入口（apply / Config / inject），同时把引擎再导出
  client.js       web 界面那半边：会话开关、设置页、账桌面板
  cordis.patch.yml  bundle patch 示例（本体 + 可选 preset）
  locale/         Plugin Manager 读的标题与描述（en / zh）
  icon.svg        插件图标
  lib/            引擎与数据层（persona.js 加载预设，config.js 管默认值与校验）
  personas/       secretary.json（默认）、ledger-dom.json（可选）
  bin/            life-ledger 命令行
  docs/METHOD.md  归类与口径的方法论文档（版本史在里面）
  tests/          node:test 用例（24 个文件）
  README.md
  PRIVACY-REVIEW.md  原私有仓每个路径的去留结论
  VERIFICATION.md    第一版与第二版的验证记录
```

## 测试

```bash
npm test        # 554 tests / 548 pass / 0 fail / 6 skip
npm run check   # index.js、client.js、lib/*.js、bin/*.mjs 逐个 node --check，外加三份 JSON 能解析
```

其中 6 条 skip 是「真实模型层」用例：公开版没有装模型抽取后端，用例检测到缺实现后自行跳过，
不是被压成静默通过。详见 `VERIFICATION.md`。

`tests/plugin-layer.test.mjs`（10 条）测的不是账本逻辑，而是"这个包真的能当插件装"：清单里
指的文件都在、bundle patch 的名字与包名对得上、浏览器那半边的注册 id 与包名一致、入口能
import 出 `apply` / `Config` / `inject`，以及运行时文件里没有私路径、私地址、私密钥与私有
文档名。

## 隐私与数据

引擎本身不发网络请求、不读本机文件、不调模型。装上插件之后才有落盘与宿主调用，都写在
`PRIVACY-REVIEW.md` 里：

- 跨会话库落在 `~/.dsh/storages/life_ledger_*` 下，目录 0700、文件 0600。
- `lib/remote.js` 的远端出口默认 `enabled: false`，关闭时是彻底的 no-op；密钥只存路径字符串，
  插件从不读密钥内容。
- `injectFiles` 默认空清单，公开版不注入任何本机文件。
- 原私有仓里的真实会话、人物档案、部署配置一律没有进这个仓库，逐条结论见 `PRIVACY-REVIEW.md`。

## 路线图

活的清单在 `docs/ROADMAP.md`（"仍未做的"一节按优先级列，含诚实差距：真机链路 BLOCKED、
跨进程并发收口中残差为 LWW 静默丢失、真 Graphiti 端到端无服务）。README 不再另存一份，避免两处分叉。

## License

MIT，见 `LICENSE`。
