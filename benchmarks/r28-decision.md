# R28 决策备忘录：基于 R18 基准的 worker_threads / 增量 resolve / 路径级增量

> 结论：**R28 只对 Phase 0 测量加固给出 GO；对直接投入 XL 级生产改造给出 NO-GO。** worker_threads 与增量 resolve 仅在 Phase 0 命中预设证据门槛后进入时间盒试验（条件 GO）；路径级增量与 Rust 扩语言当前 NO-GO。

- 编写：perf-engineer（任务 t40，R28 决策备忘录）。日期：2026-12-31（Asia/Shanghai）。
- 源码快照：`HEAD = 0e6548f`（`perf: complete batch B optimization audit`）加当时未提交的并行工作树改动；快照时间 2026-12-31T07:29:34Z（15:29:34 +08）。本文只新增 `benchmarks/r28-decision.md`，未改业务源码、测试、配置、README 或 docs，未 commit/push。
- 输入：`benchmarks/baselines/win32-x64-node24.json`（R18 保存的机器可读基线，生成时间 2026-12-31T07:18:28.481Z，即 15:18:28 +08）及同批源码阅读。本文没有新的运行时实验；profile、stage 占比与跨规模收益均为待 Phase 0 验证项，不是已测结论。
- 行号对上述快照负责。R16/R17、R15/R26 等任务在并行推进，实施前必须按当时源码重定位。

## 1. 决策摘要

| 决策项 | 决策 | 现在允许的范围 | 不允许 / 重评条件 |
| --- | --- | --- | --- |
| R28 整体 | **条件 GO，仅 Phase 0** | 补齐多语言、较大规模、分段计时、watcher、端到端查询与可取消性测量 | **NO-GO：** 在 Phase 0 数据与预注册门槛满足前，不投入 worker_threads / 增量 resolve / 路径级增量的生产实现或大版本改造 |
| worker_threads 构建 worker | **条件 GO，仅后续时间盒 spike** | Phase 0 证明主线程有足够大的同步阻塞后，只对最热阻塞环节做单方案 spike | **NO-GO：** 无主线程阻塞证据、spike 收益不足或引入 >20% 端到端/RSS 回退；生产化还依赖 R17 取消与 R15/R26 生命周期协同 |
| 增量 resolve | **条件 GO，仅设计/试验** | Phase 0 证明 resolve 占 warm/edit 重建足够大后，先做依赖失效设计与等价性试验 | **NO-GO：** resolve 占比不够、无法用低成本规则证明失效正确，或任一边集合与全量 resolve 不一致；不得改变「宁缺勿错」语义 |
| 路径级增量重建 | **NO-GO（当前）** | 只在 Phase 0 中补 watcher 单文件编辑测量 | 不进入实现；仅在 Phase 0 + 增量 resolve 正确性成立后，另立 opt-in 开关重新评审 |
| Rust 扩到 Python/Go/C/C++ 等非原生语言 | **NO-GO（当前）** | Phase 0 只在 fixture 中加入 Python/Go 非原生文件，测量混合/回落路径 | 不因 1k 原生语言基准就追加 Rust 语法；须另有混合语言阻塞数据、parity 与维护成本评估 |
| 写放大治理（稳定 edge id / 按源分桶） | **条件评估，不单独发实现许可** | Phase 0 单独量出同步写库占比后，作为与增量 resolve 解耦的候选试验 | 不与增量 resolve 或 worker 化捆绑；须满足查询结果与全量写语义一致 |

决策含义：**条件 GO 不是开工许可**，而是预先说明看到什么数据才允许进入下一阶段；Phase 0 本身现在即可执行，成本 S–M、低风险、不改变抽提/解析/查询语义。

## 2. R18 实测基线：环境、口径与数据

### 2.1 环境与复现命令

| 项目 | 值 |
| --- | --- |
| 平台 | `win32-x64`，Windows 10.0.19045（仅 Windows 实测，不代表 Linux/macOS） |
| Node / pnpm | Node `v24.23.0`，nodeMajor 24；pnpm 11.7.0 |
| CPU / 内存 | Intel(R) Core(TM) i5-8600 CPU @ 3.10GHz，6 逻辑核；总内存 34,192,068,608 B（约 31.8 GiB） |
| 机器属性 | 共享开发机，非独占性能机；墙钟受调度/GC/共享负载噪声影响 |
| fixture | `structgraph-r18-multilingual-v1`，digest `9fac8d4bb4be83eaac8410ac04c2b736fbcadbfb142a6d681a01000eddc07a75` |
| 规模/分布 | 1,000 个代码文件：Java 248、TypeScript 552（含 50 个测试）、JavaScript 200；另有 2 个 YAML 资源；3 个根 server/web/tools（Java/TS/JS 分根） |
| 计时设置 | 每个索引场景 3 次不计时 warmup；21 个计时样本；每样本前强制 GC；查询集 16 项各 21 个样本 |
| 基线保存命令 | `pnpm run bench -- --no-compare --save-baseline --profile` |
| 常规比较命令 | `pnpm run bench`；结构护栏 `pnpm vitest run packages/tree-sitter/tests/bench-structural.spec.ts` |

复现前先运行 `pnpm run typecheck`（bench 使用构建后的 `packages/*/lib`）。默认基线按环境选择 `benchmarks/baselines/<platform>-<arch>-node<major>.json`；比较要求 fixture digest 与平台/架构/Node 主版本一致，否则跳过而非跨平台比较。`--files N` 可请求其他规模，但换了规模即不同 fixture digest，不能直接套用现有 1k 基线的阈值。

口径说明：

- p50/p95 是 21 个样本排序后的线性插值分位数（不是多进程平均值）。墙钟噪声明显：冷 native 的 p50 与 p95 差距很大，内存/RSS 与 p95 单指标波动不应直接当同步回归结论。R18 比较器对 p50 退化 >20% 硬失败（exit 2），p95 单独 >20% 仅作 `tailOnly` 告警；结构正确性由普通单测中的结构性硬约束守护，不把墙钟放进普通单测门禁。
- 内存是 10ms 轮询的 `process.memoryUsage()` 峰值；整个场景峰值覆盖多个计时迭代。另记 `process.resourceUsage().maxRSS`。短时尖峰可能漏采；worker 新增的内存/拷贝尚未测量。
- 索引计时边界是直接 `await indexWorkspace(...)`：消耗已构建 lib、直接传 node fs 端口，绕过 `WorkspaceRuntimeManager`、后台 job、AbortController/超时、watcher 去抖与 root gate。
- 查询计时边界是直接 `await runStoreQuery(new GraphPool(4), ...)`（内联同步 SQLite），**绕过** `CodegraphStoreProvider.query` 的 root gate 与 `QueryWorkerPool` offload。基线数据库 8,179,712 B ≥ `DEFAULT_QUERY_WORKER_THRESHOLD_BYTES`（4 MiB，`packages/sqlite/src/worker.ts:20,41-47`），所以真实工具的非 status 查询还会经过 worker 启动/排队/结构化克隆；本基线查询数字是内联预热路径，不是端到端工具延迟。
- `estimatedScanRows` 是 **EXPLAIN QUERY PLAN + 当前表行数** 的确定性代理：只累加 detail 以 `SCAN <真实基表>` 开头的计划步骤对应的表行数；`SEARCH` 索引查找、虚拟 FTS 表、子查询不计。`SCAN ... USING INDEX/COVERING INDEX` 仍计入。它不是 SQLite VM 实际读行数或 `sqlite3_stmt_status`（Node 未暴露），也不能单独反映 N+1 调用次数。

### 2.2 索引场景实测

计时（毫秒，21 样本）：

| 场景 | 请求/实际引擎 | p50 | p95 | min | max | mean |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| coldNative | `rust` / `rust`，每次迭代新建 store 冷索引 | 500.350 | 882.081 | 456.481 | 1049.142 | 586.496 |
| warmNative | `rust` / `none`，同一 store 热索引 | 406.309 | 761.206 | 317.020 | 890.794 | 472.660 |
| coldJs | `js` / `js`，强制 JS 引擎冷索引 | 776.254 | 869.475 | 755.959 | 889.344 | 787.539 |

引擎核算、缓存复用与写盘（三个场景最终图计数一致）：

| 场景 | filesIndexed | filesReused | nativeFiles | declined | fallbackTotal | fallback 细分 | DB 字节 | cache 字节 |
| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| coldNative | 1000 | 0 | 1000 | 0 | 0 | 全部 0（disabled/unavailable/callFailed/invalidResponse/declined/unsupportedLanguage） | 8,179,712 | 2,226,673 |
| warmNative | 1000 | 1000 | 0 | 0 | 0 | 全部 0 | 8,179,712 | 2,226,673 |
| coldJs | 1000 | 0 | 0 | 0 | 1000 | `disabled=1000`（请求 js 的预期计数，不是失败），其余 0 | 8,179,712 | 2,226,673 |

共同图与语言指标：`nodeCount=4814`、`edgeCount=9013`、`unresolvedCount=752`、`unresolvedLikelyInternalCount=1`、`partial=false`、`filesSkipped=0`、`filesMinified=0`；languages 为 TypeScript 552、Java 248、JavaScript 200。**健康 addon 下** coldNative 的 `nativeFiles=1000` 且所有 fallback 为 0；warmNative 全部命中缓存、无 native 调用且所有 fallback 为 0。coldJs 的 `fallback.disabled=1000` 是强制 JS 模式语义，不能当作 addon fallback 故障。

峰值内存（字节，10ms 采样）：

| 范围 | heapUsed 峰值 | heapTotal 峰值 | RSS 峰值 |
| --- | ---: | ---: | ---: |
| coldNative 场景 | 73,818,112 | — | 242,339,840 |
| warmNative 场景 | 95,802,368 | — | 267,464,704 |
| coldJs 场景 | 81,863,760 | — | 277,803,008 |
| 查询阶段 | 67,122,312 | — | 278,159,360 |
| 整个进程（全部阶段合取峰值） | 118,008,144 | 205,398,016 | 283,082,752；resourceUsage maxRSS=284,336,128 |

内存不是逐迭代独立归属，且 warm 峰值高于 cold 不能解释成热缓存更占内存（包含 GC 时机与累计阶段）；它只能证明 1k 规模下进程量级约为百 MB heap/二三百 MB RSS，不能外推 10k/50k 的线性系数，也不能预判 worker 方案的峰值。

### 2.3 真实查询集：延迟、扫描代理与调用形状

以下均为直接内联 `runStoreQuery`，`validated=true` 表示结果非空且形状符合预期。全部 21 样本；单位 ms。完整参数、结果计数、样本数组在基线 JSON 的 `queries` 字段。

| 查询 | p50 / p95 (ms) | estimatedScanRows | SQL 调用数 | 关键结果 / 说明 |
| --- | ---: | ---: | ---: | --- |
| `status.freshness` | 19.618 / 21.260 | 1003 | 5 | indexed=true，1000 文件/4814 节点/9013 边，stale=0；`files` 计划为 USING INDEX，加 `graph_roots` |
| `search.selective`（formatLabel） | 2.995 / 3.370 | 3 | 6 | nodes=1，total=1 |
| `search.broad`（Unit，limit 500） | 19.258 / 20.168 | 9631 | 7 | nodes=500，total=2697，truncated=true；宽查询全扫 `nodes`，属预期压力项 |
| `node.hub`（formatLabel，limit 100） | 8.071 / 8.881 | 3 | 7 | incoming=100，outgoing=0，alternatives=0，ambiguous=false |
| `callers.hub`（limit 100） | 7.687 / 8.197 | 3 | 6 | relations=100，total=553，truncated=true |
| `callees.chain`（loadUnit24） | 2.769 / 3.164 | 3 | 5 | relations=2，total=2 |
| `impact.hub`（depth 2，limit 100） | 20.357 / 21.218 | 3 | 73 | entries=100，total=1052，truncated=true；productionCount=1002，testCount=50 |
| `tests.hub`（depth 2，limit 50） | 19.330 / 20.627 | 3 | 73 | tests=50，total=50 |
| `explain.hub`（depth 2，limit 20） | 28.000 / 30.812 | 3 | 75 | callers=20/total 503，testCallers=20/total 50，tests=20/total 50，testsTruncated=true |
| `trace.unit`（loadUnit24→formatLabel） | 3.059 / 3.671 | 3 | 8 | paths=2，ambiguous=false |
| `outline.file`（web 根 Unit12.ts） | 2.193 / 2.851 | 3 | 5 | nodes=3，total=3 |
| `files.pattern`（web 根 units） | 3.313 / 3.964 | 3 | 8 | files=500，total=500，issueTotal=0 |
| `unresolved.page`（limit 200） | 2.658 / 3.121 | 3 | 7 | sites=200，total=752，likelyInternalTotal=1，truncated=true |
| `overview.graph`（includeTests，limit 20） | 71.770 / 74.013 | 14830 | 22 | files=1000，graphNodes=4814，graphEdges=9013，symbols=3814；modules=5/5，hubs=20/total 3814；全扫 nodes/edges/files/graph_roots |
| `config.keys`（limit 100） | 29.731 / 30.678 | 378 | 201 | keys=100，totalKeys=188，truncated=true；sources=1，unmatchedReferences=62/62，gaps=0；扫描 4 张 config 表 + graph_roots |
| `mapping.tables`（limit 100） | 81.877 / 83.658 | 3 | 564 | tables=62，totalTables=62，issues=186，gaps=0；主要扫描 data_gaps/graph_roots，SQL 调用远多于结果行 |

查询侧的确定性观察：

- `overview.graph` 的 14830 = edges 9013 + nodes 4814 + files 1000 + graph_roots 3；这是全表物化到 JS 后才裁剪的直接信号（R23），且并非随着 limit=20 变小。
- `config.keys` 在只返回 100 个 key 时仍有 201 次 SQL 调用（13 条唯一 SQL）并全扫四张配置表，扫描代理 378 行；`mapping.tables` 只算到 3 行全扫，却有 **564 次 SQL 调用**（9 条唯一 SQL）— 只看扫描行数会漏掉 N+1，必须同时看 SQL 调用数/唯一数。
- `impact.hub` / `tests.hub` / `explain.hub` 分别 73 / 73 / 75 次 SQL 调用，与 R22 的额外 BFS / 重复 test_nodes 查询机制一致；这是仅 1k 文件、直接内联路径上的调用形状证据，幅度仍待更大图与真实 worker 路径验证。
- 这些查询热点与构建线程 worker 化不是同一问题：即使 R28 不做，R22/R23 也有独立证据；即使 R28 worker 化完成，若不同时做 SQL 下推，总查询 CPU/IO 与延迟仍在。

### 2.4 CPU 采样：仅作方向信号，不是分段墙钟

`--profile` 是另行开启 V8 sampling profiler 的单次测量，不是 21 样本的 p50 场景，也不是阶段计时。分类按栈帧 URL/函数名启发式映射；百分比是采样到的 self time 近似。native 单次 `elapsedMs=451.725`，js 单次 `elapsedMs=788.108`。

| 路径 | 采样中可见的主要 self-time 类别（百分比，约值） | 主要函数样例 |
| --- | --- | --- |
| native（`engine=rust`） | native/V8 未归属 31.35%；idle 17.86%；MyBatis SQL 12.30%；V8 program 10.32%；resolve 7.14%；node-runtime 5.56%；V8 GC 3.18%；db-write 2.38%；parse-cache 1.98%；其余类别各 <2% | `exec` 约 86ms；`mybatis.js:160` 匿名函数约 24ms；`tokenizeJava`（`mybatis-java.js:39`）约 16ms；`resolveCore`（`resolve.js:370`）约 10ms；`writeParseCacheAt`（`cache.js:235`）约 10ms |
| js（强制 `engine=js`） | wasm-guest（tree-sitter WAT）19.43%；native/V8 未归属 18.78%；wasm-host（web-tree-sitter）17.90%；idle 9.83%；JS 抽提 9.39%；MyBatis SQL 6.99%；V8 program 3.28%；resolve 3.06%；node-runtime 2.84%；V8 GC 2.40%；db-write 1.75%；parse-cache 1.53% | `marshalNode` 约 42.71ms；`visit`（`extract.js:2299`）约 33.43ms；`setValue` 约 31.57ms；`ts_node_symbol_wasm` 约 27.86ms；`ts_parser_parse_wasm` 约 26.00ms |

如何读这些数字：

- **不能**把 native 的 `native/V8 未归属 31.35%` 当作 Rust 解析耗时，也不能把可见 JS 的 7.14% resolve 当作 resolve 的实际总占比；NAPI/原生帧与未归属样本无法细分，idle 也不能解释成「CPU 空闲可省」。V8 采样本身不提供可靠的原生指令归因。
- js 路径方向较清晰：WASM guest + wasm-host 可见 self time 合计约 37.3%，加 JS 抽提 9.4%，与 `parser.parse` / `extractFile` 同步 CPU 的源码机制及 coldJs 比 coldNative 慢约 276ms（p50 776.254 vs 500.350，约 1.55×）一致。但强制 js 只说明「若走 JS/WASM」时重，不等价于真实混合语言仓的自动回落分布。
- native 路径可见的具名 JS 热点首先出现 MyBatis 辅助抽取/Java tokenize（约 12.3%），其次是 resolve（7.1%）；db-write 仅 2.4% 可见，但同步 SQLite 时间可能落在原生/未归属帧，不能据此判定写库便宜。阶段性假设必须由 Phase 0 的墙钟+主线程阻塞计时证实或推翻。

### 2.5 R18 的限制（决定不能直接下 XL 投入结论）

1. **单平台单版本**：只有 Windows x64 + Node 24 + i5-8600 共享机数据；不得冒充 Linux CI、Windows 专属 CI、macOS 或 Node 22。
2. **单一 1k 合成规模**：没有 10k 或 50k 实测，也没有真实业务仓；不可把 1k 的耗时/DB/内存线性外推到 50k，尤其全表读入、FTS、GC、O(n²) 候选失效都可能是非线性。
3. **无非原生语言健康路径**：1000 个代码文件全部是 addon 支持的 Java/TS/JS，`engine=rust` 时没有 Python/Go 等非原生文件，`fallback.unsupportedLanguage` 与 `actual=mixed` 未被真实触发。强制 js 的 disabled=1000 只覆盖全部使用 WASM 的对照，不覆盖「Java/TS 原生 + Python/Go 回落」并发混合。
4. **只有直接 API 的冷/热索引**：未经过 runtime manager、watcher 去抖/maxWait、触发到发布延迟、超时/取消、后台 job、并发查询竞争或 Windows 原子替换竞争。warm 是「无改动重跑同一 store」，不是单文件编辑后的增量刷新。
5. **查询是内联路径**：不是工具端到端延迟，也没有测量查询 worker 冷启动、排队、structured clone 或根读写门等待；因此不能拿这些数字直接评估 R15/R26 的收益，也不能说 R22/R23 已经覆盖所有开销。
6. **健康 addon 的 fallback=0 只证明正常路径**：未测 addon 缺失、坏输入、批次失败、R16 全量回落、R17 取消或降级后的尾部延迟；这些由对应任务与后续故障注入覆盖。
7. **指标是代理而非硬实时仪表**：scanRows 来自计划与表行数，memory 为 10ms 轮询，CPU 为采样 self time，DB 大小为最终文件字节（不含临时文件/WAL 峰值或写放大总字节）。

## 3. 从基线与源码能得出的瓶颈证据

| 假设/机制 | 已观察证据 | 证据强度与缺口 |
| --- | --- | --- |
| warm 路径仍然不便宜，成本不只在原生解析 | warmNative p50=406.309ms，是 coldNative p50 的约 81.2%；同时 filesReused=1000/1000、actual=none、nativeFiles=0。源码 `workspace-index.ts:121` 整份读 cache，`:190` 每次无条件 resolve 全部文件，`:308` 写图；`schema-v5.ts:584` 的 in-place writer 全量读旧/新节点与序列、更新 files/metadata 等 | **强机制，幅度未分账**。cold 是新库完整构建/FTS rebuild，warm 是已有库 in-place diff，路径不同，94ms 差不能当纯解析成本；但「warm 仍 ~406ms」足以否定只优化 parser 的单一叙事，必须分段测量 |
| JS/WASM 抽提在主线程同步，非原生语言风险高 | `walk.ts:462` 附近 `parser.parse` 与 `extractFile` 同步；`:620`/`:686` 的回落池即使 async 包装也不能并行同线程 CPU；rust 仅 5 种语言（`RUST_LANGUAGES`）。coldJs p50 776.254ms，profile WASM/JS 抽提可见占比高 | **机制确认，路径覆盖不足**。未测 Python/Go 自动回落，也未测事件循环实际阻塞时长；不能把强制 js 全量当真实混合仓比例 |
| 每次运行全量 resolve / 重建全局索引 | `resolve.ts:967` resolveWorkspaceEdges → resolveCore；`resolveCore:523` 迭代所有文件、重建文件/contains 节点与 name/type 等全局索引、逐调用/继承/类型引用解析；profile native 可见 resolve 7.14%，js 约 3.06% | **机制确认，收益未知**。profile 会低估原生/未归属；需直接量 resolve 阶段墙钟与增量方案可省比例。保守唯一名规则使失效正确性风险高 |
| 同步 SQLite 写/读放大阻塞主线程，warm 仍写大量序列 | `schema-v5.ts:584-721` 在 `DatabaseSync` 上同步事务：全读 nodes/edges/unresolved/data_gaps/files，Map diff，尾替换，无条件重插 metadata/config 等；`DatabaseSync` 无取消点。DB=8,179,712B，warm p50仍406ms；profile db-write 可见 2.38%/1.75% | **机制确认，占比未定**。同步原生 SQLite 的 CPU 可能不归属 db-write 类别；需写入字节/WAL/阶段时间与主线程阻塞测量。可先考虑稳定 id/按源分桶等写路径治理，但不得与 worker 化混为一谈 |
| watcher 每次保存触发完整索引 | `workspace-manager.ts:360-369` rebuildFromWatch 复用/启动 `startBuild(...,"watch")`，走同一个完整 `indexWorkspace`；R18 没有 watcher 场景 | **机制确认，用户可见延迟/编辑放大未测**。路径级增量受全局唯一名规则影响，不能只按文件路径局部重算 |
| 查询侧全量物化与 N+1 已可见 | 1k 文件、8.18MB DB、直接内联：overview 71.77ms p50 / 14830 扫描行；config 29.73ms / 201 SQL；mapping 81.88ms / 564 SQL；impact/tests/explain 73/73/75 SQL | **确定性调用形状证据**。真实 4MiB 阈值以上会走查询 worker，端到端开销待补；与构建 worker 的决策独立，不应互等 |

因此 R18 的贡献是把「该不该立刻做 XL」变为可证伪的阶段门，而不是已经证明某个方案能省多少毫秒。当前数据没有阶段墙钟，不能声称 resolve、SQLite write、JS 抽提、Rust 中谁是主因；也不能声称 worker_threads 会加速总吞吐（主要可能改善主线程响应，同时增加拷贝/内存/调度成本）。

## 4. 分阶段计划与停止条件

### 4.1 Phase 0（现在 GO）：测量加固与预注册门槛

成本 S–M，行为零改动，产出仍是机器可读 bench JSON + 专用 runner 比较 + 结构性不变量；不得在普通单测加入墙钟门禁。

| 编号 | 必须补齐的内容 | 验收证据 |
| --- | --- | --- |
| P0-1 | **多语言真实混合 fixture**：保留现有 Java/TS/JS，加入至少 Python、Go 两类非原生文件；在 `engine=auto/rust` 且 addon 健康时测同一构建，明确记录 `actual=mixed`、`fallback.unsupportedLanguage` 等计数；保留纯原生子集 fallback=0 的对照 | 新 fixture digest；原生/非原生语言文件计数；实际 fallback 分布与 nativeFiles；结果图节点/边与正确性校验；不得把 disabled 当 fallback |
| P0-2 | **代表性规模**：至少先测 10k 文件（含 Java/多根/混合语言/冷热）作为后续试验的唯一放行规模；量产/Gate 3 决策前再测 50k（资源不足须报告为未测，不能外推）。使用可复现的专用/独占 runner 或明确记录噪声，按平台+Node 版本保存基线 | 10k（及可得时 50k）每场景完整 JSON：p50/p95、堆/RSS、DB/cache、阶段耗时、fallback；与 1k 同机对照但不混基线 |
| P0-3 | **分段计时 + 主线程阻塞**：对缓存读取、文件探测/读取、native 等待、JS/WASM 抽提、MyBatis、Spring、resolve、writeGraph（区分 full 与 in-place）、cache/manifest/status 写分段；同时记事件循环延迟直方图（如 monitorEventLoopDelay）与总 CPU/墙钟，区分「等待异步 native」与「JS/SQLite 同步占主线程」 | 各阶段壁钟与主线程阻塞时间/峰值/分位数；同步阻塞总和及占端到端 p50/p95 比例；不得只看 V8 self samples |
| P0-4 | **真实编辑与 watcher 场景**：除无改动 warm 外，增加单文件叶变更、共享符号/公共接口变更（至少 TS 与 Java，最好非原生一种）；经真实 watcher 触发，而非只手调 indexWorkspace，测编辑事件→去抖→构建开始→图发布→查询可见新符号的全链路；记录 filesIndexed/filesReused、哪些阶段仍全量 | 触发到可见 p50/p95、去抖动/等待/构建/B 发布拆分、主线程阻塞、重建期间并发查询延迟；同时测抖动/连续编辑（验证 maxWait 实际行为，不凭文档假设） |
| P0-5 | **查询端到端对照**：补真实 `CodegraphStoreProvider.query` 路径（含 root gate 与 DB≥4MiB 的 QueryWorkerPool offload），对照 R18 内联路径；覆盖冷启动 worker 与热 worker、并发排队/取消，至少测 overview/config/mapping/impact/explain | 内联 vs worker 端到端 p50/p95、排队/启动/克隆开销、错误码/降级行为；供 R15/R26/R22/R23 决策，不与 R28 索引结果混合 |
| P0-6 | **数据与守卫归档**：扩展的机器可读 JSON（含全部阶段/事件循环/规模/平台元数据）；基线与比较继续只在专用 bench runner，普通单测只留结构性约束；为增量试验预写等价性/不变量测试设计与编辑矩阵 | 同环境基线可重复；结构测试不依赖墙钟；Phase 0 报告逐项标明测到/未测及样本噪声 |

以下门槛是**建议预注册值，供 Captain 确认/调整**，不是现有报告或 R18 数据中的既成事实。若 Phase 0 数据落在中间地带（例如阻塞 10–25%），不自动开工，由 Captain/架构评审决定是否缩小 spike；默认保守为停。

| 方向 | 进入下一阶段的 GO 触发（Phase 0 数据） | 允许的下一阶段范围 | 成功标准 / STOP（NO-GO）条件 |
| --- | --- | --- | --- |
| worker_threads 构建/写库 | 在 **10k 混合语言 auto** 的 cold 或 warm/edit 重建中：同步主线程阻塞阶段合计 ≥25% p50，**或** 重建期间事件循环延迟 p99 ≥100ms，且该阻塞不能靠已排期的低风险快赢明显消除 | **仅一个时间盒 spike**：优先验证单个 worker 承担最热阻塞链路（可先做整个索引构建+直接写库的上限方案，再做边界拆分），固定输入/随机种子/平台；同时记录 workers 内存、结构化克隆、native addon 在 worker 内加载、与查询 worker/根门竞争；不改默认开关 | **继续：** 目标任务场景主线程阻塞指标下降 ≥50%，端到端 p50 不回退 >20%（沿用 R18 相对阈值），进程峰值 RSS 增幅 ≤20%，冷/暖健康 native 计数与结构护栏保持；**停止：** 阻塞 <10% p50 且事件循环 p99 <50ms；或任一正确性/fallback/结构失败；或吞吐/RSS 回退抵消响应收益；或无法在 R17 语义下安全取消/不写库 |
| 增量 resolve | 在 **10k** 的 warm 或单文件编辑 warm 重建中：分段测得 resolve 阶段 ≥25% p50，且理论上可避免的 resolve 工作量折算可省 ≥20% warm p50；同时证明变更只影响可界定的依赖闭包 | **仅设计与正确性试验**：先建编辑矩阵与全量 oracle，再考虑在独立开关后做原型；不得先改生产默认；与写路径治理分开度量 | **继续：** 对编辑矩阵（新增/删除/改名共享符号、改 import/alias/包/重载、继承/类型引用等）canonical 序列化后的边集合、调用/继承/类型引用及 unresolved 计数与全量 resolve **逐字节一致**；10k warm/edit p50 改善 ≥20% 且无 >20% 回退/内存失控；**立即 NO-GO：** 任一错误边/漏边/计数漂移，或 resolve 占比 <15%、预计收益 <20%，或无法以低成本证明失效范围；不确定时必须回落全量，不能削弱「宁缺勿错」 |
| 路径级增量重建 | **当前不进入实现。** 重新评审前提：Phase 0 watcher+编辑数据完整、增量 resolve 已证明等价；若单文件编辑的全量重建在 10k 对用户可见且受影响闭包通常很小，才另立 opt-in 试验 | 只允许作为默认关闭的独立实验开关，不与 worker_threads/增量 resolve 同批发布；不得改全量重建默认路径与抽提语义 | **继续门槛：** 对同一编辑矩阵，图内容/边语义与全量重建逐字节等价，watcher 编辑到可见端到端 p50 相比已验证增量 resolve 再改善 ≥20%，连续编辑不饿死/不丢事件；**停止：** 共享符号变更使依赖闭包扩散到大部分图、失效规则不可证明、收益 <20% 或内存/取消风险不可控。即使不达标也保留全量+maxWait 方案 |
| Rust 扩语言 | 当前 NO-GO。Phase 0 仅把 Python/Go 放入 fixture；只有混合基线证明非原生 WASM 回落是主线程/尾延迟主因且 worker_threads/其他快赢不能解决时，另立项目评估 | 不在 R28 初始试验内；需要 parity fixtures、五/多平台 addon 构建与维护预算 | 任何新增语法必须保持 JS extractor 为 spec 的 parity；未测得收益前不扩面 |

### 4.2 后续阶段（仅条件触发，不是本任务工作）

- **Phase 1（证据闸门）**：执行 Phase 0，提交数据包并据上表由 Captain 决定哪些试验获准。默认只放行 worker_threads 或增量 resolve 中数据支持的一项时间盒 spike；证据不足则只保留测量与独立查询快赢。
- **Phase 2（时间盒试验）**：每项都在独立开关/试验分支内，保持默认行为不变，验证正确性/取消/资源后再谈生产化。写放大稳定 id/按源分桶只在 P0-3 证明写阶段值得时单独小试验，不与 resolve 缓存混在一起归因。
- **Phase 3（受控发布）**：只有 Phase 2 达标且 R17/R15/R26 协同完成，才讨论在默认开启或 opt-in 下发布；路径级增量仍须单独评审。Rust 扩语言不随此批次顺带上线。

## 5. 依赖与护栏

| 依赖项 | 当前事实/要求 | 对 R28 的影响 |
| --- | --- | --- |
| R18（已完成 t31） | `scripts/bench/run.mjs`、`fixture.mjs`、保存基线、`bench.yml` 专用 runner；`packages/tree-sitter/tests/bench-structural.spec.ts` 只验证健康 addon fallback=0、缓存复用、计划/扫描行上限、输出预算/形状，不含墙钟断言。bench 相对基线 p50 >20% 硬失败，p95 单独回退只 tailOnly 告警 | 所有 R28 试验必须保持结构护栏绿；墙钟只作专用 bench 比较；Phase 0 扩展同体系而不是把计时塞进普通单测。当前 `bench.yml` 的 Ubuntu runner 在保存同环境 Linux/Node24 基线前比较会被跳过，R28 不拿 Windows 基线当其门禁 |
| R17（取消/超时） | 当前 `workspace-manager.ts:235-260` 超时 abort 并释放 in-flight，但 signal 未贯穿 resolve、Rust 批次与同步写；写前不一定检查 aborted。要求最终 settle 后才释放 in-flight，并保证取消后不发布/不写库 | 生产化 worker 构建必须能停：worker terminate 或协作取消后不得继续落盘、不得被超时后新构建并发写覆盖。R17 是生产化前置；Phase 0 测量可先做，但试验包含取消时延/取消后不写检查 |
| R16（Rust 批次保留） | 当前任一批次失败会丢弃此前成功批次并整批回落 JS 主线程串行；健康基线 fallback=0 不覆盖故障尾部 | worker 化不能修复注入故障后的整批 JS 回落；主线程响应目标须同时考虑 R16。任何 R28/Rust 改动需重建 addon、跑 parity，避免把健康路径收益建立在故障尾部更差之上 |
| R15/R26（SQLite 连接与查询 worker 生命周期） | 当前内联路径 `run.ts` 的 releaseConnection 在 finally close+forget，数据库按 dev/ino 重开；这是 Windows 替换安全所需，不能简单删掉复用。查询 worker 在 `worker.ts` 仍于入队前持 rootGate.read，固定 2 worker、FIFO、无请求超时/取消，failAll 后池永久 broken；`DEFAULT_QUERY_WORKER_THRESHOLD_BYTES=4MiB`，基线 DB 8.18MB 已超过 | 新构建 worker 若与查询 worker 并存：CPU/线程争用、文件句柄/原子替换（Windows）、根读写门公平/排队都需与 R15/R26 统一设计。不得用「多加一个 worker」绕过根门或用长连接破坏写者替换；查询 worker 池的生命周期不归 R28 试验擅改。Phase 0 的端到端查询测量为二者提供依据 |
| R09（陈旧 graph-worker 清理） | 报告指出旧 `packages/tree-sitter/lib/graph-worker.*` 与 `src/index.ts:97` 的误导常量/文档仍可能被打包；R28 机制前提是当前并无真实 graph worker | worker 化前必须先清理/确认产物不含陈旧 worker，避免构建、打包、诊断基于错误假设；不改变抽提语义 |
| R22/R23（查询侧） | R18 已在 1k 直接内联路径观察到 SQL 调用放大与全量物化；对应任务由查询/存储负责人推进 | 独立价值，不必等 R28 大改造；但真实查询 worker 路径与更大规模仍需 P0-5 补证。R28 试验应避免与 SQL 重写同分支混合归因 |
| R38 / parity | Rust 侧改动需重建 addon、保持 JS 规范 parity 与生成物一致 | 只有动 Rust（如未来扩语言）才触发；不作为初始 worker_threads / 增量 resolve 的前置阻塞项 |

## 6. 给决策者与 technical-writer 的事实清单

- **当前能做**：立即执行 Phase 0 测量加固（S–M、低风险、无业务语义改动）；不要把它写成「R28 已开工」。
- **当前不能外推**：1k Windows/Node24 的 500ms 冷 native、406ms 热 native、776ms 冷 JS 不能直接代表 10k/50k，也不能代表 Linux CI。R18 是相对回归护栏，不是跨平台性能承诺。
- **可引用的确定数字**：健康 native 冷索引 nativeFiles=1000、全部 fallback=0；热索引复用1000/1000、actual=none、fallback=0；冷 JS 的 disabled=1000 是预期关闭计数；DB 8,179,712B、cache 2,226,673B、图 4814 节点/9013 边；场景 p50/p95 与查询扫描/SQL 形状见第 2 节及保存的机器可读 JSON。
- **避免误写**：不要写「R18 证明 worker_threads 能提速 X%」「热索引省了 94ms 纯解析」「profile 证明 resolve 只占 7%」「所有语言都走原生」「bench 查询就是工具端到端延迟」「所有 fallback 为 0 表示任何场景都没有 fallback」。准确表述是：R18 建立了可重复基线与结构护栏；warm 仍约 406ms 提示非解析工作重要；JS/WASM 路径慢且有同步阻塞机制；热点份额、更大规模、非原生混合路径与 watcher 收益仍待 Phase 0。
- **阈值口径**：R18 已实现的是相对基线 p50 退化 >20% 非零退出、p95 单独退化仅告警；第 4 节的 25%/20%/50%/100ms 等试验门槛是建议预注册值，需 Captain 确认，不是已测事实。
- **复现入口**：`benchmarks/baselines/win32-x64-node24.json`（完整机器可读数据）、`scripts/bench/run.mjs`、`scripts/bench/fixture.mjs`、`packages/tree-sitter/tests/bench-structural.spec.ts`、`.github/workflows/bench.yml`。本备忘录只新增 `benchmarks/r28-decision.md`；README/docs 由 technical-writer 统一更新，其他任务负责业务源码，本任务未改。
