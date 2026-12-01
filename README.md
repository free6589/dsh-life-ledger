# life-ledger

个人生活台账的引擎：把一条条消息归成带类型的记录，折成一份会话投影，算出只含结论的画像，
再把要注入的框架段落按所选的 persona 渲染出来。全部是纯函数，不联网、不落盘、不调模型。

## 这是什么

四个可拆开的环节：

- **归类**（`lib/taxonomy.js`、`lib/fold.js`）：十类主分类往下再分细分，命中数多者胜，并列取先声明。
  一句话没命中主分类时，细分词表还能把它救回来。另有一套正则从原文抽出体重、餐次、拨打量、
  入睡时刻这类结构化字段。
- **折叠**（`lib/fold.js`）：把一串会话事件折成当前状态——按类分组的记录、计数、被裁掉的条数。
- **画像**（`lib/profile.js`）：只从记录里算结论，不存原文：体重最新值与趋势、配额状态与剩余、
  违规计数、健康标记。
- **注入段**（`lib/section.js`、`lib/persona.js`）：把框架六段、画像结论、按类快照拼成一段文本，
  交给上层塞进系统提示。框架文本由 persona 预设提供。

数据层（`lib/tasks.js`、`lib/goals.js`、`lib/verdicts.js`、`lib/memory.js`、`lib/remote.js`）
也在仓库里，都是自带依赖的纯模块，可单独用。

## 第一版包含什么

| 有 | 说明 |
| --- | --- |
| 归类、折叠、画像、注入段 | `lib/` 下的引擎，`npm test` 覆盖 |
| persona 预设 | `personas/secretary.json`（默认）、`personas/ledger-dom.json`（可选） |
| 差事 / 目标 / 裁决先例 / 跨会话存储 / 远端出口 | `lib/` 下的数据层模块 |
| 命令行 | `bin/life-ledger.mjs`：classify / profile / section / personas |
| 测试 | 23 个用例文件，307 个用例 |

第一版**不含**：DeepSeek Harness（DSH）的宿主接线（插件入口、web 界面、设置页、命令注册）。
那部分和宿主 API 绑死，留在私有仓，等引擎在这里稳定后再抽出来单独发。所以在公开版里，
`lib/` 能用、能测，但不能作为一个 DSH 插件直接挂进应用。

## 安装与运行

零第三方依赖，Node ≥ 20。

```bash
# 从本地包安装（仓库根目录已 `npm pack` 出 tgz 时）
npm install /path/to/life-ledger-0.1.0.tgz

# 或者直接在仓库里跑
npm install
npm test
npm run check
```

命令行：

```bash
life-ledger classify "体重 64.8kg"
#{  "category": "weight", "subtype": "weigh", "about": "sub", "fields":{  "valueKg": 64.8 } }

life-ledger section --persona ledger-dom | head -3   # 看主从预设的注入段
echo '[]' | life-ledger profile                     # 空账的画像结论
life-ledger personas                                # 列出可选预设
```

当库用：

```js
import {  classifyMessage, resolveConfig, deriveProfile, profileLines, renderSection } from 'life-ledger'

const record = classifyMessage('昨晚 23:40 睡，今早 64.8kg')
const config = resolveConfig({ persona: 'secretary' })
const profile = deriveProfile([record], config)
console.log(profileLines(profile).join('\n'))
```

## persona：默认中性秘书

注入框架的六段（身份、职责/权、配额逻辑、纪律/禁项、不罚原则、提醒方式）以及段落标签、
配额用词，全部由 persona 预设提供。默认是 `secretary`——一个只记账、只核对、只提醒的秘书，
不带任何主从角色。

`ledger-dom` 是可选预设，保留原始的归属主从框架（狗 / 主人）。它**只在显式选择时**生效：

```js
resolveConfig({ persona: 'ledger-dom' })   // 切到主从预设
```

写一份自己的预设：复制 `personas/secretary.json` 改文字，放进 `personas/`，再到
`lib/persona.js` 的 `PRESET_FILES` 清单里登记 id，就能用 `persona: '<你的 id>'` 选中。
预设只换注入文本与用词，不改分类表、不改画像字段。

## 目录结构

```
life-ledger/
  lib/            引擎与数据层（persona.js 加载预设，config.js 管默认值与校验）
  personas/       secretary.json（默认）、ledger-dom.json（可选）
  bin/            life-ledger 命令行
  docs/METHOD.md  归类与口径的方法论文档（版本史在里面）
  tests/          node:test 用例
  README.md
  PRIVACY-REVIEW.md  原私有仓每个路径的去留结论
  VERIFICATION.md    第一版验证记录
```

## 测试

```bash
npm test        # 307 tests / 301 pass / 0 fail / 6 skip
npm run check   # 对 lib/*.js 与 bin/*.mjs 逐个 node --check
```

其中 6 条 skip 是「真实模型层」用例：公开版没有装模型抽取后端，用例检测到缺实现后自行跳过，
不是被压成静默通过。详见 `VERIFICATION.md`。

## 命名

引擎里沿用了上游内部命名：域前缀 `control_ledger_*`、工具名 `control_ledger`。公开版没改，
因为改了会破坏已有数据的键与新老版本对齐。对外包名是 `life-ledger`；内部标识按上面的旧名读即可。

## 隐私与数据

引擎不发网络请求、不读本机文件、不调模型。`lib/remote.js` 的远端出口是一组开关，默认
`enabled: false`，关闭时是彻底的 no-op。跑测试用的临时目录在系统 tmp 下，用例结束即删。
原私有仓里的真实会话、人物档案、部署配置一律没有进这个仓库，逐条结论见 `PRIVACY-REVIEW.md`。

## 路线图

- v0.2：把跨会话存储抽成一个可替换的适配器（内存 / 文件 / 自定义后端）。
- v0.3：抽出 DSH 宿主适配层，恢复插件与设置页。
- v0.4：模型抽取后端改为可注入的 completer，开箱只有关键词路径。

## License

MIT，见 `LICENSE`。
