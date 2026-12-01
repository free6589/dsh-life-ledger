# 第一版验证记录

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
后端，用例检测到缺实现后调用 `t.skip` 并打印缺哪块，不是静默通过。其余 301 条全部执行通过。

覆盖的模块：taxonomy 29、profile 34、persona 8、verdicts 19、memory 70、tasks、goals、
hashjson、keycollide、valueseal、perf、daybucket、flags-seq、release-cache-key、
stalecache-key、generation-cleanup、rwkey-norm、normalize-tail、negzero、extract-wiring、
classify-model、prefill 等。

## 2. 语法检查

```
$ npm run check
> for f in lib/*.js bin/*.mjs; do node --check "$f" || exit 1; done
（无输出即通过）
```

`lib/` 15 个文件、`bin/` 1 个文件逐个 `node --check` 通过。

## 3. 从零安装

消费端（装 tgz）：

```
$ npm pack --pack-destination /tmp
life-ledger-0.1.0.tgz   （total files: 25）

$ mkdir /tmp/ll-zero && cd /tmp/ll-zero && npm init -y && npm install /tmp/life-ledger-0.1.0.tgz
added 1 package, and audited 2 packages in 1s
found 0 vulnerabilities

$ ./node_modules/.bin/life-ledger personas
secretary	中性秘书	(default)
ledger-dom	归属台账（主从）	可选预设：原「归属台账」的主从框架…仅供选择，不是默认值。

$ node -e "import('life-ledger').then(m => console.log(m.classifyMessage('昨晚23:40睡，今早64.8kg').category, m.DEFAULT_PERSONA))"
weight secretary
```

贡献端（新目录、无 node_modules、无 .git）：

```
$ tar --exclude=.git --exclude=node_modules -cf - . | (cd /tmp/ll-clean && tar xf -)
$ cd /tmp/ll-clean && npm test
ℹ tests 307 / pass 301 / fail 0 / skipped 6
$ npm run check   → 通过
```

两次都是零第三方依赖，`npm install` 不拉任何运行期包。

## 4. persona 切换

默认（不传 persona）：

```
$ life-ledger section | head -9
## 生活台账（本会话已开启）
身份：你是这台生活台账的秘书…
职责：三件事归你：记录权…核对权…提醒权…
配额逻辑：配额是弹性的，不是无限的…
记录纪律：…
不罚原则：…
提醒方式：…
基准：作息 06:30 起 / 23:00 睡；体重目标 65kg（容差 ±0.5）；配额上限 1 次 / 7 天。
```

显式选 `ledger-dom`：

```
$ life-ledger section --persona ledger-dom | head -3
## 归属台账（本会话已开启）
身份：狗是归属主人的所有物、玩物…
三权交出：…
```

画像结论同样跟 persona 走：默认 `- 配额：无配额记录 · 配额上限 7 天`，`ledger-dom` 下
`- 释放：无释放记录 · 释放上限 7 天`。这些由 `tests/persona.test.mjs` 的 8 条断言钉住。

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

第二轮复查（第一次复查后补的）修掉了两处残留，都属"文档与测试注释把私有标识符抄了进去"：

- `tests/profile.test.mjs` 的用例注释原本点出真实库里的会话 id 与 seq，并逐字引用那条报备
  原文。已改成不指向任何真实记录的写法：注释只说"旧口径下判成 approved 的假设句"，用例
  数据换成自造的假设句（`要是我擅自释放了怎么办`），seq 用普通序号。回归断言本身没有放松。
- 本文件第 5 节原本把含私有路径、角色名、会话 id 的检索式原样贴出来——那等于把要挡的东西
  写成正文。已改成只记结论。

`lib/taxonomy.js`、`tests/taxonomy.test.mjs`、`lib/profile.js` 里对同一类假设句的举例也一并
换成了自造句子，`lib/profile.js` 注释里那处真实放行日期改成了 `〈日期〉` 占位。

原私有仓的真实报备会话（`scripts/imports/*.json`）、人物档案、`.caddy-*.json`、`.verify-22e/`
都没有搬进来，逐条结论见 `PRIVACY-REVIEW.md`。`tests/memory.test.mjs` 里的会话 id 是占位值。

## 6. 仓库与远端

```
$ git remote -v
origin  https://github.com/free6589/life-ledger (fetch)
origin  https://github.com/free6589/life-ledger (push)
```

`life-ledger/` 是独立 git 仓库（有自己的 `.git`），不进入外层 `control-ledger` 的提交；
外层 `git status` 只会看到 `?? life-ledger/` 这一条。**未推送**：等用户确认后再 push。

## 7. 未做与限制

- **没推远端。**按任务要求，配置好 origin 即可，push 需要用户确认。
- **不含 DSH 宿主适配层。**`index.js`、`client.js`、`locale/`、`cordis.patch.yml` 留在私有仓；
  公开版是纯引擎 + CLI + 数据层模块，作为 DSH 插件直接挂载这件事留给后续版本。
- **6 条 skip。**见第 1 节，缺的是模型抽取后端，不是被压成静默通过。
- **命名沿用上游。**域前缀 `control_ledger_*` 与工具名 `control_ledger` 未改，避免破坏数据键对齐；
  README 已说明。
