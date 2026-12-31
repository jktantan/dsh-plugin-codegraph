# @jktantan/dsh-plugin-codegraph

[English](README.md) | 中文

[![dshfind](https://dshfind.com/api/badge/jktantan/dsh-plugin-codegraph?lang=zh)](https://dshfind.com/zh/plugins/jktantan/dsh-plugin-codegraph?ref=badge)

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）加上结构化代码理解能力。

> **Fork 声明：** 本项目 fork 自 CC ZHAO 的 [`dsh-plugin-codegraph`](https://github.com/CC19990113/dsh-plugin-codegraph)，由 `@jktantan/dsh-plugin-structgraph` 更名延续而来，继续以原 MIT 许可分发；修改与新增部分的版权归 jktantan（Copyright (c) 2026 jktantan）。见[致谢](#致谢)与 [LICENSE](LICENSE)。

发布历史见 [CHANGELOG.md](CHANGELOG.md)；发布流程见 [RELEASING.md](RELEASING.md)。

它给 agent 两个工具——`codegraph` 与 `codegraph_index`，让它能问清**这个符号在哪声明**、**谁在调用它**、**改动它会牵动什么**、**一个符号如何到达另一个**，答案来自预建索引，而不是文本搜索。

```sh
dsh plugin --profile <name> add @jktantan/dsh-plugin-codegraph
```

## 界面语言

插件的管理页标题、描述与详情页，五个组件行的标题和描述，以及会话输入区的状态胶囊、详情对话框和「图谱上下文」看板，都通过 DSH 官方 locale 元数据与客户端 locale 服务同时支持中文和英文。面板把客户端 locale 服务声明为依赖，跟随当前界面语言并随语言切换重新渲染；如果词典注册失败，面板会继续工作并回退到英文。模型侧契约不受界面语言影响：`codegraph` 与 `codegraph_index` 的工具名、参数、结果和提示始终是英文。结构提醒是唯一可单独切换语言的模型侧文本：`structureHint` 默认开启，`structureHintLanguage` 默认 `'en'`；设为 `'zh'` 时，探索、编辑与刷新三阶段的建议提醒保持中文，不影响界面 locale 或工具契约。`/codegraph` 命令的反馈目前只有中文。

## 为什么需要它

agent 改代码前会先问结构问题，而它常用的工具要么答不好，要么根本答不了：

- **grep** 会命中注释、字符串和无关的同名标识符，也无法回答“谁调用它”。
- **LSP** 答案精确，但每种语言要跑一个服务器、工作区索引要热起来，而且要的是*光标位置*，不是符号名。

符号图能用一次便宜的查询回答这些问题。这个插件把两半都装进来：一个从磁盘图回答查询的**存储**，以及一个建图的**索引器**，新工作区不需要任何外部工具。

## 模型得到什么

两个工具，刻意分开。

### `codegraph` —— 二十个只读操作

| 操作 | 回答 | 必填 |
|---|---|---|
| `search` | 符号在哪声明？ | `query` |
| `node` | 单个符号及其直接调用者和被调用者 | `symbol` |
| `explain` | 单符号简报：签名/docstring、按生产/测试分组的直接调用者与被调用者、可达索引测试和风险 | `symbol` |
| `callers` | 谁调用了它？ | `symbol` |
| `callees` | 它调用了谁？ | `symbol` |
| `impact` | 改动它可能到达什么？ | `symbol` |
| `mapping` | SQL 表 ↔ 实体映射（按库组）：每列的实体与字段、只读不匹配报告和提取缺口 | — |
| `config` | Spring YAML 配置键及引用它们的 Java 绑定：来源、定义、绑定、未匹配引用与提取缺口；不保存配置值 | — |
| `changed` | 工作区改动触及哪些符号和测试？ | — |
| `tests` | 哪些索引测试依赖这个符号？ | `symbol` |
| `trace` | 一个符号如何到达另一个？ | `from`、`to` |
| `files` | 某个目录或 glob 下索引了什么？ | — |
| `status` | 索引多大、是否新鲜？ | — |
| `outline` | 一个文件里的全部声明，按源码顺序 | `file` |
| `symbol_at` | 某文件位置属于哪个声明？ | `file`、`line` |
| `unresolved` | 哪些调用点没有解析出边？ | — |
| `explore` | 相关声明与受预算约束的源码 | `query` |
| `context` | 与任务相关的一切，附带受预算约束的源码 | `task` |
| `overview` | 目录模块、跨模块边族、枢纽符号和测试线索 | — |
| `review` | 按 hunk 匹配的未提交 diff：相交声明、紧凑直接调用者、可达索引测试和风险 | — |

`mapping` 是图中 MyBatis/MyBatis-Plus、JPA 与 Spring Data JPA 数据层的只读视图。索引会提取独立的 `.sql` 迁移、Java SQL 注解、XML mapper（`namespace`、statement、`resultMap`、`sql`/`include`）、MyBatis-Plus `@TableName`/`@TableId`/`@TableField` 实体映射，以及同方法内的 Wrapper 调用；带 `@Entity` 的 Java 类按 JPA 注解或命名约定映射表/列，直接继承标准 Spring Data 仓库接口的 Java 接口会为派生查询和 `@Query` 生成 statement 及其表/列读写边。每个被提取的 SQL 或 Spring Data 来源（`.sql` 文件、XML mapper，或 SQL 注解、Wrapper、Spring Data 仓库方法所在的 Java 文件）都解析出一个逻辑**库组**（`database`）和一种**方言**（`mysql`、`postgres` 或 `generic`）。表与列成为带库组命名空间的节点——`table:<database>:<table>` 与 `column:<database>:<table>.<column>`——因此两个库组可以同时拥有 `users` 而不会合并；`defines`、`reads`、`writes`、`maps` 边只连接同一库组内的节点，`reads`/`writes` 边 metadata 记录 `database` 与 `dialect`。实体类与字段仍是单个代码节点；多个库组的 mapper 引用同一实体时，每个库组各自建立到本库表/列的 `maps` 边与表映射。实体/字段注解、XML `resultMap` 列与 Wrapper 字符串列会按物化所在库组的方言规范化名称：`postgres` 库组中双引号标识符保留原大小写（连写双引号反转义为一个引号）而未加引号值折为小写，`mysql`/`generic` 库组保持 v1 小写规范形式——因此被不同方言库组引用的同一实体在各库组分别映射到各自的表/列身份。表节点的 `name` 与 `qualifiedName` 保持裸表名；列节点的 `name` 保持裸列名，`qualifiedName` 仍是 v1 形态 `column:<table>.<column>`（不含库组段）——库组只通过节点 id 与查询结果字段体现，不写进 `qualifiedName`。`mapping` 把这些数据汇总为带 `database` 的表、实体、列、映射字段、问题（`sql_column_without_entity`、`entity_column_without_ddl`，当前只带 `database`）和显式 `gaps`（已知时带 `database` 与 `dialect`）；可用 `symbol` 只查看某张表、某列或某个实体，用 `database` 把表、问题与缺口限定到一个库组，用 `limit` 限制返回的表数。不传 `database` 时按库组、表名与 id 排序返回所有库组，同名 symbol 命中多个库组时逐表列出。`impact` 与 `trace` 会沿 `reads`/`writes` 边遍历，这些数据层边不会跨库组；但 `calls`、`imports`、`references` 等普通代码边不受库组限制，所以反向遍历仍可能经过 mapper 方法继续到达其调用者。动态或无法解析的片段会记为缺口，而不是猜出边；通用 XML/YAML、视图/存储过程/触发器仍不在范围内。SQL 与 XML mapper 不受代码 `languages` 配置限制，`.java` 文件仍遵守该配置。

**SQL 方言与库组（`sqlDatabases`）。** 在 `codegraph-tree-sitter` 插件行的配置（`packages/tree-sitter/src/index.ts` 的 `Config`）中设置。`sqlDatabases` 是按顺序求值的 `{ database, dialect, include }` 规则数组；`defaultDatabase` 指定兜底库组（默认 `default`）。`include` 的每一项都是相对 workspace 的 POSIX 路径 glob（`*`、`?` 不跨 `/`，`**` 跨目录，`**/` 也可匹配零层目录），匹配来源自身相对 workspace 的路径。常规的 `exclude` 与 `.gitignore` 过滤仍会先执行，因此被排除或被忽略的来源不会进入 SQL 路由；`include` 只对通过文件扫描的来源生效。数组中第一条有模式命中的规则生效；未命中任何规则的来源归入 `defaultDatabase`，并按 `generic` 解析。

```yaml
# codegraph-tree-sitter 插件配置
sqlDatabases:
  - database: shop
    dialect: mysql
    include:
      - 'db/shop/**'
      - 'src/**/shop/**/*.xml'
  - database: report
    dialect: postgres
    include:
      - 'report/**/*.sql'
      - 'report/**/*.xml'
defaultDatabase: default
```

`database` 与 `defaultDatabase` 必须匹配 `^[a-z0-9][a-z0-9_-]*$`（小写字母、数字、`_`、`-`，以字母或数字开头，不含冒号）。每条规则至少需要一个非空 include 模式；同一 `database` 出现在多条规则中时方言必须一致；规则的 `database` 不能与 `defaultDatabase` 同名。非法路由配置会在插件加载时报错拒绝。

- `mysql`：使用 MySQL 适配器（`sql-dialects/mysql.ts`），行为与 v1 的 MySQL 8 解析器完全一致（反引号标识符、`#` 注释、`ON DUPLICATE KEY UPDATE`、`REPLACE`、MySQL 风格 `ALTER` 等）。
- 每个方言都是 `packages/tree-sitter/src/sql-dialects/` 下的适配器，并在 `SQL_DIALECTS`（`index.ts`）注册；generic 与 PostgreSQL 适配器共用 `engine.ts` 中的解析引擎。新增方言只需添加适配器文件并注册一项。
- `generic`：只接受无歧义的跨方言公共子集；只有无需猜测就能确定归属的语句才会产生 `reads`/`writes`。只要 generic 语句产生任何问题，它就不会返回任何引用，也不会产生数据层边或表节点。方言相关或歧义构造（双引号/反引号标识符、`#` 注释、`::`、`ILIKE`、`$$`、`ON CONFLICT` 等）记 `dialect_ambiguous_syntax`；视构造而定，generic 解析还可能记录 `unsupported_sql_statement`、`unsupported_sql`、`sql_syntax_error`、`subquery_or_derived_table`、`ambiguous_column`、`unknown_table_for_column`、`unknown_column_qualifier`、`dynamic_table_name` 或 `dynamic_identifier`。
- `postgres`：使用 PostgreSQL 适配器（`sql-dialects/postgres.ts`，在共享解析引擎之上提供独立的词法与会话切分）。词法支持双引号标识符（`""` 转义，保留原大小写；未加引号标识符折为小写）、`'...'` 字符串（`''` 转义）、`E'...'` 反斜杠转义、`$tag$...$tag$` 美元引用字符串与函数体（整体保持在一条语句内）、不要求后跟空格的 `--` 注释、嵌套 `/* ... */` 注释、`$n` 与 MyBatis `#{...}` 参数、`::` 转换及 PostgreSQL 操作符；`#` 是普通符号，不是注释。支持 `SELECT` 的引号标识符、schema 限定表、别名、`::` 转换、`ILIKE`/`SIMILAR TO`/`IS [NOT] DISTINCT FROM`/正则操作符、`DISTINCT ON`、`ORDER BY ... NULLS FIRST|LAST`、`FETCH FIRST|NEXT n ROWS ONLY`、`FOR [NO KEY] UPDATE|SHARE` 锁定子句与 `LIMIT ALL`（`ORDER BY`/`DISTINCT ON` 仅当整个条目就是那个裸输出别名（可后跟 `ASC`/`DESC`/`NULLS FIRST|LAST`）时才优先输出别名，表达式内的标识符仍解析为输入列；标准/PostgreSQL 函数调用如 `version()`、`lpad()`、`rpad()`、`md5()`、`rand()`、`convert()` 会被接受，而 MySQL 专有函数名及 `EXTRACT(...)` 仍保守记缺口；PostgreSQL `GROUP BY` 的裸名称在输入列存在时优先解析为输入列，仅当已知输入列都不包含该名称时才当作输出别名；裸的可见表别名或无别名表名作整行引用时记 gap 且零引用）；`WITH [RECURSIVE]` CTE（CTE 名称不当作物理表，内部真实表照常读取；仅当 CTE 基于单表且投影是直接同名列或 `*` 时向外层暴露确切的投影输出列集合，链式 `SELECT * FROM cte` 定义沿用并传播该子集，外层 `*` 只展开该子集；引用集合之外的列、对计算/未解析 CTE 使用 `*` 或其他 CTE 形态时整条语句记 gap 且零引用）；`INSERT ... VALUES|SELECT ... ON CONFLICT [(cols)] DO NOTHING | DO UPDATE SET ... RETURNING`（冲突目标列、`EXCLUDED.col` 与 `RETURNING` 列计为读取，`DO UPDATE SET` 目标列计为写入，`DO`/`EXCLUDED`/类型名/schema 名不会成为假列或假表）；`UPDATE ... SET ... FROM ... RETURNING`；`DELETE ... USING ... RETURNING`；`TRUNCATE`；PostgreSQL `CREATE TABLE` 定义（引号标识符、`serial`/`bigserial`、`GENERATED ... AS IDENTITY`、默认值、表级约束）；以及 `ALTER TABLE` 的 `ADD [COLUMN] [IF NOT EXISTS]`、`DROP [COLUMN] [IF EXISTS]`、`RENAME [COLUMN] ... TO`、`ALTER [COLUMN] ... TYPE`/`SET DATA TYPE`（映射为 `modify`）、仅改属性的 `SET`/`DROP DEFAULT`、`SET`/`DROP NOT NULL`、`SET STATISTICS`/`SET STORAGE`、`ADD GENERATED`、`DROP IDENTITY`/`DROP EXPRESSION`、`RESET` 和 `ADD`/`DROP CONSTRAINT`（不改变列集合；约束不会成为列）。`CREATE [OR REPLACE] FUNCTION ... AS $$ ... $$ ... LANGUAGE plpgsql` 整段识别为一条语句，记 `unsupported_sql_statement` 且零引用/零表。列表之外的构造（例如视图、索引、`DROP TABLE`、子查询/派生表、集合运算、窗口子句、`INSERT ... DEFAULT VALUES`、不支持的 `ALTER TABLE ... OWNER` 或 `ALTER COLUMN` 形态）记显式问题，整条语句零引用/零表；与 generic 相同，带任何问题的语句不会产生数据层边。PostgreSQL 来源遵循其他方言的提取规则：仍创建 statement 节点（匹配到 mapper 方法时创建方法的 `calls` 边），解析问题变成携带 `database` 与 `postgres` 方言的 gap，独立 `.sql` 语句的问题同样记录为 gap。

XML `select`/`insert`/`update`/`delete` 上的语句级 `databaseId` 只覆盖方言：`mysql` → `mysql`；`postgresql` 或 `postgres` → `postgres`；任何其他值 → `generic`，并记保留原值的 `unsupported_database_id` 缺口。库组仍由 XML 路径对应的规则决定。`<sql>`/`<include>` 上的 `databaseId` 不参与变体选择：记 `unsupported_sql_database_id` 缺口，片段仍按原逻辑展开/包含。

**从仅 MySQL 的 v1 升级。** 不配置 `sqlDatabases` 时，SQL 现在按 `generic` 而不是 MySQL 8 解析。要继续使用 v1 的 MySQL 解析，请为这些来源添加 `mysql` 规则（例如 `include: ['**']`，或用更窄的路径）。升级后请重建索引（`codegraph_index` 或 `/codegraph index`）：v1 图里是未带库组的 `table:<table>` / `column:<table>.<column>` id，gap 行也没有 `database`/`dialect`。读取端保持宽容——没有库组段的旧表 id 归入 `default` 展示，缺少新列的 `data_gaps` 表仍可读取、返回的 gap 省略这两个字段——但旧节点不会原地改写，只有重建索引后才会得到带库组的 id、按库组隔离、方言元数据与新的 gap 字段。旧版 `data_gaps` 行没有库组标签：不传 `database` 的 `mapping` 会原样列出它们并省略 `database`/`dialect`，而显式 `database` 过滤（包括 `database: 'default'`）因库组未知会将其过滤掉。

**JPA 与 Spring Data JPA（`jpaNaming`）。** 这是 Java 源文件的数据层支持，配置与 `sqlDatabases` 同处 `codegraph-tree-sitter` 插件行：`jpaNaming` 取 `snake`（默认，`OrderLine` → `order_line`）或 `literal`（保持类名/字段名原样，再由当前库组方言规范化大小写）。带 `@Entity` 的类只有满足以下条件之一才按 JPA 处理：文件 import 了 `jakarta.persistence.Entity`/`javax.persistence.Entity`（含通配符 import），类位于该包中，或类上不存在 MyBatis 的 `@TableName`/`@TableId`/`@TableField` 映射；因此同时带自定义 `@Entity` 的 MyBatis 映射类仍走 MyBatis 路径。`@Entity` 类无需被仓库引用即映射表/列：`@Table(name = ...)` 覆盖表名，`@Entity(name = ...)` 覆盖 JPQL 中使用的实体名，`@Column(name = ...)` 覆盖列名；名称必须是编译期字符串字面量，否则记录 gap 且不猜名称。`@Id` 与其他持久字段一样映射，`@Transient` 跳过，`@ManyToOne`/`@OneToOne` 只在显式 `@JoinColumn(name = ...)` 时映射列，`@MappedSuperclass` 的字段由子类继承。`@Embedded`/`@EmbeddedId`、`@ElementCollection` 以及以 `@Entity` 为父类的继承不展平，记录显式 gap。没有仓库引用的实体归入其源文件路径对应的库组；被仓库引用时归入仓库方法所在的库组。

仓库接口只认直接继承标准 Spring Data 接口的 Java 接口（`Repository`、`CrudRepository`、`ListCrudRepository`、`PagingAndSortingRepository`、`ListPagingAndSortingRepository`、`JpaRepository`）；超类须写全限定名，或由当前文件的 import（含通配符 import）证明来自 Spring，只是同名的本地接口不算。解析标准仓库泛型的第一个类型参数为同一库组内的 JPA 实体；泛型缺失、找不到或不是 `@Entity` 时记录 `repository_entity_unresolved`，不把普通类强制当成实体。接口中无方法体的方法生成 `statement` 节点，由声明方法通过 `calls` 边（`provenance: 'spring-data'`）连接；字段类型为该仓库接口时，`字段.方法(...)` 的已声明方法调用也生成 `spring-data` 的 `calls` 边。

派生查询支持 `find/read/get/query/search/stream/count/exists` 与 `delete/remove` 前缀、属性比较/组合操作符和 `OrderBy`：读操作按条件与排序属性读取列，`delete/remove` 写表并读取条件列；未知属性记录 `spring_data_unknown_property` 且不产生该属性边，无法静态解析的派生查询记录 gap 且不建 statement。`@Query` 支持 JPQL 的 `SELECT`、`UPDATE`、`DELETE`（单实体与别名、`WHERE`/`ORDER BY`/`GROUP BY`/`HAVING`、基础表达式/函数与参数），按读写语义生成表/列边；`nativeQuery = true` 复用当前库组的 SQL 方言适配器。JPQL 中的 `JOIN`、子查询、集合成员、未知或歧义实体/属性等记录 gap，并为整条语句保持零数据边（声明方法的 statement 与 `calls` 边仍保留）；非常量 `@Query`（包括显式给出但并非字面量 `true`/`false` 的 `nativeQuery` 标志）记录 `spring_query_constant` 且不建 statement，`@Query`（包括 `nativeQuery = true`）中的 SpEL `#{...}` 记录 `spring_query_dynamic` 且不建 statement。相关缺口随库组/方言记录，kind 以 `jpql_`、`spring_data_`、`entity_`、`repository_` 等前缀区分。完整 JPA 继承映射、`@AttributeOverride` 展平、隐式连接列、原生 SQL 的 Spring 占位符、动态 Specification/QBE/Querydsl/Criteria、继承 CRUD 方法自动合成与 schema 变更不在本期内。

**Spring 配置（`config`）。** 索引器在工作区内发现 `application*.yml`、`application*.yaml`、`bootstrap*.yml`、`bootstrap*.yaml`，并沿其中字面量 `file:` 形式的 `spring.config.import`、`spring.config.location`、`spring.config.additional-location` 追踪落在工作区内的 YAML（相对 `file:` 路径按工作区根解析）。YAML 按 1.2 `core` schema 解析，只记录显式写出的键（含序列下标及列表/映射容器路径），不保存值或注释。键建模为 `config_key` 节点（`language` 为 `yaml`），定义带文件、位置、文档序号与可选 profile 标签；本次索引的 Java 源码中，`@Value` 的精确键和 `@ConfigurationProperties` 的 relaxed binding 前缀生成 provenance 为 `spring-config` 的 `references` 边，未命中任何键的绑定作为“未匹配引用”返回而不是缺口。不计算 profile 优先级、工作区外导入、classpath/URL/目录/通配符/占位符位置、类型转换、默认值或运行时解析，通用 YAML/XML 索引不在范围内。YAML 不进入 `files` 表或 `files` 查询结果，因此 `changed`/`review` 在下一次重建前看不到对它们的修改。提取有上限（默认 256 个来源、读取 8 MiB、导入深度 8、嵌套 64、访问 200,000 个节点、50,000 条键定义）；语法错误、不支持的结构和超限记录为单独存储的配置缺口，并将 `coverage` 标为 `partial`，不猜测键。`config` 接受 `key`（以点或序列路径为前缀，仅筛选 `keys`）、`path`（相对工作区的 POSIX 文件或目录前缀，筛选来源、未匹配引用、缺口，以及定义或绑定文件命中的键）和 `limit`；四个列表各自独立受 `limit` 限制并分别标记截断，总数不变。`search`/`node`/`impact`/`trace` 同样能看到键节点与绑定边。缺少配置表的 schema v4 旧图返回 `available: false`、`reason: "config-not-indexed"`，重建后即可获得。

### 工作区图谱与多根工作区（DSH 0.4）

DSH 0.4 的工作区环境本质上是多目录模型，单目录只是 1 个根的情形。所有新图——无论单根还是多根——统一使用 schema-v5 格式，存放在 `$DSH_HOME/codegraph/workspaces/<graphId>/`（未设置时回退 `~/.dsh/codegraph/workspaces`，可用 `workspaceStoreDir` 覆盖）。不存在单独的单根格式、写入器或查询路径：单根目标与多根目标走同一套统一写入器与根命名空间。当会话仍绑定在该工作区环境、且 cwd 是环境列出的目录之一时，图身份由环境目录集合规范化、去重、排序后计算；否则会话回退到按 cwd 的统一单根图。环境变化在下一轮第一步生效，轮内保持固定；仅重排目录不改变图 id，增删目录会切换到新图。源码根内不写入任何插件文件。旧 schema-v4 图（`.codegraph/`，或旧 `.structgraph/`）通过只读适配层保留读取，维持原有节点 id；下一次构建或 auto-index 会重建升级，不会原地迁移或删除旧图。多根目标从不读取或联邦旧图；只要任一根存在旧图，`status` 就会报告 `legacyAvailable: true`。

每个图目录包含 `codegraph.db`、`status.json`、`last-error.json`、`watch-state.json`、`cache/extractions.json` 与 `manifest.json`。尚未建立的图在 `status` 上返回 `indexed: false`，并把每根标为 `coverage: "unindexed"`；其他操作在 `codegraph_index` 构建前会失败。所有结果——单根、多根或旧图——顶层都带 `scope`（`kind: "graph"`、`graphId`、`legacy`，可选 `legacyAvailable`、各根 `coverage: indexed | unindexed | unavailable` 与 `partial`），每条结果用 `root_id`/`root_label` 标明来源根；单根的人类可读渲染省略根前缀，旧图会提示重建升级。工具接受可选的 `root` 选择器（根 id 或标签）用于限定作用域操作；`project_path` 选择该单根的统一图，并与 `root` 互斥。裸路径与 pattern 默认按 cwd 根解析，除非给出 `root`；同名符号出现在多个根时返回候选而不是猜测。关系查询（`callers`、`callees`、`impact`、`trace`、`context`、`explain`）遍历所有根，`root` 不会裁剪它们；`changed`/`review` 逐根运行 git 并合并结果。

跨根解析按物理路径连接文件：相对导入可用，各根自己的 `tsconfig.json`/`jsconfig.json` 别名也生效；根 `package.json` 的 `exports`/`main` 声明的 workspace 包名（条件 `types`/`import`/`default`/`require`）可跨根解析；Java import 先同根、再仅在跨根唯一时解析；SQL 逻辑表/列按名称跨根共享。歧义会记为未解析而不是猜测。Spring YAML `config` 事实按根存储（键与绑定边带根身份），v1 不会把一根里的 Java 引用绑定到另一根的 YAML 键。统一 schema 始终创建并校验全部四张配置表；缺少这些表的旧 v4 图返回 `available: false`（`config-not-indexed`），重建即升级。

`overview` 是一张不读源码的导览图，适合先看清全局再下钻：它把文件按目录归类为模块（`packages/<name>`、`apps/<name>` 及类似顶层分组），把跨模块边分别计为 calls、imports、references、type_of 与 other，并按入边数量把符号排成枢纽。当图里记录了测试元数据时，默认范围是生产代码，测试存在线索单独汇报；这些是图边，不是覆盖率。缺少该元数据的图会返回 `scope: "all"`、`tests: null`，并在结果里明确说明。模块和枢纽各有独立的截断标志与总数，被截断的列表不会被误读为完整。这个操作不读源码，在挑选符号或改动之前调用是安全的。

`explain` 是一次调用版的 `node` → `callers` → `callees` → `tests`：给定符号（有歧义时用 `path` 限定），返回主体位置、签名与 docstring（主体 docstring 默认开启，邻居 docstring 需显式传 `include_docstrings: true`）、分为生产和测试两组的直接调用者与被调用者、可达索引测试，以及与 `impact` 同口径的紧凑 `risk`。每个列表都带总数和截断标志，默认最多 5 条（`limit` 可提高）。名字有歧义时只列候选并提示传 `path`，绝不猜符号。缺少 `test_nodes`/`test_files` 的图返回 `test_metadata: false`、测试分组为 `null`、由测试派生的风险计数也为 `null`，不会写成 0。简报附带“仅限图”的提醒：调用者/被调用者只统计已解析的直接 `calls` 边（不含 references、imports 或 instantiates），动态调用、未解析调用和外部调用者可能缺失；没有索引测试到达某个符号，并不能证明它没有测试。它不读源码，也不生成 LLM 摘要。

`explain` 有硬输出预算：`explainBriefRenderChars`（默认 2,500，渲染文本字符数）和 `explainBriefJsonChars`（默认 6,000，PTC 程序收到的 JSON 值字符数）。本来就装得下的答案原样返回；更大的答案收敛成简报，保留主体、风险、每个列表的总数与截断标志，并标记 `brief: true`；`brief_trimmed` 列出为了装下而缩短的列表，每个被缩短的列表仍保留原始总数。如果连主体、风险和总数都超出预算，`brief_budget_exceeded: true` 会明说，且不会隐藏任何列表或事实。可用 `path` 或 `limit` 收窄，或直接调用 `callers`/`callees`/`tests` 拿单个完整列表；`explain` 没有 `full` 开关。渲染文本里，邻居行刻意紧凑——位置、kind、local/test 标记、调用点与计数，不带邻居签名或源码片段；每个可达测试占一行，含跳数、via 和调用点；结构化值仍带有邻居签名和测试路径。详细答案装不下时，简报保持每个列表的原顺序，在预算内逐条尝试恢复；某条装不下就跳过它并继续尝试后面更短的条目，所以紧预算往往能留下较小条目，同时直接调用者和测试仍会被纳入尝试。总数与截断标志始终描述裁剪前的完整结果。

工具也会把自己的状态写进系统提示词。每次组装提示词都只有一句稳定的话：当前工作区有可用图，或还没有图、必须先运行 `codegraph_index`。计数、构建时间、新鲜度和提取引擎细节故意留给 `status` 操作：它们变得太频繁，每轮重复会把可缓存的提示词前缀不断改写。宿主仍然每个请求都调用该段的文本函数重新求值，所以粗粒度状态变化（索引出现或消失）无需先调用 `status` 就能反映出来。

`impact`、`changed` 和 `tests` 还会附带一份由同一张图计算的紧凑 `risk`：符号是导出还是局部、直接与传递的生产依赖者数、按距离统计的索引测试数、被检查的直接生产依赖者中有多少没有任何索引测试可达，以及全图范围内未解析但可能位于内部的调用点。`changed` 额外给出变更/生产声明计数，以及有多少个变更的生产符号没有任何索引测试可达。这些都是在搜索深度内基于已解析图的计数，不是覆盖率，也不是安全结论：输出会说明动态/未解析调用和外部调用者可能缺失、遍历预算耗尽时只是下界，缺少 `test_nodes`/`test_files` 的图会把测试派生字段报为未知（`test_metadata: false`），绝不写成零。每次查询最多对 20 个直接生产依赖者再做测试可达性遍历，并受预算约束；`direct_callers_checked` 记录完整检查了多少个。`review` 对它命中的声明携带同样的风险摘要。

`review` 是面向当前工作树、能感知 diff 的改动上下文。它读取 `git diff -U0 HEAD`，把每个 hunk 的新侧行区间映射到与之相交的已索引声明，只返回这些声明、紧凑的直接调用者、可达的索引测试，以及仅限图的风险摘要。Hunk 源码与调用点/测试点源码共用一份严格的总预算 `T`（`maxTotalSourceChars`，默认 8,000）。其中为受影响/测试调用点源码预留 `R = min(floor(T / 2), maxSourceChars)`：hunk 源码最多使用 `T - R`，随后受影响/测试调用点共享这份预留加上 hunk 未用完的余量。被省略的 hunk 标记为 `deletion_only`、`budget` 或 `unreadable`，截断列表带总数。通用输出预算裁掉原始 review 的 hunk 源码时标记 `source_omitted: "output_budget"`；调用点片段被裁掉时标记 `site_code_omitted: "output_budget"`，与文件不可读时的 `site_code_omitted: "unreadable"` 区分。二进制、重命名、删除、无 hunk 和解析失败的块都会列入 skipped，未跟踪文件会具名列出而不是悄悄忽略。当 git 不可用、diff 为空或没有可用 hunk 时，操作会回退到现有整文件 `changed` 语义，并明确给出 `mode: "changed"` 和 `fallback_reason`，绝不假装自己做过 hunk 匹配。Hunk 匹配基于索引时的行区间：图过期或行号移动后可能匹配到错误声明，纯删除 hunk 锚定在删除点；需要时检查新鲜度并重建索引。

大的 `review` 答案默认会收敛为 review 简报，避免庞大的未提交 diff 淹没模型上下文。返回的值受两个硬字符预算约束：`reviewBriefRenderChars`（默认 12,000，渲染文本）和 `reviewBriefJsonChars`（默认 24,000，PTC 程序收到的 JSON）。本来就装得下的小答案原样返回；否则每个变更文件都保留摘要行、`symbols_total`/`spans_total` 以及索引/测试标志；只在两个预算仍装得下时恢复高信号细节——每文件最多两个相交声明，按该文件的原始声明顺序恢复（不按导出状态或文件大小排序）、最多三个 hunk 并共享 2,500 字符源码预算、最多五个直接调用者、三个可达测试、五条 skipped/untracked 路径。被裁剪的列表保留原始总数，并设置 `truncated`/`symbols_truncated`/`spans_truncated`；被简报裁掉的 hunk 源码标记 `source_omitted: "brief"`，答案标记 `brief: true`。`brief_trimmed` 列出被缩短的部分（`symbols`、`spans`、`hunks`、`hunk_source`、`affected`、`tests`、`skipped`、`untracked`），`affected_total` 是简报前的完整 affected 数量。`production_count`（距离 1 的直接生产调用者）和 `test_count`（可达的索引测试）始终描述请求 `limit` 之前、任何简报裁剪之前的整个过滤结果；它们绝不会根据裁剪后的列表重新计算。如果连全部文件的摘要骨架都超出预算，不会隐藏任何变更文件：`brief_budget_exceeded: true` 表明无法满足预算目标。传 `full: true` 可取回简报前的完整细节（仍受 `limit`、`include_symbols` 和 `path` 约束），或用 `path`、`limit`、`include_symbols` 收窄；`changed` 不受影响。

列表型查询也受两个硬输出预算约束：`outputBudgetRenderChars`（默认 12,000，渲染文本）和 `outputBudgetJsonChars`（默认 24,000，PTC 程序收到的 JSON）。通用预算覆盖十九个操作：`search`、`node`、`callers`、`callees`、`impact`、`changed`、`tests`、`trace`、`files`、`status`、`outline`、`symbol_at`、`unresolved`、`mapping`、`explore`、`context`、`overview`、`config` 和 `review`（`explain` 只有自己的简报预算，从不使用这份通用预算）。`config` 的 `keys`、`unmatched_references`、`sources`、`gaps` 四个列表各自独立裁剪，并保留总数和截断标志。本来就装得下的答案原样返回；更大的答案按固定顺序裁剪——docstring 与签名、调用点源码和路径、每文件符号列表、多余文件，最后是源码尾部——同时保留所有总数与截断标志。分类计数在裁剪 `affected` 这一步之前就已计算：对 `impact` 和 `changed`，`production_count` 和 `test_count` 覆盖请求 `limit` 之前的全部已过滤影响项，并在返回条目因输出预算裁剪而受限时保持不变。答案带 `truncated_by: "budget"`、`budget_reason`（`render`、`json` 或 `both`）和列出被缩短内容的 `budget_omitted`；如果剩下的骨架仍超出预算，`budget_exceeded: true` 会明说，且不会隐藏总数。各操作的裁剪是显式的：

- `node`：`code` 先缩短为前缀并标 `code_truncated: true`，仍装不下则改为 `code: null` 并标 `code_omitted: "output_budget"`。
- `trace`：路径带 `paths_total`/`paths_truncated`；hop 的调用点源码可被省略并标 `site_code_omitted: "output_budget"`。
- `symbol_at`：裁剪 docstring/签名后，候选带 `candidates_total`/`candidates_truncated`。
- `mapping`：顶层 `tables`、`columns`、`entities`、`issues`、`gaps` 各带 `*_total`/`*_truncated`；嵌套的表带 `entities_total`/`columns_total`，每列的映射字段带 `fields_total` 及对应截断标志。
- `status`：语言列表带 `languages_total`/`languages_truncated`。
- `files`：每文件的问题列表带 `issue_total`/`issues_truncated`。
- `explore`/`context`：被省略的文件源码可标 `source_omitted: "output_budget"`。
- `review`：默认先套用 review 简报，再套通用预算；`full: true` 只跳过简报，仍使用完整通用预算，其中被预算省略的 hunk 源码标 `source_omitted: "output_budget"`，受影响/测试调用点源码被省略标 `site_code_omitted: "output_budget"`。

`full: true` 并不取消上限：它把通用预算的两项上限都乘以固定的 4 倍（`OUTPUT_FULL_BUDGET_MULTIPLIER`），默认配置下完整预算为 48,000 渲染字符和 96,000 JSON 字符，仍由 `outputBudgetRenderChars`/`outputBudgetJsonChars` 推导。在上限内的答案完整返回；仍超限的答案按同一顺序裁剪，并带同样的元数据报告 `budget_exceeded: true`。可用 `limit`、`path`、`max_source_files` 或 `max_source_chars` 收窄，或提高配置的上限来取回细节。

**重建索引只重新解析有变化的文件。** 每次成功运行都把每个文件的提取结果按 `(rootId, 根相对路径)` 写入统一图目录下的 `cache/extractions.json`（`$DSH_HOME/codegraph/workspaces/<graphId>/`）；下一次运行——再次调用 `codegraph_index`，或一次编辑后的 watcher 重建——按记录的文件修改时间与大小确认每个文件，并复用提取结果，不再读取和解析。当所有文件都复用了缓存、元数据未变且没有残留旧条目时，运行还会跳过重新序列化缓存文件；图的落盘由统一写入器完成：已存在且兼容的 schema-v5 图先在单事务中就地增量更新，跳过未变化的节点和文件，只重写有序表中发生变化的后缀；首次构建、损坏/外来/不兼容的图，以及无法就地更新的图（包括数据库繁忙），则回退到临时数据库中单事务构建完整图、校验后原子重命名覆盖 `codegraph.db`（见下文）。事务或重命名失败时，旧图及其 `status.json` 保持不变。当前可复现基准的实测数据与限制见[开发与性能检查](#开发与性能检查)。边和调用解析仍故意每次全图重建：按工作区唯一名称解析调用的规则是全局的，在一个文件里新增符号，可能让指向另一个从未改动文件的边失效。因此写入器每次都重新物化完整重解后的行，绝不累积“每文件增量边补丁”；就地路径在全图重解后，也只替换有序边、未解析与缺口表中变化的后缀，未变化的前缀保持不动。`cacheVerify: 'hash'` 在检出操作可能在不改变 mtime 的情况下恢复旧文件时，用一点速度换正确性。

**提取热路径减少了分配。** 规则按节点类型建索引，不再为每个节点逐条扫描；named-child 过滤不再分配中间列表；只有相关的非 ECMAScript 节点类型才扫描类型参数。新的 Java pending 文本与辅助源提取共享，JS/Rust 回退路径中的临时包装分配被移除。JS 与原生提取器在既有严格 fixture 对比和 Rust 一致性检查下仍逐字节等价。这是热路径清理，不是流式提取器或架构重写。

**成功的 `status` 带可选构建诊断。** 成功运行可在 `status.json` 中增加 `engineDiagnostics`（`nativeFiles`、`declinedFiles`、`fallbackFiles`、`fallbackReasons`）、`fileIssues`（最多 20 条，带截断说明的 `rootId`/`path`/`reason`/`skipped`，另含 `total` 与 `truncated`）和 `lastBuild`（`finishedAt`、`durationMs`、`stages: { walkMs, extractMs, resolveMs, writeMs }`、`files`、`nodes`、`reusedFiles`、`nativeFiles`、`declinedFiles`）；工具以 `engine_diagnostics`、`file_issues`、`last_build` 暴露，渲染前 8 条文件问题并标注余量。缺失或坏掉的块会被省略，不会补零；失败或取消的构建不会写入它们。不新增持久化文件。面板没有新增诊断卡片，但 `/state` 会透传这些字段。公开的 `ctx.logger` 在可用时输出结构化事件，否则回退到 console；诊断只含计数和路径，不含源码片段。

**大工作区在后台建索引。** `codegraph_index` 根据上一次运行的摘要估算任务：文件数达到或超过 `backgroundIndexThreshold` 时，它把运行交给宿主的任务注册表并立刻返回 job id，而不是把一次工具调用挂起几分钟。用 `job_output <id>` 读报告，用 `job_kill <id>` 停止。小工作区继续走同步路径，常见情况不付任务往返开销。可用 `backgroundIndex: true` 或 `false` 覆盖估算。

**新会话启动时就有索引。** 当 agent 为某个工作区创建，而该工作区的统一图不存在、不可读或比 `autoRefreshAfterMs`（默认十分钟）更旧时，插件会启动一次普通后台构建——不是宿主任务——让第一个结构问题已经有图可查，同时不阻塞会话创建，也不会多出 agent 唤醒通知；图还新鲜就不重建，并在本进程尚未监听时重新挂上 watcher。统一图缺失会触发构建，因此自动把旧 schema-v4 根升级到统一格式。刷新窗口内重复打开会话以及已在进行的构建都会去重。自动运行会跳过所有根候选源文件合计超过 `autoIndexMaxFiles`（默认 8,000）的工作区，在 `autoIndexTimeoutMs`（默认 15 分钟）时中止，并把失败记录到该图的 `last-error.json` 供 `status` 查看；由插件卸载引起的中止不会记作工作区失败。更大的工作区仍用显式的 `codegraph_index` 建图。

**查询共享预热好的只读连接，`status` 在文件系统检查期间不占着连接。** SQLite 存储保持一个有界 LRU 的只读连接池（默认最多同时打开四个数据库）。每个查询借用连接租约，并在包括错误与取消在内的每条退出路径上归还；`status` 先同步读取 SQLite 快照、归还租约，再异步分批检查最多 `maxStalenessChecks` 个候选文件（超过上限时 `staleFileCountTruncated: true`）。每张图的访问都经过读写门：读者共享、构建独占，等待者按 FIFO 排队，后来读者不能让等待的写者饿死，取消会把排队者移除。重建替换数据库文件前，写屏障会排空活跃查询租约与空闲池句柄，这也避免了 Windows 上因句柄未关闭而替换失败。

对至少 4 MiB 的数据库，非 `status` 查询会卸载到两个查询工作线程；较小的图、`status` 和回退情形内联执行。每张图有公平队列，请求只有在拿到工作线程槽位时才取得读租约，排队中的工作可以取消。工作线程失败或崩溃时，受影响请求改走内联重试，后续工作换用新线程；启动线程失败会把池标记为降级，并在短冷却（默认 1 秒）后重试，直到销毁才永久关闭。服务层 `Codegraph.query` 接受 `AbortSignal` 或 `{ signal, timeoutMs }`，统一抛出结构化的 `CODEGRAPH_CANCELLED` / `CODEGRAPH_TIMEOUT` 错误，取消与截止时间会跨工作线程传递。这些是行为保证，不是加速承诺——见下文基准的测量限制。

**搜索与 trace 在结果允许时提前停止。** `search` 请求 `limit + 1` 行：没有多余行时直接推导 `total`，不再执行 `COUNT`；只有确实还有更多行才运行原来的计数。过滤、`LIKE`、FTS/trigram 候选上限、排序与作用域都不变。`trace` 每个块使用候选边行预算，不物化稠密 frontier：有限 bind 批按全局最早前缀合并，预算计入新节点与候选边行，包括平行边、重访与同层到达。预算耗尽时仍返回已经确定的最短路，`paths_total`/`paths_truncated` 则区分受遍历预算限制与仅被输出裁剪的路径列表；不含这两个字段的旧 payload 视为完整。这是有界工作量与报告方式的改进，不保证任意大的图。

**人类可读输出会说明缺了什么。** 单根渲染把作用域压成一行，仍保留图、覆盖、`partial`、`legacy` 与 `legacyAvailable` 信号；多根使用复数措辞并逐根列出。`explore`/`context` 区分输出预算省略、单文件长度截断、源不可读与源未展开，并给出真正可能有效的恢复参数。`trace` 用 `paths_total`/`paths_truncated` 区分输出裁剪、遍历下界与旧结果的未知原因；total 为零时不报告截断，已经找到的路径仍保留。

**中文任务描述也能得到英文候选。** `context` 按标识符重叠排序，而中文写的任务没有任何标识符——在一个 React 管理后台工作区实测，「修改报表页的分页与筛选参数」原本什么都不返回。内置词表把常见中文开发词映射到标识符候选（报表 → `report`，分页 → `page`/`pageSize`/`pagination`，筛选 → `filter`/`search`，……）；词表覆盖已扩充，候选会经过停用词过滤，使常见开发请求更稳定地产生有用的英文标识符/查询词，但不声称语义搜索。`taskTerms` 把这些候选按广度优先排在字面词之后，避免一个词吃掉整个词项预算。`contextSynonyms` 可在内置词表之后追加部署自己的映射：只增加条目、不删除条目，默认为空。

**查询参数不会在途中丢失。** `explore` 把 `path`、`kind`、`language` 和 `limit` 转发给每次内部搜索；`context` 把 `path` 和 `limit` 转发给每个词项搜索，也转发给由匹配声明展开的关联 `callers`/`callees` 查询。每条关系查询与合并后的关联列表都遵守调用方给的 `limit`。未知的顶层工具参数会以 `CODEGRAPH_INVALID_REQUEST` 拒绝，而不是被静默忽略。

六个数字参数——`line`、`column`、`limit`、`depth`、`max_source_files` 与 `max_source_chars`——声明为整数，带默认值并记录上下限。宿主工具 DSL 不能表达 `minimum`/`maximum`，因此由运行时强制上下限，对非法输入返回 `CODEGRAPH_NUMERIC_ARGUMENTS`。只有显式传入、被该操作消费并发生夹取的值才回显 `limit_applied`/`depth_applied`；默认值和操作不消费的参数不会如此报告。未知顶层参数被拒绝时会列出接受的参数；`config` 保留专项校验和正整数 `limit`。`project_path` 仍是独立的显式单根目标：它不改变或替换会话目标，可与多根会话并存，可选择尚未建立索引的目标，并与 `root` 互斥。

**系统提示词更短，失败提示有界。** 面向模型的提示词从 4,952 字符精简到约 2,711 字符，预算为 4,500 字符。它仍覆盖工具路由、未解析调用时回退 grep/read、索引与查询分离、新鲜度、含有限 `full` 上限的输出预算，以及 review/explain 契约；逐参数细节留给工具 schema。只完成长度、操作清单完整性与契约确定性的测试，并未验证在线提示词效果。状态提示修正 `Reason code:` 措辞，并且只在存在真实可读的 `last-error.json` 时追加有界失败摘要、重试建议与失败记录路径；缺失或损坏的记录不会增加噪声。工具错误经通用渲染后的失败行仍只保留消息开头 200 字符，不能当作完整错误或保留末尾的视图。

**注册表出现新版本时会提示一次。** 插件无法给自己升级——它住在 profile 的依赖树里，改这棵树是宿主的事。所以它做次优的事：某个工具运行后，后台检查注册表，如果已发布版本比运行中的新，就在对话的下一步追加一次提示，模型和用户都能看到。三个细节防止它变成噪音：只在工具被使用*之后*才检查，不会凭空冒出来；同一个版本只提示一次，并持久化 `notifiedVersion`，桌面重启不会重播；检查最多每六小时一次，而注册表不可达、超时或状态文件写不了都当作“无可报告”，不是错误。注册表解析沿用 npm 自己的顺序——先 `npm_config_registry`，再用户 `~/.npmrc` 里的 `registry=`，再 npm 公共默认源——所以走镜像的机器检查的就是它实际安装所用的镜像。`updateCheck: false` 完全关闭，`updateCheckIntervalMs` 调整间隔。

### `codegraph_index` —— 建立或刷新图

它与 `codegraph` 分开而不是多做一个操作，因为索引大工作区要几分钟，而查询只要毫秒，一个工具的超时预算在注册时就固定了。硬合在一起只能得到一个要么对真实建图太紧、要么对卡住的查询太松的预算。

建索引始终是显式的。任何查询都不会隐式触发它：`callers` 调用如果悄悄跑四分钟，对模型来说和工具卡死没有区别。

没有索引时，`status` 会直白回答而不是报错——说明还没有索引，并指出要用 `codegraph_index`；其余所有操作都会显式失败，未建索引的工作区绝不会被误认为空工作区。

## 工作区布局与 `codegraph` CLI 互操作

本插件对所有新图（1..N 个根）使用**唯一的统一 schema-v5 格式**，并拥有自己的磁盘布局。图存放在 `$DSH_HOME/codegraph/workspaces/<graphId>/`（未设置时回退 `~/.dsh/codegraph/workspaces`，可用 `workspaceStoreDir` 覆盖），源码根内不写入任何文件，只读根也可以索引。`graphId` 由规范化、去重、排序后的根集合计算，因此单个目录只是 1 个根的情形，与多根图共用同一格式、写入器、节点 id 命名空间（`<rootId>:<baseId>`）和查询路径。

每个图目录包含 `codegraph.db`、`status.json`、`last-error.json`、`watch-state.json`、`cache/extractions.json`、`manifest.json` 和 `.graph.lock`。`codegraph.db` 是 schema v5（`workspace_meta.schema_version = 5`、`format = 'codegraph-workspace-v1'`、`PRAGMA user_version = 5`）；每张图都会创建全部表与加速结构、两个外部内容 FTS 表（`nodes_fts`、`nodes_trigram`）及各自的 INSERT/UPDATE/DELETE 触发器、`sg_graph_stats`/`sg_root_stats`、`graph_roots` 以及四张 `config_*` 表。已存在且兼容的 schema-v5 图会先在图的锁保护下于单事务中就地更新：未变化的节点和文件保持不动，只重写有序表中变化的后缀，并有条理地刷新元数据/统计表。首次建图、损坏/外来/不兼容的图，以及就地尝试失败或遇到数据库繁忙的图，回退到在临时数据库中单事务构建完整图、校验后原子重命名覆盖 `codegraph.db`。事务或重命名失败时，旧图及其 `status.json` 保持不变。三个根感知的未解析索引（`idx_unresolved_root_order`、`idx_unresolved_root_scope_order`、`idx_unresolved_root_path`）是可选的新增索引：它们之前构建的 schema-v5 图仍可正确读取（通过回退排序或扫描，可能更慢），不会原地迁移，下一次重建会创建这些索引。所有查询结果顶层都带 `scope`（`kind: "graph"`、`graphId`、`legacy`，可选 `legacyAvailable`、各根 coverage 与 `partial`），每项带 `rootId`/`rootLabel`（工具的机器 JSON 使用 `root_id`/`root_label`）；单根的人类可读渲染省略根前缀。

**旧 schema-v4 图只读兼容。** 已有的 `.codegraph/codegraph.db` 或更名前 `.structgraph/structgraph.db`（两者并存时 `.codegraph/` 优先）保持原样，仅当目标只有 1 个根且统一图缺失时，才经隔离的适配层读取。结果带 `scope.legacy: true` 和合成根；旧文件绝不迁移、重写、加锁或删除。任何重建——显式 `codegraph_index`、会话 auto-index、watcher 触发重建或面板重建——都会在 store 中写入新的统一图，之后统一图优先；auto-index 把统一图缺失视为需要构建，因此下一次会话会自动升级旧根。缺少四张配置表的旧 v4 图仍返回 `available: false`（`config-not-indexed`），重建后即可用。多根目标从不读取或联邦旧图；`status` 在任一根存在旧图时报告 `legacyAvailable: true` 以便重建升级。

**`codegraph` CLI 只看得到 `.codegraph/`。** 外部 CLI 读写 `.codegraph/codegraph.db`；它已有的 `.codegraph/` 图仍可通过旧图适配层只读查询，而本插件的新图不再写在那里，所以 CLI 看不到统一图，也不会自动发现新统一图。升级后旧的 `.codegraph/` 与 `.structgraph/` 目录仍保留，可手动删除。缺少读加速器或汇总的旧 v4 图会回退到原有的 `COUNT`/`GROUP BY`/`LIKE` 查询，而不是报告零；统一图始终携带这些对象。

**`status` 的 stat 阶段不占数据库连接。** status 先从 SQLite 读出计数、语言汇总、索引时间与文件问题汇总，随即关闭连接，再做任何文件系统 mtime 检查。新鲜度检查异步分批进行，每批 16 个文件，检查数受 `maxStalenessChecks`（默认 2,000）限制。当图的已索引文件数超过该上限时，`staleFileCountTruncated: true` 表明 `staleFileCount` 只是下界。其他所有存储操作都是同步的，结果一产生就归还连接。在耗时工作前释放连接，也让 Windows 上的重建能替换数据库文件，而不会因为句柄被占用失败。

## 为什么不直接调用 CLI

插件本可以包一层 `@colbymchenry/codegraph` 自己的 CLI，而不是重新实现存储与索引器：把子进程 `spawn` 起来，每个命令暴露成单独工具，一下午就能做完。本插件没有这样做，有三个实际原因：

- **不用再装第二样东西。** 调用 CLI 意味着宿主 `PATH` 上要有那个二进制，还得是插件真正测过的版本——多一个安装步骤，多一条两边版本漂移的途径。在这里 `npm install` 就是全部，索引器和存储在进程内运行。
- **工具更少，不是更多。** 每个工具的 schema 每一轮都在系统提示词里，不管那一轮用不用。给每个 CLI 子命令配一个专用工具，每一轮的开销都会比这里暴露的两个工具更大——`codegraph` 的 `operation` 字段是分发，不是妥协。
- **解析可增量，边不可增量。** “只同步改动的文件”听起来显然更快，但本图画调用边用的规则——一个工作区唯一的名称获胜——是全局的：在文件 A 新增一个与文件 B 已有符号同名的声明，应使指向 B 的边失效，即使 B 从未改动。只重解析改动文件、*再把它们自己的新边补进去*的解析器，没办法察觉这一点。所以插件把两件事拆开：每个文件的提取结果缓存复用，边仍在每次运行时全图解析；因此统一写入器每次都对全图重新解析边，绝不会只补进变化文件自己的边。落盘时它先在兼容的已有 schema-v5 图上尝试单事务就地更新，只替换有序边、未解析与缺口表中变化的后缀，未变化行保持不动；首次构建、损坏或不兼容的图以及其他无法增量的情况，则回退到在一个事务中把完整图写入临时 SQLite 数据库、校验后原子重命名到位。这样既省下未变文件的重复解析，也不必冒跨文件旧边失效的风险：解析（resolve）始终是整图的一遍。

## 语言覆盖

二十三种语言全部随包，不需要按语言安装配置；语法包按需延迟加载，只用 Go 的工作区不会为 Python 语法付费。

| 语言 | 扩展名 | 语言 | 扩展名 |
|---|---|---|---|
| TypeScript | `.ts` `.mts` `.cts` | C | `.c` `.h` |
| TSX | `.tsx` | C++ | `.cpp` `.cc` `.cxx` `.hpp` `.hh` `.hxx` |
| JavaScript | `.js` `.mjs` `.cjs` | C# | `.cs` |
| JSX | `.jsx` | PHP | `.php` |
| Python | `.py` `.pyi` | Rust | `.rs` |
| Go | `.go` | Ruby | `.rb` |
| Java | `.java` | Zig | `.zig` |
| Kotlin | `.kt` `.kts` | Swift | `.swift` |
| Dart | `.dart` | Scala | `.scala` `.sc` |
| Lua | `.lua` | | |
| Solidity | `.sol` | | |
| Bash | `.sh` `.bash` | | |
| Vue | `.vue` | | |
| ReScript | `.res` `.resi` | | |

每个独立语法都随包携带在 `packages/tree-sitter/grammars/` 下，并通过 `vendoredWasmPath` 从该目录加载；运行时不再从任何聚合语法包加载。TypeScript、TSX、JavaScript 与 JSX 加载随包携带的上游 npm 语法构建（TS/TSX 用 `tree-sitter-typescript@0.23.2`，JS/JSX 用 `tree-sitter-javascript@0.25.0`），它们与 Rust 插件编译的语法版本一致，两种引擎因此按相同规则解析输入，消除了过去的错误恢复漂移；许可、校验和与来源记录见 [ECMAScript 语法资源说明](packages/tree-sitter/grammars/tree-sitter-typescript.PROVENANCE.md)。其余非容器语言由 `scripts/vendor-grammars.mjs` 从 `tree-sitter-wasm@2.0.5` 原样复制，该包只是 devDependency：脚本只挑选本包支持的文件，并把大小与 SHA-256 记录在 [tree-sitter-wasm.PROVENANCE.md](packages/tree-sitter/grammars/tree-sitter-wasm.PROVENANCE.md)，可用 `pnpm --filter @jktantan/dsh-plugin-codegraph-tree-sitter run check:grammars` 校验。因此用户不会安装那个包完整的 134 MB 语法集。

Vue 单文件组件（`.vue`）复用已有的 JavaScript、JSX、TypeScript 和 TSX 语法包，不额外引入新的 wasm 语法。顶层的 `<script>` 与 `<script setup>` 块会按 `lang` 属性（`js`/`javascript`、`ts`/`typescript`、`jsx`、`tsx`；缺省为 JavaScript）扫描并解析。块里的声明、导入、调用、继承、类型引用和实例化保留映射到原 `.vue` 文件的位置。模板与样式内容被忽略：没有模板表达式的调用图，也不提取 CSS。多个 script 块聚合并按块编号生成定义键，因此不同块中相同的局部位置不会冲突。未闭合的标签或注释、畸形的 script 标记以及受支持 script 块里的语法错误会让文件带上解析问题标记，同时仍索引可恢复的内容；未知 `lang` 值会被跳过。相对 script 导入会解析工作区里的 `.vue` 组件以及 `.ts`/`.tsx`/`.js`/`.jsx` 模块（含 index 变体）。Vue 的扫描与坐标映射仍在 JS 中进行；原生 Rust 插件可用时，每个受支持的 script 块还会作为独立的 JavaScript/TypeScript/JSX/TSX 输入交给 Rust 提取。只要有一个块被拒绝（例如存在语法错误）或插件不可用，整个 SFC 就回退到 JS/WASM 提取器，结果保持一致；原生路径命中时，标记错误仍会作为解析错误上报。

ReScript（`.res`、`.resi`）加载随包携带的 `tree-sitter-rescript.wasm`，来源为 `tree-sitter-wasm@2.0.5`（ABI 15；来源与校验和见 [`packages/tree-sitter/grammars/tree-sitter-wasm.PROVENANCE.md`](packages/tree-sitter/grammars/tree-sitter-wasm.PROVENANCE.md)，上游 MIT 许可保留在 `tree-sitter-rescript.LICENSE.md`）。模块（含嵌套模块）提取为 `namespace`，类型绑定为 `type_alias`，记录字段为 `field`，变体构造器为 `enum_member`，异常为 `error`，`external` 声明为 `function`，模块级 `let` 绑定在函数体时提取为 `function`、否则为 `variable`；局部 `let`、解构模式、记录字面量字段和装饰器不提取。调用覆盖裸值调用、模块限定调用、成员表达式调用以及管道中的调用表达式（无括号的 `->` 不算调用）。`open`、`include` 与 `include module type of` 记录为通配导入引用：解析器把模块路径首段映射到唯一命名的已索引 `Name.res`，同一目录没有实现时才回退到 `Name.resi`；模块缺失或同名模块出现在多个目录时不产生边，嵌套模块和别名不解析。通配导入从不绑定裸被调用名；裸调用仍按通常的同文件/工作区唯一规则解析。ReScript 没有逐声明导出关键字，所以 `isExported` 为 false。随包携带的 ReScript 语法对顶层 `let x = 1` 这类形状无论结尾有没有换行都能正常解析；源码文本仍原样传入，解析错误走正常的解析错误路径。ReScript 提取只在 JS 引擎中运行，Rust 插件仍只覆盖原来的四种 ECMAScript 语言和 Java。

YAML 与 XML 不是本索引器的代码语言。YAML 只由上述 Spring 配置桥读取；XML 只在包含 `<mapper>` 的 MyBatis mapper 中读取；两者都不会被通用 tree-sitter 提取器解析，也不会出现在 `files` 中。外部构建的旧 schema-v4 图仍可按如下方式查询。

**存储受格式约束，而不是受语言约束**：`codegraph` CLI 在 `.codegraph/` 工作区构建的旧 schema-v4 图仍可完整只读查询（仅限单根目标），即使包含本索引器不解析的语言。新的统一图只能由本索引器构建，语言覆盖范围即上表。

Lua 使用随仓库自带的上游 v0.5.0 语法包构建（MIT；源码、校验和以及自带原因见 [`packages/tree-sitter/grammars/`](packages/tree-sitter/grammars/tree-sitter-lua.PROVENANCE.md)）。它的字符串字面量 `require` 参数会记为导入引用，但当前解析器不会把它们映射到已索引的 Lua 文件；Lua 提取目前只在 JS 引擎中运行。

Solidity 加载随包携带的 `tree-sitter-solidity.wasm`，来源为 `tree-sitter-wasm@2.0.5`（ABI 15；MIT 语法来自 JoranHonig/tree-sitter-solidity；来源与校验和见 [`packages/tree-sitter/grammars/tree-sitter-wasm.PROVENANCE.md`](packages/tree-sitter/grammars/tree-sitter-wasm.PROVENANCE.md)）。较新的语法可以解析文件级事件与 `using` 指令；带显式值的枚举成员（`Red = 1`）仍会留下 ERROR 节点，但枚举声明与普通成员仍能恢复并提取。合约映射为 `class`，接口为 `interface`，库为 `namespace`，每个 `is` 基类记为 `extends`（语法没有 `implements`）。相对 `import` 说明符会解析到已索引 `.sol` 文件，包括别名和省略扩展名的路径；`emit` 算一次调用，修饰符调用头不算调用点。Solidity 提取只在 JS 引擎中运行，Rust 插件仍只覆盖原来的四种 ECMAScript 语言和 Java。

Bash（`.sh`、`.bash`）使用随仓库自带的上游 v0.25.1 语法包构建（MIT；源码、校验和以及自带原因见 [`packages/tree-sitter/grammars/`](packages/tree-sitter/grammars/tree-sitter-bash.PROVENANCE.md)）。旧 `tree-sitter-wasms` 0.1.13 的二进制遇到合法的 `case ... esac` 即使使用全新解析器也会崩溃，所以改为随包发布上游 release 资产。函数和顶层赋值（`A=1`、`export B=2`、`readonly`、`declare`、数组赋值以及裸 `export NAME`）作为定义；函数局部变量和下标目标不提取。每条 shell 命令都是 `command` 节点，因此只有当第一个词指向同文件声明的函数时才记调用——外部工具、内建命令以及 `sudo`/`command`/`env` 这类包装器都不算调用。`source`/`.` 命令带一个静态字面量参数时记为导入；只有点相对路径（相对导入脚本解析，因为运行时 cwd 未知）会产生边。动态/展开参数、`alias` 定义、条件或计算分发、第一个参数之后的内容不提取。`export` 标记的是环境而不是模块导出，所以 `isExported` 恒为 false。Bash 提取只在 JS 引擎中运行，Rust 插件仍只覆盖原来的四种 ECMAScript 语言和 Java。

## 自动索引

三件事让图无需吩咐也能保持最新：

- **新会话启动时就有较新的索引。** 在从未索引、或索引已超过十分钟的工作区打开会话，插件会启动一次后台构建。这次刷新也会在宿主重启后重启文件监视器，因为监视要等一次成功索引建立基线后才开始；没有它，重启后的宿主会一直停留在上一进程的旧图上。
- **默认开启监视。** 每个范围内的目录都通过宿主的文件系统 seam 被监视，去抖后的改动触发重建；去抖以一次事件突发的首个事件为起点，并以 `maxWaitMs` 为上限（默认 5,000 ms），所以持续不断的编辑也一定会触发重建，而不会被无限延后。空改动集不会调度任何工作，所以插件自己写图存储目录（`$DSH_HOME/codegraph/workspaces/<graphId>/`，位于所有被索引源码根之外）永远不会造成循环重建。
- **重建只解析有变化的文件。** 每次运行保存每文件提取结果；下次按 mtime+size（`cacheVerify: 'hash'` 时按 SHA-256）确认并复用。当前可复现的测量及其限制见[开发与性能检查](#开发与性能检查)。解析缓存对局部损坏有容错：不可读、损坏、版本不符或形状不符的条目会被丢弃并重新解析，其余有效条目仍可复用；缓存写入失败只影响下一次的复用机会，不会让本次索引失败。

另有两件事让它保持*正确*而不仅仅是保持较新：提交进仓库的构建产物（例如签入的 `dist/` 目录）按形态跳过，其混淆名称不会污染解析；大工作区在显式运行 `codegraph_index` 时转入后台任务，而不是占着一次工具调用。会话启动时的自动索引有边界：候选文件超过 `autoIndexMaxFiles`（默认 8,000）会跳过，超过 `autoIndexTimeoutMs`（默认 15 分钟）会中止，并把失败记录给 `status`。

## 本插件增加了什么

相比让 agent 自己调用的 CLI，有这些额外价值：

1. **没有第二个运行时。** `dsh plugin add @jktantan/dsh-plugin-codegraph` 就是全部安装——不需要在 `PATH` 放二进制、不用接 MCP 服务器、不用维护版本同步。
2. **会自己开始工作的索引。** 在未索引工作区打开会话就会后台建图，之后的每次改动由 watcher 接住。
3. **模型知道自己有没有图可查。** 每次请求的提示词只带一句稳定的可用性说明：当前有图，或还没有图；计数和更新时间变化不会改写可缓存的提示词前缀。最新计数、建图时间、陈旧情况、提取引擎和构建失败一次 `status` 就能查到，状态胶囊则无需花模型轮次即可展示。
4. **给人用的入口。** `/codegraph status|index|files`、会话输入区统计行里可点击的图谱状态胶囊，以及会话里的「图谱上下文」看板（展示图状态和当前会话真实工具调用记录），都不消耗模型轮次。
5. **重建复用未变文件的提取结果。** 每个文件的提取结果会被缓存，而边仍在整张图上重新解析。可复现基线与限制见[开发与性能检查](#开发与性能检查)。

## 与 `codegraph` CLI 对比

CLI 是本插件读写的磁盘格式的源头，也覆盖比本索引器更多的语言。两者目标不同：

| | 本插件 | [`@colbymchenry/codegraph`](https://github.com/colbymchenry/codegraph) |
|---|---|---|
| **形态** | DSH 插件：两个工具、`/codegraph` 命令、会话状态胶囊、「图谱上下文」看板和一段提示词 | MCP 服务器加 CLI，需要逐个 agent 安装和接入 |
| **安装** | `dsh plugin add @jktantan/dsh-plugin-codegraph`——没有第二运行时，不用配 MCP | 安装 CLI，按 agent 跑 setup 接入 MCP，再逐项目 `codegraph init` |
| **首次建图** | 自动：在未索引工作区打开会话就开始 | 每个项目显式 `codegraph init` |
| **索引状态** | 每次请求的提示词里一句稳定的可用性说明，计数、新鲜度和引擎细节走 `status`；另有会话状态胶囊和展示会话调用记录的看板 | 向它的 MCP 工具查询 |
| **重建成本** | 未变文件的提取结果走缓存，边在整张图上重新解析；实测基线及限制见「开发与性能检查」 | 这里未测 |
| **大工作区后台建图** | 显式运行超过约 1000 个文件时转为 `ctx.jobs` 任务 | 这里未测 |
| **提交的构建产物** | 按形态跳过（`.min.`，或平均行长 > 500 字符） | 这里未测 |
| **语言** | 23 个自带语法包 | 40+，包含 ArkTS、Svelte、Terraform |
| **磁盘格式** | 统一 schema v5，位于 `$DSH_HOME/codegraph/workspaces/<graphId>/`；`.codegraph/`/`.structgraph/` 里的旧 schema-v4 图保持只读兼容但不再写入 | schema v4，位于 `.codegraph/codegraph.db`（源头） |

本插件增加的不是一张更好的图，而是把同一张图送到 DSH 能用的地方：没有第二个进程、没有 MCP 管道、模型免费读到状态、人也有命令和界面。

## Rust 引擎

解析曾经是这里肉眼可见的慢点，原因是结构性的：`parse` 加 `extractFile` 在宿主主线程上通过 `web-tree-sitter` 逐文件运行。现在由原生插件接手——`tree-sitter` 编译进 Rust，rayon 每核一个工作线程——已覆盖 **TypeScript、TSX、JavaScript、JSX 和 Java**。

原生产物是可选的，不在源码检出中提交：安装时由可选平台包提供匹配的二进制，没有它就回退到 JS 路径。当前可复现基准的命令、Windows 实测基线、环境与限制见[开发与性能检查](#开发与性能检查)；本 README 不再保留未在当前检出复测的早期开发机历史数字。

三个值得知道的细节：

- **可选，安静降级。** 插件以 `.node` 平台产物发布；缺失、未构建或抛错时，每个文件都会回退到 JS 提取器。`engine: 'js'` 强制走 JS，`'auto'`（默认）在可用时使用原生插件。
- **规则表不复制。** 原生插件以 JSON 接收 `LANGUAGE_TABLE`，从它构建匹配器，所以两个引擎不会在规则内容上漂移——只可能在实现程度上不同，这正是 parity 测试度量的东西。
- **解析树有错误的文件留给 JS 引擎。** WASM 与原生运行时使用版本匹配的语法，但仍是两套实现，对畸形输入的恢复方式可能不同——在真实工作区里表现为多出一个幽灵定义、行号差一——所以原生插件拒绝任何带解析错误的文件或 script 块，由 `walk` 用 JS/WASM 引擎按旧方式提取。正确优先于快。

**它不再同步阻塞宿主。** `extractWorkspace` 是 `AsyncTask`：提取工作在 libuv 线程池执行，调用方等待一个 Promise，因此原生批次不会在整个执行期间占住 JS 线程。协作取消语义见「开发与性能检查」。

**二进制现在随 npm 到达。** 五个平台包（`@jktantan/dsh-plugin-codegraph-indexer-*`）作为本包的 `optionalDependencies` 发布，npm 的 `os`/`cpu` 字段只会拉取这台机器能 `dlopen` 的那个——不用再手动复制 `.node` 到包里。拿不到时（裁剪过的安装、镜像缺包、不支持的平台）JS 路径仍然可用。

`packages/tree-sitter/tests/rust-parity.spec.ts` 断言两个引擎在全部夹具上产生**逐字节一致**的提取结果；设置 `CODEGRAPH_PARITY_WORKSPACE` 时还会在真实工作区上对比。

**覆盖与后续。** 目前五种语言：TypeScript、TSX、JavaScript、JSX 和 Java 在有可用原生产物时使用 Rust 插件。Python、Go、C/C++、Rust、C#、Lua、Solidity、Bash、ReScript 等其余受支持语言仍走 JS/WASM 提取器并保持不变；新增语言需要各自的 Rust 侧特殊处理并通过一次 parity 运行。Java 夹具固定对照随包 Java 语法做 parity 校验。Vue 单文件组件仍在 JS 中扫描并映射坐标，原生插件可用时把每个受支持 script 块作为虚拟输入交给 ECMAScript 提取器；插件不可用、抛错或拒绝任一 script 块（例如解析错误）时，受影响文件或整个 SFC 回退到 JS。五个平台二进制由 `.github/workflows/publish.yml` 的 `build-native` 矩阵构建；构建细节——尤其是 `npx -p @napi-rs/cli napi` 调用和工具链陷阱——写在 [`crates/indexer-rust/README.md`](crates/indexer-rust/README.md)。

原生提取批次也会在索引请求中止时协作取消，并保留此前已成功的批次；某个原生批次失败时，只有受影响的路径回退到 JS，而整体请求被中止时会传播取消，不会回退。插件会缓存解析后的规则表，并把单个出错或 panic 的文件隔离出来，只省略该文件交给 JS 回退。

## 调用解析绝不乱猜

每个调用点按固定顺序解析。来自显式导入、落在已索引文件上的绑定最先命中，包括通过该导入名发起的成员表达式调用。除此之外，成员调用（`x.map()`）既不匹配调用文件内的声明，也不进入工作区范围的名称池：解析器不知道接收者类型，让同名局部声明或别处的唯一名称获胜只会是猜。对裸调用，**在调用文件本身**恰好有一个同名声明时命中——词法作用域优先于工作区，避免两个测试文件里的 `helper` 或两个组件里的 `render` 被当成歧义；否则由工作区唯一的名称获胜；再否则**不产生边**，调用点记为 unresolved。

最后这条规则是刻意的。模型会依据 `callers` 的结果行动，所以一个自信的错误调用者会让它去改错文件，而漏一个调用者只会让它回退到文本搜索。索引报告里的 `unresolved_count` 单独看并不等于缺口大小——无类型解析器本来就无法搞定成员调用（`x.map()`）或已经从别处导入的名称，在典型工作区里它们占大头。判断图的完备度应看 `unresolved_likely_internal_count`：其中结构上像工作区内调用、却找不到声明的裸名称。

## 命令与状态胶囊

同一个索引上的三个人用界面，不想问模型时用：

- **`/codegraph [status|index|files <pattern>]`** —— 汇报当前工作区索引、重建它，或列出已索引文件。`status` 是默认子命令。
- **会话输入区统计行里的状态胶囊** —— 就在 token 与缓存命中统计旁边，始终使用当前会话的工作区，没有路径输入框。折叠时显示 **图谱 N 符号**（绿色），有文件待更新时追加 **· M 文件待更新**（黄色）；另有 **图谱 未建立**（灰色）、**图谱 构建中…**（灰色）、**图谱 失败**（红色）。点击打开对话框，显示只读的工作区路径、建图时间、文件/符号/边数、待重新索引文件数、提取引擎和最近一次记录的失败，并提供 **重建索引**（`Rebuild index`），首次建图前还有 **建立图谱**（`Build graph`）；构建期间按钮禁用，完成后重新读取状态。
- **会话里的「图谱上下文」（英文 `Codegraph context`）看板标签页** —— 注册在 `conversation.view`，id 为 `codegraph`，标签键 `tab.context`，始终跟随当前会话的工作区。它展示图状态、文件/符号/边数、各根覆盖情况、watcher 状态、最近失败和提取引擎，并展示**当前会话的真实工具调用记录**：总调用数、查询数、索引数、失败数、进行中调用数、最近调用时间及最近已结束的调用。只统计真正执行过的 `codegraph` / `codegraph_index` 调用，不包含面板读取与刷新；进行中的调用只存在于内存中。默认 `activityPersistence: true` 时，已结束调用按会话持久化到 `$DSH_HOME/codegraph/activity/`（每会话最多 30 条最近已结束调用、64 KiB），宿主重启后恢复历史与计数、进行中调用数归零；只有权威会话列表证明会话已不存在且没有存活见证时才会清理。**刷新状态**（`Refresh status`）只重读 `/state`、不重建；**重建索引** / **建立图谱** 触发 `/reindex`，构建期间禁用并在完成后重读状态。看板、胶囊与对话框共用中英文客户端词典。

胶囊与看板共用 `derivePanelState`：**未建立**（muted，且没有失败）、**失败**（danger，含旧版本地化失败提示）、**不可用**（muted）与**构建中**（muted）。页面可见时，两个入口每 30 秒做一次轻量轮询；`visibilitychange`/`focus` 触发的刷新至少间隔 5 秒，隐藏时清除计时器且不发请求，卸载时清理。只有成功读取后才更新 `asOf` 与显示的**数据截至 HH:mm**（`Data as of HH:mm`）。对话框使用 `aria-modal`：打开时焦点进入首个可用操作或对话框，Tab/Shift+Tab 被圈闭，Escape 或外部 pointerdown 会关闭，关闭后焦点归还触发按钮。实时通知使用 `role=status`、`aria-live=polite`、`aria-atomic`，错误使用 `role=alert`；重建或刷新执行时按钮设为禁用并带 `aria-busy=true`。**刷新状态**（`Refresh status`）仍是只读状态刷新；重建发送同步的 `/reindex` 请求。界面只显示真实的客户端等待耗时，并明确它不是宿主构建进度；没有 jobs、202/jobId/status/cancel 路由，也不伪造进度。无障碍行为由组件测试覆盖，并未做人工读屏验收。

**活动主题与部分历史记录如实显示。** `symbol_at` 以 `file:line` 为显示主题（忽略 `column`），`outline` 的主题包含路径；共享的显示主题会折叠空白，并截到 120 字符、超出加省略号。这只影响显示与活动主题，不截断索引参数、结果或活动文件 schema，历史文件保持兼容。只要记录的 `totalCalls` 是有限数值，就仍显示已有事实：缺失或非有限的各项计数（`queryCalls`、`indexCalls`、`failedCalls`、`inFlightCalls`）显示为破折号「—」而不是零；没有有限 `totalCalls` 的旧记录不能使用。

面板路由实现在 tool 包中。`GET /dsh-plugin-codegraph/api/state?sessionId=<id>` 优先解析会话已固定的作用域，尚未固定时解析 live 会话的作用域；不会把会话 cwd 猜成单根目标。成功返回 `ok`、`root`、`scope`、`indexed`、`status`、`staleFileCount`、`staleFileCountTruncated`、`failure`、`watch` 以及该会话的 `activity`（显式 `root` 请求省略 `activity`）。未知、不可访问或无法解析的会话返回 404 `panel.sessionUnavailable`，不泄露路径；会话根数超过 `maxWorkspaceRoots` 返回 400 `panel.sessionTooLarge`。`GET /state?root=<abs path>` 要求一个已存在的绝对目录——否则返回 400 `panel.invalidRoot`——遵循同一状态规则（统一图优先，缺失时可只读旧 v4），存储无法回答时新鲜度为 `null`，不会伪造零。`POST /dsh-plugin-codegraph/api/reindex` 接受 `{ "sessionId": "<id>" }` 或 `{ "root": "<abs path>" }`，始终构建统一图；同时给出两者返回 400 `panel.rootSessionConflict`，未知会话返回 404，同一图已有重建在进行返回 409 `panel.reindexBusy`（按 graphId 去重），重建失败返回 500 `panel.reindexFailed`。请求体过大或非法 JSON 返回 400 `panel.bodyTooLarge`/`panel.bodyInvalidJson`，未知端点返回 404 `panel.unknownEndpoint`，意外失败返回 500 `panel.requestFailed`。这些路由只读目标图的 sidecar 与会话活动记录，不暴露任意文件，也不向源码根写入。这些会话级界面取代了旧的 **设置 → 代码图谱** 标签页及手动路径输入。

**目标错误与命令行反馈可操作。** 标签歧义、未知根与工作区过大保留原来的 `CodegraphError` code；消息与附带 details 提供候选 `rootId`/标签/路径、有效 roots、`maxWorkspaceRoots`/`rootCount`，或缺失的根以及使用 `rootId`/标签/`project_path` 的下一步。details 挂在 `CodegraphError` 实例上，但宿主可能只透传 `message`/`code`。`/codegraph` 把 14 个已知错误码映射为可操作的中文建议，并附候选或上限，同时保留 code；未知 code 与普通错误原样显示。其 `status` 展示真实语言列表、陈旧数（区分零与未知）、watch 状态与最近失败；`index` 展示真实开始 ISO 时间与实测耗时，并兼容旧的最小 mock。

## 安装

```sh
dsh plugin --profile <name> add @jktantan/dsh-plugin-codegraph
```

这一条命令就是全部安装：它拉取包并替你调和 profile 清单，把 `@jktantan/dsh-plugin-codegraph` 追加到 `dsh.profile.bundles`，不用手改 JSON。完成后 `$DSH_HOME/profiles/<name>/package.json`（`$DSH_HOME` 默认 `~/.dsh`）大致如下，列出是为了让你核对，而不是让你手动写：

```jsonc
{
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@jktantan/dsh-plugin-codegraph"]
    }
  }
}
```

不花 API key 想确认 bundle 已配置好，可运行 `dsh --profile <name> --dump-default-config`。组合后的配置有六条普通行：一个 no-op 根锚点 `id: codegraph-root`，指向 `@jktantan/dsh-plugin-codegraph`；随后是五个插件——service（`id: codegraph`）、SQLite 存储（`codegraph-sqlite`）、tree-sitter 索引器（`codegraph-tree-sitter`）、tool（`codegraph-tool`）与 panel（`codegraph-panel`）。

### 从 `@jktantan/dsh-plugin-structgraph` 升级

这是一次破坏性的包更名。先从 DSH profile（`dsh.profile.bundles` 列表或 Plugin Hub 界面）移除旧 bundle，再用上面的命令安装 `@jktantan/dsh-plugin-codegraph`。如果 profile 的 `cordis.patch.yml` 按旧行 id 或名称覆盖过配置（`structgraph-root`、`structgraph`、`structgraph-sqlite`、`structgraph-tree-sitter`、`structgraph-tool`、`structgraph-panel`），要改成上面的 `codegraph-*` id；提示词或工具说明里的 `structgraph`/`structgraph_index` 也要换成 `codegraph`/`codegraph_index`。

不需要删除任何工作区索引：`.codegraph/` 与更名前 `.structgraph/` 布局里的 schema-v4 图都能通过只读适配层原地读取（见[工作区布局](#工作区布局与-codegraph-cli-互操作)），下一次构建或 auto-index 会把目标升级为 `$DSH_HOME/codegraph/workspaces/<graphId>/` 下的统一图。旧的 `.codegraph/` 或 `.structgraph/` 文件保持原样，升级后可手动删除。

根锚点是 DSH Plugin Hub 按 bundle 包名匹配的入口，请保持启用。五个插件行是普通 profile 条目：插件列表里逐条显示，可以在 profile 的 `cordis.patch.yml` 里按行 id 分别启用、停用或调参——例如 tree-sitter 的 `languages`/`engine`，或 tool 的 `maxLimit`。bundle 的 ESM 入口 `lib/host.js` 只是这个 no-op 锚点，不挂载、也不拥有这五个插件。

## 包组成

安装 bundle 就够了；下面列出是给手工组合的人看的。

| 包 | 角色 |
|---|---|
| [`@jktantan/dsh-plugin-codegraph`](packages/bundle) | bundle——依赖下面五个包并携带 patch 层 |
| [`@jktantan/dsh-plugin-codegraph-service`](packages/service) | Service Definition：`ctx.codegraph`、提供方注册表、查询词汇 |
| [`@jktantan/dsh-plugin-codegraph-sqlite`](packages/sqlite) | Service Provider：只读 SQLite 存储，读磁盘图 |
| [`@jktantan/dsh-plugin-codegraph-tree-sitter`](packages/tree-sitter) | Service Provider：写这张图的 tree-sitter 索引器 |
| [`@jktantan/dsh-plugin-codegraph-tool`](packages/tool) | 消费方：面向模型的工具、输出边界与渲染 |
| [`@jktantan/dsh-plugin-codegraph-panel`](packages/panel) | 客户端 bundle：会话输入区状态胶囊与详情对话框，以及「图谱上下文」看板和会话工具调用记录，读 tool 包的面板路由 |

这样拆分不是形式主义。seam 不携带源码、也不直接做文件系统访问，存储甚至不需要文件系统能力；获取声明源码则是消费方把图查询与 `ctx.fs` 读取组合起来，只有这个角色能触及远端工作区的文件。

## 已知限制

- **默认开启监视，并且走宿主文件系统 seam。** 一次成功的 `codegraph_index` 会自动开始监视目标的各个根：每个范围内目录一个 watch，通过 `ctx.fs.watch` 打开而非直接 `node:fs`，所以后端在另一执行世界提供的工作区会在它真正所在的地方被监视。seam 的变更回调不带文件名，因此重建靠重新列举被监视目录并与上次快照做差集。改动会去抖，但以一次事件突发的首个事件为起点设有 `maxWaitMs` 上限（默认 5,000 ms），持续事件也一定会触发一次重建而不会被无限延后；同步时仍基于缓存提取结果重建整图。空差集不调度任何工作，避免索引器自己写图存储（`$DSH_HOME/codegraph/workspaces/<graphId>/`，位于所有被索引源码根之外）引发无限重建。后端不能监视时会降级为显式索引并记录原因，而不是让插件失败；`watch: false` 可完全改为显式索引。WSL2 内核监视从 Windows 宿主挂载进来的路径（`/mnt/<drive>/...`）时默认关闭，因为 inotify 不能可靠投递这种挂载上的事件；`CODEGRAPH_FORCE_WATCH=1` 和 `CODEGRAPH_NO_WATCH=1` 可双向覆盖默认。无论是否开启监视，`status` 都会直接 stat 文件系统，报告有多少已索引文件已经陈旧（已修改或已删除），让调用方分清可信索引和漂移索引。
- **Git hooks 与 worktree 检测只以库函数形式提供** —— `installGitHooks`/`uninstallGitHooks`（安装 `post-checkout`/`post-merge`/`post-commit`/`post-rewrite` 钩子来执行你选择的命令，适用于不能实时监视的环境），以及 `detectWorktree`（判断根目录是否为链接的 git worktree，并找到主仓库位置）。它们都没有接入插件加载流程，也没有暴露为模型可见的工具：`.git/hooks/*` 是共享的环境状态，不属于本包，安装钩子留给调用方自己的初始化脚本，绝不自动安装。
- **排除规则会合并内置目录与项目自己的 `.gitignore`。** 落在 `node_modules`/`dist`/`build`/`coverage` 之外的构建产物（比如 TypeScript 项目编译出的 `lib`）通常也会被 gitignore，若与源码一起索引，调用解析就会面对两个同名声明并任意选择。只理解 gitignore 语法的实用子集——不支持 `**`、字符类或子目录 `.gitignore` 文件。可用 `respectGitignore: false` 关闭。
- **已提交的构建产物按形态排除，不靠 `.gitignore`。** 有些部署提交 `dist/` 让服务器直接从仓库提供服务，于是它既不被 gitignore，也不在 `exclude` 里。这些文件仍是打包器产物：早前在本机采样的一个工作区里，25 个这类文件贡献了图中 90% 的声明、86% 的边和 92% 的未解析调用点（图中另有 335 个源码文件），它们的混淆单字母名与真实符号冲突，使唯一名称规则拒绝本可解析的调用。`skipMinified`（默认开启）跳过路径中含 `.min.` 段、或平均行长超过 500 字符的文件——约是手写源码所见最宽平均值的 7 倍——并以 `files_minified` 报告数量。这是启发式，不是构建系统集成：把产物目录写进 `exclude` 才精确；`skipMinified: false` 可以强行索引它们。
- **未解析尾部可能很大**，其中大部分不是缺口。`unresolved_count` 包含任何成员调用及已导入名称——无类型解析器本来就不可能解决；`unresolved_likely_internal_count` 才是更窄的、反映重导出和动态分发等实际漏边的数字。
- **`context` 按标识符词重叠排序**，任务里不写任何符号就排得差。扩充后的中文同义词表覆盖常见开发词汇，并可用 `contextSynonyms` 按部署扩展，但它仍是一张表而不是语义匹配：英文标识符与查询词仍是最可靠的输入，主题既不在源码也不在词表里的任务仍排不好。
- `dsh` 本身处于开发者预览期、迭代很快，可能会有破坏兼容性的变化。

## 致谢

本项目 fork 自 [dsh-plugin-codegraph](https://github.com/CC19990113/dsh-plugin-codegraph)（CC ZHAO，MIT）。原版权声明 `Copyright (c) 2026 CC ZHAO` 与 MIT 许可文本完整保留在 [LICENSE](LICENSE)；本 fork 的修改与新增部分版权归 jktantan（Copyright (c) 2026 jktantan），两项版权声明在 [LICENSE](LICENSE) 中并存，本 fork 以同一 MIT 许可分发。

旧的磁盘图格式——位于 `.codegraph/codegraph.db` 的 schema 版本 4——源自 [`@colbymchenry/codegraph`](https://github.com/colbymchenry/codegraph)（MIT），一个为 AI agent 打造、本地优先的代码智能工具。已有的 `.codegraph/` 图与更名前的 `.structgraph/` 图都通过只读兼容层原地可读；所有新图使用本插件自己的统一 schema v5，存放在 `$DSH_HOME/codegraph/workspaces/<graphId>/`。这里的索引器、存储与工具都是对照 DeepSeek Harness 插件模型独立实现的。

构建于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 与 [Cordis](https://github.com/cordiverse/cordis)。

## 反馈

有问题或需要支持？开一个 [issue](https://github.com/jktantan/dsh-plugin-codegraph/issues)。

## 开发与性能检查

```sh
pnpm run typecheck        # tsc -b 与 tsc -p tsconfig.tests.json：测试代码也做类型检查
pnpm test                 # vitest run
pnpm run test:coverage    # v8 覆盖率；按文件配置阈值
pnpm run bench            # 基准运行器；选项与限制见下
pnpm run check:pack       # 清理、重建、真实打包六个包并做冒烟检查
pnpm --filter @jktantan/dsh-plugin-codegraph-tree-sitter run check:grammars   # 校验随仓库提交的语法文件
```

`pnpm run check:pack` 使用临时目录，不访问 npm 注册表，也不改动清单；`check:grammars` 对照 `tree-sitter-wasm@2.0.5` 校验已提交的语法副本，不写回文件。`pnpm run bench` 即 `node scripts/bench/run.mjs`；原生 crate 由 `cargo test` 及 [`crates/indexer-rust/README.md`](crates/indexer-rust/README.md) 中的插件契约/一致性检查覆盖（包括只读的 `gen-expected.mjs --check` 期望检查）。

**最终测试与覆盖率记录。** `pnpm run typecheck` 通过。`pnpm test` 通过 135 个文件、跳过 1 个（共 136 个），通过 2,198 个测试、跳过 5 个（共 2,203 个）；`pnpm run test:coverage` 报告相同计数。总体覆盖率为 statements 93.65%、branches 87.71%、functions 97.04%、lines 96.53%（一次校准运行显示 93.67/87.73/96.96/96.56，因此存在小幅运行间波动）。92 条精确覆盖率阈值中有 14 条上调；四个包的覆盖率下限全部上调。派生的全局阈值中，statements 从 63 提高到 71，lines 从 65 提高到 79，没有任何阈值下调。这些是仓库测量记录，不是性能承诺。

`ci.yml` 定义了 Linux 测试任务（Node 22：发布版本门禁、typecheck、语法校验、覆盖率、打包冒烟）。测试以单次完整的 Vitest 调用运行，不拆片、也不按包并行，因为冻结的按文件 v8 覆盖率映射需要整次运行；`slowTestThreshold` 为 500 ms，仅用于报告。该任务生成慢测试、相对路径耗时与每包覆盖率的紧凑 Markdown/JSON 摘要，并上传 `test-timing-report`（仅 Markdown/JSON）与 `coverage-report`（`coverage/`）工件，保留 14 天、`if-no-files-found: warn`；不上传失败消息、覆盖率映射或源码内容。原生任务在测试前运行 `gen-expected.mjs --check`，并运行 `cargo fmt --check`、`cargo clippy --all-targets -- -D warnings`、插件构建/契约检查与强制一致性检查。`ci.yml` 与 `publish.yml` 固定 Rust 1.100.1（含 rustfmt/clippy）、`@napi-rs/cli` 3.13.0 与 `Swatinem/rust-cache@v2.8.2`；发布工作流检查插件，并保留发布前的语法与打包冒烟门禁。独立的 `bench.yml` 仍使用浮动的 stable Rust 与未固定版本的 napi CLI，不是发布门禁。工作流还定义兼容性矩阵（Ubuntu Node 24、Windows Node 22、macOS Node 22：typecheck 与测试），以及为 macOS arm64 和 Windows x64 构建并加载插件产物的跨平台原生可移植任务。这些工作流定义与固定工具链检查已在本地验证（包括 Rust 测试、格式、clippy 与强制一致性），但尚未在 GitHub Actions 远程执行。`bench.yml` 是独立的非阻塞工作流，支持手动触发和每周计划；它在 Ubuntu 上构建插件、运行基准并把 JSON 上传为产物；没有匹配基线时比较结果为跳过。

### 基准入口与已测基线

- **默认值与选项。** fixture 由生成器在三个根（`server`、`web`、`tools`）下创建 1,000 个文件：Java、包含测试的 TypeScript 和 JavaScript，另有两个资源 YAML；这是原生支持的合成负载，不是真实仓库。运行器使用 21 次索引迭代、21 次查询迭代，每个索引场景先做三次不计时预热，计时样本之间强制 GC。选项：`--files N`（最小 50；改变数量会改变 fixture 摘要）、`--iterations N`、`--query-iterations N`、`--profile`、`--threshold F`（默认 0.2）、`--baseline PATH`、`--save-baseline [PATH]`、`--no-compare`、`--json-out PATH`、`--keep-fixture`。
- **比较与退出码。** `pnpm run bench -- --no-compare --save-baseline --profile` 记录基线；直接 `pnpm run bench` 对照 `benchmarks/baselines/<platform>-<arch>-node<major>.json`。只有平台、架构、Node 主版本与 fixture 摘要都相同才比较，否则报告 `skipped`。退出码 0 表示通过或无基线，2 表示退化，1 表示准备/运行错误。p50 退化超过阈值会失败；仅 p95 退化只告警，除非 p50 也失败。仓库只提交了 Windows x64 / Node 24 基线（`benchmarks/baselines/win32-x64-node24.json`），没有 Linux 或 macOS 基线。
- **实测基线。** Windows 10 x64（build 19045）、Node v24.23.0、Intel i5-8600 3.10 GHz、6 个逻辑核、约 31.8 GiB 的共享开发机。原生冷索引：p50 500.350 ms / p95 882.081 ms；原生热索引：p50 406.309 ms / p95 761.206 ms，1,000/1,000 个缓存提取被复用且无回退。强制 JS 冷索引：p50 776.254 ms / p95 869.475 ms；其中 1,000 次 `fallback.disabled` 是强制 JS 的预期结果，不是失败。图含 4,814 个节点、9,013 条边、752 个未解析点；数据库 8,179,712 字节，解析缓存 2,226,673 字节。内存数据是约每 10 ms 轮询一次得到的整进程峰值（峰值 heapUsed 118,008,144 字节、RSS 283,082,752 字节、max RSS 284,336,128 字节），不是逐迭代归属。
- **限制。** 这些数字只覆盖该 Windows x64 / Node 24 / i5-8600 共享机，规模为 1,000 个全部受原生支持的文件；没有 10k/50k 规模、真实混合语言回落负载，也没有 watcher、超时/取消、并发或发布延迟测量。索引基准直接调用 `indexWorkspace`，绕过 runtime、任务注册表、root gate 和 watcher；查询计时内联调用存储，绕过 provider、root gate 和查询工作线程池；尽管基线数据库大于 4 MiB 的工作线程阈值，这些查询数字既不是端到端延迟，也不是工作线程卸载延迟。`scanRows` 是 `EXPLAIN QUERY PLAN` 加表行数代理，不是 SQLite VM 计数器。`--profile` 只是单次运行的方向性信号，不能证明真实耗时占比或工作线程加速。普通单测只含结构护栏（`packages/tree-sitter/tests/bench-structural.spec.ts`），不断言墙钟时间。

### 批次 D 的方向性观测与夹具观测

这些测量独立于上面的 R18 基线；它们没有保存为新基线，也不替换或扩展 R18 的环境结论。

- **提取热路径。** 仅在 1,000 文件夹具上，强制 JS 的冷索引场景 p50 降低约 9.5%，峰值堆内存降低约 4.4%。这是单一环境的方向性观测，不是流式重构、大仓库结果或跨平台承诺。
- **有界查询工作量。** 在 30,000 节点的夹具上，宽泛 `search` 的页面耗时 45.32 ms，加上完整 `COUNT` 的 18.12 ms，共 60.69 ms。把它替换为单窗计数需要 128.77 ms，因此被拒绝，仍保留两阶段的页面加计数路径。该数字不是通用延迟保证。
- **测试夹具。** 在本机上，`packages/sqlite/tests/store.spec.ts` 从约 44–47 秒降到约 5.3–5.9 秒；它使用只读、不可变的旧版 v4 数据库模板（`VACUUM INTO`，LRU 最多保留 32 份），但每个测试仍写入全新的独立临时目录并拥有独立数据库副本。Windows 上的临时目录清理采用有界重试。这是本机观测，不是通用加速承诺。

超出上述改动的架构工作已在 [`benchmarks/r28-decision.md`](benchmarks/r28-decision.md) 决策但未实现：Phase 0 测量加固为 GO；构建用 `worker_threads` 与增量解析（resolve）在通过 Phase 0 门槛后为条件 GO；路径级增量重建和把更多语言扩展到 Rust 当前为 NO-GO。本批次未实现这些优化，该文档也不构成它们的加速承诺。

## 发布

每次发布都必须在 [CHANGELOG.md](CHANGELOG.md) 添加当前版本对应的小节；`release:prepare` 和 `check:versions` 会拒绝缺少该小节的版本。完整清单见 [RELEASING.md](RELEASING.md)。npmjs 发布只由发布稳定的、指向 `v<version>` tag 的 GitHub Release 触发；只推 tag 或分支、或手动运行都不会发布。

平台插件包是 workspace 成员，因此可在发布前同步它们的 lockfile 版本：`release:prepare` 更新各清单，再用 `pnpm install --lockfile-only` 更新 `pnpm-lock.yaml`。

发布工作流对平台包和 JavaScript 包都使用 `npm publish`：pnpm 11 虽然把 README 打进了 tarball，但不会将它写入 npm 注册表的 README 元数据。发布前会有一个步骤先把 `workspace:` 范围解析为本次发布的具体版本。

```sh
# 1. 先在 CHANGELOG.md 写好本次发布小节
pnpm run release:prepare 0.7.0      # 所有发布清单 + 五个插件版本 pin + exclude 列表
pnpm install --lockfile-only --config.minimumReleaseAge=0   # 同步 lockfile 里的插件版本 pin
git add -A && git commit -m "chore(release): 0.7.0"
git tag v0.7.0 && git push origin main && git push origin v0.7.0   # 只推 tag 不会发布
# 然后为该 tag 创建并发布稳定的 GitHub Release，才会触发 publish.yml
```

CI 与发布工作流还会运行 `pnpm --filter @jktantan/dsh-plugin-codegraph-tree-sitter run check:grammars`（校验随仓库提交、复制自 `tree-sitter-wasm` devDependency 的语法文件，不写回文件）和 `pnpm run check:pack`（清理并重建，把六个 workspace 包真实打包到临时目录，检查每个 tarball 的内容与清单元数据，并导入每个可在 Node 中加载的导出）；这两项检查都不会访问 npm 注册表，也不会发布任何东西。`pnpm run check:versions` 是发布门禁。它核对六个包版本、五个平台插件清单、它们的 `optionalDependencies` pin、lockfile 记录的说明符、`minimumReleaseAgeExclude` 列表、每个发布包在 npm 页面所需的非空 `keywords` 与 `README.md`，以及 `CHANGELOG.md` 是否有当前版本的小节——在发布之前就失败，而不是发布到一半才发现。`ci.yml` 与 `publish.yml` 都会先跑它。

## 许可

[MIT](LICENSE) — 原始作品版权归 CC ZHAO；修改与新增部分版权归 jktantan。
