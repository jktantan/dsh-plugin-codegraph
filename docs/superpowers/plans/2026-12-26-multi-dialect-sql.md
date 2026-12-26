# 多方言 SQL 数据层 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 MyBatis 数据层支持同一仓库多数据库隔离、已知方言适配器（先 MySQL 后 PostgreSQL）以及未明方言的保守通用 SQL 兜底，按任务中的测试逐步交付。

**Architecture:** `sql-config.ts` 把 SQL 来源路径解析为 `(database, dialect)`；`mybatis.ts` 的所有表/列状态和节点 id 按 database 隔离；`parseSql` 按 dialect 分发到共享/方言解析器（MySQL 保留 v1 行为、generic 保守兜底、PostgreSQL 第二阶段）；`data_gaps` 与 `mapping` 查询把库组带到输出层。

**Tech Stack:** TypeScript（strict、`tsc -b`）、vitest、Node `node:sqlite`、tree-sitter 包内纯 TS 数据层（不新增原生构建）。

**Spec:** `docs/superpowers/specs/2026-12-26-multi-dialect-sql.md`（执行前通读；本 plan 的每个任务都从该 spec 推导）。

**Branch / 状态:** `feat/mybatis-data-graph`（基于 `fc2ccfc`，`e24139e` 已提交 spec）。

## Global Constraints

- 遵循仓库 `AGENTS.md`：每个仓库约定、安全不变量（gap 不猜边）和提交前检查。
- 工作区必须遵守写权限策略；不要绕过沙箱。
- 完成每个任务前：对改动过的源码运行 LSP 诊断，并运行该任务列出的测试；最后运行 `pnpm run build` 与完整 `pnpm test`。
- 不新增原生构建；SQL 数据层保持纯 TS。
- 测试解析实时代码（vite-tsconfig-paths），不能改 `tsconfig.base.json` 的 match-all facade。
- Rust parity 的 4 种 ECMAScript + Java 输出必须保持不变；SQL/XML 辅助扫描不受 `languages` 配置限制（Java 仍受限）。
- 旧 schema-v4 图必须可读；`data_gaps` 新增列对旧图缺失时返回空值，不崩溃。

## Review Focus

- **Glob 规则重叠与路径格式**：first-match-wins 必须按数组顺序；Windows 输入路径要先规范成 `/` 分隔的 workspace 相对 POSIX 路径，否则规则不命中会被误归入 default/generic。由 Task 1 测试覆盖。
- **跨库 DDL 状态污染**：两个库同名 `users` 的 `defines`/column 状态/retired DDL 必须完全分开；在 A 库 DROP 或 RENAME 列不能影响 B 库。由 Task 3 测试覆盖。
- **generic 遇到方言相关语法不能产生假边**：`$1`/`ILIKE`/`::`/`$$...$$`/`FETCH FIRST`/双引号/反引号/`#` 必须要么按公共子集正确解析，要么记 gap 且该语句零 refs；不能拆开 dollar-quoted 函数体。由 Task 2 测试覆盖。
- **同一实体被多库 mapper 引用**：entity/field 节点只保留一个代码节点，但 `maps` 边必须分别指向两个库的 table/column 节点，且每个库各自产生 mapping。由 Task 4 测试覆盖。
- **旧图兼容与过滤组合**：`data_gaps` 无 `database`/`dialect` 列时 `mapping` 不崩溃；`database` + `symbol` + `limit` 同用时 issues/gaps 不能混入其他库。由 Task 6 测试覆盖。

---

### Task 1: SQL 配置、校验与来源解析

**Files:**
- Create: `packages/tree-sitter/src/sql-config.ts`
- Modify: `packages/service/src/types.ts`（新增 `SqlDialect` 并在包出口导出）
- Modify: `packages/tree-sitter/src/index.ts`（`Config` interface、zod Config schema、`apply` 校验）
- Test: `packages/tree-sitter/tests/sql-config.spec.ts`

**Interfaces:**
- Produces:
```ts
export type SqlDialect = 'mysql' | 'postgres' | 'generic'
export interface SqlDatabaseRule { readonly database: string; readonly dialect: SqlDialect; readonly include: readonly string[] }
export interface SqlDatabaseConfig { readonly rules: readonly SqlDatabaseRule[]; readonly defaultDatabase: string }
export const DEFAULT_SQL_DATABASE = 'default'
export const DEFAULT_SQL_CONFIG: SqlDatabaseConfig
export function validateSqlConfig(config: SqlDatabaseConfig): void
export function resolveSqlSource(relativePath: string, config: SqlDatabaseConfig): { readonly database: string; readonly dialect: SqlDialect }
```
- `Config` 新增 `sqlDatabases?: SqlDatabaseRule[]`（默认 `[]`）与 `defaultDatabase?: string`（默认 `'default'`）；`apply` 调用 `validateSqlConfig`。

- [ ] **Step 1: 写失败测试 `packages/tree-sitter/tests/sql-config.spec.ts`**
断言：
```ts
const config = { rules: [
  { database: 'shop', dialect: 'mysql', include: ['db/shop/**'] },
  { database: 'report', dialect: 'postgres', include: ['report/**/*.sql', 'report/**/*.xml'] },
], defaultDatabase: 'default' }
expect(resolveSqlSource('db/shop/001.sql', config)).toEqual({ database: 'shop', dialect: 'mysql' })
expect(resolveSqlSource('report/mapper/ReportMapper.xml', config)).toEqual({ database: 'report', dialect: 'postgres' })
expect(resolveSqlSource('other/notes.sql', config)).toEqual({ database: 'default', dialect: 'generic' })
expect(resolveSqlSource('report\\nested\\x.sql', config)).toEqual({ database: 'report', dialect: 'postgres' })
// 数组顺序优先：第一条命中 db/** 的规则先返回
const ordered = { rules: [
  { database: 'a', dialect: 'mysql', include: ['db/**'] },
  { database: 'b', dialect: 'mysql', include: ['db/legacy/**'] },
], defaultDatabase: 'default' }
expect(resolveSqlSource('db/legacy/x.sql', ordered).database).toBe('a')
// 校验：大写数据库名、空 include、同库冲突 dialect、与 defaultDatabase 冲突都 throw
expect(() => validateSqlConfig({ rules: [{ database: 'shop', dialect: 'mysql', include: ['**'] }], defaultDatabase: 'shop' })).toThrow(/defaultDatabase/)
```
另断言 `Config({})`（从 `../src/index.ts` 导入）解析出 `sqlDatabases: []` 与 `defaultDatabase: 'default'`。

- [ ] **Step 2: 运行确认失败**：`pnpm vitest run packages/tree-sitter/tests/sql-config.spec.ts`，预期 `Cannot find module '../src/sql-config.ts'` / 类型缺失。

- [ ] **Step 3: 实现 `sql-config.ts` 并接入 `Config`**
实现 glob matcher（支持 `*`、`**`、`?`，对相对 POSIX 路径匹配）、`validateSqlConfig`（`database`/`defaultDatabase` 匹配 `/^[a-z0-9][a-z0-9_-]*$/`；同一 database 只能有一个 dialect；规则中的 database 名不得与 `defaultDatabase` 冲突；`include` 非空）、`resolveSqlSource`（输入 `\\` → `/`，first-match-wins，未命中返回 `defaultDatabase` + `generic`）。在 `index.ts` 的 `Config` interface/zod schema 加两个字段并在 `apply` 里校验；`SqlDialect` 从 service 的类型出口可用。

- [ ] **Step 4: 测试通过**：运行 Step 2 命令，预期全绿。

- [ ] **Step 5: LSP 诊断改动文件，然后提交**
```bash
git add packages/service/src/types.ts packages/tree-sitter/src/sql-config.ts packages/tree-sitter/src/index.ts packages/tree-sitter/tests/sql-config.spec.ts
git commit -m "feat(tree-sitter): 增加 SQL 多方言来源配置解析"
```

---

### Task 2: `parseSql` 方言入口与 generic 保守解析器

**Files:**
- Modify: `packages/tree-sitter/src/mybatis-sql.ts`（入口分发；保留并导出 MySQL v1 行为）
- Create: `packages/tree-sitter/src/sql-dialects/generic.ts`（generic 词法/语句解析；也可把共享 token 类型放同目录）
- Modify: `packages/tree-sitter/src/mybatis.ts`（调用改为显式 `{ dialect: 'mysql' }`，本任务不改隔离）
- Test: `packages/tree-sitter/tests/sql-generic.spec.ts`

**Interfaces:**
- Consumes: `SqlDialect`（Task 1）。
- Produces:
```ts
export interface ParseSqlOptions { readonly dialect: SqlDialect; readonly known?: ReadonlyMap<string, ReadonlySet<string>> }
export function parseSql(sql: string, options: ParseSqlOptions): ParsedSql
export function splitSqlStatements(sql: string, dialect?: SqlDialect): readonly SqlSegment[] // 不传保持 mysql 兼容
export function tokenizeSql(sql: string, dialect?: SqlDialect): readonly SqlToken[]     // 不传保持 mysql 兼容
```
- `parseSql(..., { dialect: 'mysql' })` 必须与旧 `parseSql(sql, known)` 输出逐字段一致。`{ dialect: 'postgres' }` 在本任务暂时返回 `{ kind: 'other', tables: [], refs: [], issues: [{ kind: 'unsupported_sql_dialect', detail: 'postgres adapter pending', line: 1 }] }` 的占位结果（Task 8 替换；不得产生边）。
- generic 解析器产出既有 `ParsedSql`；安全不变量：任何 `dialect_ambiguous_syntax` / `sql_syntax_error` / 不支持的构造，该语句 `refs` 为空，`tables` 不产生可落边结果（返回 `invalid` 或 `other` + issue）。

- [ ] **Step 1: 写失败测试 `packages/tree-sitter/tests/sql-generic.spec.ts`**
覆盖：
```ts
// 公共子集：参数不当列
const ok = parseSql('SELECT u.id, u.name FROM users u JOIN orders o ON o.user_id = u.id WHERE u.status = ? AND u.id = $1', { dialect: 'generic' })
expect(ok.kind).toBe('dml')
expect(ok.tables).toEqual(['users', 'orders'])
expect(ok.issues).toEqual([])
expect(ok.refs).toEqual(expect.arrayContaining([
  { target: 'table', table: 'users', access: 'reads' },
  { target: 'table', table: 'orders', access: 'reads' },
  { target: 'column', table: 'users', column: 'id', access: 'reads' },
  { target: 'column', table: 'orders', column: 'user_id', access: 'reads' },
  { target: 'column', table: 'users', column: 'status', access: 'reads' },
]))
expect(ok.refs.some(r => r.target === 'column' && r.column === '$1')).toBe(false)
// DML / DDL 公共子集：INSERT VALUES、UPDATE SET、DELETE、CREATE TABLE、ALTER ADD/DROP/RENAME/ALTER TYPE
// 歧义/方言语法：每条 refs 为空且 issues 含 dialect_ambiguous_syntax
for (const sql of [
  'SELECT id FROM users WHERE name ILIKE \'%a%\'',
  'SELECT id::text FROM users WHERE id = $1',
  'SELECT $$hello$$ FROM users',
  'SELECT "name" FROM users',
  'SELECT `name` FROM users',
  'SELECT id FROM users # comment',
]) {
  const bad = parseSql(sql, { dialect: 'generic' })
  expect(bad.refs).toEqual([])
  expect(bad.issues.some(i => i.kind === 'dialect_ambiguous_syntax')).toBe(true)
}
// MySQL 方言仍走 v1：ON DUPLICATE KEY UPDATE 可解析，结果与旧行为一致
expect(parseSql("INSERT INTO users (id, name) VALUES (1, 'a') ON DUPLICATE KEY UPDATE name = VALUES(name)", { dialect: 'mysql' }).kind).toBe('dml')
// split/tokenize 向后兼容（不传 dialect 等价 mysql），并可按 dialect 切分
```
再加入 `ALTER TABLE` 的 generic ADD COLUMN / DROP COLUMN / RENAME COLUMN / ALTER COLUMN TYPE，和 `CREATE TABLE IF NOT EXISTS` 的列集合断言。

- [ ] **Step 2: 运行确认失败**：`pnpm vitest run packages/tree-sitter/tests/sql-generic.spec.ts`。

- [ ] **Step 3: 实现分发与 generic 解析器**
保留 MySQL 实现为 `parseMysqlSql`/`tokenizeMysqlSql`/`splitMysqlStatements`（可通过内部移动或同文件函数），新增 `sql-dialects/generic.ts` 实现通用词法（未加引号标识符、单引号字符串、`--`/`/* */`、`?`/`:name`/`$n`/`#{...}` 参数、`${...}` 动态 gap）与公共语句解析（SELECT 投影/FROM/JOIN/WHERE/GROUP/HAVING/ORDER/LIMIT；INSERT VALUES/SELECT；UPDATE SET；DELETE；TRUNCATE；CREATE TABLE；ALTER 列动作）。表达式解析必须只把标识符位置当列，关键字/类型/函数名/操作符不得当列；遇到双引号、反引号、`#`、`::`、`ILIKE`、`$$`、`ON CONFLICT`、`ON DUPLICATE KEY` 等方言/歧义构造立即记 `dialect_ambiguous_syntax` 并令该语句零 refs。更新 `mybatis.ts` 的调用为显式 mysql。

- [ ] **Step 4: 回归测试**：`pnpm vitest run packages/tree-sitter/tests/sql-generic.spec.ts packages/tree-sitter/tests/mybatis-data.spec.ts`，预期全绿（旧 mybatis-data 测试应无需改断言）。

- [ ] **Step 5: LSP + 提交**
```bash
git add packages/tree-sitter/src/mybatis-sql.ts packages/tree-sitter/src/sql-dialects packages/tree-sitter/src/mybatis.ts packages/tree-sitter/tests/sql-generic.spec.ts
git commit -m "feat(tree-sitter): 增加 SQL 方言入口与保守 generic 解析器"
```

---

### Task 3: MyBatis 提取按库组隔离并接入来源方言

**Files:**
- Modify: `packages/tree-sitter/src/mybatis.ts`（核心：全部表/列状态按 database 建键；id/metadata/gap）
- Modify: `packages/tree-sitter/src/graph-worker.ts`（`GraphBuildJob.sqlConfig?: SqlDatabaseConfig`，传给 `extractMyBatisData`）
- Modify: `packages/tree-sitter/src/index.ts`（`runIndex` 把 `sqlDatabases`/`defaultDatabase` 放入 job）
- Test: `packages/tree-sitter/tests/mybatis-multidb.spec.ts`；更新 `packages/tree-sitter/tests/mybatis-data.spec.ts`、`mybatis-integration.spec.ts`、`rust-parity.spec.ts`（仅当需要新配置/ID 期望）

**Interfaces:**
- Consumes: Task 1 `SqlDatabaseConfig`/`resolveSqlSource`；Task 2 `parseSql`/`splitSqlStatements`/`tokenizeSql`。
- Produces:
```ts
export function extractMyBatisData(sources: readonly MyBatisSource[], existingNodes: readonly GraphNode[], now: number, sqlConfig?: SqlDatabaseConfig): MyBatisData
// MyBatisGap 增加：readonly database: string; readonly dialect: SqlDialect
// 节点 id：table:<database>:<tableName>、column:<database>:<table>.<column>
// reads/writes/defines 边 metadata 保留原字段并带 database（reads/writes 带 dialect）
```

- [ ] **Step 1: 写失败测试 `mybatis-multidb.spec.ts` 的表/列隔离部分**
用两份同表名不同列的重叠库配置（如 `shop`/`mysql` 与 `report`/`generic`，generic 用纯 SQL），断言：
```ts
// shop: CREATE TABLE users (id BIGINT PRIMARY KEY, name VARCHAR(64)); SELECT id, name FROM users
// report: CREATE TABLE users (id BIGINT PRIMARY KEY, email VARCHAR(128)); SELECT id, email FROM users
expect(ids).toEqual(expect.arrayContaining(['table:shop:users', 'column:shop:users.name', 'table:report:users', 'column:report:users.email']))
expect(ids).not.toContain('table:users')
expect(ids).not.toContain('column:shop:users.email')
// shop 的 statement reads 只指向 column:shop:users.*，report 同理
// shop DROP COLUMN name 后，report 的 users.name 状态（若存在）不受影响；列集合各自独立
// gap.database / gap.dialect 正确；未命中路径归 default/generic
```
并在现有 `mybatis-data.spec.ts` 用测试常量 `MYSQL_TEST_CONFIG`（例如 database `'mysql'` 规则 `include: ['**']` + `defaultDatabase: 'default'`）替换无配置调用，把旧节点 id 期望同步为 `table:mysql:t_order` 等。

- [ ] **Step 2: 运行确认失败**：`pnpm vitest run packages/tree-sitter/tests/mybatis-multidb.spec.ts packages/tree-sitter/tests/mybatis-data.spec.ts`。

- [ ] **Step 3: 实现隔离核心**
1. 在 `extractMyBatisData` 入口为每个 source 调 `resolveSqlSource(source.path, sqlConfig ?? DEFAULT_SQL_CONFIG)`，得到 `(database, dialect)`；所有 `splitSqlStatements`/`parseSql`/`tokenizeSql` 调用传对应 dialect。
2. 把所有 `colKeySet`、`ddlColumns`、`retiredColumns`、nodeById 查找、`ensureTable`/`ensureColumn`/`setColumnDdl` 的键改为 `(database, table)` / `(database, table, column)`；生成 id 用 `table:<database>:...`、`column:<database>:...`。statement id 保持路径唯一；所有 refs 与 `defines`/`reads`/`writes` 边按来源库组连接，metadata 加 `database`（`reads`/`writes` 另加 `dialect`）。
3. 所有 `gaps.push` 带 `database` 与 `dialect`；`recordSqlIssues` 同样。MyBatis XML/Java 来源的解析结果用其文件路径解析出的库组/方言（XML statement 的方言覆盖留到 Task 5）。
4. `GraphBuildJob` 加 `sqlConfig?: SqlDatabaseConfig`，`buildGraphJob` 作为第四个参数传入；`runIndex` 从解析后的 Config 传 `{ rules: config.sqlDatabases, defaultDatabase: config.defaultDatabase }`。

- [ ] **Step 4: 测试通过**：运行 Step 2 命令；再跑 `pnpm vitest run packages/tree-sitter/tests/mybatis-integration.spec.ts packages/tree-sitter/tests/rust-parity.spec.ts`。

- [ ] **Step 5: LSP + 提交**
```bash
git add packages/tree-sitter/src/mybatis.ts packages/tree-sitter/src/graph-worker.ts packages/tree-sitter/src/index.ts packages/tree-sitter/tests
git commit -m "feat(tree-sitter): 按库组隔离 MyBatis 数据层节点与边"
```

---

### Task 4: 多库实体与 mapper 归属

**Files:**
- Modify: `packages/tree-sitter/src/mybatis.ts`（实体构建/引用归属、resultMap、Wrapper）
- Test: `packages/tree-sitter/tests/mybatis-multidb.spec.ts`（新增实体段落）

**Interfaces:**
- Consumes: Task 3 的 `(database, table, column)` 状态与 `table:<database>:`/`column:<database>:` id；`resolveSqlSource`。
- Produces: entity/field 节点保持单节点；`maps` 边按实体被引用的库组分别指向对应 table/column 节点。无 mapper 引用时按实体 Java 文件路径解析库组。

- [ ] **Step 1: 写失败测试**
构造同一 `User` 实体（`@TableName("users")`、字段 `id/name/email`）与两个库的 mapper：`shop` 路径的 mapper（如 `BaseMapper<User>` 或 XML resultMap）与 `report` 路径的 mapper；再构造一个无 mapper 引用、路径命中 report 规则的实体。断言：
- `User` class 节点只有一个 id；字段 `name` 的 `maps` 边指向 `column:shop:users.name`，`email` 的 `maps` 边指向 `column:report:users.email`（若同字段两边都有实体映射则分别有两条边）；
- 两库 mapping 各自看到自己的实体/字段；无 mapper 实体按自身 Java 路径进入对应库；
- 同一 XML resultMap 的字段映射只落在 XML 路径所属库；Wrapper statement 只落在声明它的 Java 文件所属库。

- [ ] **Step 2: 运行确认失败**：`pnpm vitest run packages/tree-sitter/tests/mybatis-multidb.spec.ts`。

- [ ] **Step 3: 实现**
把 `EntityInfo` 改为可属于多个库组（如 `groups: Set<string>` / 映射 `Map<database, EntityMapping>`）；扫描 mapper 引用（现有 XML `resultMap type`、`findMapperMethod` namespace、`BaseMapper<Entity>` 泛型、mapper 字段类型等入口）收集每个实体的库组集合；无引用回退到实体 Java 路径解析。`buildEntity(info, cls, force, database)` 在每组内调用，实体字段 `maps` 边与表 `maps` 边分别按库生成（同字段在不同库可生成多条边，metadata 带 `database`）。`resultMap` 与 annotation 映射用所属库组；Wrapper 语句归属声明类路径解析出的库组。维护现有 `entitiesByFqn`/`entitiesBySimple` 的跨库查找（键需含 database 或返回多组），避免 A 库实体覆盖 B 库。

- [ ] **Step 4: 测试通过**，运行 Task 3 的同一组命令。

- [ ] **Step 5: LSP + 提交**
```bash
git add packages/tree-sitter/src/mybatis.ts packages/tree-sitter/tests/mybatis-multidb.spec.ts
git commit -m "feat(tree-sitter): 支持实体和 mapper 的多库归属"
```

---

### Task 5: MyBatis XML `databaseId` 语句级方言覆盖

**Files:**
- Modify: `packages/tree-sitter/src/mybatis-xml.ts`（保留 select/insert/update/delete 的 `databaseId` 属性；`sql/include` 的 databaseId 记 gap）
- Modify: `packages/tree-sitter/src/mybatis.ts`（statement 方言覆盖与 gap）
- Test: `packages/tree-sitter/tests/mybatis-multidb.spec.ts` 或新增 `packages/tree-sitter/tests/mybatis-database-id.spec.ts`

**Interfaces:**
- Consumes: Task 3 的 `resolveSqlSource` 与 per-statement 解析；Task 2 的 `postgres` 占位/后续 Task 8 适配器。
- Produces: `ParsedMapperXml` 的 statement 携带 `databaseId?: string`；覆盖映射：`mysql`→`mysql`，`postgresql`/`postgres`→`postgres`，其他值→`generic` 并记 gap `unsupported_database_id`（含原值）；`sql`/`include` 带 databaseId 记 `unsupported_sql_database_id`。`database` 不变。

- [ ] **Step 1: 写失败测试**
1. XML 路径配置为 `shop`/`mysql`，某 statement 带 `databaseId="mysql"`：正常按 mysql 解析，边 metadata `database: 'shop', dialect: 'mysql'`；
2. statement `databaseId="postgresql"`：在 Phase A 断言该 statement 不产生假边、记录 `unsupported_sql_dialect`（Task 8 完成后改为断言正常按 postgres 解析且 dialect 为 postgres）；
3. `databaseId="oracle"`：按 `generic` 兜底解析并记录 `unsupported_database_id` gap（detail 含 `oracle`，database 仍为规则库组）；若该 SQL 含 generic 歧义语法则按 generic 安全不变量零 refs，若为公共子集 SQL 则得到 generic 边；
4. `<sql databaseId="mysql">` / `<include databaseId="mysql">`：记录 `unsupported_sql_database_id` gap；
5. 多个同 id 不同 databaseId 的 statement 均被保留并分别处理（若现有 XML parser 按 id 去重则先调整为列表）。

- [ ] **Step 2: 运行确认失败**。

- [ ] **Step 3: 实现**
在 `mybatis-xml.ts` 读取 statement 标签属性并透传；在 `mybatis.ts` 构造 `PendingStatement` 时计算 `effectiveDialect`（databaseId 映射覆盖 source dialect）并写入 gap；`parseSql`/`tokenizeSql` 用覆盖后的 dialect。`sql`/`include` 出现 databaseId 属性时保留原 flatten 行为但不选择变体，另记 gap。

- [ ] **Step 4: 测试通过**（Task 5 测试 + Task 3 回归）。

- [ ] **Step 5: LSP + 提交**
```bash
git add packages/tree-sitter/src/mybatis-xml.ts packages/tree-sitter/src/mybatis.ts packages/tree-sitter/tests
git commit -m "feat(tree-sitter): 支持 MyBatis databaseId 语句级方言覆盖"
```

---

### Task 6: 持久化、mapping 查询与工具层支持 `database`

**Files:**
- Modify: `packages/tree-sitter/src/schema.ts`（`data_gaps` 建表加 `database TEXT, dialect TEXT`，INSERT 写入）
- Modify: `packages/service/src/types.ts`（mapping request/result/gap 字段；`StructgraphMappingGap.database?/dialect?`；`StructgraphTableMapping.database`；`StructgraphMappingResult.database?`）
- Modify: `packages/sqlite/src/mapping.ts`（表/列 id 解析库组、`database` 过滤、旧图缺列兼容、gaps/issues 过滤与 `database` 回显）
- Modify: `packages/tool/src/schema.ts`、`packages/tool/src/index.ts`、`packages/tool/src/render.ts`（mapping `database` 参数、传递、渲染库组）
- Test: `packages/sqlite/tests/mapping.spec.ts`、`packages/tool/tests/tool-structgraph.spec.ts`（及现有 schema/loader 测试按需更新）

**Interfaces:**
- Consumes: Task 3/5 的节点 id、边 metadata、`MyBatisGap.database/dialect` 与 `data_gaps` 写入。
- Produces:
```ts
// service types
readonly database?: string // StructgraphMappingRequest
readonly database: string  // StructgraphTableMapping
readonly database?: string; readonly dialect?: SqlDialect // StructgraphMappingGap
readonly database?: string // StructgraphMappingResult (echo)
```
`mapping` 默认按 `(database, table, id)` 排序返回所有库；传 `database` 只过滤该库的表，并同步把 `issues`/`gaps` 限制到该库；`symbol` 仍可匹配表/列/实体名/id。

- [ ] **Step 1: 写失败测试**
在 `packages/sqlite/tests/mapping.spec.ts` 构造含 `table:shop:users`/`table:report:users` 与各自列的图（或通过新写入流程建图），断言：
- 不传 `database` 返回两条，`database` 字段分别为 `shop`/`report`，各自 columns/entities 不交叉，`totalTables=2`；
- 传 `database: 'report'` 只返回 report 表，issues 不混入 shop，gaps 的 `database`/`dialect` 正确；`symbol: 'users'` 在无 filter 时两条都返回；
- `data_gaps` 表无 `database`/`dialect` 列的旧 schema 图仍能查 mapping（不抛错，gap 无这两个字段）；
- tool 层：`mapping` schema 接受 `database`，dispatch 将参数传给 `ctx.structgraph.query`，render 输出包含库组标识。

- [ ] **Step 2: 运行确认失败**：`pnpm vitest run packages/sqlite/tests/mapping.spec.ts packages/tool/tests/tool-structgraph.spec.ts`。

- [ ] **Step 3: 实现**
`schema.ts` 更新 `CREATE TABLE data_gaps` 与 `INSERT` 占位符（`database, dialect` 可空）；`mapping.ts` 添加 `tableDatabase(id)`（解析 `table:<db>:<name>`，旧 id 回退 `'default'`）、按 request.database 过滤表与 gaps，并用 `PRAGMA table_info(data_gaps)` 判断新列是否存在，旧图用 `SELECT kind, file_path, detail, line, symbol`；issues 仅遍历筛选后的表。service 类型加字段；tool schema 的 mapping member 增加 `database` 字符串参数，`index.ts` dispatch 透传，`render.ts` 在表标题/gap 行展示 `database`（无则保持旧输出）。

- [ ] **Step 4: 测试通过**，并运行 `pnpm vitest run packages/sqlite/tests/query-edges.spec.ts packages/tool/tests/loader-composition.spec.ts` 回归。

- [ ] **Step 5: LSP + 提交**
```bash
git add packages/tree-sitter/src/schema.ts packages/service/src/types.ts packages/sqlite/src/mapping.ts packages/tool/src/schema.ts packages/tool/src/index.ts packages/tool/src/render.ts packages/sqlite/tests/mapping.spec.ts packages/tool/tests
git commit -m "feat: mapping 按库组查询并持久化 gap 库组元数据"
```

---

### Task 7: 文档收尾与 Phase A 验证

**Files:**
- Modify: `README.md`、`README.zh.md`、`packages/tree-sitter/README.md`（或相关包 README）、`packages/tool/README.md`、`packages/sqlite/README.md`（说明 SQL 方言配置、未明走 generic、库组隔离、mapping `database` 参数、旧图重建要求）
- Modify: `AGENTS.md`（如涉及新增约定：SQL 数据层按库组隔离、gap 不猜边）

- [ ] **Step 1:** 更新中英文文档，给出 `sqlDatabases` 配置示例（MySQL + PostgreSQL 路径）与迁移提示（默认从 MySQL 变 generic、旧表/列 id 需重建索引）。
- [ ] **Step 2:** 运行 `pnpm run build`，预期 `tsc -b` 零错误。
- [ ] **Step 3:** 运行完整 `pnpm test`，预期全部通过；若只有无关环境失败，记录准确失败项与原因，不伪造通过。
- [ ] **Step 4:** 对全部改动源码运行 LSP 诊断，无 error。
- [ ] **Step 5:** 提交文档与收尾修复：`git add ... && git commit -m "docs: 记录多方言 SQL 数据层配置与迁移"`。

---

### Task 8 (Phase B): PostgreSQL 适配器

**Files:**
- Create: `packages/tree-sitter/src/sql-dialects/postgres.ts`
- Modify: `packages/tree-sitter/src/mybatis-sql.ts`（`postgres` 分发替换 Task 2 占位）
- Test: `packages/tree-sitter/tests/sql-postgres.spec.ts`；扩展 `packages/tree-sitter/tests/mybatis-multidb.spec.ts`（report 规则改为 postgres）

**Interfaces:**
- Consumes: Task 2 `parseSql`/`splitSqlStatements`/`tokenizeSql` 分发与安全不变量；Task 1 `SqlDialect`。
- Produces: `parseSql(sql, { dialect: 'postgres', known? })` 的完整 PG 适配；`splitSqlStatements(sql,'postgres')` 识别 dollar-quoted 整体与 `--` 无空格注释；`tokenizeSql(sql,'postgres')`。

- [ ] **Step 1: 写失败测试 `sql-postgres.spec.ts`**
来自上一轮探针的样例，全部断言零假列：
```ts
const q = parseSql('SELECT u.id, u.name FROM "public"."users" u WHERE u.id = $1 AND u.name ILIKE $2', { dialect: 'postgres' })
expect(q.kind).toBe('dml')
expect(q.tables).toEqual(['users'])
expect(q.refs).toEqual(expect.arrayContaining([
  { target: 'column', table: 'users', column: 'id', access: 'reads' },
  { target: 'column', table: 'users', column: 'name', access: 'reads' },
]))
expect(q.refs.some(r => r.target === 'column' && ['$1', '$2', 'ilike', 'u'].includes(r.column))).toBe(false)
// id::text / amount::numeric(10,2) 不产生 text/numeric 假列
// INSERT ... ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name RETURNING id：writes users.name；reads id/name；无 do/excluded 假列
// CREATE TABLE public.users (id bigserial PRIMARY KEY, "name" varchar(255), created_at timestamptz DEFAULT now())：列 id/name/created_at 均建出
// ALTER TABLE users DROP COLUMN IF EXISTS old_col：drop old_col
// WITH recent AS (SELECT * FROM orders) SELECT * FROM recent：orders 表可读出、CTE 名称不当作物理表
// SELECT $$hello$$ FROM users：无 $$hello$$ 假列
// CREATE OR REPLACE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql：整段 single other + issue/gap，不拆成多段
// SELECT id FROM users FETCH FIRST 10 ROWS ONLY：无 first/only 假列
```
再加入 `splitSqlStatements(sql, 'postgres')` 对 `CREATE ... $$ ...; ... $$` 返回 1 段的断言，以及 `tokenizeSql` 对 `$1` 为 param、`ILIKE` 为 operator/keyword（非 word 列）的断言。

- [ ] **Step 2: 运行确认失败**：`pnpm vitest run packages/tree-sitter/tests/sql-postgres.spec.ts`（当前走占位返回，断言应失败）。

- [ ] **Step 3: 实现 PG 适配器**
在 `sql-dialects/postgres.ts` 实现 PG 词法（双引号标识符含 `""` 转义；单引号含 `''`；`E'...'`；dollar-quoted `$$...$$`/`$tag$...$tag$` 整体字符串/函数体；`--` 无空格注释；块注释嵌套；`$n` 参数；`::` cast；`#` 普通符号/非注释；关键字/操作符含 `ILIKE`、`SIMILAR TO`、`IS DISTINCT FROM`、`ON CONFLICT`、`DO`、`EXCLUDED`、`RETURNING`、`FETCH`、`FIRST`、`ROWS`、`ONLY`、`FOR`/`UPDATE`/`SHARE` 等）与语句解析（CTE WITH、SELECT/DML、ON CONFLICT、RETURNING、PG DDL 列动作、DROP COLUMN IF EXISTS、ALTER COLUMN TYPE 映射 modify、SET/DROP DEFAULT 不改变列集合）。任何未识别构造按安全不变量：零 refs + gap。替换 `parseSql` 的 postgres 占位，并在 `mybatis-sql.ts` 的 split/tokenize 分发接入。

- [ ] **Step 4: 测试通过**：`pnpm vitest run packages/tree-sitter/tests/sql-postgres.spec.ts packages/tree-sitter/tests/sql-generic.spec.ts packages/tree-sitter/tests/mybatis-multidb.spec.ts`；把 multidb 测试的 report 规则改为 postgres 并跑通。

- [ ] **Step 5: 更新 README 方言列表，`pnpm run build`、完整 `pnpm test`、LSP 诊断，提交**
```bash
git add packages/tree-sitter/src/sql-dialects packages/tree-sitter/src/mybatis-sql.ts packages/tree-sitter/tests README.md README.zh.md
git commit -m "feat(tree-sitter): 增加 PostgreSQL SQL 方言适配器"
```

---

## Self-Review 记录（计划写入前已检查）
- 覆盖：spec §3 配置/校验 → Task 1；§6.2 generic → Task 2；§5.1–5.3 节点/边/实体/statement/gap 隔离 → Task 3/4；§4 来源与 databaseId → Task 3/5；§5.3 persistence/mapping/tool → Task 6；§6.3 MySQL → Task 2/3 回归；§6.4 PG → Task 8；§7 验收 1–8 → 各任务测试与 Task 7/8 收尾。
- 类型：`SqlDialect`/`SqlDatabaseConfig`/`SqlDatabaseRule`/`ParseSqlOptions`/mapping 新字段在各任务接口一致；`extractMyBatisData` 第 4 参数可选以兼容旧测试。
- 比例：任务以接口、失败测试断言和验证命令为主，不抄写完整函数体；每个任务可独立测试、独立提交。
