# 隐私审查：原仓库每个路径的去留

这份清单对私有仓 `control-ledger` 的每一个顶层与敏感路径给出结论：搬进 `life-ledger/`、重写、
还是不带。判定标准只有三条：是否含真实会话原文、是否含真实路径/地址/密钥、是否和 DSH 宿主绑死。

结论分四类：

- **搬**：脱敏后原样进公开版。
- **重写**：功能保留，正文另写（原文含私域内容）。
- **替代**：用一份新实现顶替（例如宿主校验器）。
- **不搬**：不进公开版，并说明原因。

## 顶层

| 原路径 | 结论 | 说明 |
| --- | --- | --- |
| `.git/` | 不搬 | 私有提交历史；公开版另起一个独立仓 |
| `AGENT.md` | 不搬 | 内部开发规范，含私有流程与口令 |
| `client.js` | 不搬 | DSH web 界面 bundle（97KB），与宿主前端绑死，含设置页文案与私有目录名 |
| `cordis.patch.yml` | 不搬 | bundle 装配，含 `/home/<user>/...` 真实目录 |
| `icon.svg` | 不搬 | 私有品牌图标，第一版不发布图标 |
| `index.js` | 不搬 | DSH 插件入口（2188 行），用宿主 ctx 的 tools/storage/commands/systemPrompt，脱离宿主无意义 |
| `package.json` | 重写 | 包名、脚本、依赖、描述全部另写；去掉 `@local/control-ledger` 与 dsh bundle 段 |
| `README.md` | 重写 | 原文含私域机制与真实目录 |
| `locale/en.json`、`locale/zh.json` | 不搬 | 界面描述文案，含 `/home/<user>/...`、主从措辞；第一版无 UI |
| `node_modules/` | 不搬 | 依赖目录，公开版零依赖 |
| `.gitignore` | 重写 | 只留通用规则 |
| `.caddy-backup-20251128.json`、`.caddy-new-20251128.json` | 不搬 | 反代配置，含域名/证书/密钥 |
| `.serena/` | 不搬 | 编辑器状态，含本机索引 |
| `.verify-22e/` | 不搬 | 验证快照副本，内含 index.js / docs 的私有版本 |
| `weather-globe/` | 不搬 | 与本项目无关的另一个项目目录 |
| `人物档案/` | 不搬 | 虚构人物创作稿，与这个工具无关 |

## `lib/`（14 个文件）

全部是纯 JS 模块，只用 `node:` 内置包。结论：**搬**，但做了下列去敏。

| 原路径 | 结论 | 去敏动作 |
| --- | --- | --- |
| `lib/config.js` | 搬 | 清空 `DEFAULT_AUTO_ON_DIRS` / `DEFAULT_INJECT_FILES` 里的 `/home/<user>/...`；`DEFAULT_FRAMEWORK` 改为从 persona 预设取；新增 `persona` 字段 |
| `lib/taxonomy.js` | 搬 | 原样（无路径、无密钥） |
| `lib/fold.js` | 搬 | 原样 |
| `lib/profile.js` | 搬 | 配额状态用词改为从 persona 取（默认中性，`ledger-dom` 还原原词） |
| `lib/section.js` | 搬 | 六段标签、标题、配额用词改为从 persona 取 |
| `lib/json.js` | 搬 | 原样 |
| `lib/memory.js` | 搬 | 原样（跨会话存储桥，宿主调用时才用 ctx） |
| `lib/tasks.js` | 搬 | 原样 |
| `lib/goals.js` | 搬 | 原样 |
| `lib/verdicts.js` | 搬 | 原样 |
| `lib/remote.js` | 搬 | 原样；远端出口默认 `enabled: false`，密钥路径是占位 `~/.dsh/...`，无真实密钥 |
| `lib/extract.js` | 搬 | 原样（模型抽取，需要注入 completer 才启用） |
| `lib/classify-model.js` | 搬 | 原样 |
| `lib/extraction-cache.js` | 搬 | 原样 |

新增 `lib/persona.js`（预设加载器）与 `lib/index.js`（公开入口）；`personas/secretary.json`、
`personas/ledger-dom.json` 是 persona 正本，`ledger-dom` 的框架文本来自原 `DEFAULT_FRAMEWORK`，
作为可选预设保留，默认不启用。

## `docs/`

| 原路径 | 结论 | 说明 |
| --- | --- | --- |
| `docs/METHOD.md` | 重写 | 原文 50KB，含个人口径史、真实案例复盘、私域规则；公开版另写一份方法论文档，保留版本史骨架与细分表 |
| `docs/DETAIL.md`、`docs/DETAIL.zh.md` | 不搬 | 用户可见行为说明，含私域示例 |
| `docs/extract-prompt.md` | 不搬 | 模型抽取提示词，含私域语气与角色 |
| `docs/governess-comms-review.md` | 不搬 | 真实报备会话的复盘 |
| `docs/governess-requirements.md` | 不搬 | 要求书，含私域机制与真实目录 |
| `docs/governess-requirements.md.bak-audit-20261129-160358` | 不搬 | 上述文件的历史备份 |
| `docs/ledger-classes.md` | 不搬 | 分类设计稿，含私域例子 |
| `docs/deploy-graphiti.md` | 不搬 | 部署说明，含端点与凭据位置 |
| `docs/wiring-design.md` | 不搬 | 远端接线设计，含密钥与密封细节 |
| `docs/preview.svg` | 不搬 | 界面预览 |
| `docs/settings-mockup.html` | 不搬 | 设置页样稿 |
| `docs/settings-mockup.html.bak-m2` | 不搬 | 上述样稿的历史备份 |
| `docs/verify-live-checklist.md` | 不搬 | 实机验证清单，含真实路径与账号操作 |

## `scripts/`

| 原路径 | 结论 | 说明 |
| --- | --- | --- |
| `scripts/*-test.mjs`（taxonomy / profile / memory / tasks / goals / verdicts / 等） | 搬（入 `tests/`） | 纯引擎用例原样搬入；更新了 persona 相关断言与路径 |
| `scripts/imports/<session-id>-conclusions.json`、`expanded-sweep-conclusions.json` | 不搬 | 真实对话原文与真实 session id / 归档路径 |
| `scripts/host-values.mjs` | 替代 | 引用宿主 `@deepseek-ai/dsh-util-values`；公开版用 `tests/json-value.mjs` 重实现同一校验契约 |
| `scripts/ensure-host-deps.mjs`、`link-host-deps.mjs` | 不搬 | 只为把宿主 schemastery 链进 checkout；公开版零依赖，不需要 |
| `scripts/live-memory-check.mjs`、`reconcile-remote.mjs`、`import-archive.mjs`、`import-expanded.mjs`、`import-joplin.mjs` | 不搬 | 需要宿主存储栈与真实归档文件 |
| `scripts/r4-fork-setup.mjs`、`verify-r4-fork.mjs`、`verify-volatile-write.mjs`、`verify-r3-hotchange.mjs`、`verify-r3-hotconfig.mjs`、`repro-volatile-gate.mjs` | 不搬 | 实机/热更新验证脚手架，绑宿主 |
| `scripts/verify-*.md`（r3/r4 记录、graphiti 关闭记录） | 不搬 | 验证记录，含真实环境细节 |
| `scripts/host-smoke.mjs`、`selftest.mjs`、`client-smoke.mjs`、`tool-visibility-test.mjs`、`snapshot-read-test.mjs`、`llm-completer-test.mjs`、`scheduler-test.mjs` | 不搬 | 测宿主接线（`apply`、工具可见性、界面、调度），公开版不含宿主层 |

## 仓库外的真实数据

| 位置 | 结论 | 说明 |
| --- | --- | --- |
| `~/.dsh/storages/control_ledger_memory/`（会话事实库） | 不搬 | 真实台账数据，从不进仓库 |
| `~/.dsh/storages/control_ledger_*` 其余域 | 不搬 | 同上 |
| `~/.dsh/sessions/.../session.v4.jsonl.zstd` | 不搬 | 真实会话日志 |

## 去敏后复查

- 对 `lib bin tests personas docs` 与 README 跑私有绝对路径、私有会话目录名、私有项目名、
  人物档案角色名的检索 → 0 命中（清单里这些写成 `/home/<user>/...`、`~/.dsh/...` 占位）。
- 会话 id：`tests/memory.test.mjs` 用占位值；`tests/profile.test.mjs` 早先那条用例注释点过真实库
  的会话 id 与 seq、并逐字引用过报备原文，已改成自造的假设句、普通 seq，注释不再指向任何真实
  记录（见 `VERIFICATION.md` 第 5 节）。同一条假设句在 `lib/taxonomy.js`、`tests/taxonomy.test.mjs`
  里的举例也换成了自造句子；`lib/profile.js` 注释里那处真实放行日期换成了 `〈日期〉` 占位。
- 无 `sk-*` / `ghp_*` / `BEGIN PRIVATE KEY` / 手机号 / 邮箱命中。
- 配置默认值（作息 06:30 / 23:00、体重目标 65kg ±0.5、配额 1 次 / 7 天）是 `lib/config.js` 的代码
  默认值，写死成"能跑起来的例子"，不是从台账里导出的数据；改它们不影响任何已存记录。
- 测试里唯一的临时目录来自 `node:os` 的 `tmpdir()`，用例结束即删。
