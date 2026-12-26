# Spec: 多方言 SQL 数据层（库组隔离 + 通用 SQL 兜底）

Date: 2026-12-26。基于 `feat/mybatis-data-graph` 上的 MyBatis data graph v1（原先仅支持 MySQL 8）。
本 spec 取代 `2026-12-25-mybatis-data-graph.md` 中“仅 MySQL 8 / 非 MySQL 方言不在范围内”的范围限制；其余 v1 语义（XML mapper、Java 注解、MyBatis-Plus、resultMap、动态 SQL 的 possible/certain 语义、gap 不猜测）保持不变。

## 1. 目标与范围

- 同一仓库可包含多个数据库（例：`shop` 用 MySQL、`report` 用 PostgreSQL）。每个 SQL 来源解析为 `(database, dialect)`，**数据层节点与边按 database 隔离**，同名表不再合并。
- 支持方言适配器：`mysql`、`postgres`、`generic`。没有命中任何配置规则的 SQL 来源归入 `default` 库组、使用 `generic` 方言；未知方言按**保守的通用 SQL 子集**处理，不确定就记 gap，绝不猜列/表。
- 先交付：库组隔离与配置、MySQL 适配器化（行为不变）、generic 保守兜底；随后交付 PostgreSQL 适配器。
- 非目标（本 spec 不实现）：数据库连接或运行时 SQL 审计、内容自动嗅探方言作为权威、JPA/Spring 配置桥、Oracle/SQL Server 方言、视图/存储过程/触发器/函数体分析、MyBatis `<sql>`/`<include>` 的 databaseId 变体选择、Rust 原生 addon 的 SQL 解析。

## 2. 术语

- **database / 库组**：配置中的逻辑数据源标识（如 `shop`、`report`、`default`）。它是图谱隔离边界，不等同于物理数据库名。
- **dialect / 方言**：`'mysql' | 'postgres' | 'generic'`。决定词法与语句特例。
- **SQL 来源**：独立 `.sql` 文件、MyBatis XML mapper、Java SQL 注解（`@Select/@Insert/@Update/@Delete`）以及 Wrapper 声明所在的 Java 文件。前三种中的 SQL 文本交给方言解析器；Wrapper 不做 SQL 文本解析，只按所在 Java 文件归属库组。

## 3. 配置

在 tree-sitter indexer 的 `Config`（`packages/tree-sitter/src/index.ts` 的 interface + zod schema）新增：

```ts
export type SqlDialect = 'mysql' | 'postgres' | 'generic'

export interface SqlDatabaseRule {
  /** 库组标识：非空、小写字母/数字/下划线/连字符，不含冒号（节点 id 分隔符）。 */
  database: string
  dialect: SqlDialect
  /** workspace 相对 POSIX 路径 glob，支持 `*`、`**`、`?`。 */
  include: string[]
}

sqlDatabases?: SqlDatabaseRule[]   // 默认 []
defaultDatabase?: string           // 默认 'default'，同样的命名规则
```

规则语义：

- **按数组顺序，第一条命中的规则生效**（first-match-wins）；多 pattern 任一命中即可。
- 未命中任何规则 → `{ database: defaultDatabase, dialect: 'generic' }`。默认配置因此从“全部按 MySQL 解析”变为“全部按 generic 解析”，这是有意的行为变更；README 需给出迁移示例（给 MySQL 路径加规则）。
- 同一个 `database` 在所有规则中只允许一种 `dialect`；冲突在插件加载时校验失败并报出冲突的 database 与 dialect。`defaultDatabase` 也不能与规则中同名 database 的 dialect 冲突（默认 generic 时规则若显式配置 default 为 mysql，需拒绝或要求改名；v1 选择直接拒绝，保证一库一方言）。
- glob 匹配的是 workspace 相对 POSIX 路径（`/` 分隔）；不作为/不被 `.gitignore` 影响；`exclude`、`maxFileBytes`、`skipMinified`、XML `/<mapper\b/` 预筛等已有辅助文件过滤保持不变。
- 配置随 `GraphBuildJob` 传入 `extractMyBatisData`（或等价参数），所有解析入口共享同一份解析结果；不得在各 phase 各自重算规则。

## 4. 来源 → (database, dialect) 解析

1. 独立 `.sql`、XML mapper、Java 文件（SQL 注解或 Wrapper 所在类）一律用其自身的 workspace 相对路径匹配 `sqlDatabases`。
2. 未命中 → `(defaultDatabase, 'generic')`。
3. **MyBatis `databaseId` 语句级覆盖**：XML 的 `select/insert/update/delete` 标签可带 `databaseId`。解析 XML 时保留该属性；有值时仅覆盖该 statement 的 `dialect`：`mysql` → `mysql`，`postgresql` / `postgres` → `postgres`；其他值 → `generic` 并记录 gap `unsupported_database_id`（含原文值）。`database` 仍由 XML 路径规则决定。`sql`/`include` 标签上的 `databaseId` 不参与变体选择，若出现则记 gap `unsupported_sql_database_id`。
4. 解析结果写入内部结构（`ResolvedSqlSource { database, dialect }`）；后续建节点/边/gap 全部使用它。

## 5. 隔离模型

### 5.1 节点 id

- 表：`table:<database>:<table>`（`<table>` 仍为 `canonicalSqlName` 后的裸表名）。
- 列：`column:<database>:<table>.<column>`。
- statement：id 继续由文件路径 + 语句序号/注解/方法/Wrapper 序号组成（路径已全局唯一）；其 `reads`/`writes` 边 metadata 增加 `database` 与 `dialect`。
- 实体类、字段、mapper 方法等代码节点不按库复制：它们来自原有代码图谱，仍保持单节点。
- 表/列节点的 `name` 保持裸表名/列名，`qualifiedName` 保持 v1 形态（table 为表名，column 为 `column:<table>.<column>`，即 v1 实际形态、不含库组），库组通过 id 与查询结果字段体现。
- 既有 v1 图数据没有库组前缀；重建索引后自然采用新 id。读取端不得尝试解析旧的无前缀表/列 id（旧图需重建）。

### 5.2 边的隔离

- `defines`（table→column）、`reads`/`writes`（statement→table/column）、`maps`（entity/field→table/column）一律只连接同一 `database` 内的节点。
- `ensureTable` / `ensureColumn` / `retiredColumns` / `ddlColumns` / `colKeySet` 等所有提取状态以 `(database, table)` 或 `(database, table, column)` 为键；两个库各自的 DDL 列集合、DROP/RENAME 状态完全独立。
- 同一条 statement 的所有 refs 使用其解析出的 `(database, dialect)`；`reads`/`writes` 边 metadata 至少包含 `{ certainty: 'certain' | 'possible', database, dialect }`，原有 `source`/`resultMap` 等键保留。
- entity 归属规则：实体所属的库组 = 引用它的 mapper 来源所属库组集合（XML `<resultMap type>`/namespace 对应 mapper 接口、MyBatis-Plus `BaseMapper<Entity>` / mapper 接口泛型、mapper 字段类型等现有引用路径）。每个库组内各自建立该实体到本库 `(database, table)` 的 `maps` 边；若无任何 mapper 引用，则回退到实体 Java 文件自身路径解析出的 `(database, dialect)`。同一实体被多个库的 mapper 引用时，在多个库内各自建映射，不合并表节点。
- resultMap 的字段→列映射、annotation 映射只连到所属库组（XML/Java 来源的解析结果）的列节点；Wrapper statement 属于声明它的 Java 文件所在库组。
- 因此 `impact`/`trace` 沿 `reads`/`writes`/`maps` 遍历时天然不跨库；从 statement、column 或 table 节点出发只到本库节点。

### 5.3 查询与报告

- `StructgraphMappingRequest` 新增可选 `database?: string`：只返回该库组的表、问题与 gaps；不传时按 `(database, table, id)` 排序返回全部库组。
- `StructgraphTableMapping` 新增 `database: string`；`StructgraphMappingGap`（问题与提取 gap）新增可选 `database?: string`、`dialect?: SqlDialect`。`StructgraphMappingResult` 回显规范化后的 `database`（未传则省略）。
- `mapping` 的 `symbol` 匹配逻辑保持（表名/列名/实体名/id）；同名 symbol 命中多个库时全部列出，由 `database` 过滤区分。`mapping` 输出的 `tableId`/`columnId` 使用带库组的新 id。
- `mapping` 的 `issues` 按库组独立计算（每个库只比较本库 DDL 列与映射字段），不得把 A 库列与 B 库列混合。
- `StructgraphMappingRequest` 的工具 schema（`packages/tool/src/schema.ts`）、render、store 读取路径同步支持 `database`；README 中英同步。
- `data_gaps` 表新增可空 `database TEXT`、`dialect TEXT` 列；写入端写入，读取端对旧图缺列时容忍（返回不含这些字段）。表/列节点不需要 schema 变更（库组从 id 可解析）。

## 6. 方言适配架构与通用层

### 6.1 结构

- 统一入口：`parseSql(sql, options: { dialect: SqlDialect; known?: ReadonlyMap<string, ReadonlySet<string>> }): ParsedSql`。现有返回结构 `ParsedSql`（kind/type/ddl/tables/refs/issues）保持不变，作为 store 与 mybatis 提取之间的契约。
- 共享层（新模块或从 `mybatis-sql.ts` 拆出）：语句切分 `splitSqlStatements(sql, dialect)`、token 流、通用列/表解析（表别名、限定列、JOIN、INSERT 列表、UPDATE SET、DDL 列动作落图语义等）。
- 方言适配器：词法配置（注释、引号、占位符、关键字/操作符集合）+ 语句特例 + 不允许的语法对应的显式 gap kind。MySQL 与 PostgreSQL 适配器只写差异，不复制共享的引用解析逻辑。
- **安全不变量（generic 与 postgres）**：一条语句若含解析器不理解的构造、未闭合引号/注释、歧义 token、或任何会使列/表归属不确定的 issue，则该语句不产生任何 `reads`/`writes` 边（仍保留 statement 节点，并记录 gap）。禁止用“剩下的 token 里非关键字单词都是列”的启发式继续出边。MySQL 适配器先以特征测试锁定 v1 行为，再按同一不变量评估是否收紧，不借此阶段静默改变已有 MySQL 结果。

### 6.2 generic（未命中配置的兜底）

支持跨主要方言一致、无歧义的公共子集：

- 词法：普通未加引号标识符；单引号字符串（`''` 转义）；`--` 与 `/* */` 注释；`?`、`:name`、`$n`、`#{...}` 识别为参数/占位符而非列；`${...}` 继续识别为动态片段并记 `dynamic_identifier` gap（不当列）。双引号标识符、反引号、`#` 注释、`$$...$$`、`::`、`ON CONFLICT`、`ON DUPLICATE KEY`、`ILIKE` 等方言相关或歧义形态：**不猜**——记录 `dialect_ambiguous_syntax`（或更具体 kind）并丢弃该语句的边。
- 语句：`SELECT`（投影/别名、FROM、别名、JOIN ... ON/USING、WHERE、GROUP BY、HAVING、ORDER BY、LIMIT/OFFSET）、`INSERT INTO ... [(cols)] VALUES ...`、`INSERT ... SELECT`、`UPDATE ... SET ... WHERE`、`DELETE FROM ... WHERE`、`TRUNCATE [TABLE]`、基础 `CREATE TABLE [IF NOT EXISTS]`（列定义与表级约束跳过规则同 v1）和 `ALTER TABLE` 的 `ADD [COLUMN]`、`DROP [COLUMN]`、`RENAME COLUMN`、`ALTER [COLUMN] ... TYPE`（映射为 modify）。
- 行/列引用解析：按位置识别 表名、别名、列名、函数调用、类型/字面量；不接受关键字/类型名/操作符被当作列；多表无限定列仅当 `known` 列集合唯一命中时解析，否则记 `ambiguous_column`/gap，不猜。
- `WITH` CTE、视图、索引、存储过程、触发器、`CREATE FUNCTION`、`DROP TABLE`、事务/会话控制等：保持 v1 的 `unsupported_sql_statement` gap（不产生边）；`WITH` 可后续版本加入。
- 结果：不产生任何假边；支持的公共对照样例（MySQL/PostgreSQL 都合法且无歧义）应得到与对应方言适配器相同的表/列 reads/writes 集合。

### 6.3 mysql 适配器

- 把现有 `mybatis-sql.ts` 的 MySQL 8 行为原样迁入 `mysql` 适配器（反引号标识符、`#` 注释、`-- ` 注释、默认双引号为字符串、`ON DUPLICATE KEY UPDATE`、`REPLACE`、MySQL 风格 ALTER `MODIFY/CHANGE`、`TRUNCATE` 等）。
- 现有 MySQL 测试用例改为显式配置 `sqlDatabases`（或测试辅助配置）使相关路径走 mysql 适配器；公共无方言特性语法在 generic 下也保持相同结果。
- 新发现的 MySQL 方言特例只加到 mysql 适配器，不移入 generic。

### 6.4 postgres 适配器（第二阶段）

- 词法：双引号标识符（`""` 转义）、`'...'` 字符串（`''`）、`E'...'` 反斜杠转义、美元引用 `$$...$$`/`$tag$...$tag$` 作为整体字符串/函数体跳过、`--` 注释（不要求后跟空格）、`/* */`（支持嵌套）、`$n` 参数、`::` 转换、`#` 不是注释；不支持 `#` 行注释。
- 语句扩展：`WITH [RECURSIVE]` CTE、`SELECT` 的 `DISTINCT ON`、`ILIKE`/`SIMILAR TO`/`IS DISTINCT FROM`/正则操作符、`FETCH FIRST n ROWS ONLY`、`INSERT ... ON CONFLICT [(cols)] DO NOTHING | DO UPDATE SET ...`、`RETURNING`（返回列按 `reads`）、多表 `UPDATE/DELETE`、`CREATE TABLE` 的引号标识符/PG 类型/`GENERATED ... AS IDENTITY`/`SERIAL` 等、`ALTER TABLE` 的 `ADD COLUMN`、`DROP COLUMN [IF EXISTS]`、`RENAME COLUMN`、`ALTER COLUMN ... TYPE`、`SET/DROP DEFAULT`、`ADD CONSTRAINT`。
- `ON CONFLICT DO UPDATE` 的 `SET` 目标列计为 `writes`，`EXCLUDED.col` 与 `RETURNING` 中的列计为 `reads`；冲突目标列按读处理或由 dedicated 规则记录，不产生假列（`DO`、`EXCLUDED` 等不得成为列）。
- 函数体/存储过程（`CREATE FUNCTION ... AS $$ ... $$`）：整段识别为一个语句并记 `unsupported_sql_statement`，不得按函数体内的分号切成多段解析；`$$...$$` 在 `SELECT` 中作字符串字面量跳过，不得成为列名或表名。
- 不在上述列表的 PG 构造：记 gap，不产生边。

### 6.5 方言选择与扩展

- `SqlDialect` 联合类型与适配器映射集中注册（`DIALECTS`）；新增方言 = 新增适配器 + 在 `SqlDialect`/配置 schema 中登记，不修改 mybatis 提取的节点/边建模。
- 位于 `packages/tree-sitter` 数据层内，不引入原生构建；可用纯 JS/WASM 库替代手写适配器实现，但必须仍通过 `parseSql` 输出 `ParsedSql` 并遵守安全不变量。

## 7. 测试与验收

1. **配置解析**：first-match-wins、多 include、未命中 → `default` + generic、非法 database 名、同库不同 dialect 拒绝、defaultDatabase 与规则冲突拒绝。
2. **隔离**：同仓库两个库组都含 `users` 且列不同（如 mysql `users.id, name`；postgres `users.id, email`）——生成 `table:shop:users`、`table:report:users` 及各自列；各自 DDL 的 defines、statement reads/writes、entity maps 不交叉；`mapping` 返回两条且 columns 各自独立，`database` 过滤只返回目标库；`issues` 按库独立；`impact`/`trace` 不跨库。
3. **实体多库**：同一实体被两个库的 mapper 引用时，两个库各有一个表映射；仅一个库引用时只在该库建立；无 mapper 引用时按实体 Java 路径规则回退。
4. **Java/XML 路径归属**：XML mapper、Java `@Select`、Wrapper 所在类的库组按各自文件路径规则；`databaseId` 覆盖方言、未知 databaseId 记 gap；`sql/include` databaseId 记 gap。
5. **generic 安全**：`SELECT u.id, u.name FROM users u WHERE u.id = $1` → 只有 `users.id/name` 读取，无 `$1` 列；`WHERE name ILIKE '%a%'`、`WHERE id::text = $1`、`SELECT $$hello$$ FROM users`、`FETCH FIRST ... ONLY` 不产生假列，并记录相应 gap；带双引号/反引号/`#` 歧义构造不产生假边；公共子集的 SELECT/INSERT/UPDATE/DELETE/CREATE/ALTER 与 MySQL 适配器结果一致。
6. **MySQL 回归**：原有 `mybatis-data.spec.ts`、`mybatis-integration.spec.ts` 在显式 mysql 规则下全部通过；原有无规则用例按 generic 公共子集预期调整或补 mysql 规则；`rust-parity.spec.ts` 与既有代码图谱提取不受影响。
7. **PostgreSQL**：上一轮探针中的 PG 样例全部改为可验证的期望——`$1`/参数、`ILIKE`、`::`、引号标识符、`ON CONFLICT`/`RETURNING`、`DROP COLUMN IF EXISTS`、美元引用字符串/函数体、`FETCH FIRST` 均不产生假列或假表；合法 PG 的 SELECT/INSERT...RETURNING/UPDATE/DELETE/CTE/DDL 得到预期 reads/writes；后续实现阶段补充完整 fixtures。
8. **持久化与查询**：`data_gaps` 新列写入/读取，旧图缺列兼容；`mapping` 的 `database` 参数在 service/sqlite/tool schema、render、JSON 输出中贯通；`pnpm run build`、相关 vitest、完整 `pnpm test` 通过；LSP 诊断无 error。

## 8. 分阶段实施边界

- **阶段 A**：配置 + 规则解析 + 库组隔离（节点 id、状态键、边/映射/问题/gap 隔离、mapping database 过滤与 schema 新列）+ generic 保守兜底 + MySQL 适配器化。完成标准：上述验收 1–6、8。
- **阶段 B**：PostgreSQL 适配器（6.4）+ 验收 7，以及中英文 README 更新。
- 每个阶段独立提交、独立通过 build/test/LSP 检查；阶段 B 不阻塞阶段 A 合并。
