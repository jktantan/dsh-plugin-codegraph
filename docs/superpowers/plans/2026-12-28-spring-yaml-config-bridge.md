# Spring YAML 配置引用查询首版实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在既有结构图谱构建中加入受限的 Spring YAML 配置引用视图，让 `config` 查到显式配置键的定义、Java 绑定、未匹配引用与缺口，同时保持 schema v4、旧图、通用抽取和 SQL 数据层不变。

**Architecture:** 发现与追踪 YAML 是索引主线程上的独立辅助阶段，只产出纯数据事实并随构建任务传给 worker；worker 在 resolve 之后、写库之前用独立的 Java 注解扫描器完成来源证明、字面量求值、relaxed 前缀匹配，生成 `config_key` 节点、`references` 边和四张配置附加表。查询由 SQLite 新增的 `config` 分支只读存储完成，工具层只负责请求转发、投影、渲染与输出预算。

**Tech Stack:** TypeScript 5（`tsc -b`、strict、`noUnusedLocals`/`noUnusedParameters`）、Node 内置 `node:sqlite`、`web-tree-sitter`、纯 JS `yaml@2.9.1`、Vitest、Cordis、Schemastery。

**Spec:** 项目记忆 `spring-yaml-config-bridge-spec`（SPEC-1，含 15 节与 D/Y/J/Q/S/E/P 测试矩阵）；本计划所有「必须／不得」均以它为准。

## Global Constraints

- 只做 SPEC-1 的受限 Spring 配置视图：不改通用 YAML/XML 抽取，不把 YAML 加入 `LANGUAGE_TABLE`、`walk.ts` 候选、Rust parity 或通用抽取缓存；`EXTRACTION_CACHE_VERSION` 不变。
- 只在既有索引构建内增加阶段；不新增索引入口、后台任务、watcher、命令、面板或 HTTP 路由。YAML 不进 `files`，`filesIndexed`、`filesSkipped`、`filesMinified`、`filesReused`、`file_issues` 与 `status.staleFileCount` 不因 YAML 改变。
- schema 版本保持 4。新库和每次全新构建始终创建 `config_sources`、`config_definitions`、`config_references`、`config_gaps`；旧图缺表时 `config` 返回 `available:false` 且不建表、不迁移。
- 配置缺口只进 `config_gaps`；`data_gaps`、`mapping` 和任何 SQL 数据层事实不受配置阶段影响。
- 不保存、不查询、不回显 YAML 值、注释、块文本、Java 常量表达式原文或含源码片段的解析器错误。`detail` 只用固定稳定短语，不拼原始值。
- 查询只读 SQLite，不读源文件。配置事实只在下一次成功重建后更新。
- 所有排序按字符串码元字典序，不用 `localeCompare`；可选字段缺失排最后。
- 缺口 kind 只能是：`config_start_file_skipped`、`config_import_unsupported`、`config_import_outside_workspace`、`config_import_missing`、`config_import_excluded`、`config_limit_exceeded`、`yaml_parse_error`、`yaml_unsupported_construct`、`config_binding_unsupported`、`config_placeholder_unsupported`。
- 默认上限固定为 `maxSources=256`、`maxTotalBytes=8388608`、`maxImportDepth=8`、`maxNesting=64`、`maxNodes=200000`、`maxDefinitions=50000`。测试可传入更小上限；普通使用不得依赖额外配置。
- 依赖只有纯 JS `yaml`，版本精确写 `2.9.1`（加入 `package.json` 并在 `pnpm-lock.yaml` 锁定）；不引入原生构建或安装脚本强依赖。
- 每个实现提交的完成门禁：该任务聚焦测试通过、`pnpm run build` 通过、对修改的 TS 文件运行 `lsp_diagnostics` 无 error。全部实现完成后运行 `pnpm test`。
- 每个任务的测试标题以矩阵 ID 开头（如 `D-01 …`），同一 ID 可拆成多个 `it`；不得以 mock 替代解析、构建、SQLite 读写和查询路径。

## Review Focus

- **YAML 值泄露与原子性：** 语法错误或重复键必须让整份文件零键零声明；哨兵值、默认值和错误文本不得进入图、表或查询（Y-02、Y-07、E-03）。
- **路径与上限顺序：** `file:` 相对路径从工作区根开始，绝对路径和符号链接按真实路径判定；来源数、字节、深度、嵌套、节点、定义六类上限的停止／跳过范围各不相同（D-06、D-07、E-02、E-04）。
- **绑定误报：** 通配符 import 的同名注解不算 Spring；`@Value` 只认字符串字面量与 `+`；`@ConfigurationProperties` 必须按规范段序列前缀，不能按字符前缀或跨列表下标误匹配（J-01、J-04、J-06）。
- **增量与回滚：** 新图可增量，但缺表、列不符或行不一致必须回退全新整图；配置行插入失败必须连主图节点、边一起回滚（S-03、S-04、S-05）。
- **查询语义与呈现：** 缺表不是空结果；`coverage` 看全图缺口、不看过滤；`key` 边界、`path` 对键的保留规则、四个独立截断和工具输出预算不能改变总数或 coverage（Q-04～Q-08、E-05）。

## Task 1: 在 service 契约中加入 `config` 请求与结果

**Files:** Modify `packages/service/src/types.ts`（`CodegraphOperation` 约 :181-198、`CodegraphMappingRequest` 后 :416、请求联合 :437-454、结果类型区 :740-766、`CodegraphResult` :1018-1034、`CodegraphResultFor` :1037-1053）；Modify `packages/service/src/index.ts`（类型重导 :54-122、`NODE_KINDS` :143-169）；Test `packages/service/tests/config.spec.ts`。

**Interfaces (Consumes → Produces):**

- Consumes 既有 `CodegraphRequestBase`、`CodegraphNode`、`CodegraphStoreProvider`、`Codegraph.query`。
- Produces `CodegraphConfigRequest extends CodegraphRequestBase { readonly operation: "config"; readonly key?: string; readonly path?: string; readonly limit: number }`。
- Produces 结果类型（均 `readonly`）：`CodegraphConfigSourceOrigin { kind: "start"|"import"|"location"|"additional-location"; declaredBy?: { filePath: string; line: number; column: number } }`；`CodegraphConfigSource { path; origins: readonly CodegraphConfigSourceOrigin[]; status: "indexed"|"partial"|"failed" }`；`CodegraphConfigDefinition { filePath; line; column; document; fileProfile?; onProfile?: readonly string[] }`；`CodegraphConfigBinding { source: CodegraphNode; filePath; line; column; bindingKind: "value"|"configuration-properties"; match: "exact"|"prefix"; lookup }`；`CodegraphConfigKey { key; node: CodegraphNode; definitions: readonly CodegraphConfigDefinition[]; bindings: readonly CodegraphConfigBinding[] }`；`CodegraphUnmatchedConfigReference { source: CodegraphNode; filePath; line; column; bindingKind; lookup }`；`CodegraphConfigGap { kind; filePath?; line?; column?; detail }`；`CodegraphConfigGapKind` 为 Global Constraints 的十个字面量联合。
- Produces `CodegraphConfigResult { kind: "config"; available: boolean; reason?: "config-not-indexed"; coverage?: "complete"|"partial"; key?: string; path?: string; sources; totalSources; sourcesTruncated; keys; totalKeys; truncated; unmatchedReferences; totalUnmatchedReferences; unmatchedReferencesTruncated; gaps; totalGaps; gapsTruncated }`。
- `CodegraphRequest`、`CodegraphResult` 各加入一个新成员；`CodegraphResultFor` 在 `CodegraphMappingRequest` 分支前加入 `R extends CodegraphConfigRequest ? CodegraphConfigResult`；`NODE_KINDS` 加入 `config_key`；从 `packages/service/src/index.ts` 重导全部新类型。

**Steps:**

- [ ] 写 `packages/service/tests/config.spec.ts`：`it("Q-contract routes a config request and narrows the result")`。用真实 `Context` + `ctx.plugin(Codegraph)`；注册一个实现 `CodegraphStoreProvider` 的测试 store，其 `query` 对 `config` 返回包含 `available:false, reason:"config-not-indexed"`、四个空列表和全部 0/false 计数的结果。调用 `ctx.codegraph.query({ operation: "config", projectRoot: root, key: "app", path: "src", limit: 20 })`，断言收到同一请求且结果 `kind === "config"`、`sources` 为空。此时编译或运行失败（operation 未定义）。
- [ ] 实现上述类型、联合成员、重导与 JSDoc。保持 `CodegraphConfigBinding.source` / 键节点为完整 `CodegraphNode`，不提前投影成工具 snake_case 形状。
- [ ] 验证：`pnpm vitest run packages/service/tests/config.spec.ts`、`pnpm run build`；对 `packages/service/src/types.ts`、`index.ts` 运行 `lsp_diagnostics`。
- [ ] 提交：`git add packages/service/src/types.ts packages/service/src/index.ts packages/service/tests/config.spec.ts && git commit -m "feat(config): add config query contract"`。

## Task 2: 纯 JS YAML 依赖与受限键解析器

**Files:** Modify `packages/tree-sitter/package.json`（:61-65 dependencies）、`pnpm-lock.yaml`；Create `packages/tree-sitter/src/spring-config-model.ts`、`packages/tree-sitter/src/spring-config-yaml.ts`；Test `packages/tree-sitter/tests/spring-config-yaml.spec.ts`。

**Interfaces:**

- Consumes `yaml` 的 AST API（`parseAllDocuments` / `parseDocument` 与 `LineCounter` 或等价的 offset 转行列）；`yaml` 只能用 `schema: "core"`、启用重复键检测，只读 AST，不 `toJS`、不展开 alias/merge。
- Produces `SpringConfigLimits` 六字段、`DEFAULT_SPRING_CONFIG_LIMITS = { maxSources: 256, maxTotalBytes: 8388608, maxImportDepth: 8, maxNesting: 64, maxNodes: 200000, maxDefinitions: 50000 }`、`SpringConfigGapKind`、`SpringConfigGapFact { kind; filePath?; line?; column?; detail }`、`SpringConfigSourceKind`、`SpringConfigDeclarationKey`（三个声明键）、`SpringConfigDefinitionFact`、`SpringConfigSourceFact`、`SpringConfigLimitState { limits; nodes; definitions; blockedByBytes: boolean; stopped: boolean }`。
- Produces `parseSpringYaml(text: string, fileProfile: string | undefined, state: SpringConfigLimitState): ParsedSpringYaml`。`ParsedSpringYaml = { status: "indexed"|"partial"|"failed"; definitions: Array<{ key; line; column; document; fileProfile?; onProfile?: readonly string[] }>; declarations: Array<{ key: SpringConfigDeclarationKey; line; column; value: string | readonly string[] | undefined }>; gaps: Array<{ kind: "yaml_parse_error"|"yaml_unsupported_construct"|"config_limit_exceeded"; line?; column?; detail }> }`。`value === undefined` 表示声明值类型不受支持，由发现阶段记 `config_import_unsupported`。
- 解析器按输入文本单文件工作，不读文件、不加 `filePath`；行列转成 1 起行、0 起列。

**Steps:**

- [ ] 在 `package.json` 把依赖改为精确 `"yaml": "2.9.1"`，运行 `pnpm install --lockfile-only`（或 `pnpm --filter @jktantan/dsh-plugin-codegraph-tree-sitter add --save-exact yaml@2.9.1`）并检查锁文件只有纯 JS 包。
- [ ] 写 `packages/tree-sitter/tests/spring-config-yaml.spec.ts`，至少包含：`Y-01` 块/流映射、对象序列、标量序列、嵌套序列、字面量与折叠块标量、引号/普通键、数字下划线连字符键、null 与空串，逐项断言键路径、1 起行、0 起列，并断言返回对象不含哨兵值；`Y-02` 空文档、仅注释、`{}`、`[]`、空值键、序列标量/null；`Y-03` 同文件多文档、序列根文档跳过且同文件合法映射保留；`Y-04` 控制键及 `spring.profiles.` 仅按段边界排除，嵌套同名和 `spring.profilesX` 保留；`Y-05` 多文档 `on-profile` 字符串/序列/空白项、文件名 profile 标签，非法类型只记 `yaml_unsupported_construct`；`Y-06` 标签、锚点、别名、合并键、复杂/非字符串键、含点或方括号键、仅 `_`/`-` 键各跳过最小子树，同时兄弟合法键保留；`Y-07` 语法错误和同映射重复键均整文件 `failed`，无定义无声明，并含多文档场景；`Y-08` 位置、块标量只一叶、文档序号 0 起、哨兵值不出现。对每个不支持构造断言缺口数量按位置去重，不出现值文本。`Y-03` 的跨文件单节点和 `Y-08` 的持久化/查询泄漏在 Task 5、8 续验。
- [ ] 运行 `pnpm vitest run packages/tree-sitter/tests/spring-config-yaml.spec.ts` 确认红灯（模块不存在或断言失败）。实现 `spring-config-model.ts` 的共享类型/常量与 `spring-config-yaml.ts`：按 Y-1～Y-9 遍历 AST；键必须是字符串标量且匹配 `[A-Za-z0-9_-]+`；映射段点连接，序列下标追加 `[n]`；标量/null 才产定义；控制键不产定义；profile 标签只来自 `fileProfile` 与 `spring.config.activate.on-profile`；遇到任何文档错误整文件失败；`state.nodes`/`state.definitions` 达上限时置 `stopped=true` 并停止，超嵌套只跳过子树，单文件最多记一次对应上限缺口；`detail` 用固定短语。
- [ ] 验证：聚焦文件重新通过，`pnpm run build`；对两个新源码与测试运行 `lsp_diagnostics`。
- [ ] 提交：`git add packages/tree-sitter/package.json pnpm-lock.yaml packages/tree-sitter/src/spring-config-model.ts packages/tree-sitter/src/spring-config-yaml.ts packages/tree-sitter/tests/spring-config-yaml.spec.ts && git commit -m "feat(config): parse spring yaml configuration keys"`。

## Task 3: 发现起始 YAML、追踪本地声明与缺口

**Files:** Create `packages/tree-sitter/src/spring-config-discovery.ts`；Test `packages/tree-sitter/tests/spring-config-discovery.spec.ts`。

**Interfaces:**

- Consumes `parseSpringYaml`、`SpringConfigLimitState`、`DEFAULT_SPRING_CONFIG_LIMITS`、`writeProject` fixture；复用 `walk-defaults.ts` 的默认排除、`isExcluded`、`loadGitignore`/`matchesGitignore`、`measureText`/`looksMinified`/`isMinifiedName`（不调用 `walkAndExtract`）。
- Produces `SpringConfigDiscoveryOptions { exclude?: readonly string[]; respectGitignore?: boolean; skipMinified?: boolean; maxFileBytes?: number; limits?: Partial<SpringConfigLimits>; signal?: AbortSignal }`。
- Produces `SpringConfigDiscovery { readonly sources: readonly SpringConfigSourceFact[]; readonly definitions: readonly SpringConfigDefinitionFact[]; readonly gaps: readonly SpringConfigGapFact[] }`。这是进入 `GraphBuildJob` 的唯一配置载荷，**不含**声明原始字符串或 YAML 文本。
- Produces `discoverSpringConfig(projectRoot: string, options?: SpringConfigDiscoveryOptions): Promise<SpringConfigDiscovery>`。

**Steps:**

- [ ] 写测试并确认失败，至少覆盖：`D-01` 多目录四个小写 basename 起始文件（含空/注释）与 `Application.yml`、`.YML`、`app.yml`、`.properties` 不被发现；`D-03` 根 `.gitignore`/`exclude` 排除不记缺口，最小化/超 `maxFileBytes`/真实路径出区记 `config_start_file_skipped` 且不进 `sources`；`D-04` 标量、序列、逗号、`optional:file:`、多级链和混合扩展名，origins 的 kind/文件/行/列与顺序正确；`D-05` 两个起始文件引用同一文件、A↔B 环，只解析一次且 origins 全保留、无缺口；`D-06` 无前缀/classpath/http/configtree/未知 scheme/通配符/占位符/分号/括号/方括号/缺失/目录/非 YAML/非字符串声明值，按类别断言缺口，合法兄弟条目仍追踪；`D-07` 子目录声明的相对路径按工作区根、区内绝对路径、区外/`..`/外指链接为 `outside_workspace`、区内符号链接按真实路径去重、被排除目标为 `excluded`。Windows 文件符号链接夹具优先用现有 `writeDirectoryLink` 的 junction 包住目标目录，避免要求创建文件符号链接的权限。
- [ ] 另加 `it("P-4 aborts discovery before reading the next source")`：用已中止的 `AbortSignal` 和含 YAML 的临时工作区，断言 `discoverSpringConfig` 以 `AbortError` 拒绝且没有返回半成品；测试中不得写入图。
- [ ] 实现发现：确认工作区真实根；递归目录时用 `isExcluded` 与根 `.gitignore` 规则（`respectGitignore` 默认 true），不按 `languages` 过滤；起始文件 basename 精确小写匹配四个模式；排序后按 FIFO 队列处理。读取前检查普通文件、真实路径在根内、大小、最小化；起始文件拒绝记 `config_start_file_skipped`，不加入 `sources`；关联目标先按 F-3 解析，再看扩展名、真实路径、存在性、排除/大小/最小化与可读性。每个路径只用规范工作区相对 POSIX 路径（`/`）记录与去重；所有 origins 保留。解析成功后只把 definitions、gaps 累加到 discovery；失败文件不贡献键或声明。`maxSources` 达到时不再接收来源、队列内已有来源继续；字节预算超限时不开始读该文件且不再读后续来源；深度超限只拒绝该目标并入队；`state.stopped` 时停止取队列；每种全局上限只记一条 `config_limit_exceeded`（按定位规则去重）。YAML 解析失败文件仍在 `sources` 中 `failed`。每个成功读取的文件按 parser 的 `status` 记 `indexed`/`partial`。
- [ ] 验证：`pnpm vitest run packages/tree-sitter/tests/spring-config-discovery.spec.ts`、`pnpm run build`、`lsp_diagnostics` 新文件。
- [ ] 提交：`git add packages/tree-sitter/src/spring-config-discovery.ts packages/tree-sitter/tests/spring-config-discovery.spec.ts && git commit -m "feat(config): discover spring yaml sources and imports"`。

## Task 4: 可信 Java 注解来源与字面量扫描

**Files:** Create `packages/tree-sitter/src/spring-config-java.ts`；Test `packages/tree-sitter/tests/spring-config-java.spec.ts`。不改变 `mybatis-java.ts` 的既有返回结构。

**Interfaces:**

- Consumes `tokenizeJava`（`mybatis-java.ts:150-299`）、`MyBatisSource`、`CodegraphNode`、既有 Java 语言 kind 映射（class/record→`class`、interface→`interface`、enum→`enum`、method/constructor→`method`、字段→`field`，`languages.ts:427-453`）。
- Produces `SpringConfigJavaBinding { sourceNodeId: string; filePath: string; line: number; column: number; bindingKind: "value"|"configuration-properties"; lookup: string; match: "exact"|"prefix" }`。
- Produces `SpringConfigJavaResult { readonly bindings: readonly SpringConfigJavaBinding[]; readonly gaps: readonly SpringConfigGapFact[] }` 与 `extractSpringConfigJavaBindings(javaSources: readonly MyBatisSource[], nodes: readonly CodegraphNode[]): SpringConfigJavaResult`。
- 本模块只做 J-1～J-5（来源证明、目标映射、字面量、占位符切分、前缀语法），并做 J-8 的身份去重；不做配置键匹配。

**Steps:**

- [ ] 写测试（先红灯）：`J-01` FQN、显式单类型 import；通配符 import、无 import 同名注解、非 Spring 自定义注解不产出也不记缺口；`J-02` `@Value` 字段/方法/构造器/方法参数/构造器参数与不支持目标；`@ConfigurationProperties` class/record/带 `@Bean` 方法/不带 `@Bean` 方法/接口/枚举/字段/参数；人为移除一条目标节点使绑定无图节点；`J-03` 匿名与 `value=` 字符串字面量、`+` 拼接、无 `${}` 字符串、纯 SpEL、缺失/额外属性/常量引用/方法调用；`J-04` 多占位符、重复键、默认值嵌套键、未配对 `${`、一好一坏、大小写与前后空白；`J-05` prefix/未命名 value/二者同时/都缺/非字面量/空/非法段，忽略 `ignoreUnknownFields`，目标无 `@Bean`。测试节点用真实 `walkAndExtract` + `resolveWorkspace` 从临时 Java 项目得到，不手写假节点 id；`J-01` 至少保留一个断言证明通配符 import 的注解不产出任何事实。
- [ ] 实现扫描器：自行扫描 token 流以保留 `@` 起始行列、参数上的注解、字段/方法/类的声明范围与名称；解析 package/import，建立仅显式单类型 import 的 FQN 可证明集合。`@Value` 仅按 J-3/J-4：单个匿名或 `value`、仅字符串字面量/文本块与 `+`；占位符成对扫描，顶层第一个 `:` 前的键取原样；未配对整条无引用并记一条；单键非法只跳该键；`@ConfigurationProperties` 取唯一 prefix/value 字面量、按 J-5 校验段；`@Bean` 必须自身来源可证明。目标映射按「同文件 + 对应图 kind + 声明名称 + 声明范围包含注解位置」唯一确定节点；record 的 class kind、constructor 的 method kind 要映射；无唯一节点或目标类型不支持时记 `config_binding_unsupported` 并跳过，不猜节点。注解位置用 `@` token 的行列。`@Value` 每个不同合法键一个绑定，前缀绑定 match=`prefix`、`@Value` match=`exact`。仅扫描 `source.language === "java"` 的已读入辅助源；空 `${` 的普通 `@Value` 字符串不记缺口。
- [ ] 验证：`pnpm vitest run packages/tree-sitter/tests/spring-config-java.spec.ts`、`pnpm run build`、`lsp_diagnostics`。
- [ ] 提交：`git add packages/tree-sitter/src/spring-config-java.ts packages/tree-sitter/tests/spring-config-java.spec.ts && git commit -m "feat(config): extract spring java binding facts"`。

## Task 5: 组装配置键节点、前缀匹配与引用事实

**Files:** Create `packages/tree-sitter/src/spring-config.ts`；Test `packages/tree-sitter/tests/spring-config-extract.spec.ts`。

**Interfaces:**

- Consumes `SpringConfigDiscovery`、`extractSpringConfigJavaBindings`、`parseSpringYaml`/`discoverSpringConfig`、`CodegraphNode`/`CodegraphEdge`、`resolveWorkspace` 的节点形状。
- Produces `SpringConfigReferenceFact { sourceNodeId: string; targetNodeId: string | null; bindingKind: "value"|"configuration-properties"; match: "exact"|"prefix"; lookup: string; filePath: string; line: number; column: number }`。
- Produces `SpringConfigFacts { readonly sources: readonly SpringConfigSourceFact[]; readonly definitions: readonly SpringConfigDefinitionFact[]; readonly references: readonly SpringConfigReferenceFact[]; readonly gaps: readonly SpringConfigGapFact[] }`。`references` 同时承载匹配（target 非 null）与未匹配（target null）；这是写库/查询的数据来源。
- Produces `SpringConfigExtraction { readonly nodes: readonly CodegraphNode[]; readonly edges: readonly CodegraphEdge[]; readonly facts: SpringConfigFacts }`。
- Produces `springConfigKeyId(key: string): string` 与 `extractSpringConfig(discovery: SpringConfigDiscovery | undefined, auxiliarySources: readonly MyBatisSource[] | undefined, existingNodes: readonly CodegraphNode[], indexedAt: number): SpringConfigExtraction`。
- 节点 id 为 `config-key:` 加 JSON 字符串编码的键（如 `config-key:"app.server[0].host"`）；`kind:"config_key"`、name/qualifiedName=key、language=`yaml`；文件位置取排序后的首条定义；不设 `isTest`、无相互边。引用边 `{ source: sourceNodeId, target: springConfigKeyId(key), kind: "references", line, column, provenance: "spring-config", metadata: { bindingKind, match, lookup } }`。

**Steps:**

- [ ] 写测试：`Q-01` 多文件/多文档/多行同键只产出一个节点，name/qualifiedName/kind/language/代表行列正确，近似键 id 不同，无 `contains`/伪 `calls`/YAML 文件节点；`references` 方向、行列、metadata、去重与源节点正确；`J-06` 用真实工作区 YAML（`app.serverName`、`app.server_name`、`app.serverName[0].host`、`app.servername.extra`、`app.servernames`、`application.foo` 等）配合 `@ConfigurationProperties(prefix=...)`，断言规范段前缀命中/不命中集合；`J-07` 零匹配 `@Value`/前缀、同一 `@Value` 一命中一未命中、重复键、一个前缀命中 N 键分别进入未匹配或匹配事实；`Y-03` 跨文件同键节点合并断言；另断言 `facts.references` 的匹配行带 target、未匹配行 target 为 null 且不生成边。
- [ ] 运行 `pnpm vitest run packages/tree-sitter/tests/spring-config-extract.spec.ts` 确认红灯。实现 `extractSpringConfig`：空 discovery 返回全空 facts、无节点无边的 `indexedAt` 无关结果；先调用 Java 绑定提取器；合并 YAML gaps 与 Java gaps；按 `definitions` 的 key 建键集合。精确 `@Value` 用 `Map<string, string>`（key→id）；前缀用「规范段序列 → 键 id 集合」索引：对每个键的映射段（跳过所有 `[n]`）计算规范段，把它的每个非空前缀都登记；绑定只查自己的完整规范段前缀，不遍历全部键。匹配只对存在的键生成节点/边。未匹配与匹配事实都按稳定身份去重；所有输出按 Q-4 规则排序，references 中 target null 的排序位置按 Q-4 的未匹配字段；`sources`/`definitions`/`gaps` 也规范排序。节点字段完整沿用 `CodegraphNode` 默认值，`updatedAt = indexedAt`。
- [ ] 验证：聚焦测试、`pnpm run build`、`lsp_diagnostics`。
- [ ] 提交：`git add packages/tree-sitter/src/spring-config.ts packages/tree-sitter/tests/spring-config-extract.spec.ts && git commit -m "feat(config): assemble config nodes and references"`。

## Task 6: 持久化四表并把配置阶段接入构建与索引入口

**Files:** Modify `packages/tree-sitter/src/schema.ts`（`SCHEMA` :35-78、`REQUIRED_INCREMENTAL_TABLES` :127-137、`WriteInput` :145-159、`writeGraphUnlocked` :298-408）；Modify `packages/tree-sitter/src/graph-worker.ts`（`GraphBuildJob` :20-35、`buildGraphJob` :87-112）；Modify `packages/tree-sitter/src/index.ts`（`runIndex` :898-974、`GraphBuildJob` 构造与导出）；Test `packages/tree-sitter/tests/spring-config-build.spec.ts`、`packages/tree-sitter/tests/spring-config-index.spec.ts`。

**Interfaces:**

- Consumes `SpringConfigDiscovery`、`SpringConfigExtraction`、`SpringConfigFacts`、`SpringConfigSourceFact`、`SpringConfigDefinitionFact`、`SpringConfigReferenceFact`、`SpringConfigGapFact`。
- Produces `WriteInput.springConfig?: SpringConfigFacts`；`GraphBuildJob.springConfig?: SpringConfigDiscovery`。
- 四表 DDL（schema v4，`SCHEMA` 中始终创建）：
  - `config_sources(path TEXT PRIMARY KEY, origins_json TEXT NOT NULL, status TEXT NOT NULL)`。
  - `config_definitions(id INTEGER PRIMARY KEY, key TEXT NOT NULL, file_path TEXT NOT NULL, line INTEGER NOT NULL, column INTEGER NOT NULL, document INTEGER NOT NULL, file_profile TEXT, on_profile_json TEXT)`。
  - `config_references(id INTEGER PRIMARY KEY, source_node_id TEXT NOT NULL, target_node_id TEXT, binding_kind TEXT NOT NULL, match_kind TEXT NOT NULL, lookup TEXT NOT NULL, file_path TEXT NOT NULL, line INTEGER NOT NULL, column INTEGER NOT NULL)`。
  - `config_gaps(id INTEGER PRIMARY KEY, kind TEXT NOT NULL, file_path TEXT, line INTEGER, column INTEGER, detail TEXT NOT NULL)`。
  - 另建 `idx_config_definitions_key`、`idx_config_references_target`、`idx_config_references_source`。`origins_json` 只存 `kind`/`declaredBy`；`on_profile_json` 只存标签字符串数组或 null；不得存声明原始路径文本或任何配置值。
- `writeGraph` 的 `WriteInput` 不带 `springConfig` 时写入空配置事实，但四表仍存在。

**Steps:**

- [ ] 写失败测试：`S-01` 空配置 `writeGraph` 后检查 `PRAGMA table_info` 四表可读写、`schema_versions` 仍为 4；写入含 sources/definitions/references/unmatched/gaps 的事实后逐表行数与列值正确、ids 稠密排序稳定；`Q-03` 同一输入带/不带配置事实分别 `buildGraphJob`，断言 `filesIndexed`/`filesSkipped`/`filesMinified`/`filesReused`、`files` 表、非配置节点/边和 status 计数一致，只有 `config_key`/`references` 增加；`S-06` 运行 `packages/tree-sitter/tests/schema.spec.ts` 和 `packages/tree-sitter/tests/mybatis-integration.spec.ts`，更新因新增表导致的 fixture 枚举但不得改 `filesIndexed=4` 断言。
- [ ] 写 `spring-config-index.spec.ts`：完整 `Context` + `Codegraph` + `LocalFileSystem` + `CodegraphTreeSitter` 索引临时项目，再 `await import("../../sqlite/src/index.ts")` 注册 store。`D-02` 设置 `languages:["typescript"]` 后仍发现起始/关联 YAML 并抽取键（此时可先用直接检查 DB 四表断言，Task 8 再用 `config` 查询）；`J-08` Java 被 `exclude`/`.gitignore`/`languages` 排除时无绑定、无未匹配、无绑定缺口而 YAML 照常，同时断言 report 的 files 计数不受影响；`E-03` 在 YAML 值/注释/块标量/Java 常量表达式/解析失败输入中埋哨兵，直接扫描四表全部文本列、`nodes`/`edges` 文本列及 `details`，断言哨兵不出现；构建后确认 `files` 不含 YAML。
- [ ] 实现 `schema.ts`：新增四表 DDL/索引常量；全新构建在事务中插入四表数据（空事实也建表）；`config_references` 的显式 id 按排序后 1..n 写入，`target_node_id` 对未匹配为 NULL；`writeGraphStats` 不统计配置表；`status` 行数不受影响。`buildGraphJob`：在 `resolveWorkspace` 后调用 `extractSpringConfig(job.springConfig, job.auxiliarySources, graph.nodes, job.indexedAt)`；先像现在一样调用 `extractMyBatisData` 合并，再把配置节点按 id 合并（保留已有节点优先的冲突检查逻辑，配置键 id 不冲突）、把配置边追加在最终 `edges` 末尾（必须先于 writeGraph，确保是所有边之后），把 `facts` 放进 `WriteInput.springConfig`；不把配置阶段放进 `resolveWorkspace`。`runIndex`：在 `walkAndExtract` 之后调用 `discoverSpringConfig(projectRoot, { exclude: config.exclude, respectGitignore: config.respectGitignore, skipMinified: config.skipMinified, maxFileBytes: config.maxFileBytes, signal })`，将结果作为 `springConfig` 放入 job；确保手动、自动、后台 worker 都走同一 `GraphBuildJob` 字段；配置发现抛出的取消错误原样传播，不转成失败记录。
- [ ] 验证：`pnpm vitest run packages/tree-sitter/tests/spring-config-build.spec.ts packages/tree-sitter/tests/spring-config-index.spec.ts packages/tree-sitter/tests/schema.spec.ts packages/tree-sitter/tests/mybatis-integration.spec.ts`、`pnpm run build`、`lsp_diagnostics` 修改文件。
- [ ] 提交：`git add packages/tree-sitter/src/schema.ts packages/tree-sitter/src/graph-worker.ts packages/tree-sitter/src/index.ts packages/tree-sitter/tests/spring-config-build.spec.ts packages/tree-sitter/tests/spring-config-index.spec.ts && git commit -m "feat(config): persist config facts and index spring yaml"`。

## Task 7: 增量写入整体替换与缺表回退

**Files:** Modify `packages/tree-sitter/src/schema.ts`（`REQUIRED_INCREMENTAL_TABLES`、`isIncrementalTarget` :514-525、`tryIncrementalWrite` :535-664）；Test `packages/tree-sitter/tests/spring-config-incremental.spec.ts`（追加到 `incremental.spec.ts` 的公共 fixture 可复用则复用）。

**Interfaces:**

- Consumes `tryIncrementalWrite` 现有 `validated` 边界、`readSequence`/`replaceTail` 模式与 `WriteInput.springConfig`。
- Produces 内部 `CONFIG_TABLE_COLUMNS` 和 `configStoreConsistent(db): boolean`：四表存在、每表包含约定列、`config_sources.path` 无重复、`config_definitions/config_references/config_gaps` 的 `id` 排序后恰为 1..n（无缺号无重复）。`isIncrementalTarget` 在既有必需结构检查后调用它；失败返回 false 走全新临时库。
- 增量成功路径在同一 `BEGIN IMMEDIATE` 事务内、**`validated = true` 之后、COMMIT 之前**，对四表执行 `DELETE` 再按规范排序插入当前输入（含空集合），不依赖 suffix diff；任何插入失败抛出并回滚整个事务，旧图、旧配置表与 status 保持不变。

**Steps:**

- [ ] 写测试：`S-03` 用达到既有阈值的大图（复用 `incremental.spec.ts` 的 24 文件/990 节点法），先 `writeGraph` 含配置键/边/sources/definitions/匹配与未匹配引用/缺口；再改输入：删除旧键及旧边、添加新键和共享键、改 Java 源节点和注解、改 sources/origins、改 profile 标签、增删缺口与未匹配项；`writeGraph` 后断言 `stat.ino` 未变、配置节点与 `references` 边和四表**完全等于**一份全新构建，旧键/旧缺口/旧 origins 无残留，`files`/计数不变，`node` 引用的源节点更新；`S-04` 分别构造缺少一张配置表、删掉必需列、把某表 ids 挖空或插重复 id 的旧图，再 `writeGraph`，断言 `.ino` 改变且结果等于全新构建，旧事实不残留；`S-05` 给 `WriteInput.springConfig` 注入一行非法事实（如 gap 的 `detail` 为 `undefined as unknown as string`）让事务在配置插入阶段失败，断言 rejects、数据库 inode 与表快照完全不变、`status.json` 不变、旧 `config` 可读（Task 8 前用直接表快照）。
- [ ] 确认新测试红灯。实现 `CONFIG_TABLE_COLUMNS`/`configStoreConsistent`，将四表加入 `REQUIRED_INCREMENTAL_TABLES` 并加入结构校验；把配置表行校验放在 `validated = true` 之前；把整表替换放进事务。不要把配置表加入 `replaceTail`（其前缀假设不适合配置数据）。确保 `writeGraphStats` 与 `sqlite_sequence` 不因显式 ids 漂移，配置表存在显式 id 的序列可接受重置。
- [ ] 验证：`pnpm vitest run packages/tree-sitter/tests/spring-config-incremental.spec.ts packages/tree-sitter/tests/incremental.spec.ts`、`pnpm run build`、`lsp_diagnostics`。
- [ ] 提交：`git add packages/tree-sitter/src/schema.ts packages/tree-sitter/tests/spring-config-incremental.spec.ts && git commit -m "feat(config): replace config facts on incremental writes"`。

## Task 8: SQLite `config` 查询、过滤、缺口隔离与旧图兼容

**Files:** Create `packages/sqlite/src/config.ts`；Modify `packages/sqlite/src/run.ts`（导入与 switch :37-96）、`packages/sqlite/src/index.ts`（如需 store worker 请求透传说明，验证后不额外改）；Test `packages/sqlite/tests/config.spec.ts`、`packages/tree-sitter/tests/spring-config-query.spec.ts`。

**Interfaces:**

- Consumes `CodegraphConfigRequest`、`CodegraphConfigResult`、`DatabaseSync`、`CodegraphError`、`packages/service/src/assert.ts`。
- Produces `queryConfig(db: DatabaseSync, request: CodegraphConfigRequest): CodegraphConfigResult`（可在内部拆成读取/过滤/排序函数），`runStoreQuery` 的 `case "config"` 调用它，default 的 `assertNever` 不变。
- 请求校验：`limit` 必须是有限正整数；`path` 必须是非空字符串、相对 POSIX、不含反斜杠/NUL、分段不含 `..` 或 `.`、不是绝对路径，去掉前导 `./` 与末尾 `/` 后不能为空；`key` 若存在必须为字符串。非法参数抛 `CodegraphError("Codegraph config request: <reason>", "CODEGRAPH_INVALID_REQUEST")`（如已有参数错误码/工厂，优先复用现有码与文案格式，只新增确实缺少的错误码并导出）。
- 查询表缺失判定：四表不是全部存在（包括只存在部分）即返回不可用，不查询任何坏表；四表全部存在但任何读取/列缺失/节点引用缺失导致 SQLite 或形状错误时，抛 `CODEGRAPH_MALFORMED_INDEX`（复用 store 现有包装方式），不得降级为 unavailable／空结果。不可用结果仍回显请求里的 `key`/`path` 过滤字段。

**Steps:**

- [ ] 在 `packages/sqlite/tests/config.spec.ts` 先写失败测试（用 `DatabaseSync` 建临时库和真实的 `SCHEMA`/手工四表；四表夹具不经过 mock）：至少覆盖 `Q-04` 响应完整字段、四列表各自 `limit=1` 与足够大、`total*` 为过滤后截断前、键内 definitions/bindings 完整、排序（含缺 filePath gap 最后）、空结果所有字段存在；`Q-05` `key` 精确边界（app/app.server/app.server[0]/application）、文件/目录 `path`、范围外定义但范围内 references 的键保留全部定义与绑定、无 filePath gap 在带 path 时省略、key+path 同时；`Q-06` 缺表/四表不齐的旧图（可通过先 `writeGraph` 后 DROP 四表模拟旧图）、可用零 YAML、有缺口但过滤不返回、查询 limit 不改变 coverage；`E-05` 四表存在但删一列或把某表改坏后查询抛明确错误；另断言查询前后文件内容/数据库表快照不变。请求校验测试：limit 0/-1/1.5/NaN、绝对或含 `..`/反斜杠的 path 抛错。
- [ ] 在 `packages/tree-sitter/tests/spring-config-query.spec.ts` 用真实索引建立同时含 YAML/Java 和 `data_gaps` 的图并注册 sqlite（复用 `mybatis-integration.spec.ts` 的 `Context` 模式，必要时复用其 SQL/project fixture）：覆盖 `Q-02` 对配置键执行 `search`（name/kind/language）、`node`（incoming references）、`impact`（键 → 绑定 Java 节点 → 其调用者）、`trace`（Java 绑定节点 → 键）、`callers`/`callees` 不返回配置引用且所有查询不崩溃；`Q-07` 构建后删除/改写 YAML 与 Java 源文件，不重建，再执行 `config`/`node`/`impact`/`trace`，结果和数据库快照完全不变；`Q-08` 同图有 SQL data gaps 与 config gaps，断言 `mapping` 不含配置缺口且 `data_gaps` 无配置行、`config` 不含 SQL 数据层缺口、配置键/引用不是表列或数据边；`E-01` 一文件语法失败且含 import、另一文件部分不支持且有合法键、Java 一条不支持目标和合法绑定：经完整索引与 `config` 查询得到合法事实、`partial` 和正确缺口；`E-02` 用注入的小阈值（经 `discoverSpringConfig(...,{limits})` + `buildGraphJob` + `writeGraph` + sqlite 插件查询的真实构建函数，不走 mock）分别触发六种上限，断言每种 `config_limit_exceeded`、`partial`、保留/停止范围与来源状态、查询 limit 不记缺口；`E-04` 在区外/外指链接/URL/classpath/目录/通配符/占位符放可识别键，断言经索引后均只有对应缺口、键不出现且合法本地键仍可查；`S-02` 先 `writeGraph` 后 DROP 四表构造旧 v4，执行 `mapping/files/node` 等既有查询与 `config`，确认旧图不可用且查询不建表不改文件，再用 `ctx.codegraph.index(root)` 重建后四表/配置事实和既有事实都在；另加一条失败重建测试（索引前把 YAML 改为不可读或源目录破坏导致构建失败），确认旧图与旧配置结果不变。
- [ ] 实现 `packages/sqlite/src/config.ts`：先按 `sqlite_master` 检查四表全存在；不存在返回完整不可用结构（空数组、0 计数、false 标志、回显 filters）；全存在则在一个只读连接内一次读取 sources/definitions/references/gaps/nodes，构造键节点、定义、绑定和未匹配列表。`coverage` 由全表 `config_gaps` 是否存在决定（过滤前）。`key` 只过滤 `keys`；`path` 对 sources/unmatched/gaps 按文件或目录前缀，对 keys 保留任一 definition 或匹配/未匹配 references 边所在文件在范围内的键，并带出该键全部 definitions 与全部匹配 bindings；无 filePath 的 gap 在带 path 时不返回。所有过滤后再求 `total*`，最后分别应用 `limit`。排序用显式比较器，不用 `localeCompare`；可选字段缺失放最后并给稳定 tiebreak。对引用任一源/目标节点不存在、列缺失、JSON 形状错误抛 `CodegraphError(..., "CODEGRAPH_MALFORMED_INDEX")`。将 `config` case 接入 `run.ts`，验证 worker 序列化与 `shouldOffloadQuery` 路径无需特判（在 `packages/sqlite/tests/worker.spec.ts` 或本测试加一条迫使 offload 的 config 请求，断言结果结构不丢）。
- [ ] 验证：`pnpm vitest run packages/sqlite/tests/config.spec.ts packages/sqlite/tests/worker.spec.ts packages/tree-sitter/tests/spring-config-query.spec.ts packages/tree-sitter/tests/mybatis-integration.spec.ts`、`pnpm run build`、`lsp_diagnostics`。
- [ ] 提交：`git add packages/sqlite/src/config.ts packages/sqlite/src/run.ts packages/sqlite/src/index.ts packages/sqlite/tests/config.spec.ts packages/sqlite/tests/worker.spec.ts packages/tree-sitter/tests/spring-config-query.spec.ts && git commit -m "feat(config): query config facts from sqlite"`（未改的路径不要加入；若用现有测试加断言则只加实际修改文件）。

## Task 9: 模型可见工具参数、投影、渲染与输出预算

**Files:** Modify `packages/tool/src/schema.ts`（`QUERY_OPERATIONS` :19-39、输出成员与参数 :737-882、BUDGET/FRESHNESS 复用）；Modify `packages/tool/src/index.ts`（description :396-398、prompt :139-141、`callTitle` :541-546、`run`/`dispatch` :847-915 与 :1375-1433、末尾 `assertNever` :1636）；Modify `packages/tool/src/render.ts`（`renderBody` :539、mapping case :959-1018）；Modify `packages/tool/src/output-budget.ts`（`makeSteps` :258-357、`isBudgeted` :359-377、`applyOutputBudget` :386）；Test `packages/tool/tests/config.spec.ts`、追加 `packages/tool/tests/output-budget.spec.ts`。

**Interfaces:**

- Consumes `CodegraphConfigResult` 与 store query；工具 snake_case 输出：`{ operation:"config", project_path, available, reason?, coverage?, key?, path?, sources:[{path, origins:[{kind, declared_by?:{path,line,column}}], status}], total_sources, sources_truncated, keys:[{key, node:SYMBOL, definitions:[{path,line,column,document,file_profile?,on_profile?}], bindings:[{source:SYMBOL, path,line,column, binding_kind, match, lookup}]}], total_keys, truncated, unmatched_references:[{source:SYMBOL, path,line,column,binding_kind,lookup}], total_unmatched_references, unmatched_references_truncated, gaps:[{kind,path?,line?,column?,detail}], total_gaps, gaps_truncated, freshness }`。使用现有 `SYMBOL`、`BUDGET`、`FRESHNESS` 字段组及 `withFreshness` 机制；服务层 camelCase 在工具层明确逐字段转换，不能直接 spread 后改名遗漏嵌套源节点。
- 参数新增 `key`（string，描述为精确键前缀过滤，仅匹配完整段/下标边界），`path` 描述更新为 config 可按文件/目录过滤配置事实，`limit` 描述说明四个顶层列表各自独立截断、必须为正整数。`QUERY_OPERATIONS`、`CODEGRAPH_PARAMETERS.operation.enum`、输出 `oneOf` 与 schema 导出类型同步加入 `config`。

**Steps:**

- [ ] 写失败测试 `packages/tool/tests/config.spec.ts`：通过真实 tool 注册/handler（参照 `tool-codegraph.spec.ts` 的 Context 测试方式）或导出的 schema + dispatch 辅助，覆盖 `Q-08`：工具 schema 接受 `config` 与 `key` 参数，并拒绝未知参数；请求转发带正确 root/key/path/limit；输出 projection 的 snake_case 字段和嵌套 `node`/`source`/`declared_by` 名称准确；`available:false` 渲染清晰显示「配置未索引」，不出现「没有引用」字样；可用零 YAML 显示为空但不是未索引；`coverage:"partial"` 时即使缺口列表为空也显示全图缺口总数；截断显示 total 与 truncation；不把配置缺口混入 SQL/mapping 文案；`limit` 为 0/-1/1.5 时工具自己拒绝，大于 tool max 按现有 `bounded` 截到 max，默认 20；`path` 非字符串等由 schema/store 拒绝。另直接测 schema 的 config 输出成员可接受 `...BUDGET` 字段；在 `output-budget.spec.ts` 加 `it("budgets config lists independently and preserves totals")`：构造超预算 config 结果，断言裁剪后 `sources/keys/unmatched_references/gaps` 各自 的截断位、total 不变、其余列表仍可保留，且 `isBudgeted("config")` 为真。
- [ ] 实现 tool schema：新增 config 输出成员（完整 required 列表；空态用 optional 而非可省略数组）、参数 key、operation enum、描述；所有 config 结果顶层数组必填。实现 `index.ts` 的 config case：在调用 `bounded` 前检查用户传入的 `limit`（若提供必须整数且 > 0，否则抛 `CodegraphError`，沿用工具现有错误入口）；`limit = bounded(args.limit, config.defaultLimit, config.maxLimit)`；构造 `{operation:"config", projectRoot: root, ...(args.key !== undefined ? {key: args.key} : {}), ...(args.path !== undefined ? {path: args.path} : {}), limit}`；调用 `ctx.codegraph.query`，然后投影所有服务字段为 snake_case 工具结果。更新 `callTitle` 为 config 显示 key 或 path（不泄露值）；更新 prompt/description，使模型知道何时用 `config`（Spring 配置键定义、Java 绑定、未匹配引用、缺口）以及它不支持通用 YAML 代码符号。`renderBody` 增加 config：先输出 available/reason 或 coverage 与计数，再输出 sources/origins、keys（定义与绑定）、未匹配、缺口和截断提示；任何列表为空时只陈述该列表为空，不将未索引说成空。`output-budget.ts` 的 `makeSteps` 增加 config 分支，按 `keys`→`unmatched_references`→`sources`→`gaps` 的顺序用现有裁剪 helper 缩到预算内，同时把对应 `truncated`/`unmatched_references_truncated`/`sources_truncated`/`gaps_truncated` 设为 true 并保持 totals；将 `config` 加入 `isBudgeted`。
- [ ] 验证：`pnpm vitest run packages/tool/tests/config.spec.ts packages/tool/tests/output-budget.spec.ts packages/tool/tests/tool-codegraph.spec.ts`、`pnpm run build`、`lsp_diagnostics`。
- [ ] 提交：`git add packages/tool/src/schema.ts packages/tool/src/index.ts packages/tool/src/render.ts packages/tool/src/output-budget.ts packages/tool/tests/config.spec.ts packages/tool/tests/output-budget.spec.ts && git commit -m "feat(config): expose config through the codegraph tool"`（只加入实际改动的文件）。

## Task 10: 性能夹具、最终矩阵审计与文档验收

**Files:** Create `packages/tree-sitter/tests/spring-config-performance.spec.ts`；Modify `README.md`、`README.zh.md`、`packages/service/README.md`、`packages/sqlite/README.md`、`packages/tree-sitter/README.md`、`packages/tool/README.md`、`AGENTS.md`；可选更新与接口相邻的 JSDoc（若前序任务遗留）。

**Steps:**

- [ ] 写 `P-01` 测试（先确认可运行）：在临时工作区生成至少 40 个 YAML（`application.yml` 加多级 import、多文档、总计 3000+ 叶键、含 profile 标签与缺口）和至少 300 个真实 Java 绑定（一个或多个 Java 文件，含未匹配与 `@ConfigurationProperties`），通过完整 `ctx.codegraph.index` 与 sqlite 插件构建并查询 `config`/`search`/`node`/`impact`，断言总键数、边数、来源数、未匹配数正确、无意外 `config_limit_exceeded`、查询 limit 正常生效、重复执行增量写入不改变结果；不写毫秒阈值。再以低 limits 跑一次上限夹具确认截断和 `partial`。另用代码级断言检查 `LANGUAGE_TABLE` 仍无 `.yml`/`.yaml`/`.xml` 新解析器，`walk` 结果中的 `files` 不含 YAML，作为 P-2/S-06 的回归。
- [ ] 按 SPEC-1 第 12 节逐行核对测试矩阵：用 `rg` 找到所有 ID 测试名（`D-01`…`P-01`），为每条映射到具体测试文件；本计划映射表见下，缺失的行在当前任务补到所属包的测试文件并先红后绿。运行全部相关包测试，修复真实回归（不得为让测试通过而放宽规格中的核心断言）。
- [ ] 文档更新（DOC-1～DOC-7）：
  - `README.md` 与 `README.zh.md` 操作表加入 `config` 并保持两份语义一致；范围限制段删除把 Spring 配置桥列为不做的说法，保留通用 XML/YAML 不在范围；加入 config 请求/结果/排序/独立 limit/过滤/available/coverage/unmatched/gaps 专节；写清四类小写 basename、三个声明键、`optional:`+`file:`、工作区根相对、不解析 classpath/远程/目录/通配符/占位符、不算 profile/优先级/值；写清 K/F/J/Q/S/L/E 相关边界、默认上限与触发语义、schema v4/旧图/增量回退、YAML 不进 `files` 与 freshness 限制。
  - 相关包 README 与 `AGENTS.md` 补充配置阶段、四表、`config_key`/`references`/`spring-config`、查询操作和测试门禁；更新 `service`/`sqlite`/`tool` 的 JSDoc 与用户 README 字段示例，用实际查询输出核对名称，不夸大支持。
  - 检查 DOC-1～DOC-7：逐条对照，确认未写入配置值/敏感细节；确认两份 README 除语言外字段与限制一致；确认依赖 `yaml@2.9.1` 精确版本与锁文件。
- [ ] 验证全部：`pnpm vitest run packages/tree-sitter/tests/spring-config-yaml.spec.ts packages/tree-sitter/tests/spring-config-discovery.spec.ts packages/tree-sitter/tests/spring-config-java.spec.ts packages/tree-sitter/tests/spring-config-extract.spec.ts packages/tree-sitter/tests/spring-config-build.spec.ts packages/tree-sitter/tests/spring-config-index.spec.ts packages/tree-sitter/tests/spring-config-incremental.spec.ts packages/tree-sitter/tests/spring-config-query.spec.ts packages/tree-sitter/tests/spring-config-performance.spec.ts packages/sqlite/tests/config.spec.ts packages/tool/tests/config.spec.ts`，再运行 `pnpm run build`、`pnpm test`；对全部修改的 TS 文件运行 `lsp_diagnostics`。
- [ ] 提交：`git add <本任务改动的测试和文档文件> && git commit -m "test(config): cover performance and document spring config bridge"`（文档与测试可拆成两个提交：`docs: document spring config bridge` 和 `test(config): add config performance coverage`）。

## 测试矩阵到任务/文件的映射（主映射）

| ID | 任务 | 测试文件 / 说明 |
|---|---|---|
| D-01、D-03、D-04、D-05、D-06、D-07 | 3 | `packages/tree-sitter/tests/spring-config-discovery.spec.ts` |
| D-02 | 6 | `packages/tree-sitter/tests/spring-config-index.spec.ts` |
| Y-01、Y-02、Y-04～Y-07 | 2 | `packages/tree-sitter/tests/spring-config-yaml.spec.ts` |
| Y-03 | 2、5 | YAML 多文档在 `spring-config-yaml.spec.ts`；跨文件同键合并在 `spring-config-extract.spec.ts` |
| Y-08 | 2、8 | 解析位置/不存值在 `spring-config-yaml.spec.ts`；持久化与查询不泄露在 `spring-config-index.spec.ts` 与 `spring-config-query.spec.ts` |
| J-01～J-05 | 4 | `packages/tree-sitter/tests/spring-config-java.spec.ts` |
| J-06、J-07 | 5 | `packages/tree-sitter/tests/spring-config-extract.spec.ts` |
| J-08 | 6 | `packages/tree-sitter/tests/spring-config-index.spec.ts` |
| Q-01 | 5 | `packages/tree-sitter/tests/spring-config-extract.spec.ts` |
| Q-02、Q-05～Q-08、E-01、E-02、E-04、S-02 | 8 | 查询集成在 `packages/tree-sitter/tests/spring-config-query.spec.ts`；纯请求/过滤/旧图/损坏表在 `packages/sqlite/tests/config.spec.ts`；Q-08 工具呈现另见 Task 9 |
| Q-03 | 6 | `packages/tree-sitter/tests/spring-config-build.spec.ts` |
| Q-04 | 8 | `packages/sqlite/tests/config.spec.ts` |
| Q-08（工具） | 9 | `packages/tool/tests/config.spec.ts`、`output-budget.spec.ts` |
| S-01 | 6 | `packages/tree-sitter/tests/spring-config-build.spec.ts` |
| S-03、S-04、S-05 | 7 | `packages/tree-sitter/tests/spring-config-incremental.spec.ts` |
| S-06 | 6、10 | 既有回归在 Task 6；最终完整 `pnpm test` 在 Task 10 |
| E-03 | 6、8 | 索引落盘哨兵检查在 Task 6；查询/渲染哨兵检查在 Task 8、9 |
| E-05 | 8 | `packages/sqlite/tests/config.spec.ts` |
| P-01 | 10 | `packages/tree-sitter/tests/spring-config-performance.spec.ts` |
| P-4（取消） | 3、6 | 发现阶段中止在 `spring-config-discovery.spec.ts`；索引路径取消传播在 `spring-config-index.spec.ts` |

## 自审记录

- 规格覆盖：F/D、Y、J、Q、S、E、P 的每个矩阵行都有唯一主映射；N-1～N-4 由 Task 5/6 的绑定与边形状测试覆盖，L-1 六类上限由 Task 8 的 E-02 覆盖，P-2/P-3 由 Task 10 回归/构造夹具与 Task 5 前缀索引实现覆盖，P-4 由 Task 3/6 取消测试覆盖。
- 类型一致性：`SpringConfigFacts.references` 中 `targetNodeId: null` 同时表示未匹配；查询输出把 target null 的行归入 `unmatchedReferences`，非 null 行按目标键归入 `bindings`。工具层 snake_case 字段与 schema 成员必须一一对应，`ConfigBinding.match` 映射为 `match`。
- 顺序与稳定：配置边在 `buildGraphJob` 最终并入并排在所有代码/数据边之后；配置表不使用 `replaceTail`；绘图/查询排序全部显式比较，避免 locale 与对象键顺序影响。
- 隔离：`config_gaps` 与 `data_gaps` 分表、分查询、分工具文案；`mapping` 不读配置模块；`search`/`node`/`impact`/`trace` 仅通过既有节点/边自然看到配置键与引用，`callers`/`callees` 不特判。
- 向后兼容：schema v4；四表只在全新构建/成功增量中写入；旧图缺表或四表不齐返回不可用且不改库；列缺失或读取失败则明确报错。
- 主要风险点均落在 Review Focus 的测试与 Task 验证步骤中；若实现 `extractSpringConfigJavaBindings` 时发现既有 tokenizer 不能无损保留 `@` 列位置，应在本模块内补 token 位置解析，不改 MyBatis 行为。
- 文档验收不自动断言，Task 10 要求逐条核对并实际查询字段示例；任何无法验证的条款在最终交付说明中列出，不得以未覆盖冒充通过。
