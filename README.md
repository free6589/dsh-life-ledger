# Life Ledger

**把日常对话整理成可追溯的事实、认知、目标、任务与行动记录。**

*Life Ledger is a DSH plugin that turns conversation-derived information into reviewable facts, evidence-linked cognition, goals, tasks, and action records.*

[![Tests](https://github.com/free6589/life-ledger/actions/workflows/test.yml/badge.svg)](https://github.com/free6589/life-ledger/actions/workflows/test.yml)
**v0.2.0** · Node.js ≥ 20 · MIT

Life Ledger 是运行在 **DeepSeek Harness（DSH）** 中的个人信息整理与管理插件。它读取已开启会话中的消息，将内容整理为结构化记录，并在宿主中提供记忆查询、认知、规划、行动记录和只读账桌。

它不是一个脱离 DSH 独立运行的聊天应用，也不会把行动建议自动当成已执行的事。

## 一张图看懂

![Life Ledger 工作流：对话经过采集、事实整理、认知、规划、行动授权和审计](docs/assets/life-ledger-workflow.svg)

这张图描述的是代码中的处理边界，不代表每条消息都会自动走完整条流程：目标由用户决定，行动候选需要经过授权，执行结果才会进入行动记录。

## 七个界面视图

![Life Ledger 七视图功能示意图，非实际运行截图](docs/assets/life-ledger-views.svg)

当前 Web 界面有七个视图。图中是按 `client.js` 的真实视图结构绘制的**功能示意图，不是 DSH 实际运行截图**。目前没有可供本次任务使用的真实 DSH 浏览器环境，因此没有伪造或拼接产品截图。

| 视图 | 看什么 |
| --- | --- |
| **总览** | 关键计数、近期情况和需要留意的事项 |
| **规划** | 目标、任务、期限、依赖关系与进度偏差 |
| **认知** | 已确认判断、推断、待验证假设及其事实证据 |
| **记忆** | 已记录事实、分类统计和最近记录 |
| **行动** | 行动候选与实际执行记录，分别展示 |
| **审计** | 行动结果、被拒绝的操作和事实修订 |
| **生活台账** | 欠账、案底、赏罚等台账正文；只读 |

## 核心能力

### 记忆：让信息有出处

- 将开启会话中选定角色的消息整理为分类事实。
- 记录来源、时间、结构化字段和方法论版本。
- 支持跨会话检索、事实修订、软删除、导入和导出。
- 长期画像保存派生结论，不把画像当作原始事实。

默认使用关键词分类，不会默认调用模型。模型辅助抽取需要显式切换 `extractMode` 并配置可用的 DSH 模型服务。

### 认知：把事实与判断分开

- 从事实中派生认知，每条认知都能回指事实 ID。
- 区分已确认、推断和待验证假设。
- 支持确认、驳回或保留判断；缺少证据的判断不会生成。
- 认知纠正簿只在插件运行期内存中保留；插件实例重建后会清空。

### 规划：看清目标和下一步

- 目标具有状态与进度偏差识别。
- 任务支持期限、前置依赖和阻塞关系。
- 目标由用户决定；任务可通过 DSH 工具管理。

### 行动：建议、授权、执行分别记账

- 根据认知、任务和目标偏差发现行动候选。
- 候选不等于执行；执行结果记入有界行动账（最多 500 条，内存态），并区分完成、拒绝和失败。行动账不是跨重启审计存档。
- L3 只允许已登记范围内的可逆操作；L4 删除、数据外发、财务决定等高风险操作，每次都需要用户当场批准。

### 生活台账：提供可检查的记录面板

- 汇总欠账、案底和赏罚等台账信息。
- 七视图和侧边栏账桌均为只读展示，不在面板内直接核销或修改事实。

## 工作原理与数据边界

![Life Ledger 系统架构：DSH Host、Life Ledger 插件、Web 展示、本地存储和可选远端出口](docs/assets/life-ledger-architecture.svg)

- **DSH 是运行宿主。**插件通过 Host 接入会话事件、命令、工具、系统提示和配置服务。
- **本地数据分域保存。**事实、画像与版本在 `life_ledger_memory`；目标、任务和裁决先例分别在 `life_ledger_goals`、`life_ledger_tasks`、`life_ledger_verdicts`。这些都由 DSH `storageDomain` 管理；远端数据不是本地事实的替代品。
- **部分运行态数据不持久化。**行动账最多保留 500 条，认知纠正簿也仅在插件运行期内存中；不能把它们当作跨重启的完整历史。
- **前端只负责展示。**Web 界面通过 `/life-ledger desk` 和 `/life-ledger desk-json` 读取 Host 生成的内容；设置写入经过 Host 的配置表单与 Schema 校验。
- **远端出口默认关闭。**只有显式启用后才会向可选的 Graphiti 出口发送数据；密封模式默认是 `sealed`。
- **事实、推断与假设分开。**认知保留证据引用，用户可以纠正判断。
- **建议不是执行。**行动候选与执行记录分开；L3 需要范围授权且必须可逆，L4 每次需要当场批准。
- **账桌只读。**设置页能改的是配置，不会绕过 Host 直接写本地配置文件。

如果 DSH 环境没有挂载跨会话 `storageDomain`，插件会降级为会话内派生；跨会话记忆不会因此变成可用状态。

## 安装与快速开始

**要求：** Node.js 20 或更新版本，并已运行 DSH。

### 1. 获取插件包

```bash
git clone https://github.com/free6589/life-ledger.git
cd life-ledger
npm pack
```

`npm pack` 会在当前目录生成 `life-ledger-0.2.0.tgz`。

### 2. 通过 DSH Plugin Manager 安装

在 DSH 的 Plugin Manager 中调用 `install_bundle`，把 `target` 指向刚生成的 tarball 完整路径：

```yaml
action: install_bundle
target: /absolute/path/to/life-ledger-0.2.0.tgz
```

以上是 Plugin Manager 操作参数，不是终端命令。安装包内的 `cordis.patch.yml` 会注册插件本体和可选的 `life-ledger` preset。

### 3. 在会话中开启

```text
/life-ledger status
/life-ledger on
/life-ledger desk
/life-ledger off
```

开关按会话生效，默认关闭。开启后，该会话的消息才会进入记录流程；关闭后停止本会话的注入和记录。`/life-ledger desk` 输出只读文字账桌。要看七视图，在 DSH 侧边栏打开「生活台账」面板。

常用命令：

| 命令 | 用途 |
| --- | --- |
| `/life-ledger status` | 查看本会话开关状态 |
| `/life-ledger desk` | 查看只读文字账桌 |
| `/life-ledger search <关键词> [条数]` | 搜索事实 |
| `/life-ledger audit [条数]` | 查看行动与事实修订审计 |
| `/life-ledger export [会话] [分类]` | 导出事实 JSON |
| `/life-ledger import <JSON数组>` | 导入事实；每次最多 100 条 |
| `/life-ledger digest` | 生成周期小结；默认没有 L3 预授权时会被拒绝并留痕 |
| `/life-ledger act <key> [时限]` | 记录行动建议；提供时限时可派成任务 |

### 本地开发与测试

```bash
npm install
npm run check
npm test
```

项目无第三方运行时依赖。CLI 入口为 `bin/life-ledger.mjs`，可通过 npm 包的 `life-ledger` 命令使用。

## 配置从哪里开始

设置页分组管理机器配置。高级配置不必全部改动，建议先理解下面几项：

| 配置方向 | 关键项 | 作用 |
| --- | --- | --- |
| **基础运行** | `roles`、`autoOnDirs`、`deskPanel` | 选择采集角色、目录级自动开启范围和账桌入口 |
| **记忆与存储** | `memory`、`injectFiles`、`maxRecords` | 控制跨会话记忆写入、可选提示文件和会话记录容量 |
| **分类规则** | `categories`、`extractMode`、`classifyModel`、`frameworkVersion` | 调整分类方式；规则口径变化时按方法论文档升级版本 |
| **行动与安全** | `actionGrants` | 登记 L3 可逆操作的允许范围；默认空数组 |
| **远端出口** | `remote.enabled`、`remote.url`、`remote.sealMode` | 配置可选远端出口；默认关闭，密封模式默认 `sealed` |

会话开关 `/life-ledger on|off` 与全局机器配置是两回事。不要通过 `autoOnDirs` 代替对会话开关行为的理解。

## 项目结构

```text
life-ledger/
├── index.js              # DSH Host 插件入口、命令和工具
├── client.js             # Web 设置页、会话开关和只读账桌
├── cordis.patch.yml      # DSH bundle 与 preset 装配
├── lib/
│   ├── facts.js          # 事实治理、导入导出与搜索
│   ├── cognition.js      # 认知派生
│   ├── goals.js          # 目标与偏差
│   ├── tasks.js          # 任务与依赖
│   ├── action.js         # 授权、执行与行动记录
│   ├── memory.js         # DSH 跨会话存储桥
│   └── remote.js         # 可选远端出口
├── personas/             # 默认 secretary 与可选 ledger-dom
├── bin/                  # CLI
├── locale/               # 中英文界面文案
├── docs/                 # 方法论、路线图与状态记录
└── tests/                # Node.js 测试
```

## 深入文档

- [方法论与分类规则](docs/METHOD.md) —— 分类、抽取、画像和版本变更。
- [隐私审查](PRIVACY-REVIEW.md) —— 数据范围、敏感路径和远端边界。
- [升级路线图](docs/ROADMAP.md) —— 已完成内容、取舍和剩余差距。
- [验证记录](VERIFICATION.md) —— 曾执行的验证及环境限制。
- [项目状态账本](docs/STATUS.md) —— 阶段总结；其中统计数字属于该文档记录时点。
- [DSH 插件入口](index.js) · [Web 界面](client.js) · [配置定义](lib/config.js) · [许可证](LICENSE)。

## 设计边界

Life Ledger 不承诺替用户决定目标，也不把模型推断自动升级成事实。它提供的是一套可追溯的数据整理、认知和行动记录机制；哪些信息进入台账、哪些判断被确认、哪些行动获准执行，仍由用户控制。

---

**Life Ledger · Record clearly. Think with evidence. Act with permission.**
