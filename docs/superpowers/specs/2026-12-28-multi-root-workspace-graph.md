# SPEC-2（修订 v2）：单一格式的工作区图谱

**Date:** 2026-12-28  
**状态:** 待用户审批（仅规格修订；不实现、不改 profile/配置、不重建索引、不重启 DSH）  
**取代:** 本文件的 v1《多目录工作区统一图谱》中“单根 v4 / 多根 v5 双格式”的设计。v1 对 DSH 多目录事实、跨根解析、查询语义、会话资格与上限的调研结论仍然有效；凡与本文冲突处，以本文为准。

## 1. 背景、目标与非目标

用户与 lead 确认：DSH 0.4.0 的工作区本质上是多目录模型，单目录只是一个根的普通情形。因此插件不再保留两套写格式与两套读取分支：

**目标**

1. **唯一格式、唯一写入器、唯一索引路径**：任何新图（1 个根或 N 个根）都写成同一套 schema v5 统一图，经同一个 `writeGraph` 与同一个 `indexGraph` 生成。单根是 `roots.length === 1` 的普通目标，不再走 v4 单根代码路径。
2. **单一读取/查询路径**：service、sqlite、tool、command、panel 只理解一种目标（根集合 1..N）和一种统一图结果模型；根标记、scope、歧义、预算对所有目标一致。
3. **旧 v4 只读兼容**：已有的 `.codegraph/codegraph.db`、`.structgraph/structgraph.db` 以及外部 `codegraph` CLI 生成或本插件旧版本生成的 schema v4 图继续可读，但只能通过隔离的只读兼容层；新图不写入源码根，旧 v4 文件不被修改、迁移或删除。任何重建（显式或自动）都生成统一图，之后统一图优先。
4. **保持已批准能力的语义**：跨根相对导入、tsconfig/jsconfig、工作区包名、Java 同根优先/跨根唯一、SQL 逻辑表/列共享、逐根 git changed/review、会话轮首固定、只读根支持、Spring YAML 配置桥（根隔离，v1 不做跨根绑定）继续成立，并在单一格式上实现。
5. **可清理当前工作树**：明确列出当前已实现的双格式路径及删除/合并去向，使后续实施任务可直接执行。

**非目标（v1）**

- 不修改 DSH、不要求 DSH 新增“会话有效根集合”API；不读取 DSH 私有 `environment` 投影或 `dsh-session-environment` 内部字段。
- 不做 v4→v5 落盘迁移、双写、按目录 polling 旧图、把多张独立图在查询时联邦拼接。
- 不允许新图写入源码根（包括只读根、旧 `.codegraph/` 目录）；不自动删除或清理旧 v4 文件。
- 不做跨根 Spring 配置绑定、不新增按单根重建的用户命令、不做多图联邦、不新增独立 CLI。
- 不保留旧 v4 写入/增量优化作为后备；统一图 v1 采用整库原子重写，增量优化列入后续。

## 2. 关键决定摘要

| 主题 | 决定 |
|---|---|
| 格式 | 只有 schema v5 统一图可写；v4 只读兼容。不存在新写入的 v4 图。 |
| 目标 | `CodegraphScope` 只有一种形状：`{ roots, graphId, storeDir }`，`roots` 长度为 1..`maxWorkspaceRoots`（默认 8）。 |
| 单根 | 单根工作区、环境失效回退的 cwd、显式 `project_path` 都产生 1 个根的统一目标与统一图。 |
| 存储 | 所有新图一律存 `<storeDir>/<graphId>/`，默认 `$DSH_HOME/codegraph/workspaces`，可配 `workspaceStoreDir`。不再向 `<root>/.codegraph/` 写任何新图。 |
| 旧图 | 目标只有 1 个根且统一图缺失时，读取该根旧 v4（`.codegraph` 优先于 `.structgraph`）；多根目标不读旧图、不联邦。重建后统一图优先。 |
| 兼容层 | v4 结构知识只存在于 `packages/sqlite` 的旧图只读适配层；查询 SQL/Tool/宿主逻辑不按 v4/v5 分支。 |
| 命名空间 | 所有图都带 `root_id`；节点/配置 ID 前缀 `<rootId>:`；逻辑 SQL 表/列与跨根共享实体保持 `root_id = NULL`。 |
| 配置 | 四张 Spring YAML 配置表是所有统一图（含单根）的必备表并带 `root_id`；旧 v4 配置经兼容层读取。 |
| 结果 | 所有图返回统一的 `scope` 与 `rootId`/`rootLabel`；单根在人类可读渲染中省略根前缀，机器 JSON 的附加字段保留。旧 v4 结果也经同一投影，带 `legacy` 标记。 |

## 3. DSH 0.4.0 事实（核查自安装源码 0.4.0-rc.1）

- 工作区环境（`dsh-workspace`）：`Workspace.defaultEnvironmentId` 指向 `Environment.resources`，为有序且至少 1 个 `{ kind: 'dir', path }`；首项为主目录（`src/types.ts:26-57`）。`environments.setResources` 完整替换资源列表，拒绝空/重复/新目录不存在；UI 保存调用 `workspaces.updateEnvironment`（`src/environments.ts:152-189`、`dsh-client-ui-workspace/README.zh.md:45-51`）。修改对所有会话生效，但已有会话下一轮才采用新目录；改主目录不会移动会话 cwd（README:50,81）。
- Session 有效目录：`dsh-session-environment/src/follow.ts:21-25` 从所跟随环境的资源中去掉 cwd；`directories.ts:16-50` 仅保留存在的目录、排除 cwd 内部目录、保留父目录而删除被包含的子目录。cwd 始终是根之一；目录列表在 `agent/created` 与每轮首个 `agent/pre-step` 读取，轮内固定（`src/index.ts:184-205,235-245`、README:48-53）。**该列表只保存在内部 WeakMap，无公开 API**；插件不依赖它，而是以工作区环境的目录列表 + 会话绑定作为目标依据（第 4 节）。
- 环境变化不写 Session 事件；`environment/change` 只记录环境 id（`dsh-session-environment/src/index.ts:77-128`）。普通会话跟随记录的环境，否则跟随 `workspaceRegistry.resolveBySession(session.id)?.defaultEnvironmentId`；subagent 取 live creator 的记录（`src/index.ts:166-176`）。
- DSH 限制（`dsh-session-environment/README.md:121-131`）：其它目录不提供 AGENTS.md/skills/file views/language servers；Windows process confinement 忽略额外可写目录（file tools 可写，sandboxed shell 不可）；out-of-process child 仅收到 cwd。插件只做代码图谱读取，不改变这些限制。

## 4. 统一目标模型与会话绑定

### 4.1 目标与根集合

- 用户/会话目标是规范化、去重、排序后的根路径列表 `roots[1..N]`（`normalizeRoots`）。图身份由排序后的根集合决定；环境列表重排不改变 graphId。
- 工作区环境 `resources` 中 kind=`dir` 的路径列表（规范化、去重、排序）就是该工作区会话的候选根集合，不再剔除嵌套根：嵌套根仍进入图身份，但文件归属见 7.2。
- **合格的工作区会话**：工作区按 `resolveBySession(session.id)` → 父会话的 `resolveBySession(parentSession)` → `workspaceRegistry.list()` 的默认环境目录匹配（先主目录 `resources[0]` 精确相等，再任一目录包含 cwd；均按 registry 顺序）查找；工作区与环境存在；`session.header.cwd` 精确等于该工作区默认环境的目录之一；根数 1..`maxWorkspaceRoots` → 目标根集合 = 当前默认环境目录集合。DSH 在 `agent/created` 之后才 `workspace.attachSession`，子代理也尚未关联工作区，因此上述回退让新会话和子代理首次 pin 就直接使用工作区图，不先建 cwd 单根图。图谱只认工作区当前默认环境；日志记录的 `environment/change` 不参与选图，旧记录不能让同一工作区分裂出第二张图。
- **其它所有会话**：workspaceRegistry 不可用、找不到工作区、工作区或默认环境被删、cwd 不在目录列表中 → 退化为**仅 cwd 的 1 根目标**（不是退化为 v4）。若 cwd 都不存在则沿用“需要工作区”的错误。
- 环境根数超过 `maxWorkspaceRoots` → `CODEGRAPH_WORKSPACE_TOO_LARGE`，不裁剪、不静默退回单根。
- 轮首固定：在 `agent/created` 与每轮首个 `agent/pre-step`（step===1）解析并 pin；轮内环境改写不切换；pin 记录 `{ graphId, roots, epoch }`。`agent/disposed` 或新 pin 释放旧引用。
- 显式工具参数 `project_path` 选择一个**1 根目标** `[project_path]`，不套用会话环境，也不受 `root` 混用；它与 `root` 互斥。`root` 只是目标内的根选择/定位器（4.3）。

### 4.2 目标查询与保留字段

- 工具、`/codegraph` 命令、panel 都使用唯一入口 `resolveSessionScope`/pin 获得目标；auto-index 使用同一目标；不得各自从 cwd 猜多根。
- 子代理按父会话或 cwd 目录匹配共享父工作区图，无需等待自己的 `environment/change`。该私有注册表访问及 DSH 未来变更风险见第 15 节。
- 会话 pin 的释放/替换、watcher 引用计数、后台构建取消均以 graphId 为键（第 10 节）。

### 4.3 统一 `CodegraphScope` 与请求

```ts
interface CodegraphScope {
  readonly roots: readonly string[]   // 规范化绝对路径，1..maxWorkspaceRoots，排序去重
  readonly graphId: string            // g-<sha256(domain + sorted rootIds) 前 32 hex>
  readonly storeDir: string           // 已解析的图存储根目录
}
```

- `rootId(path) = 'r-' + sha256(normalizedKey).slice(0,32)`；`graphId` 域名保持 `codegraph-workspace-v1`，输入是**所有**目标根（含单根）排序后的 rootId。
- 删除 `CodegraphScopeSingle`/`CodegraphScopeWorkspace`、`kind: 'single' | 'workspace'`。单根也带 graphId 与 storeDir。
- service 请求保留 `projectRoot?: string` 作为旧调用兼容别名（规范化为 `roots: [projectRoot]`），与 `roots` 互斥；所有 provider/indexer 收到的请求都带规范化 `scope`。新的 provider/indexer 签名只接受 `CodegraphScope`，不再接受裸 `string`。
- `root?: string` 为目标内选择器（rootId 或唯一 label）；`path` 默认根仍是会话 cwd 对应根，直接调用 service 且带根相对路径却无 `root` 时若目标根数 >1 返回 `CODEGRAPH_ROOT_REQUIRED`。单根目标无需 `root`，即使省略也唯一定位。
- 错误码 `CODEGRAPH_ROOT_REQUIRED`、`CODEGRAPH_ROOT_AMBIGUOUS`、`CODEGRAPH_WORKSPACE_TOO_LARGE` 保留；旧错误码含义不变。

## 5. 存储布局与图生命周期

### 5.1 唯一新图布局

所有新图（1..N 根）位于 `<storeDir>/<graphId>/`；默认 `workspaceStoreDir = $DSH_HOME/codegraph/workspaces`（未设 `DSH_HOME` 时 `~/.dsh/codegraph/workspaces`），可由 service 配置覆盖。图形目录内：

| 文件 | 用途 |
|---|---|
| `codegraph.db` | 统一图 schema v5；唯一数据权威。 |
| `status.json` | 统一索引状态（含 graphId、roots、coverage/partial、引擎/计数/时间）；在 DB 原子发布之后写入。 |
| `last-error.json` | 最近一次失败（source: auto/tool/watch）。 |
| `watch-state.json` | watcher 降级/状态。 |
| `manifest.json` | 图身份与生命周期：`format: 5`、`graphId`、规范化 `roots[{rootId,label,path}]`、`createdAt/lastBuiltAt/lastUsedAt`。 |
| `cache/extractions.json` | 按根隔离的解析缓存（键含 rootId 与根相对路径）。 |
| `.graph.lock` | 构建锁。 |

- 新图绝不写入源码根；只读根也能被索引（全部写操作在 storeDir）。源码根内只读旧 v4 文件仍保持原样。
- 不再新增任何 `<root>/.codegraph/` 或 `.structgraph/` 文件；这两个目录名只作为旧图读取位置，并仍在索引排除列表内。
- 新图的 status/失败记录/watcher 状态/缓存/panel/prompt/命令/GC 路径都由统一布局函数生成，禁止再通过 `graphPaths(root)` 拼新写路径。`graphPaths` 只保留为旧 v4 只读定位器。

### 5.2 身份与标签

- rootId/graphId 公式见 4.3；`workspace_meta.graph_id` 与 `graph_roots` 必须能重算出同一 graphId，否则视为损坏/不匹配并报错。
- root label：取规范化根路径 basename；同一 graphId 内冲突时按规范根顺序追加 `-2`、`-3`…；label 只用于展示与人类参数，机器身份用 rootId/graphId。
- 单根图的 label 仍是该根 basename；根集合只有一个元素时展示层可省略它。

### 5.3 生命周期与 GC

- 环境增/删目录 → 新 graphId，下一轮首步 pin 新图；旧图在其最后一个 pin/构建/监听引用结束后才可被 GC。环境重排 → 同 graphId。文件内容变化 → 同 graphId 重建。
- 保护中的图：当前活跃 pin、正在构建、watcher 正在运行、以及（若可同步获取）仍被现有工作区环境引用的根集合。释放最后一个引用后停止该图 watcher（第 10 节）。
- GC 在插件启动、成功构建后、显式构建前运行；只扫描 `<storeDir>/g-[0-9a-f]{32}` 且 manifest 可信、校验图身份一致的目录。删除前重新确认未受保护、超过 `workspaceGraphTtlMs`（默认 30 天）或超过 `maxWorkspaceGraphs`（默认推荐 16，见 13 节）的最久未用项（按 `lastUsedAt`）。
- `touchLastUsed` 每图至多每小时写一次；GC 失败只记录日志，不阻断查询/构建；绝不删除/修改源码根下旧 v4 文件或其它非本插件拥有的目录。
- 回退到 cwd 单根时也生成/复用该 cwd 单根的统一图（其 graphId 由该根单独决定）；它可能与此前某多根图不同。不会因为回退而读取某张旧多根图。

## 6. 旧 v4 只读兼容与打开/升级语义

### 6.1 旧图范围

- 旧 v4 图指本插件旧版本或外部 `codegraph` CLI 生成 `PRAGMA user_version=4` / schema v4 的数据库，位于 `<root>/.codegraph/codegraph.db`，或仅存在旧布局 `<root>/.structgraph/structgraph.db`。
- 同一根优先按既有 `graphPaths(root)` 规则定位：存在 `.codegraph` 目录时使用 `.codegraph/codegraph.db`；否则存在 `.structgraph` 目录时使用 `.structgraph/structgraph.db`；否则无旧图。规则与原单根布局兼容（`.codegraph` 优先于 `.structgraph`）。
- 旧 v4 文件永远只读；插件不升级其 schema、不写 sidecar、不建锁、不移除旧图。外部 CLI 仍可读取其 `.codegraph` 图，但看不到统一图。

### 6.2 打开/选择顺序（唯一规则）

对已解析的目标 `scope`：

1. **统一图存在**（`<storeDir>/<graphId>/codegraph.db` 存在）：打开并严格校验统一 schema v5、graphId、root 集合一致性。通过则使用统一图，旧 v4 即使同时存在也不参与。不通过（损坏、版本不符、身份不符、缺表）→ 明确错误（`CODEGRAPH_MALFORMED_INDEX`/`CODEGRAPH_UNSUPPORTED_FORMAT`），**不回退旧图、不当作未索引**。
2. **统一图不存在、`roots.length === 1`、该根有旧 v4 图**：仅 `status` 与只读查询打开旧图适配层（6.3）。有效统一图缺失不是错误：旧图可读时结果 `scope.legacy = true`，提示用户重建以升级；旧图损坏/不兼容则报错。
3. **统一图不存在、`roots.length >= 2`**：不读取任何旧图、不做跨根拼接。`status` 返回 `indexed:false`，roots coverage 均为 `'unindexed'`、`partial:false`；若任一根存在旧 v4 图，`scope.legacyAvailable = true`（提示可重建升级）；其它操作抛 `CODEGRAPH_UNAVAILABLE`。
4. **两者都没有**：`status` 返回 `indexed:false`，roots coverage `'unindexed'`、`partial:false`、`legacy:false`；其它操作抛 `CODEGRAPH_UNAVAILABLE`。只有 status sidecar 存在但无 DB 不算已索引。

未建立统一图的时间不会因返回 `unindexed` 而丢失旧图可读性：单根目标仍可在规则 2 下读旧图；一旦新图成功发布，规则 1 永远优先。

### 6.3 旧 v4 只读适配层（实现约束）

- 位置：仅在 `packages/sqlite` 内新增独立模块（建议 `src/legacy-v4.ts`），是**唯一**允许包含 v4 schema/表差异知识的地方；service/tree-sitter/tool/tree-sitter 查询逻辑不得出现 `v4` 分支。
- 打开方式：`node:sqlite` 以 `readOnly: true` 打开旧 DB；禁止写事务、写锁、PRAGMA 写入、文件创建/改名。通过连接级 TEMP 视图把 v4 表投影为统一表形状（为每行补单一合成 `root_id = rootId(root)`，缺失的根列/视图按静态能力提供），再交给同一套统一查询 SQL。SQLite 的 TEMP 对象优先于同名 main 表且不写主库（已用本机 SQLite 验证；计划步骤中保留只读回归测试）。
- 合成根：root = 该根规范路径，rootId = `rootId(root)`，label 按 5.2；所有节点/文件/根标记字段由该合成根填入。
- 能力描述：适配层向统一查询层提供 `GraphCapabilities`（至少：trigram/FTS 加速是否可用、`sg_graph_stats` 是否可用、SPRING 四表是否齐全且可读）。查询层只按能力选择查询路径（例如缺统计时回退 COUNT），这是对旧图可选对象的兼容，不是 v4/v5 格式分支；统一图总是要求全部表与能力存在。
- 旧 v4 的既有兼容规则必须保留：缺 `nodes_trigram`/`sg_graph_stats` 使用原回退扫描与计数，绝不把未知统计当 0；四张配置表全缺 → `config` 返回 `available:false, reason:'config-not-indexed'`；四表齐全但结构坏 → `CODEGRAPH_MALFORMED_INDEX`；缺任一表或列不得假装空配置。YAML 未入 files/cache/changed 的旧语义由旧库已有事实决定。
- 旧 v4 的状态：优先使用旧 `status.json` 的统计/新鲜度/失败/watcher 信息（若存在且可读）；没有有效 sidecar 时仍允许查询旧 DB，并在 status 中标注“旧格式只读图，重建可升级”。状态文件不写入源码根。
- 结果模型：旧图结果与统一图使用同一投影与 `CodegraphScopeInfo`（`legacy: true`，roots 仅该一根，coverage `indexed`，partial false）；节点/文件同样带合成 rootId/rootLabel。旧结果因此新增 `scope` 与根标记（只增字段，不删改旧字段含义）；单根渲染规则见 9.3。

### 6.4 重建即升级

- `codegraph_index`、auto-index、watcher 触发的重建、panel 的 reindex 都只为目标 `roots` 构建新的统一图并写入 store；绝不尝试就地修改旧 v4，也不先把旧 v4“拷成统一图”。
- auto-index 的新鲜度判定只认统一 `status.json`：统一图不存在即视为需要构建（即使旧 v4 很新）。因此默认开启 auto-index 时，下次会话创建/轮首会自动升级；关闭 auto-index 时可一直只读使用旧图，直到显式重建。
- 构建失败时旧统一图（若有）保持不变；若只有旧 v4，旧图仍可读，失败记录位于统一 store 的 `last-error.json`。
- 升级后旧 v4 仍留在源码根（不自动清理）；这是用户可自行删除的遗留文件。回滚到不理解统一图的旧插件版本时，旧插件仍能使用旧 v4（回滚不影响旧文件）。

## 7. 统一 schema v5 与唯一写入器

### 7.1 版本与表结构

- 统一图版本为 **schema v5**：`workspace_meta` 含 `schema_version=5`、`graph_id`、`format='codegraph-workspace-v1'`；`PRAGMA user_version = 5`。版本号 5 只表示统一格式；v4 只读，不再有“单根 v4 读取分支”。
- 所有统一图都包含且只包含同一组必需表（由 `packages/tree-sitter/src/schema.ts` 拥有 DDL）：
  - `nodes`、`edges`、`files`、`test_nodes`、`test_files`、`file_issues`、`unresolved_refs`、`data_gaps`、`nodes_fts`（及所需触发器）、`nodes_trigram`（FTS5 trigram 及三组触发器）、`sg_graph_stats`；辅助索引按阈值/加速器规则创建。
  - `graph_roots(root_id PK, path UNIQUE, label UNIQUE, position, available, unavailable_reason, file_count, symbol_count)`，至少 1 行，顺序为规范根顺序。
  - `workspace_meta(key PK, value)`。
  - `sg_root_stats(root_id PK, files, nodes, edges, unresolved_refs, data_gaps, …)`，供状态/overview 根分解；与 `sg_graph_stats` 都由写入器维护并被校验，未知统计不得当 0。
  - Spring YAML 四表 `config_sources`、`config_definitions`、`config_references`、`config_gaps`（见第 11 节）**每次建库必须创建**，即使目标是单根且没有 YAML。
- 根命名空间：
  - `files`、`test_files`、`file_issues` 增加 `root_id TEXT NOT NULL`；主键分别为 `(root_id, path)`、`(root_id, path)`、`(root_id, path, reason)`；`path` 是根相对 POSIX 路径。
  - `unresolved_refs` 增加 `root_id TEXT NOT NULL`；`data_gaps` 增加 `root_id TEXT NULL`（文件内 gap 非空，逻辑数据层全局 gap 可空）。
  - `nodes` 增加 `root_id TEXT NULL`：文件内节点、`config_key` 节点均为非空所属根；只有文档列出的全局逻辑节点（SQL `table:<database>:<table>`、`column:<database>:<table>.<column>`）为 NULL。
  - `test_nodes` 通过 node_id 关联；`edges` 不存根列，端点决定来源，跨根边由端点 rootId 不同体现，不新增边种类。
  - `nodes_fts`/`nodes_trigram` 是外容表并保持 INSERT/UPDATE/DELETE 三组触发器，整库构建后重建 FTS 索引。
- 完整性：`isUnifiedDatabaseV5`（原 `isWorkspaceDatabaseV5`）定义唯一权威校验：必需表/列/主键/触发器/索引、恰好一行 sg_stats 与 sg_root_stats 形状、config 四表齐全、graph_roots 非空且与 graphId 一致、节点 root_id 归属合法。缺任一项即不合法；不试图兼容残缺 v5。

### 7.2 文件归属与根命名空间

- 每个已索引文件是 `(rootId, relPath, physicalPath)`。按根遍历；根目录互相包含时，同一物理文件只归属**最深（规范路径最长）的已列出根**，祖先根遍历跳过该子树。其它情况每个物理文件出现一次。根集合身份仍包含所有列出的根（含嵌套根）。
- 文件宇宙提供 `physicalPath -> (rootId, relPath)` 唯一映射，供 resolver 与源码读取。
- 节点 ID：文件内节点先按根相对路径计算与旧 v4 相同的 base id，再加前缀 `<rootId>:<baseId>`（例如 `r-<hex>:src/app.ts:12:0`）；同名文件/符号在不同根不冲突。`config_key` 节点 ID 同样根前缀。SQL 逻辑节点不加根前缀、`root_id IS NULL`。未来新增全局节点必须显式列名并具备唯一 ID。
- 所有对外路径字段（`path`/`file`/hunk 路径等）对统一图一律是根相对 POSIX；顶层 `scope` 与项上的 `rootId`/`rootLabel` 给出位置。源码读取（`source.ts`、context/review snippet）按结果携带的 rootId 查根的规范路径，不用 cwd 猜。
- 单根情况也遵守同样命名空间（rootId 前缀、root_id 列），不为单根特判 ID 或建表；这样从单根环境切换到多根或反之不需要任何迁移。

### 7.3 唯一写入器

- `packages/tree-sitter/src/schema.ts` 只有一套 `SCHEMA_VERSION = 5`、DDL、校验与 `writeGraph(databasePath, input)`（由现 `writeWorkspaceGraph` 合并而来）；`schema-v5.ts` 合并/删除，不再有两个 schema 文件。
- 输入包含：roots、根限定 files/nodes/edges/unresolved/gaps/test 数据、统计、以及根限定的 Spring config 事实。写入器自己维护 `graph_roots`、`workspace_meta`、`sg_*_stats` 与 FTS/trigram。
- 写入协议：`.graph.lock` 内建临时数据库 → 单事务写入全部数据 → 校验（表/触发器/统计/根/引用一致性）→ 关闭并原子改名替换 `codegraph.db` → 写 `status.json`。失败回滚并保留旧图与旧状态；成功后清理临时文件。
- 删除 v4 的 `writeGraph`、`tryIncrementalWrite`、v4 DDL/`REQUIRED_INCREMENTAL_TABLES`、`replaceSpringConfigFacts` 与所有 v4 写入专用分支；统一 writer v1 不做原地增量写入（列为 P1）。v4 增量/校验测试若不是转为统一 writer 原子/锁/校验测试，则删除。
- 任何构建（单根/多根/auto/watch/显式）只调用这一 `writeGraph`；没有 fallback 写 `.codegraph/` 或 `.structgraph/`。

## 8. 跨根解析（对 1..N 根统一适用）

### 8.1 来源优先级与文件宇宙

- 每个文件由 `(rootId, relPath, physicalPath)` 标识；相对导入与配置映射先求物理绝对路径，再经文件宇宙映射目标根；目标可属于同根或另一个根。
- 解析顺序：显式相对/绝对路径 → 导入文件**所属根**的 tsconfig/jsconfig 别名 → 工作区包名 → 既有同根/唯一名回退规则。
- 每条边只在目标文件/声明唯一确定时发出。歧义、越界（逃出所有列出的根）、落在排除目录、不支持条件、动态/运行时路径 → 不猜，不产生边；不把跨根同名文件当作相对导入回退。

### 8.2 相对导入、别名与工作区包

- 相对导入以导入文件物理路径为基，跨根不相邻、不同盘符均按真实路径工作。
- 每个根只读**自己根目录**的 `tsconfig.json`/`jsconfig.json`：沿用 JSONC、`extends` 链（相对/绝对文件、已安装包、数组、循环保护）、后配置整体替换 `paths`、`baseUrl` 相对声明配置解析。别名目标/baseUrl 升级为绝对路径后经文件宇宙映射，可命中其它根；不向上越根搜索新配置，不借别根别名表。
- 工作区包索引扫描各根内 `package.json`（跳过 node_modules/排除目录）：读取 `name`、入口字段。同名包出现在多处 → 歧义。只解析到列出的根内包，不读第三方 node_modules 源码。
- 第一版入口子集：`exports` 字符串、条件对象（优先级 `types`、`import`、`default`、`require`）、`"."` 与简单子路径/`*`；其次 `types`/`typings`/`module`/`main`；再做 TS/JS 后缀与 index 探测。数组回退/复杂条件/未声明子路径不解析。

### 8.3 Java、其它语言与 SQL

- Java package/class/nested/static import 与通配包导入：先在导入文件同根内按既有规则解析，同根命中即用；同根无命中时仅当跨全部根唯一匹配才连边；多个根命中同一全限定类或通配包多类 → 歧义，不发边。不新增 Maven/Gradle 源根猜测。
- 其它语言沿用现有按语言导入规则；跨根支持限于显式可确定的文件宇宙映射，未支持规则保持保守。
- 调用解析优先级保持仓库原则：import 解析优先；同文件词法；同根内唯一名；跨根唯一名。若同根内已唯一命中则不选跨根同名定义；跨根多个候选不发边。
- SQL/MyBatis/JPA 逻辑表/列 `table:<database>:<table>`、`column:<database>:<table>.<column>` 保持工作区级唯一、`root_id IS NULL`，不同根的 statement/entity 命中同一数据库组时连到同一逻辑表，因此影响分析可穿过表/列。statement/entity/mapper 源码节点按根命名；`sqlDatabases` include glob 按各文件所属根的根相对路径匹配，`defaultDatabase` 全局。
- Spring YAML 配置事实不共享：见第 11 节。

## 9. 统一查询语义与结果

### 9.1 结果封装

所有结果（统一图与旧 v4 适配）使用同一 `scope`：

```ts
interface CodegraphScopeInfo {
  readonly kind: 'graph'
  readonly graphId: string
  readonly legacy: boolean              // true 当且仅当由旧 v4 只读适配层提供
  readonly legacyAvailable?: boolean    // 仅未建立统一图且 status 返回 indexed:false 时：目标中检测到旧 v4 图，提示可重建升级
  readonly roots: readonly {
    readonly id: string
    readonly label: string
    readonly coverage: 'indexed' | 'unindexed' | 'unavailable'
    readonly reason?: 'missing' | 'unreadable'
  }[]
  readonly partial: boolean
}
```

- 所有节点/文件/边端点/关系项/affected/测试/hunk/配置项都带 `rootId` 与 `rootLabel`；`outline`/`symbol_at` 等定位结果同样带。旧 v4 结果也带合成根的标记。
- 顶层 `scope` 命名空间已取消 `kind:'workspace'` 与“单根结果不带 scope”的差异：单根、多根、旧图都带 scope。旧调用方读取既有字段保持可用；新增字段均为附加。
- 未建立统一图且无旧图可读时，`status` 返回 `indexed:false` + scope（roots coverage `'unindexed'`、partial:false、legacy:false）；其余操作抛 `CODEGRAPH_UNAVAILABLE`。多根下存在旧图时 scope 额外 `legacyAvailable:true`。
- 统一图存在但部分根在构建时缺失/不可读：图可发布，scope 标 `partial:true` 与对应根 coverage `'unavailable'` + reason；构建后根从磁盘消失不影响已有图读取，直到下次重建按 10.1 处理。

### 9.2 根选择器、路径与符号歧义

- `root` 取值 rootId 或唯一 label；label 重名需用 rootId，否则错误。`root` 有两种语义：
  - **定位**（`node`/`outline`/`symbol_at`/`tests`/`explain` 等对路径/文件/行的操作，以及关系查询的种子定位）：根相对路径相对于 `root`；单根省略即唯一根；多根裸路径由工具层默认补会话 cwd 根，直接 service 调用缺 `root` 报 `CODEGRAPH_ROOT_REQUIRED`。`root` **不是关系遍历过滤器**。
  - **过滤/枚举**（`search`、`files`、`overview`、`changed`/`review` 的 diff 选择、`config`）：结果限制到该根；`path`/pattern 仍相对该根。
- 纯节点 ID 自带 rootId，不因 `root` 改变目标；若同时给 `root` 且与 ID 的根不一致 → 参数错误。符号名不是 ID：跨所有根解析，唯一命中才可用；多个根/多个位置命中 → 返回歧义候选（带 rootId/rootLabel/路径/行），不偏向 cwd。
- 关系遍历（`callers`/`callees`/`impact`/`trace`/`tests`/`explain`）始终沿整张统一图跨全部根，从 A 根出发必须能找到 B 根调用者/受影响者/测试；根选择器不能裁剪它们。`trace` 两端分别解析，候选可来自不同根。

### 9.3 各操作行为

| 操作 | 统一图行为（1..N 根一致） |
|---|---|
| `status` | 未建图 → `indexed:false` + coverage；旧图只读 → 索引摘要 + `scope.legacy:true` + 升级提示；统一图 → 全图计数、根分解、coverage/partial、watch/failure、schema/indexedAt。 |
| `search` | 默认全部根；相关度全局排序，分数并列按 rootId/file/line 稳定；`root` 过滤可限定；`path` 根相对（单根默认）；跨根同名不合并。 |
| `node`/`outline`/`symbol_at` | 按 ID 或符号/路径+行定位；规则见 9.2；结果带根。 |
| `callers`/`callees`/`impact` | 沿全图（含跨根与 SQL 数据边）遍历；结果每项带根；impact 的风险摘要为全图统计，不以单根保证。 |
| `trace`/`tests`/`explain` | 同图遍历，允许跨根；定位歧义报候选；候选/路径节点带根。 |
| `context` | 入点按任务跨全部根检索；相关符号和源码可跨根；源码按所属根路径读取，根不可用跳过并告警；预算全局。 |
| `overview` | 全图汇总，模块按根标识（label/rootId + 路径），hub 全局排名；`root` 过滤时统计该根节点及内部边并明确标注跨根边不计入。 |
| `files` | 列出所有根已索引文件，带根；`root`/pattern 过滤，路径不跨根歧义。 |
| `changed`/`review` | 逐根收集 git diff（9.4），hunk/affected/tests 统一图跨根；结果带根。 |
| `mapping` | 逻辑表/列全图合并，来源项带根；`database`/`symbol` 过滤沿用；issues 按逻辑数据库计算；`root` 可过滤来源。 |
| `config` | 见第 11 节，根隔离，`root` 可过滤。 |
| `unresolved` | 按根记录与展示（带根）；统计为全图，overview/status 可按根分解。 |
| `codegraph_index` | 总是为当前目标整体构建统一图（1..N 根）；不支持只重建单根；返回各根覆盖/上限结果并触发升级。 |

### 9.4 排序、预算、渲染

- 排序：搜索保持相关度/评分序，并列按 rootId/file/line/col 稳定；files/overview 模块按规范根顺序、rootId、路径；关系遍历保持现有边/节点序，跨根并列按 rootId/file/line/col 稳定。
- 预算：`limit` 与渲染字符预算由目标全部根共享，不做按根配额（列 P1）；截断标志说明总量/省略数；`scope`、`partial`、根 coverage、legacy 提示永远不被预算/裁剪器吞掉。
- 机器结果对所有目标包含 scope 与 rootId/rootLabel；人类可读渲染（tool render、命令、panel、prompt）在根数为 1 时省略 `[label] ` 前缀、视觉与旧单根一致，但保留 scope/legacy/partial 提示；根数 >1 时位置显示 `[<rootLabel>] <root-relative path>:<line>`。
- legacy 结果在状态/提示中明确显示“旧格式只读图，运行 codegraph_index 升级”；不使用“未建立”误导。

### 9.5 changed / review 逐根 git

- 使用 `GitSpawnPort`（禁止直接 `child_process`），对每个根以自身为工作目录运行现有 changed/review 逻辑；`rev-parse --show-toplevel` 识别仓库归属与相对前缀，仅收集归属该根的路径（排除被更深嵌套根拥有的路径）。
- 同一仓库多个根各出自己部分不重复；不同仓库各自 diff；无 git/无仓库/不可读根标 `gitUnavailable` 及原因并继续；全部不可用保留整文件回退语义并标注。
- 输出按规范根顺序再根相对路径排序；`skipped`/`untracked` 带根。`review` 映射到统一图声明，受影响调用方/测试可跨根；配置根过滤时只取该根 diff。截断保留每根摘要。

## 10. 运行时表面

### 10.1 索引器与 auto-index

- 仅一个索引实现：`CodegraphIndexer.canIndex(scope)`/`index(scope)` 只接受统一 `CodegraphScope`；单根也只是 roots 长度 1。root 数、根可用性探测、最深根归属、候选上限、解析、resolver、writer 全部走同一流程，不再存在 `single` 分支、`ensureWatching(root)` 单根路径或 `runSync` v4 路径。
- 自动索引：`agent/created` 与每轮首个 `agent/pre-step` 解析并 pin 目标；统一图缺失或 `status.indexedAt` 超过 `autoRefreshAfterMs` 才后台构建（普通 promise，不注册为向对话回报的宿主 job）。失败写入该图 `last-error.json`，绝不影响会话创建。统一图不存在即触发构建，因此自动把旧 v4 目标升级；auto-index 关闭时旧图保持只读可用。
- 按 graphId 合并 in-flight 构建；同一进程记录上次自动运行时间防止突发重复；pin 从一个 graphId 换到另一个时，旧目标无引用后可 abort，旧构建完成也不得写入新图的状态/错误。`autoIndexTimeoutMs` 与卸载 abort 保留；自动候选数上限为全部根合计 `autoIndexMaxFiles`，超限不发布部分图并记录可读原因。显式构建用全部根合计 `maxFiles`。
- 根缺失/不可读：探测后作为 `unavailable` 根发布并标 `partial:true`；全部根不可用或无文件时按上限/空图规则明确处理（可发布空覆盖但不伪造全量）。候选总数在遍历早期估算/限制，超限不写入新图。
- 缓存键 `(rootId, relPath)` 存于统一图目录 `cache/`；缓存复用 mtime/size 或 hash 规则沿用既有实现，节点/边仍全图重建。

### 10.2 监听（watcher）

- 每个 graphId 由一个共享 manager 管理一个 watcher（由 pin 引用计数）；watcher 在成功构建后启动，只监听当前 target 的所有根（跳过更具体嵌套根子树与排除目录）；单根也走同一路径。
- 监听经 `ctx.fs` 与一目录一 watch/快照 diff 策略；回调无文件名，diff 非空才触发该 graphId 整图去抖重建；空 diff 不调度，避免自身写 store 引发循环。
- 所有根共享 `maxWatchedDirectories`/`maxWatchedEntries` 预算；超出即整图 watcher 降级并写 `watch-state.json`（不部分监听冒充实时）；目录不可用/初始化失败记录降级原因，不使查询不可用，可显式重建。
- 根集合改变导致新 graphId：旧图 watcher 不再服务新目标；新目标由轮首构建/挂载。pin 引用归零时停止全部目录监听与 debounce 定时器；晚到的初始化回调按 generation 自行关闭。

### 10.3 prompt hint、命令、panel

- **prompt hint**（`status-hint.ts`）：保持同步、纯文件读取、无 SQLite。按会话 pin/公共解析同步读取目标统一 `status.json`；不存在时检测单根旧 v4 图并提示只读/可重建升级；多根无图提示重建。展示根数、partial、不可用根、失败/watcher 信息；环境回退单根时提示单根目标。
- **`/codegraph` 命令**：在调用会话的统一目标上执行 `status`/`index`/`files`；`status` 显示根 label、coverage、graphId、legacy 提示；`files` 带根；`index` 总是构建统一图。仅 1 个根时输出省略根前缀，不另走单根实现。
- **panel 路由**（`panel.ts`）：`GET /state?sessionId=` 返回该会话目标的统一状态（含 scope、roots/coverage、legacy、failure/watch）；`GET /state?root=` 保留为显式单根目标（走同一 status 规则：统一图或旧图只读），不再限定“只读 v4”。`sessionId` 与 `root` 同时给出为参数错误；未知会话不得泄露路径。`POST /reindex` 以 graphId 作进程内去重键，总启动统一图构建（对旧 v4 即升级）。
- **panel 客户端**：仍以当前会话 `sessionId` 请求，失败不回退到猜测路径；展示 `scope.roots.length > 1` 时的“工作区图谱 · N 个根”、单根保持原样；legacy/partial/unavailable 有明确文案；构建中禁用重复点击，响应 `scope.kind==='graph'`。

## 11. 与 Spring YAML 配置桥（SPEC-1）的统一与共存

### 11.1 统一模型

- SPEC-1 已定义的四张表——`config_sources(path, origins_json, status)`、`config_definitions(id,key,file_path,line,column,document,file_profile,on_profile_json)`、`config_references(id,source_node_id,target_node_id,binding_kind,match_kind,lookup,file_path,line,column)`、`config_gaps(id,kind,file_path,line,column,detail)`——在统一 schema v5 中全部带 `root_id TEXT NOT NULL`，主键包含根作用域（`config_sources` 为 `(root_id, path)`；`config_definitions`/`config_references`/`config_gaps` 的 `id` 为根内 id，唯一键为 `(root_id, id)` 或等价的根前缀 id）。
- 配置身份以根隔离：`config_key` 节点的逻辑键是 `(${rootId}, JSON.stringify(key))`，节点 ID 为 `<rootId>:config-key:<json>`（或既有的根前缀形式）；同名的 `server.port` 在基础组件根与另一个服务根是不同节点，不合并、不产生互连。
- 单根统一图完全适用：仍建四表、仍带 rootId；旧 v4 单根图经 6.3 适配层只读提供配置查询。不再存在“单根 v4 持久化、多根 v5 持久化”的差异。

### 11.2 发现、绑定与边

- 配置发现、YAML 解析、Java 注解读取与绑定解析均在**每个根内**按 SPEC-1 规则运行：`application*/bootstrap*` 发现、字面量 `spring.config.import` 等文件引用仅在所属根目录内跟随（解析目标必须仍落在该根内；不跨根跟随）；`@Value`/`@ConfigurationProperties`/`@Bean` 只绑定同根 Java 源与同根 YAML 键。
- **v1 不做跨根 Spring 绑定**：基础组件根的 YAML 键不会被前端/后端根的 Java 注解引用，即使同一个工作区图包含两者。跨根绑定与 profile 优先级、placeholder、classpath 等 SPEC-1 非目标一并留待将来单独规格。
- 配置事实照旧产生 `nodes`（`config_key`，带根）与 `references` 边（provenance `spring-config`）；YAML 源事实只在 `config_sources/definitions/gaps` 中，不进入 `files`、`test_files`、解析缓存、`changed`/`review`、`staleFileCount`；文件内 Java 绑定源节点仍在 `nodes`。
- 上限按 SPEC-1 的硬限制在**每个根**或整图分别执行（v1 取整图合计更保守：256 sources、8 MiB 读取、导入深度 8、嵌套 64、200k 访问节点、50k key definitions）；如需每根配额单列 P1。超限产生 `config_limit_exceeded` gap，不中断代码索引。
- 根不可用/缺失时该根无配置事实；不影响其它根。旧 v4 图：四表全缺 → `config` 返回 `available:false, reason:'config-not-indexed'`（不写表、不迁移）；四表齐全且可读 → 由适配层提供根作用域的结果；结构坏 → `CODEGRAPH_MALFORMED_INDEX`。

### 11.3 落地顺序与代码收敛

- SPEC-1 已在工作树实现并验收；本规格不修改 SPEC-1 文档及其单根 v4 行为定义。实施单一格式时：
  - 保留配置解析/发现/绑定模块（`spring-config-discovery.ts`、`spring-config-yaml.ts`、`spring-config-java.ts`、`spring-config.ts` 等）与只依赖输入结构的构建逻辑。
  - 把四表 DDL 从 v4 SCHEMA 与 v5 两份合并进统一 schema.ts；删除仅服务 v4 的 `replaceSpringConfigFacts`/`configStoreConsistent` 增量路径及其专用测试，改为统一 writer 的整库输入与校验。
  - `graph-worker.ts` 的配置事实合并接入统一构建流程（每个根一份 config 输入，带 rootId；统一 writer 写四表）。
  - `packages/sqlite/src/config.ts` 去掉 `workspace===undefined` 的 v4 表探测分支，改为统一查询 SQL + `GraphCapabilities.config`（统一图恒为可用；旧 v4 适配层报告四表能力），统一走根作用域。
  - `packages/tool` 的 config 呈现按统一 scope/root 标注根；原有 `available:false` 旧结果仍保留给旧图。
  - SPEC-1 回归测试分两组：统一格式单根/多根配置测试（含根隔离、无跨根绑定、YAML 不污染 files/changed）；旧 v4 只读适配测试（缺表 available:false、四表可读）。
- 结论：SPEC-1 先于单格式收敛存在已实现；两者不冲突。统一后四表只存在一份 DDL、一套读写路径与一处能力报告。

## 12. 当前双格式实现的收敛与删除清单

以下清单针对当前工作树（已含未提交 dual v4/v5 实现与 SPEC-1）。目标是**没有第二种新图格式、没有单根特判分支**；保留的 v4 知识仅在只读适配层。表格为必查范围，实施时以“双格式审计（14.7）”证明无遗漏。

### 12.1 service

| 文件/符号 | 处理 |
|---|---|
| `workspace.ts`: `CodegraphScopeSingle`/`CodegraphScopeWorkspace`（`kind` 联合） | 合并为单一 `CodegraphScope { roots, graphId, storeDir }`；`normalizeRoots` 对 1..N 同样计算；删除 `single` 概念。 |
| `index.ts`: `normalizeScope` 的 `kind==='single'` 早退、`query`/`index` 的 `select(... roots[0])` 分支、`normalizeTarget(string)` | 统一转 scope；string 仅作 `projectRoot` 兼容输入→根数组；provider/indexer 接口只接收 `CodegraphScope`。 |
| `session-scope.ts`: `singleScope`、`resolveSessionScope` 仅 `roots>=2` 返回 workspace 的分支、`isWorkspaceBoundSession` 类判断 | 统一返回一个 scope（合格环境根集合或回退 cwd 单根）；不再按 >=2 切换存储格式。保留 pin、投影与轮首钩子。 |
| `layout.ts`: `graphPaths(root)` 被新写入/新状态调用 | 保留为**仅旧 v4 只读定位器**并注释禁止新写；新布局只经 `workspaceGraphPaths(graphId/storeDir)`。 |
| `status.ts`: 旧 v4 `IndexStatusFile` 与 v5 scope 字段两套形状 | 统一 status 形状（含 scope/roots/graphId）；旧图 sidecar 读取由适配层解释，不改旧文件。 |
| `types.ts`: `CodegraphScopeInfo.kind:'workspace'`、无 scope 的单根结果 | 改为 9.1 `CodegraphScopeInfo { kind:'graph', ...legacy... }`；所有结果 scope 必填（内部类型可统一）。移除 `CodegraphScopeSingle` 导出。 |
| `workspace-store.ts` | 保留；manifest 视为所有统一图的清单，GC/保护逻辑不变但覆盖单根。 |

### 12.2 sqlite

| 文件/符号 | 处理 |
|---|---|
| `database.ts`: `SUPPORTED_FORMAT_VERSION=4`、`databasePath`、`openGraph(root)`、`queryTarget` 的 v4/v5 分支、`GraphPool.acquire` vs `acquireWorkspace` | 只保留统一 v5 打开/池/目标解析；`openLegacyGraphV4` 移入 `legacy-v4.ts`；旧路径经适配层。 |
| `queries.ts`: `workspaceFor`、`nodeColumns(db, workspace)`、`rowStamp`、`withWorkspaceScope` 可选参数及全文件 `workspace===undefined`/`!workspace` SQL 分支 | 所有查询函数接收必选根上下文/能力；score/排序/投影单一 SQL；不再保留 v4 分支。 |
| `workspace.ts`: `readWorkspaceContext`、`unindexedWorkspaceScope`、`withWorkspaceScope` 的“可选表示 v4”语义 | 统一为必选根上下文与未索引 scope 构造；旧图合成根由适配层填入。 |
| `mapping.ts`: 可选 WorkspaceContext 与 v4/v5 row/gap 分支 | 统一根标记输出；旧图由能力层补齐。 |
| `run.ts`/`worker.ts`/`sql.ts`/`index.ts`: `target.workspace` 可选、单根 status 避免 workspace、inline/worker 分支 | 所有查询/状态带统一目标与能力描述；删除无 workspace 的旧分支；worker 协议同步更新。 |
| `rows.ts` | `rootStamp` 不再“单根省略”；统一投影规则（人类渲染层再省略前缀）。 |
| `config.ts`: `workspace===undefined` 分支与 v4 hasTable 探测 | 迁入统一查询；能力由适配层提供（见 11.3）。 |
| 新增 `legacy-v4.ts` | 唯一旧格式模块：只读打开、TEMP VIEW 统一投影、合成根、`GraphCapabilities`、旧 sidecar 读取。 |

### 12.3 tree-sitter

| 文件/符号 | 处理 |
|---|---|
| `schema.ts`: `SCHEMA_VERSION=4`、v4 DDL/加速器、v4 `writeGraph`、`tryIncrementalWrite`、`isIncrementalTarget`、`REQUIRED_INCREMENTAL_TABLES`、`replaceSpringConfigFacts`、`configStoreConsistent` | 以统一 v5 取代；合并 `schema-v5.ts`；v4 写入/增量/替换函数删除；保留 v4 相关断言仅作为 legacy 只读夹具值得的测试输入。 |
| `schema-v5.ts`: `WORKSPACE_SCHEMA_VERSION`、`WORKSPACE_FORMAT`、`isWorkspaceDatabaseV5`、`writeWorkspaceGraph` | 文件删除或仅作 re-export 适配：统一命名 `SCHEMA_VERSION=5`、`isUnifiedDatabaseV5`、`writeGraph`；确保外部导出迁移。 |
| `index.ts`: `canIndex` 的 `scope.kind==='workspace'`/单根 stat、`index` 的 workspace 与 single 分支、`autoIndexOnSession` 单根路径、`runSync/runIndex` v4 路径、`ensureWatching(projectRoot)`、`watch-state` key `workspace:${graphId}` | 单一 `index(scope)`；自动索引、显式索引、watcher 全部 graphId/manager 路径；单根也走 `indexWorkspace`；删除 v4 写/自动路径。 |
| `workspace-index.ts`: `indexWorkspace` 仅多根/或假定 roots>1 | 改为 `indexGraph(scope)`（1..N 根），作为唯一索引实现。 |
| `workspace-manager.ts`: `countWorkspaceCandidates` 等只在 workspace 分支使用 | 扩展覆盖单根；pin/运行/watcher 全走 manager。 |
| `watcher.ts` | 保留 roots 与共享预算；只通过 manager 按 graphId 使用；移除/不接单根 `ensureWatching` 路径。 |
| `walk.ts`/`cache.ts`/`graph-worker.ts`/`mybatis.ts`/`resolve.ts`/`tsconfig-paths.ts`/`spring-config*.ts` | 保留跨根/每根逻辑；去掉以“单根 v4 路径”为前提的分叉（若有）；缓存一律以 `(rootId, relPath)` 写入统一 store；`graph-worker` 统一输入。 |
| `workspace-files.ts`/`workspace-ids.ts`/`workspace-packages.ts` | 视为统一格式组成模块，重命名/注释去掉“multi-root 专属”措辞；单根同样经过它们。 |

### 12.4 tool 与 panel

| 文件/符号 | 处理 |
|---|---|
| `tool/src/index.ts`: `ToolTarget.workspace` 可选、`explicitProject`/`projectPath`、`resolveToolTarget` 的 legacy single-root v4 逃生语文案与互斥逻辑、`scopedToolContext`/`rewriteWorkspaceRequest`、`readIndexFailure`/`readWatchStateField` 的单根 v4 路径、`indexScope` 联合、`indexTargetKey`/`backgroundRunWanted`/`startBackgroundIndex`/`runIndexJob`/`withFreshness`/`beginRebuild` 的双分支、各处 `project_path: root` | 统一 target 持有 scope（一律含 graphId/storeDir）；旧 v4 只读由 status/查询打开规则处理；`project_path` 改为显式单根**统一目标**（与 `root` 互斥），不再走 v4 特别路径；索引/失败/状态路径一律 store。 |
| `tool/src/schema.ts`: scope `kind:'workspace'`、`project_path`/`root` 描述 | 更新为 `kind:'graph'`、legacy 字段；`project_path` 说明为“把目标限定为该路径的单根图”；`codegraph_index` 同样。 |
| `status-hint.ts`: `indexStatusHintForTarget` 的单根 v4/v5 分支、直接读 `graphPaths` 拼新路径 | 统一 status 读取函数（只读统一 store；单根不存在时探测旧 v4 并提示升级）；`graphPaths` 只允许在 legacy 探测处。 |
| `projection.ts`/`render.ts`/`output-budget.ts`/`compose.ts`: 单根省略根标记、`scope.kind==='workspace'` 渲染分支、legacy 提示 | 按根数而非格式决定显示前缀；scope/legacy/partial 保留；旧图结果标 legacy。 |
| `source.ts`/`changed-files.ts` | 按 root 读取源码；git 逐根逻辑保留，去掉 v4/workspace 结果二分（统一受影响集合）。 |
| `command.ts`: single/workspace 目标分支 | 统一 scope 目标；仅输出层按根数省略前缀。 |
| `panel.ts`: `?root` 仅 v4 的旧限制、`workspaceStateResult` 命名/分支、reindex 双路径 | `sessionId` 与 `root` 都按 6.2 打开规则返回统一 scope（root 可读旧单根图）。 |
| `packages/panel/lib/client.js`: `scope.kind==='workspace'`、`sessionId` 失败回退 root、`dialog.workspaceGraph`/`panel.stateLegacy` 文案 | 统一 `scope.kind==='graph'`、`rootCount` 文案、legacy/partial 提示；删除回退猜测路径逻辑；单根视觉保持。 |

### 12.5 公共导出、错误与命名

- 对外导出（`packages/*/src/index.ts`、`types.ts`、各 package `exports`）在收敛前做一次符号清单；删除 `CodegraphScopeSingle`、`CodegraphScopeWorkspace`、`writeWorkspaceGraph`、`isWorkspaceDatabaseV5`、`workspaceDatabasePath` 的 v5-专属命名或保留短别名一个版本。建议：`CodegraphScope`、`writeGraph`、`isUnifiedDatabaseV5`、`unifiedGraphPaths`/`workspaceGraphPaths` 择一；所有仓库内调用点同步。
- 错误码：新增/保留 `CODEGRAPH_WORKSPACE_TOO_LARGE`、`CODEGRAPH_ROOT_REQUIRED`、`CODEGRAPH_ROOT_AMBIGUOUS`、`CODEGRAPH_ROOT_INVALID`、`CODEGRAPH_ROOT_FORBIDDEN`（如需要），删除或不再发出仅双格式使用的错误码；`CODEGRAPH_UNAVAILABLE`/`CONFLICT`/`MALFORMED_INDEX`/`UNSUPPORTED_FORMAT` 语义按第 6 节统一。
- 命名清理：源码注释/文档中“单根 v4、多根 v5、workspace-graph 与 single 分支”的描述全部改为“统一图 + 旧 v4 只读适配”；`workspace` 一词仅表示根集合或多根环境，不再表示格式。

### 12.6 测试与文档

- 删除/改写：`schema.spec.ts` 中的 v4 DDL/增量写入断言（保留的只作 legacy 夹具构造）；`schema-v5.spec.ts` 合并为统一 schema 测试；`incremental.spec.ts` 改为统一 writer 原子性/锁/失败保留旧图测试（或标 P1 删除）；`*workspace*` 测试转为单根+多根统一图两套输入；依赖 `scope.kind==='workspace'`/`legacy single-root` 的断言全面更新。
- 新增 legacy 只读回归与无格式分支审计（见 14）。
- 文档：`AGENTS.md` 的双格式约束段落改写成统一格式约束；`README.md`/`README.zh.md` 的“单根 v4/多根 v5”“旧图只读兼容”说明统一；`packages/{service,sqlite,tree-sitter,tool,panel}/README.md` 同步；`docs/superpowers/specs/2026-12-28-spring-yaml-config-bridge.md` 不改（其 v4 行为作为历史阶段保留说明）。

## 13. 资源上限、默认值与只读根

### 13.1 默认上限

所有上限可在既有配置面覆盖；超限显式失败或降级，不静默截断根或发布部分图。

| 配置 | 建议默认 | 范围 | 超限行为 |
|---|---|---|---|
| `maxWorkspaceRoots` | 8 | service | 目标根数超过 → `CODEGRAPH_WORKSPACE_TOO_LARGE`，不裁根、不回落单根。 |
| `maxFiles` | 50,000 | 全部根合计 | 显式/自动构建失败，不写新图。 |
| `autoIndexMaxFiles` | 8,000 | 全部根合计 | 自动构建跳过并记录错误；旧图/旧 v4 保持可读。 |
| `maxWatchedDirectories` | 4,000 | 整图全部根共享 | 整图 watcher 降级并记录；查询仍可用。 |
| `maxWatchedEntries` | 6,000 | 整图全部根共享 | 同上（directories + files 合计计费）。 |
| `maxWorkspaceGraphs` | **16（建议由 8 提高）** | service | 超过时按 `lastUsedAt` 淘汰未受保护的最旧图至上限；详见 15 节待确认。 |
| `workspaceGraphTtlMs` | 30 天 | service | 未使用且未受保护的图按 TTL 淘汰。 |
| `workspaceStoreDir` | `$DSH_HOME/codegraph/workspaces`（回退 `~/.dsh/codegraph/workspaces`） | service | 不可写则构建失败并报错。 |
| `autoRefreshAfterMs` | 600,000 | tree-sitter | 统一图状态更旧才自动刷新。 |
| `autoIndexTimeoutMs` | 900,000 | tree-sitter | 超时中止并记录，释放 in-flight。 |

### 13.2 行为约束

- **上限按整图合计，不按根分配**：多根和单根都受同一总计限制；避免按根配额导致根数多就超预算。按根配额为 P1 增强。
- **只读根**：索引与所有写操作都只发生在 `storeDir`；源码根只读不影响 DFS/解析/索引。若旧 v4 只读图被打开，适配层只读打开，绝不创建文件。
- **store 不可写/磁盘满**：构建/状态写入失败并报明确错误；**不回落**把新图写到源码根的 `.codegraph/`。查询旧图仍可只读进行。
- **GC 与保护**：只扫描 `storeDir` 下形如 `g-[0-9a-f]{32}` 且 manifest 合法的目录；任何活跃 pin/构建/监听/当前环境可推导的图都受保护。损坏/未知目录不自动删除（记录日志）。绝不扫描源码树删除 `.codegraph`/`.structgraph`。
- **单根成本变化**：单根新图也存于 `storeDir` 并受 `maxWorkspaceGraphs`/TTL 影响，不再随 `.codegraph/` 永久留在项目内；这是单一格式的取舍，列为待确认（15 节）。
- **并发**：同一 graphId 只允许一个 in-flight 构建；不同 graphId 可并行但共享进程级读资源与 watcher 预算按图分别计。查询使用只读连接池，构建用锁与原子改名，读不阻塞旧图。
- **内存/解析**：原生 addon 缺失时回退 JS 的现有规则不变；单次构建先估算文件数超限即失败，避免加载全部树。

## 14. 验收标准

以下为实施完成后的客观检查；本规格阶段不执行代码改动。

### 14.1 单一格式（无第二格式）

1. 单根新工作区建图后，`<root>/.codegraph/` 与 `<root>/.structgraph/` **不产生任何新文件**；唯一数据库在 `<storeDir>/<graphId>/codegraph.db`，`PRAGMA user_version=5`，`workspace_meta.format='codegraph-workspace-v1'`、`schema_version=5`、`graph_id` 正确。
2. 单根与多根使用同一组必需表（含 `graph_roots`、`workspace_meta`、`sg_root_stats`、`sg_graph_stats`、FTS/trigram 触发器、四张配置表）；`isUnifiedDatabaseV5` 对缺任一表/触发器/身份不符的库判为不合法。
3. 单根图内节点 id 带 `<rootId>:` 前缀、根列非空、`scope.roots.length===1`、`scope.legacy===false`；`search`/`node`/`callers`/`impact`/`files`/`overview`/`status` 等所有结果均带 `scope` 与根标记。
4. 审计（脚本或测试 grep 源码）：除 `packages/sqlite/src/legacy-v4.ts` 与测试用 v4 夹具构造外，不存在 `scope.kind==='single'`、`scope.kind==='workspace'`、`CodegraphScopeSingle`、`writeWorkspaceGraph`、`schema-v5.ts` 的第二套 DDL/writer、或按格式分叉的查询路径；`SchemaVersion` 常量只有 4 的读取兼容与 5 的写入版本。

### 14.2 旧 v4 只读兼容与重建升级

1. 对单根 `.codegraph` 旧图（完整 v4、缺 trigram/统计的旧 v4、缺四张 config 表的旧 v4、`.structgraph` 遗留图、两目录并存应以 `.codegraph` 为准）：`status` 与各查询可用，结果 `scope.legacy=true`、根 coverage `indexed`；文件内容和 mtime/hash 在全部查询前后不变，旧目录不产生新文件。
2. 旧 v4 缺 `nodes_trigram`/`sg_graph_stats` 时 search/status/unresolved/overview 仍通过回退查询给出正确结果，不把未知统计当 0；缺四张 config 表时 `config` 返回 `available:false, reason:'config-not-indexed'`；四表在但损坏时返回 `CODEGRAPH_MALFORMED_INDEX`。
3. 统一图存在但损坏/身份不符时优先报错，不回退旧 v4。
4. 多根目标无统一图时：`status` 返回 `indexed:false`、所有根 coverage `unindexed`、`partial:false`、未建立时 `legacy:false`；若任一根有旧 v4 则 `legacyAvailable:true`；其余操作抛 `CODEGRAPH_UNAVAILABLE`，不拼旧图结果。
5. 执行显式索引、auto-index 或 panel reindex 后生成统一图，旧 v4 文件仍在且字节未变；之后查询自动走统一图（`scope.legacy=false`）。回滚语义：旧插件仍能读取其旧 v4。
6. 适配层只读测试用 `readOnly` 连接并验证任何写入路径不可达（如尝试写入报只读错误）；TEMP 视图不增加主库 schema 对象。

### 14.3 单根语义等价与多根跨根回归

1. 既有单根 v4 测试（搜索排序、符号定位、callers/callees/impact/trace/context/overview/files/mapping/unresolved/review/config 等）迁到统一格式后期望语义等价；仅允许因新增 `scope`/`rootId`/`rootLabel`、节点内部 id 前缀、存储位置、status 字段而产生预期差异，并在测试/变更说明中逐项列出。
2. 多根：相对导入、每根 tsconfig/jsconfig 别名、workspace package exports、Java 同根优先/跨根唯一、SQL 共享逻辑表、嵌套根最深归属、跨根重名不合并/歧义候选，都有红→绿测试。
3. 跨根调用链/影响分析：根 A 声明改变后 `callers`/`impact` 从根 B 调用点可达；`trace` 连接跨根端点；`context` 跨根命中并按根读源码；`root` 选择器不裁剪这些遍历。

### 14.4 会话、存储与生命周期

1. 合格工作区且 cwd 在默认环境目录中：使用该工作区默认环境全部根的统一图（含重排后 graphId 不变）；新会话尚未 attach、记录环境过期、父会话可用或子代理无事件时也得到同一个 graphId；根数=1 或不合格/回退时使用 cwd 单根统一图；`>maxWorkspaceRoots` 明确报错；环境目录变更在下一轮首步生效、轮内 pin 稳定。
2. 目录增删生成新 graphId，旧图在无 pin/构建/watcher 后被 GC；GC 只删 store 内可信 `g-*`，不删源树文件、不删 v4 文件；`maxWorkspaceGraphs`/TTL/touchLastUsed 行为测试覆盖。
3. 根缺失/不可读时构建发布 partial 图且 coverage `unavailable`；全部根缺失时无伪全量图；上限超限无部分图发布。read-only 根可成功构建。store 不可写时报错且不写源码根。

### 14.5 运行时表面

1. auto-index：统一图缺失/过期触发后台构建；统一图缺失的旧 v4 单根会被自动升级；失败写 `last-error.json`、不阻断会话、不注册宿主通知 job；多个会话并发命中同一 graphId 只构建一次。
2. watcher：单根由同一 manager 启动；多根共享预算；成功后监听、空 diff 不重建、pin 归零停止、旧图 watcher 不切到新图；降级写 watch-state。
3. prompt hint 同步读取（不打开 SQLite/不依赖异步查询），显示统一状态/legacy 提示/根数；`/codegraph status|index|files` 使用会话统一目标；panel `sessionId` 与 `root` 互斥、未知会话不泄露、reindex 按 graphId 去重；客户端显示单根/多根/legacy/partial 文案正确。

### 14.6 Spring YAML（SPEC-1）回归

1. 统一格式单根与多根均建四表且带 `root_id`；`config` 结果按根隔离、根标记正确；同键不同根不合并；跨根 Java↔YAML 不产生绑定边。
2. YAML 文件不进入 `files`、解析缓存、`changed`/`review`、`staleFileCount`；配置节点/边数量与 SPEC-1 语义一致；超限/语法/结构 gap 按既有规则。
3. 旧 v4 只读四表/缺表/坏表行为同 14.2；SPEC-1 既有测试除转为统一格式所需适配外全部保留通过。

### 14.7 门禁与验证命令

- `pnpm run build`（`tsc -b`，strict/noUnused）通过；
- 全量 `pnpm test` 通过（含按计划新增的旧 v4 只读、统一 writer、跨根、生命周期、GC、panel、config 测试；live-tool 跳过项如仍因环境跳过需在交付中说明）；
- 对所有改动的 TS 文件执行 `lsp_diagnostics`，error 为 0（无法检查时说明原因）；
- 双格式审计通过（测试或 grep 脚本，见 14.1-4）；
- 性能：同机对比单根索引（旧图 vs 统一图）冷/热构建时间、查询延迟无数量级退化（目标：单根构建与查询退化 ≤ 约 20%，跨根测试记录在文档中）；内存峰值不超旧实现约 1.5 倍；逐任务记录。
- 实施阶段不提交/不推送/不发布、不重建当前工作区索引、不重启 DSH，除非用户另行授权。

## 15. 默认决定、假定、风险与待用户确认问题

### 15.1 本规格采用的推荐默认（实施按此执行，除非用户否决）

| 项 | 推荐默认 | 理由 |
|---|---|---|
| 统一格式目标 | 所有新构建（单根与多根）只写 schema v5 统一图 | 符合 DSH 0.4 多目录模型，消除双格式维护分叉。 |
| 单根落点 | 也存 `storeDir/<graphId>`，不在源码根新建 `.codegraph` | 单根 = 1 根普通情形；只读根也可索引；与多根同生命周期。 |
| 存储根 | `$DSH_HOME/codegraph/workspaces`（回退 `~/.dsh/codegraph/workspaces`），可配 | 插件数据集中管理，GC 只在此内。 |
| 旧 v4 | 永久只读兼容，重建时升级；不自动删除、不迁移 | 安全回滚、旧插件/外部 CLI 仍可用。 |
| 自动升级 | auto-index 默认以统一 `status.json` 判定；统一图缺失即构建 | 正常使用无需手工操作；关闭 auto-index 则保持只读旧图。 |
| `project_path` | 限定为指定物理路径的**单根统一目标**（与 `root` 互斥），仍可读该根旧 v4 | 保留显式跨项目查询能力，但不再有 v4 专属路径。 |
| 会话回退 | 任何不满足多根环境绑定的会话用 cwd 单根统一图 | 符合“不新增 DSH API”的约束。 |
| `root` 语义 | 定位/枚举用根选择器；关系遍历全图不裁剪 | 确保跨根影响分析完整。 |
| 嵌套根 | 身份含全部列出的根；文件归最深根 | 不猜路径归属、不重复索引。 |
| 上限 | `maxWorkspaceRoots=8`、`maxFiles=50000`、`autoIndexMaxFiles=8000`、watcher `4000/6000` 合计 | 显式失败优于静默裁剪。 |
| 保留策略 | TTL 30 天；`maxWorkspaceGraphs` 建议 16（旧值 8）；每小时 touch | 单根也入中央库后需要更大容量，减少抖动。 |
| Spring 配置 | 四表根作用域；v1 不跨根绑定 | 与 SPEC-1 及当前实现一致。 |
| 增量写入 | v1 统一 writer 全量原子重写；增量留 P1 | 降低风险，先收敛格式。 |

### 15.2 明确假定

- DSH 0.4.0-rc.1 的工作区/环境/会话行为与源码证据（第 3 节）在兼容版本范围内保持；若未来 DSH 提供有效根集合 API，可替换插件近似解析（事件、pin、图身份不变）。
- 会话作用域解析按会话、父会话与 `workspaceRegistry.list()` 的默认环境目录（主目录优先、registry 顺序）确定唯一工作区，并始终使用该工作区当前默认环境，不按日志记录分裂图谱；子代理无记录环境时仍共享父工作区图。
- 插件可写 `$DSH_HOME` 或配置的 `workspaceStoreDir`；不可写时明确失败，不回落到源码根写。
- 用户接受新构建不再生成 `.codegraph/`（外部 `codegraph` CLI 看不到统一图）这一功能取舍，换取单一格式与只读根支持。

### 15.3 风险与缓解

| 风险 | 缓解 |
|---|---|
| 依赖 DSH 私有内部（registry/投影/事件时序）导致升级失效 | 只使用公开/可观察面，集成测试以真实事件形状固定；解析失败保守回退 cwd 单根可见；DSH 若提供 API 再替换。 |
| 中央 store GC 误删正在使用/换根的图 | pin/构建/监听/当前环境四重保护，manifest 与 graphId 校验，只删 `g-*` 可信托管目录，删除前复核；失败只记录。 |
| 单根图被 TTL/LRU 淘汰导致下次查询未索引 | status 明确 `indexed:false`，auto-index 重建；建议上限 16 与 30 天；用户可配置。 |
| 自动升级/全量重写增加首次构建成本 | 后台普通 promise 不阻塞会话，按 graphId 去重、超时/abort、候选上限；可关闭 auto-index 保持旧图只读。 |
| 旧 v4 只读适配保真问题（结构、缺表、查询顺序） | 仅一个适配模块，能力矩阵覆盖缺加速器/统计/配置表；旧测试套件以 legacy 夹具持续回归；TEMP 视图已验证不写库。 |
| 回滚或版本混用 | 旧 v4 原样保留；统一新格式不被旧插件读取，回滚旧插件仍读旧 v4；发布新版时说明差异。 |
| 单根结果新增 scope/root 标记影响外部调用方 | 只增字段、不改旧字段含义；单根人类渲染保持原样。 |
| 全量重写大库变慢/内存高 | 保留原有解析缓存与原生 addon；性能验证门禁；增量写入列为 P1。 |
| Spring 配置在单根旧 v4 与新统一格式行为差异 | 旧图仍返回 `available:false`（未索引配置）而非重建；重新构建后可用，文档明确。 |

### 15.4 待用户确认的问题（建议选项已标）

1. **中央存储**：是否接受所有新图（含单根）只存 `$DSH_HOME/codegraph/workspaces`，源码根不再生成 `.codegraph`？推荐：接受；代价是外部 CLI 不可见、单根依赖中央库持久化。
2. **`maxWorkspaceGraphs`**：是否由 8 提高到 16 以降低单根/多根 LRU 抖动？推荐：16；替代是保持 8 或改为按根数加权。
3. **旧 v4 处理**：确认永久只读保留、绝不自动删除；重建成功也不删旧目录。推荐：是。
4. **自动升级**：auto-index 开启时是否接受“统一图不存在即后台构建，从而自动升级旧 v4”（可能在新版本后首次会话产生较大构建）？推荐：接受；如需无感可默认延后升级，但需额外用户开关。
5. **`project_path` 语义变化**：由“旧单根 v4 逃生口”改为“指定路径的单根统一目标（兼容读取旧 v4）”。推荐：接受；如要保留旧行为需长期维护第二入口语义。
6. **存储不可写**：统一 store 不可写时是否接受单根也构建失败、不回落写源码根？推荐：接受。
7. **根上限超限**：`>8` 根时是否仍选择显式报错 `CODEGRAPH_WORKSPACE_TOO_LARGE`，不静默裁剪也不回退单根？推荐：是。
8. **跨根 Spring 绑定**：确认 v1 不做（根隔离），未来单独立项。推荐：是。
9. **单根视觉/字段**：是否接受机器结果统一新增 `scope` 与 `rootId`/`rootLabel`，单根人类显示省略根前缀？推荐：接受。
10. **嵌套根与文件归属**：确认列出的嵌套根都进入身份，但同一文件只归最深根索引。推荐：是。
11. **第一版不做增量写入**：接受每次构建整图原子重写（保留解析缓存、后台/超时机制），增量留 P1？推荐：接受。
12. **命令/面板回退显示**：多根无统一图但有旧单根图时，status 以 `indexed:false + legacyAvailable:true` 提示运行重建（而非自动读取某根旧图拼接）。推荐：接受。

### 15.5 解决这些确认前的执行限制

- 这些问题不阻止进入实施评审，但批准 SPEC 时请一并确认第 1、4、5、7 项与上限默认值（其余为推荐默认）。未确认前不开始改实现代码。

## 16. 实施边界与后续

- **本阶段只交付本规格与配套实施计划**（`docs/superpowers/plans/2026-12-28-multi-root-workspace-graph.md`）供审批；不写/不改实现、测试、配置、profile，不 commit/push/发布，不重建索引，不重启 DSH。
- 当前工作树保留已实现但尚未批准的 v4/v5 双格式版本与 SPEC-1 实现；批准后在现有工作树上按计划收敛，不重做已实现且仍适用的功能（会话绑定、跨根 resolver、多根查询、Spring 配置事实等）。
- 实施计划中的提交步骤仅在用户明确授权提交时执行；实施完成后仍需通过全量测试、构建、LSP 与验收审计再汇报。
- SPEC-1 文档（`docs/superpowers/specs/2026-12-28-spring-yaml-config-bridge.md`）与计划保持原样；本规格第 11 节说明统一后的共存关系。
- 已批准的双格式 v1 设计由本文件取代；本文件（v2，单一格式）与配套计划为后续实施的唯一规格依据。

---

**审批记录**：待审批（v2 单一格式修订，2026-12-28）。

<!-- END -->
