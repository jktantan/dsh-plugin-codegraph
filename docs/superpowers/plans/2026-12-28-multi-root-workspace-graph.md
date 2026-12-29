# Implementation Plan: 单一格式的工作区图谱（Single-Format Workspace Graph）

> **Agentic worker 提示:** 实施前完整阅读 SPEC `docs/superpowers/specs/2026-12-28-multi-root-workspace-graph.md`（v2，单一格式修订）与 
> `docs/superpowers/plans/2026-12-28-spring-yaml-config-bridge.md`（SPEC-1，已完成实现）。使用 superpowers:subagent-driven-development（推荐）
> 或 executing-plans 按任务顺序执行。步骤使用 checkbox（`- [ ]`）跟踪。

**Goal:** 将已实现的双格式（单根 v4 / 多根 v5）收敛为单一统一格式：所有新构建（1..N 根）仅生成 schema v5 统一图，
唯一 writer、唯一索引路径、唯一查询路径；旧 v4 仅由隔离的只读适配层支持，重建即升级。

**Architecture:** service 统一 `CodegraphScope { roots, graphId, storeDir }` 与会话目标；tree-sitter 只有统一索引与 `writeGraph`；
sqlite 只有统一查询路径 + `legacy-v4.ts` 只读投影；tool/command/panel 使用同一 scope 结果与 sessionId 路由；
所有图数据（含单根与旧 sidecar 之外的新 sidecar/缓存）都在 `$DSH_HOME/codegraph/workspaces/<graphId>/`。

**Tech Stack:** TypeScript ESM (strict, `tsc -b`)、`node:sqlite`、SQLite FTS5/trigram、`web-tree-sitter` + 可选 Rust napi addon、
Vitest、Cordis 4.x、DSH 0.4.0-rc.1 host APIs（`ctx.fs`、`ctx.subprocess`、`ctx.jobs`、session/agent 事件）。

**Spec:** `docs/superpowers/specs/2026-12-28-multi-root-workspace-graph.md`（v2）。本计划只在其获批后执行。

**Status / Baseline:**
- 仓库 HEAD `220506d`（含此前已提交工作）；当前工作树已有未提交的 dual v4/v5 实现（T1–T13 旧计划）与 SPEC-1 Spring YAML 实现。
- 基线门禁（2026-12-28，本计划撰写前）：`pnpm run build` 通过；`pnpm test` 约 94 passed | 1 skipped 文件、1797 passed | 10 skipped 测试。
- 保留工作树现有实现，不在提交历史里重做；批准后在本工作树上按下列任务收敛。**不得** git checkout/reset 丢弃现有未提交改动。
- 提交/推送/发布均未获授权，本阶段及实施阶段默认**不执行**；不重建当前工作区索引、不重启 DSH。
- 推荐默认按 SPEC 15.1（含 `maxWorkspaceGraphs=16` 建议值）；若用户否决，只改配置常量、默认值与对应测试。

**Global Constraints:**
- 最终状态只有**一个**可写格式（schema v5 统一图）；除 `packages/sqlite/src/legacy-v4.ts` 与测试夹具构建器外，源码不得含 v4/v5 格式分支、
  `CodegraphScopeSingle`/`CodegraphScopeWorkspace`、`scope.kind === 'single' | 'workspace'`、`writeWorkspaceGraph`、`isWorkspaceDatabaseV5`。
- 旧 v4 文件（`.codegraph` 优先 `.structgraph`）只读：不得写、锁、迁移、删除，也不得在重建时先复制旧库。
- 新图只写 `<storeDir>/<graphId>/`，绝不写源码根；只读根必须可索引；store 不可写时明确失败、不回落源码根。
- 任何新图只经唯一 `writeGraph`（schema.ts）与唯一 `indexGraph`（tree-sitter）生成；每次构建包含四张 Spring 配置表。
- 不读取 DSH 私有 `environment` 投影或 `dsh-session-environment/src` 内部；只用 `workspaceRegistry` 与插件自己的 `codegraph/environment` 投影。
- 关系/影响/trace/context 遍历不因 `root` 选择器裁剪；跨根解析歧义不猜；SQL 逻辑表/列全局共享。
- 单根也带 rootId 前缀与 scope/根标记；人类渲染单根省略根前缀；机器字段只增不删改旧义。
- 配置上限按所有根合计，超限显式失败或降级（SPEC 第 13 节）；不新增运行时依赖（测试可用已有依赖）。
- 测试解析 live `src/`（`tsconfig.base.json` paths）；不要新增 `include`/`files`。
- 每个任务：先写/改失败测试并运行看到失败；实现；运行定向 Vitest + `pnpm run build` + 对改动 TS 文件 `lsp_diagnostics`（0 error）。
- **收敛窗口：** T1–T5 是跨包格式切换，部分旧 v4 测试在新路径完成前会失败；不得在中间任务发布或提交半成品。
  每任务至少保证 `pnpm run build` 通过、该任务新增/迁移测试通过；全量 `pnpm test` 必须在 T5 后恢复全绿，并在 T11 再次完整通过。
  任务提交步骤仅在用户授权时执行；否则停留在工作区并记录未提交状态。

**Review Focus:**
- 是否还有第二个 writer/DDL/索引分支或 `kind` 判别残留（以 T11 审计测试证明）。
- 旧 v4 打开是否绝对只读（哈希/mtime/目录清单不变）且能力缺失时不谎报零统计/可用配置。
- 统一图优先且损坏时报错不回退；多根无统一图时不读旧图；重建后旧图不被修改/删除。
- 单根语义是否与旧测试等价（仅预期字段与存储差异）；跨根调用/影响是否完整；上限与 GC 是否保护活动图。
- 会话 pin/轮首切换/回退仅 cwd 单根逻辑；panel 不泄露未知会话路径；prompt hint 仍同步无 SQLite。

## Task Dependency Map

```
T1 (service 统一 scope/会话)
  └─> T2 (schema 统一 writer)
        ├─> T3 (tree-sitter 唯一索引/manager)
        │     └─> T9 (runtime/watcher/GC)
        └─> T4 (sqlite 统一核心读取)
              ├─> T5 (legacy-v4 只读适配)
              ├─> T6 (sqlite 关系/overview/mapping/config)
              │     ├─> T7 (tool)
              │     │     └─> T8 (command/panel)
              │     └─> T10 (Spring YAML 统一接入)
              └─> T7
T3/T6/T9/T10 ─> T10
所有任务 ─> T11 (审计、文档、全量验收)
```

建议并行波次（文件范围互不重叠时）：T1 → {T2} → {T3, T4} → {T5, T6} → {T7, T9, T10} → {T8} → T11。

## Task 1: service 统一 `CodegraphScope`、会话目标与布局

**Depends on:** 无。**Spec:** §4、§5、§6（契约部分）、§9.1。

**Files:**
- Modify: `packages/service/src/workspace.ts`, `packages/service/src/types.ts`, `packages/service/src/index.ts`, `packages/service/src/session-scope.ts`, `packages/service/src/layout.ts`, `packages/service/src/status.ts`, `packages/service/src/workspace-store.ts`。
- Modify（仅编译与请求形状适配，保留现有内部实现）：`packages/sqlite/src/database.ts`, `packages/sqlite/src/index.ts`, `packages/sqlite/src/run.ts`, `packages/tree-sitter/src/index.ts`, `packages/tool/src/index.ts`, `packages/tool/src/panel.ts`, `packages/tool/src/command.ts`, `packages/tool/src/status-hint.ts`。
- Tests: `packages/service/tests/workspace.spec.ts`, `workspace.spec.ts` 附近新建 `scope.spec.ts`, `session-scope.spec.ts`, `workspace-store.spec.ts`, `codegraph.spec.ts`。

**Interfaces:**
```ts
interface CodegraphScope { roots: readonly string[]; graphId: string; storeDir: string }
interface CodegraphScopeInfo {
  kind: 'graph'; graphId: string; legacy: boolean; legacyAvailable?: boolean;
  roots: readonly { id: string; label: string; coverage: 'indexed' | 'unindexed' | 'unavailable'; reason?: 'missing' | 'unreadable' }[];
  partial: boolean;
}
interface CodegraphRequestBase { projectRoot?: string; roots?: readonly string[]; root?: string; scope?: CodegraphScope }
normalizeScope(input): CodegraphScope // roots 1..max; 单根也含 graphId/storeDir
resolveSessionScope(session, deps): Promise<CodegraphScope> // 合格环境根集合，否则 cwd 单根
workspaceGraphPaths(storeDir, graphId): { dir, database, status, lastError, watchState, manifest, cache, lock }
graphPaths(root): LegacyGraphPaths // 仅旧 v4 只读定位，文档注释禁止新写
```
- 删除 `CodegraphScopeSingle` / `CodegraphScopeWorkspace` 与 `kind` 判别；请求 `projectRoot` 规范化为 `roots: [projectRoot]`，与 `roots` 互斥。
- `resolveSessionScope` 仅返回一种形状：合格绑定（环境/工作区存在、归属一致、cwd 精确在列表、根数 1..max）→ 环境目录集合；否则 cwd 单根；超过 `maxWorkspaceRoots` 抛 `CODEGRAPH_WORKSPACE_TOO_LARGE`。`singleScope(root)` 替换为 `normalizeScope({roots:[root]})`。
- `Codegraph` 的 `query`/`index` 选 provider 时按 scope 并发询问；provider 签名改为只收 `CodegraphScope`；内部测试替身同步。

**Steps:**
- [ ] 在 `packages/service/tests/scope.spec.ts` 写失败测试：单根 scope 有 graphId/storeDir；`projectRoot` 别名与 roots 互斥；空 roots/非法 root/超过 8 根报错；`session-scope.spec.ts` 覆盖合格环境（含 1 根）、未绑定/cwd 不在列表/工作区删除/子代理无事件均回退 cwd 单根、环境超过 8 根报错、根重排 graphId 不变。
- [ ] 运行 `pnpm vitest run packages/service/tests/scope.spec.ts packages/service/tests/session-scope.spec.ts packages/service/tests/workspace.spec.ts`，确认因类型/行为缺失失败。
- [ ] 实现 `workspace.ts` 单一 scope 与 `workspaceGraphPaths`；`types.ts` 统一结果 scope；`workspace-store.ts` 单一 manifest/GC（暂保持现有保护逻辑）。
- [ ] 改 `session-scope.ts` 返回 cwd 单根 scope 而不是 single 格式；pin/投影/事件保持现有真实形状。
- [ ] 临时保持 sqlite/tree-sitter 内部单根 v4 实现可用：把原来 `kind==='single'` 的请求适配为 scope（不得新增格式字段）；该临时形态在 T2–T5 删除。
- [ ] 更新 `codegraph.spec.ts`/`workspace-store.spec.ts` 对 scope 形状与 `kind:'graph'` 的断言。
- [ ] 运行上述测试 + `pnpm run build`；对改动文件运行 `lsp_diagnostics`，修到 0 error。
- [ ] 提交（**仅在用户授权后**；否则记录工作区未提交）。

## Task 2: 统一 schema v5 与唯一 `writeGraph`

**Depends on:** T1。**Spec:** §6.3（能力契约）、§7、§11.1。

**Files:**
- Modify: `packages/tree-sitter/src/schema.ts`（成为唯一 schema/DDL/writer）。
- Delete/merge: `packages/tree-sitter/src/schema-v5.ts`（符号迁入 schema.ts 后删除）。
- Modify: `packages/tree-sitter/src/index.ts`、`workspace-index.ts`、`graph-worker.ts`、调用 `writeGraph` 的所有源码。
- Tests: `packages/tree-sitter/tests/schema.spec.ts`、`schema-v5.spec.ts`（合并）、`incremental.spec.ts`（改写/替代为统一 writer 原子/失败保留测试）、`packages/tree-sitter/tests/fixtures/*`（按需）。

**Interfaces:**
```ts
export const SCHEMA_VERSION = 5
export const WORKSPACE_FORMAT = 'codegraph-workspace-v1'
export interface GraphWriteInput {
  graphId: string; format: string; roots: readonly { rootId: string; label: string; path: string }[];
  files: ...; testFiles: ...; nodes: ...; edges: ...; unresolvedRefs: ...; dataGaps: ...; fileIssues: ...;
  springConfig: SpringConfigFacts // 四表根作用域，始终提供（可空事实）
}
export function writeGraph(databasePath: string, input: GraphWriteInput): void // 临时库→单事务→校验→原子改名→status
export function isUnifiedDatabaseV5(dbPath: string): boolean // 必需表/列/触发器/索引/统计/根/身份/graphId 全检
```
- 统一 writer 从现 `writeWorkspaceGraph` 演化：保留 `graph_roots`、`workspace_meta`、`sg_root_stats`、`sg_graph_stats`、FTS/trigram、根列与复合键、四张 config 表；删除 `writeWorkspaceGraph` 导出、v4 `SCHEMA_VERSION=4` DDL、v4 `writeGraph`、`tryIncrementalWrite`、`isIncrementalTarget`、`REQUIRED_INCREMENTAL_TABLES`、`replaceSpringConfigFacts`、`configStoreConsistent`。
- 统一 writer 校验：roots 非空且与 graphId 一致；所有表存在；必然包含四张 config 表；节点/文件/引用一致；统计内部一致；不完整/旧 v4 数据库不是合法输入目标。失败原子回滚保留旧 DB/旧 status。
- v4 写入能力若旧测试仍需：只在测试夹具构建器（`packages/sqlite/tests/fixtures/legacy-v4.ts`，T5 建立）保留冻结 DDL，不留在生产 writer。

**Steps:**
- [ ] 在 `schema.spec.ts` 新增失败测试：统一 writer 写单根与双根图均得到 v5 + 四表 + 根列/FTS/trigram；缺 config 表/缺根/身份不符/graphId 不匹配被 `isUnifiedDatabaseV5` 拒绝；写失败保留旧 DB 与旧 status；第二次写为全量替换（非增量）；同一路径并发锁/失败行为明确。
- [ ] 运行 `pnpm vitest run packages/tree-sitter/tests/schema.spec.ts packages/tree-sitter/tests/schema-v5.spec.ts`，确认新测试失败。
- [ ] 将 `schema-v5.ts` 的 DDL/校验/写入器合并进 `schema.ts`；合并四表根作用域 DDL；统一命名为 `SCHEMA_VERSION=5`/`writeGraph`/`isUnifiedDatabaseV5`；删除 v4 写入/增量/配置替换函数。
- [ ] 更新 `graph-worker.ts` 输出为统一 `GraphWriteInput`（`springConfig` 带根/rootId）；暂由 T3/T10 完成全部调用与事实生成迁移前，确保编译通过。
- [ ] 把 `incremental.spec.ts` 的增量断言改为统一 writer 原子/失败/锁测试；删除仅针对 v4 增量的测试；迁移仍需要的 v4 查询测试到 T5 夹具（未完成前标记并记录）。
- [ ] 运行 schema 定向测试 + `pnpm run build` + 改动文件 `lsp_diagnostics`（0 error）。
- [ ] 提交仅限授权后。

## Task 3: tree-sitter 唯一索引路径（1..N 根）

**Depends on:** T1、T2。**Spec:** §4.3、§7.2、§8、§13.1。

**Files:**
- Modify: `packages/tree-sitter/src/index.ts`、`packages/tree-sitter/src/workspace-index.ts`、`workspace-ids.ts`、`workspace-files.ts`、`workspace-packages.ts`、`workspace-manager.ts`、`walk.ts`、`cache.ts`、`resolve.ts`、`tsconfig-paths.ts`、`graph-worker.ts`、`mybatis.ts`。
- Tests: `packages/tree-sitter/tests/workspace-index.spec.ts`、`workspace-resolve.spec.ts`、`index.spec.ts`、`cache.spec.ts`、`resolve.spec.ts`、`mybatis*.spec.ts`（仅受签名/根结构影响的部分）。

**Interfaces:**
```ts
export function indexGraph(scope: CodegraphScope, options: IndexOptions): Promise<GraphBuildResult>
// 1..N 根；返回 per-root coverage/partial、files/symbols/engine/status、manifest 更新时间
class TreeSitterIndexer implements CodegraphIndexer {
  canIndex(scope: CodegraphScope): Promise<boolean>
  index(scope: CodegraphScope, options?): Promise<IndexResult>
}
type ParseCacheKey = `${string}\0${string}` // rootId + 根相对路径；位于统一 store 的 cache/
```
- `indexGraph` 成为唯一索引实现（原 `indexWorkspace` 改名/扩展）：探测每个根（缺失/不可读 → `unavailable`，发布 `partial:true`）；按最深根归属文件；跳过嵌套根子树；合计 `maxFiles`/`autoIndexMaxFiles` 上限；每次调用统一 `writeGraph` 写 unified `status.json`/`manifest.json`；不再有 `roots.length >= 2` 特判。
- `CodegraphIndexer.canIndex` 只收 `CodegraphScope`；`index` 对 1 根与 N 根均走 `indexGraph`。删除 `index.ts` 的单根 `runSync`/`runIndex`、单根 `ensureWatching(projectRoot)`、`autoIndexOnSession` 中“仅单根”分支；auto-index 交给 T9 的统一 manager 目标（T3 先接统一的 `workspace-manager` 路径并保持行为，T9 补引用计数/GC）。
- 缓存键 `(rootId, relPath)`；缓存文件只在 `<storeDir>/<graphId>/cache/`；不写源码根；缓存命中沿用 stat/hash 规则，边/解析全图重建。
- 跨根解析沿用现实现并按 SPEC 第 8 节补齐：每根 tsconfig/jsconfig、workspace package exports、Java 同根优先跨根唯一、SQL 逻辑节点全局 `root_id=NULL`；歧义/越界不猜；导入已解析失败不得走跨根唯一名回退。
- 单根也生成 `<rootId>:<baseId>` 节点与根相对路径；`files`/`unresolved_refs` 等带 rootId。

**Steps:**
- [ ] 在 `workspace-index.spec.ts` 新增失败测试：1 根 scope 建图只写 store（源码根 `.codegraph`/`.structgraph` 无新文件）、2 根跨文件边/节点前缀/根计数正确；根缺失时 `partial:true` 且 coverage `unavailable`；上限超限不写图；已有跨根用例改为统一入口。
- [ ] 运行 `pnpm vitest run packages/tree-sitter/tests/workspace-index.spec.ts`，确认失败。
- [ ] 实现 `indexGraph`（重命名/扩展 `indexWorkspace`），删除单根索引分支与 v4 写入调用；更新 `workspace-manager` 以对任意 scope 调用；统一 `status.json`/manifest 写入。
- [ ] 调整 `index.ts` 的 `canIndex`/`index` 统一走 scope + manager；删除不再使用的 v4 `runSync`/`runIndex`/`ensureWatching` 路径（watcher 相关留给 T9 的 manager 引用计数，但不得保留单根入口）。
- [ ] 更新 `graph-worker.ts`/`walk.ts`/`cache.ts` 的根输入结构与缓存键；单根/多根测试共用同一构建函数；回归跨根 resolver（相对/别名/包/Java/SQL）。
- [ ] 运行上述定向测试 + `pnpm run build` + 改动文件 `lsp_diagnostics`（0 error）。
- [ ] 提交仅限授权后。

## Task 4: sqlite 统一核心读取路径

**Depends on:** T1、T2。**Spec:** §6.2（统一打开）、§7.1、§9.1–9.4（基础操作）。

**Files:**
- Modify: `packages/sqlite/src/database.ts`、`workspace.ts`、`run.ts`、`worker.ts`、`sql.ts`、`index.ts`、`rows.ts`、`queries.ts`（基础操作部分：status/search/node/outline/symbol_at/files/unresolved）。
- Tests: `packages/sqlite/tests/*` 中基础查询/状态/连接池/worker 测试；新建 `packages/sqlite/tests/unified-core.spec.ts`；共享测试夹具 helper（放 `packages/sqlite/tests/fixtures/unified.ts`，仅测试）。

**Interfaces:**
```ts
interface WorkspaceContext { scope: CodegraphScope; graphId: string; roots: readonly RootInfo[]; legacy: boolean; capabilities: GraphCapabilities }
async function openUnifiedGraph(scope: CodegraphScope): Promise<GraphHandle> // 校验 v5/isUnifiedDatabaseV5
function queryTarget(request): { scope: CodegraphScope; paths: WorkspaceGraphPaths } // 无单根分支
// 查询函数签名统一接收 WorkspaceContext（不接收可选 workspace）
```
- 统一打开顺序（SPEC 6.2）：统一图存在 → 严格校验并优先使用（损坏/不匹配抛 `CODEGRAPH_MALFORMED_INDEX`/`CODEGRAPH_UNSUPPORTED_FORMAT`，不回退）；统一图缺失时由 T5 的 legacy 适配层接管单根旧 v4；本任务先为缺失情况返回“未索引”/`CODEGRAPH_UNAVAILABLE`，删除原 v4 打开/池分支。
- `database.ts`：删除 `SUPPORTED_FORMAT_VERSION=4`、`databasePath(root)`（移入 legacy 模块）、`openGraph(root)`、`queryTarget` 的 v4 分支、`GraphPool.acquire(root)`；`GraphPool` 以 `graphId` 为键，路径来自 `workspaceGraphPaths`；`workspaceDatabasePath(scope)` 统一布局。
- `workspace.ts`：`readWorkspaceContext` 返回必选 `WorkspaceContext`；`unindexedWorkspaceScope` 生成统一 scope（roots coverage、legacyAvailable）；删除“无 workspace = v4”语义。
- `queries.ts`：基础操作去掉 `workspace===undefined` / `nodeColumns(db, workspace)` 可选签名，统一输出 `scope`（`kind:'graph'`）、`rootId`/`rootLabel`；排序并列按 rootId/file/line/col；未建统一图时 `status` 返回 indexed:false + scope，其余操作抛错；`search` 默认全根、`root` 过滤；`node`/`outline`/`symbol_at` 规则按 SPEC 9.2。
- `worker.ts`/`run.ts`/`sql.ts`：inline/worker 请求协议统一携带 scope（含 graphId/storeDir/roots），删除无 workspace 分支；worker 内打开同一统一图。
- 本任务暂不迁移关系查询/overview/mapping/config（T6）；但被移除的 v4 分支会使旧 v4 测试临时失败，T5 的 legacy 夹具/适配层恢复它们。

**Steps:**
- [ ] 新建 `packages/sqlite/tests/fixtures/unified.ts` 生成最小统一图（调用 tree-sitter 的 `writeGraph`/公开构建 API），先写 `unified-core.spec.ts` 失败测试：单根/双根图 status 有 scope+根分解、search/files 带根、未建图 status `indexed:false` coverage unindexed partial false、损坏统一库报错不回退、worker 路径结果一致。
- [ ] 运行 `pnpm vitest run packages/sqlite/tests/unified-core.spec.ts`，确认失败。
- [ ] 改 `database.ts` 为统一打开/池/目标；改 `run.ts`/`worker.ts`/`sql.ts` 统一协议；改 `workspace.ts` 必选上下文。
- [ ] 改 `queries.ts` 基础操作去 v4 分支和根标记规则；更新 `rows.ts` 投影。
- [ ] 迁移仍可通过测试夹具调用 v4 写库的测试到 T5 夹具或暂时标注（不得新增 v4 生产路径）；记录待恢复清单。
- [ ] 运行核心/状态/worker 定向测试 + `pnpm run build` + 改动文件 `lsp_diagnostics`（0 error）。
- [ ] 提交仅限授权后。

## Task 5: 旧 v4 只读适配层与重建升级语义

**Depends on:** T4。**Spec:** §6 全节、§7.1（能力）、§9.1、§11（旧图 config 能力）。

**Files:**
- Create: `packages/sqlite/src/legacy-v4.ts`（唯一允许 v4 表结构知识的源码）。
- Modify: `packages/sqlite/src/database.ts`、`workspace.ts`、`run.ts`、`index.ts`、`rows.ts`（与统一查询能力衔接）。
- Create: `packages/sqlite/tests/fixtures/legacy-v4.ts`（冻结 v4 DDL/数据构建器，仅测试使用，可含缺表/缺加速器/坏表变体）。
- Tests: 新建 `packages/sqlite/tests/legacy-v4.spec.ts`；迁移原 `accelerators.spec.ts`、`config.spec.ts` 等 v4 只读用例。
- 集成路径：`packages/tree-sitter/src/index.ts`/`workspace-manager.ts` 确认 indexGraph 从不读写旧图（只在 T7/T9 的 status 探测中调用 `detectLegacyV4`）。

**Interfaces:**
```ts
interface LegacyGraphCapabilities { trigram: boolean; stats: boolean; config: 'available' | 'not-indexed' | 'malformed'; fts: boolean }
async function detectLegacyV4(root: string): Promise<{ path: string; layout: 'codegraph' | 'structgraph' } | null>
async function openLegacyV4(root: string): Promise<LegacyGraph> // { db(readOnly), rootId, rootLabel, capabilities, statusFile? }
// 统一查询层通过 GraphCapabilities 选择 COUNT/LIKE 回退、config 能力；不再判断 v4/v5 格式
```
- `openLegacyV4`：`new DatabaseSync(path, { readOnly: true })`；只允许 SELECT / TEMP 对象；按 SPEC 6.3 用 `CREATE TEMP VIEW` 将 v4 表投影为统一逻辑形状（`nodes`/`files`/`unresolved_refs`/`data_gaps`/`config_*` 等），补合成 `root_id = rootId(root)`；不修改主库 schema，不创建 sidecar/锁/临时文件于源码根。
- 能力：`nodes_trigram`/`nodes_fts` 缺失 → 查询回退原 LIKE/FTS 行为；`sg_graph_stats` 缺失或形状坏 → 回退 COUNT/GROUP BY，未知统计不得当 0；四张 config 表全缺 → `config` 返回 `available:false, reason:'config-not-indexed'`；四表存在但结构坏 → `CODEGRAPH_MALFORMED_INDEX`；缺任一表不当作空配置。
- 旧 sidecar：`status.json`/`last-error.json`/`watch-state.json` 若存在且可读用于 status 展示；绝不写回；无 sidecar 仍可查询，并标明 legacy 可重建升级。
- 打开优先级（SPEC 6.2）在 `run.ts`/统一查询入口实现：统一图存在→校验优先；缺失且 `roots.length===1` 有旧图→legacy 只读；missing 且多根→未索引（`legacyAvailable` 若任一根检测到旧图）；都无→未索引。仅单根 `.codegraph` 优先 `.structgraph`。
- 重建升级：T3 的 `indexGraph` 已只写统一图；本任务加测试证明从旧 v4 单根执行索引后统一图出现在 store，旧 `.codegraph` 文件哈希/mtime/目录清单不变，随后查询 `scope.legacy=false`。

**Steps:**
- [ ] 建 `fixtures/legacy-v4.ts`（冻结 v4 DDL：普通/基础表、可选 trigram/stats、四表 config、legacy `.structgraph` 变体），写 `legacy-v4.spec.ts` 失败测试：只读查询可用且 `scope.legacy=true`/合成根；缺 trigram/stats 回退且统计不谎报 0；缺四表 config `available:false`；坏四表报 malformed；查询前后 DB 哈希/mtime/目录不变；`.codegraph` 与 `.structgraph` 并存选前者；多根目标有旧图也不读取、仅 `status` 返回 unindexed+`legacyAvailable`；统一图损坏时优先报错。
- [ ] 运行 `pnpm vitest run packages/sqlite/tests/legacy-v4.spec.ts`，确认失败。
- [ ] 实现 `legacy-v4.ts`（只读连接、TEMP 视图投影、合成根、能力、旧 sidecar 读取）；在统一查询入口接入打开优先级与能力路由。
- [ ] 把依赖 v4 写库的旧查询测试改为用 `fixtures/legacy-v4.ts` 造旧库；不保留生产 v4 写入路径。
- [ ] 加重建升级集成测试（树索引→统一 store，旧库不动，结果 legacy=false）。
- [ ] 定向测试 + `pnpm run build` + 改动文件 `lsp_diagnostics`（0 error）。
- [ ] 提交仅限授权后。

## Task 6: sqlite 关系查询、overview、mapping 与 config 统一

**Depends on:** T2、T4（T5 能力接口）。**Spec:** §8.3、§9.2–9.5、§11.1–11.2。

**Files:**
- Modify: `packages/sqlite/src/queries.ts`（callers/callees/impact/trace/tests/explain/context/overview/changed/review 查询部分）、`packages/sqlite/src/mapping.ts`、`packages/sqlite/src/config.ts`、`workspace.ts`、`rows.ts`、`worker.ts`。
- Tests: `packages/sqlite/tests/workspace-relations.spec.ts`、`workspace-query.spec.ts`、`workspace-mapping.spec.ts`、`config.spec.ts`、`accelerators.spec.ts`（关系/budget 相关）、`legacy-v4.spec.ts`（补充配置能力）。

**Interfaces:**
```ts
// 所有关系/读取查询必须接收 WorkspaceContext，不得接受 undefined 表示 v4
queryCallers(ctx, request), queryImpact(ctx, request), queryTrace(ctx, request), queryContext(ctx, request)
queryOverview(ctx, request), queryMapping(ctx, request), queryConfig(ctx, request)
// 根过滤语义：search/files/overview/changed/review/config 可过滤；关系遍历不裁剪
// GraphCapabilities.config 决定 available / not-indexed / malformed；统一图恒为 available
```
- `queries.ts` 删除全部 `workspace===undefined` / `!workspace` / `withWorkspaceScope` 可选分支；SQL 只保留统一根列形状（旧 v4 通过 T5 TEMP 视图/能力进入同一 SQL）。
- 关系遍历（callers/callees/impact/trace/tests/explain/context）全图跨根，`root` 不得裁剪；结果每项带 rootId/rootLabel；种子/符号名歧义按 SPEC 9.2 返回候选（带根）。
- `overview` 全图模块按根标识；`root` 过滤时统计该根节点与内部边并标注跨根边不计；mapping 逻辑表/列按 database/table 全局合并，来源项带根，issues 整图计算，`root` 可过滤来源。
- `changed`/`review` 查询侧消费逐根 git 结果（T7 的工具层收集/组合）；affected/tests 来自整张统一图可跨根；hunk/skipped/untracked 带根；`root` 只限制 diff 来源。
- `config.ts` 删除 `workspace===undefined` 及 v4 `hasTable` 探测；统一读四表 + 根过滤 + 根标记；旧 v4 的 `available:false`/malformed 只通过能力参数表达；YAML 不入 files/cache/changed/stale。

**Steps:**
- [ ] 在 `workspace-relations.spec.ts` 写失败测试：A 根声明被 B 根调用/影响/追溯/测试命中；`root` 过滤不裁剪 callers/impact/trace；跨根同名歧义返回候选；overview 按根分组且跨根边说明正确；mapping 表/列跨根合并带来源根；config 同名键不同根隔离、跨根 Java↔YAML 无边；统一 fixture 四表可用；对照 legacy fixture（T5）验证缺表/坏表能力。
- [ ] 运行 `pnpm vitest run packages/sqlite/tests/workspace-relations.spec.ts packages/sqlite/tests/config.spec.ts`，确认失败。
- [ ] 把 `queries.ts` 剩余操作改为必选上下文与统一 SQL；迁移排序/limit/预算根标记；移除 v4 分支。
- [ ] 改 `mapping.ts`、`config.ts`、`worker.ts`/`rows.ts` 的能力路由与根输出。
- [ ] 回归旧只读用例（经 legacy fixture）以及新统一单根/多根用例。
- [ ] 定向测试 + `pnpm run build` + 改动文件 `lsp_diagnostics`（0 error）；此时全量 `pnpm test` 应恢复全绿（T1–T5 收敛窗口结束）。
- [ ] 提交仅限授权后。

## Task 7: tool 统一目标、参数、渲染、源码读取与 prompt

**Depends on:** T1、T3、T4、T6。**Spec:** §4.1、§4.3、§9、§10.1、§10.3（hint）。

**Files:**
- Modify: `packages/tool/src/index.ts`、`schema.ts`、`render.ts`、`output-budget.ts`、`projection.ts`、`source.ts`、`status-hint.ts`、`compose.ts`、`changed-files.ts`、`config.ts`（呈现）。
- Tests: `packages/tool/tests/tool-codegraph.spec.ts`、`workspace-tool.spec.ts`、`status-hint.spec.ts`、`output-budget.spec.ts`、`config.spec.ts`、`workspace-config.spec.ts`、`review*.spec.ts`、`changed*.spec.ts`。

**Interfaces:**
```ts
interface ToolTarget { scope: CodegraphScope; projectPath?: string; explicitProject: boolean }
async function resolveToolTarget(args, exec): Promise<ToolTarget> // project_path → 1 根 scope；否则 session pin/resolveSessionScope
IWorkspaceResolved = { kind: 'graph'; graphId; legacy; legacyAvailable?; roots; partial } // 与 service/结果一致
readStatusHintSync(scope | session): string // 只读统一 store 文件；单根缺失时探测旧 v4
```
- 参数：`project_path` 固定为显式单根**统一目标**（`roots:[abs]`），与 `root` 互斥；`root` 为目标内选择器（rootId/唯一 label）；无 `project_path` 时用会话目标；`codegraph_index` 同样遵守；移除“project_path 走 v4 单根逃生口”的表述与实现。
- 请求构造：对 `ctx.codegraph.query`/`index` 统一传 `scope`（或 `roots`）；删除 `scopedToolContext`/`rewriteWorkspaceRequest` 的 `workspace` 可选改写与各处 `project_path: root` 单根请求分支；对 service 测试替身同步统一形状。
- 失败/状态/索引路径：`readIndexFailure`/`readWatchStateField`/`beginRebuild`/`withFreshness`/`indexTargetKey`/`backgroundRunWanted`/`startBackgroundIndex`/`runIndexJob` 全部按 scope 的统一布局（`workspaceGraphPaths`）或 legacy 只读探测；按 graphId 去重与合并 in-flight；auto-index 的 `maxFiles` 用 `autoIndexMaxFiles` 合计。
- 结果渲染：机器输出所有目标带 `scope`（`kind:'graph'`）与根标记；人类输出根数为 1 时省略根前缀、legacy 时显示“旧格式只读图，运行 codegraph_index 升级”、partial/unavailable 提示；`output-budget`/`render` 不得裁掉 scope/partial/legacy；单根字段与旧测试仅允许预期差异。
- `source.ts` 按结果 `rootId` 定位根的绝对路径并 `ctx.fs.resolve(filePath,{cwd:rootPath})`；`changed-files.ts` 逐根 git、同仓库去重、无 git 标注、每根摘要；review 使用统一图受影响符号/测试（跨根）。`status-hint.ts` 保持同步纯文件读取、无 SQLite；显示 root 数/partial/legacy/失败/watcher。

**Steps:**
- [ ] 在 `workspace-tool.spec.ts`/`status-hint.spec.ts` 写失败测试：单根工具结果带 `scope` 与根标记且人类渲染无前缀；多根 `root` 只过滤枚举、不定向单根、不裁剪 callers；`project_path` 产生单根统一目标并读取该根旧 v4（legacy）；`project_path` + `root` 报参数错误；单根无统一图 hint 提示旧图可升级；多根无图 hint 显示重建；prompt hint 同步不打开 DB；源码读取从另一根按 rootId 成功。
- [ ] 运行 `pnpm vitest run packages/tool/tests/workspace-tool.spec.ts packages/tool/tests/status-hint.spec.ts`，确认失败。
- [ ] 实现 `ToolTarget`/`resolveToolTarget`/请求构造与失败记录路径统一；删除单根/v4 分支和 `workspace` 可选字段。
- [ ] 更新 `schema.ts` 的 scope/结果/参数描述；更新 `render`/`output-budget`/`projection`/`source`/`changed-files`/`config` 呈现。
- [ ] 改造 `status-hint.ts` 同步读取统一 status + legacy 探测（只读 `graphPaths`）。
- [ ] 迁移并运行既定以 `tool-codegraph.spec.ts` 为主的工具测试（含既有测试类型债务的预期适配），定向测试 + `pnpm run build` + 改动文件 `lsp_diagnostics`（0 error）。
- [ ] 提交仅限授权后。

## Task 8: `/codegraph` 命令与 panel（路由 + 客户端）统一

**Depends on:** T1、T7（以及 T6/T9 所需接口）。**Spec:** §10.3。

**Files:**
- Modify: `packages/tool/src/command.ts`、`packages/tool/src/panel.ts`、`packages/tool/src/index.ts`（panel 注入/目标解析如需）。
- Modify: `packages/panel/lib/client.js`（CJS client bundle，无构建步骤）。
- Tests: `packages/tool/tests/workspace-command.spec.ts`、`workspace-panel.spec.ts`；如现无 `panel` 测试则新增静态/路由断言测试（`packages/tool/tests/panel-client.spec.ts` 可读取 client.js 文本断言标签/路由字符串，不启动浏览器）。

**Interfaces:**
```ts
// GET /codegraph/panel/state?sessionId=<id> | ?root=<abs>  — 二者互斥；未知会话不得泄露路径
// 返回统一 { scope, status, failure, watch }（scope 见 CodegraphScopeInfo）
// POST /codegraph/panel/reindex { sessionId } | { root } — 以 graphId 去重，只构建统一图
resolveCommandTarget(invocation): Promise<CodegraphScope> // 与工具同一 session pin/resolveSessionScope
```
- `command.ts`：`status`/`index`/`files` 在统一 scope 上运行，删除 single/workspace 目标分支；status 展示 graphId、根 label/coverage、legacy 提示；files 带根；index 始终构建统一图；单根输出省略根前缀；对旧 v4 单根 `status` 可读，`index` 触发升级。
- `panel.ts`：`sessionId` 与 `root` 互斥；`sessionId` 解析会话目标；`root` 为显式单根目标（统一图优先，缺失可读旧 v4）；未知/无效 `sessionId`/`root` 返回通用错误且不返回路径；reindex 进程内 `Set<graphId>` 去重（替换按 root 去重）；响应含统一 scope；`workspaceStateResult` 改统一命名/路径。
- `packages/panel/lib/client.js`：请求只用当前会话 `sessionId`，失败**不**回退猜测 `root` 路径；按 `scope.kind === 'graph'`、`roots.length` 显示文案：单根保持旧版“图谱 N 符号/未建立/构建中/失败”，多根显示“工作区图谱 · N 个根”，legacy 显示旧图升级提示，partial/unavailable 显示根缺失；reindex 仍禁用重复点击并在完成后重读 state；旧的 `scope.kind==='workspace'`/`dialog.workspaceGraph`/`panel.stateLegacy` 文案统一。
- 路由仍按原前缀规则注册；不新增 CLI、不改 DSH panel API。

**Steps:**
- [ ] 写失败测试：`workspace-command.spec.ts` 覆盖单/多根 status、旧图只读 status+index 升级、files 带根；`workspace-panel.spec.ts` 覆盖 `sessionId` 与 `root` 互斥、未知会话无路径、统一/旧图 state、reindex graphId 去重（连续请求只启动一次）、多根文本；客户端静态断言 `sessionId` 请求、不猜 root、`kind==='graph'` 与新文案。
- [ ] 运行 `pnpm vitest run packages/tool/tests/workspace-command.spec.ts packages/tool/tests/workspace-panel.spec.ts`，确认失败。
- [ ] 实现 command/panel 统一 scope 目标、路由互斥/错误、reindex graphId 去重与 state 结构。
- [ ] 更新 `packages/panel/lib/client.js` 文案与 scope 判断；保持无构建步骤与浏览器 bundle 可加载。
- [ ] 定向测试 + `pnpm run build` + 改动文件 `lsp_diagnostics`（对 client.js 若 LSP 不支持则说明并提供语法/加载检查，如 `node --check`）。
- [ ] 提交仅限授权后。

## Task 9: runtime manager、auto-index、共享 watcher 与 GC

**Depends on:** T3、T5（探测旧图）、T1。**Spec:** §5.3、§10.1–10.2、§13。

**Files:**
- Modify: `packages/tree-sitter/src/workspace-manager.ts`、`packages/tree-sitter/src/index.ts`、`packages/tree-sitter/src/workspace-index.ts`、`packages/tree-sitter/src/watcher.ts`、`packages/service/src/workspace-store.ts`、`packages/service/src/index.ts`（配置默认值）、`packages/tree-sitter/src/config.ts`（如有）。
- Tests: `packages/tree-sitter/tests/workspace-manager.spec.ts`、`workspace-index.spec.ts`（新增生命周期用例）、`watcher.spec.ts`、`packages/service/tests/workspace-store.spec.ts`、`packages/tree-sitter/tests/auto-index*.spec.ts`（按现有命名）。

**Interfaces:**
```ts
class WorkspaceRuntimeManager {
  pin(sessionId: string, scope: CodegraphScope): void       // 引用 +1，启动/复用该 graphId 资源
  release(sessionId: string): void                          // 引用 -1，归零停止 watcher/debounce
  indexExplicit(scope: CodegraphScope, ctx): Promise<IndexResult>
  autoIndex(scope: CodegraphScope, trigger): Promise<void>  // 普通 promise；不注册宿主 job
  ensureWatcher(scope): Promise<void>                       // 成功构建后，按 graphId 共享
  gc(options?): Promise<void>
}
interface WatchState { degraded: boolean; code?: string; at: number; rootId?: string }
```
- **auto-index**：在 `agent/created` 与每轮首个 `agent/pre-step(step===1)` 用统一目标解析并 pin；统一图缺失或 status 超过 `autoRefreshAfterMs` → 后台构建（旧 v4 目标因此自动升级）；失败写该 graphId 的 `last-error.json`，不阻断会话、不发宿主 job；进程内 `lastAutoRun` 防突发；in-flight 按 graphId 合并；超时 `autoIndexTimeoutMs`/abort/卸载中止；候选总数按 `autoIndexMaxFiles` 合计，超限记录错误不发布部分图。
- **watcher**：单根与多根统一由 manager 在成功构建后启动，按 graphId 共享；引用来自 pin/活动 watcher；所有根共享 `maxWatchedDirectories=4000`/`maxWatchedEntries=6000` 预算，超限即整图降级写 `watch-state.json`；空 diff 不调度、成功回调去抖重建当前 graphId；目录缺失/初始化失败记降级；generation 计数防晚到回调；release 归零停止所有监听/定时器。
- **GC**：`workspace-store.ts` 只扫描 store 内 `g-[0-9a-f]{32}`、manifest 合法且身份一致目录；保护活跃 pin、正在构建、watcher 运行中、仍被现有工作区环境引用的根集合；TTL 30 天 + `maxWorkspaceGraphs` 建议 16 的最久未用项；每小时至多写一次 `lastUsedAt`；GC 异常仅日志；绝不触碰源码根下旧 v4/`.codegraph`/`.structgraph`。
- 配置默认值统一：service `maxWorkspaceRoots=8`、`maxWorkspaceGraphs=16`（待确认，见 SPEC 15.4）、`workspaceGraphTtlMs=30d`、`workspaceStoreDir`；tree-sitter `maxFiles=50000`、`autoIndexMaxFiles=8000`、`maxWatchedDirectories=4000`、`maxWatchedEntries=6000`、`autoRefreshAfterMs=600000`、`autoIndexTimeoutMs=900000`。
- 只读根与 store 不可写：探测根可读性而非可写性；store 写失败显式报错，不回落源码根；全部根不可用/空图规则按 SPEC。
- 删除旧单根 watcher/auto-index 入口与 `watch-state` 的 `workspace:${graphId}` 过渡键（统一按 graphId 存于图目录）。

**Steps:**
- [ ] 写失败测试（`workspace-manager.spec.ts`）：单根 auto-index 经 manager 在统一 store 建图；两个 session pin 同一 graphId 共享一个 watcher/一次构建；release 最后一个 pin 停止 watcher；环境换 graphId 后旧 watcher 不服务新图；auto-index 缺失升级旧 v4 单根/失败写 last-error/超时不挂起；共享 watcher 预算超限整图降级；read-only 根构建成功；store 不可写时报错且源码根无 `.codegraph`。
- [ ] GC 测试：只删 store 内可信 `g-*`；保护 pin/build/watch/环境集合；TTL 与 `maxWorkspaceGraphs` 按 lastUsedAt；损坏 manifest/未知目录/根下旧 `.codegraph`、`.structgraph` 永不删；touch 每小时至多一次。
- [ ] 运行 `pnpm vitest run packages/tree-sitter/tests/workspace-manager.spec.ts packages/tree-sitter/tests/watcher.spec.ts packages/service/tests/workspace-store.spec.ts`，确认失败。
- [ ] 实现 manager 的 pin/release/indexExplicit/autoIndex/ensureWatcher/gc 与统一事件接线；把 `index.ts` 的 `agent/created`/`pre-step`/`disposed` 全部接入 manager；删除单根分支与旧 v4 自动路径。
- [ ] 改造 watcher 入口使用 manager/graphId 共享预算与降级记录；调整 `workspace-index.ts` 成功后的 watcher 启停、manifest 更新与 last-error 清理。
- [ ] 补 GC 与配置默认值；更新受影响测试（含 watcher mock 的签名）。
- [ ] 定向测试 + `pnpm run build` + 改动文件 `lsp_diagnostics`（0 error）。
- [ ] 提交仅限授权后。

## Task 10: Spring YAML 配置桥在统一图上的最终接入

**Depends on:** T2、T3、T6。**Spec:** §11。

**Files:**
- Modify: `packages/tree-sitter/src/spring-config*.ts`、`graph-worker.ts`、`workspace-index.ts`、`index.ts`。
- Modify: `packages/sqlite/src/config.ts`（能力/根过滤最终形态）、`packages/tool/src/config.ts`（若 T7 未完成呈现）、`packages/tool/src/schema.ts`（root 参数/结果）。
- Tests: `packages/tree-sitter/tests/spring-config-*.spec.ts`、`packages/sqlite/tests/config.spec.ts`、`packages/tool/tests/config.spec.ts`、新增 `packages/tree-sitter/tests/workspace-spring-config.spec.ts`。

**Interfaces:**
```ts
// 每个根的配置事实带 rootId；根内发现/解析/绑定；无跨根绑定
interface RootSpringConfigFacts { rootId: string; sources: ...; definitions: ...; references: ...; gaps: ... }
// 统一图：config_key 逻辑键 `${rootId}\0${JSON.stringify(key)}`，节点 id `<rootId>:config-key:<json>`
// 配置预算 v1 按整图合计（256 sources / 8 MiB / depth 8 / nest 64 / 200k visited / 50k defs）
```
- 发现/解析/绑定按根隔离：每根只跟随根内 `spring.config.import`/location 字面量目标（必须仍在同根）；`@Value`/`@ConfigurationProperties`/`@Bean` 仅绑定同根 Java；不跨根绑定（v1 明确非目标）。
- 四张 `config_*` 表带 `root_id`、主键根作用域（T2 DDL 已完成）；T3/T10 的 `GraphWriteInput` 始终传根限定事实；`graph-worker` 在每根构建后合并；统一查询 SQL 按 `root` 过滤并带根标记。
- 保留 SPEC-1 不变式：YAML 不入 `files`/`test_files`/缓存/`changed`/`review`/`staleFileCount`；配置节点/边计入统一图 query；超限/语法/结构 gap 按既有错误语义；旧 v4 四表缺失→`available:false, reason:'config-not-indexed'`，坏表→malformed。
- 清理 v4 残留：确认 `replaceSpringConfigFacts`/`configStoreConsistent` 已删除（T2）；`spring-config` 模块不再依赖 v4 `WriteInput`/schema 常量的旧分支；配置查询无 `workspace===undefined` 分支。

**Steps:**
- [ ] 在 `workspace-spring-config.spec.ts` 写失败测试：单根统一图发现 YAML/Java 绑定并 `config` 可用、结果带 root 标记；两个根各有同名 `server.port` 时节点/引用互不合并；A 根 Java 注解不绑定 B 根 YAML；A 根 `spring.config.import: file:../B/...` 不被跟随；YAML 改动不出现在 `files`/`changed`/`staleFileCount`；统一图四表始终存在（无 YAML 也空表）；旧 v4 缺表/坏表能力来自 T5 适配层。
- [ ] 运行 `pnpm vitest run packages/tree-sitter/tests/workspace-spring-config.spec.ts packages/sqlite/tests/config.spec.ts`，确认失败。
- [ ] 给配置输入/节点/边/gap 加 rootId 与根前缀 id；改造发现器/解析器/Java 绑定/合并逻辑按根处理，限制跨根路径；更新预算合计逻辑。
- [ ] 在统一构建流程（`indexGraph`/`graph-worker`）传入每根配置事实；更新 `sqlite/config.ts` 与 tool 呈现的根过滤/标记；清理旧 helper 引用。
- [ ] 迁移 SPEC-1 既有回归测试到统一单根图（保持原语义），保留旧 v4 只读用例经 T5 夹具。
- [ ] 定向测试 + `pnpm run build` + 改动文件 `lsp_diagnostics`（0 error）。
- [ ] 提交仅限授权后。

## Task 11: 双格式残留审计、测试迁移、文档与全量验收

**Depends on:** 全部前置任务（T1–T10）。**Spec:** §12、§14、§15、§16。

**Files:**
- Delete: `packages/tree-sitter/src/schema-v5.ts`（如 T2 未删）；任何仅服务 v4 写入/增量的生产模块（若仍残留）；被替代的旧 v4 专属测试或已无意义的 `incremental.spec.ts` 分支。
- Create: `packages/service/tests/format-convergence.spec.ts`（源码审计测试）。
- Modify docs: `AGENTS.md`、`README.md`、`README.zh.md`、`packages/service/README.md`、`packages/sqlite/README.md`、`packages/tree-sitter/README.md`、`packages/tool/README.md`、`packages/panel/README.md`（如有遗漏的包 README 同步）。
- Tests: 全仓 `packages/*/tests/**/*.spec.ts` 迁移/清理；无新增生产文件。
- 不改：`docs/superpowers/specs/2026-12-28-spring-yaml-config-bridge.md`、`docs/superpowers/plans/2026-12-28-spring-yaml-config-bridge.md`（SPEC-1 历史文档保持原样）。

**Interfaces / 审计规则:**
```ts
// format-convergence.spec.ts 扫描 packages/*/src（排除 tests）源码文本；对每个命中给出文件:行
// 禁止符号（legacy-v4.ts 除外）：CodegraphScopeSingle|CodegraphScopeWorkspace|writeWorkspaceGraph|isWorkspaceDatabaseV5
// 禁止模式（legacy-v4.ts 除外）：kind\s*===\s*['"](single|workspace)['"]|SUPPORTED_FORMAT_VERSION\s*=\s*4
// 允许仅出现在 legacy-v4.ts / layout.ts(定义 graphPaths) / 显式 legacy 探测调用点；审计测试以白名单清单固定，不放松到全仓
// schema.ts 是唯一 SCHEMA_VERSION 写版本（=5）与唯一 CREATE TABLE 主体；schema-v5.ts 不存在
```
- 测试清理：删除/合并 `schema-v5.spec.ts`；v4 增量写入测试改为统一原子/锁/失败保留测试；旧单根行为测试全部迁到统一单根图（期望差异逐项列出）；旧只读用例迁到 T5 夹具；`workspace-*.spec.ts` 去 `kind:'workspace'`/`legacy single-root` 旧断言。
- 文档：`AGENTS.md` 将“single-root v4 / multi-root v5”段落改写为“统一 schema v5 + legacy v4 只读适配”；README 中英及包 README 移除双格式说明，记录存储路径变更（源码根不再生成 `.codegraph`）、旧图只读/重建升级、外部 CLI 限制、`project_path` 语义、推荐默认（16/TTL）。

**Steps:**
- [ ] 先写 `format-convergence.spec.ts` 列出当前残留（预期红），运行 `pnpm vitest run packages/service/tests/format-convergence.spec.ts` 确认能发现残留。
- [ ] 按审计输出清除最后残留分支/导出/文件（T1–T10 应已基本完成，此处只收口）；将白名单限制为 `legacy-v4.ts`、`layout.ts` 定义与显式只读探测。
- [ ] 运行全量 `pnpm test`（`vitest run`），修复所有失败；记录通过/跳过数量与 live-tool 等跳过原因；特别确认 T1–T5 收敛期间标红的旧用例已全部迁移或删除。
- [ ] 运行 `pnpm run build`、`pnpm run typecheck`（同 build）；对 T1–T11 改动过的所有 TS 文件运行 `lsp_diagnostics`，error=0；对 `packages/panel/lib/client.js` 做 `node --check` 并说明 LSP 不适用。
- [ ] 手动/临时脚本验收 SPEC 14 矩阵（不提交临时脚本）：统一单根 store 落盘且根下无新文件；旧 v4 只读哈希不变+重建升级；多根跨根调用/影响；会话切换/GC；panel/command；Spring 根隔离。
- [ ] 性能测量：记录单根与 2 根/约 2000 文件夹具的冷/热构建、search、callers 中位数与内存峰值；对照旧 dual 单根基线（如有）并按 SPEC 14.7 目标判定，写入交付说明。
- [ ] 更新文档；检查 `git status --short` 只含本计划范围文件与既有未跟踪 `.idea/`/SPEC-1 文档；不提交/推送/发布、不重建当前工作区索引、不重启 DSH（除非另获授权）。
- [ ] 汇报中文交付摘要（改动清单、测试/构建/LSP/审计/性能证据、未决默认项与已知限制）。

## Task Summary / Spec Coverage

| 任务 | 核心改动/产出 | SPEC 覆盖 | 主要测试 |
|---|---|---|---|
| T1 | service 单一 scope/会话回退/统一布局；调用方形状适配 | §4、§5、§6 契约、§9.1 | service scope/session/store tests |
| T2 | schema.ts 唯一 v5 writer；删 schema-v5/v4 writer/增量/配置替换 | §6.3、§7、§11.1 | schema 统一 writer/校验/失败测试 |
| T3 | tree-sitter 唯一 `indexGraph`（1..N）；缓存/roots/跨根 resolver | §7.2–7.3、§8、§13 | workspace-index/resolve/cache |
| T4 | sqlite 统一打开/池/worker/基础查询；去 v4 读取分支 | §6.2、§7.1、§9.1–9.4 | unified-core/status/worker |
| T5 | `legacy-v4.ts` 只读适配、能力、打开优先级、升级语义 | §6 全节、§9.1 | legacy-v4 夹具/只读/能力/升级 |
| T6 | sqlite 关系/overview/mapping/config 统一，收敛窗口结束 | §8.3、§9.2–9.5、§11.1–11.2 | workspace-relations/config |
| T7 | tool 统一参数/请求/源码/渲染/prompt；project_path=单根统一目标 | §4、§9、§10.3 | workspace-tool/status-hint/output-budget |
| T8 | command/panel 与客户端 sessionId/graphId 统一 | §10.3 | workspace-command/workspace-panel |
| T9 | runtime manager/auto-index/共享 watcher/GC/上限默认 | §5.3、§10.1–10.2、§13 | workspace-manager/watcher/store |
| T10 | Spring YAML 四表根作用域、根隔离、统一写入/查询/呈现 | §11 | workspace-spring-config/config |
| T11 | 双格式审计、测试/文档收敛、全量门禁/性能/验收 | §12–§16 | format-convergence + 全量 |

**Execution Order:** T1 → T2 → T3 → T4 → T5（恢复全绿）→ T6 → {T7, T9, T10} → T8 → T11。
（T6 后可在文件范围不重叠前提下并行 T7/T9/T10；T8 依赖 T7 的面板/命令目标接口；T11 必须最后执行。）

**Open decisions carried from SPEC §15.4（实施前需用户确认；不阻塞写测试/基础设施，但影响默认值/行为断言）：**
1. 所有新图（含单根）集中存 `DSH_HOME/codegraph/workspaces`，源码根不再生成 `.codegraph`（推荐接受）。
2. `maxWorkspaceGraphs` 推荐 16（原 8）；TTL 30 天。
3. 旧 v4 永久只读保留、重建成功也不自动删除。
4. auto-index 开启时统一图缺失即后台构建（因此旧 v4 自动升级）；可关闭 auto-index 保持旧图只读。
5. `project_path` 语义：显式单根**统一目标**（可读旧 v4），不再是 v4 专用逃生口；与 `root` 互斥。
6. store 不可写时单根也失败不回落源码根；`>maxWorkspaceRoots` 显式报错不裁剪。
7. v1 不做跨根 Spring 绑定；v1 全量原子重写不做原地增量（增量 P1）。

## Self-Review

- **Spec 对齐：** 规格第 1–16 节均有对应任务；§12 的每个文件/符号已分配至 T1–T10，T11 用审计与全量回归兜底；§14 的 14.1–14.7 均列入 T11 步骤。
- **单一格式不变量：** 最终只有 `schema.ts` 一个 writer/DDL、`indexGraph` 一条索引路径、`legacy-v4.ts` 一处 v4 读取知识、service/sqlite/tool/panel 一种 scope 与结果形状。
- **旧 v4 安全：** 测试覆盖只读连接、TEMP 视图、哈希/mtime/目录不变、统一图优先、损坏不回退、多根不联邦、重建升级且旧图未改、GC 不碰源目录/旧 v4。
- **兼容/行为：** 单根结果只增 `scope`/根标记，人类渲染保持原样；关系遍历不被 `root` 裁剪；Spring 四表在所有统一图必备且根隔离；YAML 不入 files/cache/changed。
- **接口命名一致：** `CodegraphScope { roots, graphId, storeDir }`、`CodegraphScopeInfo { kind:'graph', ... }`、`GraphWriteInput`/`writeGraph`/`isUnifiedDatabaseV5`、`indexGraph`、`WorkspaceContext`/`GraphCapabilities`、`openLegacyV4`/`detectLegacyV4`、`ToolTarget`/`resolveToolTarget`、`WorkspaceRuntimeManager`。上述接口为计划契约，实施时如现有代码字段名不同，以保留既有字段为前提做最小改名，并同步全部调用点与测试。
- **已知风险：** T1–T5 为跨包收敛窗口（全量测试在 T5 后恢复绿，不得在中间发布）；依赖现有未提交工作树（执行前先核对 `git status`）；`maxWorkspaceGraphs=16` 等默认值待用户确认；`packages/panel/lib/client.js` 无构建步骤，需以静态/加载检查补充 LSP。
- **提交策略：** 所有任务默认停在未提交工作树；提交步骤（`- [ ] 提交仅限授权后`）只在用户明确授权提交时执行；不 push/发布、不重建当前工作区索引、不重启 DSH。

<!-- END -->