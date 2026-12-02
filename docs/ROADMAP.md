# 数字大脑升级路线图

> 本文是执行路线，不是愿景。每一阶段都要落到代码、测试和提交上。
> 当前基线：`FRAMEWORK_VERSION 1.7.1`，24 个测试文件 / 316 用例（310 过 0 挂 6 跳）。

## 一、现状调查结论（CONFIRMED）

以下每条都经过读码或跑命令确认，不是推测。

### 1.1 代码结构

| 模块 | 行数 | 职责 |
| --- | --- | --- |
| `lib/memory.js` | 3228 | 跨会话存储：facts / profile / versions 三表 |
| `index.js` | 2197 | DSH 宿主：注入段、查询工具、命令、turn/end 写 |
| `client.js` | 1874 | WebUI：开关、设置页、账桌面板 |
| `lib/fold.js` | 1025 | 纯折叠：事件 → 会话状态 |
| `lib/profile.js` | 977 | 画像派生：体重/释放/违规/健康 |
| `lib/taxonomy.js` | 847 | 分类词表 + 正则抽字段 |
| `lib/remote.js` | 842 | 远端出口：打包、密封、补发、熔断 |
| `lib/goals.js` | 810 | 目标本（**未接线**） |
| `lib/tasks.js` | 798 | 差事本：pending/overdue/completed |
| `lib/config.js` | 793 | 配置解析 + Standard-Schema |
| `lib/extract.js` | 610 | 抽出结果的验证与归一 |
| `lib/verdicts.js` | 576 | 裁决先例库 |
| 其余 | ~900 | section / classify-model / extraction-cache / persona / json |

### 1.2 Graphiti 集成（实情）

`lib/remote.js` 是唯一的远端出口，`enabled: false` 时返回不影响任何东西的 no-op 对象，
`createRemote()` 关闭时「不碰 fs、不碰 crypto、不碰网络」。

**职责边界（已确立，不要打破）**：
- 本地 `facts` 表是唯一事实源，来源、修改历史、生命周期全在本地。
- 远端只收「同一行的加密副本」，用于跨机检索（`scope: "global"` 的远程分支）。
- 远端不可用时本地照常工作；`enabled: false` 是合法部署形态。
- **不把核心事实绑定在 Graphiti 里** —— 现状已满足，新增能力不得破坏。

### 1.3 已确认的真实缺陷

以下为调查中逐条验证的问题（不足 20 个不凑数）。

| # | 缺陷 | 证据 | 严重度 |
| --- | --- | --- | --- |
| D1 | **事实模型只有 10 个键，无 id / 来源 / 可信度 / 用户确认 / 修正历史 / 生命周期** | `lib/memory.js:479 factOf()` 返回固定十键 | 高 |
| D2 | **事实与推断不分层**：模型抽取结果、关键词结果、用户原话全落同一形状 | `factOf()` 无 epistemic 字段；`lib/extract.js` 结果直接并入 `fields` | 高 |
| D3 | **无修正 / 删除 / 导出 API**：`lib/memory.js` 导出清单里没有 revise / confirm / forget / export | `grep "^export " lib/memory.js` | 高 |
| D4 | **`lib/goals.js` 完全未接线**：`index.js` 零引用，无工具、无注入、无测试文件 | `grep goals index.js` 返回空 | 高 |
| D5 | **任务无依赖关系与阻塞状态**：`TASK_STATUSES = pending/overdue/completed`，无 `blocked`，无 `dependsOn` | `lib/tasks.js:57` | 中 |
| D6 | **无 Action 层**：全仓无 `action` 模块，无分级授权 L0–L4，无执行审计 | `ls lib/` | 高 |
| D7 | **无审计域**：变更历史只存在于内存计数，无持久化审计表 | `audit` 仅出现在内存计数器 | 中 |
| D8 | 目标状态只有 `active/achieved/abandoned`，缺 `paused/failed/needs-review` | `lib/goals.js:58` | 中 |
| D9 | 目标完成与任务完成不区分「用户声称」与「系统验证」 | `achieveGoal` 无验证路径 | 中 |
| D10 | 注入段无 token 预算，全量快照可能撑爆上下文 | `lib/section.js` 固定 20 条/类 | 中 |

## 二、阶段划分与依赖

```
P1 事实模型 ──┬─→ P2 认知引擎 ──┬─→ P3 规划引擎 ──→ P4 行动引擎 ──→ P5 界面
              │                  │
              └─→ 审计写入 ──────┘
```

### P1 · 统一事实模型（已完成 · 95938c3 / d9720cc / 2c4035d）

- **T1.1** `lib/facts.js`：事实模型 v2（id / source / sourceRef / recordedAt /
  validFrom / validTo / confidence / epistemic / confirmed / revisions /
  lifecycle / entities）。
  - epistemic 五类：`stated`（用户明说）/ `reported`（用户报备经历）/
    `extracted`（系统提取）/ `inferred`（AI 推断）/ `hypothesis`（未验证假设）。
  - **硬规则**：`hypothesis` 不得自动升格为前三类。
- **T1.2** `lib/memory.js` 扩展：`factOf` 产出 v2，旧 10 键仍在顶层（向后兼容），
  旧行读取时新字段取默认值。
- **T1.3** 修正/确认/删除/导出：`reviseFact` / `confirmFact` / `forgetFact`（墓碑软删）/
  `exportFacts`（按会话/分类/时间过滤）。
- **T1.4** 回归测试 `tests/facts.test.mjs`，至少 12 例。

**验收**：`npm test` 全绿，旧数据可读，五类 epistemic 可判定，hypothesis 不可升格。

### P2 · 认知引擎（已完成 · 79f3d92）

- **T2.1** `lib/cognition.js`：从事实派生认知条目（模式、趋势、矛盾、风险），
  每条带 `evidence[]`（事实 id 列表）+ `confidence` + `kind`
  （`confirmed` / `inferred` / `hypothesis`）。
- **T2.2** 矛盾共存：同主题允许多条 `hypothesis` 并存，不互相覆盖。
- **T2.3** 用户纠正：`correctCognition` 把条目降级或标 `rejected`，并记录原因。
- **T2.4** 过期识别：`staleCognitions(now)` 返回超出有效期的条目。
- **T2.5** 禁止事项写进代码注释与测试：不得输出医学诊断措辞；
  不得因少量事实生成「永久标签」（`minEvidence` 门槛）。

**验收**：每条认知能回指事实 id；改一条事实能触发相关认知重算；
用户纠正后旧认知不再注入。

### P3 · 规划引擎（已完成 · 66beab5 / 65b95ec）

- **T3.1** 接活 `lib/goals.js`：注册 `life_ledger_goal` 工具，只读 + 建议，不改状态。
- **T3.2** 目标状态扩展：`paused` / `failed` / `needs-review`，并区分
  「用户声称完成」与「系统验证完成」（`achievedBy: 'user' | 'system'`）。
- **T3.3** 任务依赖：`dependsOn[]` + `blocked` 状态 + `blockedBy` 原因。
- **T3.4** 阻塞识别：`scanBlocked(tasks)` 找出被上游卡住的任务。
- **T3.5** 目标偏差：`goalDrift(goal, tasks, now)` 判断「目标在走 / 停滞 / 偏航」。

**验收**：能建目标、拆阶段、挂任务、识别阻塞、报偏差；历史调整不丢。

### P4 · 行动引擎（已完成 · 14183bf / ca549ed / e14be18）

- **T4.1** `lib/action.js`：分级授权 L0–L4，`authorize(action)` 判定是否放行。
- **T4.2** 执行审计：每次行动落一条记录（原因、证据、内容、级别、时间、结果、回滚方式）。
- **T4.3** 幂等：同一 `actionKey` 重复提交只执行一次。
- **T4.4** 主动发现：`discover()` 从认知与规划结果里产出候选行动，**只建议不执行**。
- **T4.5** L4 硬闸：不可逆操作 / 数据外发 / 删除必须显式授权，默认拒绝。

**验收**：L4 默认拒绝有测试证据；重复提交不重复执行；执行历史可查。

### P5 · 界面与审计（未开始）

- **T5.1** 注入预算：`lib/section.js` 加 token 估算与按需裁剪。
- **T5.2** 账桌面板扩展：认知、目标、行动三块只读视图。
- **T5.3** 数据导出入口：命令行 + 设置页按钮。

## 三、工程纪律

1. 每个阶段独立分支，PR 小而完整。
2. 每个缺陷修复必须带回归测试。
3. 不降断言、不跳测试、不改预期来制造通过。
4. 不动 DSH 插件生命周期，不重启实例（热加载生效）。
5. 不删用户数据；迁移必须有备份与回滚。
6. 子代理自报不算验收，必须自己看代码和测试输出。

## 四、当前差距

| 目标能力 | 现状 | 差距 |
| --- | --- | --- |
| 记住用户 | 事实模型 v2：来源/可信度/生命周期/修正历史齐全 | 无向量检索，只有结构化查询 |
| 理解用户 | 认知引擎：每条判断回指事实 id、分推断与假设 | 无周期性重算调度 |
| 分析用户 | 五个派生器 + 冲突识别 | 无长期趋势窗口（只看全量/七天） |
| 规划用户 | 目标本已接线（只读工具）、差事有依赖与阻塞 | 无自动拆解、无偏差计算 |
| 管理执行 | blocked 状态 + 阻塞识别 | 无优先级计算、无复盘 |
| 主动行动 | Action 引擎：L0–L4 授权、幂等、审计、发现 | 无真实执行器（只到建议层） |
| 数据权利 | 修正/确认/墓碑/导出全通 | WebUI 尚无入口 |

## 五、本阶段成果（P1–P4）

10 个提交，+3026 行，测试 316 → 381（371 → 375 通过，0 挂，6 跳）。

| 提交 | 内容 |
| --- | --- |
| `95938c3` | 事实模型 v2（lib/facts.js，17 例） |
| `d9720cc` | factOf 产出 v2（24 键契约钉死） |
| `2c4035d` | 桥接层治理：取/改/确认/墓碑/取代/导出（5 例） |
| `79f3d92` | 认知引擎（lib/cognition.js，23 例） |
| `66beab5` | 差事依赖与阻塞（4 例） |
| `14183bf` | 行动引擎（lib/action.js，15 例） |
| `ca549ed` | 注入段接纳认知/行动块 |
| `e14be18` | 宿主注入接线 |
| `65b95ec` | 目标本接线（只读工具） |

**未做**：L3/L4 的宿主侧能力、向量检索、WebUI 独立视图（现在挂在账桌上）。

## 六、两个刻意的"不做"

以下两条不是漏做，是想清楚后决定不做。记在这里，免得后来的人当 bug 修。

### 1. 认知不持久化

认知是**事实的函数**。事实一变（修正、删除、新增），认知就该跟着变。存盘只会带来
「认知说 A、事实说 B」两个人各说一套的局面，而判谁对要花更多代码。

代价是每轮现算。实测 1000 条事实派生 2.8ms，`tests/cognition.test.mjs` 里有一条
守门测试（50ms 上限）盯着这个成本。什么时候现算贵到撑不住，再谈缓存；在那之前，
"少一层可能出错的东西"比"省 3 毫秒"值。

### 2. 行动回滚只记录不执行

每条行动可以带 `rollback`（一句"怎么撤回"），但引擎**不执行**它。理由是回滚本身
也是一次行动，也该过授权闸、也该留痕；把它塞进执行器的失败分支里，等于开了一条
绕过授权的后门。要撤回，就再发一条受控的行动。
