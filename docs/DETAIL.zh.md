![示意图：Git 历史与对话汇入同一个 Hindsight 记忆库，沉淀为结构化页面，并以受 Token 预算约束的体积进入智能体上下文](preview.svg)

## 单插件独立完整 Hindsight 记忆引擎与预算治理

`@jameryw/dsh-hindsight-tuner` **零外部 npm 依赖、无需安装任何其他插件即可独立完整运行**：

- **内置完整 Hindsight 引擎（默认 `memoryLane: auto`）**：自动在每轮拉取 `pages`、`recall` 或 `reflect` 记忆，通过内置零外部进程的 `lib/git-fs.js` 直接读取 Git 松散/Packv2 提交与 `.git/index`，支持本地 `serverMode: daemon` 休眠后自动唤醒 `hindsight-embed` / `uvx`、支持 `manageBankConfig` 通过 `/import` 同步配置、支持 401 令牌热更新自动重放，并在真实 DSH 生命周期事件（`agent/turn-stopping`、`agent/disposed`）对已完成对话轮次执行幂等增量留存与自动敏感凭据脱敏（`Bearer`、`sk-*`、`apiToken` 等）。
- **无感共存保护**：若当前 Profile 同时启用了 `@vectorize-io/hindsight-coding-agents`，`memoryLane: auto` 会自动让出拉取与工具注册，仅保留外层 Token 预算治理与诊断，绝不重复注入。
- **内置原生工具**：`hindsight_tuner`（默认只读诊断）以及 `hindsight_search_pages`、`hindsight_list_pages`、`hindsight_read_page`、`hindsight_recall`、`hindsight_reflect`、`hindsight_sync_status`、`hindsight_diagnose`、`hindsight_retain`、`hindsight_ingest_document`、`hindsight_capture_initiative`、`hindsight_survey_codebase`。
- **严格预算与安全边界**：通过最外层 `agent/pre-step` 强制执行 `maxInjectTokens` 上限（发布预设默认启用内置零依赖 `calibrated` 结构化 BPE 分词，也可选 `fast`），支持自适应/场景分层预算、重复跳过与增量 `new-facts delta`、上下文压缩后安全重注入、`[snapshot #N]` 单调快照头与防提示注入数据边界包裹。
- **跨项目偏好受控**：配置 `globalBankId` 后，共享库块强制带有 `## 全局偏好（跨项目）[global-pref]` … `[end global-pref]` 溯源标记，并受 `globalBankMaxTokens`（默认 600）与 `globalBankMaxSharePct`（默认为当前档位的 20%，含 60 token 地板）双重约束；即使整轮预算放得下也会执行，伪造标记会被转义、裁剪会明确标注，`status` 同时显示上限与 capped/saved 计数。
- **验证面有护栏**：`npm run docs:check` 依据 `normalizeConfig` 与 `cordis.patch.yml` 校验/重建 README 配置表；契约快照固定 5 个 `dsh.client.inject` 注入面、槽位注册与两条仪表盘路由；`scripts/verify-live.mjs` 新增常驻 `ui` 与可选 `ui-live` 可达性检查；`eval/` 支持可选的 rubric（LLM-as-a-Judge）评分，且永不替代确定性的 `check` 门禁。

## 交互斜杠命令

- `/hindsight` 或 `/hindsight status [--json]` — 查看服务连通性、激活通道、多层生效配置与当前会话预算账本
- `/hindsight stats [--json]` — 查看当前 Bank 的记忆节点/观察/边统计与页面库存
- `/hindsight init [--limit N]` — 幂等初始化独立编码记忆库（同步提取策略、补齐核心页面模板并导入近期 Git 提交）
- `/hindsight sync [--limit N] [--json]` — 刷新挂起的会话留存、按 `lastGitSha` 水印增量导入新增 Git 提交并检查同步状态
- `/hindsight survey [--dry-run] [--json]` — 执行零 LLM 成本的静态代码库架构与导出符号普查（`survey:codebase-map`）
- `/hindsight docs [query] [--limit N] [--json]` — 查看已导入当前 Bank 的文档列表（支持关键词过滤）
- `/hindsight forget <doc_id|page:id> [--json]` — 直接从当前 Bank 删除过期文档或 `page:<id>` 页面（仅限用户交互命令，不向模型暴露）
- `/hindsight export <file> [--json]` / `/hindsight import <file> [--json]` — 便携 Bank 快照导出备份与跨库恢复（自动凭据脱敏）
- `/hindsight daemon [status|start|stop] [--json]` — 查看、启动或停止本地 Hindsight 守护进程
- `/hindsight pages [query] [--limit N]` — 浏览页面目录树或按关键词混合检索页面
- `/hindsight read <page_id|title|path> [--json]` — 直接按页面 ID、标题或路径读取完整 Markdown 正文
- `/hindsight consolidate [--json]` / `/hindsight ops [status|active] [--limit N] [--json]` — 刷新挂起留存、手动触发记忆库归纳整理并查看后台任务队列
- `/hindsight config [key [value]] [--unset] [--dry-run] [--json]` — 查看脱敏配置或按白名单校验安全读写 `~/.hindsight/coding-agent.json` 配置项
- `/hindsight recall <query> [--limit N]` — 直接检索原子事实与历史经验
- `/hindsight reflect <query>` — 对当前记忆库执行反思综合
- `/hindsight retain <note>` — 手动记录项目经验（自动执行敏感凭据脱敏）
- `/hindsight seed [--limit N]` — 将当前仓库近期 Git 提交批量导入记忆库
- `/hindsight tune [--dry-run] [--overwrite] [--cap N]` / `/hindsight revert [--dry-run]` — 应用或精确回滚 `~/.hindsight/coding-agent.json` 共享精简预设
