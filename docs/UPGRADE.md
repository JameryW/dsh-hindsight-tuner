# 架构升级完成记录（v0.16 → v0.71）

> 目的：把 2026-11-29 至 2026-11-30 这轮架构演进的**范围、证据、边界和剩余事项**
> 固定下来，避免后续把"代码能力完成"误读为"真实收益已被证明"。
> 这份记录是工程里程碑，不是 P1/P2/P2R/P3 的实验结论。

## 1. 完成判定

本轮"完成架构升级"指：**v0.16 路线图启动后、v0.71 为止的所有计划内架构项均已
实现、测试、文档化，并保持 main == origin/main；没有未实现的计划内代码能力。**
它**不**包含：

- 真实 P1/P2/P2R/P3 运行（需要用户准备 fixture 仓库与真实模型/agent）；
- 策略学习、随机化分配实验、离线反事实估计；
- v1.0 MemoryProvider / 分布式 DAG Agent 统一治理（roadmap 明确为
  "only on real production demand"）。

判定依据：roadmap 表（docs/ARCHITECTURE.md）中 0.16–0.42 每行都有对应实现、
测试与"诚实边界"；全量 `npm test`、`node scripts/check-config-docs.mjs`、
`node scripts/verify-live.mjs` 通过；`main == origin/main`。

## 2. 已完成的分层能力

| 层 | 关键能力 | 主要验证 |
| --- | --- | --- |
| 传输/生命周期 | 本地 Hindsight 直连、daemon 唤醒、自包含 lane / external lane、配置分层与共享配置、全局偏好上限与溯源、contract snapshots、面板/状态诊断 | `test/smoke.mjs`、`test/contracts.mjs`、`test/integration.mjs`、`test/status-*` |
| 注入/预算 | budgeted view、scenario tiers、repeat/delta、compaction re-injection、utility view（opt-in）、hierarchy view（opt-in，v0.72）、hierarchy retrieval（opt-in，两个高度/单截止/v0.73）、adaptive retrieval router、统一 deadline | `test/smoke.mjs`、`test/governance.mjs`、`test/utility-view.mjs`、`test/hierarchy-view.mjs`、`test/retrieval.mjs` |
| 可靠性/快照 | durable retain outbox、strict content snapshot、worktree/isolation、bank fingerprint、成本/utility 统计、ancestry leak check | `test/reliability.mjs`、`test/snapshot.mjs`、`test/isolation.mjs`、`test/eval-selftest` |
| 事实治理 | Fact Registry（CAS/rev/500 上限）、Validator Registry（Git/File/Test/Human/Artifact）、按类型 promotion、版本/分支失效、scope 解析与显式 opt-in 应用、stats/prune/孤儿、seed/reconcile、claim-bound artifact recorder | `test/facts.mjs`、`test/validators.mjs`、`test/artifact-*.mjs`、`test/fact-*.mjs` |
| 评测/证据 | P1/P2 harness、冻结任务模板、gate/统计、P3 oracle + raw A5 + seed 回读、decision trace、outcomes join、trace↔view audit、offline rehearsal、sample model-runnable fixture pack + end-to-end solver proof、experimental randomized-assignment planner、local installation verification | `test/p3.mjs`、`test/outcomes.mjs`、`test/trace-audit.mjs`、`test/rehearsal.mjs`、`eval/selftest.mjs` |

## 3. 明确的诚实边界

- **代码能力 ≠ 记忆收益**：所有注入/预算/事实/检索默认仍是候选或 opt-in；改变
  默认必须由真实冻结集上的 P1/P2/P2R 门禁决定。
- **P3 未运行**：fact seeding 是否帮助任务仍是未决问题；seed 回读只证明文档 id
  可列出（metadata existence），不证明内容/embedding/检索质量。
- **层级检索是词面代理，不是向量增益**：hierarchy retrieval / hierarchy view 的分量
  分是词面重叠（页面命中另加 0.2 先验），权重未经标定。本机实测只能证明注入形状不同
  （树 + 路径 + 证据 vs 截断），不能证明更好；relation 类问题在轻档可能一条证据都放不进，
  `evidence.dropped` 会如实计数。
- **观测不是因果**：decision trace 的 propensity 固定为 1，outcomes 只做描述性
  归因；trace↔view audit 只比较两个本地记录源，matched 不是后端投递证明。
- **不自动清理/不自动填充**：fact prune 需显式 confirm；seed 需显式调用；
  orphan/degraded 只是本地记账告警；`facts scope` 是建议，不会自动写 scope。
- **无分布式/多租户运行时**：scope context 只提供当前上下文，不做自动多 Agent
  隔离；MemoryProvider seam 与分布式 DAG 治理留到真实生产需求（v1.0）。

## 4. 剩余事项（需要用户/生产输入）

1. 准备 `${DSH_EVAL_FIXTURE_ROOT}` 下的 fixture 仓库与真实模型/agent，运行
   `eval/tasks.screening.json` → 冻结 `eval/tasks.confirm.json` → P1/P2 gate；
2. 用真实会话事实构建 A5，按 `eval/README.md` 的 P3 协议运行 A4/A5；
3. 运行候选臂 `A3-H`（A3-T 治理 + `retrievalPolicy: hierarchy`，view 保持 truncate）
   的冻结集消融，用 success/MIDR/`costPerAssigned`/latency 判断，不要凭「注入更短」推广；
   先 `node eval/make-fixtures.mjs --out <dir>`，再
   `DSH_EVAL_FIXTURE_ROOT=<dir> node eval/ab.mjs --tasks <dir>/tasks.json --arms A3-H,A3-T`；
4. 若 P2/P3 显示真实收益，再讨论 utility/adaptive/hierarchy/fact seeding 的默认化；
5. 只有在真实生产出现分布式/多租户需求时，才设计 v1.0 MemoryProvider 与
   DAG 级统一治理。

## 5. 快速验证（任意机器，无模型/网络）

```sh
npm test
node scripts/check-config-docs.mjs
node eval/selftest.mjs
node eval/rehearsal.mjs        # 真实 ab.mjs + mock agent 的离线管线演练
node scripts/verify-live.mjs   # 可选：检查本机 Hindsight/DSH 实际状态
node eval/make-fixtures.mjs --out /tmp/eval-fixtures --verify   # 生成可跑的 fixture 包
node scripts/preview-hierarchy.mjs --query "为什么保留 recall 而不是 pages"  # 只读预览：这一轮会注入什么
DSH_EVAL_FIXTURE_ROOT=/tmp/eval-fixtures \
  node eval/ab.mjs --tasks /tmp/eval-fixtures/tasks.json --arms A3-H,A3-T --dry-run
```

如需要逐版本细节，见 [CHANGELOG.md](../CHANGELOG.md)；如需要每条限制的
设计理由，见 [docs/ARCHITECTURE.md](ARCHITECTURE.md)。
