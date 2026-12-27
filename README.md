# @jktantan/dsh-plugin-codegraph

English | [中文](README.zh.md)

[![dshfind](https://dshfind.com/api/badge/jktantan/dsh-plugin-codegraph?lang=zh)](https://dshfind.com/zh/plugins/jktantan/dsh-plugin-codegraph?ref=badge)

Structural code intelligence for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`).

> **Fork notice:** This project is a fork of [`dsh-plugin-codegraph`](https://github.com/CC19990113/dsh-plugin-codegraph) by CC ZHAO. It is the continuation/rename of `@jktantan/dsh-plugin-structgraph` and continues to be distributed under the original MIT license; see [Credits](#credits) and [LICENSE](LICENSE).

Release history lives in [CHANGELOG.md](CHANGELOG.md); the release process is in [RELEASING.md](RELEASING.md).

Gives the agent two tools — `codegraph` and `codegraph_index` — so it can ask **where is this declared**, **who calls it**, **what breaks if I change it**, and **how does one symbol reach another**, answered from a pre-built index instead of from text search.

```sh
dsh plugin --profile <name> add @jktantan/dsh-plugin-codegraph
```

## Interface language

The bundle's plugin-manager title, description, and detail page, the five component entries' titles and descriptions, and the session status pill and its dialog support English and Chinese through DSH's official locale metadata and client locale service. The panel declares the client locale service as a dependency, follows the active UI language, and re-renders when it changes; if dictionary registration fails it continues without translation and falls back to English. The model-facing contract stays in English regardless of the UI language: the names, parameters, results, and guidance of `codegraph` and `codegraph_index` do not follow the browser locale. `/codegraph` command feedback is currently Chinese only.

## Why

An agent editing code asks structural questions before it touches anything. The tools it usually has answer them badly or not at all:

- **grep** matches a name inside comments, strings, and unrelated identifiers, and cannot answer "who calls this" at all.
- **LSP** answers precisely, but needs a running server per language, a warm workspace index, and a *cursor position* rather than a name.

A symbol graph answers all of it from one cheap lookup. This plugin ships both halves: a **store** that serves queries from an on-disk graph, and an **indexer** that builds one, so a fresh workspace needs no external tooling.

## What the model gets

Two tools, deliberately separate.

### `codegraph` — nineteen read-only operations

| Operation | Answers | Required |
|---|---|---|
| `search` | Where is a symbol declared? | `query` |
| `node` | One symbol with its immediate callers and callees | `symbol` |
| `explain` | One compact briefing for a symbol: signature/docstring, direct callers and callees grouped by production/test, indexed reachable tests and risk | `symbol` |
| `callers` | What calls this? | `symbol` |
| `callees` | What does this call? | `symbol` |
| `impact` | What can a change to this reach? | `symbol` |
| `mapping` | SQL table ↔ entity mapping per database group: entities and fields per column, read-only mismatch issues and extraction gaps | — |
| `changed` | Which symbols and tests does the workspace change touch? | — |
| `tests` | Which indexed tests depend on this symbol? | `symbol` |
| `trace` | How does one symbol reach another? | `from`, `to` |
| `files` | What is indexed, under a directory or glob? | — |
| `status` | How large and how fresh is the index? | — |
| `outline` | Every declaration in one file, in source order | `file` |
| `symbol_at` | Which declaration covers this file position? | `file`, `line` |
| `unresolved` | Which call sites have no resolved edge? | — |
| `explore` | Related declarations with budgeted source | `query` |
| `context` | Everything relevant to a task, with budgeted source | `task` |
| `overview` | Directory modules, cross-module edge families, hubs and test clues | — |
| `review` | Hunk-matched uncommitted diff: intersecting declarations, compact direct callers, reachable indexed tests and risk | — |

`mapping` is a read-only view of the MyBatis/MyBatis-Plus, JPA and Spring Data JPA data layers compiled into the graph. Indexing extracts standalone `.sql` migrations, Java SQL annotations, XML mappers (`namespace`, statements, `resultMap`, `sql`/`include`), MyBatis-Plus `@TableName`/`@TableId`/`@TableField` entity mappings and same-method Wrapper calls; Java classes annotated with `@Entity` map tables/columns through JPA annotations or naming conventions, and Java interfaces extending a standard Spring Data repository interface produce `statement` nodes and table/column read/write edges for derived queries and `@Query`. Each extracted SQL or Spring Data source (a `.sql` file, an XML mapper, or a Java file carrying SQL annotations, Wrappers or Spring Data repository methods) resolves to a logical **database group** and a **dialect** (`mysql`, `postgres` or `generic`). Tables and columns become nodes with database-namespaced ids — `table:<database>:<table>` and `column:<database>:<table>.<column>` — so two groups may both contain `users` without merging; `defines`, `reads`, `writes` and `maps` edges only connect nodes within one group, and `reads`/`writes` metadata records `database` and `dialect`. Entity classes and fields stay single code nodes; when mappers from several groups reference one entity, each group gets its own `maps` edges and table mapping. Entity/field annotations, XML `resultMap` columns and Wrapper string columns are normalized with the dialect of the database group being materialized: in a `postgres` group a double-quoted identifier keeps its exact case (doubled quotes unescape to one quote) while unquoted values fold to lowercase, whereas `mysql`/`generic` groups keep the v1 lowercase canonical form, so one entity referenced from groups with different dialects maps to each group's own table/column identity. A table node's `name` and `qualifiedName` stay the bare table name; a column's `name` stays the bare column name and its `qualifiedName` keeps the v1 form `column:<table>.<column>` without the database segment — the group is carried by the node id and the query result fields, not by `qualifiedName`. `mapping` joins that data into tables with their `database`, entities, columns, mapped fields, issues (`sql_column_without_entity`, `entity_column_without_ddl`, each carrying `database` only) and explicit `gaps` (which may carry `database` and `dialect` where known); pass `symbol` to focus on a table, column or entity, `database` to restrict tables, issues and gaps to one group, and `limit` to cap the number of tables. Without `database`, every group is returned sorted by database, table and id, and a same-named symbol in several groups lists each table. `impact` and `trace` follow `reads`/`writes` edges, and those data-layer edges never cross database groups; ordinary code edges such as `calls`, `imports` and `references` are not group-scoped, so a reverse walk can still continue past a mapper method to its callers. Dynamic or unresolved fragments are recorded as gaps rather than guessed edges; Spring configuration bridges, generic XML/YAML and views/routines/triggers remain out of scope. SQL and XML mapper sources are scanned regardless of the configured code `languages`; `.java` files still obey it.

**SQL dialects and database groups (`sqlDatabases`).** Configure these on the `codegraph-tree-sitter` plugin row (the `Config` in `packages/tree-sitter/src/index.ts`). `sqlDatabases` is an ordered array of `{ database, dialect, include }` rules; `defaultDatabase` names the fallback group (default `default`). Each `include` entry is a workspace-relative POSIX path glob (`*` and `?` stay within one segment, `**` crosses segments, and `**/` also matches zero directories) matched against the source's own workspace-relative path. Normal `exclude` and `.gitignore` filtering still runs first, so an excluded or ignored source never reaches SQL routing; `include` only routes sources that survive the walk. The first rule in array order with a matching pattern wins; a source matching no rule belongs to `defaultDatabase` and is parsed as `generic`.

```yaml
# codegraph-tree-sitter plugin config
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

`database` and `defaultDatabase` must match `^[a-z0-9][a-z0-9_-]*$` (lowercase letters, digits, `_` and `-`, starting with a letter or digit, no colon). Each rule needs at least one non-empty include pattern; one `database` may appear in several rules only with the same dialect; a rule's `database` cannot equal `defaultDatabase`. Invalid routing is rejected with an error when the plugin loads.

- `mysql` uses the MySQL adapter (`sql-dialects/mysql.ts`) and keeps the MySQL 8 parser of v1 unchanged (backtick identifiers, `#` comments, `ON DUPLICATE KEY UPDATE`, `REPLACE`, MySQL-style `ALTER`, and so on).
- Each dialect is an adapter under `packages/tree-sitter/src/sql-dialects/` registered in `SQL_DIALECTS` (`index.ts`); the generic and PostgreSQL adapters run over the shared parser engine in `engine.ts`. Adding a dialect means adding its adapter file and one registry entry.
- `generic` accepts only the unambiguous cross-dialect common subset; only statements it can attribute without guessing produce `reads`/`writes`. A generic statement that raises any issue yields no refs and produces no data-layer edges or tables. Dialect-specific or ambiguous constructs (double-quoted or backtick identifiers, `#` comments, `::`, `ILIKE`, `$$`, `ON CONFLICT`, and similar) record `dialect_ambiguous_syntax`; depending on the construct, generic parsing may also record `unsupported_sql_statement`, `unsupported_sql`, `sql_syntax_error`, `subquery_or_derived_table`, `ambiguous_column`, `unknown_table_for_column`, `unknown_column_qualifier`, `dynamic_table_name`, or `dynamic_identifier`.
- `postgres` uses the PostgreSQL adapter (`sql-dialects/postgres.ts`, its own lexer and splitter over the shared parser engine in `engine.ts`). The lexer handles double-quoted identifiers (`""` escapes) that keep their exact case while unquoted names fold to lowercase, `'...'` strings (`''` escapes), `E'...'` backslash escapes, `$tag$...$tag$` dollar-quoted strings and function bodies (kept inside one statement), `--` comments without a required following space, nested `/* ... */` comments, `$n` and MyBatis `#{...}` parameters, `::` casts and PostgreSQL operators; `#` is an ordinary symbol, not a comment. Supported statements include `SELECT` with quoted identifiers, schema-qualified tables, aliases, casts, `ILIKE`/`SIMILAR TO`/`IS [NOT] DISTINCT FROM`/regex operators, `DISTINCT ON`, `ORDER BY ... NULLS FIRST|LAST`, `FETCH FIRST|NEXT n ROWS ONLY`, `FOR [NO KEY] UPDATE|SHARE` locking clauses and `LIMIT ALL` (a bare output alias in `ORDER BY`/`DISTINCT ON` takes precedence only when the whole item is that alias, optionally followed by `ASC`/`DESC`/`NULLS FIRST|LAST`, while identifiers inside expressions resolve to input columns; standard/PostgreSQL function calls such as `version()`, `lpad()`, `rpad()`, `md5()`, `rand()` and `convert()` are accepted, while MySQL-only function names and `EXTRACT(...)` remain conservative gaps; a bare PostgreSQL `GROUP BY` name resolves to an input column when one exists and is treated as an output alias only when the input columns are known to lack it; a bare visible table alias or unaliased table name used as a whole-row reference records a gap with zero refs); `WITH [RECURSIVE]` CTEs (CTE names are never physical tables and inner tables are read; a single-table CTE whose projections are direct same-name columns or `*` exposes exactly its projected output column set to the outer query, chained `SELECT * FROM cte` definitions propagate that subset, and outer stars expand only it, while references outside it, stars over computed/unresolved CTEs, and other CTE shapes record a gap with zero refs); `INSERT ... VALUES|SELECT ... ON CONFLICT [(cols)] DO NOTHING | DO UPDATE SET ... RETURNING` (conflict-target columns, `EXCLUDED.col` and `RETURNING` columns are reads, `DO UPDATE SET` targets are writes, and `DO`/`EXCLUDED`/type names/schema names never become fake columns or tables); `UPDATE ... SET ... FROM ... RETURNING`; `DELETE ... USING ... RETURNING`; `TRUNCATE`; PostgreSQL `CREATE TABLE` definitions (quoted identifiers, `serial`/`bigserial`, `GENERATED ... AS IDENTITY`, defaults, table constraints); and `ALTER TABLE` `ADD [COLUMN] [IF NOT EXISTS]`, `DROP [COLUMN] [IF EXISTS]`, `RENAME [COLUMN] ... TO`, `ALTER [COLUMN] ... TYPE`/`SET DATA TYPE` (a `modify` action), attribute-only `SET`/`DROP DEFAULT`, `SET`/`DROP NOT NULL`, `SET STATISTICS`/`SET STORAGE`, `ADD GENERATED`, `DROP IDENTITY`/`DROP EXPRESSION`, `RESET`, and `ADD`/`DROP CONSTRAINT` (no column-set change; constraints are never columns). A `CREATE [OR REPLACE] FUNCTION ... AS $$ ... $$ ... LANGUAGE plpgsql` body is one statement and is recorded as `unsupported_sql_statement` with zero refs/tables. Anything outside this subset (for example views, indexes, `DROP TABLE`, subqueries/derived tables, set operations, window clauses, `INSERT ... DEFAULT VALUES`, unsupported `ALTER TABLE ... OWNER` or `ALTER COLUMN` forms) records an explicit issue and yields zero refs/tables for the whole statement; as with generic, a statement that raises any issue produces no data-layer edges. PostgreSQL sources follow the other dialects' extraction rules: statement nodes (and the matched mapper method's `calls` edge) are created, parse issues become gaps carrying `database` and `postgres` dialect, and a standalone `.sql` statement's issue is recorded as a gap.

A statement-level `databaseId` on an XML `select`/`insert`/`update`/`delete` overrides only the dialect: `mysql` → `mysql`; `postgresql` or `postgres` → `postgres`; any other value → `generic` plus an `unsupported_database_id` gap that keeps the original value. The database group still comes from the XML path's rule. `databaseId` on `<sql>`/`<include>` does not select variants: it records `unsupported_sql_database_id`, and fragments are still flattened/included as before.

**Upgrading from the MySQL-only v1.** With no `sqlDatabases` configured, SQL is now parsed as `generic` instead of MySQL 8. To keep v1 MySQL parsing, add a `mysql` rule covering those sources (for example `include: ['**']`, or narrower paths). Rebuild the index (`codegraph_index` or `/codegraph index`) after upgrading: v1 graphs contain unnamespaced `table:<table>` / `column:<table>.<column>` ids and gap rows without `database`/`dialect`. The reader stays tolerant — legacy table ids without a database segment are reported under `default`, and a `data_gaps` table without the new columns is still read with those fields omitted — but old nodes are not rewritten in place, so namespaced ids, per-group isolation, dialect metadata and new gap fields appear only after a reindex. Legacy `data_gaps` rows have no database tag: an unfiltered `mapping` lists them without `database`/`dialect`, while an explicit `database` filter (including `database: 'default'`) omits them because their group is unknown.

**JPA and Spring Data JPA (`jpaNaming`).** This is the Java-source data layer; it shares the `codegraph-tree-sitter` plugin row with `sqlDatabases`. `jpaNaming` is `snake` (the default: `OrderLine` → `order_line`) or `literal` (keeps class/field names as written, then lets the database group's dialect normalize case). A class annotated `@Entity` is treated as JPA when the file imports `jakarta.persistence.Entity`/`javax.persistence.Entity` (including wildcard imports), the class is in that package, or no MyBatis `@TableName`/`@TableId`/`@TableField` mapping is present; a custom `@Entity` on a MyBatis-mapped class therefore stays on the MyBatis path. An `@Entity` class maps tables/columns without needing a repository reference: `@Table(name = ...)` overrides the table name, `@Entity(name = ...)` overrides the entity name used in JPQL, and `@Column(name = ...)` overrides a column name; a name must be a compile-time string literal or a gap is recorded instead of guessing. `@Id` maps like any other persistent field, `@Transient` is skipped, `@ManyToOne`/`@OneToOne` map a column only with an explicit `@JoinColumn(name = ...)`, and `@MappedSuperclass` fields are inherited by the entity. `@Embedded`/`@EmbeddedId`, `@ElementCollection` and an `@Entity` superclass are not flattened and record explicit gaps. An entity with no repository reference belongs to the database group of its own source path; a referenced entity belongs to the group of the repository method.

Only a Java interface directly extending a standard Spring Data interface (`Repository`, `CrudRepository`, `ListCrudRepository`, `PagingAndSortingRepository`, `ListPagingAndSortingRepository` or `JpaRepository`) is recognized as a repository; the supertype must be fully qualified or proven to come from Spring by an import (including a wildcard import) in the same file, so a local interface that merely shares a simple name is not misclassified. The first standard repository generic argument is resolved to a JPA entity in the same database group. A missing type argument, unresolved entity or non-`@Entity` type records `repository_entity_unresolved` rather than forcing an ordinary class to be an entity. Abstract repository methods get a `statement` node connected from the declaring method by a `spring-data` `calls` edge; when a field's type is that repository interface, a declared-method call through `field.method(...)` also gets a `spring-data` `calls` edge.

Derived queries support the `find/read/get/query/search/stream/count/exists` and `delete/remove` prefixes, property comparison/composition operators and `OrderBy`: read queries read the predicate and sort properties, while `delete/remove` writes the table and reads predicate columns. Unknown properties record `spring_data_unknown_property` with no edge for that property; derived queries that cannot be parsed statically record a gap and create no statement. `@Query` supports JPQL `SELECT`, `UPDATE` and `DELETE` (single entity and alias, `WHERE`/`ORDER BY`/`GROUP BY`/`HAVING`, basic expressions/functions and parameters) and emits table/column edges according to read/write semantics; `nativeQuery = true` reuses the SQL dialect adapter of the current database group. JPQL `JOIN`, subqueries, collection membership, unknown/ambiguous entities or properties and similar constructs record a gap and leave the whole statement with zero data edges (the declaring method's statement and `calls` edge remain). A non-constant `@Query`, or an explicitly provided `nativeQuery` flag whose value is not the literal `true` or `false`, records `spring_query_constant` and creates no statement; SpEL `#{...}` in `@Query`, including `nativeQuery = true`, records `spring_query_dynamic` and creates no statement. Gaps carry the database group and dialect and use kind prefixes such as `jpql_`, `spring_data_`, `entity_` and `repository_`. Full JPA inheritance mapping, `@AttributeOverride` flattening, implicit join columns, Spring placeholders in native SQL, dynamic Specification/QBE/Querydsl/Criteria, automatic synthesis of inherited CRUD methods and schema changes are out of scope for this phase.

`overview` is a source-free map for orientation before drilling in: it groups files into directory modules (`packages/<name>`, `apps/<name>` and similar top-level groups), counts cross-module edges separately as calls, imports, references, type_of and other, and ranks symbols as hubs by incoming edges. When the graph records test metadata, production code is the default scope and test-presence clues are reported separately; they are graph edges, not coverage. A graph without that metadata reports `scope: "all"`, `tests: null`, and says so. Modules and hubs have independent truncation flags and totals, so a capped list never reads as complete. The operation reads no source and is safe to call before choosing a symbol or change to inspect.

`explain` is the one-call alternative to `node` → `callers` → `callees` → `tests`: given a symbol (with `path` to disambiguate), it returns the subject's location, signature and docstring (subject docstrings are on by default; neighbour docstrings need `include_docstrings: true`), direct callers and callees grouped into production and test lists, indexed reachable tests, and the same compact `risk` summary as `impact`. Each list carries its total and truncation flag and defaults to 5 entries (`limit` raises it). Ambiguous names return candidates and ask for `path`; no symbol is guessed. A graph without `test_nodes`/`test_files` returns `test_metadata: false`, `null` test groups and `null` test-derived risk counts, never zero. The briefing adds a graph-only caveat: caller/callee lists are resolved direct `calls` edges only (not references, imports or instantiates), and dynamic, unresolved or external calls may be missing; no indexed test reaching a symbol is not proof it is untested. It reads no source and makes no LLM summary.

`explain` has a hard output budget: `explainBriefRenderChars` (default 2,500, the rendered text) and `explainBriefJsonChars` (default 6,000, the JSON value a PTC program receives). Answers that already fit are returned unchanged. Larger answers become a brief that keeps the subject, risk, every list total and truncation flag, and adds `brief: true`; `brief_trimmed` names the lists shortened to fit, and every shortened list keeps its original total. If even the subject, risk and totals exceed a budget, `brief_budget_exceeded: true` says so and no list or fact is hidden. Narrow with `path` or `limit`, or call `callers`/`callees`/`tests` directly for one full list; there is no `full` switch on `explain`. In rendered text, neighbour rows are deliberately compact — location, kind, local/test marker, call site and count, without neighbour signatures or source snippets — and each reachable test is one line with hop, via and call site; the structured value still carries neighbour signatures and test routes. The brief fills callers, callees and reachable tests before test-side neighbours, so a tight budget prefers the symbol's direct impact and indexed tests over secondary lists.

The tool also reports its own state into the system prompt. Every prompt assembly carries a stable sentence saying that a graph is available for the workspace, or that none exists and `codegraph_index` has to run first. Counts, build time, freshness and extraction-engine details are deliberately left to the `status` operation: they change often enough that repeating them on every request would rewrite the cached prompt prefix. The section's text is still a function re-evaluated per request by the host, so a coarse state change (an index appearing or disappearing) is reflected without a `status` round-trip.

`impact`, `changed` and `tests` also attach a compact `risk` summary computed from the same graph: exported/local visibility, direct and transitive production dependents, indexed tests by distance, how many checked direct production dependents have no indexed test reaching them, and graph-wide unresolved likely-internal sites. `changed` adds changed/production declaration counts and how many changed production symbols have no indexed test reaching them. These are resolved-graph counts within the searched depth, not coverage or a safety verdict: the output says dynamic/unresolved calls and external callers may be missing, an exhausted walk is a lower bound, and a graph without `test_nodes`/`test_files` reports test-derived fields as unknown (`test_metadata: false`), never zero. At most 20 direct production dependents are test-walked per query with a bounded budget; `direct_callers_checked` records how many were fully checked. `review` carries the same risk summary for the declarations its hunks intersect.

`review` is diff-aware change context for the current working tree. It reads `git diff -U0 HEAD` and maps each hunk's new-side line span to indexed declarations that overlap it, then returns only those declarations, compact direct callers, reachable indexed tests and the graph-only risk summary. Hunk source and call-site/test-site source share one strict total budget; omitted hunks are marked `deletion_only`, `budget` or `unreadable`, and capped lists carry totals. Binary, renamed, deleted, hunkless and unparsed blocks are reported as skipped, and untracked files are named rather than silently ignored. When git is unavailable, the diff is empty, or there are no hunks, the operation falls back to the existing whole-file `changed` semantics and says `mode: "changed"` with a `fallback_reason` — it never pretends to be hunk-matched. Hunk matching uses indexed line ranges: a stale graph or shifted lines can match the wrong declaration, and deletion-only hunks are anchored at the deletion point; check freshness and reindex when needed.

A large `review` answer is reduced by default to a review brief so a big uncommitted diff does not flood the model's context. Two hard character targets apply to the returned value: `reviewBriefRenderChars` (default 12,000, the rendered text) and `reviewBriefJsonChars` (default 24,000, the JSON value a PTC program receives). Small answers that already fit are returned unchanged. Otherwise every changed file keeps its summary line, `symbols_total`/`spans_total` and indexed/test flags; high-signal details — a couple of intersecting declarations per file, up to three hunks with a shared 2,500-character source budget, up to five direct callers, three reachable tests, and five skipped/untracked paths — are restored only while both budgets still fit. Trimmed lists keep their original totals and set `truncated`/`symbols_truncated`/`spans_truncated`; hunk source removed by the brief says `source_omitted: "brief"`, and `brief: true` marks the answer. When even the all-files summary alone exceeds a budget, no changed file is hidden: `brief_budget_exceeded: true` says the target could not be met. Pass `full: true` for the complete pre-brief detail (still bounded by `limit`, `include_symbols` and `path`), or narrow with `path`, `limit` or `include_symbols`; `changed` is unchanged.

List-heavy queries are also held to two hard output budgets: `outputBudgetRenderChars` (default 12,000, the rendered text) and `outputBudgetJsonChars` (default 24,000, the JSON value a PTC program receives). This covers `search`, `callers`, `callees`, `impact`, `changed`, `tests`, `files`, `outline`, `unresolved`, `explore`, `context` and `overview`. Answers that already fit are returned unchanged. Larger answers are trimmed in ordered steps — docstrings and signatures, call-site source and routes, per-file symbol lists, extra files, then source tails — while every total and truncation flag is preserved. The answer carries `truncated_by: "budget"`, `budget_reason` (`render`, `json` or `both`) and `budget_omitted` naming what was shortened; if even the remaining skeleton exceeds a budget, `budget_exceeded: true` says so without hiding totals. Omitted lists and sources say how many exist and how to get them back: pass `full: true` to skip the generic trim (still bounded by `limit`, `include_symbols`, `path` and source caps), raise `outputBudgetRenderChars`/`outputBudgetJsonChars` in config, or narrow with `limit`, `path`, `max_source_files` or `max_source_chars`. `status`, `node`, `trace`, `symbol_at`, `review` and `explain` are outside this generic budget (`review` and `explain` have their own briefs).

**Re-indexing parses only what changed.** Every successful run records each file's extraction in `.codegraph/cache/extractions.json` (or `.codegraph/cache/extractions.json` in an existing workspace); the next run — a second `codegraph_index`, or a watch rebuild after one edit — confirms each file by its recorded modification time and size and reuses its extraction instead of reading and parsing it again. When every file was reused, the metadata is unchanged and no stale entries remain, the run also skips re-serializing that cache document; the database itself is refreshed too: a large graph carrying this version's full accelerator layout gets an in-place row diff, while a first, small, older, or external graph is rebuilt in a temporary file and renamed (see below). In an earlier benchmark on the development host (Apple silicon; not re-measured in this checkout), a repeat run on a 337-file workspace cost 45 ms against 991 ms for the first. Edges and call resolution are still rebuilt over the whole graph every time, deliberately: the rule that resolves a call by a workspace-unique name is global, so a symbol added in one file can invalidate edges pointing at another that never changed. The in-place writer therefore diffs the fully re-resolved rows; it never accumulates a per-file edge patch. `cacheVerify: 'hash'` trades that speed for correctness when a checkout can restore an older file without moving its mtime.

**A large workspace indexes in the background.** `codegraph_index` estimates the job from the previous run's summary: at or past `backgroundIndexThreshold` files it hands the run to the host's job registry and returns a job id immediately, instead of holding a tool call open for minutes. `job_output <id>` reads the report; `job_kill <id>` stops it. Small workspaces keep the synchronous path, so the common case never pays for a job round-trip. Set `backgroundIndex: true` or `false` to override the estimate.

**A new session starts with an index.** When an agent is created for a workspace whose graph is absent, unreadable, or older than `autoRefreshAfterMs` (default ten minutes), the plugin starts one plain background build — not a host job — so the first structural question already has a graph to answer from without blocking session creation or adding an agent wake-up notice; a fresh graph is left alone and the watcher is reattached if this process has none yet. Repeated session starts within the refresh window and a build already in flight are deduplicated. Automatic runs skip workspaces with more than `autoIndexMaxFiles` candidate source files (default 8,000), abort at `autoIndexTimeoutMs` (default 15 minutes), and record failures for `status` in `last-error.json`; an abort caused by plugin unload is not recorded as a workspace failure. Explicit `codegraph_index` remains the way to build larger workspaces.

**`status` keeps its database connection out of the stat phase.** Its SQLite-derived counts, languages, index time and file-issue summary are read first, and the connection is closed before any filesystem mtime checks run. Freshness is then checked asynchronously in batches of 16 files, bounded by `maxStalenessChecks` (default 2,000). When a graph has more indexed files than that cap, `staleFileCountTruncated: true` marks `staleFileCount` as a lower bound. Every other store operation is synchronous and returns its connection as soon as the result exists. Releasing connections before long work also lets a Windows rebuild replace the database file instead of failing on an open handle.

**Chinese task descriptions get English candidates.** `context` ranks by identifier overlap, and a task written in Chinese names no identifiers — measured on a React admin workspace, 「修改报表页的分页与筛选参数」 returned nothing at all. A built-in table now maps frequent Chinese development words to identifier candidates (报表 → `report`, 分页 → `page`/`pageSize`/`pagination`, 筛选 → `filter`/`search`, …) and appends them after the literal terms; the same task now leads with `report`, `page`, `filter`, `param`. `contextSynonyms` extends the table per deployment.

**It says so, once, when the registry has a newer release.** A plugin cannot upgrade itself — it lives in a profile's dependency tree, and rewriting that tree is the host's job. So it does the next best thing: after one of its tools runs, it checks the registry in the background and, when the published version is newer than the running one, appends a notice to the next step of the conversation, where both the model and the user can see it. Three details keep it from turning into noise: the check only ever happens *after* a tool was used, so nothing arrives out of nowhere; a release is announced once, with `notifiedVersion` persisted so a desktop restart does not replay it; and checks run at most every six hours, while an unreachable registry, a timeout, or an unwritable state file all mean "nothing to report" rather than an error. The registry follows npm's own resolution order — `npm_config_registry`, then `registry=` in the user's `~/.npmrc`, then npm's public default — so a machine behind a mirror checks the mirror it actually installs from. `updateCheck: false` turns the whole thing off, and `updateCheckIntervalMs` changes the interval.

### `codegraph_index` — build or refresh the graph

Separate from `codegraph` rather than an eleventh operation, because indexing a large workspace takes minutes while a query takes milliseconds, and a tool's timeout budget is fixed per registration. Folding them together would force one budget that is either too tight for a real build or too loose to catch a hung query.

Indexing is always explicit. No query ever triggers it implicitly: a `callers` call that silently took four minutes would be indistinguishable, to the model, from a hung tool.

When no index exists, `status` answers plainly rather than failing — it says there is no index and names `codegraph_index` as the fix. Every other operation fails loudly instead, so an unindexed workspace is never mistaken for an empty one.

## Workspace layout and interoperability with the `codegraph` CLI

This plugin uses **schema version 4**, the format originated by [`@colbymchenry/codegraph`](https://github.com/colbymchenry/codegraph). Its owned files are selected per workspace by one rule:

- **Existing `.codegraph/` directory:** the whole canonical layout stays in use — `.codegraph/codegraph.db`, `status.json`, `last-error.json`, `watch-state.json`, and `cache/extractions.json`. Nothing is migrated into it and nothing is written to `.structgraph/`.
- **Existing `.structgraph/` directory (legacy, pre-rename plugin 0.6.x):** the old layout stays in use in place — `.structgraph/structgraph.db`, `status.json`, `last-error.json`, `watch-state.json`, and `cache/extractions.json`. No migration, no duplicate database, no reindex is required to keep querying it.
- **Neither directory exists:** the plugin uses `.codegraph/codegraph.db` and the same named sidecars under `.codegraph/`. This is the layout for a new workspace.

All three cases hold the same schema-v4 graph; the schema version itself did not change and no database upgrade is needed. If both `.codegraph/` and `.structgraph/` exist, `.codegraph/` wins. The external `codegraph` CLI reads and writes `.codegraph/codegraph.db`, so a `.codegraph/` workspace is shared as-is; a CLI index in an existing `.codegraph/` directory stays readable by both tools. A new `.codegraph/` workspace is not auto-discovered by that CLI — compatibility here is format-level and preserves existing workspaces, not a shared default path. The CLI does not read the legacy `.structgraph/` layout.

**Optional read accelerators and in-place refresh.** The schema version stays 4 and the original v4 tables and columns keep their meaning. A graph with at least 1,000 nodes or 5,000 edges gets, inside the writer's transaction, the original six secondary indexes — `nodes(qualified_name)`, `nodes(name)`, `nodes(lower(name))`, `nodes(file_path, start_line, start_column)`, `edges(source, kind)` and `edges(target, kind)` — plus two unresolved-reference expression indexes (`idx_unresolved_order`, `idx_unresolved_scope_order`) and an FTS5 trigram table `nodes_trigram` over `nodes(name, qualified_name)`. External-content `nodes_fts` and `nodes_trigram` are both maintained by INSERT/UPDATE/DELETE triggers. Every new graph also gets one `sg_graph_stats` summary row for status and unresolved counts. Smaller graphs keep only primary-key indexes.

These objects are additive: an older or external schema-v4 graph without them remains fully queryable and answers in the same order. A missing or malformed summary falls back to the original `COUNT`/`GROUP BY` queries rather than reporting zero. `search` uses trigrams only when `nodes_trigram` exists, the query is ASCII and at least three characters, and a bounded probe finds at most 2,048 candidates; it rechecks those candidates with the original `lower(name)`/`lower(qualified_name) LIKE` predicates before unioning with `nodes_fts`. Short, non-ASCII, broad, and old-graph queries keep that original scan, so the trigram tokenizer's wider Unicode case folding can never widen results. Unscoped `unresolved` and risk counts read validated summary fields; scoped unresolved queries use the expression indexes.

An earlier lookup-index benchmark on the Apple-silicon development host (not re-run here) measured a 129-file graph (1,819 nodes) writing in 226 → 279 ms (p50), with the file growing 3.73 → 4.98 MB; `callers` cold latency fell 5.17 → 1.68 ms and `changed` 49.6 → 13.5 ms. At 1,000 synthetic files, write time was 813 → 942 ms and file size 14.2 → 20.6 MB; at 10,000 files, 7.40 → 8.87 s and 149 → 217 MB. Those measurements predate the read accelerators below.

**Large-graph refresh writes a diff; re-resolution stays global.** For a graph at or above those size thresholds written by this version, carrying every accelerator marker, with dense `edges`/`unresolved_refs`/`data_gaps` ids and unique node ids/file paths, `writeGraph` opens the existing database in one `BEGIN IMMEDIATE` transaction (5 s busy timeout) and diffs rows in place: nodes by id (triggers maintain both FTS tables), changed files, issues, and test membership, and only the changed suffix of the dense discovery-order tables, keeping their ids and `sqlite_sequence` in sync. Edges are still resolved over the whole graph on every run as described above; storage only diffs the result. A first, small, older or external graph, or one missing a required marker, uses the original temporary-file rebuild and atomic rename. A busy lock or failed validation before changes falls back to that path; an error after validation rolls back and propagates, leaving the old graph and `status.json` untouched. A successful in-place commit writes `status.json` only afterwards.

On this checkout (Windows; Node 24.23.0 / SQLite 3.54.1), a storage-level synthetic benchmark (10,000 files, 80,000 nodes, 150,000 edges, 100,000 unresolved refs, 500 file issues; pre-resolved inputs, so no parser walk) compared three runs of this revision with baseline runs of unmodified code. The first full build, including accelerators, took 6.31–6.82 s versus 5.90–6.02 s before; the database was 110,170,112 bytes versus 86,298,624 (+27.7%). The first in-place refresh (one node's docstring/updatedAt plus one changed call edge) took 5.82–6.87 s, no clear win on that run; a second diff of the same scale took 1.65–2.21 s, against 5.92–8.39 s for the unmodified code's full rebuilds. Cold selective `search` fell from 63.63 ms to 7.17–7.64 ms, unscoped `unresolved` from 36.17 ms to 2.19–2.48 ms, scoped `unresolved` from 50.89 ms to 11.71–12.04 ms, and SQL-side `status` from 14.62 ms to 5.19–5.74 ms. A broad `search` exceeding the candidate bound falls back and cost 174.21–175.94 ms versus 167.30 ms (about 3–5% slower); `node` and `callers` stayed within roughly 3–4 ms cold. All eight recorded query result snapshots were identical to the baseline. Timings include opening the graph connection; this measures storage only, not parsing or extraction. The earlier Apple-silicon benchmarks are historical.

That means:

- **Already using the `codegraph` CLI?** Its `.codegraph/` index is picked up as-is. Mount the plugin, skip `codegraph_index` entirely, and query.
- **Existing `.codegraph/` workspace indexed by this plugin?** The CLI still reads it: no migration, no second database.
- **Upgrading from `@jktantan/dsh-plugin-structgraph`?** A workspace indexed by 0.6.x keeps its `.structgraph/structgraph.db` and is queried in place after the upgrade; the schema is still v4, so there is no delete or rebuild step. To consolidate into the canonical `.codegraph/` layout, delete the `.structgraph/` directory and run `codegraph_index` once (or let a session start the automatic build); the external CLI can then read the new graph too.
- **New workspace?** The plugin writes `.codegraph/codegraph.db`. Use `codegraph_index` to keep it current, or create `.codegraph/` with the CLI before the plugin's first index if you need the CLI's automatic discovery.

## Why not just spawn the CLI

A plugin can wrap `@colbymchenry/codegraph`'s own CLI instead of reimplementing the store and indexer: `spawn` it as a subprocess, expose each of its commands as a separate tool, done in an afternoon. This plugin chose not to, for three concrete reasons:

- **No second thing to install.** Shelling out to a CLI means the host needs that binary on `PATH`, at a version the plugin was actually tested against — an extra install step, and an extra way for the two to drift out of sync. `npm install` is the whole story here; the indexer and store run in-process.
- **Fewer tools, not more.** Every tool's schema rides along in the system prompt on every turn, whether or not it gets called that turn. One single-purpose tool per CLI subcommand would cost more of that budget, every turn, than the two this plugin exposes — `codegraph`'s `operation` field is a dispatch, not a compromise.
- **The parse cache is incremental; the edges are not.** "Sync only the changed files" sounds obviously faster, but the rule this graph resolves calls by — one unique name wins workspace-wide — is global: adding a symbol in file A that collides with one already indexed from file B should invalidate edges that point at B, even though B never changed. A parser that reparses only the touched files *and patches in their own new edges* has no way to notice that. So this plugin splits the two: each file's extraction is cached and reused (in an earlier 337-file benchmark, **991 ms → 45 ms**), while edges are resolved over the whole graph on every run. Large graphs may diff the finished rows into SQLite in place, but they never patch in only the changed files' edges. Reparsing everything was the wrong thing to save; re-resolving everything is cheap.

## Language coverage

Twenty-three languages, all bundled — no per-language setup, and grammars load lazily, so a Go-only workspace never pays for the Python one.

| Language | Extensions | Language | Extensions |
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

Every standalone grammar ships inside this package under `packages/tree-sitter/grammars/` and loads from there through `vendoredWasmPath`; nothing is loaded from an aggregate grammar package at runtime. TypeScript, TSX, JavaScript and JSX load vendored upstream npm grammar builds (`tree-sitter-typescript@0.23.2` for TS/TSX and `tree-sitter-javascript@0.25.0` for JS/JSX), the grammar versions compiled into the Rust addon, so both engines parse the same inputs without the old error-recovery drift. Their licenses, checksums and provenance are recorded with the [ECMAScript grammar assets](packages/tree-sitter/grammars/tree-sitter-typescript.PROVENANCE.md). The other non-container languages are copied unmodified from `tree-sitter-wasm@2.0.5`, which is only a devDependency: `scripts/vendor-grammars.mjs` selects the files this package supports, records their sizes and SHA-256 in [tree-sitter-wasm.PROVENANCE.md](packages/tree-sitter/grammars/tree-sitter-wasm.PROVENANCE.md), and `pnpm --filter @jktantan/dsh-plugin-codegraph-tree-sitter run check:grammars` verifies them. Users therefore never install that package's full 134 MB grammar set.

Vue single-file components (`.vue`) reuse the existing JavaScript, JSX, TypeScript and TSX grammars rather than shipping a new wasm grammar. Top-level `<script>` and `<script setup>` blocks are scanned and parsed according to their `lang` attribute (`js`/`javascript`, `ts`/`typescript`, `jsx`, `tsx`; no `lang` means JavaScript). Declarations, imports, calls, heritage, type references and instantiations from those blocks keep positions mapped to the original `.vue` file. Template and style content are ignored: there is no template-expression call graph and no CSS extraction. Multiple script blocks are aggregated with block-indexed definition keys, so identical block-local positions cannot collide. Unclosed tags or comments, malformed script markup, and syntax errors in a supported script block mark the file with a parse issue while recoverable content is still indexed; unknown `lang` values are skipped. Relative script imports resolve `.vue` components and `.ts`/`.tsx`/`.js`/`.jsx` modules in the indexed workspace (including index variants). Vue scanning and coordinate remapping stay in JS, while each supported script block is also offered to the native Rust addon as its own JavaScript/TypeScript/JSX/TSX input when available. If any block is declined (for example a parse error) or the addon is unavailable, the whole SFC falls back to the JS/WASM extractor with identical results; malformed markup on a native hit is still reported as a parse error.

ReScript (`.res`, `.resi`) loads the vendored `tree-sitter-rescript.wasm` from `tree-sitter-wasm@2.0.5` (ABI 15; provenance and checksum in [`packages/tree-sitter/grammars/tree-sitter-wasm.PROVENANCE.md`](packages/tree-sitter/grammars/tree-sitter-wasm.PROVENANCE.md); the upstream MIT license is kept in `tree-sitter-rescript.LICENSE.md`). Modules (including nested ones) are `namespace`, type bindings `type_alias`, record fields `field`, variant constructors `enum_member`, exceptions `error`, `external` declarations `function`, and module-scope `let` bindings `function` when their body is a function or `variable` otherwise; local `let`s, destructuring patterns, record-literal fields and decorators are not extracted. Calls cover bare values, module-qualified and member expressions, plus call expressions nested in pipes (`->` without parentheses is not a call). `open`, `include`, and `include module type of` are wildcard import references: the resolver maps the first module path segment to a uniquely named indexed `Name.res`, falling back to `Name.resi` only when no implementation exists in that directory; missing modules and same-named modules in multiple directories produce no edge, and nested modules or aliases are not resolved. A wildcard import never binds a bare callee name; bare calls still use the normal same-file/workspace-unique rules. There is no per-declaration export keyword, so `isExported` is false. The vendored ReScript grammar parses the probed top-level `let x = 1` shape with or without a trailing newline; source text is still passed through unchanged and parse errors use the normal parse-error path. ReScript extraction runs only in the JS engine; the Rust addon still covers the four ECMAScript languages and Java.

The **store is format-bound, not language-bound**: a schema-v4 graph the `codegraph` CLI built in a legacy `.codegraph/` workspace stays fully queryable, even for languages this indexer does not parse. For anything outside the table above, index with the CLI in such a workspace and query through this plugin.

Lua uses a vendored upstream v0.5.0 grammar build (MIT; source, checksum, and why it is vendored are in [`packages/tree-sitter/grammars/`](packages/tree-sitter/grammars/tree-sitter-lua.PROVENANCE.md)). Its string-literal `require` arguments are recorded as import references, but this resolver does not map them to indexed Lua files; Lua extraction currently runs only in the JS engine.

Solidity loads the vendored `tree-sitter-solidity.wasm` from `tree-sitter-wasm@2.0.5` (ABI 15; MIT grammar from JoranHonig/tree-sitter-solidity; provenance and checksum in [`packages/tree-sitter/grammars/tree-sitter-wasm.PROVENANCE.md`](packages/tree-sitter/grammars/tree-sitter-wasm.PROVENANCE.md)). The newer grammar parses file-level events and `using` directives; enum members with explicit values (`Red = 1`) still leave an ERROR node, though the enum declaration and plain members are recovered and extracted. Contracts map to `class`, interfaces to `interface`, libraries to `namespace`, and every `is` base is recorded as `extends` (the syntax has no `implements`). Relative `import` specifiers resolve to indexed `.sol` files, including aliases and extensionless paths; `emit` counts as a call, and modifier-invocation headers are not call sites. Solidity extraction runs only in the JS engine; the Rust addon still covers the four ECMAScript languages and Java.

Bash (`.sh`, `.bash`) uses a vendored upstream v0.25.1 grammar build (MIT; source, checksum, and why it is vendored are in [`packages/tree-sitter/grammars/`](packages/tree-sitter/grammars/tree-sitter-bash.PROVENANCE.md)). The old `tree-sitter-wasms` 0.1.13 binary crashed on a valid `case ... esac` even with a fresh parser, which is why the upstream release asset is shipped. Functions and top-level assignments (`A=1`, `export B=2`, `readonly`, `declare`, array assignments, and bare `export NAME`) are definitions; function-local variables and subscript targets are excluded. Every shell command is a `command` node, so a call is recorded only when its first word names a function declared in the same file — calls to external tools, builtins, and wrappers such as `sudo`/`command`/`env` are intentionally not calls. A `source`/`.` command with one static literal argument is recorded as an import; only dot-relative paths (resolved against the importing script, since runtime cwd is unknown) become edges. Dynamic/expansion arguments, `alias` definitions, conditional or computed dispatch, and arguments after the first are not extracted. `export` marks the environment, not a module export, so `isExported` is always false. Bash extraction runs only in the JS engine; the Rust addon still covers the four ECMAScript languages and Java.

## Auto-indexing

Three things keep the graph current without you asking:

- **A new session starts with a current index.** Open a session in a workspace that has never been indexed — or whose index is more than ten minutes old — and the plugin starts a background build for it. That refresh is also what restarts the file watcher after a host restart, since watching only begins once a successful index has established a baseline; without it a restarted host would sit on the previous process's graph indefinitely.
- **Watching is on by default.** Every in-scope directory is watched through the host's filesystem seam, and a debounced change triggers a rebuild. An empty change set schedules nothing, so the plugin's own writes to `.codegraph/` (or legacy `.codegraph/`) never loop.
- **Re-indexing parses only what changed.** Each run persists its per-file extraction; the next one confirms each file by mtime+size (or a SHA-256, under `cacheVerify: 'hash'`) and reuses it. In an earlier benchmark on a 337-file workspace (not re-run in this checkout), the first run took **991 ms and a repeat run 45 ms** — and a watch rebuild after one edit costs about the same as reusing everything else.

Two more things keep it *correct* rather than just current: committed build output (a checked-in `dist/` tree) is skipped by shape so its mangled names never pollute resolution, and a large workspace's explicit `codegraph_index` moves to a background job instead of holding a tool call open. Automatic session-start indexing is bounded instead: it skips workspaces past `autoIndexMaxFiles` candidate files (default 8,000) and times out after `autoIndexTimeoutMs` (default 15 minutes), recording the failure for `status`.

## What this plugin adds

Five things you do not get from a CLI an agent shells out to:

1. **No second runtime.** `dsh plugin add @jktantan/dsh-plugin-codegraph` is the whole install — no binary on `PATH`, no MCP server to wire, no version to keep in sync with the plugin.
2. **An index that starts itself.** Opening a session in an unindexed workspace builds one in the background, and every change after that is picked up by a watcher.
3. **A model that knows whether a graph is available.** Every request's prompt carries one stable sentence saying that a graph is available for the workspace or that none exists yet, without rewriting the cached prompt prefix as counts and timestamps change. Fresh counts, index time, staleness, extraction engine and build failures are one `status` call away; the status pill shows them without spending a model turn.
4. **Entry points for a human.** `/codegraph status|index|files`, and a clickable graph status pill in the session composer's statistics row. Neither spends a model turn.
5. **Re-indexes that are cheap.** A parse cache made a repeat run 991 ms → 45 ms in an earlier 337-file benchmark, so "just re-index before you answer" stops being an expensive habit.

## Compared with the `codegraph` CLI

The CLI is the origin of the on-disk format this plugin reads and writes, and it covers more languages than this indexer parses. They are aimed at different things:

| | This plugin | [`@colbymchenry/codegraph`](https://github.com/colbymchenry/codegraph) |
|---|---|---|
| **Shape** | A DSH plugin: two tools, a `/codegraph` command, a session status pill, and a prompt section | An MCP server plus a CLI you install and wire into each agent |
| **Install** | `dsh plugin add @jktantan/dsh-plugin-codegraph` — no second runtime, no MCP config | Install the CLI, run its setup to wire the MCP server per agent, then `codegraph init` per project |
| **First index** | Automatic: opening a session in an unindexed workspace starts one | Explicit `codegraph init` per project |
| **Index state** | One stable availability sentence in the prompt on every request, while counts, freshness and engine details stay on `status`; plus a session status pill | Ask its MCP tool |
| **Re-index cost** | Parse cache — 991 ms → 45 ms in an earlier 337-file benchmark | Not measured here |
| **Background indexing** | Explicit runs past ~1000 files become a `ctx.jobs` job | Not measured here |
| **Committed bundles** | Skipped by shape (`.min.`, or an average line > 500 chars) | Not measured here |
| **Languages** | 23 bundled grammars | 40+, including ArkTS, Svelte, Terraform |
| **On-disk format** | Schema v4 at `.codegraph/codegraph.db`; pre-rename `.structgraph/` workspaces keep `.structgraph/structgraph.db` in place | Schema v4 at `.codegraph/codegraph.db` (origin) |

What this plugin adds is not a better graph — it is the same graph, delivered where DSH can act on it: no second process, no MCP plumbing, a state line the model reads for free, a human command, and a UI.

## The Rust engine

Parsing was the one place this plugin was visibly slow, and the reason was structural: `parse` plus `extractFile` ran on the host's main thread through `web-tree-sitter`, one file at a time. A native addon now does that work instead — `tree-sitter` compiled into Rust, one worker per core through rayon — and it is on for **TypeScript, TSX, JavaScript and JSX** already.

The timings below are historical measurements from the Apple-silicon development host and were not re-measured for this revision. The native artifact is optional and is not committed in a source checkout: installs receive a matching binary through the optional platform package, and without one the JS path is used.

| | JS + WASM | Rust addon |
|---|---|---|
| parse + extract (336 files, same input) | 727 ms | **110 ms** |
| whole walk, 337-file workspace (median of 4) | 807–886 ms | **277–336 ms** (2.6–2.9×) |

The whole-walk number is lower than the engine number because the walk is not only extraction: reading files, hashing, caching decisions and the final write are unchanged, and three files in that workspace would need the JS engine anyway (below). On a workspace with no such files the gap widens.

Three details worth knowing:

- **It is optional, and it degrades quietly.** The addon ships as `.node` platform artifacts; if it is missing, unbuilt, or throws, every file falls back to the JS extractor. `engine: 'js'` forces that path, `'auto'` (default) uses the addon where it can.
- **The rule table is not duplicated.** The addon receives `LANGUAGE_TABLE` as JSON and builds its matchers from it, so the two engines cannot drift on what a rule says — only on how well they implement it, which is what the parity tests measure.
- **Files whose parse tree has errors are left to the JS engine.** The two grammars (WASM 0.20 vs crate 0.23/0.25) recover from malformed input differently — on a real workspace that showed up as one phantom definition and a line off by one — so the addon refuses those files and `walk` extracts them the old way. Correct over fast.

**It no longer freezes the host.** Before 0.6.0 `extractWorkspace` was a synchronous export: the napi call waited on the whole batch on the JS thread, and rayon only made that wait shorter, never optional. Auto-indexing runs inside the renderer, so that wait was the whole UI — opening a historical conversation could take the desktop down, and a sample of the main thread put 2415 of 2415 frames in `uv_fs_stat` at 47% CPU. The call is an `AsyncTask` now: the work goes to libuv's thread pool and the caller awaits a promise. In an earlier development-host measurement, across one 1480-file, 644 ms call the event loop ticked 53 times, worst delay 12 ms.

**The binaries now arrive with npm.** Five platform packages (`@jktantan/dsh-plugin-codegraph-indexer-*`) are published as this package's `optionalDependencies`, and npm's `os`/`cpu` fields pull exactly the one this machine can `dlopen` — no more copying a `.node` into the package by hand. When it cannot be had (a pruned install, a mirror missing the package, an unsupported platform) the JS path still answers.

`packages/tree-sitter/tests/rust-parity.spec.ts` asserts the two engines produce **byte-identical** extractions on every fixture, and on a real workspace when `CODEGRAPH_PARITY_WORKSPACE` is set.

**Coverage and next.** Four languages today. Python, Go, Java, C/C++, Rust, C# and the rest still go through the JS extractor, which keeps working unchanged; each new language needs its own Rust-side special cases plus a parity run before it ships. The five-platform binaries are built by the `build-native` matrix in `.github/workflows/publish.yml`; the build details — especially the `npx -p @napi-rs/cli napi` invocation and the toolchain traps — live in [`crates/indexer-rust/README.md`](crates/indexer-rust/README.md).

## Call resolution never guesses

Every call site resolves in a fixed order. A binding from an explicit import that lands on an indexed file wins first, including when a member expression is reached through that imported name. Otherwise a member call (`x.map()`) is not matched against either the calling file's declarations or the workspace-wide name pool: the receiver's type is unknown, so letting a same-named local declaration or unique name elsewhere win it would be a guess, not a scope resolution. For bare calls, a declaration **in the calling file itself** wins when exactly one carries the name — lexical scope settles it before the workspace gets a say, which is what keeps a helper declared in two test files, or a `render` in two components, from being counted as ambiguous; otherwise a unique workspace-wide name wins; otherwise **no edge is emitted** and the site is recorded as unresolved.

That last rule is deliberate. The model acts on `callers` output, so a confidently wrong caller sends it to edit the wrong file, while a missing caller merely sends it back to text search. The index report's `unresolved_count` is not, by itself, that gap's size — a type-free resolver was never going to settle a member call (`x.map()`) or a name already imported from elsewhere, and those dominate the total in a typical workspace. `unresolved_likely_internal_count` is the subset worth judging completeness by: bare, undeclared names that were structurally plausible workspace calls.

## Command and status pill

Two human-facing surfaces over the same index, for when you would rather not ask the model:

- **`/codegraph [status|index|files <pattern>]`** — report the current workspace's index, rebuild it, or list indexed files. `status` is the default.
- **The status pill in the session composer's statistics row** — sits beside the token and cache-hit statistics and always uses the current session's workspace, with no path box. Collapsed, it reads **图谱 N 符号** (green) and adds **· M 文件待更新** (yellow) when files have changed, **图谱 未建立** (grey), **图谱 构建中…** (grey), or **图谱 失败** (red). Clicking it opens a dialog with the read-only workspace path, when the index was built, file/symbol/edge counts, files waiting to be re-indexed, the extraction engine, and the latest recorded failure. It offers **刷新索引** and, before the first index exists, **建立图谱**. Its data comes from the plugin's own `/dsh-plugin-codegraph/api/state?root=<abs path>` and `/api/reindex` endpoints. They read only the chosen layout's status sidecar (`<root>/.codegraph/status.json`, or `<root>/.structgraph/status.json` for a legacy workspace) and `last-error.json`, and never expose arbitrary files. This replaces the old **Settings → 代码图谱** tab and its manually entered path.

## Install

```sh
dsh plugin --profile <name> add @jktantan/dsh-plugin-codegraph
```

That one command is the whole install: it fetches the package and reconciles the profile's manifest for you, appending `@jktantan/dsh-plugin-codegraph` to `dsh.profile.bundles`. There is no JSON to edit by hand. Afterwards, `$DSH_HOME/profiles/<name>/package.json` — `$DSH_HOME` defaults to `~/.dsh` — reads like this, shown here so you can check it rather than write it:

```jsonc
{
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@jktantan/dsh-plugin-codegraph"]
    }
  }
}
```

To confirm the bundle is configured without spending an API key, run `dsh --profile <name> --dump-default-config`. The composed config has six ordinary rows: a no-op root anchor `id: codegraph-root` naming `@jktantan/dsh-plugin-codegraph`, followed by the five plugins — service (`id: codegraph`), SQLite store (`codegraph-sqlite`), tree-sitter indexer (`codegraph-tree-sitter`), tool (`codegraph-tool`), and panel (`codegraph-panel`).

### Upgrading from `@jktantan/dsh-plugin-structgraph`

This is a breaking package rename. Remove the old bundle from your DSH profile (its `dsh.profile.bundles` list, or the Plugin Hub UI), then install `@jktantan/dsh-plugin-codegraph` with the command above. Update any profile `cordis.patch.yml` overrides that targeted the old row ids or names (`structgraph-root`, `structgraph`, `structgraph-sqlite`, `structgraph-tree-sitter`, `structgraph-tool`, `structgraph-panel` → the `codegraph-*` ids shown above), and replace tool calls/instructions that name `structgraph`/`structgraph_index` with `codegraph`/`codegraph_index`.

No workspace index needs to be deleted or rebuilt: schema-v4 graphs in `.codegraph/` and in the pre-rename `.structgraph/` layout are both read in place (see [Workspace layout](#workspace-layout-and-interoperability-with-the-codegraph-cli)). To move a legacy `.structgraph/` workspace onto the canonical `.codegraph/` layout, delete `.structgraph/` and run `codegraph_index` once.

The root anchor is the entry DSH Plugin Hub matches by the bundle package name; keep it enabled. The five plugin rows are ordinary profile entries: the plugin list shows each one, and you can enable, disable, or retune any of them by row id in the profile's `cordis.patch.yml` — for example the tree-sitter `languages`/`engine`, or the tool's `maxLimit`. The bundle's ESM entry `lib/host.js` is only that no-op anchor and does not mount or own the five plugins.

## Packages

Installing the bundle is enough; these are listed for anyone composing by hand.

| Package | Role |
|---|---|
| [`@jktantan/dsh-plugin-codegraph`](packages/bundle) | The bundle — depends on the five below and ships the patch layer |
| [`@jktantan/dsh-plugin-codegraph-service`](packages/service) | Service Definition: `ctx.codegraph`, the provider registries, the query vocabulary |
| [`@jktantan/dsh-plugin-codegraph-sqlite`](packages/sqlite) | Service Provider: read-only SQLite store over the on-disk graph |
| [`@jktantan/dsh-plugin-codegraph-tree-sitter`](packages/tree-sitter) | Service Provider: the tree-sitter indexer that writes that graph |
| [`@jktantan/dsh-plugin-codegraph-tool`](packages/tool) | Consumer: the model-facing tools, their bounds, and their rendering |
| [`@jktantan/dsh-plugin-codegraph-panel`](packages/panel) | Client bundle: the session-composer status pill and its details dialog over the tool package's panel routes |

The split is not ceremony. The seam carries no source text and performs no filesystem access, so a store needs no filesystem capability at all; retrieving a declaration's code composes a graph query with a `ctx.fs` read in the consumer, which is the only role that can reach a remote workspace's files.

## Known limits

- **Watching is on by default, and it goes through the host's filesystem seam.** A successful `codegraph_index` starts watching that root automatically: one watch per in-scope directory, opened through `ctx.fs.watch` rather than `node:fs` directly, so a workspace a backend serves from another execution world is watched where it actually lives. The seam's change callback carries no filename, so a rebuild is triggered by re-listing the watched directories and diffing them against the previous snapshot; an empty diff schedules nothing, which is what keeps the indexer's own graph-directory writes (`.codegraph/` by default, or `.structgraph/` in a legacy workspace) from rebuilding forever. A backend that cannot watch degrades to explicit indexing with a logged reason instead of failing the plugin. Set `watch: false` to keep indexing purely explicit instead. It's overridden back off on a WSL2 kernel watching a path mounted in from the Windows host (`/mnt/<drive>/...`), since inotify doesn't reliably deliver events over that mount; `CODEGRAPH_FORCE_WATCH=1` and `CODEGRAPH_NO_WATCH=1` override that default either way. Whether or not watching is on, `status` still reports how many indexed files have gone stale — modified or removed since the last run — found by statting the filesystem directly, so a caller can always tell a trustworthy index from a drifted one instead of assuming the best.
- **Git hooks and worktree detection ship as library functions only** — `installGitHooks`/`uninstallGitHooks` (a `post-checkout`/`post-merge`/`post-commit`/`post-rewrite` hook running a command of your choosing, for environments where live watching isn't available) and `detectWorktree` (whether a root is a linked `git worktree`, and where its main repository lives). Neither is wired into plugin load or exposed as a model-visible tool: `.git/hooks/*` is shared, ambient state this package doesn't own, so installing it is left to a caller's own init script, never automatic.
- **Exclusion unions the built-in default directories with the project's own `.gitignore`.** Build output that lands outside `node_modules`/`dist`/`build`/`coverage` (a `lib` a TypeScript project compiles to, say) is almost always gitignored too, and indexing it alongside its own source would hand call resolution two same-named declarations of one symbol to pick between arbitrarily. Only a practical subset of gitignore syntax is understood — no `**`, character classes, or per-directory `.gitignore` files. Turn it off with `respectGitignore: false`.
- **Committed build output is left out by shape, not by `.gitignore`.** Some deployments commit `dist/` so a server can serve it straight from the repository, which makes it neither gitignored nor named in `exclude`. Those files are still bundler output: a workspace sampled here had 25 such files that contributed 90% of the declarations, 86% of the edges, and 92% of the unresolved call sites in a graph that otherwise described 335 source files — and their mangled one-letter names collided with real symbols, making the unique-name rule refuse calls it could have settled. `skipMinified` (default on) skips a file whose path carries a `.min.` segment, or whose average line length is past 500 characters — roughly 7× the widest average found in hand-written source — and reports the count as `files_minified`. It is a heuristic, not a build-system integration: naming the artifact directory in `exclude` is still the exact fix, and `skipMinified: false` indexes such files anyway.
- **The unresolved tail can be large**, and most of it is not a gap. `unresolved_count` includes every member call and already-imported name a type-free resolver could never have settled; `unresolved_likely_internal_count` is the narrower number that reflects re-exports and dynamic dispatch the graph actually missed.
- **`context` ranks by identifier-term overlap**, so a task phrased without naming any symbol ranks poorly. The Chinese synonym table covers common development vocabulary, not arbitrary prose, and there is no semantic matching — a task whose subject appears nowhere in the table still ranks poorly.
- `dsh` itself is in developer preview and iterating fast; expect compatibility-breaking changes.

## Credits

This project is forked from [dsh-plugin-codegraph](https://github.com/CC19990113/dsh-plugin-codegraph) (CC ZHAO, MIT). The original copyright notice — `Copyright (c) 2026 CC ZHAO` — and the MIT license text remain intact in [LICENSE](LICENSE); this fork is distributed under the same MIT License.

The on-disk graph format — schema version 4 at `.codegraph/codegraph.db` — originates with [`@colbymchenry/codegraph`](https://github.com/colbymchenry/codegraph) (MIT), a local-first code-intelligence tool for AI agents. This plugin adopts that format deliberately: existing `.codegraph/` workspaces stay readable by both tools, new workspaces live in `.codegraph/`, and pre-rename `.structgraph/` workspaces remain readable in place. The indexer, store, and tool here are independent implementations written against the DeepSeek Harness plugin model.

Built on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) and [Cordis](https://github.com/cordiverse/cordis).

## Feedback

Questions or need support? Open an [issue](https://github.com/jktantan/dsh-plugin-codegraph/issues).

## Releasing

Every release must add a dated section for the release version to [CHANGELOG.md](CHANGELOG.md); `release:prepare` and `check:versions` refuse a version without one. See [RELEASING.md](RELEASING.md) for the full checklist. Publishing to npmjs is triggered only by publishing a stable GitHub Release for a `v<version>` tag; pushing a tag or branch, or a manual run, never publishes.

The native addon packages are workspace members, so their lockfile pins can be synced before publishing; `release:prepare` bumps the manifests and `pnpm install --lockfile-only` updates `pnpm-lock.yaml`.

The publish workflow uses `npm publish` for both the platform and JavaScript packages, because pnpm 11 omitted README metadata from the npm registry even though the tarball contained it. A publish-time step resolves `workspace:` ranges to the release version first.

```sh
# 1. add the release section to CHANGELOG.md first
pnpm run release:prepare 0.7.0      # every published manifest + the five addon pins + the exclude list
pnpm install --lockfile-only --config.minimumReleaseAge=0   # sync addon pins in the lockfile
git add -A && git commit -m "chore(release): 0.7.0"
git tag v0.7.0 && git push origin main && git push origin v0.7.0   # tag push alone does not publish
# then create and publish a stable GitHub Release for v0.7.0; that triggers publish.yml
```

`pnpm run check:versions` is that gate. It compares the six package versions, the five addon manifests, their `optionalDependencies` pins, the lockfile's recorded specifiers, the `minimumReleaseAgeExclude` list, the non-empty `keywords` and `README.md` required for every published package's npm page, and that `CHANGELOG.md` has a section for the current version — and fails *before* anything is published rather than halfway through a release. Both `ci.yml` and `publish.yml` run it first.

## License

[MIT](LICENSE)
