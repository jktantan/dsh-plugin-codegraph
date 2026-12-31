# dsh-plugin-structgraph 优化审计报告

> 文档性质：只读审计的正式汇总文档。初稿（t6）仅新增本文件，未修改任何源码、配置或既有文档；后续只同步处置状态与验证限制，不回写成新的审计发现。
> 审计团队：optimization-audit；基准清单：t5《优化建议综合清单》（R01–R40）。
> 报告日期：2026-12-31（P0 证据抽查于同日针对当前工作区源码执行）。
> 条目计数：40 项（P0 7 / P1 21 / P2 12），编号 R01–R40 连续、无缺号。
>
> 处置更新（2026-12-31）：P0 七项（R01–R07）已全部修复并通过独立复验（t14：R01–R07 全 pass，首轮 F1/F2 已关闭）；批次 B（R08–R14、R20、R21）已实施并完成文档/注释同步；批次 C 的 R15–R17、R22–R27 已实施，R18 已交付基准 runner、结构护栏与 Windows x64 基线（不等于通用性能结论），R19 已新增 CI 工作流但未在远程运行确认，R28 仅形成架构决策记录（未实施架构改造）；批次 D 对 R29–R40 按条件处置：多数已完成有边界的部分或全部实施（R29 的热路径快赢、R30 的查询预算与两阶段计数、R31–R37 的契约/交互、R38 的固定工具链与只读检查、R39 的诊断投影、R40 的只读模板夹具与 CI 报告），但流式重构、Unicode 搜索扩展、面板后台任务/取消、提示词在线效果、集中 manifest/完整平台依赖矩阵等明确未做，详见 §2.3、各条目处置状态与 §6.5。§2.3 为状态总表，§3–§5 正文保留原始审计发现、证据与验收要点作为历史；§6.3 是审计期限制，§6.4 是批次 C 的历史验证边界，§6.5 是批次 D 的验证与剩余边界。

## 1. 背景与方法

### 1.1 审计范围与产物

本轮审计围绕四个维度只读展开，未修改仓库、未新增基准或测试：

| 审计任务 | 维度 | 执行者 | 主要产物 |
| --- | --- | --- | --- |
| t1 | 索引器与工作区运行时（extract / resolve / walk / cache / workspace-index / schema-v5 / watcher / rust-engine / crates/indexer-rust；service 的 workspace / session-scope / root-gate） | indexer-auditor | 索引构建链路只读审计报告 |
| t2 | 查询与 SQLite 存储层（run / database / legacy-v4 / worker / queries / traverse / config / mapping / sql；内存库 EXPLAIN 与源码） | query-store-auditor | 查询与 SQLite 存储层审计报告（含 supplementalEvidence） |
| t3 | 工具 / 面板 / 命令交互层（tool、panel、command、提示词与输出文案） | ux-surface-auditor | UX 交互层只读审计报告 |
| t4 | 测试 / 构建 / 性能工程（测试、覆盖率、CI、Rust parity、可观测性） | quality-auditor | 测试 / 构建 / 性能工程审计报告 |
| t5 | 去重、校正、按影响 / 成本排序 | prioritizer | 《dsh-plugin-structgraph 优化建议综合清单》：40 项 R01–R40 |
| t6 | 整理为正式文档 | technical-writer | 本文件 docs/optimization-report.md |

本报告以 t5 的 40 个行动项、编号与统一后的优先级为骨架，回查 t1–t4 的细节与原始口径；t5 中明确列出的“已复核”标注保留，并在成文时对 P0 七项的全部关键引用重新核对当前源码。

### 1.2 证据等级

| 等级 | 含义 | 典型来源 |
| --- | --- | --- |
| A｜已复核源码 / 实测事实 | 路径与行号在当前工作区可直接定位，且审计或本次成文抽查已复核；或来自 t2 的 node:sqlite 内存库 EXPLAIN、t4 的实测配置 / 测试观测 | P0 七项全部关键引用；t4 的配置实测（vitest.config / package.json / ci.yml）；t4 的 parse_error=11 观测；t2 的 EXPLAIN 计划证据 |
| B｜静态源码定位 | 给出仓库相对路径与行号，但本次成文仅对 P0 全量抽查，P1/P2 未逐行复检；结论来自静态阅读而非运行时复现 | P1 / P2 中的绝大多数源码级结论 |
| C｜假设 / 待验证 | 机制已由源码确认，但收益幅度、运行时行为或跨平台后果需基准、剖析、宿主集成或故障注入验证 | t1 标注【假设】的项；t5 §5.2 的“证据不足 / 收益待测”；t3 的 F1 运行时行为 |

口径说明：

- t1 的【确认】对应源码级证据（可落入 A 或 B），【假设】对应 C；t2 的 EXPLAIN 是执行计划证据，不是生产耗时；t4 的覆盖率数值来自 2 个包的临时等价配置，不是官方全仓 CI 结果。
- 本报告不把“未实测”写成已确认，也不把沙箱限制造成的测试失败归因为仓库缺陷。

### 1.3 成本、影响与优先级口径

- 成本：S ≈ 0.5 人日；M ≈ 1–2 人日；L ≈ 3–5 人日；XL > 5 人日（均含测试与文档）。P0 中的拆分写法如“S（前 3 处）+M（8 个 mock）”表示不同子项分别估算。
- 影响：高 = 正确性 / 误导模型或用户 / 全局延迟 / 质量门；中高 = 局部高频路径或明确的性能、体验损失；中 = 特定操作、特定平台或大仓；低 = 打磨。P2 沿用 t5 的“成本·风险”第二列（S / M 为风险），在总览与明细中均标注为“影响 / 风险”。
- 优先级（t5 统一后的“行动优先级”，不是原始审计等级的简单照搬）：
  - P0：高影响且成本 S–M，当前即错或直接误导模型 / 用户 / 质量门，先做；
  - P1：高影响或全局收益，但成本 M–L，或需小范围设计 / 测量；
  - P2：影响面较窄、成本高，或收益 / 规格仍待验证。
- 校正记录：t1 原 I-1 / I-2（主线程同步解析写库、全量 resolve 写放大）因成本 L–XL 且幅度未测，降为 P1 的 R28；t4 原 P0-2（CI 矩阵）因成本 M 降为 P1 的 R19；t4 原 P0-1（覆盖率门禁失真）与 P1-1（parse_error 根治）升入 P0（R06 / R05）；t3 F1、t2 C1 等低成本高影响项升入 P0（R01 / R03）。

### 1.4 本次成文对 P0 的源码抽查（2026-12-31）

抽查方式：读取当前工作区源码（仓库相对路径与行号）、定向文本检索与源码字节点检查；未运行应用、基准或测试。抽查前当前工作区无已跟踪源码改动（仅原有未跟踪目录）。结论如下：

| 编号 | 抽查结论 | 关键引用核对结果 |
| --- | --- | --- |
| R01 | 通过（静态代码级） | packages/panel/lib/client.js:790-814、702-708、1344；packages/tool/src/panel.ts:302-318、374-409、437-443、514-518、611-613；packages/panel/README.md:39 均一致。运行时触发未在本报告复现，保留为待集成验证项。 |
| R02 | 通过（静态代码级） | packages/tree-sitter/src/workspace-manager.ts:360-369 的 catch 无条件返回 {filesChanged:0}；packages/tree-sitter/src/watcher.ts:380-391 的失败计数与 degrade、:130 的 SYNC_FAILURE_LIMIT=3 均一致。另：:366/:368 两条路径当前已返回 durationMs，t5 的“durationMs 真正返回值化”以当前源码看已满足，保留字段即可。 |
| R03 | 通过（静态代码级） | packages/sqlite/src/queries.ts:623-634（productionCount / testCount 只统计 entries）；changedRiskFor 自 :1536 起，:1566-1596 的计数基于 filtered 全量；reviewWorkspace 的 :2061-2062；packages/service/src/types.ts:625-628、655、683 均一致。types.ts:625 当前仍写“among the returned entries”，说明口径本身未统一，需在修复前定契约。 |
| R04 | 一处引用更正，其余通过 | **路径漂移（审计引用错误，非源码漂移）**：t5 引用 packages/service/src/schema.ts:978，但该文件在当前工作区不存在；review 的成员定义实际位于 packages/tool/src/schema.ts:953-981，其中 :977 为 brief、:978 为 brief_budget_exceeded，确实没有 brief_trimmed；explain 的 brief_trimmed 位于 packages/tool/src/schema.ts:804-806。其余 packages/tool/src/review-brief.ts:78-79、99-100、packages/tool/src/render.ts:347、README.md:120 均一致。本报告全部按当前源码更正。 |
| R05 | 通过（静态代码级；parse_error 数未重跑） | packages/sqlite/src/queries.ts:1207-1208 的 const unique；packages/tree-sitter/tests/coverage-sqldialects-mysql.spec.ts:518-519 的 const using；packages/sqlite/src/traverse.ts:319 的 join 字符串内含原始 U+0000 字节（已按码点确认）。8 个测试 mock 的 importOriginal 泛型均存在：sqlite 的 coverage-sqlite-index-race.spec.ts:13-14、coverage-sqlite-pool-races.spec.ts:21-22、database-identity.spec.ts:15-16；tool 的 tool-codegraph.spec.ts:46-47；tree-sitter 的 coverage-runtime-walk-errors.spec.ts:17-18、coverage-springcore-graph-io.spec.ts:12-13、coverage-springcore-yaml.spec.ts:7-8、walk-errors.spec.ts:11-12。11 个 parse_error（2 生产 + 9 测试）来自 t4 的 status 观测，本次未重跑索引。 |
| R06 | 通过（配置级） | vitest.config.ts:32 的 perFile:true 与四项 100%；package.json:23 的 --coverage.thresholds.perFile=false 及 90/90/90/80；.github/workflows/ci.yml:30 调用 pnpm run test:coverage，均一致。覆盖率数值来自 t4 临时配置（仅 service/sqlite），本次未重跑。 |
| R07 | 通过（静态代码级） | packages/tool/src/render.ts:849 文案为 “Try a greater max_depth”；packages/tool/src/schema.ts:1067 实际参数为 depth。全仓可读文本检索仅见 packages/tool/src/render.ts:849 与编译产物 packages/tool/lib/render.js:767 出现 max_depth；源码中无 max_depth 参数。 |

总判定：P0 七项全部关键引用已核对；未发现审计后源码漂移。唯一不一致是 R04 的 schema 文件路径引用错误，已按当前源码更正在正文。P1 / P2 的证据沿用 t1–t5（等级 B），未逐条重查；涉及运行时复现的事项见 §6.3 与附录 D。

## 2. 总览

### 2.1 数量与分布

- 共 40 项：P0 7 项（R01–R07）、P1 21 项（R08–R28）、P2 12 项（R29–R40）。
- 类别标签允许跨类（如“缺陷修复＋工程改进”）；实施批次由 t5 §6 给出，见 §6.1；总览表的批次列仅作索引，冲突与编辑备注见 §6.2。
- 第一批动作（1–2 周）：R01 → R02 → R03 → R04 → R05 → R06 → R07，随后 R08 → R09 → R10 → R11 → R12。这批几乎全为 S–M，直接消除错工作区、失败被吞、统计误导、质量门失真与索引 / 查询快赢。

### 2.2 40 项总览表

| 编号 | 优先级 | 主类别 | 一句话结论 | 成本 | 影响 / 风险 | 批次 |
| --- | --- | --- | --- | --- | --- | --- |
| R01 | P0 | 缺陷修复 | 面板会话回退误触发，可能展示错误工作区并掩盖 too-large | S–M | 高 | A |
| R02 | P0 | 缺陷修复 | watcher 同步失败被 rebuildFromWatch 吞掉，降级与失败上报失效 | S | 高 | A |
| R03 | P0 | 缺陷修复 | impact/changed/review 的 productionCount/testCount 只统计截断后的页内条目 | S | 高 | A |
| R04 | P0 | 缺陷修复 | review-brief 把 production_count/test_count 二次改写为已展示数，且缺 total/trimmed 标志 | S | 高 | A |
| R05 | P0 | 缺陷修复＋工程改进 | 仓库自身 11 个 parse_error（2 生产 + 9 测试），靠 JS 回退掩盖 | S＋M | 高 | A |
| R06 | P0 | 工程改进 | 覆盖率门禁名存实亡：CLI 覆盖 vitest.config 的 perFile:true/100% | S＋M | 高 | A |
| R07 | P0 | 缺陷修复 / 体验优化 | trace 无路径提示让模型调不存在的 max_depth | S | 中 | A |
| R08 | P1 | 体验优化 | structure-hint 硬编码中文、未覆盖新操作，与 README 英文契约矛盾 | S | 中高 | B |
| R09 | P1 | 工程改进 | 删除陈旧 graph-worker 产物 / 死常量，补发布包 smoke 与 grammar 校验 | S | 中高 | B |
| R10 | P1 | 缺陷修复 | overview 契约不一致：v5 modules 排序违约，overview 合成错误 scope | S | 中 | B |
| R11 | P1 | 性能优化＋缺陷修复 | 索引器低风险快赢包（去抖 maxWait、walk 早停 / 辅助源、grammar 重试、缓存容错、多根缓存、Java/ReScript 索引、indexed_at） | S–M/项，合计 M | 中高 | B（(b) 见 §6.2） |
| R12 | P1 | 性能优化＋缺陷修复 | SQLite 查询快赢包（walkImpact 路径、unresolved 索引、relationsOf kind、workspaceFiles 范围、稳定排序 / col） | S–M/项，合计 M | 中高 | B（索引变更见 §6.2） |
| R13 | P1 | 体验优化 | 中文同义词表偏小，且 文件→file 被 STOPWORDS 吞掉 | S | 中 | B |
| R14 | P1 | 工程改进 / 体验优化 | README、panel 文档与代码注释多处与实现冲突 | S | 中 | B |
| R15 | P1 | 性能优化 | 连接池每查询 close+forget，复用 / LRU 失效且每次重做 schema 校验 | M | 高 | C |
| R16 | P1 | 缺陷修复 / 性能优化 | Rust 任一批次失败即丢弃此前所有成功批次，整体回落 JS 主线程串行 | M | 中高 | C |
| R17 | P1 | 缺陷修复 | AbortSignal 不穿透 resolve / Rust / SQLite 写，超时后仍占 CPU 并可能继续写库 | M–L | 中高 | C |
| R18 | P1 | 工程改进 | 无性能基准、回归阈值或固定样本；performance 测试仅正确性 | M–L | 高 | C（先行） |
| R19 | P1 | 工程改进 | CI 仅 ubuntu-latest / Node 22，发布覆盖 5 平台，win32-only 用例不执行 | M | 高 | C |
| R20 | P1 | 体验优化 / 缺陷修复 | 输出预算遗漏 node/trace/symbol_at/mapping/status；full:true 无上限；prompt 漏 config | M | 中高 | B |
| R21 | P1 | 缺陷修复 / 体验优化 | review / explain 摘要保真与源码预算（注释 vs 实现、共享预算耗尽、site_code_omitted、blocked） | S–M | 中 | B |
| R22 | P1 | 性能优化 | risk 隐藏最多 20 次额外 BFS，并重复查询 test_nodes | M | 中高 | C |
| R23 | P1 | 性能优化 | overview/config/mapping 全量物化与 N+1 查询 | M–L | 中高 | C |
| R24 | P1 | 工程改进 | 测试代码不参与类型检查且无 lint，类型漂移无静态门禁 | M | 中 | C |
| R25 | P1 | 工程改进 | sqlite config.ts 约 180 行旧读取器 readConfig 生产不可达，若干核心分支无单测 | S–M | 中 | C |
| R26 | P1 | 缺陷修复 | SQLite worker / 连接池生命周期：读门过占、无取消 / 超时、spawn 失败永久 broken、错误码丢失、run.ts 句柄泄漏 | M | 中 | C |
| R27 | P1 | 缺陷修复 / 体验优化 | context relatedTo 忽略用户 limit；explore 不转发 kind/language | S | 中 | C |
| R28 | P1 | 性能优化 | 构建架构级降本（需 R18 基准）：主线程同步解析 / 写库、全量 resolve+写放大、路径级增量 | L–XL | 高 | C（仅依据 R18 试验） |
| R29 | P2 | 性能优化 | 内存峰值约等于全工作区源码总量乘数份保留（待 profile） | L | M | D |
| R30 | P2 | 性能优化 | 查询最坏情况：trace 保存所有最短层边、search trigram 限制与回退 | M | M | D |
| R31 | P2 | 体验优化 / 缺陷修复 | schema 与参数契约：命名混用、类型 / 夹取 / 未知参数沉默、project_path 描述 | S–M | S | D |
| R32 | P2 | 体验优化 | 渲染信噪比：scope 头冗长、explore/context 截断原因不清 | S–M | S | D |
| R33 | P2 | 体验优化 | 错误可操作性与 /codegraph 一致性（details、status 字段、同步重建阻塞） | S–M | S | D |
| R34 | P2 | 体验优化 | 面板刷新与重建体验（轮询、进度 / 取消、文案、状态派生不一致） | M–L | M | D |
| R35 | P2 | 体验优化 | 无障碍：aria-modal / 焦点管理 / aria-live / aria-busy 缺失 | S | S | D |
| R36 | P2 | 体验优化 / 缺陷修复 | 活动记录：symbol_at 主体缺行号；parseActivity 缺省计为 0 | S | S | D |
| R37 | P2 | 体验优化 | 提示词与文案小疵（prompt 重复、watch 原因语法、failureLine 截断） | S–M | S | D |
| R38 | P2 | 工程改进 | Rust parity 维护与工具链 / 依赖矩阵 | S–M | S | D |
| R39 | P2 | 工程改进 | 可观测性：fileIssues、引擎诊断、阶段耗时、查询延迟 / 日志缺口 | M | M | D |
| R40 | P2 | 工程改进 | 测试与 CI 收尾：慢 fixture、大文件、coverage 系列、vi.mock 与 v8 ignore 规范 | M | M | D |

注：P2 行的“影响 / 风险”列为 t5 的风险口径（S / M），其余行的第二列为影响口径（高 / 中高 / 中）。

### 2.3 处置状态总表（截至本次文档同步）

本表只记录处置与验收边界；原始问题、证据和建议不因状态变化而改写。各条的实际改动范围为当时任务报告的 in-scope 文件，不等同于本表承诺了额外功能。

| 编号 / 范围 | 当前状态 | 说明 |
| --- | --- | --- |
| R01–R07（P0，批次 A） | 已修复并复验 | t14 独立复验 R01–R07 全部 pass（首轮 F1/F2 已关闭）；测试、类型检查与构建验证见各任务记录。 |
| R08–R14、R20、R21（批次 B） | 已完成 | R08 提示语言可配；R09 死产物/常量清理与打包 smoke、grammar 校验；R10 overview 契约；R11 索引器快赢；R12 SQLite 查询快赢（R12b 作为可选索引在后续批次落地）；R13 中文同义词；R14 文档/注释同步；R20 统一输出预算；R21 review/explain 保真与预算。 |
| R15–R17、R22–R27（批次 C） | 已实施 | 连接池租约与图 drain；Rust 批次保留/单文件隔离与协作取消；取消/超时贯穿构建与写入；风险计算复用与批量查询；overview/config/mapping SQL 下推；测试类型检查与覆盖率棘轮；删除 readConfig；worker/root gate 生命周期；参数转发与严格校验。R23 的配置定义批量查询另按 200 键分批（超深 SQL 回归修复）。 |
| R18（批次 C，先行） | 基准与护栏已交付；结论适用范围有限 | 已新增 `pnpm run bench` 分段基准 runner、结构护栏与单一 Windows x64 基线；仅代表特定开发机上的 1k 合成多语言夹具，不等于端到端或跨平台性能结论。详见 §6.4。 |
| R19（批次 C） | 工作流已新增，远程未验证 | `.github/workflows/ci.yml` 增加兼容矩阵与原生可移植性任务，独立 `.github/workflows/bench.yml` 提供手动/定时基准；截至文档同步未在远程 GitHub Actions 实际运行确认，不能宣称跨平台全绿或发布路径已验证。 |
| R28（批次 C，架构） | 仅决策记录，未实现 | `benchmarks/r28-decision.md`：整体仅 Phase 0（测量加固）GO；worker_threads 构建与增量 resolve 为满足门槛后的条件 GO（非开工许可）；路径级增量重建与 Rust 扩语言当前 NO-GO。本批未实现 worker 化、增量 resolve、路径级重建或 Rust 语言扩展。 |
| R29（批次 D） | 完成有界的热路径快赢，未做流式重构 | 规则按节点类型预建索引、减少分配、按需扫描，共享 Java 辅助文本；以逐字节等价和 Rust parity 验证。只做 1,000 文件夹具的方向性观测，未做流式流水线、更大规模或跨平台结论。 |
| R30（批次 D） | 部分实施：查询预算与页/计数快赢 | `trace` 有候选边行预算并报告遍历完整性；`search` 先取 `limit + 1`，只有确实还有更多行才执行原 `COUNT`。未扩展 trigram 阈值、Unicode 折叠或换成单窗计数。 |
| R31（批次 D） | 已完成契约内可用部分，保留命名兼容 | 六个数字参数改为整数并声明/运行时强制上下限，回显仅针对显式消费且被夹取的 `limit`/`depth`；全部操作拒绝未知顶层参数并列出可接受项；补清 `project_path` 语义。未重命名混用的 `root_id`/`rootId`。 |
| R32–R37（批次 D） | 已实施并验证，边界见下 | R32 紧凑 scope 与截断原因；R33 可操作错误与命令/状态提示；R34 共享状态派生、可见时轮询、无障碍；R35 焦点圈闭与播报；R36 活动主体与未知计数；R37 精简提示词、修正 Reason code、增加有界失败提示。R34 未实现后台进度与取消；R37 未测在线提示效果，render 的 failureLine 仍只保留开头片段。 |
| R38（批次 D） | 已实施工具链与只读校验；未做集中矩阵 | `gen-expected --check`、固定 Rust/napi 版本、缓存、fmt/clippy 与发布构建检查已落地；未做集中 fixture manifest、DSH 完整版本矩阵、ADX Java harness、大规模去重，未在远程 CI/publish 验证，mac/Rosetta/Linux 实机与干净远端 npx 待验证。 |
| R39（批次 D） | 已实施状态诊断与结构化日志，未做趋势/进度 | 成功 `status.json` 增加可选 `engineDiagnostics`、`fileIssues`、`lastBuild`，工具投影为 snake_case，render 展示前 8 条问题；无新持久化文件、面板无新增 UI 卡片、无查询延迟分位/趋势或后台 job 阶段进度。 |
| R40（批次 D） | 部分实施：夹具模板与 CI 报告已交付 | SQLite 只读字节模板仍为每用例复制独立数据库，store.spec 隔离回归与 Windows 有界清理；CI 保持单次完整 Vitest，增加慢测试/每包覆盖率摘要与工件。未分片或按包并行、未拆大 spec 或重写 mock、未触发远程 Actions。 |

## 3. P0 — 立即执行（7 项，R01–R07）

> P0 七项均含问题、证据（仓库相对路径:行号）、影响、修复建议与可执行验收要点。证据均已在 2026-12-31 抽查当前源码；本节保留修复前的审计发现与验收清单，七项后续均已修复并复验，实际状态见顶部处置更新与 §2.3。

### R01 · P0 · 缺陷修复｜面板会话回退误触发，可能展示错误工作区并掩盖 too-large

**成本 / 影响**：S–M / 高；涉及 packages/panel、packages/tool。**证据等级**：A（代码级已复核；运行时待宿主回归验证）。

**问题**：面板客户端在会话路由失败时会回退到显式的 root 路由；当前宿主却把“当前会话不可用 / 非法 / 超限”等终态错误也复用旧兼容错误键，导致客户端把当前宿主的明确拒绝误判为“旧宿主不认识 session 路由”，转而请求 /state?root=，甚至在 root 为空串时回退；服务端 resolvePanelSession 还把 too-large 折叠为 'invalid'（最终回 sessionUnavailable），并保留基于 session.header.cwd 的单根猜测。多根或超限会话因此可能展示错误工作区，并掩盖 too-large 这一真实原因。

**证据**：
- packages/panel/lib/client.js:790-814（requestState：HTTP 400 或 404 且 messageKey 为 panel.sessionUnavailable 或 panel.invalidRoot 即置 retryWithRoot；:811-813 已复核）。
- packages/panel/lib/client.js:702-708（fetchState 用 /state?root= 发起回退）、:1344（loadState 以空字符串 root 调用 fetchState("", sessionKey)）。
- packages/tool/src/panel.ts:302-318（/state 的 sessionId 分支未知 / invalid 统一返回 sessionUnavailable）、:374-409（resolvePanelSession：:403 将 too-large 返回 'invalid'；:398-401 在无 resolution 时以 cwd 构造单根目标）、:437-443（sessionUnavailable）、:611-613（invalidRoot）。
- packages/tool/src/panel.ts:514-518（/reindex 同时收到 root 与 sessionId 时返回 400，但 messageKey 复用 panel.invalidRoot；:518 对 invalid 返回 sessionUnavailable）。
- packages/panel/README.md:39（文档写明客户端优先 sessionId，遇到 panel.sessionUnavailable / panel.invalidRoot 即回退 root 以兼容旧版）。

**影响**：当前宿主的多根 / 超限会话被误退回 cwd 单根图或 /state?root=，用户看到错误工作区状态、陈旧文件数与失败信息；too-large 被折叠为“会话不可用”而失去可操作原因；面板重建也可能打向错误目标。旧宿主兼容逻辑无法与新宿主的终态错误区分。

**修复建议**：
1. 回退仅在“旧宿主确实不认识 session 路由”时触发：例如 404 且 messageKey 缺失 / 未知，或服务端显式下发兼容能力标记；当前宿主返回的 panel.sessionUnavailable / panel.invalidRoot 及新增错误码视为终态，不重试 root。
2. 服务端新增独立错误码 panel.sessionTooLarge（携带 maxWorkspaceRoots 等参数）与 panel.rootSessionConflict；/reindex 的 root+sessionId 冲突使用后者，不再复用 panel.invalidRoot；resolvePanelSession 把 too-large 作为显式可区分结果透传，而不是 'invalid'。
3. 复核 :398-401 的 cwd 单根猜测：优先复用 resolveSessionScope；若确需该兼容路径，响应必须标注 target.source（如 cwd-fallback），并让客户端 / 测试能够识别，不能静默冒充会话目标。
4. 同步更新 packages/panel/README.md、错误 code 表与客户端 / 服务端契约测试。

**验收要点**：
- [ ] packages/panel/tests 中断言：当前宿主返回 400/404 + messageKey 为 panel.sessionUnavailable / panel.invalidRoot 时，客户端不再发出第二次 /state?root= 请求；返回 404 且 messageKey 缺失 / 未知（模拟旧宿主）时，仅在存在非空 root 的前提下发出一次 /state?root= 回退。
- [ ] 客户端不再以空字符串 root 调用回退请求：loadState 在无有效 root 时直接呈现首个错误，fetchState("", sessionKey) 不触发 root 路由请求。
- [ ] packages/tool 路由测试覆盖：未知 / 不可访问 sessionId 返回 404 panel.sessionUnavailable；超限会话返回可区分的 panel.sessionTooLarge（携带 maxWorkspaceRoots，而不是 sessionUnavailable）；POST /reindex 同时给 root+sessionId 返回 400 且 messageKey 为 panel.rootSessionConflict。
- [ ] 对 packages/tool/src/panel.ts:398-401 的 cwd 单根猜测给出结论并锁定：要么复用 resolveSessionScope 返回明确结果并带 target.source，要么保留且响应带 target.source 标记；新增 live 会话但无 resolution 的用例，断言不会静默返回无来源标记的 cwd 单根目标。
- [ ] 运行 packages/panel 与 packages/tool 相关测试、pnpm run typecheck 通过；并在当前 DSH 宿主补一条多根 / 超限 / 未知会话的运行时回归或契约测试。

### R02 · P0 · 缺陷修复｜watcher 同步失败被 rebuildFromWatch 吞掉，降级与失败上报失效

**成本 / 影响**：S / 高；涉及 packages/tree-sitter。**证据等级**：A（代码级已复核）。

**问题**：watcher 只在 config.sync(...) 的 Promise 被拒绝时回填 pendingPaths、递增 syncFailureCount，并在达到 SYNC_FAILURE_LIMIT（3）时调用 degrade。但 workspace-manager 的 rebuildFromWatch 在 catch 中无条件返回 {filesChanged:0, durationMs}，把 startBuild 抛出的失败（即使 startBuild 已写 last-error 并重抛）吞成成功；watcher 的 .then 把计数清零，降级永不触发，面板仍显示监听中，每次文件变动继续触发一次昂贵的失败重建。

**证据**：
- packages/tree-sitter/src/workspace-manager.ts:360-369（rebuildFromWatch 的 catch 无条件 return {filesChanged:0, durationMs}；:366、:368 两条路径当前均已带 durationMs，抽查确认）。
- packages/tree-sitter/src/watcher.ts:380-391（config.sync(...).then 清零、catch 中回填 pendingPaths、syncFailureCount++，达到阈值 degrade({code:'SYNC_FAILURE_LIMIT', cause})）；:130（SYNC_FAILURE_LIMIT = 3）。

**影响**：持续失败（写锁超时、磁盘满、损坏输入等）时，watcher 永不降级、失败计数永不增长；每次事件都重试并重新失败，浪费资源；面板 / watch-state 仍显示“监听中”，失败上报机制失效。

**修复建议**：
1. rebuildFromWatch 的 catch 不得无条件吞错：至少由本次 watch 触发的真实失败要继续抛出（或返回 watcher 可识别的失败标记），让 watcher 计数并最终 degrade；若决定“共享已有 in-flight”的失败不计入本 watcher 计数，必须显式区分该分支并注释理由，不能把真实失败一起吞掉。
2. 保留 durationMs 返回值（当前两条路径已有）。
3. 保留自动 / 显式构建现有的 last-error 写入与重试语义，并补回归测试。

**验收要点**：
- [ ] 新增 watcher / workspace-manager 回归：注入连续失败的 sync（开始、抛错），断言 watcher 观察到失败并使 syncFailureCount 递增；第 3 次连续失败后触发 degrade({code:'SYNC_FAILURE_LIMIT'})，onDegraded 被调用并记录 watching:false、code:'SYNC_FAILURE_LIMIT'，此后不再因事件触发重建。
- [ ] 失败若干次后成功一次：syncFailureCount 清零，不触发降级；后续失败重新从 1 计数。
- [ ] 存在共享 in-flight 的用例：不重复启动构建；该 in-flight 失败时的分类（计入本 watcher 还是仅记录 last-error）有明确断言与注释，不再返回伪造的成功 {filesChanged:0} 掩盖失败。
- [ ] 既有 last-error.json（auto/tool/watch 来源）与自动 / 显式构建语义的测试通过；packages/tree-sitter 相关测试与 pnpm run typecheck 通过。

### R03 · P0 · 缺陷修复｜impact/changed/review 的 productionCount/testCount 只统计截断后的页内条目

**成本 / 影响**：S / 高；涉及 packages/sqlite（packages/service 类型说明）。**证据等级**：A（代码级已复核）。

**问题**：impact 的 entries 先按 request.limit 截断，total 取截断前的 hits.length，risk 用截断前 hits 计算；但 productionCount / testCount 只对截断后的 entries 做 filter。changed 的 risk 在 changedRiskFor 中按截断前 filtered 统计，对外计数却与 review 同构地按页内条目统计；reviewWorkspace 直接把 productionCount 置为 entries.length、testCount 置为 tests.length（均为截断后列表），而 total / testsTotal 为截断前总数。同一个响应里 total、risk 与分类计数口径不一致，types.ts 对 impact 的注释还写着“among the returned entries”，口径本身也未统一。

**证据**：
- packages/sqlite/src/queries.ts:623-634（entries = impactEntries(db, subject, hits.slice(0, request.limit), workspace)；total = hits.length；:632-633 productionCount/testCount 对 entries 过滤；:634 risk = subjectRisk(db, subject, hits, ...) 用全量 hits）。
- packages/sqlite/src/queries.ts:1536（changedRiskFor 定义）、:1566-1596（allHitIds / testIds / riskHitCounts(filtered...) 及 directCallerGap 均基于截断前 filtered；t5 指出 changed 返回的 productionCount/testCount 与 review 同构按页内统计）。
- packages/sqlite/src/queries.ts:2052-2064，尤其 :2061-2062（productionCount: entries.length；testCount: tests.length；对照 :2056 total: directCallersAll.length、:2059 testsTotal: reachableTests.length）。
- packages/service/src/types.ts:625-628（impact 的 productionCount / testCount 注释不一致）、:655-656（changed 无说明）、:683-684（review 无说明）。

**影响**：limit=20 而 total=500 时，production_count 可能只显示 15，risk 却按全量计算；模型据此低估爆炸半径，用户也会看到互相矛盾的统计。review/changed 的截断场景同样受影响，测试快照和消费方语义被隐性改变。

**修复建议**：
1. 将计数改为基于截断前的全量 filtered hits / testIds（复用已有的 walk / testNodeIds 与 isTest 判定），与 total、risk 使用同一口径；保持截断边界与 isTest 判定不变，避免与 R04 的展示层再次打架。
2. 若产品确实需要页内口径，则显式改名为 returnedProductionCount / returnedTestCount（或等价名称），并在 schema、types、README、渲染文案中区分“全部 filtered”与“本次返回”；不得保留同名字段与 total/risk 混用。
3. 同步更新 packages/service/src/types.ts 的注释与契约，以及快照测试。

**验收要点**：
- [ ] 为 impact / changed / review 各新增“limit 小于 total”的契约测试：total、truncated 保持截断前口径；productionCount + testCount 等于截断前 filtered 集合的分类结果（impact/changed 在全部条目均按 isTest 分类时等于 total），不再随 limit 改变。
- [ ] review 的截断测试：entries 少于 directCallersAll、tests 少于 reachableTests 时，production_count 等于截断前直接生产调用者数（total），test_count 等于截断前可达测试数（testsTotal）；无测试元数据时保持既有 null / 0 约定，不伪造为 0。
- [ ] packages/service/src/types.ts:625-628、655、683 及 tool schema / README 对 productionCount、testCount、total、risk 的口径写成同一定义，不再出现“returned entries”与全量混述。
- [ ] 若选择页内语义，字段已显式改名且所有 schema / 渲染 / README 同步更新；相关快照更新后通过。
- [ ] 运行 packages/sqlite 与 packages/tool 的相关查询 / 渲染测试、pnpm run typecheck 通过；与 R04 的契约测试共同验证两处计数语义一致。

### R04 · P0 · 缺陷修复｜review-brief 把 production_count/test_count 二次改写为“已展示数”，且缺 total/trimmed 标志

**成本 / 影响**：S / 高；涉及 packages/tool、packages/service。**证据等级**：A（代码级已复核；schema 路径已按当前源码更正）。

**问题**：review 的 brief 投影在 finalize 中按 state.affected 重新计算 productionCount / testCount（state.affected 是为满足预算而恢复的已展示条目），写回 production_count / test_count；但 total / tests_total / risk 描述的是截断前全量，render 文案还承诺“keeps its summary and totals”，README 也称裁剪列表保留原 totals。与此同时，review 的 schema 只有 brief 与 brief_budget_exceeded，没有 explain 已有的 brief_trimmed，也没有 affected_total 等机器可读的截断信号，消费方无法区分“完整计数”与“已展示数”。

**证据**：
- packages/tool/src/review-brief.ts:63-101，尤其 :78-79（productionCount / testCount 从 state.affected 重算）与 :99-100（写回 production_count / test_count）。
- **路径更正**：t5 原文引用 packages/service/src/schema.ts:978，但当前工作区不存在该文件；review 成员定义在 packages/tool/src/schema.ts:953-981，其中 :977 为 brief、:978 为 brief_budget_exceeded，确无 brief_trimmed。作为对照，explain 的 brief_trimmed 在 packages/tool/src/schema.ts:804-806。
- packages/tool/src/render.ts:344-351，尤其 :347（Review brief 文案承诺每个 changed file 保留 summary 与 totals）。
- README.md:120（说明裁剪列表保留原 totals、brief / brief_budget_exceeded，以及 full:true 可返回完整细节）。

**影响**：大 diff 触发 brief 后，production_count / test_count 变成已展示的子集，与同一响应的 total、tests_total、risk 以及 README 契约不一致；模型据此低估变更影响面；缺少 brief_trimmed / total 字段使机器 JSON 消费方无法判断哪些列表被裁剪、裁剪掉多少。与 R03 同源但在展示层，若只修 R03，brief 会再次把全量计数改回页内数。

**修复建议**：
1. finalize 不改写计数字段，保持全量语义；若需要展示页内数，新增独立字段如 production_total / test_total 或 production_count_shown / test_count_shown，并在 schema / render / README 中固定含义。
2. 为 review brief 增加与 explain 对齐的机器可读标志：至少 brief_trimmed（列出被裁剪的列表，或等价的结构化信号）与 affected_total（裁剪前 affected 总数；tests 已有 tests_total）；保持 brief 与 brief_budget_exceeded 语义（summary 本身超预算时才置后者）。
3. 同步更新 packages/tool/src/schema.ts、packages/tool/src/render.ts、README.md 与契约 / 金样测试；与 R03 分工：R03 修 SQL 源头的全量计数，R04 修 brief 展示层不重算。

**验收要点**：
- [ ] 构造“全量 review 的 production/test 数大于 brief 可展示条目”的 fixture：brief 触发后 production_count、test_count 与原始全量一致（不被 state.affected 改写）；若新增 shown / total 字段，则 shown 等于实际展示数、total 等于全量数，且二者关系由测试断言。
- [ ] review brief 的机器 JSON 含 brief_trimmed（或已在 schema / README 固定的等价字段）与 affected_total；schema 中明确声明这些字段；brief_budget_exceeded 仍只在全文件摘要本身超预算时为 true。
- [ ] render.ts:347 的文案与 README.md:120 与实际字段一致（“totals”承诺成立），无未实现的契约措辞；金样 / 契约测试同步更新并通过。
- [ ] 与 R03 的联合回归：大 diff 在全量结果和 brief 结果中计数一致，不再存在任何按页内 entries 二次重算的路径；运行 packages/tool 相关测试与 pnpm run typecheck 通过。

### R05 · P0 · 缺陷修复＋工程改进｜仓库自身 11 个 parse_error：2 个生产文件 + 9 个测试文件，靠 JS 回退掩盖

**成本 / 影响**：S（前 3 处）＋M（8 个 vi.mock 改造）/ 高；涉及 packages/sqlite、packages/tree-sitter 及其测试。**证据等级**：A（unique / using / NUL 与 8 个 mock 泛型已按当前源码复核；11 个 parse_error 的计数来自 t4 的 status 观测，本次未重跑索引）。

**问题**：用本插件索引当前仓库时，t4 观测到 11 个 parse_error：2 个生产文件（局部变量名撞语法、源码内嵌原始 NUL 字节）和 9 个测试文件（局部变量 using 撞 TS using 声明，以及 8 个测试文件的 vi.mock(..., async (importOriginal) => importOriginal<typeof import(...)>()) 泛型调用）。这些文件靠 JS 回退才能被抽取，parse 错误被掩盖；仓库自检无法断言 parse_error=0，未来新增的语法不兼容也无从发现。

**证据（t4 实测，本次源码抽查确认）**：
- packages/sqlite/src/queries.ts:1207-1208（const unique = [...new Set(ids)]：局部变量 unique 撞 TS 上下文关键字）。
- packages/tree-sitter/tests/coverage-sqldialects-mysql.spec.ts:518-519（局部变量 using 撞 TS 5.2 using 声明）。
- packages/sqlite/src/traverse.ts:319（单引号字符串中含原始 U+0000 字节，作为路径去重 join 分隔符；已按码点确认）。
- 8 个测试文件的 vi.mock 泛型 importOriginal（均已在当前源码核对；除 t5 已给的 tool-codegraph.spec.ts:47 外，其余行号为本报告补充的当前源码定位）：
  - packages/sqlite/tests/coverage-sqlite-index-race.spec.ts:13-14
  - packages/sqlite/tests/coverage-sqlite-pool-races.spec.ts:21-22
  - packages/sqlite/tests/database-identity.spec.ts:15-16
  - packages/tool/tests/tool-codegraph.spec.ts:46-47
  - packages/tree-sitter/tests/coverage-runtime-walk-errors.spec.ts:17-18
  - packages/tree-sitter/tests/coverage-springcore-graph-io.spec.ts:12-13
  - packages/tree-sitter/tests/coverage-springcore-yaml.spec.ts:7-8
  - packages/tree-sitter/tests/walk-errors.spec.ts:11-12

**影响**：2 个生产文件依赖 JS 回退，Rust 加速与 parse_error=0 的健康指标不可信；9 个测试文件长期处于 parse_error，索引器无法用“parse_error 数量”发现真实回归；status 只给聚合计数，难以定位具体文件。

**修复建议**：
1. 重命名 packages/sqlite/src/queries.ts:1207-1208 的 unique（如 uniqueIds / uniqueNodeIds），重命名 coverage-sqldialects-mysql.spec.ts:518-519 的 using（如 joinUsing）；packages/sqlite/src/traverse.ts:319 改用显式转义字符串（如 '\u0000' 或 '\0'），保持运行时的去重语义不变。
2. 8 个 vi.mock 改为非泛型调用 importOriginal() 加类型断言（as typeof import(...)），或抽成带类型的辅助函数；保持 mock 行为不变。
3. 增加仓库自检（tracked TS/TSX 的 parse_error=0 断言或专门脚本）；让 status --verbose（或等价诊断入口）列出 parse_error 文件路径；CI 捕获 parse_error 数量的回归。
4. 完成后重跑 codegraph status 验证 11→0；改动机械但触及测试 mock，需逐个运行对应 spec。

**验收要点**：
- [ ] 用当前索引器重新索引本仓库：parse_error 计数为 0；上述 2 个生产文件与 9 个测试文件均不再出现在 parse_error / 文件问题列表中（修复前基线为 11）。
- [ ] packages/sqlite/src/queries.ts:1207-1208 不再声明 unique；packages/tree-sitter/tests/coverage-sqldialects-mysql.spec.ts:518-519 不再声明 using；packages/sqlite/src/traverse.ts:319 源码中不存在原始 U+0000 字节且使用显式转义，路径去重相关测试通过。
- [ ] 8 个测试文件不再含 importOriginal<...> 泛型形式；对应 spec 全部通过，mock 的 partial actual / spy 行为与改动前一致。
- [ ] 仓库自检或 CI 门槛能在 parse_error>0 时失败（用一个已知坏语法 fixture 验证检测有效）；status --verbose / 诊断入口能列出 parse_error 路径，当前仓库输出为空。
- [ ] 运行受影响 spec（sqlite 3 个 mock 文件 + queries 相关、tool-codegraph、tree-sitter 4 个 mock 文件 + MySQL 方言 spec）与 pnpm run typecheck 通过。

### R06 · P0 · 工程改进｜覆盖率门禁名存实亡：CLI 覆盖 vitest.config 的 perFile:true/100%

**成本 / 影响**：S（恢复门禁）＋M（补测）/ 高；涉及根配置、package.json、CI。**证据等级**：A（配置事实已复核；覆盖率数值来自 t4 临时等价配置，非官方全仓 CI 结果）。

**问题**：vitest.config.ts 的 coverage 配置要求 perFile:true 且 lines / functions / branches / statements 全为 100%；但 package.json 的 test:coverage 脚本追加 --coverage.thresholds.perFile=false 与 90/90/90/80，CLI 覆盖了配置文件；CI 恰好执行这个被放宽的脚本。实际门禁与配置声明不一致，perFile:true/100% 名存实亡。t4 用临时等价配置实测（仅 service / sqlite，因沙箱限制）：service statements 86.36%、branches 75.77%、functions 84.45%、lines 89.16%；sqlite statements 86.44%、branches 79.87%、functions 90.59%、lines 88.4%。此外 coverage include 仅为 packages/*/src/**/*.ts，不含 packages/panel/lib/client.js、packages/bundle/lib/host.js、scripts/*.mjs、Rust 源码。

**证据**：
- vitest.config.ts:29-33，尤其 :32（thresholds: { perFile: true, lines: 100, functions: 100, branches: 100, statements: 100 }）。
- package.json:23（test:coverage: vitest run --coverage --coverage.thresholds.perFile=false --coverage.thresholds.lines=90 --coverage.thresholds.functions=90 --coverage.thresholds.statements=90 --coverage.thresholds.branches=80）。
- .github/workflows/ci.yml:29-30（Test 步骤执行 pnpm run test:coverage）。
- vitest.config.ts:31（include 只有 packages/*/src/**/*.ts，未覆盖 panel / bundle / scripts / Rust）。

**影响**：仓库声明的严格覆盖率门禁被 CI 脚本静默放宽，覆盖率下降不会被稳定的棘轮约束；perFile 失效使单文件明显缺测被聚合平均掩盖；panel / bundle / scripts / Rust 等发布面不在覆盖率视野。注意：t4 的数值来自临时配置且只覆盖两个包，不能据此断言官方 CI 当前必然失败或通过；静态事实（CLI 覆盖配置）不依赖该数值。

**修复建议**：
1. 删除 package.json test:coverage 中的覆盖参数，让脚本直接使用 vitest.config.ts 的阈值；若需要调整阈值，只在 vitest.config.ts 一处声明，避免 CLI 与配置漂移。
2. 不要一次性用 100% 卡全仓：先按目录 / 文件做棘轮（冻结当前低覆盖清单与基线，只升不降），优先把 service / sqlite 拉回 90/90/90/80 的单文件水平；修复脚本后先运行真实全仓基线，再定阈值。
3. CI 上传 coverage JSON / HTML 工件；对 packages/panel/lib/client.js、packages/bundle/lib/host.js、scripts/*.mjs、Rust 源码用各自测试与 typecheck 补位，或在配置 / 文档中显式声明排除与替代门禁。

**验收要点**：
- [ ] package.json 的 test:coverage 不再出现 --coverage.thresholds.* 覆盖参数；pnpm run test:coverage 实际生效的阈值来自 vitest.config.ts（或唯一配置源），并有检查 / 测试防止再次被 CLI 覆盖。
- [ ] 修复脚本后首次完整运行记录真实基线与各文件覆盖率，作为 CI 工件（coverage JSON / HTML）上传；CI 的阈值或棘轮规则与该基线一致，不能出现“脚本说 100% 而实际放宽”的双重口径。
- [ ] service / sqlite 达到单文件 90/90/90/80，或未达标文件逐项进入冻结清单并明确补测计划；覆盖率下降（或冻结清单扩大）时 CI 失败。
- [ ] 对 panel client、bundle host、scripts、Rust 给出明确门禁：要么纳入测试 / 类型检查与 CI 步骤，要么在文档与配置中显式说明排除原因及替代验证，不再无声缺席。
- [ ] 运行 pnpm run test:coverage 与 pnpm run typecheck；若当前环境仍受 pnpm store lock / Vite spawn EPERM 限制，在开发机或 CI 完成验证并记录结果，不将环境失败误报为仓库缺陷。

### R07 · P0 · 缺陷修复 / 体验优化｜trace 无路径提示让模型调不存在的 max_depth

**成本 / 影响**：S / 中；涉及 packages/tool。**证据等级**：A（代码级已复核）。

**问题**：trace 在无路径时的渲染文案提示 “Try a greater max_depth”，但 trace 的 schema 参数实际名为 depth；全源码不存在 max_depth 参数。更糟的是，除 config 外的操作对未知参数静默忽略（见 R31），模型照提示传入 max_depth 不会报错，只会被忽略，下一次重试仍失败。

**证据**：
- packages/tool/src/render.ts:848-850，尤其 :849（No call path ... Try a greater max_depth ...）。
- packages/tool/src/schema.ts:1067（depth 才是在 impact/changed/review/tests/trace/explain 使用的遍历跳数参数）。
- 检索核对：全仓可读文本仅在 packages/tool/src/render.ts:849 与编译产物 packages/tool/lib/render.js:767 命中 max_depth；源码中无 max_depth 参数定义。

**影响**：模型被错误参数名误导，无法通过增大 depth 重试；由于未知参数被静默忽略，问题不会暴露为错误信息，浪费模型轮次并降低 trace 的成功率。

**修复建议**：
1. 将文案中的 max_depth 改为 depth（例如 “Try a greater depth”）。
2. 更新 golden / 快照测试，使其断言提示中的参数名在 trace schema 中真实存在。
3. 与 R31 的统一未知参数拒绝衔接：传入 max_depth 时应明确报错并列出可接受的 depth；若 R31 未同批合入，至少把本轮文案修复与 schema 一致性测试落地，并记录 R31 回归项。

**验收要点**：
- [ ] packages/tool/src/render.ts:849 对应文案不再包含 max_depth，改为 depth（或等价且与 schema 一致的参数名）；packages/tool/src 内检索 max_depth 无命中（重建后的 lib 产物同步更新）。
- [ ] 新增 / 更新测试：trace 无路径渲染结果包含 depth、不包含 max_depth；且断言提示中建议的参数名存在于 trace 的输入 schema（packages/tool/src/schema.ts:1067）。
- [ ] 既有 trace 金样 / 渲染快照按预期更新并全部通过；运行 packages/tool 相关测试与 pnpm run typecheck 通过。
- [ ] 若 R31 同批合入：对 trace 传入 max_depth 返回显式参数校验错误并提示 depth；补一条契约测试。未合入时在批次计划中登记该回归项，不阻塞 R07 本身。

## 4. P1 — 近期规划（21 项，R08–R28）

> P1 项以紧凑分节列出，保留 R 编号、级别、类别、证据（仓库相对路径:行号）、修复建议与风险 / 依赖；本次成文仅对 P0 全量抽查，P1 证据等级为 B（另有注明者除外）。

### R08 · P1 · 体验优化｜structure-hint 硬编码中文、未覆盖新操作，与 README 的英文模型契约矛盾

**成本 / 影响**：S / 中高；涉及 packages/tool、README.md。**证据等级**：B（静态源码定位）。

**证据**：packages/tool/src/structure-hint.ts:147-174（三段提示与 HINT_COPY 全中文）、:595-606（以 role:'user' notice 注入模型上下文）；README.md:21 称 model-facing contract 始终英文；提示未覆盖 overview / context / review / explore / changed / config；packages/tool/src/structure-hint.ts:42-73 的 EXPLORE_TOOLS 未包含本宿主存在的 ops_read_files。

**修复建议**：把文案抽成按语言分键的常量表（默认英文，可由配置或宿主 locale 选择）；新增“大任务用 overview / context、改动前用 impact、收尾前用 review”等路由句；EXPLORE_TOOLS 补 ops_read_files 并加别名覆盖测试；README 如实披露提示语言策略。

**风险 / 依赖**：提示词变更可能改变模型行为，需保留回退开关与提示效果回归。

### R09 · P1 · 工程改进｜删除陈旧 graph-worker 产物 / 死常量，并补发布包 smoke 与 grammar 校验

**成本 / 影响**：S / 中高（发布污染风险）；涉及 packages/tree-sitter、根打包 / CI。**证据等级**：B（静态源码定位）。

**证据**：packages/tree-sitter/src 下只有 graph-io.ts，没有 graph-worker.ts；但 packages/tree-sitter/lib/graph-worker.js、.d.ts、.js.map、.d.ts.map 仍在（0.8.0 遗留）；packages/tree-sitter/package.json:53-58 的 files 含 lib/**/*.js（这些陈旧产物可能被打进发布包）；Graph worker 引用只剩 packages/tree-sitter/src/index.ts:93,97 的注释与 GRAPH_WORKER_MIN_FILES=200。t4 P2-1：CI 未运行 check:grammars，无 pnpm pack 或安装 tarball 的 exports smoke，发布前未 clean build。

**修复建议**：确认无外部依赖后删除死常量与失真的 graph-worker 注释；构建前清理 packages/tree-sitter/lib 下的陈旧文件（或在发布流程 clean+build）；CI 增加 check:grammars、pnpm pack --dry-run 或临时安装 tarball 的入口 smoke，并断言产物不含 graph-worker.*。

**风险 / 依赖**：先核实是否有历史版本外部引用该文件（可能性低）；清理前用 pack --dry-run 确认当前发布内容。

### R10 · P1 · 缺陷修复｜overview 契约不一致：v5 modules 排序违约，overview 合成错误 scope

**成本 / 影响**：S / 中；涉及 packages/sqlite、packages/service、packages/tool。**证据等级**：B（静态源码定位；t5 已复核主要路径）。

**证据**：packages/service/src/types.ts:1159 声明 modules 按 symbols desc, module asc；v4 的 packages/sqlite/src/queries.ts:2492-2493 按 symbols 差再按 module；v5 的 packages/sqlite/src/queries.ts:2285-2289 只按 rootLabel / root / module 字母序；packages/sqlite/tests/workspace-relations.spec.ts:229-233 锁定 root 顺序。C2：packages/sqlite/src/queries.ts:2374 的 overviewWorkspace 返回 workspaceScope 而非 scope；packages/service/src/index.ts:660-684 只给缺失 scope 补 coverage 全 indexed、partial:false；packages/tool/src/index.ts:1483 优先读 workspaceScope 掩盖问题。

**修复建议**：先做产品决策——保持 root 分组再按 symbols desc / module asc，或全局 symbols desc；同步 types 注释、v4 / v5 实现与测试。overview 统一返回标准 scope，兼容期可同时保留 workspaceScope 并标记弃用；补 partial / legacy 的 service 测试。

**风险 / 依赖**：排序变化影响输出与快照，需核对面板 / 消费者是否依赖字母序；scope 变更需兼容旧消费者。

### R11 · P1 · 性能优化＋缺陷修复｜索引器低风险快赢包（多为 S）

**成本 / 影响**：S–M/项，合计 M / 中高（大仓构建与缓存）；涉及 packages/tree-sitter。**证据等级**：B（静态源码定位；收益幅度待 R18 基准）。

- **(a) 去抖纯 trailing 可饿死重建**：packages/tree-sitter/src/watcher.ts:357-360 每次事件 clearTimeout 重置、无 maxWait；packages/tree-sitter/src/workspace-manager.ts:364 调 startBuild(scope,'watch') 未用 watcher 传入的 paths。动作：加 maxWaitMs（如 2–5s 强制落盘）；路径级重建另见 R28。
- **(b) walk 超限不早停、辅助源三遍遍历、仅根 .gitignore**：packages/tree-sitter/src/walk.ts:226-239（超 maxFiles 继续扫全树并逐文件 push issue）、:189,257（只读根 .gitignore）、:250-290（第二次全树扫描并整文件读入 .java/.xml/.sql）；packages/tree-sitter/src/workspace-index.ts:244-252（discoverSpringConfig 第三遍、每根全量 filter nodes）。动作：达到 maxFiles 立即停止并只返回一个汇总超限信号；辅助源发现合并进同一次遍历并流式 / 限大小；评估嵌套 .gitignore 分层加载；按根预分桶 nodes。
- **(c) grammar 加载失败 Promise 永久缓存、Parser 每文件新建**：packages/tree-sitter/src/grammar.ts:26,33-51（rejected promise 不删除）、:59-64；packages/tree-sitter/src/walk.ts:440,464-465。动作：命中 rejected 时移除条目允许重试并记一次性诊断；按 worker / 语言复用 Parser，finally 保持释放。
- **(d) 解析缓存单条损坏全失效、整份重写、错误静默**：packages/tree-sitter/src/cache.ts:179-212（任一 entry 失败即 return new Map()）、:137-145（浅校验）、:262-274（整份 stringify 重写且吞错）、:30（手工维护版本）。动作：按 entry 容错丢弃（仅版本不匹配才整清）；写失败进 status / 诊断；评估按根分片或追加 journal＋周期压缩（M）；补命中率 / 大小指标。
- **(e) 多根串行与不可用根缓存丢失、按前缀全表 filter**：packages/tree-sitter/src/workspace-index.ts:124,133-136,302-325。动作：暂不可读根保留旧缓存条目并在回写时合并；缓存按根分片；内存预算允许时并行根 I/O。
- **(f) Java / ReScript 导入解析 O(imports×files)**：packages/tree-sitter/src/resolve.ts:873-884（每次 Java import 对 universe.all() 全量 filter）、:837-850（ReScript 同构）。动作：resolveCore 入口按语言 / 包预分组一次，改为 O(1) 查找。
- **(g) 每次构建对全部 files 重写 indexed_at**：packages/tree-sitter/src/schema-v5.ts:656-668 对未变文件也 UPDATE files SET indexed_at。动作：仅新增 / 变更文件更新，或使用图级 / 根级水位，避免 N 行 UPDATE 与触发器开销。

**风险 / 依赖**：除 (a)(c) 外均需回归 walk / cache / schema-v5 / workspace-index / resolve 既有测试；输出必须逐字节不变；嵌套 .gitignore 会改变索引范围，需单独发布说明。

### R12 · P1 · 性能优化＋缺陷修复｜SQLite 查询快赢包（多为 S–M）

**成本 / 影响**：S–M/项，合计 M / 中高（查询延迟与临时排序）；涉及 packages/sqlite、packages/tree-sitter（索引 DDL）。**证据等级**：B（静态源码定位 + t2 内存库 EXPLAIN；非生产耗时）。

- **(a) walkImpact 为所有命中复制完整 path，O(V·depth)**：packages/sqlite/src/traverse.ts:219-248（:228-242 每个 hit 存 [...prefix, step]）；packages/sqlite/src/queries.ts:598-637（遍历完才按 limit 截取）。动作：BFS 仅存 parent / 入边 O(V)，排序后对前 limit 条回溯生成 path；保持 total、排序与 site_count。
- **(b) unresolved v5 ORDER BY 与索引不匹配并重复 COUNT**：packages/sqlite/src/queries.ts:1071-1138（:1104-1109 root / path 过滤跑两次 COUNT）；packages/tree-sitter/src/schema-v5.ts:176-192 两个索引均不含 root_id；t2 内存 EXPLAIN 显示默认走 idx_unresolved_order + TEMP B-TREE(last 5 terms)，root 过滤仍扫整个顺序索引。动作：新增含 root_id 的复合索引（如 (expr,root_id,file_path,line,col,id) 与 (root_id,expr,file_path,line,col,id)）或按真实计划合并；root-only 读 sg_root_stats；一条条件聚合同时得 total / likelyInternal；保留旧图缺统计时回退，未知不得当 0。
- **(c) relationsOf 的 (? IS NULL OR e.kind=?) 抑制 kind 索引，GROUP/ORDER temp，满页重算，explain 四次调用**：packages/sqlite/src/queries.ts:381-425（SQL :400-413，重数 :421-423）、:1441-1448（explain）。动作：kind 非空生成 e.kind=? 专用分支；explain 单次读 calls 带 test 标记后分区；评估窗口函数或有限排序；保留 kind=null 分支与截断语义。
- **(d) workspaceFiles 的 path LIKE 'prefix/%' 只用 root_id 前缀，扫整根**：packages/sqlite/src/queries.ts:825-866（约 :838-851），file_issues 同理约 :868 起；count 与页各扫一次。动作：用 path >= prefix||'/' AND path < prefix||'0'（/=0x2F、0=0x30）范围或经验证可走索引的 GLOB；覆盖 _ / %、根文件、嵌套前缀测试。
- **(e) 排序缺稳定破平、relationsOf 裸 e.col 配 MIN(e.line)**：packages/sqlite/src/sql.ts:97-100、packages/sqlite/src/queries.ts:204-207 的 SEARCH_ORDER / SYMBOL_SCORE_ORDER / workspace 变体无 n.id 末位；packages/sqlite/src/queries.ts:400-413 选 MIN(e.line) 与裸 e.col，SQLite 只保证来自某一行、不保证对应 MIN(line) 那行。动作：top-N 末尾追加唯一 n.id / e.id；显式取与最小 line 对应的 col（row_number 或相关子查询）；更新确定性快照并复核查询计划。

**风险 / 依赖**：查询输出顺序 / 快照可能变化；索引变更涉及 schema 版本与重建 / 兼容；t2 的 EXPLAIN 是 node:sqlite :memory: 计划证据，不是生产耗时，收益需用真实大图基准确认（见 R18）。

### R13 · P1 · 体验优化｜中文同义词表偏小，且 文件→file 被 STOPWORDS 吞掉

**成本 / 影响**：S / 中；涉及 packages/tool。**证据等级**：B（静态源码定位）。

**证据**：packages/tool/src/zh-synonyms.ts:23-73 仅 42 条，缺 调用 / 引用 / 影响 / 审查 / 依赖 / 函数 / 方法 / 类型 / 模块 / 仓库 / 变更 / 修复 / 重构 等高频词；packages/tool/src/compose.ts:39-56 对未登记中文只保留汉字本身，英文命名代码库几乎命中不了；zh-synonyms 的 文件→file 被 packages/tool/src/compose.ts:12-17 的 STOPWORDS（含 file/files）过滤；packages/tool/src/compose.ts:122-139 仅剩少量词；context / explore 入口 packages/tool/src/index.ts:1865-1904,1834-1864。

**修复建议**：扩表并加测试（每个内置词至少产出一个非停用候选）；expandTerms 生成候选后再做停用词过滤，或调整停用词表不丢 file 这类可映射词；文档提示可传英文标识符 / contextSynonyms 扩展。

**风险 / 依赖**：新增词可能扩大检索噪声，应以 context / explore 命中回归约束。

### R14 · P1 · 工程改进 / 体验优化｜README、panel 文档与代码注释多处与实现冲突

**成本 / 影响**：S / 中；涉及 README.md、README.zh.md、CHANGELOG.md、packages/panel、packages/tool 注释。**证据等级**：B（静态源码定位；t5 标“部分已复核”）。

**证据（部分已复核）**：
- README.md:124、:160 仍称整库临时库重建 / 原子重命名覆盖，与 CHANGELOG.md:11-12 的 0.9.0 就地增量更新及 packages/tree-sitter/src/schema-v5.ts 的 tryIncrementalWrite 冲突。
- README.md:262 称 Java 仍走 JS extractor，与根 AGENTS.md 及 packages/tree-sitter/src/rust-engine.ts:25（ECMAScript+Java 共 5 种原生语言）冲突。
- README.md:270-275、:316 与 README.zh.md、packages/panel/README.md:3,12-27、packages/panel/package.json:4 完全没写 0.9.0 的 conversation.view 看板与活动记录。
- packages/tool/src/schema.ts:15-17 写 “Fifteen map to a seam query”，实际 packages/tool/src/schema.ts:19-40 的 QUERY_OPERATIONS 为 20 个；packages/tool/src/index.ts:166-169 仍称 Settings panel；packages/tool/src/panel.ts:118-120 称客户端不显示 languages，但 packages/panel/lib/client.js:1514-1515 已渲染；packages/tool/src/render.ts:1230-1234 的 scope 注释称仅多根输出，实际所有 scope.kind==='graph' 都输出。

**修复建议**：两版 README 补“图谱上下文”tab、活动记录、watch 状态、重建行为；把 :124 / :160 改为“兼容图就地事务更新，失败 / 首次等回落临时库原子替换”；修正 :262 的 Java 原生提取；同步 panel README / package.json；修正上述注释与操作计数；为中英文 README 加同步清单。

**风险 / 依赖**：低；注意 README 同时是用户契约，改后需跑文档示例与 help 输出一致性检查。

### R15 · P1 · 性能优化｜连接池每查询结束即 close+forget，复用 / LRU 失效且每次重做全 schema 校验

> **处置状态**：已实施：SQLite `GraphPool` 将连接按查询租约归还并保留 warm LRU（上限 4），按文件身份复用 schema 校验，图替换/失效时通过 drain/invalidate 协议处理并在文件身份变化时重开；保留 legacy 只读投影与 Windows 并发回归。 **证据**：`packages/sqlite/src/database.ts`（`GraphPool`、`drainGraph`）、`packages/sqlite/src/index.ts`、`packages/sqlite/tests/connection-lifecycle.spec.ts`、`packages/sqlite/tests/store.spec.ts`。

**成本 / 影响**：M / 高（全局查询延迟）；涉及 packages/sqlite。**证据等级**：B（静态源码定位；Windows 替换风险为 C 级待验证）。

**证据**：packages/sqlite/src/run.ts:111-116,130-137 的 releaseConnection 在 finally 中 db.close()+pool.forget(key)；packages/sqlite/src/database.ts:79-109 的 openUnifiedGraph 每次校验 user_version、全部 19 表、workspace_meta 与 graph_roots；packages/sqlite/src/legacy-v4.ts:83-160 每次重建 TEMP TABLE workspace_meta 与全部 TEMP 视图；packages/sqlite/src/index.ts:127-145 worker / 内联都走 runStoreQuery；GraphPool maxOpenDatabases=4 的 LRU 实际退化为单次连接。

**修复建议**：查询结束归还连接而不是 close+forget；写入者替换文件前显式 drain / invalidate，并保留 dev/ino 等文件身份变化时重开；legacy TEMP 投影随连接复用；或至少按文件身份 + mtime/size 缓存 schema 校验结果。

**风险 / 依赖**：Windows 下写者原子替换被连接句柄阻塞是已证实风险（packages/sqlite/tests/store.spec.ts:144 的 win32-only 用例正在此）；必须先设计 drain / 失效协议并补并发 / Windows 测试，不能简单删掉 forget。

### R16 · P1 · 缺陷修复 / 性能优化｜Rust 任一批次失败即丢弃此前所有成功批次，整体回落 JS 主线程串行

> **处置状态**：已实施：原生抽取保留成功批次，仅对失败批次/受影响文件回落 JS；Rust 侧缓存已解析规则并对单个 job 做 panic 隔离，成功路径与仅失败文件回退有回归测试。取消的协作语义见 R17。 **证据**：`packages/tree-sitter/src/rust-engine.ts`（`extractWithRust`、`failedPaths`）、`crates/indexer-rust/src/lib.rs`、`packages/tree-sitter/tests/rust-batch-recovery.spec.ts`、`packages/tree-sitter/tests/rust-engine-controls.spec.ts`。

**成本 / 影响**：M / 中高（尾部延迟）；涉及 packages/tree-sitter、crates/indexer-rust。**证据等级**：B（静态源码定位）。

**证据**：packages/tree-sitter/src/rust-engine.ts:359-380 顺序循环批次，任一 throw / JSON.parse 失败 / 形状非法即 return undefined；crates/indexer-rust/src/lib.rs:77 的 catch_unwind 把整批任何 job panic 视为整批失败，:120 每批重新 parse_rules；extractPending 将 undefined 视为全量回落，已成功批次也进 JS 重解析。

**修复建议**：extractWithRust 累积每批成功结果、仅把失败批次标为 decline；Rust 侧按文件隔离 panic（job 级 catch_unwind）并缓存解析后的规则；补“第 k 批失败仍保留前 k-1 批、仅失败文件回落 JS”测试。

**风险 / 依赖**：Rust 改动需重新生成 / 校验 parity fixtures 与原生多平台构建；注意 UnwindSafe 约束；JS 回落数需可在 status / diagnostics 观测（见 R39）。

### R17 · P1 · 缺陷修复｜AbortSignal 不穿透 resolve / Rust 批次 / SQLite 同步写，超时后构建仍占 CPU 并可能继续写库

> **处置状态**：已实施：取消/超时贯穿 walk、resolve、原生批次（协作检查）与写库边界；写前检查中止状态，已中止的增量写在事务内回滚且不回退 JS 继续写；根门等待者取消会被移除，查询层返回结构化取消/超时错误。 **证据**：`packages/service/src/index.ts`（`queryAbortError`）、`packages/service/src/root-gate.ts`、`packages/tree-sitter/src/{walk,resolve,schema-v5,workspace-index}.ts`、`packages/tree-sitter/tests/cancellation.spec.ts`、`packages/service/tests/query-cancellation.spec.ts`。

**成本 / 影响**：M–L / 中高；涉及 packages/tree-sitter、crates/indexer-rust。**证据等级**：B（静态源码定位；并发写风险为 C 级假设，见附录 D）。

**证据**：packages/tree-sitter/src/workspace-manager.ts:235-260 自动索引超时后 abort 并释放 in-flight；packages/tree-sitter/src/resolve.ts 全文件无 signal 参数；packages/tree-sitter/src/rust-engine.ts:350-394 与 crates/indexer-rust/src/lib.rs 的批次 / rayon 内部无取消检查；packages/tree-sitter/src/schema-v5.ts 的 tryIncrementalWrite 全同步不可中断；packages/tree-sitter/src/walk.ts 仅在部分边界检查 abort。

**修复建议**：把 signal 透传到 resolveCore 循环、Rust 批间与 rayon 任务（原子标志）、写库前检查；超时后不立即移除 inFlight 直到真正 settle；不再需要的构建结果写库前必须检查 aborted；补取消时延与“取消后不写库”测试。

**风险 / 依赖**：t1 指出“是否覆盖旧图取决于锁竞争结果”为假设，需并发故障注入验证；Rust 侧改动需重建 addon 并跑 parity。

### R18 · P1 · 工程改进｜没有性能基准、回归阈值或固定样本；现有 performance 测试只是放量正确性测试

> **处置状态**：已交付工具与首个基线：新增 `pnpm run bench`（`scripts/bench/run.mjs`）、结构护栏 `packages/tree-sitter/tests/bench-structural.spec.ts`、固定夹具与 Windows x64 基线 `benchmarks/baselines/win32-x64-node24.json`，另有独立手动/定时 workflow。已实测的上下文、数字、退出码与限制集中记录在 §6.4；不得据此声称跨平台或端到端收益。 **证据**：上述脚本与基线文件、`benchmarks/r28-decision.md` 及 §6.4。

**成本 / 影响**：M–L / 高（所有性能优化前置）；涉及 tests、scripts、crates 工具、README。**证据等级**：B（静态源码定位；t4 P0-3 结论，本次未重跑基准）。

**证据**：packages/tree-sitter/tests/spring-config-performance.spec.ts 仅断言计数 / 正确性 / 二次索引稳定，无 performance.now / Date.now / 阈值；crates/indexer-rust/tools/parity-adx.mjs 与 crates/indexer-rust/examples/bench.rs 只打印阶段耗时 / 取三轮最快，无基线、无阈值、CI 不调用；crates/indexer-rust/tools/check-addon.mjs 只验证契约；README.md:124 的 991ms→45ms 等历史基准标注为 Apple silicon 且当前 checkout 未复测（8.8×、84–90ms、791ms 同属历史数据）；t1 I-14 另指缺少“后续 Rust 批次失败保留前批”“resolve abort 时延”“watch 失败累计降级”回归测试。

**修复建议**：把 spring-config-performance.spec.ts 更名 scale / correctness；新增独立 bench 脚本，固定合成多语言大 fixture（含 Java、多根、native/js、冷 / 热缓存、真实查询集），输出机器可读 JSON（分段 p50 / p95、heap / RSS 峰值、nativeFiles、declined、fallback 次数、cache 复用数、DB 大小、关键查询扫描行数）；定时 / 专用 runner 与相对基线比较（如退化 >20% 报警），普通 CI 只卡结构性硬约束（缓存命中数、健康 addon 下 fallback=0、查询计划 / 扫描行数上限、输出预算）；Java 纳入 parity-adx；README 只引用仓库脚本可复现的数据。

**风险 / 依赖**：墙钟噪声大，不宜直接当普通单测硬门禁；先建基线与测量口径，再指导 R28 与 R15 / R22 / R23 的投入顺序。

### R19 · P1 · 工程改进｜CI 仅 ubuntu-latest / Node 22，发布却覆盖 5 个原生平台；win32-only 用例永不执行

> **处置状态**：已新增工作流、未远程运行：`.github/workflows/ci.yml` 增加 Linux/Node 24、Windows/Node 22、macOS/Node 22 的兼容任务，以及 macOS arm64、Windows x64 的原生 addon 构建/加载/强制 parity；`.github/workflows/bench.yml` 为独立手动/定时基准（Ubuntu、Node 24，上传 JSON 工件，非阻塞门禁）。`publish.yml` 在发布前增加 grammar 校验与 `check:pack`。截至本次同步，这些工作流未在远程 GitHub Actions 实际执行，且 Rust 工具链与 `@napi-rs/cli` 仍为浮动安装（见 R38、§6.4）。 **证据**：`.github/workflows/ci.yml`、`.github/workflows/publish.yml`、`.github/workflows/bench.yml` 的当前文件内容。

**成本 / 影响**：M / 高（发布面远大于测试面）；涉及 .github/workflows、各包 engines。**证据等级**：B（静态源码定位；t5 标“部分已复核”）。

**证据**：.github/workflows/ci.yml 的 test 与 native job 均在 ubuntu-latest、node-version 22（:10,18,33,41）；.github/workflows/publish.yml 构建 5 目标，test / parity job 只在 ubuntu（:86,105），无 macOS / Windows addon 加载或 smoke；packages/sqlite/tests/store.spec.ts:144 为 it.skipIf(process.platform !== 'win32')，在 ubuntu CI 永不执行，同文件 :110,:130 的 POSIX 用例在 Windows 跳过；根 package.json:10-13 的 engines.node 声明 ^22.19.0 || >=24.0.0 但 CI 不测 Node 24；子包无 engines.node；devDependencies 锁定 @deepseek-ai/*@0.4.0-rc.1，peer 为 ^0.4.0-rc.1，无宿主版本矩阵。

**修复建议**：CI 增 windows-latest、macos-latest（至少 Node 22）运行相关测试；Node 24 加入 test matrix（可仅 typecheck+unit）；发布前每个原生 artifact 在对应 OS 上跑 tools/check-addon.mjs 或最小 loadRustEngine smoke，失败阻断发布；子包补 engines 或明确由根强制；增加 DSH 最低 / 最新宿主定时兼容 job。

**风险 / 依赖**：CI 分钟数增加；需先确认 macOS runner 上原生构建 / 测试成本；Node 24 当前本机为 v24.23.0（t4 实测环境），与 CI 不同。

### R20 · P1 · 体验优化 / 缺陷修复｜输出预算遗漏 node/trace/symbol_at/mapping/status；full:true 无上限；prompt 漏列 config

> **处置状态**：已实施：统一输出预算扩展到 19 个操作（含 `config`、`node`、`trace`、`symbol_at`、`mapping`、`status` 与 raw `review`；`explain` 保持自己的 brief）。`node` 裁剪源码字段并标 `code_truncated` / `code_omitted`；`trace` 增 `paths_total`/`paths_truncated` 与 hop 级源码省略原因；`symbol_at` 增候选计数与截断，`mapping` 保留分组隔离并增各列表与嵌套总数/截断标志，`status` 增 languages 总数/截断。`full: true` 受中央硬上限约束（默认 48,000 渲染 / 96,000 JSON 字符，4× 默认），超限仍裁剪并返回 `budget_exceeded`。schema 与 prompt 同步包含 `config` 和完整操作/上限说明。 **证据**：`packages/tool/src/output-budget.ts`（`OUTPUT_FULL_BUDGET_MULTIPLIER` 等）、`packages/tool/src/render.ts`、`packages/tool/src/schema.ts`、`packages/tool/tests/output-budget.spec.ts`、`packages/tool/tests/output-budget-ratchet.spec.ts`。

**成本 / 影响**：M / 中高（上下文溢出风险）；涉及 packages/tool。**证据等级**：B（静态源码定位）。

**证据**：packages/tool/src/output-budget.ts:28 的 BudgetedOperation 仅 13 项，不含 node、trace、symbol_at、mapping、status；packages/tool/src/index.ts:1084（node，schema :1068 支持 include_code 整段源码）、:1293（trace，含路径与调用点源码）、:1421（symbol_at）、:1623（mapping，仅按 table group 的 limit 限定，组内 columns / entities 不设限）；packages/tool/src/index.ts:1033-1034 的 args.full===true 直接返回未裁剪结果，schema / prompt 推荐使用 full:true 但无上限；packages/tool/src/index.ts:102 的 prompt 预算列表漏 config，而 packages/tool/src/output-budget.ts:28 与 README.md:122 均包含 config。

**修复建议**：将 node / trace / mapping 至少纳入统一 budget：node 截断 code 并标 code_truncated / output_budget；trace 增补 paths_total / paths_truncated 并裁剪 route 源码；mapping 增补 tables_total / columns_total 等截断标志；full:true 保留但设硬上限（如 4× 默认预算）并返回 budget_exceeded 提示；prompt 列表补 config；同步 README 契约。

**风险 / 依赖**：输出裁剪会改变回归快照与部分调用方预期；需保持 skeleton / 总计 / 截断标志在预算内。

### R21 · P1 · 缺陷修复 / 体验优化｜review / explain 摘要保真与源码预算（计数问题见 R04）

> **处置状态**：已实施：`review` 符号按原始声明顺序选取（与实现一致，不再声称 exported/小文件优先）；源码总预算 T 预留 R = min(floor(T/2), maxSourceChars) 给 affected/test 调用点，hunk 最多使用 T−R，预留由调用点共享；`site_code_omitted` 区分 `output_budget` 与 `unreadable`，raw review 的 hunk 源预算省略标记为 `output_budget`；`explain` 遇放不下的条目跳过并继续尝试后续更短条目，保持原顺序与裁剪标志；brief 保留全量计数与八个 `brief_trimmed` 枚举值及 `affected_total`。 **证据**：`packages/tool/src/review-brief.ts`、`packages/tool/src/explain-brief.ts`、`packages/tool/src/output-budget.ts`、`packages/tool/tests/review-brief.spec.ts`、`packages/tool/tests/explain-brief.spec.ts`。

**成本 / 影响**：S–M / 中；涉及 packages/tool。**证据等级**：B（静态源码定位；行号已按源码校正）。

**证据**：packages/tool/src/review-brief.ts:135-146 注释称先保留 exported 声明和小文件优先，代码却按 orig.files / symbols 原顺序取前 symbolCap 个（行号按源码校正，t3 写 :134；t5 已复核）；packages/tool/src/index.ts:1719,1740-1748 先为 hunk 消耗共享 { remaining: maxTotalSourceChars }，:1787-1796 affected / tests 复用已耗尽预算，hunk 多时调用点片段全缺席；readSite（packages/tool/src/index.ts:1924-1938）在预算耗尽 / 文件不可读时只返回 {site_path}，不设 site_code_omitted，而 packages/tool/src/output-budget.ts:139 会设 'output_budget'；packages/tool/src/explain-brief.ts:105-120 某列表一项放不下就 blocked.add(key) 不再尝试后面的更短项。

**修复建议**：按注释实现 exported 优先、小文件优先，或删除误导注释并用断言锁定顺序；把 maxTotalSourceChars 改为分区预算（hunk 与调用点各占份额或 round-robin）；readSite 补 site_code_omitted: 'output_budget' | 'unreadable'；explain 的 blocked 改为跳过放不下的项继续尝试后续更短项；加 brief 顺序 / 预算回归。

**风险 / 依赖**：源码预算分区会改变 review 输出内容与快照；readSite 新字段需同步 schema / render / 消费测试。

### R22 · P1 · 性能优化｜risk 隐藏最多 20 次额外 BFS，并重复查询 test_nodes

> **处置状态**：已实施：同一请求内通过 `RiskRequest` 复用反向遍历结果与批量化的 `test_nodes` 查询（按 500 分批去重），避免每个直接生产 caller 独立重复 BFS 与重复查测试节点；风险结论与既有计数语义由回归测试保护。 **证据**：`packages/sqlite/src/queries.ts`（`RiskRequest`）、`packages/sqlite/tests/risk-sharing.spec.ts`。

**成本 / 影响**：M / 中高（impact / tests / explain / changed / review 延迟乘法）；涉及 packages/sqlite。**证据等级**：B（静态源码定位）。

**证据**：packages/sqlite/src/queries.ts:1247-1248 的 RISK_DIRECT_CALLER_LIMIT=20、RISK_TEST_WALK_BUDGET=1000；:1280-1302 directCallerGap 对每个直接生产 caller 独立 walk(id, depth, 1000)+testNodeIds；:1305-1346 subjectRisk；使用点 :634（impact）、:1392（tests）、:1441-1448（explain）、:1573（changedRiskFor）；:1380-1392 tests 已先 testNodeIds 后 subjectRisk 再查；explain 另有四次关系查询。

**修复建议**：单请求内按节点缓存 walk 可达结果或共享反向搜索；testNodeIds 合并批查并避免重复；长期在构建期生成测试覆盖 / 风险摘要，或把 risk 设为显式可选并受独立预算约束。

**风险 / 依赖**：必须保持每个 caller 的 directCallersChecked / exhausted 计数与结论不变；共享遍历预算可能改变计数，需语义回归；与 R12 / R15 同期做需先合并基准。

### R23 · P1 · 性能优化｜overview / config / mapping 全量物化与 N+1 查询

> **处置状态**：已实施并以 R18 同机基准复核：overview、mapping 与 config 的筛选/聚合下推到 SQL，减少全量物化、N+1 与无关行读取；保留 root 过滤、SQL 方言标识、共享逻辑节点（`root_id IS NULL`）、legacy/缺表回退和默认分组隔离；config 定义读取的批量 OR 按 200 键分片，覆盖超深 SQL 回归。性能是否通过不以 SQL 语句数或扫描行数下降单独判定：首版下推重写虽改善这两项统计，同机基准却实测 overview p50 95.57 ms / p95 98.019 ms，相对保存基线退化约 33% 并触发 exit 2；后续优化后实测 p50 62.151 ms / p95 64.632 ms，相对基线 −13.4% / −12.7%、exit 0，详见 §6.4。此为单机 1,000 文件回归证据，不外推到其它规模或平台。 **证据**：`packages/sqlite/src/queries.ts`、`packages/sqlite/src/config.ts`、`packages/sqlite/src/mapping.ts`、`packages/sqlite/tests/query-aggregation.spec.ts`、`packages/sqlite/tests/workspace-config.spec.ts`、`benchmarks/baselines/win32-x64-node24.json`。

**成本 / 影响**：M–L / 中高（大图 / 大配置仓）；涉及 packages/sqlite。**证据等级**：B（静态源码定位 + t2 内存 EXPLAIN；收益待基准）。

**证据**：
- **overviewWorkspace**：packages/sqlite/src/queries.ts:2143-2394；:2165-2195 多次标量 COUNT；:2242-2254 全量 SELECT n.id,n.file_path,n.root_id 建 JS Map；:2265-2272 全表读非 contains 边到 JS 折叠；:2296-2321 hubs CTE+相关子查询 outgoing；:2341-2366 tests 两次全表扫边；v4 的 packages/sqlite/src/queries.ts:2396-2584 同构。
- **config**：packages/sqlite/src/config.ts:265-363 的 readWorkspaceConfig 无条件 SELECT 全部 config_gaps、config_sources、config_definitions、kind='config_key' 节点、config_references；:336-348 每个不同 source_node_id 一次 nodeById；:405-457 key / path / root / limit 全在 JS 过滤截断；packages/tree-sitter/src/schema-v5.ts:176-192 的 idx_config_definitions_key 未用于 WHERE；legacy 的 packages/sqlite/src/config.ts:478-672 同构。
- **mapping**：packages/sqlite/src/mapping.ts:77-225；:89-94 全量取 kind='table' 再 JS 排序；:109 kind='column' 且 lower(name) / lower(qualified_name) / lower(id) OR；:114 无 kind 限制同类 OR；:111/:116 每个命中 edgesFrom；:130-133 每张表 maps 边后逐 entity nodeById；:146-160 每列 fieldEdges 后逐 field nodeById；:185-214 data_gaps 全量读入且 SQL 无 LIMIT。

**修复建议**：overview 合并 files / symbols / exported 条件聚合，跨模块边在 SQL 聚合到模块对、hubs 先聚合入 / 出度再 JOIN 或维护物化模块统计、按图版本缓存 overview，保留 root 过滤、crossRootEdgesExcluded、includeTests=false 口径；config 依据 root / key / path 下推 SQL，key 精确用索引 / 前缀用范围，key 节点 JOIN / 批量 IN 替代 nodeById N+1，如需全表校验保 malformed 可移到构建期并明确契约；mapping 为 lower(qualified_name) / lower(id) 精确或可索引 UNION，表 / 列详情 JOIN 一次取关联实体 / 字段，先按 limit 选表再展开，gap 条件下推。保留 SQL dialect 大小写、root_id IS NULL 共享节点、legacy 缺表回退与同组隔离。

**风险 / 依赖**：SQL 重写需前后 EXPLAIN 与结果快照回归；legacy v4 回退与 malformed 语义必须保留；收益需真实大图基准确认。

### R24 · P1 · 工程改进｜测试代码不参与类型检查，且无 lint；测试 / 源码类型漂移无静态门禁

> **处置状态**：已实施：新增 `tsconfig.tests.json` 覆盖全部 6 个包的 tests，并将 `pnpm run typecheck` 改为 `tsc -b && tsc -p tsconfig.tests.json`；新增 7 个覆盖率测试套件，关键包阈值按实际基线设置、只上调不回退（尤其 sqlite database/index/traverse/worker）。批次 C 当时的任务报告全量验证为 2,147 passed / 5 skipped，整体覆盖率 93.54% statements、87.67% branches、96.9% functions、96.46% lines；批次 D 收口后的全量验证为 2,198 passed / 5 skipped，整体覆盖率 93.65% statements、87.71% branches、97.04% functions、96.53% lines（校准运行有约 0.02–0.08 个百分点波动，见 §6.5）。仍以 TypeScript 静态门禁和测试为主，未引入全仓 ESLint/格式规则。 **证据**：`package.json` 的 `typecheck` 脚本、`tsconfig.tests.json`、`vitest.config.ts` 与任务报告的全量验证记录。

**成本 / 影响**：M / 中；涉及根 tsconfig、各包 tsconfig、测试。**证据等级**：B（静态配置 / 源码定位；t4 P1-2 实测 tsc -b exit 0）。

**证据**：t4 P1-2：根 typecheck / build 均是 tsc -b；tsconfig.json 的 references 只有 service / sqlite / tree-sitter / tool，各包 tsconfig 的 include 仅 src；Vitest 只转译不 typecheck；根 package.json:19-28 无 lint / format 脚本；tsc -b --pretty false 实测 exit 0。

**修复建议**：新增 tsconfig.tests.json（noEmit，include packages/*/tests，继承严格选项但可先放宽过严项）并纳入 typecheck；可选引入 ESLint / oxlint，先聚焦 no-floating-promises、未处理 Promise、vi.mock 形状，不一次性全开风格规则。

**风险 / 依赖**：补齐测试类型会暴露一批既有错误，建议先基线化 / 分阶段；测试类型修复不要改动运行时断言。

### R25 · P1 · 工程改进｜sqlite config.ts 约 180 行旧读取器 readConfig 生产不可达，且 service / sqlite 若干核心分支无单测

> **处置状态**：已实施：删除生产不可达的旧 `readConfig` 读取器，配置查询收敛到工作区读取路径并收紧调用契约；通过新增 service/sqlite 回归与覆盖率套件补关键分支缺口，阈值随覆盖提升。 **证据**：`packages/sqlite/src/config.ts`、`packages/sqlite/tests/config.spec.ts`、`packages/sqlite/tests/workspace-config.spec.ts`、`packages/sqlite/tests/workspace-staleness.spec.ts`。

**成本 / 影响**：S–M / 中；涉及 packages/sqlite、packages/service。**证据等级**：B（静态调用图 + t4 临时覆盖率；删除前需引用确认）。

**证据**：t4 P1-3：packages/sqlite/src/config.ts 覆盖 64.6% stmts（276/427）、branches 191/318，未覆盖几乎全在 readConfig(db, request, limit, path, filters)（约 :484-654）；queryConfig 仅 workspace===undefined 时调用 readConfig，但生产 packages/sqlite/src/run.ts 总先 workspaceFor 再传 context；queryWorkspaceConfig → readWorkspaceConfig 才是生产路径；测试 Q-06 因 legacy 不可用提前返回从未进入 readConfig。packages/service/src/session-scope.ts 75.9% stmts（85/112）、packages/service/src/index.ts 78.9%（172/218）；packages/sqlite/src/queries.ts 86.6%（950/1097），staleChangedPathsAsync、staleWorkspaceEntries 等未覆盖（包级单测口径，tool / tree-sitter 集成可能间接覆盖）。

**修复建议**：确认无包外 / 动态引用后删除 readConfig，让 queryConfig 的 workspace 参数必填；为多根 scope 错误 / 环境投影失败、GC 生命周期、stale workspace 路径补表驱动测试；删除死代码后更新覆盖基线。

**风险 / 依赖**：删除前用类型检查 + 全仓引用确认无外部调用；coverage 为临时配置局部数据，仅作缺口线索，不等同全仓未测试。

### R26 · P1 · 缺陷修复｜SQLite worker / 连接池生命周期：读门过占、无取消 / 超时、spawn 失败永久 broken、错误码丢失、run.ts 句柄泄漏

> **处置状态**：已实施：root gate 采用 FIFO 读写门与写屏障，避免写者被后到读者饿死、取消等待者不泄漏；查询仅在真正出队执行时取读门并按图公平排队；>=4 MiB 的非 status 查询可交给 2 个 worker；取消/超时返回结构化错误并保留原始 name/code/errcode/errno/syscall/cause；worker 崩溃时当前请求内联回退并换新 worker，spawn 失败进入可恢复降级（1 秒冷却后重试）而非永久 broken；修复句柄释放路径。 **证据**：`packages/service/src/root-gate.ts`、`packages/sqlite/src/worker.ts`、`packages/sqlite/src/index.ts`、`packages/sqlite/src/database.ts`、`packages/sqlite/tests/worker-lifecycle.spec.ts`、`packages/sqlite/tests/worker-controls.spec.ts`、`packages/sqlite/tests/connection-lifecycle.spec.ts`、`packages/service/tests/root-gate-writer-priority.spec.ts`、`packages/service/tests/query-cancellation.spec.ts`。

**成本 / 影响**：M / 中；涉及 packages/sqlite、packages/service。**证据等级**：B（静态源码定位；并发行为待回归）。

**证据**：packages/sqlite/src/worker.ts:41-47 仅按库大小 >=4MiB 且非 status 决定 offload；:143-149 QueryWorkerPool.query 入队前先 rootGate.read，等待期间 readers 已占门；packages/service/src/root-gate.ts:20-44；全局 FIFO、无每请求超时 / 取消；packages/service/src/index.ts:660-664 signal 只传 select / indexes，store 内部不用；packages/sqlite/src/worker.ts:159-223 spawn / 异常 failAll 使池永久 broken 回退 inline；:89-98 serializeError 对非 CodegraphError 仅留 message 丢 code；packages/sqlite/src/run.ts:65 workspaceFor 在 try 外，抛错不会 finally 关连接。

**修复建议**：仅在真正开始执行时取读门并按图公平排队，避免慢 overview / explain 或排队 job 长期占读门拖住同图 reindex；允许有限重建 worker 或明确健康状态；端到端 AbortSignal / 超时并在遍历循环检查；错误保留 name / code / errcode；把 workspaceFor 移入 try 或先取 context 保证释放。

**风险 / 依赖**：线程生命周期与门并发需补 worker.spec、pool-races 与写者优先回归，防死锁 / 饥饿；与 R15 连接池改动有交互，应统一设计。

### R27 · P1 · 缺陷修复 / 体验优化｜context 的 relatedTo 忽略用户 limit；explore 不转发 kind/language

> **处置状态**：已实施：`context` 的 `relatedTo` 使用调用方 `limit`，`explore` 向内部 search 转发 `kind` 与 `language`，并补参数转发测试；工具入口对未知顶层参数返回 `CODEGRAPH_INVALID_REQUEST`（不再静默忽略），该部分同时覆盖 R31 的严格参数校验诉求。 **证据**：`packages/tool/src/index.ts`、`packages/tool/tests/parameter-forwarding.spec.ts`。

**成本 / 影响**：S / 中；涉及 packages/tool。**证据等级**：B（静态源码定位）。

**证据**：packages/tool/src/index.ts:2167-2177 的 relatedTo 对 callers / callees 固定用 config.defaultLimit，忽略调用方 limit，related_total / related_truncated 反映内部默认而非请求值；packages/tool/src/index.ts:1834-1841 explore 内部 search 只转发 query / path / limit，不转发 kind / language；packages/tool/src/schema.ts:1064-1065 仅写 (search)，模型易传 kind / language 却被静默忽略。

**修复建议**：relatedTo 接受调用方 limit（或新增 related_limit 并在 schema 说明）；explore 转发 kind / language，或在 schema / 错误中明确不接受这些过滤；补参数转发单测。

**风险 / 依赖**：改变默认 limit 的返回量可能影响既有快照；需与 R31 的参数校验策略一致。

### R28 · P1 · 性能优化｜构建架构级降本（必须先有 R18 基准）：主线程同步解析 / 写库、全量 resolve+写放大、路径级增量

> **处置状态**：仅形成决策记录，未实施优化：`benchmarks/r28-decision.md` 基于 2026-12-31 的 Windows 基线、源码与基准证据给出分阶段结论——整体仅 Phase 0（测量加固，行为不变）GO；`worker_threads` 构建与增量 resolve 属于条件 GO，只有满足 Phase 0 预先登记的门槛后才进入限时试验/设计，仍不是全面开工许可；路径级增量重建与 Rust 扩展到 Python/Go 等语言当前 NO-GO；写放大治理仅可条件评估。本批没有新增 worker 线程、路径级重建或 Rust 语法支持，也没有实测架构收益；相关长期性能目标继续保留为未实现项。 **证据**：`benchmarks/r28-decision.md`（仅决策记录）。

**成本 / 影响**：L–XL / 高（大仓事件循环阻塞与刷新成本）；涉及 packages/tree-sitter、crates/indexer-rust。**证据等级**：B（机制确认；收益幅度为 C 级，待基准）。

**证据**：t1 I-1：packages/tree-sitter/src/index.ts:97 文档称 resolve+write 已移入 graph worker，但 src 无 graph-worker（仅陈旧 lib 产物，见 R09）；packages/tree-sitter/src/walk.ts:434-467 的 extractWithJs 中 parser.parse 与 extractFile 同步 CPU，:620 附近 mapWithConcurrency 对同步步骤不能并行，17 种非 RUST_LANGUAGES 语言及所有 Rust miss 实为单线程串行；crates/indexer-rust 仅覆盖 typescript / tsx / javascript / jsx / java（packages/tree-sitter/src/rust-engine.ts:25），仅 Rust 走 napi AsyncTask / rayon；packages/tree-sitter/src/schema-v5.ts:576-721 的 tryIncrementalWrite 用 DatabaseSync 同步读全表并事务写入。t1 I-2：packages/tree-sitter/src/workspace-index.ts:180-184 每次 indexWorkspace 无条件 resolveWorkspaceEdges(all files)；packages/tree-sitter/src/resolve.ts:891-940,441-777 每次重建全部文件节点、contains 边与各索引；packages/tree-sitter/src/workspace-index.ts:121 每次读整份 JSON 缓存，:133-136 每根前缀 filter；packages/tree-sitter/src/schema-v5.ts:601-620 全图序列读入 JS、:605-607 建全节点 Map、:524-540 edge 从 id=1 起逐行比较，前缀首次变化后其后全部 DELETE+INSERT，test_nodes / test_files / file_issues / config_* 整表重插；watcher 每次保存也都走完整 indexWorkspace（packages/tree-sitter/src/workspace-manager.ts:360-369）。t1 I-4b：重建忽略 watcher 传入的 paths，单文件保存触发全图。

**修复建议（分阶段）**：
1. 先完成 R18 的分段基准与不变量测试，确认 resolve、写库、JS 抽提、Rust 中谁是主因。
2. 低成本先做 R11 的 maxWait / indexed_at / 缓存容错，再评估 worker_threads：把 extract / resolve 或至少 SQLite 写入移出主线程，主线程只编排与轻量合并；处理结构化克隆大数组成本、worker 内 native addon、锁与取消语义。
3. 对 edges 采用按源文件分桶 / 稳定 id 或增量 diff，避免全局自增序列尾替换；研究依赖级 resolve 缓存（用 name→count 版本化做失效判定，保持“宁缺勿错”）——缓存失效错误会产出错误边，风险高，必须用“边集合与全量 resolve 逐字节相等”的不变量测试兜底。
4. 路径级增量另立开关 / 实验，受全局唯一名规则约束，不与小版本快赢捆绑发布。
5. 中长期再评估把 Rust 覆盖扩到 Python / Go / C / C++ 等主流语法（需对齐 parity fixtures，extract.ts 仍是唯一 spec）。

**风险 / 依赖**：高成本高风险，收益幅度（t1 称大仓可达数秒到数十秒，但未实测）与写放大比例待 R18 基准确认；worker 化涉及取消 / 锁 / 原生模块，与 R17、R15、R26 有设计交叉；不要在无基准时直接投入 XL 改造。

## 5. P2 — 后续 / 条件触发（12 项，R29–R40）

> P2 沿用 t5 的“成本·风险”第二列（S / M 为风险）；除特别注明外均为静态源码证据（等级 B），收益或运行时行为常为 C 级待验证。P2 默认进入批次 D，按条件触发。

### R29 · P2 · 性能优化｜内存峰值≈全工作区源码总量×数份保留（待 profile）

> **处置状态**：**部分实施（热路径快赢，非流式重构）**：`extract.ts` 按节点/规则类型预建索引，减少 `namedChildren` filter、空数组和 fallback 包装分配，非 ECMAScript 类型参数改为按需扫描；walk 复用并共享 Java pending 文本与辅助源。输出逐字节等价由既有严格匹配和原生 Rust parity 验证，另有 3 个回归测试。仅基于 1,000 文件夹具记录方向性收益（强制 JS 冷启动 p50 约 −9.5%、峰值堆约 −4.4% 等），未做批读取→抽取→释放的流式流水线、辅助源限流重构，也没有更大规模或跨平台结论。证据见 §6.5。

**成本 / 风险**：L / M。**证据等级**：B（机制确认；幅度待测，t1 I-6 / I-12）。

**证据**：packages/tree-sitter/src/walk.ts:713-790 先把全部 prepareCandidate 结果（PendingFile 含 text）收集在数组中才 extractPending；:365-426 未命中缓存时整文件读入；:543-635 Rust 输入再复制构造输入数组；:250-290 辅助源（.java/.xml/.sql）全文保留；packages/tree-sitter/src/workspace-index.ts:203-217；packages/tree-sitter/src/walk-defaults.ts:38-44（maxFiles 50000、maxFileBytes 2MB）。extract.ts 热路径：packages/tree-sitter/src/extract.ts:1212-1247 每节点线性遍历规则，:139-141 namedChildren filter 分配，:2564 多次 childForFieldName，:2158-2170 空数组分配。

**修复建议**：先做 heap / CPU profile，再按批读取→抽取→释放的流式流水线、辅助源限流；按 node.type 预建 Map<type, rules[]>、减少分配（输出需与 fixtures / Rust parity 逐字节一致）。

**风险 / 依赖**：t1 标 I-6 机制确认、幅度待测，I-12 为假设，未剖析不投入。

### R30 · P2 · 性能优化｜查询最坏情况：trace 保存所有最短层边、search trigram 限制与回退

> **处置状态**：**部分实施（明确的预算/计数快赢，未改搜索召回阈值）**：`walkTrace` 对候选边物化施加行预算，每块最多读取剩余 allowance 加一行并按 `e.id` 排序，只合并全局最早前缀，不再物化稠密 frontier；预算计新节点与候选边行，覆盖平行边、重访和同层到达。已确定的最短路仍返回，但可标为遍历下界：SQLite 结果可选 `pathsTotal`/`pathsTruncated`（空或 ambiguous 也包含），工具映射为 `paths_total`/`paths_truncated`，旧纯数组结果视为完整，`total = 0` 不报截断。

`search` 先取 `limit + 1` 行；没有额外行时直接从返回行推导总数并跳过原 `COUNT`，只有探测到更多行时才运行原计数，过滤、LIKE/FTS/trigram 候选复核、排序与范围不变。30k 节点合成基线上宽搜索页面约 45.32 ms 加计数 18.12 ms（合计 60.69 ms）；单窗 count 方案反而约 128.77 ms，已拒绝。未改 schema、trigram 2,048 候选阈值或依赖，也未新增非 ASCII/Unicode 折叠；不构成任意大图性能保证。

**成本 / 风险**：M / M。**证据等级**：B（静态源码 + t2 内存 EXPLAIN；最坏情况幅度待基准）。

**证据**：packages/sqlite/src/traverse.ts:265-295 的 walkTrace 把每条到达最短距离的边加入 arrivals，无路径 / 边预算；:305-333 的 enumeratePaths 才受 maxPaths 约束；:172-208 neighbours 每 chunk ORDER BY e.id 产生 TEMP B-TREE。packages/sqlite/src/queries.ts:313-378 的 search 仅 ASCII、length>=3、有 nodes_trigram 且候选 <=2048 才加速（尤其 :335-351）；packages/sqlite/src/legacy-v4.ts:83-160 无 trigram 投影，legacy 永远回退；packages/sqlite/src/queries.ts:372-374 满页时重跑完整 count。

**修复建议**：trace 加边 / 候选预算、截断明确返回、按预算早停并补 dense-graph 测试；search 按真实数据建基准，评估非 ASCII / 规范化 FTS 但必须与 LIKE lower 等价（SQLite lower 仅 ASCII），宽泛查询结合 kind / root，评估 total+页合一。

**风险 / 依赖**：结果集 / truncated 语义变化需确定性规则；Unicode 折叠扩展前必须有等价测试。

### R31 · P2 · 体验优化 / 缺陷修复｜schema 与参数契约

> **处置状态**：**已实施（契约内可用部分，未做破坏性命名统一）**：六个数字参数 `line`/`column`/`limit`/`depth`/`max_source_files`/`max_source_chars` 的 schema 改为 `integer` 并带默认值与上下限说明，另有 `CODEGRAPH_NUMERIC_ARGUMENTS` 机器可读元数据；宿主工具 DSL 不支持 `minimum`/`maximum`，边界由运行时 `bounded()`/`requireInteger` 强制执行并在描述中披露。仅当调用方显式传入、该操作确实消费且值被夹取时才回显 `limit_applied`/`depth_applied`，默认值或未消费参数不回显；20 个查询的输出字段保持兼容。所有操作现在拒绝未知顶层参数并列出可接受参数，`config` 保留其专项校验与正整数 `limit`。`project_path` 的描述明确它是独立的显式单根目标，不改变或替换会话目标、可与多根会话共存、不需要预先存在索引，且与 `root` 互斥（支持“选择目标无需先建索引”）。未将 `root_id`/`rootId` 混用重命名为 breaking change，只补文档说明。

**成本 / 风险**：S–M / S。**证据等级**：B（静态源码定位）。

**证据**：packages/tool/src/schema.ts:49-52 的 ROOT_STAMP 用 snake_case root_id / root_label，而 :69-95 的 scope.roots[] 用 camelCase rootId / label，同一 JSON 混用；:1061-1088 的 line / column / limit / depth / max_source_files / max_source_chars 为 number 而非 integer，无 minimum / maximum；packages/tool/src/index.ts:541-546 的 bounded() 静默截断（limit:0→1、超大值→上限）且不回显生效值；只有 config 拒绝未知参数（packages/tool/src/index.ts:1538-1545），其他操作对拼错参数沉默，schema 无 additionalProperties:false；packages/tool/src/schema.ts:1091-1094 的 project_path 描述未说明独立单根目标、不改变会话目标、可与多根会话共存、无需预建索引，互斥只写在 root 描述。

**修复建议**：整数参数加 integer / min / max / default，夹取后回显 limit_applied / depth_applied 或严格报错；统一拒绝未知参数并列出可接受名；补 project_path 语义；root_id vs rootId 先文档化，统一命名属 breaking change（L）另议。

**风险 / 依赖**：改动错误返回会破坏依赖“静默忽略”的旧调用，需版本说明与快照更新；与 R07 的文案回归联动。

### R32 · P2 · 体验优化｜渲染信噪比

> **处置状态**：**已实施**：单根 `scope` 改为紧凑一行并保留 graph、coverage、partial、legacy、`legacyAvailable` 等信号；多根使用正确复数并列出各根。`explore`/`context` 的截断说明区分输出预算、单文件长度截断、源不可读或未展开，并给出真实可用的恢复参数（例如收窄范围、调大源预算或 `full: true` 的有限上限）。`trace` 渲染区分输出裁剪、遍历预算导致的下界与旧结果未知原因，`paths_total = 0` 不声称截断，同时保留已找到路径。相关金样/契约测试已同步。

**成本 / 风险**：S–M / S。**证据等级**：B（静态源码定位）。

**证据**：packages/tool/src/render.ts:1230-1256 的 scopeLines 对任何 scope.kind==='graph' 输出 Workspace graph g-<32位hash> (1 roots, 1 indexed) 并加绝对路径根行，单根统一图首屏也是哈希加病句，而 :1230-1234 注释称仅多根 / legacy；packages/tool/src/render.ts:1132 的 explore 与 :1167 的 context 只打印 (source truncated)，不区分输出预算、单文件长度或源缺失，也不提示 full:true / 调大 max_source_chars。

**修复建议**：单根用紧凑一行（保留 partial coverage 等信号）、修正复数并更新注释 / 金样；截断复用 exploredBlock / siteContext 的原因说明。

**风险 / 依赖**：需更新金样测试。

### R33 · P2 · 体验优化｜错误可操作性与 /codegraph 一致性

> **处置状态**：**已实施（命令内提示与状态一致；不含后台任务）**：歧义根标签、未知根、工作区超出根数上限仍保留原 `CodegraphError.code`，消息给出候选 `rootId`/标签/路径、有效 roots、`maxWorkspaceRoots`/`rootCount` 或缺失根及下一步（使用有效根或改用 `project_path`）；结构化 details 附在 `CodegraphError` 实例上，宿主只透传 message/code 时也可操作。`/codegraph` 将 14 个已知错误码映射为带候选/上限/下一步的中文说明并保留 code，未知 code 与普通 Error 原样呈现。命令 `status` 展示真实 `languages`、stale（区分 0 与未知）、watch 与 last-error；`index` 显示真实 ISO 开始时间和实测耗时，并兼容旧的最小 mock。

**成本 / 风险**：S–M / S。**证据等级**：B（静态源码定位）。

**证据**：packages/tool/src/index.ts:354-368 的 root label ambiguous / unknown 不列候选 rootId / label 或有效根；:398-400 的 TOO_LARGE 不给 maxWorkspaceRoots 与建议，:375-402 其他错误同样缺 details；packages/tool/src/command.ts:242-265 的目标解析失败（含 TOO_LARGE）统一落入“这个命令需要会话工作区”，异常直接 String(error)（:263、:297）；:284-313 的 /codegraph status 不显示 staleFileCount、watcher 降级、languages，而 status 工具 / 弹窗有；:335-352 的 /codegraph index 同步 await index，大仓阻塞聊天输入且无进度 / 取消（:328-329 注明无 job_output）。

**修复建议**：错误 details 带 candidates / roots / 上限与下一步（改用 rootId 或 project_path 单根查询）；command 按 CodegraphError.code 映射为具体中文建议；status 补齐 stale / watch / languages；重建至少显示开始 / 耗时，或改后台任务可查进度 / 取消。

**风险 / 依赖**：命令输出 / 错误文本快照会变。

### R34 · P2 · 体验优化｜面板刷新与重建体验

> **处置状态**：**部分实施（共享状态、自动刷新与文案已做；后台进度/取消未做）**：胶囊与看板共用 `derivePanelState()`，区分 `notBuilt`（无失败，muted）、`failure`（danger，含 R01 旧本地化错误 messageKey）、`unavailable`（muted）与 `building`（muted）。胶囊重建动作中文「重建索引」、英文 “Rebuild index”，看板状态读取保留「刷新状态」/“Refresh status”。两个入口仅在页面可见时每 30 秒轻量轮询；`visibilitychange`/`focus` 触发受 5 秒最小间隔节流，隐藏时清计时器且不请求，卸载清理。只有成功读取才更新 `asOf` 并显示「数据截至 HH:mm」/“Data as of HH:mm”；首次读取失败不显示该行，成功后轮询失败保留上次成功的 `asOf`，恢复成功后才推进。`lastLoadRef` 仍记录每次完成读取（包括失败）用于 5 秒节流，但失败请求时间不会写入显示；胶囊与看板均有首次失败、成功后失败轮询与恢复成功的真实 DOM 回归断言。同步重建只显示真实的客户端等待秒数，并明确不代表宿主构建进度。

服务端 `POST /reindex` 仍是同步 `await index` 配合 `activeReindexes` 防重入（冲突 409 `panel.reindexBusy`，另有 400/500），没有 202、`jobId`、状态轮询或取消路由；宿主也没有被确认的公开按 job id 查询/取消契约，因此未实现后台进度或取消，未改 `panel.ts`，未伪造阶段百分比。

**成本 / 风险**：M–L / M。**证据等级**：B（静态源码定位；宿主 job / 路由契约待确认）。

**证据**：packages/panel/lib/client.js:1382-1391 的看板 useEffect 只依赖 [sessionKey]，无轮询 / visibilitychange / focus 重读；胶囊 :958-964、:987-989 仅在 key 变化或打开弹窗时读，后台建图 / watcher / 降级 / stale 不自动反映；建议可见时轻量轮询或订阅并显示“截至 HH:mm”。packages/tool/src/panel.ts:508-549 的 /reindex 同步 await index；客户端 packages/panel/lib/client.js:992-1040、:1401-1447 仅 busy，无进度 / 阶段 / 耗时 / 取消 / 超时重连，建议 202+jobId 或流式进度；:87、:167、:192 的“刷新索引”与“刷新状态”仅一字之差，建议重建改“重建索引”；:1042-1078 与 :1460-1485 的状态派生不一致（胶囊 notBuilt+failure→failed，看板 notBuilt 忽略 failure；phase==='error' 一律显示建图失败），建议抽共享 derivePanelState() 并区分建图失败 / 状态不可用。

**修复建议**：见上（自动刷新节流、进度 / 取消、文案与状态派生统一）。

**风险 / 依赖**：需宿主 job API / 路由契约与客户端测试；自动刷新注意开销与节流。

### R35 · P2 · 体验优化｜无障碍

> **处置状态**：**已实施（自动化契约；未记录真实读屏软件人工验收）**：弹窗设置 `aria-modal="true"`，打开时焦点进入首个可用操作，否则进入 dialog；Tab/Shift+Tab 在弹窗内圈闭，Escape 或外部 pointerdown 关闭，关闭/卸载时把焦点还给触发按钮并清理监听。通知使用 `role="status"`、`aria-live="polite"`、`aria-atomic`，错误使用 `role="alert"`，重建/刷新执行期间按钮禁用并设置 `aria-busy="true"`。

**成本 / 风险**：S / S。**证据等级**：B（静态源码定位；需人工可访问性验收）。

**证据**：packages/panel/lib/client.js:1213-1215 弹窗只有 role="dialog" 与 aria-label，无 aria-modal="true"、打开焦点移入 / 关闭归还、Tab 圈闭（:966-985 支持 Escape / 遮罩关闭，但构建中也可关）；触发器已有 aria-haspopup / expanded / controls（:1263-1265）；全文件无 aria-live / role="alert" / aria-busy，重读结果、dashboard.updated、操作错误、构建中状态、活动列表（:1594-1661 普通 div）屏幕阅读器不播报。

**修复建议**：补 aria-modal、焦点管理 / 圈闭或改用宿主 Dialog；通知 role="status" / aria-live="polite"，错误 role="alert"，刷新 / 重建按钮 aria-busy；手动键盘 / 读屏验收。

**风险 / 依赖**：需可访问性验收。

### R36 · P2 · 体验优化 / 缺陷修复｜活动记录：定位主体缺行号、parseActivity 缺省计为 0

> **处置状态**：**已实施（保持历史文件兼容）**：`symbol_at` 的活动主体记录为 `file:line`（忽略列号，活动定位不区分列），`outline` 主体带 `path`；`callTitle`/`queryActivitySubject` 共用 `querySubject()`，显示主体折叠空白、超过 120 字符加省略号，只影响展示/活动 subject，不截断索引参数或结果。活动 schema 未改，历史持久化文件仍兼容。`parseActivity` 仍要求有限 `totalCalls`，否则整段视为不可用；`queryCalls`/`indexCalls`/`failedCalls`/`inFlightCalls` 缺失或非有限时保留 `null`，界面显示「—」而非 0；只有 `totalCalls` 的部分旧记录仍可显示已确认的计数。

**成本 / 风险**：S / S。**证据等级**：B（静态源码定位）。

**证据**：packages/tool/src/index.ts:741-759 的 callTitle / queryActivitySubject 对 outline / symbol_at 主体取文件 path，symbol_at 不带头号，同文件多次定位无法区分；changed / review 只显示路径；建议 symbol_at 记录 file:line、outline 带 path 并明确截断语义。packages/panel/lib/client.js:817-852 的 parseActivity 仅 totalCalls 必需，queryCalls / indexCalls / failedCalls / inFlightCalls 缺失默认 0，旧宿主 / 部分字段会把“未知”显示为 0 次；建议缺失为 null 并渲染“—”/ 不显示。

**修复建议**：见上，并保留历史持久化 activity 文件兼容性。

**风险 / 依赖**：历史持久化 activity 文件兼容性需保留。

### R37 · P2 · 体验优化｜提示词与文案小疵（config 列表见 R20）

> **处置状态**：**部分实施**：`CODEGRAPH_PROMPT_TEXT` 从约 4,952 字符精简到约 2,711 字符（预算 4,500），保留工具路由、unresolved/grep/read 安全回退、索引不是查询、freshness、输出预算与 `full: true` 的有限上限、review/explain 契约，逐参数细节留给 schema；仅完成长度、操作清单与契约确定性测试，未测在线模型提示效果。`status-hint` 修正为 `Reason code:`；有可读的真实 `last-error.json` 时，状态提示增加有界单行失败摘要（空白归一化，约 200 字符截断、带重试建议及完整记录路径），无记录或坏记录不增加噪声。普通 `render` 的 `failureLine` 未改成头尾双片段或指向 status 全文，仍只保留消息开头片段，保留原审计建议作为后续改进项。

**成本 / 风险**：S–M / S。**证据等级**：B（静态源码定位）。

**证据**：packages/tool/src/index.ts:102 的 CODEGRAPH_PROMPT_TEXT 单行数千字符，与工具描述（约 :636）、schema 参数描述（packages/tool/src/schema.ts:1025-1099）和结构提示多处重复，每请求随 system prompt 重复付费；建议按“何时用哪个操作”的路由表精简，把参数细节留给 schema，并加预算清单一致性测试。packages/tool/src/status-hint.ts:264-273 的 watchStateHintAt 输出 “Reasons code: <code>.” 语法错误，应为 “Reason code: …” 或 “Reason: … (code)”。packages/tool/src/render.ts:194-199 的 failureLine 把失败消息截到 200 字符后直接接 “Run codegraph_index to retry.”，尾部根因丢失且无 status / 日志指引；建议保留前后片段并提示用 status 的 last_failure 取全文。

**修复建议**：见上；提示词精简需做提示效果回归。

**风险 / 依赖**：提示词精简需做提示效果回归。

### R38 · P2 · 工程改进｜Rust parity 维护与工具链 / 依赖矩阵

> **处置状态**：**部分实施（锁定/检查已做；完整矩阵与集中 manifest 未做）**：`gen-expected.mjs` 新增只读 `--check`，逐字节比较 17 个 fixture 期望与 5 种原生语言规则期望，陈旧或缺失以 exit 1 失败且不写文件；CI native 在测试前调用。CI 与 publish 固定 Rust 1.100.1（native 工具链含 rustfmt/clippy）、`@napi-rs/cli` 3.13.0、`Swatinem/rust-cache@v2.8.2`，新增 `cargo fmt --check` 与 `clippy --all-targets -- -D warnings`；`crates/indexer-rust/README.md` 记录工具链、缓存、只读检查与 MSRV。Rust 侧完成行为保持型 lint 与 8 个文件的 rustfmt，不改 Cargo 依赖或锁文件。

已验证本地 `cargo test`（8 个单测 + 2 个 fixture）、`check-addon` 六项、`CODEGRAPH_REQUIRE_NATIVE=1` parity 24/24、精确 3.13.0 的 release 构建、actionlint、`check:versions`、typecheck 与 diff 检查。未在远程跑 CI/publish；未集中 fixture/语言 manifest，未完成 DSH 版本全矩阵、ADX Java 性能 harness 或大规模去重；mac/Rosetta/Linux 实机与干净远端 `npx` 路径仍待验证。独立 `bench.yml` 仍是浮动 Rust stable 与未锁版本的 napi，不属于本次固定发布工具链。

**成本 / 风险**：S–M / S。**证据等级**：B（静态源码 / 配置定位）。

**证据**：crates/indexer-rust/tests/fixtures.rs 比较 17 个 fixture 的 *.expected.json，期望由 crates/indexer-rust/tools/gen-expected.mjs 生成；extract.ts 一改需手工重生成，忘记则失败在 Rust job；packages/tree-sitter/tests/rust-parity.spec.ts 643 行且硬编码 fixture / STRICT_FILES；crates/indexer-rust/tools/parity-adx.mjs 的 SUPPORTED 仅 TS / TSX / JS / JSX，不含 Java；crates/indexer-rust/Cargo.toml 的 rust-version=1.82 且 crates/indexer-rust/Cargo.lock 已提交，但 .github/workflows/ci.yml 与 .github/workflows/publish.yml 用 dtolnay/rust-toolchain@stable 浮动、npx -p @napi-rs/cli 未锁版本、native job 无 cargo cache；engines / 依赖声明与验证不一致（见 R19）。

**修复建议**：generator 加 --check（CI 生成后 git diff 必须为空）；fixture / 语言清单集中为单一 manifest；Java 加入 ADX 性能 harness；锁定 Rust toolchain 与 @napi-rs/cli 版本、加 cargo cache；定义支持矩阵（Node 22/24 × Linux/Windows/macOS × DSH 0.4 rc 最低 / 最新）并至少覆盖主对角线；子包 engines 与根一致或明确由根强制；依赖更新分组并触发 grammar / parity 检查；CI 加 cargo fmt --check / clippy（固定 toolchain）。

**风险 / 依赖**：固定工具链需同步更新构建文档与发布脚本。

### R39 · P2 · 工程改进｜可观测性

> **处置状态**：**已实施（成功构建的诊断与日志；无趋势或阶段进度）**：成功写入的 `status.json` 增加可选块：`engineDiagnostics`（`nativeFiles`、`declinedFiles`、`fallbackFiles`、`fallbackReasons[{reason,count}]`）、`fileIssues`（`items[{rootId,path,reason,skipped}]` 最多 20 条，rootId ≤64、path ≤200、reason ≤64 字符，超长加省略号；另有 `total`、`truncated`）、`lastBuild`（`finishedAt`、`durationMs`、`stages{walkMs,extractMs,resolveMs,writeMs}`、`files`、`nodes`、`reusedFiles`、`nativeFiles`、`declinedFiles`）。工具投影为 `engine_diagnostics`、`file_issues`、`last_build`，`render` 展示前 8 条问题并标注余量；缺失或损坏的块不补 0，失败/取消不写成功状态。面板 `/state` 透传这些字段，但没有新增诊断 UI 卡片；不引入新的持久化文件。

日志优先使用公开 `ctx.logger` 的结构化事件，不可用时退回 console/字符串且不重复记录，不输出源码片段。查询延迟分位、缓存命中率、降级原因趋势和后台索引任务阶段进度仍未实现。

**成本 / 风险**：M / M。**证据等级**：B（静态源码定位；部分为文档与实现差距观察）。

**证据**：已有 status.json（engine / fallback / languages / file_issues）、last-error.json、watch-state.json、manifest.json、panel /state、activity（最多 30 条、64KiB）；相关实现分布于 packages/service/src/status.ts（status 结构）、packages/tree-sitter/src/workspace-manager.ts（last-error / watch-state）、packages/tool/src/panel.ts（/state）、packages/tool/src/activity.ts 与 packages/tool/src/activity-store.ts（活动记录）。缺口：status 只给 file_issue_count 与引擎聚合，无法知道哪 11 个文件 parse_error / 为何 declined；无 walk / extract / resolve / write 各阶段耗时（bench 独立、不进状态）；无查询延迟分位 / 缓存命中率 / 降级原因趋势；auto-index 失败文档称 console.error+last-error，未见结构化 logger / 诊断导出；codegraph_index 后台 job 无阶段进度。

**修复建议**：保持默认输出预算下，status 增可选 fileIssues / engineDiagnostics（路径+原因+是否 fallback）、lastBuild 阶段耗时与 reused / native / declined 计数；manifest 或侧车写最近一次 build 统计供 panel 显示；统一宿主 logger 输出带 scope 的结构化日志（不可用保留 console）；不堆更多持久化。

**风险 / 依赖**：注意状态文件大小与隐私（不输出源码片段）。

### R40 · P2 · 工程改进｜测试与 CI 收尾

> **处置状态**：**部分实施（夹具模板与 CI 报告已做；未分片/拆大文件）**：SQLite fixture 对每个 seed 先在内存构建 legacy-v4 数据库，再以 `VACUUM INTO` 固化为只读字节模板（LRU 上限 32）；每个用例仍复制到全新独立临时目录并得到完整独立数据库文件，文本源文件和变更型 `writeGraphAt` 也由模板保留独立副本。`store.spec` 增加显式隔离回归，Windows 临时目录清理使用有界重试；不改变业务源码、断言意图或覆盖率阈值。

Vitest `slowTestThreshold = 500` 仅用于报告；CI `test` 作业保留单次完整 Vitest，不拆片也不按包并行，显式输出 default + json reporter，coverage 为 text/html/clover/json/json-summary 且 `reportOnFailure`。`Test` 步骤 id 为 `test`，Summary 始终（非 skipped）生成紧凑的耗时/慢测试/每包覆盖率 Markdown 与 JSON，上传 `test-timing-report`（仅 md/json）和 `coverage-report`（`coverage/`），保留 14 天、缺失仅警告；不复制 `failureMessages`、`coverageMap` 或 `sourcesContent`。冻结的 perFile 阈值需要单次完整 v8 映射，分片会漏跨文件覆盖且需额外合并，因此不采用。

本地观测 `store.spec` wall time 从约 44–47 s 降到约 5.3–5.9 s，仅是本机样本，不作为通用承诺；未触发远程 Actions。原建议中的大 spec 拆分、替换 mock、`v8 ignore` 规范与按包并行/分片仍未做。

**成本 / 风险**：M / M。**证据等级**：B（t4 实测数据与静态文件盘点；本次未重跑）。

**证据**：t4 P1-4：sqlite 20 files / 224 passed + 2 skipped、wall 60.1s、累计 test time 215.86s，packages/sqlite/tests/store.spec.ts 单文件 14.36s，逐用例 project(seed) 新建临时目录并 writeGraphAt（慢例 424–765ms，版本校验 / 连接池 LRU / Windows reopen / impact / tests）；tree-sitter 单 worker 32.36s wall（tests 18.63s）；tool 9.72s / 567 passed；service 0.6s / 81；panel 2.2s / 45。t4 P2-3：112 spec，20 个 coverage-*.spec.ts；大文件如 packages/tool/tests/tool-codegraph.spec.ts 5801 行、packages/tree-sitter/tests/extract.spec.ts 2735、packages/sqlite/tests/store.spec.ts 1504、packages/panel/tests/client.spec.ts 1300、packages/tree-sitter/tests/mybatis-multidb.spec.ts 1215；9 文件 10 处 vi.mock（sqlite 3、tool 1、tree-sitter 6）；95 处 /* v8 ignore */ 集中于 packages/tree-sitter/src/extract.ts 不可达 AST / 防御分支。

**修复建议**：只读查询用一次构建的模板 DB 复制（或每文件只建一次的只读 fixture，变更型独立），开启 --slowTestThreshold 审查，CI 按包并行 / 分片并上传各包时长与 coverage artifacts；大文件按契约 / 域拆分、新增 mock 前先评估真实 Context / 临时 fs 集成测试、为 v8 ignore 建说明规范并周期抽查（不机械清零）。

**风险 / 依赖**：fixture 复用需保证测试隔离，避免共享可变状态导致偶发失败。

## 6. 实施批次与验证限制

### 6.1 建议实施批次（沿用 t5 §6）

| 批次 | 时间盒 | 包含项 | 目标与说明 |
| --- | --- | --- | --- |
| A | 1 周内，P0，全部 S–M | R01、R02、R03、R04、R07、R06、R05 | 面板回退与错误码；watcher 失败传播；统计口径两处；max_depth 文案；coverage 脚本恢复（同时记录真实基线）；R05 三处机械 parse_error（unique / using / NUL）先修，8 个 vi.mock 改造同批推进。 |
| B | 1–2 周，S 快赢 | R08、R09、R10、R11 索引器快赢 (a)(c)(d)(e)(f)(g) 与 R12 查询快赢、R13、R14、R20、R21 | 提示国际化；陈旧产物 / 打包 smoke / check:grammars；overview 契约；索引器与查询快赢；中文同义词；文档同步；输出预算与 brief 保真。 |
| C | 2–4 周，需设计 / 基准 | R18 基准先行；R15 连接池（含 Windows 并发）；R16 Rust 批次保留；R17 取消；R19 CI 矩阵；R22、R23 查询聚合重写；R24、R25 测试类型与死代码；R26 worker 生命周期；R27 参数转发；R28 仅依据 R18 结果启动 worker / 增量 resolve 的试验 | 先测量再重写；跨平台与并发设计先行；R28 不在无基准时直接投入 XL 改造。 |
| D | 按条件触发 | R29–R40 | 其中 R29 / R30 依赖 profile / 真实数据；R34、R38、R39、R40 作为持续工程债排期；R34 依赖宿主 job API / 路由契约；R38 依赖工具链锁定与文档同步。 |

**执行状态（截至本次状态同步）**：A（R01–R07）已修复并独立复验；B（R08–R14、R20、R21）已完成；C 的 R15–R17、R22–R27 已实施，R18 仅交付测量工具/护栏与 Windows 单机基线、R19 仅新增工作流且未远程运行、R28 仅形成决策记录且未实施架构优化；D（R29–R40）已按条件处置：R31–R33、R35–R37、R39 的契约内目标已实施，R29、R30、R34、R37、R38、R40 为部分实施，R28 的 XL 架构改造仍未实施。逐项边界见 §2.3、各 R 条目下的处置状态、§6.4（批次 C 历史记录）与 §6.5（批次 D 最终口径）。

### 6.2 依赖、冲突与编辑备注

> **历史说明**：以下依赖、冲突与编辑备注是审计时对实施顺序的分析，保留作为决策背景；并非当前仍未解决的事项清单。实际处置：R03/R04 的计数与 brief 已按同一契约修复并覆盖；R04/R10 接口整理、R09 清理、R15/R26 drain 与生命周期、R16/R17 原生批次/取消、R18 基准护栏、R10 overview 排序与 R31 未知顶层参数拒绝均已有对应实施记录（见 §2.3 与 §6.4）。R28 的条件门槛与 R38 的未闭合事项仍以当前源码/CI 为准；批次 D 已进一步处理 R29–R40（R38 的 CI/publish 固定工具链与只读生成检查已落地，独立 bench.yml 仍浮动；R31 的统一拒绝在所有操作生效，详见 §2.3、各条处置状态与 §6.5）。

**跨项依赖与联动**：
- **R03 ↔ R04（同一症状链的两层，不可合并）**：R03 修 SQL 源头的全量计数，R04 修 review-brief 展示层不重算；任何一层单独修复都会被另一层打回。两处必须用同一组“limit 小于 total / brief 触发”的契约测试联合验收；packages/service/src/types.ts:625-628、655、683 的注释需先统一定义。
- **R04 ↔ R10（overview scope）**：同属返回结构契约整理，若同批修改需统一 JSON schema 版本与兼容说明；当前 packages/tool/src/index.ts:1483 优先读 workspaceScope 的兼容代码在依赖清理前不能删除。
- **R09 → R28**：R28 的证据与方案假设当前没有 graph worker，旧 packages/tree-sitter/lib/graph-worker.* 与 packages/tree-sitter/src/index.ts:97 的常量必须在 worker 化前清理，否则文档 / 产物继续误导；R09 是 R28 的前置清理项。
- **R15 ↔ R26**：连接池复用与 worker / 读门生命周期必须统一设计。Windows 上写者原子替换可能被打开的连接句柄阻塞（packages/sqlite/tests/store.spec.ts:144 专测 forget 后才能替换），不能为复用简单删除 close+forget；需 drain / 失效协议、文件身份变化重开与并发读回归。R15 的收益验证也需 R19 在 win32 runner 上真正执行这些用例。
- **R16 ↔ R17 ↔ R38**：Rust 批次保留、取消检查与 parity 生成器相互影响；Rust 改动需重建 addon、重生成 / 校验 fixtures；R38 的 generator --check 与锁定工具链应随 Rust 批改动一起做，避免“忘记重生成”掩盖回归。
- **R18 先行**：R18 是所有性能投入的前置测量（R28、R15、R22、R23、R29、R30）。R18 的墙钟噪声不应直接作为普通单测硬门禁；用结构性硬约束（缓存命中数、健康 addon 下 fallback=0、查询计划 / 扫描行数上限、输出预算）加相对基线阈值（如退化 >20% 报警）。
- **R10 需产品决策**：v5 模块排序是“按 root 分组再 symbols desc / module asc”还是“全局 symbols desc”不能由实现单方面认定；现有 packages/sqlite/tests/workspace-relations.spec.ts:229-233 锁定 root 顺序。先定契约，再同步 packages/service/src/types.ts:1159、v4 / v5 实现与测试，并核对面板 / 消费者是否依赖字母序。
- **R13**：中文同义词扩充可能放大检索噪声，须用 context / explore 命中回归约束；新增内置词至少有一个非停用候选的测试。
- **R31**：统一未知参数拒绝会改变错误行为，依赖“静默忽略”的旧调用会受影响；需版本说明与快照更新。R07 的 max_depth 回归在 R31 合入后应从“文案修复”升级为“明确校验错误并提示 depth”。

**编辑备注（t5 批次未明确点名之处，仅供排期参考，不改变优先级）**：
- t5 批次 B 对 R11 只列了 (a)(c)(d)(e)(f)(g)，没有点名 (b)（packages/tree-sitter/src/walk.ts 超 maxFiles 早停、辅助源三遍遍历合并、仅根 .gitignore）。建议把其中低风险的“超限早停 + 辅助源合并进同一次遍历”随 R11 其余快赢放 B；其中“嵌套 .gitignore 分层加载”会改变索引范围，应放 C 或独立开关发布并附说明，且不得悄悄改变索引范围。
- R12(b)（packages/tree-sitter/src/schema-v5.ts:176-192 增加含 root_id 的复合索引）在 t5 中归入批次 B 的“R12 查询快赢”，但涉及 schema 版本、旧图兼容与重建；建议在 B 末或 C 初以“计划验证 + 兼容 / 回退测试齐全”为门禁推进。若团队决定留在 B，必须补 schema 版本与 legacy / 旧统一图回退测试。
- 以上两条不改变 t5 的批次主干，只补充“未点名子项的落点”；如需调整请由 captain 在实施任务中确认。

### 6.3 验证限制（不得据此下错误结论）

> 以下 1–8 保留初稿（t6）审计阶段的限制，是当时证据的适用范围，不是对实施后状态的断言；批次 C 的历史验证见 §6.4，批次 D 的最终验证与剩余边界见 §6.5。

1. **t2 的测试限制**：因 pnpm store operation lock EPERM、Vite spawn EPERM 未能运行 Vitest，未得到任何测试通过 / 失败结论；t2 的结论只基于源码与 node:sqlite 内存库 EXPLAIN，不是生产耗时。
2. **t4 的官方命令限制**：官方 pnpm test / test:coverage 在沙箱失败（AppData pnpm store lock os error 5；Vite Windows spawn EPERM），改用临时等价配置；bundle 3 failed / 27 failed 与 tree-sitter 3 failed 均发生在 spawnSync EPERM 的 release gate / parity-harness / worktree 用例；tree-sitter 默认 threads 偶发 0xC0000005；这些是沙箱 / 线程限制，不能断言仓库缺陷。可确认的通过项：tsc -b exit 0；cargo test --locked --offline 7 passed（5 unit + 2 fixture）；panel 45、service 81、sqlite 224 passed / 2 skipped、tool 567 passed / 1 skipped、tree-sitter 单 worker 994 passed / 3 env failed / 2 skipped。
3. **覆盖率数值的口径**：service / sqlite 的覆盖率来自 t4 临时配置且缺 tool / tree-sitter，不能断言官方 CI 当前失败 / 通过；R06 的静态配置事实不依赖这些数值。修复覆盖率门禁后，必须先测真实全仓基线再定阈值。
4. **t1 / t3 的静态性质**：两者未运行基准、未改文件；t3 为只读静态审计，未启动宿主，R01 的 F1 触发条件未在真实 DSH 或旧宿主上运行时复现，按“高概率静态确认”列 P0，仍需集成 / 契约测试验证。
5. **parse_error 计数**：11 个 parse_error 来自 t4 对当前仓库的 codegraph status 观测；t5 仅复核部分源码位置，未重跑 status；t6 本次仅做源码读取 / 检索，也未重跑索引。该计数在执行 R05 前后应重新用 status 验证 11→0。
6. **本报告 t6 的限制**：只新增 docs/optimization-report.md，未修改源码 / 配置 / .agent-teams / .idea，未运行 Vitest、Rust 测试、索引器或基准；验收要点中列出的命令需在开发机或 CI（pnpm / vitest 正常可用）执行。P0 的运行时场景（R01 面板、R02 watcher 事件流）需宿主 / 集成回归，不能仅凭静态抽查视为已修复。
7. **基准与原生环境**：t1 的 I-2、I-5、I-6、I-12 标“机制确认 / 假设，幅度待测”；当前 checkout 只有 crates/indexer-rust/artifacts 下的 win32-x64、0.8.0 时期 addon，packages/tree-sitter/artifacts 不存在，当前原生加速未复测；本机 Node v24.23.0（t4 实测）与 CI Node 22 不同。
8. **执行批次 A 时**：R05 的 8 个 vi.mock 改造需逐个跑对应 spec；R03 / R04 会改变快照，属于预期变化，应更新金样而不是回退语义；R01 新增错误码需同步服务端、客户端、README 与旧宿主兼容测试。

### 6.4 批次 C 的验证记录与当时的剩余边界

> 以下保留批次 C 文档同步时的验证记录。旧计数、浮动的 CI 工具链与“R29–R40 未实施”等表述是当时快照；批次 D 的最终口径与后续变化见 §6.5，不改写这些历史数据。

**自动化验证（批次 C 实施任务的报告口径；当时文档同步未重跑全量套件）**：
- R24 后 `pnpm run typecheck` 为 `tsc -b && tsc -p tsconfig.tests.json`，覆盖生产源码及全部 6 个包的 tests；新增 7 个覆盖率测试套件，sqlite 的 database/index/traverse/worker 阈值只上调不回退。全量 `pnpm test` / `test:coverage` 通过：2,148 passed / 5 skipped；2026-12-31 修复 R23 回归并补结构回归用例后复测整体覆盖率 93.56% statements、87.67% branches、96.98% functions、96.47% lines。
- 批次 B/C 的定向回归包括：工具提示/预算、`review`/`explain` 源码与 brief、SQLite 连接租约/drain/worker 健康/取消与微批查询、root gate 公平性、Rust 批次保留/取消与 parity、索引器取消/回滚、参数转发与严格校验。R23 的 config 少量定义读取按 200 键分批，覆盖 3,340 键超深夹具回归。
- R15–R27 已实施不等于所有性能假设均被量化：下列 R18 基线仅用于特定环境回归，不替代端到端、跨平台或大数据量收益证明。

**R23 性能回归修复的同机复核（2026-12-31，沿用 R18 基线口径）**：
- 复现：R23 首版下推重写通过语义回归并改善 SQL 统计，但在 `win32-x64`、Windows 10.0.19045、Node v24.23.0、Intel i5-8600（6 逻辑核）上，用同一 `structgraph-r18-multilingual-v1` 1,000 文件夹具和 21 个样本运行 `pnpm run bench`，`queries.overview.graph` p50 为 95.57 ms、p95 98.019 ms，相对保存基线 71.770 / 74.013 ms 退化约 33%，`bench` exit 2。仅让 SQL 语句数或 `estimatedScanRows` 降低不足以判定性能通过。
- 剖析定位：在该 1,000 文件夹具上直接调用 `runStoreQuery` 执行 `overview { includeTests: true, limit: 20 }`，由代理逐条记录 SQL 的 prepare/执行耗时并检查计划。预热后轮次总耗时由 268.17 ms 逐步收敛到约 98–100 ms；稳定段各段均值（含代理开销，仅用于相对定位）为 fileRows 2.47 ms、nodeRows 13.58 ms、edgeMetrics 24.52 ms、crossRows 61.64 ms、hubRows 44.83 ms。计划证据显示 nodeRows 对每个节点执行相关 `EXISTS (test_nodes)`，edgeMetrics 为测试目标与测试边两次扫描 `edges`，hubRows 为所有 scoped nodes 物化 incoming 与 outgoing 并建自动索引。修复集中在后三处：节点测试归属改一次 LEFT JOIN；测试边从很小的 `test_nodes` 集合经主键与 `edges(source, kind)` 索引驱动，并用一个聚合同时得到 test targets / test edges；hub 先按入度聚合排序取 Top-N，只为入选节点用源索引计算 outgoing，候选不足一页才回退双侧全量排序（保留零入度节点与既有排序）。crossRows 的 SQL 模块聚合与 legacy v4 函数未改。
- 修复与最终结果：保留 SQL 聚合与 root/test scope 语义，未改基线、bench 脚本、夹具、阈值或 schema。两次完整默认 `pnpm run bench` 的机器可读记录均 exit 0、`baseline.status=passed`、`regressions=[]`、`warnings=[]`：第一次 `overview.graph` p50 62.151 ms / p95 64.632 ms（相对保存基线 71.770 / 74.013 ms 为 −13.4% / −12.7%），第二次 p50 60.380 ms / p95 61.836 ms（−15.9% / −16.5%）；两次均低于目标上限 p50 86.124 ms / p95 88.816 ms。两次 `estimatedScanRows` 均为 9,016（基线 14,830，−39.2%），SQL 执行 15 条、唯一模板 12 条（基线 22 / 19）；第一次记录的同次其它 R23 操作：`config.keys` p50 11.043 ms（基线 29.731 ms），`mapping.tables` p50 7.406 ms（基线 81.877 ms）。这些是共享开发机上的实测，不外推到 10k/50k、其它平台或生产端到端。
- 语义与结构验证：`pnpm test` exit 0，132 个文件 passed、1 skipped，2,148 个用例 passed、5 skipped；`pnpm run test:coverage` exit 0，整体覆盖率 93.56% statements、87.67% branches、96.98% functions、96.47% lines。契约定向套件 5 文件 39 用例全通过。除现有 `query-aggregation.spec.ts`、`overview.spec.ts`、`workspace-relations.spec.ts` 的全局/单根 totals 与排序覆盖外，`workspace-relations.spec.ts` 新增确定性结构与行为回归用例：在含额外测试调用的多根图上验证满页 hub 快速路径的 incoming/incomingCalls/outgoing、根标签与 isTest 标记；断言该页 SQL 不含回退的 `scoped_nodes` CTE、确实发出只按入选 `e.source IN (...)` 的出度查询，并用 `EXPLAIN QUERY PLAN` 锁定 `idx_edges_target_kind` 排序与 `idx_edges_source_kind` 出度索引；再以超过正入度节点数的 limit 验证回退路径仍返回含零入度符号的完整 19 个 hub。未引入墙钟阈值。R23 的性能结论仅指本次同机 1,000 文件回归已消除并优于保存基线，不代表所有 R23 子项在所有规模均已验收。

**R18 Windows 实测基线（出处：`benchmarks/baselines/win32-x64-node24.json` 与 `benchmarks/r28-decision.md`）**：
- 环境：win32-x64、Windows 10.0.19045、Node v24.23.0、pnpm 11.7.0、Intel i5-8600 @ 3.10 GHz（6 逻辑核）、约 31.8 GiB 共享开发机。
- 夹具：`structgraph-r18-multilingual-v1`（digest `9fac8d4bb4be83eaac8410ac04c2b736fbcadbfb142a6d681a01000eddc07a75`），1,000 个代码文件（Java 248、TypeScript 552（含 50 个测试文件）、JavaScript 200）加 2 个 YAML，3 个根（server/web/tools）；21 个计时样本、3 次不计时 warmup、每样本强制 GC；查询 16 项各 21 样本。
- 冷 native：p50 500.350 ms、p95 882.081 ms；热 native：p50 406.309 ms、p95 761.206 ms；强制 JS 冷态：p50 776.254 ms、p95 869.475 ms。健康 native 冷态 `nativeFiles=1000`、fallback 全为 0；热态 `filesReused=1000/1000`、`actual=none`、fallback 0；强制 JS 冷态 `fallback.disabled=1000` 是该模式的预期语义，不是失败。
- 规模与开销观测：数据库 8,179,712 B、抽取缓存 2,226,673 B；图含 4,814 节点、9,013 边、752 条 unresolved。内存仅以约 10 ms 轮询的峰值示例记录（进程 heapUsed 118,008,144 B、heapTotal 205,398,016 B、RSS 283,082,752 B、maxRSS 284,336,128 B），不是逐迭代归属。
- 复现：`pnpm run typecheck`；`pnpm run bench -- --no-compare --save-baseline --profile`；常规 `pnpm run bench`；结构护栏 `pnpm vitest run packages/tree-sitter/tests/bench-structural.spec.ts`。runner 支持 `--files`（默认 1000、下限 50）、`--iterations` / `--query-iterations`（默认 21）、`--threshold`（默认 0.2）、`--baseline` / `--save-baseline`、`--no-compare`、`--profile`、`--json-out`、`--keep-fixture`。
- 回归护栏：只比较同平台/架构/Node 主版本且夹具 digest 匹配的基线（目前仅 `win32-x64-node24.json`）；p50 退化超过 20% 硬失败（exit 2），仅 p95 单独退化时只作尾部告警；exit 0 为通过或无基线，exit 1 为设置/运行错误。改变 `--files` 会改变 digest，不匹配时跳过比较，不能把 1k 基线直接外推到其它规模。普通单测只放结构护栏，不放墙钟阈值。
- 测量限制：仅 Windows x64 / Node 24 / 单台共享 i5-8600 和 1k 合成、全部为原生支持语言的工作负载；没有 10k/50k、真实混合回落、watcher、超时取消、并发或发布延迟数据。索引数字直调 `indexWorkspace`，绕过 runtime/job/gate/watcher；查询数字直接内联 `runStoreQuery(new GraphPool(4), …)`，绕过 provider/root gate/QueryWorkerPool（该基线数据库约 8.18 MB，高于 4 MiB worker 分流阈值，因此查询数字不是端到端延迟）。`scanRows` 是 EXPLAIN 计划与表行数代理；profile 只是单次方向信号，未归属开销较大，不能把某个百分比当作真实占比，也不能据此声称 worker 加速倍数或热缓存节省的具体毫秒数。

**其它剩余边界**：
- R19（批次 C 时点）：CI 兼容矩阵、macOS arm64 / Windows x64 原生可移植性与 `bench.yml` 只完成文件新增；当时没有远程执行回执，不能宣称跨平台全绿。当时 CI 仍使用浮动的 `dtolnay/rust-toolchain@stable` 与 `npx -p @napi-rs/cli`，R38 的版本锁定尚未完成；批次 D 已固定 CI/publish 工具链并补只读校验与报告，但远程执行与其它边界见 §6.5。`bench.yml` 非阻塞、无 Linux 保存基线时跳过比较。
- R28：只完成架构决策记录。Phase 0 测量加固为 GO；worker_threads 构建与增量 resolve 为门槛满足后的条件 GO，不是开工许可；路径级增量与 Rust 扩语言当前 NO-GO。未实现任何 worker 化/路径级增量/Rust 语言扩展，也没有架构收益数字。
- R29–R40（批次 C 时点）：当时未作为批次 D 独立实施或验收；B/C 中附带的 R31 未知顶层参数拒绝、R38 的部分兼容矩阵等不表示这些条目整体完成。批次 D 后续的实际处置见 §2.3、各条处置状态与 §6.5。
- 文档同步只更新 README、CHANGELOG、RELEASING、包/原生 crate 文档与本报告；批次 C 的运行时代码、测试与配置变更来自对应实施任务，不因文档更新而改变行为或契约。

## 6.5 批次 D 的最终验证记录与剩余边界

> 本节记录批次 D 实施与最终覆盖率收口后的实测口径；t62 修正面板「数据截至」语义并补回归断言后已重新执行下面的全量验证，随后仅同步文档口径本身不改变行为。远程 CI、Rust 发布构建与性能基准未在本轮重跑；各条的行为与范围见 §2.3 和 R29–R40 的处置状态。

**自动化验证（最终收口记录）**：
- `pnpm run typecheck`（`tsc -b && tsc -p tsconfig.tests.json`，覆盖生产源码与全部 6 个包的 tests）exit 0。
- `pnpm test` exit 0：135 个文件 passed、1 个 skipped（共 136），2,202 个用例 passed、5 个 skipped（共 2,207）。`pnpm run test:coverage` exit 0、全部阈值通过，收紧阈值后整体覆盖率为 93.68% statements、87.73% branches、97.04% functions、96.56% lines（t59 校准/收口运行约 93.67% / 87.73% / 96.96% / 96.56%，存在小幅波动）。t59 收口仅调整 `vitest.config.ts` 与少量结构/契约测试；92 个精确行中 14 行上调，4 个包的 floor 全部上调，由所选行推导的全局门槛 statements 63→71、lines 65→79，无下调。t62 不调整阈值，仅修正面板时间戳语义并新增 4 条真实 DOM 回归用例；其后全量阈值仍全部通过。
- 定向验证记录：提取热路径有 3 个回归测试并以既有严格输出匹配和 Rust parity 校验逐字节等价；R30 的 30k 节点合成基线验证预算/两阶段计数；R31–R39 的 schema、错误、渲染、面板、活动、提示词与诊断契约由对应工具/面板/运行时测试覆盖。t62 针对性运行 `client.spec.ts`、`workspace-panel.spec.ts`、`panel-activity.spec.ts` 共 3 文件 79 用例通过。未新增通用 ESLint/格式门禁，仍以严格 TypeScript 和测试为主。

**批次 D 新增的性能观测（均为限定负载的方向性数据，不是 R18 新基线）**：
- R29 仅在 1,000 文件夹具记录热路径快赢的方向性结果：强制 JS 冷启动 p50 约 −9.5%、峰值堆约 −4.4% 等；未做流式重构，不能外推到更大工作区、其他语言组合或平台，也没有把该观测写成新的端到端或 R18 基线。
- R30 在 30k 节点合成基线上，宽 `search` 页面约 45.32 ms，加完整 `COUNT` 18.12 ms 共 60.69 ms；试验的单窗 count 约 128.77 ms 更慢，已拒绝，保留两阶段 page + count。未改变 trigram 阈值、召回规则或 schema，不保证任意大图/宽查询都达到此数。
- 批次 D 没有重测或替换 §6.4 的 R18 Windows x64 基线；那里仍是批次 C 的历史实测数据（1,000 文件合成夹具）。R34 未新增后台构建基准，R39 未做延迟分位/趋势统计，R40 的 `store.spec` 约 5.3–5.9 s 仅是本机观测，不能混作 R18 或跨平台结果。

**R38 工具链与本地验证**：
- `gen-expected.mjs --check` 是只读的，逐字节校验 17 个 fixture 期望与 5 种原生语言规则期望；陈旧/缺失返回 exit 1，不写文件。CI 与 publish 的构建固定 Rust 1.100.1、`@napi-rs/cli` 3.13.0、`Swatinem/rust-cache@v2.8.2`，native 作业另运行 rustfmt/clippy。Rust lint/格式化不改变行为，也未改 Cargo 依赖或锁文件。
- 本地验证记录：`cargo test` 8 个单测与 2 个 fixture、`check-addon` 六项、`CODEGRAPH_REQUIRE_NATIVE=1` parity 24/24、精确 3.13.0 的 release 构建、actionlint、`check:versions`、typecheck 与 diff 检查通过。没有远程 CI/publish 执行回执；集中 manifest、DSH 版本完整矩阵、ADX Java 性能 harness、大规模去重、macOS/Rosetta/Linux 实机与干净远端 `npx` 路径仍是待验证项。独立 `bench.yml` 仍使用浮动 Rust stable 与未固定 napi，不应当作已锁定发布工具链的证据。

**仍未实现或未验证的边界**：
- R28 仍只有决策记录：Phase 0（测量加固）是建议 GO，不表示已执行 XL 改造；worker_threads 构建与增量 resolve 是满足门槛后的条件 GO，不是开工许可；路径级增量与 Rust 扩语言当前 NO-GO。批次 D 的提取分配优化、trace/search 预算等没有实现 worker_threads、增量 resolve、路径级重建或 Rust 语言扩展，也没有架构收益实测。
- R29 未做流式重构；R30 未做 Unicode/非 ASCII 搜索扩展；R31 保留 `root_id`/`rootId` 命名兼容；R32/R33 的显式错误 details 只在 `CodegraphError` 实例上，宿主只透传 message/code 时依靠消息文本；R34 没有后台任务、阶段进度或取消，`/reindex` 仍同步；R35 未记录真实读屏软件人工验收；R37 未验证在线提示效果，普通 render 的 `failureLine` 仍不保留尾部或全文指引。
- R38 的固定工具链仅覆盖 CI/publish；R39 未实现查询延迟分位、缓存命中趋势、降级趋势或后台 job 阶段进度；R40 未分片/按包并行、未拆大 spec 或重写 mock，CI 的摘要/工件生成只在本地做结构/YAML 验证，尚未在远程 Actions 实际运行。

## 7. 附录

### 附录 A：来源与成文说明

> **修订说明**：以下来源、抽查与边界记录初稿（t6）的只读审计；后续 B/C/D 的实施与状态同步不改写原始审计证据。B/C/D 的源码/测试/配置改动由对应实施任务完成并验证；本报告后续仅更新处置状态、验证边界与文档冲突的处置说明。批次 D 之后，§2.3、R29–R40 的处置状态与 §6.5 是当前状态口径；§6.4 保留为批次 C 历史记录。

- 数据来源：.agent-teams/optimization-audit/team.json 的 tasks 数组 output（只读访问，未修改）：
  - t1（indexer-auditor）：索引构建链路只读审计报告（I-1–I-14、已确认良好点、建议测量），完整内容见 output。
  - t2（query-store-auditor）：SQLite 审计摘要 + supplementalEvidence（P1-1–P1-8、C1/C2、P2-1–P2-6、已核验不列为问题、验证记录），完整内容见 supplementalEvidence。
  - t3（ux-surface-auditor）：team.json 中为摘要；完整报告经消息发送给 captain，本报告未直接读取消息原文，其细节经 t5 综合清单转引，并以当前源码抽查 P0（R01、R04、R07）与相关引文。
  - t4（quality-auditor）：team.json 中为摘要；完整报告经消息发送给 captain，细节经 t5 转引；其测试 / 覆盖率 / parse_error 观测以 t5 记录为准。
  - t5（prioritizer）：《优化建议综合清单》全文（36,745 字符，含 40 项 R01–R40、去重校正、冲突、验证限制、批次 A–D），是本报告的直接骨架。
- 当前源码抽查（2026-12-31）：packages/panel/lib/client.js、packages/panel/README.md、packages/tool/src/panel.ts、packages/tool/src/render.ts、packages/tool/src/schema.ts、packages/tool/src/review-brief.ts、packages/tree-sitter/src/workspace-manager.ts、packages/tree-sitter/src/watcher.ts、packages/sqlite/src/queries.ts、packages/sqlite/src/traverse.ts、packages/service/src/types.ts、packages/tree-sitter/tests/coverage-sqldialects-mysql.spec.ts、8 个 vi.mock 测试文件、vitest.config.ts、package.json、.github/workflows/ci.yml、README.md、packages/panel/README.md，以及 8 个 mock 文件的行定位。
- 唯一源码引用更正：R04 的 packages/service/src/schema.ts:978 不存在，实际为 packages/tool/src/schema.ts:977-978（review 的 brief / brief_budget_exceeded），explain 的 brief_trimmed 在 packages/tool/src/schema.ts:804-806；已在 §1.4 与 R04 正文标注。其余 P0 关键行号与当前源码一致，未发现审计后代码漂移。
- 产物边界：本报告只新增 docs/optimization-report.md；未修改任何源码、配置、.agent-teams 或 .idea，未删除 / 改动其它未跟踪文件；未运行测试、基准或应用。
- 时效性：源码可能在本报告日后变化；执行任何修复或验收前，应以当时源码重新定位行号，P0 的准确行号以 §1.4 的核对结果与当前源码为准。

### 附录 B：未验证假设与证据不足清单（t5 §5.2）

> **历史说明**：以下为初稿审计时的假设与证据缺口，保留用于解释原始风险；其中若干项已由后续实现或测量边界处理（例如 R25 的 readConfig 已删除、R09 的打包已用真实 pack smoke 验证、R18 已有单机基线；R29 的 1k 方向性观测与 R30 的 30k 合成基线见 §6.5）。它们不自动推翻 §6.4–§6.5 的限制：未有生产/跨平台/大数据量基准的幅度问题仍未验证。

1. **性能幅度全部未有生产基准**：t1 的 I-2、I-5、I-6、I-12 标“机制确认 / 假设，幅度待测”；t2 的 EXPLAIN 是 node:sqlite :memory: 按 schema-v5 DDL 的计划证据，不是生产耗时；本机只有 crates/indexer-rust/artifacts 的 win32-x64、0.8.0 时期 addon，packages/tree-sitter/artifacts 不存在，当前 checkout 的 native 加速未复测。因此 R28 / R15 / R22 / R23 / R29 / R30 的先后与幅度必须由 R18 的 1k / 10k / 50k（含 Java、多根、冷 / 热缓存）基准决定。
2. **超时后的并发写风险**：t1 I-7 指出的“后台构建仍占 CPU、下一次构建在 withGraphLock（ACQUIRE_MS=10s）下竞争，是否覆盖旧图取决于锁竞争结果”属假设；需并发故障注入 / 锁测试验证，再定 R17 的写前检查与 inFlight 释放时机。
3. **连接池复用的 Windows 替换风险**：t2 P1-1 的修复收益明确，但 Windows 原子替换被打开句柄阻塞是已知行为（packages/sqlite/tests/store.spec.ts:144 专测“forget 后才能替换”）；必须验证 drain / 失效协议、文件身份变化重开与并发读，不能直接去掉 close+forget（R15 / R26）。
4. **统计修改的语义边界**：R03 / R04 会改变快照与消费方；需确认所有操作（impact / tests / explain / changed / review）的 totals 口径与 isTest 判定一致，并把 production_count_shown 与 production_count 区分；packages/service/src/types.ts:625 的注释本身不清，先补契约。
5. **排序 / 工具提示参数**：R12(e) 的裸 e.col 配 MIN(e.line) 是否已在实际 SQLite 版本输出错误需最小复现与确定性测试；R07 的 max_depth 是静态确认，但未知参数在其他操作被静默忽略会放大其影响，R31 应一并验证。
6. **R25 readConfig 死路径**：结论来自静态调用图 + 临时覆盖率；删除前用全仓引用与类型检查确认无包外 / 动态调用。
7. **R09 陈旧产物是否已进入已发布 tarball**：本地 lib 存在且 package files 匹配，但尚未实际 pnpm pack 检查；发布前用 pack --dry-run / 解包清单确认。
8. **UX F1 运行时未复现**：t3 为只读静态审计，未启动宿主；R01 的触发条件需在当前 DSH 版本与旧宿主版本上做集成 / 契约测试确认，当前按“高概率静态确认”列 P0。
9. **R05 的 11 个 parse_error 与 R06 的覆盖率数值**：前者来自 t4 的 status 观测，后者来自 t4 临时等价配置且仅覆盖 service / sqlite；两者均未由 t5 / t6 重跑，执行前按本报告验收要点重新测量。

### 附录 C：已核验不列为问题（t5 §5.4，避免误伤）

- **SQL 注入**：所有请求值绑定，动态片段为固定常量列名，escapeLike 先反斜杠再 %/_；resolveSymbol 的 OR 为 MULTI-INDEX OR，不是全表。
- **schema-v5 已兼容写路径**：未变节点不触发 FTS 触发器，edges 共同前缀不重写，全量 FTS rebuild 仅首建 / 损坏 / 外来库 / 回退；缓存校验 stat / hash 双模式与复用条目取本次 mtime / size 以免 staleFileCount 误报，设计正确。
- **锁与门**：graph-io 的 withGraphLock dead-pid 回收与 rootGate 读写互斥；full temp 构建在 rootGate 之外、仅 rename 持锁。
- **Rust 抽取**：map_init 每 worker 复用 Parser、UTF-16 列换算、错根 decline 回落 JS 的设计方向正确；问题只在整批失败丢弃（R16）与无取消（R17）。
- **未知统计不得当 0**：endpoints 对未知统计（status / unresolved / legacy 缺表回退）不返回伪造 0 的既有设计正确；旧 graph 缺 likely_external 等需保留回退。

### 附录 D：文档 / 注释与实现冲突速查（t5 §5.1；以源码为准）

> **处置说明**：以下五项是初稿审计时的冲突快照，保留作历史；它们不表示当前文档或注释仍有同样问题。R14 已同步存储/Java/面板等文档与注释并清理旧措辞；R09 已清理陈旧 graph-worker 产物；R21 已使 review 选取/注释与原始声明顺序一致；R10 已落定 overview 的根分组与排序契约并同步类型/实现/文档。当前契约以源码、测试及同步后的 README/包文档为准。

1. **存储描述冲突**：README.md:124、:160 称整库临时库重建并原子重命名覆盖，而 CHANGELOG.md:11-12 与 packages/tree-sitter/src/schema-v5.ts 的 tryIncrementalWrite 表明已做就地增量更新（首次 / 损坏 / 外来 / 校验失败 / busy 才回退临时库）。已复核 README 文本与 CHANGELOG；结论：README 过期，不是实现回退（→ R14）。
2. **graph-worker 是否存在**：AGENTS.md / README / packages/tree-sitter/src/index.ts:93 注释称 resolve+write 已移入 graph worker，AGENTS.md 还称 graph-worker.ts 合并配置节点；但 packages/tree-sitter/src 下无 graph-worker.ts，只有 packages/tree-sitter/lib/graph-worker.* 陈旧产物与 packages/tree-sitter/src/index.ts:97 的死常量（已复核）。结论：以“当前无 graph worker、仅 Rust 抽取并行”为准；文档与陈旧产物需清理（→ R09 / R14）。
3. **Java 引擎描述**：README.md:262 称 Java 仍走 JS extractor；packages/tree-sitter/src/rust-engine.ts:25 与 AGENTS.md 表明 Java 已在原生 5 语言内。README 过期（→ R14）。
4. **review-brief 注释 vs 代码**：packages/tool/src/review-brief.ts:135 注释称 exported 声明与小文件优先，:138-145 实际按原顺序；代码为行为事实，修实现或删注释（→ R21）。
5. **overview 排序契约**：packages/service/src/types.ts:1159 声明 symbols desc；v5 实现字母序；v4 实现 symbols 差优先；packages/sqlite/tests/workspace-relations.spec.ts:229-233 锁定 root 顺序。不是简单“谁是 bug”，需先决定统一排序规范（→ R10）。

—— 报告初稿完（t6 · technical-writer；基于 t1–t5 只读审计产物整理；P0 七项关键引用已于 2026-12-31 对当前源码抽查，唯一引用更正见 §1.4 / R04）。后续文档状态同步仅记录批次 B/C/D 的处置状态、验证边界与剩余未实现项（§2.3、R15–R40 处置状态、§6.4 批次 C 历史记录、§6.5 批次 D 最终口径）；状态同步未重新审计或重跑基准/全量测试，当前事实以实施后的源码与测试为准。