# Life Ledger 升级账本（最终报告草稿，常更）

任务书第十四节要的 9 项，用提交记录对账。细节（PR 表、缺陷清单、差距表）在
`docs/ROADMAP.md`，这里只写结论与出处，不抄表。goal 保持 active——外部阻塞仍在，
这不是结项报告，是"诚实完成"的账本先立起来。

保鲜纪律（ROADMAP §三第 7 条，双向提醒）：改动了本文件引用的数字或结论，
同一 PR 内同步更新对应条；只改实现不改结论的不用动。账本 stale 了，
"诚实完成"四个字就立不住。

统计口径：2026-12-02 → 2026-12-05，`git log` 实数；测试数为本轮实跑。

## 1. 实际完成了什么

- 37 个 PR 全合并，CI（Node 20/22）全绿。55 个文件，+9815/−63。
- 四个引擎落地：Memory（事实 v2 + 冲突/修正/导出/导入/检索/对账）、Cognition
  （五派生器 + 纠正簿 + 中英叙述）、Planning（六档目标 + 偏差 + 阻塞）、Action
  （L0–L4 + 执行器 + 发现 + digest + act 派活）。
- 界面：一页九块大脑视图 + 四工具 + 12 条命令 + 设置页。
- 五次"论证收口"（不做清单）：次 kind / 独立路由 / stub-host 冒烟 / 读回校验 /
  向量检索——每条都有实测或推导，不 reopen。

## 2. 修改了哪些模块

- `lib/`：facts（v2）、cognition、cognition-ledger、goals、tasks、action、
  action-kinds、overview、audit、memory（水位/收敛）、remote、search、
  section（预算）、config（actionGrants）、verdicts。
- `index.js`：desk/desk-json/act/digest/audit/search/export/import/verify 系命令 +
  四工具 + 执行器接线。`client.js`：大脑视图九块 + 设置页。
- `bin/life-ledger.mjs`：classify/profile/section/personas/cognize/actions/
  validate-import/reconcile。`tests/`：47 个文件。

## 3. 修复了哪些真实问题

9 条，见 ROADMAP 第七节（6 条测试抓出来的 + 3 条教训）。
最重的三条：冲突时间窗（趋势读成矛盾）、`?? new Date()` 四处偷钟、
`refused` 写成 `failed`。 revert 两次（每行加读 ×2 demolished by pin），
都是测试拦修复——拦得住的测试才叫资产。

## 4. 新增了哪些能力

记住（事实 v2 + 导入/导出/对账）/ 理解（认知派生 + 纠正 + 叙述）/
分析（冲突 + 偏差 + 发现）/ 规划（目标六档 + 阻塞 + 任务依赖）/
执行（act 派活 + 闹钟 + 审计 + 水位账出口）。Graphiti 边界守住：
唯一出站口 + 默认关闭 + 本地真源。

## 5. 测试通过和失败情况

- `npm test`：609 用例 / 603 过 / 0 挂 / 6 跳（跳的是环境相关，见 suite 注释）。
- `npm run test:lifecycle`：6/6。`npm run check:live`：12/12（真后端，本轮挂
  `DSH_NODE_MODULES` 实跑，无 skip）。
- CI：43 个 PR × Node 20/22 全绿。零伪造：revert 留痕、不降断言（见第 3 条）。

## 6. 创建和合并了哪些 PR

43 个，全合并，见 ROADMAP 第七节表（含每轮新增测试数）。
节奏：P1 事实 → P2 认知 → P3 规划 → P4 行动 → P5 界面 → P6 收口论证。

## 7. 当前架构与目标架构的差距

ROADMAP 第八节表（六层 × 落地/差距）。一句话：离线能做的全做完了；
剩下的全是真外部阻塞（§8 第 6 条）与判不做的（路由/次 kind/向量/读回校验）
及 NOT_RUN（下载按钮 4 步清单、act 真链）。

## 8. 尚未完成的任务和具体阻塞

- 真 Graphiti 端到端：无服务可连（不编造）。
- 真机完整链路：缺隔离凭证 + 可审批 profile 写入路径（2026-12-05 实测三堵墙）。
- NOT_RUN 两项：下载按钮（4 步清单已写）、act 真链（要活 DSH）。
- 判不做四项：路由/次 kind/读回校验/向量（触发条件见 ROADMAP）。

## 9. 下一阶段应该继续做什么

1. 等真机条件（凭证/审批路径/GUI）→ 按清单销 NOT_RUN。
2. Graphiti 服务出现 → 端到端走一轮（边界已定：本地真源不动）。
3. 触发条件命中（30 万行/p50>200ms/语义漏检实报）→ 向量索引开工。
4. 在那之前：保持 master 绿，有真实缺陷先修（P0 优先）。
